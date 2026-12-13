import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAssistantCommand,
  cleanAssistantOutput,
  resolveAssistantSpec,
  resolvePreRunnerSpec,
  resolveFeishuDigestSpec,
  runAssistantPrompt,
  runFeishuDigestPrompt,
} from '../../plugins/deck/src/core/assistant.js';
import { DEFAULT_CONFIG, setConfigValue } from '../../plugins/deck/src/core/config.js';
import {
  loadAgentSummaries,
  parseAgentSummaryOutput,
  upsertAgentSummary,
} from '../../plugins/deck/src/core/agent-summaries.js';
import { agentsCard, sortAgents } from '../../plugins/deck/src/feishu/cards.js';
import { rankAdoptBots } from '../../plugins/deck/src/scan/botmux.js';
import type { AgentView, DeckConfig, DeckSnapshot, Exec } from '../../plugins/deck/src/types.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-agsum-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('agent summaries & feishu adopt ordering', () => {
  it('parses structured JSON summary and falls back cleanly on plain text', () => {
    const parsed = parseAgentSummaryOutput(
      '{"title":"二期评测集打分","brief":"6题实跑已导入后台跑分","history":["建二期评测集","导入6题实跑"],"nextInput":"目前不用管"}',
      'fin-coder',
      1000,
    );
    expect(parsed).toEqual({
      title: '二期评测集打分',
      brief: '6题实跑已导入后台跑分',
      history: ['建二期评测集', '导入6题实跑'],
      nextInput: '目前不用管',
      updatedAt: 1000,
    });

    const fallback = parseAgentSummaryOutput('- 核对完配置\n- 准备发布', 'fin-release', 2000);
    expect(fallback?.title).toBe('fin-release');
    expect(fallback?.brief).toBe('核对完配置');
    expect(fallback?.history).toEqual(['核对完配置', '准备发布']);
  });

  it('preserves a manually edited title when later auto-summaries arrive', () => {
    upsertAgentSummary(dir, 'herdr:w1:p1', {
      title: '手工定名',
      brief: '旧简介',
      history: ['第一轮'],
      updatedAt: 1000,
      manual: true,
    }, 1000);

    upsertAgentSummary(dir, 'herdr:w1:p1', {
      title: '自动新标题',
      brief: '新简介',
      history: ['第一轮', '第二轮'],
      nextInput: '确认是否合并',
      updatedAt: 2000,
    }, 2000);

    const saved = loadAgentSummaries(dir)['herdr:w1:p1'];
    expect(saved.title).toBe('手工定名');
    expect(saved.brief).toBe('新简介');
    expect(saved.history).toEqual(['第一轮', '第二轮']);
    expect(saved.nextInput).toBe('确认是否合并');
    expect(saved.manual).toBe(true);
  });

  it('orders agents by activity within the same status and prints direct /adopt command in Feishu card', () => {
    const a1: AgentView = {
      key: 'herdr:w1:p1', source: 'herdr', cli: 'agy', name: 'naa', title: 'naa', status: 'idle',
      paneId: 'w1:p1', turnsToday: 1, lastTurnAt: 100,
    };
    const a2: AgentView = {
      key: 'herdr:w1:p2', source: 'herdr', cli: 'agy', name: 'fin-coder', title: 'fin-coder', status: 'idle',
      paneId: 'w1:p2', turnsToday: 9, lastTurnAt: 500,
      adoptHint: { bots: ['boss'], command: '/adopt w1:p2' },
      summary: { title: '二期评测打分', brief: '后台6题跑分中', history: ['导入6题'], nextInput: '确认是否建集', updatedAt: 500 },
    };
    const sorted = sortAgents([a1, a2]);
    expect(sorted[0].key).toBe('herdr:w1:p2');

    const card = agentsCard({
      at: 600, cards: [], agents: sorted, branches: [], repos: [], attention: [],
      counts: { inbox: 0, todo: 0, doing: 0, review: 0, done: 0, dropped: 0 }, quip: '', health: { herdr: 'ok', botmux: 'ok', git: 'ok' },
    } as DeckSnapshot, 0, 600);
    const json = JSON.stringify(card);
    expect(json).toContain('二期评测打分');
    expect(json).toContain('后台6题跑分中');
    expect(json).toContain('@boss /adopt w1:p2');
    expect(json).toContain('确认是否建集');
  });
});

describe('default assistant config & runner', () => {
  it('uses separate development and Feishu defaults and respects engine switches', () => {
    expect(resolveAssistantSpec(DEFAULT_CONFIG)).toEqual({ cli: 'agy', model: 'gemini-4-hydrogen-low' });
    expect(resolvePreRunnerSpec(DEFAULT_CONFIG)).toEqual({ cli: 'agy', model: 'gemini-4-neon-medium' });
    expect(resolveFeishuDigestSpec(DEFAULT_CONFIG)).toEqual({ cli: 'doubao', model: '5', effort: 'high' });

    const offCfg: DeckConfig = setConfigValue(DEFAULT_CONFIG, 'assistant.cli', 'off');
    expect(resolveAssistantSpec(offCfg)).toBeUndefined();

    const claudeCfg = setConfigValue(setConfigValue(DEFAULT_CONFIG, 'assistant.cli', 'claude'), 'assistant.model', 'haiku');
    expect(resolveAssistantSpec(claudeCfg)).toEqual({ cli: 'claude', model: 'haiku' });
    expect(buildAssistantCommand({ cli: 'claude', model: 'haiku' }, '总结一下', n => `/bin/${n}`)).toEqual({
      bin: '/bin/claude',
      args: ['-p', '总结一下', '--no-session-persistence', '--output-format', 'text', '--model', 'haiku'],
    });

    expect(buildAssistantCommand({ cli: 'codex' }, '总结一下', n => `/bin/${n}`)).toEqual({
      bin: '/bin/codex',
      args: ['exec', '--skip-git-repo-check', '-s', 'read-only', '-C', '/tmp', '总结一下'],
    });

    expect(buildAssistantCommand({ cli: 'doubao', model: '5', effort: 'high' }, '归纳飞书消息', n => `/bin/${n}`)).toEqual({
      bin: '/bin/doubao',
      args: ['-p', '-', '--model', '5', '--effort', 'high', '-C', '/tmp'],
      env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
      input: '归纳飞书消息',
    });
    expect(cleanAssistantOutput('doubao', '{"type":"session","session_id":"123"}\n- 要点1\n- 要点2')).toBe('- 要点1\n- 要点2');

    const medCfg = setConfigValue(DEFAULT_CONFIG, 'feishuDigest.effort', 'medium');
    expect(resolveFeishuDigestSpec(medCfg)).toEqual({ cli: 'doubao', model: '5', effort: 'medium' });

    expect(() => setConfigValue(DEFAULT_CONFIG, 'assistant.cli', 'vim; echo')).toThrow();
    expect(() => setConfigValue(DEFAULT_CONFIG, 'feishuDigest.cli', 'vim')).toThrow();
    expect(() => setConfigValue(DEFAULT_CONFIG, 'feishuDigest.effort', 'ultra')).toThrow();
  });

  it('invokes exec with the configured Doubao Pro engine and returns cleaned stdout', async () => {
    const seen: Array<{ cmd: string; args: string[]; env?: Record<string, string | undefined>; input?: string }> = [];
    const exec: Exec = async (cmd, args, opts) => {
      seen.push({ cmd, args, ...(opts?.env ? { env: opts.env } : {}), ...(opts?.input !== undefined ? { input: opts.input } : {}) });
      if (cmd.endsWith('/doubao')) {
        return { code: 0, stdout: '{"type":"session","session_id":"99"}\n- 飞书要点\n', stderr: '' };
      }
      return { code: 0, stdout: '  总结结果  \n', stderr: '' };
    };
    const agyCfg = setConfigValue(setConfigValue(DEFAULT_CONFIG, 'assistant.cli', 'agy'), 'assistant.model', 'gemini-4-hydrogen-low');
    const out = await runAssistantPrompt(exec, agyCfg, 'hello', { resolveBin: n => `/opt/${n}` });
    expect(out).toBe('总结结果');
    const fdOut = await runFeishuDigestPrompt(exec, DEFAULT_CONFIG, '归纳', { resolveBin: n => `/opt/${n}` });
    expect(fdOut).toBe('- 飞书要点');
    expect(seen).toEqual([
      {
        cmd: '/opt/agy',
        args: ['-p', 'hello', '--model', 'gemini-4-hydrogen-low', '--disable-slash-commands', '--print-timeout', '25s', '--output-format', 'text'],
      },
      {
        cmd: '/opt/doubao',
        args: ['-p', '-', '--model', '5', '--effort', 'high', '-C', '/tmp'],
        env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
        input: expect.stringMatching(/doujie.*env_id: vm[\s\S]*归纳$/),
      },
    ]);
  });

  it('ranks dev bots ahead of ops bots for dev repos and prefers ops bots for ops dirs', () => {
    const bots = [
      { name: 'ops-boss', cli: 'antigravity', workingDir: '/home/u/botmux-boss' },
      { name: 'dev-coder', cli: 'antigravity', workingDir: '/home/u/code-work/workspace' },
    ];
    expect(rankAdoptBots(bots, 'antigravity', { cwd: '/data00/home/u/code-work/app-repo' })).toEqual(['dev-coder', 'ops-boss']);
    expect(rankAdoptBots(bots, 'antigravity', { cwd: '/data00/home/u/botmux-boss' })).toEqual(['ops-boss', 'dev-coder']);
  });
});

it('keeps Feishu cloud routing independent of custom summary and runner choices', async () => {
  const cfg = setConfigValue(setConfigValue(setConfigValue(DEFAULT_CONFIG, 'assistant.cli', 'team-ai'),
    'assistant.model', 'team/model'), 'assistant.effort', 'thorough');
  const calls: unknown[] = [];
  const exec: Exec = async (bin, args, opts) => {
    calls.push({ bin, args, input: opts?.input });
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const opts = { resolveBin: (n: string) => n };
  await runAssistantPrompt(exec, cfg, '进度', opts);
  await runFeishuDigestPrompt(exec, cfg, '私聊', opts);
  await runFeishuDigestPrompt(exec, setConfigValue(cfg, 'feishuDigest.enabled', 'false'), '私聊', opts);
  await runAssistantPrompt(exec, setConfigValue(cfg, 'assistant.enabled', 'false'), '进度', opts);
  expect(calls).toEqual([
    { bin: 'team-ai', args: ['-p', '进度', '--model', 'team/model', '--effort', 'thorough'] },
    expect.objectContaining({ bin: 'doubao', input: expect.stringMatching(/doujie.*env_id: vm[\s\S]*私聊$/) }),
  ]);
  expect(buildAssistantCommand({ cli: 'claude', effort: 'max' }, 'q').args).toContain('--effort');
  expect(buildAssistantCommand({ cli: 'codex', effort: 'xhigh' }, 'q').args).toContain('model_reasoning_effort="xhigh"');
});
