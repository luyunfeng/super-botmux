import { createRegistry } from '../../plugins/deck/src/adapters/registry.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createFeishuHandlers } from '../../plugins/deck/src/feishu/index.js';
import { saveTriagedPersonalActions } from '../../plugins/deck/src/core/personal-actions.js';
import { loadHotMemory } from '../../plugins/deck/src/core/personal-memory.js';
import type {
  AgentView, Card, DeckConfig, DeckEvent, DeckSnapshot, FeishuDeps, HerdrClient, PluginCardActionRequest,
} from '../../plugins/deck/src/types.js';

const NOW = Date.parse('2026-12-03T10:00:00+08:00');

function mkCard(over: Partial<Card> = {}): Card {
  return {
    id: 'T-0001', title: '修登录', status: 'doing', kind: 'fix', agents: [], links: [], tags: [],
    created: '2026-12-03T09:00:00+08:00', updated: '2026-12-03T09:00:00+08:00', body: '', ...over,
  };
}

const herdrAgent: AgentView = {
  key: 'herdr:w1:p1', source: 'herdr', cli: 'claude', title: '修登录', status: 'blocked', statusSince: NOW - 720_000,
  adoptHint: { bots: ['bot'], command: '/adopt w1:p1' }, paneId: 'w1:p1', workspace: 'hub', tab: 'dev',
};
const botmuxAgent: AgentView = {
  key: 'botmux:s1', source: 'botmux', cli: 'codex', title: '话题', status: 'working', feishuUrl: 'https://feishu.cn/t/1',
};

function setup(opts: { agents?: AgentView[]; orca?: import('../../plugins/deck/src/types.js').OrcaClient } = {}) {
  let seq = 1;
  const cards = new Map<string, Card>([['T-0001', mkCard()]]);
  const events: DeckEvent[] = [];
  const store = {
    home: '/x',
    listCards: () => [...cards.values()],
    getCard: (id: string) => cards.get(id),
    createCard: vi.fn((input: any) => {
      const c = mkCard({ id: `T-${String(++seq).padStart(4, '0')}`, ...input, agents: input.agents ?? [] });
      cards.set(c.id, c);
      return c;
    }),
    updateCard: vi.fn((id: string, patch: any) => {
      const c = cards.get(id);
      if (!c) throw new Error('no card');
      const next = { ...c, ...patch };
      cards.set(id, next);
      return next;
    }),
    appendEvent: vi.fn((e: any) => { events.push(e); return e; }),
    queryEvents: () => [],
    cardsVersion: () => 0,
  };
  const snapshot: DeckSnapshot = {
    at: NOW, cards: [...cards.values()], agents: opts.agents ?? [herdrAgent, botmuxAgent], branches: [], repos: [],
    attention: [{ id: 'a1', kind: 'agent-blocked', severity: 'high', title: 'claude 卡住了', agent: herdrAgent.key }],
    counts: { inbox: 0, todo: 0, doing: 1, review: 0, done: 0, dropped: 0 }, quip: '加油', health: { herdr: 'ok', botmux: 'ok', git: 'ok' },
  };
  const herdr = {
    readScreen: vi.fn(async () => 'line1\nline2'),
    prompt: vi.fn(async () => {}),
    sendKeys: vi.fn(async () => {}),
  };
  const deps: FeishuDeps = {
    registry: createRegistry({ orca: opts.orca, herdr: herdr as unknown as HerdrClient }),
    store: store as any,
    engine: { current: () => snapshot, tick: async () => ({ snapshot, newEvents: [], changed: false }) },
    config: () => ({ timezone: 'Asia/Shanghai', tone: 'snark' }) as DeckConfig,
    webUrl: () => 'http://x/?t=1',
    now: () => NOW,
  };
  const h = createFeishuHandlers(deps);
  const act = (actionName: string, value: Record<string, unknown> = {}, formValue: Record<string, unknown> = {}, canOperate = true) =>
    h.handleCardAction({
      schemaVersion: 1, eventId: null, larkAppId: 'cli', operator: {}, context: {}, actionName,
      action: { name: null, value: { action: actionName, ...value }, option: null, formValue },
      privileges: { canOperate },
    } as PluginCardActionRequest);
  const cmd = (args: string, canOperate = true) =>
    h.handleCommand({ schemaVersion: 1, larkAppId: 'cli', command: '/deck', args, privileges: { canOperate } });
  return { h, act, cmd, herdr, store, events, cards, snapshot, deps };
}

function actionsIn(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach(n => actionsIn(n, out));
  else if (node && typeof node === 'object') {
    const o = node as Record<string, unknown>;
    if (o.type === 'callback') out.push(String((o.value as any)?.action));
    Object.values(o).forEach(v => actionsIn(v, out));
  }
  return out;
}

describe('feishu handlers', () => {
  it('fails closed without canOperate', async () => {
    const { cmd, act } = setup();
    expect(await cmd('', false)).toEqual({ schemaVersion: 1, reply: { text: '只有这个机器人的管理员可以使用指挥台。' } });
    const r = await act('deck.view', { view: 'board' }, {}, false);
    expect(r.ack?.toast).toEqual({ type: 'error', content: '只有这个机器人的管理员可以使用指挥台。' });
    expect(r.ack?.card).toBeUndefined();
  });

  it('/deck replies with a board card whose callbacks are all deck.*', async () => {
    const { cmd } = setup();
    const r = await cmd('');
    const card = (r.reply as any).card;
    expect(card.schema).toBe('2.0');
    const actions = actionsIn(card);
    expect(actions.length).toBeGreaterThan(3);
    expect(actions.every(a => a.startsWith('deck.'))).toBe(true);
  });

  it('every view and screen card only carries deck.* callbacks', async () => {
    const { cmd, act } = setup();
    const cards = [
      (await cmd('agents')).reply, (await cmd('branches')).reply,
      (await act('deck.peek', { agent: herdrAgent.key })).ack?.card,
      (await act('deck.adopt', { agent: herdrAgent.key })).ack?.card,
    ];
    for (const c of cards) {
      const acts = actionsIn(c);
      expect(acts.length).toBeGreaterThan(0);
      expect(acts.every(a => a.startsWith('deck.'))).toBe(true);
    }
  });

  it('add and done reply with the card id', async () => {
    const { cmd, cards } = setup();
    expect((await cmd('add 写周报')).reply).toEqual({ text: '已记下 T-0002：写周报' });
    const done = await cmd('done 1 已上线');
    expect((done.reply as any).text).toContain('T-0001');
    expect(cards.get('T-0001')).toMatchObject({ status: 'done', outcome: '已上线' });
    expect(((await cmd('done 99')).reply as any).text).toContain('找不到');
  });

  it('unknown subcommand returns help', async () => {
    const { cmd } = setup();
    expect(((await cmd('wat')).reply as any).text).toContain('/deck add');
  });

  it('peek returns a screen card read with 60 lines', async () => {
    const { act, herdr } = setup();
    const r = await act('deck.peek', { agent: herdrAgent.key });
    expect(herdr.readScreen).toHaveBeenCalledWith('w1:p1', 60);
    expect(JSON.stringify(r.ack?.card)).toContain('line2');
  });

  it('prompt sends text and journals remote.prompt', async () => {
    const { act, herdr, events } = setup();
    const r = await act('deck.prompt', { agent: herdrAgent.key }, { text: '继续' });
    expect(herdr.prompt).toHaveBeenCalledWith('w1:p1', '继续');
    expect(events[0]).toMatchObject({ kind: 'remote.prompt', source: 'feishu', agent: herdrAgent.key, text: '飞书回复：继续' });
    expect(r.ack?.toast?.type).toBe('success');
    const empty = await act('deck.prompt', { agent: herdrAgent.key }, { text: '  ' });
    expect(empty.ack?.toast?.type).toBe('warning');
    expect(herdr.prompt).toHaveBeenCalledTimes(1);
  });

  it('keys outside the allowlist are rejected', async () => {
    const { act, herdr, events } = setup();
    expect((await act('deck.keys', { agent: herdrAgent.key, keys: 'rm' })).ack?.toast?.type).toBe('error');
    expect(herdr.sendKeys).not.toHaveBeenCalled();
    expect((await act('deck.keys', { agent: herdrAgent.key, keys: 'Enter' })).ack?.toast?.type).toBe('success');
    expect(herdr.sendKeys).toHaveBeenCalledWith('w1:p1', ['Enter']);
    expect(events[0].kind).toBe('remote.keys');
  });

  describe('slow or failing herdr', () => {
    for (const [action, method, extra] of [['deck.prompt', 'prompt', {}], ['deck.keys', 'sendKeys', { keys: 'Enter' }]] as const) {
      it(`${action}: a late ack after the guard still journals and the user is told it was submitted`, async () => {
        vi.useFakeTimers();
        try {
          const { act, herdr, events } = setup();
          let done!: () => void;
          (herdr as any)[method] = vi.fn(() => new Promise<void>(r => { done = r; }));
          const pending = act(action, { agent: herdrAgent.key, ...extra }, { text: 'please rebase' });
          await vi.advanceTimersByTimeAsync(2100);
          const r = await pending;
          expect(r.ack?.toast?.type).toBe('info');
          expect(r.ack?.toast?.content).toContain('刷新屏幕');
          expect(events).toHaveLength(0);
          done();
          await vi.advanceTimersByTimeAsync(0);
          expect(events.map(e => e.kind)).toEqual([action === 'deck.prompt' ? 'remote.prompt' : 'remote.keys']);
        } finally {
          vi.useRealTimers();
        }
      });

      it(`${action}: a rejected herdr call reports failure and journals nothing`, async () => {
        const { act, herdr, events } = setup();
        (herdr as any)[method] = vi.fn(async () => { throw new Error('boom'); });
        const r = await act(action, { agent: herdrAgent.key, ...extra }, { text: 'x' });
        expect(r.ack?.toast?.type).toBe('error');
        expect(events).toHaveLength(0);
      });
    }
  });

  describe('stale key buttons', () => {
    it('the screen card carries the agent statusSince in every key button', async () => {
      const { act } = setup();
      const card = JSON.stringify((await act('deck.peek', { agent: herdrAgent.key })).ack?.card);
      expect(card.match(new RegExp(`"since":${herdrAgent.statusSince}`, 'g'))?.length).toBeGreaterThanOrEqual(5);
    });

    it('refuses keys drawn for an older status and sends nothing', async () => {
      const { act, herdr, events } = setup();
      const r = await act('deck.keys', { agent: herdrAgent.key, keys: '1', since: herdrAgent.statusSince! - 5000 });
      expect(r.ack?.toast).toMatchObject({ type: 'warning', content: 'Agent 状态已变化，请先刷新屏幕' });
      expect(herdr.sendKeys).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
      const ok = await act('deck.keys', { agent: herdrAgent.key, keys: '1', since: herdrAgent.statusSince });
      expect(ok.ack?.toast?.type).toBe('success');
    });

    it('an agent without statusSince matches the "unknown" marker only', async () => {
      const bare = { ...herdrAgent, statusSince: undefined };
      const { act, herdr } = setup({ agents: [bare] });
      expect((await act('deck.keys', { agent: bare.key, keys: 'Enter', since: 12345 })).ack?.toast?.type).toBe('warning');
      expect((await act('deck.keys', { agent: bare.key, keys: 'Enter', since: 'unknown' })).ack?.toast?.type).toBe('success');
      expect(herdr.sendKeys).toHaveBeenCalledTimes(1);
    });

    it('prompt is still allowed whatever the status', async () => {
      const { act } = setup({ agents: [{ ...herdrAgent, status: 'working', statusSince: NOW }] });
      expect((await act('deck.prompt', { agent: herdrAgent.key }, { text: 'go' })).ack?.toast?.type).toBe('success');
    });
  });

  it('move updates the card and refreshes the board', async () => {
    const { act, cards } = setup();
    const r = await act('deck.move', { card: 'T-0001', status: 'review' });
    expect(cards.get('T-0001')?.status).toBe('review');
    expect(r.ack?.toast?.type).toBe('success');
    expect(JSON.stringify(r.ack?.card)).toContain('等我验收 1');
  });

  it('mkcard creates a linked card from the agent', async () => {
    const { act, store } = setup();
    const r = await act('deck.mkcard', { agent: herdrAgent.key });
    expect(store.createCard).toHaveBeenCalledWith(expect.objectContaining({ agents: [herdrAgent.key], status: 'todo' }), { source: 'feishu' });
    expect(r.ack?.toast?.type).toBe('success');
  });

  it('botmux agent peek points to the topic', async () => {
    const { act, herdr } = setup();
    const r = await act('deck.peek', { agent: botmuxAgent.key });
    expect(r.ack?.toast).toEqual({ type: 'info', content: '请在飞书话题里直接回复' });
    expect(JSON.stringify(r.ack?.card)).toContain('https://feishu.cn/t/1');
    expect(herdr.readScreen).not.toHaveBeenCalled();
  });

  it('missing agent and unknown action give warnings', async () => {
    const { act } = setup();
    expect((await act('deck.peek', { agent: 'herdr:gone' })).ack?.toast).toEqual({ type: 'warning', content: '这个 Agent 已经不在了，请刷新' });
    expect((await act('deck.nope')).ack?.toast?.type).toBe('warning');
  });

  it('replies within the budget when the engine never answers', async () => {
    vi.useFakeTimers();
    try {
      const { deps } = setup();
      const h = createFeishuHandlers({ ...deps, engine: { current: () => undefined, tick: () => new Promise(() => {}) } });
      const p = h.handleCommand({ schemaVersion: 1, larkAppId: 'c', command: '/deck', args: '', privileges: { canOperate: true } });
      await vi.advanceTimersByTimeAsync(2100);
      expect(await p).toEqual({ schemaVersion: 1, reply: { text: '指挥台还在启动，稍后再试。' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports /deck story & /deck mem interactive cards with dismiss, mkcard, add, archive, and cross-repo search', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'deck-feishu-story-'));
    try {
      const ws = join(tmp, 'proj-a');
      mkdirSync(join(ws, '.memory'), { recursive: true });
      writeFileSync(join(ws, '.memory', 'MEMORY.md'), '- [网关口径](gw.md) — 统一走灰度集群校验\n');

      saveTriagedPersonalActions(
        tmp,
        [{ id: 'meeting:m1', source: 'meeting', title: '确认编辑锁交互细节', who: '评审会', detail: '确认未保存修改如何处理', priority: 'high', url: 'https://feishu.cn/doc/1', createdAt: NOW }],
        'doubao · 5 (high)',
        NOW,
        [{ id: 'story:lock', topic: '编辑锁简化方案', status: 'active', summary: '改为任务级编辑锁', timeline: ['12-03 评审会敲定'], nextStep: '确认覆盖策略', sources: ['评审会'], url: 'https://feishu.cn/doc/1' }],
        ['编辑锁只做任务级不细拆节点'],
      );

      const trigger = vi.fn();
      const base = setup();
      base.store.home = tmp;
      const h = createFeishuHandlers({
        ...base.deps,
        repoPaths: () => [ws],
        triggerPersonalTriage: trigger,
      });
      const callCmd = (args: string) => h.handleCommand({ schemaVersion: 1, larkAppId: 'cli', command: '/deck', args, privileges: { canOperate: true } });
      const callAct = (actionName: string, value: Record<string, unknown> = {}, formValue: Record<string, unknown> = {}) =>
        h.handleCardAction({
          schemaVersion: 1, eventId: null, larkAppId: 'cli', operator: {}, context: {}, actionName,
          action: { name: null, value: { action: actionName, ...value }, option: null, formValue },
          privileges: { canOperate: true },
        } as PluginCardActionRequest);

      // 1. /deck story card
      const storyRes = await callCmd('story');
      const storyCard = (storyRes.reply as any).card;
      expect(storyCard.schema).toBe('2.0');
      expect(actionsIn(storyCard).every(a => a.startsWith('deck.'))).toBe(true);
      expect(JSON.stringify(storyCard)).toContain('编辑锁简化方案');
      expect(JSON.stringify(storyCard)).toContain('确认编辑锁交互细节');

      // 2. Accept memory suggestion right from card
      const sugRes = await callAct('deck.mem_sug_add', { i: 0 });
      expect(sugRes.ack?.toast?.type).toBe('success');
      expect(loadHotMemory(tmp).entries).toEqual(['编辑锁只做任务级不细拆节点']);

      // 3. Convert personal action to board card, then dismiss it
      const mkRes = await callAct('deck.pa_mkcard', { id: 'meeting:m1' });
      expect(mkRes.ack?.toast?.type).toBe('success');
      expect(base.store.createCard).toHaveBeenCalledWith(expect.objectContaining({ title: '确认编辑锁交互细节', status: 'todo' }), { source: 'feishu' });

      const disRes = await callAct('deck.pa_dismiss', { id: 'meeting:m1' });
      expect(disRes.ack?.toast?.type).toBe('success');
      expect(JSON.stringify(disRes.ack?.card)).not.toContain('确认编辑锁交互细节');

      // 4. Refresh triggers async callback
      const refRes = await callAct('deck.story_refresh');
      expect(refRes.ack?.toast?.type).toBe('info');
      expect(trigger).toHaveBeenCalledTimes(1);

      // 5. /deck mem add + archive + deep search across archive & repo .memory/
      const memAdd = await callAct('deck.mem_add', {}, { text: '财务项目对接人是张三' });
      expect(memAdd.ack?.toast?.type).toBe('success');
      expect(loadHotMemory(tmp).entries).toHaveLength(2);

      const archRes = await callAct('deck.mem_archive', { i: 0 });
      expect(archRes.ack?.toast?.type).toBe('success');
      expect(loadHotMemory(tmp).entries).toHaveLength(1);

      const searchArchive = await callCmd('mem 任务级');
      expect(JSON.stringify((searchArchive.reply as any).card)).toContain('按周冷归档命中');

      const searchRepo = await callAct('deck.mem_search', {}, { query: '灰度集群' });
      expect(JSON.stringify(searchRepo.ack?.card)).toContain('proj-a/MEMORY.md');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it('routes an Orca card reply to Orca and leaves terminal keys disabled', async () => {
  const a: AgentView = { key: 'orca:1', source: 'orca', paneId: 'orca_session_id:1', cli: 'codex', title: 'task', status: 'idle' };
  const prompt = vi.fn(async () => {});
  const orca: import('../../plugins/deck/src/types.js').OrcaClient = {
    async createWorktree() { throw new Error('unexpected worktree'); },
      async scanWorkspaces() { return {agents: [a], localDirs: []}; }, async listItems() { return []; },
    async readScreen() { return 'orca log'; }, prompt, async launch() { return '1'; },
  };
  const { act, cmd, deps, herdr } = setup({ agents: [a], orca });
  const card = (await act('deck.peek', {agent: a.key})).ack?.card;
  expect(JSON.stringify(card)).toContain('orca log');
  expect(actionsIn(card)).not.toContain('deck.keys');
  expect((await act('deck.prompt', {agent: a.key}, {text: 'go'})).ack?.toast?.type).toBe('success');
  expect(prompt).toHaveBeenCalledWith('orca_session_id:1', 'go');
  expect(herdr.prompt).not.toHaveBeenCalled();
  deps.dispatch = vi.fn(async () => ({ok: true, message: 'sent'}));
  await cmd('dispatch 1 codex', false);
  expect(deps.dispatch).not.toHaveBeenCalled();
  await cmd('dispatch 1 codex');
  expect(deps.dispatch).toHaveBeenCalledWith('T-0001', 'codex', undefined);
});

it('handles an office callback while the first development snapshot is unavailable', async () => {
  const {deps} = setup();
  const trigger = vi.fn();
  const tick = vi.fn(async () => {throw Error('offline');});
  const handlers = createFeishuHandlers({...deps,engine:{current:()=>undefined,tick},triggerPersonalTriage:trigger});
  await handlers.handleCardAction({actionName:'deck.story_refresh',action:{value:{}},privileges:{canOperate:true}} as PluginCardActionRequest);
  expect(trigger).toHaveBeenCalledOnce();
  expect(tick).not.toHaveBeenCalled();
});

it('authorizes manual pre-runs and forwards only the office ID to the engine', async () => {
  const { act, deps } = setup();
  const run = vi.fn(() => 'started' as const);
  deps.engine.requestPreRun = run;
  const value = { id: 'req', repo: '/untrusted', title: 'untrusted' };
  expect((await act('deck.pa_prerun', value, {}, false)).ack?.toast?.type).toBe('error');
  expect(run).not.toHaveBeenCalled();
  expect((await act('deck.pa_prerun', value)).ack?.toast?.type).toBe('success');
  expect(run.mock.calls).toEqual([['req']]);
});
