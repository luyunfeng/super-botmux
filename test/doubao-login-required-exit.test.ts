import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as lark from '../src/im/lark/client.js';
import { DOUBAO_LOGIN_REQUIRED_EXIT_CODE, isDoubaoLoginRequiredExit } from '../src/adapters/cli/doubao.js';
import { exitMarksAuthRequired, restartSpendsFreshBudget } from '../src/core/restart-fresh-budget.js';
import { decideAutoRestart } from '../src/core/restart-policy.js';
import * as bots from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import * as pool from '../src/core/worker-pool.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { t } from '../src/i18n/index.js';

function makeFakeWorker() {
  const sent: any[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 424242,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    send: vi.fn((msg: any) => { sent.push(msg); return true; }),
    kill: vi.fn(() => { (child as any).killed = true; return true; }),
  });
  return { child, sent };
}

function makeDaemonSession(cliId: string, cliSessionId?: string): DaemonSession {
  const now = new Date().toISOString();
  return {
    session: {
      sessionId: `sess-${cliId}-${Math.random().toString(36).slice(2, 8)}`,
      rootMessageId: 'om_root',
      chatId: 'oc_test',
      chatType: 'group',
      status: 'active',
      cliId,
      cliSessionId,
      backendType: 'tmux',
      createdAt: now,
      updatedAt: now,
      workerGeneration: 1,
      lastCliInput: 'previous user task',
    },
    larkAppId: 'app_doujie_test',
    chatId: 'oc_test',
    chatType: 'group',
    workerGeneration: 1,
    workerPort: null,
    workerToken: null,
    spawnedAt: Date.now(),
    lastMessageAt: Date.now(),
    hasHistory: true,
    currentTurnId: 'om_turn_1',
    workingDir: '/tmp',
    streamCardId: 'om_card_1',
    streamCardNonce: 'nonce_1',
    lastScreenStatus: 'working',
    workerReady: true,
  } as unknown as DaemonSession;
}

afterEach(() => {
  pool.setActiveSessionsRegistry(undefined);
  pool.__testOnly_resetRestartCoordinator();
  pool.__testOnly_resetOrdinaryImDeliveries();
  vi.restoreAllMocks();
});

describe('Doubao login-required exit classification', () => {
  it('matches only doubao with exit code 4', () => {
    expect(isDoubaoLoginRequiredExit('doubao', DOUBAO_LOGIN_REQUIRED_EXIT_CODE)).toBe(true);
    expect(isDoubaoLoginRequiredExit('doubao', 0)).toBe(false);
    expect(isDoubaoLoginRequiredExit('doubao', 1)).toBe(false);
    expect(isDoubaoLoginRequiredExit('doubao', 3)).toBe(false);
    expect(isDoubaoLoginRequiredExit('doubao', null)).toBe(false);
    expect(isDoubaoLoginRequiredExit('claude-code', 4)).toBe(false);
    expect(isDoubaoLoginRequiredExit('codex', 4)).toBe(false);
    expect(isDoubaoLoginRequiredExit(undefined, 4)).toBe(false);
  });

  it('does not spend tier-2 fresh-fallback budget after a login-required exit', () => {
    expect(exitMarksAuthRequired({ intentionalRestart: false, cliId: 'doubao', code: 4 })).toBe(true);
    expect(exitMarksAuthRequired({ intentionalRestart: true, cliId: 'doubao', code: 4 })).toBe(false);
    expect(exitMarksAuthRequired({ intentionalRestart: false, cliId: 'doubao', code: 1 })).toBe(false);
    expect(exitMarksAuthRequired({ intentionalRestart: false, cliId: 'codex', code: 4 })).toBe(false);

    expect(restartSpendsFreshBudget({ previousExitServerReplaced: false, previousExitAuthRequired: true })).toBe(false);
    expect(restartSpendsFreshBudget({ previousExitServerReplaced: false, previousExitAuthRequired: false })).toBe(true);
  });

  it('stops auto-restart immediately on authRequired without inflating crash counters', () => {
    const now = 1_000_000;
    const afterLogout = decideAutoRestart({ prev: undefined, now, code: 1 });
    expect(afterLogout.shouldRestart).toBe(true);
    expect(afterLogout.next.count).toBe(1);

    const onLoginRequired = decideAutoRestart({
      prev: afterLogout.next,
      now: now + 2_000,
      code: 4,
      startupFailure: true,
      authRequired: true,
    });
    expect(onLoginRequired.shouldRestart).toBe(false);
    expect(onLoginRequired.reason).toBe('auth_required');
    expect(onLoginRequired.next.count).toBe(1);
    expect(onLoginRequired.next.startupFailures).toBe(0);
  });
});

describe('worker-pool handling of doubao login-required exits', () => {
  beforeEach(() => {
    vi.spyOn(lark, 'updateMessage').mockResolvedValue(undefined);
    vi.spyOn(lark, 'deleteMessage').mockResolvedValue(true);
    vi.spyOn(lark, 'addReaction').mockResolvedValue('reaction');
    vi.spyOn(lark, 'removeReaction').mockResolvedValue(undefined);
    vi.spyOn(lark, 'sendUserMessage').mockResolvedValue('om_notice');
  });

  it('parks without a second restart, preserves cliSessionId, and posts doubao login guidance on code 1 -> code 4', async () => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    vi.spyOn(bots, 'getBot').mockReturnValue({
      config: { larkAppId: 'app_doujie_test', larkAppSecret: 'secret', cliId: 'doubao', locale: 'zh' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: '豆姐',
    } as any);
    const reply = vi.fn(async () => 'om_notice');
    pool.initWorkerPool({
      sessionReply: reply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);

    const ds = makeDaemonSession('doubao', '38458713945718018');
    const { child, sent } = makeFakeWorker();
    ds.worker = child as any;
    pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    pool.__testOnly_setupWorkerHandlers(ds, child as any, undefined, 1);

    // Step 1: Background logout kills live doubao process with code 1 -> one restart attempt.
    child.emit('message', { type: 'claude_exit', code: 1, signal: null, canParkDiagnostic: true });
    await vi.waitFor(() => expect(sent.filter(m => m.type === 'restart')).toHaveLength(1));

    // Settle attempt #1 as failed right before its claude_exit, matching worker.ts ordering.
    const restartMsg = sent.find(m => m.type === 'restart');
    child.emit('message', {
      type: 'restart_result',
      attemptId: restartMsg.attemptId,
      status: 'failed',
      category: 'runner_exited',
    });

    // Step 2: Resumed doubao exits immediately with code 4 (login_required).
    child.emit('message', {
      type: 'claude_exit',
      code: 4,
      signal: null,
      canParkDiagnostic: true,
      startupFailure: true,
      doubaoLoginRequired: true,
    });

    const expectedNotice = t('worker.doubao_login_required', { cliName: 'Doubao', code: 4 }, 'zh');
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith(
      'om_root', expectedNotice, 'text', 'app_doujie_test', undefined,
      expect.objectContaining({ sourceSessionId: ds.session.sessionId }),
    ));

    // Must NOT trigger a 2nd restart (which would drop --resume and emit resume_fallback).
    expect(sent.filter(m => m.type === 'restart')).toHaveLength(1);
    expect(sent).toContainEqual({ type: 'park_diagnostic', terminal: false, failPending: true });
    expect(ds.session.cliSessionId).toBe('38458713945718018');
    expect(ds.session.suspendedColdResume).toBe(true);
    expect(ds.crashDiagnosticParked).toBe(true);
    expect(ds.cliStartupFailureReason).toBe(expectedNotice);
    expect(ds.lastScreenStatus).toBe('interrupted');
    expect(lark.updateMessage).toHaveBeenCalled();
  });

  it('does not treat exit code 4 as doubao login_required for other CLIs', async () => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    vi.spyOn(bots, 'getBot').mockReturnValue({
      config: { larkAppId: 'app_doujie_test', larkAppSecret: 'secret', cliId: 'codex', locale: 'zh' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'CodexBot',
    } as any);
    const reply = vi.fn(async () => 'om_notice');
    pool.initWorkerPool({
      sessionReply: reply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);

    const ds = makeDaemonSession('codex', 'codex-thread-1');
    const { child, sent } = makeFakeWorker();
    ds.worker = child as any;
    pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    pool.__testOnly_setupWorkerHandlers(ds, child as any, undefined, 1);

    child.emit('message', { type: 'claude_exit', code: 4, signal: null, startupFailure: true });
    await vi.waitFor(() => expect(sent.filter(m => m.type === 'restart')).toHaveLength(1));
    expect(sent.some(m => m.type === 'park_diagnostic')).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });

  it('suppresses chat notice on silent scheduled runs while still parking and failing pending inputs', async () => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    vi.spyOn(bots, 'getBot').mockReturnValue({
      config: { larkAppId: 'app_doujie_test', larkAppSecret: 'secret', cliId: 'doubao', locale: 'zh' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: '豆姐',
    } as any);
    const reply = vi.fn(async () => 'om_notice');
    pool.initWorkerPool({
      sessionReply: reply,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);

    const ds = makeDaemonSession('doubao');
    ds.suppressRecoveryCard = true;
    const { child, sent } = makeFakeWorker();
    ds.worker = child as any;
    pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    pool.__testOnly_setupWorkerHandlers(ds, child as any, undefined, 1);

    child.emit('message', {
      type: 'claude_exit',
      code: 4,
      signal: null,
      startupFailure: true,
      doubaoLoginRequired: true,
    });

    await vi.waitFor(() => expect(sent).toContainEqual({
      type: 'park_diagnostic',
      terminal: false,
      failPending: true,
    }));
    expect(sent.filter(m => m.type === 'restart')).toHaveLength(0);
    expect(reply).not.toHaveBeenCalled();
    expect(ds.cliStartupFailureReason).toContain('doubao login');
  });
});
