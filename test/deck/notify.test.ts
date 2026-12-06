import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotifier } from '../../plugins/deck/src/feishu/index.js';
import { saveTriagedPersonalActions } from '../../plugins/deck/src/core/personal-actions.js';
import type {
  AgentView, DeckConfig, DeckEvent, DeckSnapshot, ExecResult, Recap, TickResult,
} from '../../plugins/deck/src/types.js';

const T0 = Date.parse('2026-12-03T10:00:00+08:00');
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-notify-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ok: ExecResult = { code: 0, stdout: '{"ok":true}', stderr: '' };

function blockedAgent(since: number): AgentView {
  return { key: 'herdr:w1:p1', source: 'herdr', cli: 'claude', title: '修登录', status: 'blocked', statusSince: since, paneId: 'w1:p1' };
}

function tick(agents: AgentView[], newEvents: DeckEvent[] = []): TickResult {
  const snapshot = {
    at: 0, cards: [], agents, branches: [], repos: [], attention: [],
    counts: { inbox: 0, todo: 0, doing: 0, review: 0, done: 0, dropped: 0 }, quip: '', health: {},
  } as unknown as DeckSnapshot;
  return { snapshot, newEvents, changed: true };
}

function setup(over: Partial<DeckConfig['notify']> = {}, exec?: (c: string, a: string[]) => Promise<ExecResult>) {
  let now = T0;
  const notify = { enabled: true, larkProfile: 'p1', ownerOpenId: 'ou_me', onBlocked: true, blockedAfterSec: 90, onTurnDone: false, quietHours: [], ...over };
  const calls: string[][] = [];
  const run = vi.fn(async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return exec ? exec(cmd, args) : ok;
  });
  const recap = {
    recapRange: (name: any, n: number) => ({ name, from: n - 1, to: n, label: '今天' }),
    buildRecap: () => ({
      range: { name: 'today', from: 0, to: 1, label: '今天' }, doneCards: [], fixes: ['修了登录'], features: [], commitsByRepo: [],
      agentTurns: [], unfiled: [], branchIssues: [], quip: '', markdown: '',
    }) as Recap,
  };
  const make = () => createNotifier({
    exec: run,
    config: () => ({ timezone: 'Asia/Shanghai', tone: 'plain', notify }) as unknown as DeckConfig,
    store: {
      home: dir,
      queryEvents: () => [{ id: 'e0', ts: 1, kind: 'agent.blocked', source: 'herdr', agent: 'herdr:w1:p1', text: 'x', detail: '继续吗? (y/n)' }],
      listCards: () => [],
    } as any,
    statePath: join(dir, 'state', 'notify.json'),
    now: () => now,
    webUrl: () => 'http://x/?t=1',
    recap,
  });
  return { make, run, calls, setNow: (n: number) => { now = n; } };
}

describe('notifier', () => {
  it('does nothing when disabled or profile missing', async () => {
    const a = setup({ enabled: false });
    await a.make().onTick(tick([blockedAgent(T0 - 600_000)]));
    const b = setup({ larkProfile: undefined });
    await b.make().onTick(tick([blockedAgent(T0 - 600_000)]));
    expect(a.run).not.toHaveBeenCalled();
    expect(b.run).not.toHaveBeenCalled();
  });

  it('waits for the blocked threshold, then sends once with the right args', async () => {
    const s = setup();
    const n = s.make();
    await n.onTick(tick([blockedAgent(T0 - 30_000)]));
    expect(s.run).not.toHaveBeenCalled();
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.calls).toHaveLength(1);
    const [cmd, ...args] = s.calls[0];
    expect(cmd).toBe('lark-cli');
    expect(args.slice(0, 9)).toEqual(['--profile', 'p1', 'im', '+messages-send', '--as', 'bot', '--user-id', 'ou_me', '--msg-type']);
    expect(args[9]).toBe('interactive');
    const card = JSON.parse(args[args.indexOf('--content') + 1]);
    expect(card.schema).toBe('2.0');
    expect(JSON.stringify(card)).toContain('继续吗? (y/n)');
    expect(args[args.indexOf('--idempotency-key') + 1]).toMatch(/^[0-9a-f]{1,50}$/);
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.calls).toHaveLength(1);
  });

  it('a new notifier with the same state file does not resend', async () => {
    const s = setup();
    await s.make().onTick(tick([blockedAgent(T0 - 120_000)]));
    await s.make().onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.calls).toHaveLength(1);
  });

  it('does not notify a blocked agent whose age is unknown until the status changes', async () => {
    const s = setup();
    const unknown = { ...blockedAgent(0), statusSince: undefined };
    await s.make().onTick(tick([unknown]));
    expect(s.run).not.toHaveBeenCalled();
    await s.make().onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.run).toHaveBeenCalled();
  });

  it('counts an agent without statusSince from the first time it was seen blocked', async () => {
    const s = setup();
    const unknown = { ...blockedAgent(0), statusSince: undefined };
    await s.make().onTick(tick([unknown]));
    expect(s.run).not.toHaveBeenCalled();
    s.setNow(T0 + 60_000);
    await s.make().onTick(tick([unknown])); // new notifier: first-seen survives a restart
    expect(s.run).not.toHaveBeenCalled();
    s.setNow(T0 + 100_000);
    const n = s.make();
    await n.onTick(tick([unknown]));
    expect(s.calls).toHaveLength(1);
    s.setNow(T0 + 200_000);
    await n.onTick(tick([unknown]));
    expect(s.calls).toHaveLength(1);
    // unblocked then blocked again = a new episode
    await n.onTick(tick([{ ...unknown, status: 'working' }]));
    s.setNow(T0 + 300_000);
    await n.onTick(tick([unknown]));
    s.setNow(T0 + 420_000);
    await n.onTick(tick([unknown]));
    expect(s.calls).toHaveLength(2);
  });

  it('backs off a failing daily recap: 10 min between tries, gives up after 3 for the day', async () => {
    const s = setup({ dailyRecapAt: '09:00' }, async () => ({ code: 1, stdout: '', stderr: 'token expired' }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const n = s.make();
      await n.onTick(tick([]));
      expect(s.calls).toHaveLength(1);
      s.setNow(T0 + 60_000);
      await n.onTick(tick([]));
      expect(s.calls).toHaveLength(1);
      s.setNow(T0 + 11 * 60_000);
      await n.onTick(tick([]));
      expect(s.calls).toHaveLength(2);
      s.setNow(T0 + 22 * 60_000);
      await n.onTick(tick([]));
      expect(s.calls).toHaveLength(3);
      expect(err.mock.calls.filter(c => String(c[0]).includes('每日战报'))).toHaveLength(1);
      s.setNow(T0 + 60 * 60_000);
      await n.onTick(tick([]));
      expect(s.calls).toHaveLength(3);
      s.setNow(T0 + 24 * 3_600_000);
      await n.onTick(tick([]));
      expect(s.calls).toHaveLength(4);
    } finally {
      err.mockRestore();
    }
  });

  it('a new blocked episode (new statusSince) notifies again', async () => {
    const s = setup();
    const n = s.make();
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    await n.onTick(tick([blockedAgent(T0 - 100_000)]));
    expect(s.calls).toHaveLength(2);
  });

  it('quiet hours hold blocked sends, then send afterwards', async () => {
    const s = setup({ quietHours: ['10:00-11:00'] });
    const n = s.make();
    await n.onTick(tick([blockedAgent(T0 - 600_000)]));
    expect(s.run).not.toHaveBeenCalled();
    s.setNow(T0 + 3_600_000);
    await n.onTick(tick([blockedAgent(T0 - 600_000)]));
    expect(s.calls).toHaveLength(1);
  });

  it('turn notifications are sent when enabled, capped at 5, and dropped in quiet hours', async () => {
    const turns = Array.from({ length: 7 }, (_, i): DeckEvent => ({
      id: `t${i}`, ts: T0, kind: 'agent.turn', source: 'herdr', agent: 'herdr:w1:p1', agentLabel: 'claude', text: `干完 ${i}`,
    }));
    const s = setup({ onTurnDone: true });
    await s.make().onTick(tick([], turns));
    expect(s.calls).toHaveLength(5);
    const q = setup({ onTurnDone: true, quietHours: ['09:00-11:00'] });
    await q.make().onTick(tick([], turns));
    expect(q.run).not.toHaveBeenCalled();
  });

  it('daily recap is sent once per local day after the set time', async () => {
    const s = setup({ dailyRecapAt: '18:00' });
    const n = s.make();
    await n.onTick(tick([]));
    expect(s.run).not.toHaveBeenCalled();
    s.setNow(Date.parse('2026-12-03T18:05:00+08:00'));
    await n.onTick(tick([]));
    await n.onTick(tick([]));
    expect(s.calls).toHaveLength(1);
    expect(JSON.stringify(s.calls[0])).toContain('战报');
    s.setNow(Date.parse('2026-12-04T18:05:00+08:00'));
    await s.make().onTick(tick([]));
    expect(s.calls).toHaveLength(2);
  });

  it('a failed send is retried on the next tick', async () => {
    let fail = true;
    const s = setup({}, async () => (fail ? { code: 1, stdout: '', stderr: 'boom' } : ok));
    const n = s.make();
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.calls).toHaveLength(1);
    fail = false;
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.calls).toHaveLength(2);
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.calls).toHaveLength(2);
  });

  it('a {ok:false} reply counts as failure', async () => {
    const s = setup({}, async () => ({ code: 0, stdout: '{"ok":false}', stderr: '' }));
    const n = s.make();
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(s.calls).toHaveLength(2);
  });

  it('resolves the owner via auth status once and never throws on failure', async () => {
    const s = setup({ ownerOpenId: undefined }, async (_c, args) =>
      args.includes('auth') ? { code: 0, stdout: '{"identities":{"user":{"openId":"ou_auto"}}}', stderr: '' } : ok);
    const n = s.make();
    await n.onTick(tick([blockedAgent(T0 - 120_000)]));
    await n.onTick(tick([blockedAgent(T0 - 100_000)]));
    expect(s.calls.filter(c => c.includes('auth'))).toHaveLength(1);
    expect(s.calls.find(c => c.includes('+messages-send'))).toContain('ou_auto');
    const bad = setup({ ownerOpenId: undefined }, async () => ({ code: 1, stdout: '', stderr: 'no' }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await bad.make().onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(bad.calls.some(c => c.includes('+messages-send'))).toBe(false);
    spy.mockRestore();
  });

  it('uses plain-language summary on turn done, hides raw snippet, and falls back when summarize fails', async () => {
    const calls: string[][] = [];
    const run = vi.fn(async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return ok;
    });
    const notify = { enabled: true, larkProfile: 'p1', ownerOpenId: 'ou_me', onBlocked: true, blockedAfterSec: 90, onTurnDone: true, quietHours: [] };
    const turn: DeckEvent = {
      id: 't-sum-1', ts: T0, kind: 'agent.turn', source: 'herdr', agent: 'herdr:w1:p1', agentLabel: 'claude', text: '完成', detail: 'RAW_TERMINAL_LINE',
    };
    const withSummary = createNotifier({
      exec: run,
      config: () => ({ timezone: 'Asia/Shanghai', tone: 'plain', notify }) as unknown as DeckConfig,
      store: { queryEvents: () => [], listCards: () => [] } as any,
      statePath: join(dir, 'state', 'notify-sum.json'),
      now: () => T0,
      summarize: async () => '- **干了什么**：完成了接口校验\n- **现在怎样**：已自测通过\n- **要不要你管**：不用管',
    });
    await withSummary.onTick(tick([], [turn]));
    expect(calls).toHaveLength(1);
    const card1 = JSON.parse(calls[0][calls[0].indexOf('--content') + 1]);
    expect(card1.header.template).toBe('green');
    expect(JSON.stringify(card1)).toContain('完成了接口校验');
    expect(JSON.stringify(card1)).not.toContain('RAW_TERMINAL_LINE');

    const withFailure = createNotifier({
      exec: run,
      config: () => ({ timezone: 'Asia/Shanghai', tone: 'plain', notify }) as unknown as DeckConfig,
      store: { queryEvents: () => [], listCards: () => [] } as any,
      statePath: join(dir, 'state', 'notify-fail.json'),
      now: () => T0,
      summarize: async () => { throw new Error('summary boom'); },
    });
    await withFailure.onTick(tick([], [{ ...turn, id: 't-sum-2' }]));
    expect(calls).toHaveLength(2);
    const card2 = JSON.parse(calls[1][calls[1].indexOf('--content') + 1]);
    expect(JSON.stringify(card2)).toContain('RAW_TERMINAL_LINE');
  });

  it('skips fake-done turn notifications while background shell tasks are still running', async () => {
    const s = setup({ onTurnDone: true });
    const fakeDone: DeckEvent = {
      id: 't-bg', ts: T0, kind: 'agent.turn', source: 'herdr', agent: 'herdr:w1:p1', agentLabel: 'claude', text: '完成',
      detail: 'Running tests...\n2 task(s) running in background',
    };
    await s.make().onTick(tick([], [fakeDone]));
    expect(s.calls).toHaveLength(0);
  });

  it('pushes interactive storyline card once for new high-priority/meeting actions and dedupes repeat runs', async () => {
    saveTriagedPersonalActions(
      dir,
      [{ id: 'meeting:m9', source: 'meeting', title: '确认方案上线窗口', who: '周会', priority: 'high', createdAt: T0 }],
      'doubao · 5 (high)',
      T0,
      [{ id: 'story:launch', topic: '上线窗口对齐', status: 'active', summary: '周会确定下周二上线', timeline: [], sources: ['周会'] }],
    );

    const s = setup({ onPersonalTriage: true });
    const n = s.make();
    expect(await n.notifyPersonalTriage?.()).toBe(true);
    expect(s.calls).toHaveLength(1);
    const card = JSON.parse(s.calls[0][s.calls[0].indexOf('--content') + 1]);
    expect(card.schema).toBe('2.0');
    expect(JSON.stringify(card)).toContain('确认方案上线窗口');
    expect(JSON.stringify(card)).toContain('deck.pa_dismiss');

    // Second run with same unseen items does NOT spam
    expect(await n.notifyPersonalTriage?.()).toBe(false);
    expect(s.calls).toHaveLength(1);

    // Explicit force push sends immediately
    expect(await n.notifyPersonalTriage?.({ force: true })).toBe(true);
    expect(s.calls).toHaveLength(2);

    // Respects onPersonalTriage: false when not forced
    const off = setup({ onPersonalTriage: false });
    expect(await off.make().notifyPersonalTriage?.()).toBe(false);
    expect(off.calls).toHaveLength(0);
  });
});
