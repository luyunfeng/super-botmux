import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRegistry } from '../../plugins/deck/src/adapters/registry.js';
import { inboxCard } from '../../plugins/deck/src/feishu/cards.js';
import type { InboxItem } from '../../plugins/deck/src/core/attention-inbox.js';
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
  const bodies: any[] = [];
  const calls: string[][] = [];
  const run = vi.fn(async (cmd: string, args: string[], opts?: { input?: string }) => {
    bodies.push(opts?.input ? JSON.parse(opts.input) : undefined);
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
  const make = (registry?: import('../../plugins/deck/src/adapters/registry.js').EntryRegistry) => createNotifier({
    registry,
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
  return { make, run, calls, bodies, setNow: (n: number) => { now = n; } };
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
    expect(args).toContain('/open-apis/im/v1/messages');
    expect(args).not.toContainEqual(expect.stringContaining('?t=1'));
    expect(s.bodies[0]).toMatchObject({ receive_id: 'ou_me', msg_type: 'interactive' });
    const card = JSON.parse(s.bodies[0].content);
    expect(card.schema).toBe('2.0');
    expect(s.bodies[0].content).toContain('http://x/?t=1');
    expect(JSON.stringify(card)).toContain('继续吗? (y/n)');
    expect(s.bodies[0].uuid).toMatch(/^[0-9a-f]{1,50}$/);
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
    expect(s.calls).toHaveLength(0);
    await s.make(createRegistry({ herdr: {} as any })).onTick(tick([], turns));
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
    expect(JSON.stringify(s.bodies[0])).toContain('战报');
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
    expect(s.bodies.filter(Boolean)[0].receive_id).toBe('ou_auto');
    const bad = setup({ ownerOpenId: undefined }, async () => ({ code: 1, stdout: '', stderr: 'no' }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await bad.make().onTick(tick([blockedAgent(T0 - 120_000)]));
    expect(bad.calls.some(c => c.includes('/open-apis/im/v1/messages'))).toBe(false);
    spy.mockRestore();
  });

  it('sends the original excerpt for a finished turn', async () => {
    const s = setup({ onTurnDone: true });
    const turn: DeckEvent = {
      id: 'turn', ts: T0, kind: 'agent.turn', source: 'herdr', agent: 'herdr:w1:p1',
      text: '完成一轮', detail: 'RAW_TERMINAL_LINE',
    };
    await s.make(createRegistry({ herdr: {} as any })).onTick(tick([], [turn]));
    expect(s.bodies[0].content).toContain('RAW_TERMINAL_LINE');
  });

  it('skips fake-done turn notifications while background shell tasks are still running', async () => {
    const s = setup({ onTurnDone: true });
    const fakeDone: DeckEvent = {
      id: 't-bg', ts: T0, kind: 'agent.turn', source: 'herdr', agent: 'herdr:w1:p1', agentLabel: 'claude', text: '完成',
      detail: 'Running tests...\n2 task(s) running in background',
    };
    await s.make(createRegistry({ herdr: {} as any })).onTick(tick([], [fakeDone]));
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
    const card = JSON.parse(s.bodies[0].content);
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

it('suppresses Orca turn alerts and deduplicates alerts for a continuing wait', async () => {
  const { createRegistry } = await import('../../plugins/deck/src/adapters/registry.js');
  const s = setup({ onTurnDone: true });
  const n = s.make(createRegistry({ orca: {} as import('../../plugins/deck/src/types.js').OrcaClient }));
  const a = { ...blockedAgent(T0 - 120_000), key: 'orca:1', source: 'orca' };
  await n.onTick(tick([], [{ id: '1', ts: T0, kind: 'agent.turn', source: 'orca', agent: a.key, text: 'done' }]));
  expect(s.calls).toHaveLength(0);
  await n.onTick(tick([a]));
  await n.onTick(tick([{ ...a, status: 'needs_you' }]));
  expect(s.calls).toHaveLength(1);
});

it('hard quiet hours also block force pushes and recaps even when configured ranges are empty', async () => {
  const s = setup({ dailyRecapAt:'09:00' });
  for (const hours of [2,13]) {
    s.setNow(T0 + hours * 3600000);
    const n = s.make();
    await n.onTick(tick([blockedAgent(T0)]));
    expect(await n.notifyPersonalTriage?.({force:true})).toBe(false);
  }
  expect(s.run).not.toHaveBeenCalled();
});

it('batches P1 at two slots, sends urgent requests once and never pushes P2', async () => {
  const s = setup();
  const n = s.make();
  const r = tick([]);
  s.setNow(T0 - 2 * 3600000);
  r.snapshot.attentionInbox = [];
  await n.onOfficeTick!(r);
  r.snapshot.attentionInbox = (['P0','P1','P2'] as const).map(priority => ({
    id:priority, officeId:priority, correlationKey:priority, priority, firstSeen:T0, members:[priority],
    severity:'medium', title:'item-' + priority, kind:'office',
  }));
  for (const hours of [-1,0,0,1,6,6]) {
    s.setNow(T0 + hours * 3600000);
    if (hours === 6) r.snapshot.attentionInbox[1].since = T0 + 5 * 3600000;
    await n.onOfficeTick!(r);
  }
  expect(s.calls).toHaveLength(3);
  expect(JSON.stringify(s.bodies[0])).toContain('item-P0');
  expect(JSON.stringify(s.bodies[1])).toContain('item-P1');
  expect(JSON.stringify(s.bodies)).not.toContain('item-P2');
});

function office(id: string, since = T0): InboxItem {
  return { id, officeId: id, correlationKey: id, priority: 'P0', firstSeen: T0, since, members: [id],
    severity: 'high', kind: 'office', title: '故障-' + id };
}

it('silently baselines existing requests and suppresses delayed history and stale requests after restart', async () => {
  const s = setup();
  const r = tick([]);
  r.snapshot.attentionInbox = [office('baseline')];
  await s.make().onOfficeTick!(r);
  const n = s.make();
  r.snapshot.attentionInbox.push(office('late', T0 - 60_000));
  await n.onOfficeTick!(r);
  const later = T0 + 6 * 3600000;
  s.setNow(later);
  r.snapshot.attentionInbox.push(office('old', later - 7200001));
  await n.onOfficeTick!(r);
  expect(s.calls).toHaveLength(0);
  r.snapshot.attentionInbox.push(office('fresh', later));
  await n.onOfficeTick!(r);
  expect(s.calls).toHaveLength(1);
  expect(s.bodies[0].content).toContain('故障-fresh');
  expect(s.bodies[0].content).not.toMatch(/故障-(baseline|old|late)/);
});

it('sends one card per office P0 batch and persists all keys only after a successful retry', async () => {
  let fail = true;
  const s = setup({}, async () => fail ? { ...ok, code: 1 } : ok);
  const n = s.make();
  const r = tick([]);
  r.snapshot.attentionInbox = [];
  await n.onOfficeTick!(r);
  r.snapshot.attentionInbox = Array.from({ length: 7 }, (_, i) => office(String(i)));
  await n.onOfficeTick!(r);
  expect(s.calls).toHaveLength(1);
  fail = false;
  await Promise.all([n.onOfficeTick!(r), n.onOfficeTick!(r)]);
  expect(s.calls).toHaveLength(2);
  expect(s.bodies[0].uuid).toBe(s.bodies[1].uuid);
  expect(s.calls.flat().join(' ')).not.toContain('?t=');
  expect(s.bodies[1].content).toContain('http://x/?t=1');
  const card = JSON.parse(s.bodies[1].content);
  expect(card.body.elements.filter((x: any) => x.tag === 'interactive_container')).toHaveLength(5);
  expect(s.bodies[1].content).toContain('故障-4');
  expect(s.bodies[1].content).not.toContain('故障-5');
  expect(s.bodies[1].content).toContain('其余 2');
  r.snapshot.attentionInbox.reverse();
  await s.make().onOfficeTick!(r);
  expect(s.calls).toHaveLength(2);
});

it('builds clean interactive inbox cards with per-item callback IDs, safe links and a board fallback', () => {
  const item = { ...office('req'), title: '<card> @小甲(ou_abc123)  \n  排查</card>', who: '服务群 · 小乙',
    detail: '<at user_id="all"></at> @_all @所有人 延迟上升', url: 'https://applink.feishu.cn/message',
    briefKey: 'job', brief: { facts: ['命中入口'], paths: ['app.ts'], draft: '私有草稿' } };
  const card = inboxCard([item], 'https://deck.test/?t=private');
  const json = JSON.stringify(card);
  expect(json).not.toMatch(/ou_|card&gt;|<card>|@_all|@所有人|user_id|私有草稿/);
  for (const text of ['@小甲 排查', '服务群 · 小乙', '延迟上升', '命中入口', 'app.ts']) expect(json).toContain(text);
  const actions = JSON.parse(json).body.elements.flatMap((x: any) => x.elements ?? x)
    .flatMap((x: any) => x.columns ?? []).flatMap((x: any) => x.elements[0].behaviors);
  expect(actions).toEqual(expect.arrayContaining([
    { type: 'open_url', default_url: item.url },
    { type: 'open_url', default_url: 'https://deck.test/?t=private' },
    { type: 'callback', value: { action: 'deck.pa_dismiss', id: item.id } },
    { type: 'callback', value: { action: 'deck.pa_prerun', id: item.id } },
  ]));
  const fallback = JSON.stringify(inboxCard([{ ...office('other'), url: 'javascript:alert(1)' }]));
  expect(fallback).not.toMatch(/javascript:|pa_prerun/);
  expect(fallback).toContain('deck.view');
});
