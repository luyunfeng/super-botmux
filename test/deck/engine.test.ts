import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore } from '../../plugins/deck/src/core/store.js';
import { createExec } from '../../plugins/deck/src/core/exec.js';
import { botmuxSessionVisible } from '../../plugins/deck/src/adapters/botmux.js';
import { createRegistry } from '../../plugins/deck/src/adapters/registry.js';
import { displayTitle } from '../../plugins/deck/src/adapters/herdr.js';
import { createEngine } from '../../plugins/deck/src/engine/reconcile.js';
import type {
  Actor, AgentStatus, Card, CardPatch, DeckConfig, DeckEvent, EventQuery, Exec, HerdrAgentRaw,
  HerdrClient, NewCard, NewDeckEvent, Store,
} from '../../plugins/deck/src/types.js';

const TZ = 'Asia/Shanghai';
const realExec = createExec();

function config(over: Partial<DeckConfig> = {}): DeckConfig {
  return {
    repos: [], ignoreRepos: [], autoDiscoverRepos: true, staleDays: 5, timezone: TZ, tone: 'plain',
    notify: { enabled: false, onBlocked: true, blockedAfterSec: 90, onTurnDone: false, quietHours: [] },
    web: { bind: '127.0.0.1', port: 9388 },
    ...over,
  };
}

function fakeStore(clock: () => number) {
  const cards = new Map<string, Card>();
  const events: DeckEvent[] = [];
  let seq = 0;
  const store: Store = {
    home: root,
    listCards: filter => [...cards.values()].filter(c => !filter?.status || filter.status.includes(c.status)),
    getCard: id => cards.get(id),
    createCard(input: NewCard) {
      const id = `T-${String(cards.size + 1).padStart(4, '0')}`;
      const iso = new Date(clock()).toISOString();
      const card: Card = {
        id, title: input.title, status: input.status ?? 'inbox', kind: input.kind ?? 'other', repo: input.repo,
        branch: input.branch, agents: input.agents ?? [], links: [], tags: [], due: input.due, created: iso, updated: iso, body: '',
      };
      cards.set(id, card);
      return card;
    },
    updateCard(id: string, patch: CardPatch, _actor: Actor, _note?: string, opts?: { ifStatus?: Card['status'][] }) {
      const c = cards.get(id);
      if (!c) throw new Error('unknown');
      if (opts?.ifStatus && !opts.ifStatus.includes(c.status)) return c;
      const next = { ...c, ...(patch as Partial<Card>) } as Card;
      cards.set(id, next);
      return next;
    },
    appendEvent(e: NewDeckEvent) {
      const ev: DeckEvent = { ...e, id: `ev${String(seq++).padStart(5, '0')}`, ts: e.ts ?? clock() };
      events.push(ev);
      return ev;
    },
    queryEvents(q: EventQuery) {
      return events
        .filter(e => (!q.since || e.ts >= q.since) && (!q.card || e.card === q.card) && (!q.agent || e.agent === q.agent) && (!q.kinds || q.kinds.includes(e.kind)))
        .sort((a, b) => b.ts - a.ts)
        .slice(0, q.limit ?? 200);
    },
    cardsVersion: () => 0,
  };
  return { store, cards, events };
}

function fakeHerdr() {
  const state = { agents: [] as HerdrAgentRaw[], screen: '', fail: false, reads: 0 };
  const client: HerdrClient = {
    available: async () => true,
    async listAgents() {
      if (state.fail) throw new Error('herdr agent list: down');
      return state.agents.map(a => ({ ...a }));
    },
    listWorkspaces: async () => [{ id: 'w1', label: 'finance' }],
    listTabs: async () => [{ id: 'w1:t1', workspaceId: 'w1', label: '主干' }],
    async readScreen() {
      state.reads++;
      return state.screen;
    },
    prompt: async () => {}, sendKeys: async () => {}, focus: async () => {},
    createTab: async () => ({ tabId: 't', paneId: 'p' }), startAgent: async () => {},
  };
  return { state, client };
}

let root: string;
let repo: string;
let now: number;
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=master', ...args], { cwd, encoding: 'utf8' });

function commit(message: string, file = `f${n++}.txt`) {
  writeFileSync(join(repo, file), message);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', message);
}

function agent(status: AgentStatus, over: Partial<HerdrAgentRaw> = {}): HerdrAgentRaw {
  return { paneId: 'w1:p1', tabId: 'w1:t1', workspaceId: 'w1', kind: 'claude', status, cwd: repo, title: '修复登录', ...over };
}

function setup(opts: { botmux?: (args: string[]) => string } = {}) {
  const clock = () => now;
  const fs = fakeStore(clock);
  const h = fakeHerdr();
  const statePath = join(root, 'state.json');
  const exec: Exec = opts.botmux
    ? (cmd, args, o) => (cmd === '/bin/botmux' ? Promise.resolve({ code: 0, stdout: opts.botmux!(args), stderr: '' }) : realExec(cmd, args, o))
    : realExec;
  const make = () =>
    createEngine({ store: fs.store, config: () => config(), exec, statePath, now: clock, registry: createRegistry({ exec, herdr: h.client, herdrIntervalMs: 0, botmuxBin: opts.botmux ? '/bin/botmux' : undefined }) });
  return { ...fs, h, make, statePath };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'deck-engine-')));
  repo = join(root, 'proj');
  mkdirSync(repo);
  git(repo, 'init');
  commit('init');
  now = Date.now();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('engine lifecycle events', () => {
  it('records a baseline without events, then journals a finished turn with a screen excerpt', async () => {
    const t = setup();
    t.h.state.agents = [agent('working')];
    t.h.state.screen = '\u001b[2m● 已修复登录超时\u001b[0m\n❯\n? for shortcuts';
    const engine = t.make();

    const first = await engine.tick();
    expect(first.newEvents).toEqual([]);
    expect(first.snapshot.agents[0]).toMatchObject({ key: 'herdr:w1:p1', status: 'working', workspace: 'finance', tab: '主干', repo, branch: 'master' });

    now += 60_000;
    t.h.state.agents = [agent('done')];
    const second = await engine.tick();
    expect(second.newEvents).toHaveLength(1);
    expect(second.newEvents[0]).toMatchObject({
      kind: 'agent.turn', source: 'herdr', agent: 'herdr:w1:p1', agentLabel: 'claude · finance/主干',
      text: 'claude · finance/主干 完成一轮：修复登录', detail: '● 已修复登录超时', tags: ['fix'],
    });
    expect(second.snapshot.agents[0]).toMatchObject({ turnsToday: 1, statusSince: now });
    expect(t.events).toHaveLength(1);

    const third = await engine.tick();
    expect(third.newEvents).toEqual([]);
    expect(third.changed).toBe(false);
  });

  it('raises a high attention for a blocked agent and journals it once', async () => {
    const t = setup();
    t.h.state.agents = [agent('working')];
    const engine = t.make();
    await engine.tick();
    now += 1000;
    t.h.state.agents = [agent('blocked')];
    t.h.state.screen = 'Do you want to proceed?\n❯ 1. Yes';
    const r = await engine.tick();
    expect(r.newEvents.map(e => e.kind)).toEqual(['agent.blocked']);
    expect(r.newEvents[0].detail).toContain('Do you want to proceed?');
    expect(r.snapshot.attention[0]).toMatchObject({ id: 'blocked:herdr:w1:p1', kind: 'agent-blocked', severity: 'high' });
    expect((await engine.tick()).newEvents).toEqual([]);
  });

  it('journals new and exited agents after the baseline, but not when the list call fails', async () => {
    const t = setup();
    t.h.state.agents = [agent('idle')];
    const engine = t.make();
    await engine.tick();

    t.h.state.agents = [agent('idle'), agent('idle', { paneId: 'w1:p2', title: '新窗格' })];
    expect((await engine.tick()).newEvents.map(e => e.kind)).toEqual(['agent.started']);

    t.h.state.fail = true;
    const failed = await engine.tick();
    expect(failed.newEvents).toEqual([]);
    expect(failed.snapshot.health.herdr).toBe('error');
    expect(failed.snapshot.agents).toHaveLength(2);

    t.h.state.fail = false;
    t.h.state.agents = [agent('idle')];
    expect((await engine.tick()).newEvents).toEqual([]);
    expect((await engine.tick()).newEvents).toEqual([]);
    const gone = await engine.tick();
    expect(gone.newEvents.map(e => [e.kind, e.agent])).toEqual([['agent.exited', 'herdr:w1:p2']]);
  });

  it('limits screen reads per tick', async () => {
    const t = setup();
    const many = (s: AgentStatus) => Array.from({ length: 8 }, (_, i) => agent(s, { paneId: `w1:p${i}` }));
    t.h.state.agents = many('working');
    const engine = t.make();
    await engine.tick();
    t.h.state.agents = many('done');
    const r = await engine.tick();
    expect(r.newEvents.filter(e => e.kind === 'agent.turn')).toHaveLength(8);
    expect(t.h.state.reads).toBeLessThanOrEqual(5);
  });

  it('does not repeat events after a restart with the persisted state', async () => {
    const t = setup();
    t.h.state.agents = [agent('working')];
    await t.make().tick();
    t.h.state.agents = [agent('done')];
    expect((await t.make().tick()).newEvents).toHaveLength(1);
    const restarted = t.make();
    const r = await restarted.tick();
    expect(r.newEvents).toEqual([]);
    expect(t.events.filter(e => e.kind === 'agent.turn')).toHaveLength(1);
  });

  it('journals botmux session turns every third tick', async () => {
    let turn = 'working';
    const body = () =>
      JSON.stringify({ daemons: [{ larkAppId: 'a', sessions: [{ identity: { sessionId: 's1', larkAppId: 'a', botName: '小A', feishuThreadLink: 'https://t/1' }, cli: { id: 'claude-code' }, turn, closed: false, workingDirectory: repo }] }] });
    const t = setup({ botmux: body });
    const engine = t.make();
    const first = await engine.tick();
    expect(first.snapshot.agents.find(a => a.key === 'botmux:s1')).toMatchObject({ status: 'working', title: '小A 话题', feishuUrl: 'https://t/1', repo });
    turn = 'idle';
    expect((await engine.tick()).newEvents).toEqual([]);
    expect((await engine.tick()).newEvents).toEqual([]);
    now += 30_000;
    const r = await engine.tick();
    expect(r.newEvents).toEqual([expect.objectContaining({ kind: 'session.turn', source: 'botmux', data: { url: 'https://t/1' } })]);
  });
});

describe('engine herdr flapping and crash recovery', () => {
  it('ignores a pane missing from one or two lists: no exit, no new start, original since kept', async () => {
    const t = setup();
    t.h.state.agents = [agent('idle')];
    const engine = t.make();
    await engine.tick();
    now += 10_000;
    t.h.state.agents = [agent('blocked')];
    await engine.tick();
    const since = now;
    for (let i = 0; i < 2; i++) {
      now += 10_000;
      t.h.state.agents = [];
      expect((await engine.tick()).newEvents).toEqual([]);
    }
    now += 10_000;
    t.h.state.agents = [agent('blocked')];
    const back = await engine.tick();
    expect(back.newEvents).toEqual([]);
    expect(back.snapshot.agents[0]).toMatchObject({ status: 'blocked', statusSince: since });
    // the miss counter restarts: two more absences still do not exit it
    for (let i = 0; i < 2; i++) {
      t.h.state.agents = [];
      expect((await engine.tick()).newEvents).toEqual([]);
    }
    expect(t.events.map(e => e.kind)).toEqual(['agent.blocked']);
  });

  it('does not journal a turn twice when the persisted state is older than the journal', async () => {
    const t = setup();
    t.h.state.agents = [agent('working', { stateSeq: 5 })];
    await t.make().tick();
    const stale = readFileSync(t.statePath, 'utf8');
    t.h.state.agents = [agent('done', { stateSeq: 6 })];
    expect((await t.make().tick()).newEvents).toHaveLength(1);
    expect(t.events[0].data).toMatchObject({ seq: 6 });
    // crash between journal append and state save: the old state comes back
    writeFileSync(t.statePath, stale);
    const again = await t.make().tick();
    expect(again.newEvents).toEqual([]);
    expect(t.events.filter(e => e.kind === 'agent.turn')).toHaveLength(1);
    // a genuinely new turn (new seq) still journals
    t.h.state.agents = [agent('working', { stateSeq: 7 })];
    await t.make().tick();
    t.h.state.agents = [agent('done', { stateSeq: 8 })];
    expect((await t.make().tick()).newEvents).toHaveLength(1);
  });
});

describe('engine auto-move uses the real store', () => {
  function realSetup() {
    const home = join(root, 'deck');
    mkdirSync(join(home, 'state'), { recursive: true });
    const store = createStore({ home, tz: TZ, now: () => now });
    const h = fakeHerdr();
    const engine = createEngine({ store, config: () => config(), exec: realExec, registry: createRegistry({ herdrIntervalMs: 0, herdr: h.client }), statePath: join(home, 'state', 'scan.json'), now: () => now });
    return { store, h, engine };
  }

  it('does not overwrite a human edit made while the tick was running', async () => {
    const { store, h, engine } = realSetup();
    const card = store.createCard({ title: '登录', status: 'todo', agents: ['herdr:w1:p1'] }, { source: 'user' });
    h.state.agents = [agent('idle')];
    await engine.tick();
    h.state.agents = [agent('working')];
    const list = h.client.listAgents;
    h.client.listAgents = async () => {
      const r = await list();
      store.updateCard(card.id, { status: 'done', outcome: 'shipped' }, { source: 'user' }); // mid-tick, after the card list was read
      return r;
    };
    await engine.tick();
    expect(store.getCard(card.id)).toMatchObject({ status: 'done', outcome: 'shipped' });
    expect(store.queryEvents({ card: card.id, kinds: ['card.moved'] }).map(e => e.source)).toEqual(['user']);
  });

  it('moves the card on the transition only, so a card the user parked stays parked', async () => {
    const { store, h, engine } = realSetup();
    const card = store.createCard({ title: '登录', status: 'todo', agents: ['herdr:w1:p1'] }, { source: 'user' });
    h.state.agents = [agent('idle')];
    await engine.tick();
    h.state.agents = [agent('working')];
    await engine.tick();
    expect(store.getCard(card.id)?.status).toBe('doing');
    store.updateCard(card.id, { status: 'todo' }, { source: 'user' });
    await engine.tick();
    await engine.tick();
    expect(store.getCard(card.id)?.status).toBe('todo');
    // a new work turn (idle → working) moves it again
    h.state.agents = [agent('idle')];
    await engine.tick();
    h.state.agents = [agent('working')];
    await engine.tick();
    expect(store.getCard(card.id)?.status).toBe('doing');
  });
});

describe('engine cards and attention', () => {
  it('does not link default-branch work by branch name even before the first git scan finishes', async () => {
    const t = setup();
    t.store.createCard({ title: '主干上的旧卡', status: 'todo', repo, branch: 'master' }, { source: 'user' });
    t.h.state.agents = [agent('working')];
    const first = await t.make().tick();
    expect(first.snapshot.agents[0].card).toBeUndefined();
  });

  it('moves a todo card to doing once its linked agent works', async () => {
    const t = setup();
    const card = t.store.createCard({ title: '登录', status: 'todo', agents: ['herdr:w1:p1'] }, { source: 'user' });
    t.h.state.agents = [agent('idle')];
    const engine = t.make();
    await engine.tick();
    expect(t.cards.get(card.id)?.status).toBe('todo');
    t.h.state.agents = [agent('working')];
    const r = await engine.tick();
    expect(t.cards.get(card.id)?.status).toBe('doing');
    expect(r.snapshot.cards.find(c => c.id === card.id)?.status).toBe('doing');
    expect(r.snapshot.counts.doing).toBeGreaterThanOrEqual(1);
    expect(r.snapshot.agents[0].card).toBe(card.id);
  });

  it('builds attention items by severity, with stable ids and answered questions removed', async () => {
    const t = setup();
    const review = t.store.createCard({ title: '验收我', status: 'review' }, { source: 'agent' });
    const due = t.store.createCard({ title: '今天交', status: 'todo', due: new Date(now + 8 * 3_600_000).toISOString().slice(0, 10) }, { source: 'user' });
    const asked = t.store.createCard({ title: '要问', status: 'doing' }, { source: 'user' });
    t.store.appendEvent({ kind: 'question', source: 'agent', text: '用哪个库？', card: asked.id });
    const answeredCard = t.store.createCard({ title: '已答', status: 'doing' }, { source: 'user' });
    t.store.appendEvent({ kind: 'question', source: 'agent', text: '旧问题', card: answeredCard.id, ts: now - 1000 });
    t.store.appendEvent({ kind: 'note', source: 'user', text: '用 A', card: answeredCard.id, ts: now - 500 });
    t.h.state.agents = [agent('done', { cwd: root })];
    const r = await t.make().tick();
    const ids = r.snapshot.attention.map(a => a.id);
    expect(ids).toContain(`review:${review.id}`);
    expect(ids).toContain(`due:${due.id}`);
    expect(ids.some(i => i.startsWith('question:'))).toBe(true);
    expect(r.snapshot.attention.filter(a => a.kind === 'question')).toHaveLength(1);
    expect(ids).toContain('done:herdr:w1:p1');
    const sev = r.snapshot.attention.map(a => a.severity);
    expect(sev).toEqual([...sev].sort((a, b) => ['high', 'medium', 'low'].indexOf(a) - ['high', 'medium', 'low'].indexOf(b)));
  });

  it('flags unfiled agent work on the default branch until a card claims the agent explicitly', async () => {
    const t = setup();
    t.h.state.agents = [agent('working')];
    const engine = t.make();
    await engine.tick({ git: true });
    t.h.state.agents = [agent('done')];
    const r = await engine.tick();
    const unfiled = r.snapshot.attention.find(a => a.kind === 'unfiled-activity');
    expect(unfiled).toMatchObject({ id: `unfiled:${repo}:master`, severity: 'low' });
    // The default branch is shared; naming it on a card does not claim the work.
    t.store.createCard({ title: '只写了分支', status: 'doing', repo, branch: 'master' }, { source: 'user' });
    expect((await engine.tick()).snapshot.attention.some(a => a.kind === 'unfiled-activity')).toBe(true);
    t.store.createCard({ title: '认领', status: 'doing', repo, branch: 'master', agents: ['herdr:w1:p1'] }, { source: 'user' });
    const after = await engine.tick();
    expect(after.snapshot.attention.some(a => a.kind === 'unfiled-activity')).toBe(false);
  });

  it('adds an adopt hint when a bot can take over the agent kind', async () => {
    const botsPath = join(root, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([{ name: '小A', cliId: 'claude-code', defaultWorkingDir: repo, secret: 'x' }]));
    const t = setup();
    t.h.state.agents = [agent('idle')];
    const engine = createEngine({ store: t.store, config: () => config(), exec: realExec, registry: createRegistry({ herdr: t.h.client, botsJsonPath: botsPath }), statePath: t.statePath, now: () => now });
    const r = await engine.tick();
    expect(r.snapshot.agents[0].adoptHint).toEqual({ bots: ['小A'], command: '/adopt w1:p1', cli: 'claude-code' });
    expect(JSON.stringify(r.snapshot)).not.toContain('"secret"');
  });
});

describe('engine git', () => {
  it('journals branch and commit events only after the per-repo baseline', async () => {
    const t = setup();
    t.h.state.agents = [agent('idle')];
    const card = t.store.createCard({ title: '登录', status: 'doing', repo, branch: 'fix/T-1-login' }, { source: 'user' });
    const engine = t.make();
    const first = await engine.tick();
    expect(first.newEvents).toEqual([]);
    expect(first.snapshot.repos).toEqual([expect.objectContaining({ path: repo, defaultBranch: 'master' })]);

    git(repo, 'checkout', '-b', 'fix/T-1-login');
    commit('修复 登录超时');
    commit('docs: 补充说明 [T-0001]');
    now += 1000;
    const r = await engine.tick({ git: true });
    const kinds = r.newEvents.map(e => e.kind);
    expect(kinds).toContain('branch.created');
    expect(r.newEvents.filter(e => e.kind === 'commit').map(e => [e.text, e.card])).toEqual([
      ['修复 登录超时', card.id],
      ['docs: 补充说明 [T-0001]', card.id],
    ]);

    commit('修复 再来一个');
    const r2 = await engine.tick({ git: true });
    const c = r2.newEvents.filter(e => e.kind === 'commit');
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ source: 'git', repo, branch: 'fix/T-1-login', card: card.id, text: '修复 再来一个', tags: ['fix'] });
    expect(c[0].data?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(c[0].ts).toBeLessThanOrEqual(Date.now());

    git(repo, 'checkout', 'master');
    git(repo, 'merge', '--no-ff', '-m', 'merge', 'fix/T-1-login');
    const r3 = await engine.tick({ git: true });
    const k3 = r3.newEvents.map(e => e.kind);
    expect(k3).toContain('branch.merged');
    expect(r3.newEvents.filter(e => e.kind === 'commit').map(e => e.text)).toEqual(['merge']);
    expect(r3.snapshot.branches.find(b => b.name === 'fix/T-1-login')?.flags).toContain('merged');

    git(repo, 'branch', '-d', 'fix/T-1-login');
    const r4 = await engine.tick({ git: true });
    expect(r4.newEvents.map(e => e.kind)).toEqual(['branch.deleted']);
  });

  it('keeps the previous repo state and journals nothing while a repo scan fails', async () => {
    const t = setup();
    t.h.state.agents = [agent('idle')];
    git(repo, 'branch', 'feat/a');
    let failMerged = false;
    const flaky: Exec = (cmd, args, o) =>
      failMerged && args.includes('--merged') ? Promise.resolve({ code: -1, stdout: '', stderr: 'timeout' }) : realExec(cmd, args, o);
    const engine = createEngine({ store: t.store, config: () => config(), exec: flaky, registry: createRegistry({ herdr: t.h.client }), statePath: t.statePath, now: () => now });
    await engine.tick({ git: true });
    for (let i = 0; i < 2; i++) {
      failMerged = true;
      const bad = await engine.tick({ git: true });
      expect(bad.snapshot.health.git).toBe('partial');
      expect(bad.newEvents).toEqual([]);
      failMerged = false;
      const good = await engine.tick({ git: true });
      expect(good.snapshot.health.git).toBe('ok');
      expect(good.newEvents).toEqual([]);
    }
    expect(t.events.filter(e => e.kind === 'branch.merged')).toEqual([]);
  });

  it('journals branch.merged once per branch head even if the merged flag flaps', async () => {
    const t = setup();
    t.h.state.agents = [agent('idle')];
    git(repo, 'checkout', '-b', 'feat/x');
    commit('x');
    git(repo, 'checkout', 'master');
    const engine = t.make();
    await engine.tick({ git: true });
    const merges = () => t.events.filter(e => e.kind === 'branch.merged').length;
    git(repo, 'merge', '--ff-only', 'feat/x');
    await engine.tick({ git: true });
    expect(merges()).toBe(1);
    git(repo, 'reset', '--hard', 'HEAD~1'); // master falls back: feat/x unmerged again
    await engine.tick({ git: true });
    git(repo, 'merge', '--ff-only', 'feat/x'); // merged again at the same head
    await engine.tick({ git: true });
    expect(merges()).toBe(1);
  });

  it('does not duplicate commits after a restart', async () => {
    const t = setup();
    t.h.state.agents = [agent('idle')];
    await t.make().tick({ git: true });
    commit('feat: 新功能');
    const a = await t.make().tick({ git: true });
    expect(a.newEvents.filter(e => e.kind === 'commit')).toHaveLength(1);
    const b = await t.make().tick({ git: true });
    expect(b.newEvents).toEqual([]);
  });

  it('flags orphan and stale branches in the snapshot and keeps ticks without git fast', async () => {
    git(repo, 'checkout', '-b', 'old');
    commit('老提交');
    git(repo, 'checkout', 'master');
    const t = setup();
    t.h.state.agents = [agent('idle')];
    const engine = t.make();
    now += 30 * 86_400_000;
    const first = await engine.tick();
    const old = first.snapshot.branches.find(b => b.name === 'old')!;
    expect(old.flags).toEqual(expect.arrayContaining(['stale', 'orphan']));
    expect(first.snapshot.quip).toBeTruthy();
    const start = performance.now();
    await engine.tick();
    expect(performance.now() - start).toBeLessThan(300);
  });
});

describe('displayTitle', () => {
  const ctx = { kind: 'agy', name: 'fin-coder', tab: '开发', workspace: 'workbench', cwd: '/data00/home/u/code-work/workbench-project/open-api-dev', repo: '/data00/home/u/code-work/workbench-project/open-api-dev' };
  it('replaces shell prompts, empty titles and the cwd with name, then tab, then kind', () => {
    expect(displayTitle('luyunfeng.3@n37-254-093: /data00/home/luyunfeng.3/code-work/workbench-project/open-api-dev', ctx)).toBe('fin-coder');
    expect(displayTitle('luyunfeng.3@n37-254-093 /data00/x', ctx)).toBe('fin-coder');
    expect(displayTitle('', { ...ctx, name: undefined })).toBe('开发');
    expect(displayTitle(ctx.cwd, { ...ctx, name: undefined, tab: undefined })).toBe('agy');
  });
  it('strips a trailing project suffix only when it names the repo, cwd or workspace', () => {
    expect(displayTitle('排查 pi 底层模型报错 | super-mario', { kind: 'codex', repo: '/a/super-mario' })).toBe('排查 pi 底层模型报错');
    expect(displayTitle('排查 | w', { kind: 'codex', workspace: 'w' })).toBe('排查');
    expect(displayTitle('排查 | other', { kind: 'codex', repo: '/a/super-mario' })).toBe('排查 | other');
  });
  it('keeps a normal title', () => {
    expect(displayTitle('修复登录', ctx)).toBe('修复登录');
  });
});

describe('engine botmux sessions', () => {
  const sess = (id: string, extra: Record<string, unknown>) => ({ identity: { sessionId: id, larkAppId: 'a', botName: '小A' }, cli: { id: 'claude-code' }, closed: false, ...extra });
  it('uses the task summary as title and hides sessions idle for over a day', async () => {
    const hour = 3_600_000;
    const body = (args: string[]) => {
      expect(args).toContain('--include-task');
      return JSON.stringify({ daemons: [{ larkAppId: 'a', sessions: [
        sess('fresh', { turn: 'idle', lastActivityAt: now - hour, task: { kind: 'delivered', at: now - hour, summary: '文档已重做，打开第一屏就是行动清单：' } }),
        sess('old', { turn: 'idle', lastActivityAt: now - 30 * hour }),
        sess('oldTaskNew', { turn: 'idle', lastActivityAt: now - 30 * hour, task: { at: now - hour } }),
        sess('busy', { turn: 'working', lastActivityAt: now - 30 * hour }),
      ] }] });
    };
    const r = await setup({ botmux: body }).make().tick();
    const ags = r.snapshot.agents.filter(a => a.source === 'botmux');
    expect(ags.map(a => a.key).sort()).toEqual(['botmux:busy', 'botmux:fresh', 'botmux:oldTaskNew']);
    expect(ags.find(a => a.key === 'botmux:fresh')?.title).toBe('文档已重做，打开第一屏就是行动清单：');
    expect(ags.find(a => a.key === 'botmux:busy')?.title).toBe('小A 话题');
  });
  it('visibility uses the injected time', () => {
    expect(botmuxSessionVisible({ sessionId: 's', larkAppId: 'a', turn: 'idle', lastActivityAt: 0 }, 25 * 3_600_000)).toBe(false);
  });
  it('puts the summary in the session.turn text', async () => {
    let turn = 'working';
    const body = () => JSON.stringify({ daemons: [{ larkAppId: 'a', sessions: [sess('s1', { turn, workingDirectory: repo, task: { summary: '做完了' } })] }] });
    const engine = setup({ botmux: body }).make();
    await engine.tick();
    turn = 'idle';
    await engine.tick();
    await engine.tick();
    now += 30_000;
    const r = await engine.tick();
    expect(r.newEvents[0]).toMatchObject({ kind: 'session.turn', text: '小A 完成一轮：做完了' });
  });
});

describe('engine honest status age', () => {
  it('leaves the age unknown at baseline, then sets real times', async () => {
    const t = setup();
    t.h.state.agents = [agent('done')];
    const engine = t.make();
    const first = await engine.tick();
    expect(first.snapshot.agents[0].statusSince).toBeUndefined();
    now += 60_000;
    expect((await engine.tick()).snapshot.agents[0].statusSince).toBeUndefined();
    now += 60_000;
    t.h.state.agents = [agent('working'), agent('idle', { paneId: 'w1:p2' })];
    const r = await engine.tick();
    expect(r.snapshot.agents.find(a => a.key === 'herdr:w1:p1')?.statusSince).toBe(now);
    expect(r.snapshot.agents.find(a => a.key === 'herdr:w1:p2')?.statusSince).toBe(now);
  });
  it('ignores unknown ages in the blocked stats', async () => {
    const t = setup();
    t.h.state.agents = [agent('blocked')];
    const r = await t.make().tick();
    expect(r.snapshot.agents[0].statusSince).toBeUndefined();
    expect(r.snapshot.attention.find(a => a.kind === 'agent-blocked')?.since).toBeUndefined();
  });
});

describe('engine custom watch directories and worktree agents', () => {
  it('expands a parent directory in config.repos, deduplicates worktree agents, and picks up newly added repos on forced rescan', async () => {
    const ws = join(root, 'my-ws');
    const repoB = join(ws, 'svc-b');
    mkdirSync(repoB, { recursive: true });
    git(repoB, 'init');
    writeFileSync(join(repoB, 'b.txt'), 'b');
    git(repoB, 'add', '.');
    git(repoB, 'commit', '-m', 'init b');

    const wtDir = join(ws, 'proj-wt');
    git(repo, 'worktree', 'add', wtDir, '-b', 'feat/wt-agent');

    const clock = () => now;
    const fs = fakeStore(clock);
    const h = fakeHerdr();
    h.state.agents = [agent('working', { cwd: wtDir })];
    const cfg = config({ repos: [ws, join(root, 'missing-dir')], autoDiscoverRepos: false });
    const engine = createEngine({
      store: fs.store,
      config: () => cfg,
      exec: realExec,
      registry: createRegistry({ herdr: h.client }),
      statePath: join(root, 'state-ws.json'),
      now: clock,
    });

    const first = await engine.tick({ git: true });
    const okRepos = first.snapshot.repos.filter(r => !r.error).map(r => r.path).sort();
    expect(okRepos).toEqual([repo, repoB].sort());
    expect(first.snapshot.repos.find(r => r.path === join(root, 'missing-dir'))?.error).toBeTruthy();

    // Agent running inside the linked worktree is matched to the main repo's branch
    const wtBranch = first.snapshot.branches.find(b => b.repo === repo && b.name === 'feat/wt-agent');
    expect(wtBranch?.agents).toEqual(['herdr:w1:p1']);
    expect(first.snapshot.agents[0].repo).toBe(repo);
    expect(first.snapshot.agents[0].branch).toBe('feat/wt-agent');

    // Creating a new repo inside the watched parent dir is discovered immediately on forced rescan
    const repoC = join(ws, 'svc-c');
    mkdirSync(repoC, { recursive: true });
    git(repoC, 'init');
    writeFileSync(join(repoC, 'c.txt'), 'c');
    git(repoC, 'add', '.');
    git(repoC, 'commit', '-m', 'init c');

    const rescanned = await engine.tick({ git: true });
    expect(rescanned.snapshot.repos.filter(r => !r.error).map(r => r.path).sort()).toEqual([repo, repoB, repoC].sort());
  });
});

it('merges Orca and Herdr while a missing Herdr backs off and recovers', async () => {
  const t = setup();
  let polls = 0;
  let status: AgentStatus = 'working';
  let itemStatus = 'working';
  const engine = createEngine({
    store: t.store, statePath: t.statePath, config: () => config(), exec: realExec, now: () => now,
    registry: createRegistry({ herdr: { ...t.h.client, async listAgents() {
      polls++;
      if (polls === 2) throw new Error('no herdr server is running at /tmp/herdr.sock');
      return [agent('idle')];
    } },
    orca: {
      async createWorktree() { throw new Error('unexpected worktree'); },
      async scanWorkspaces() { return {agents: [{key: 'orca:1', source: 'orca', cli: 'codex', title: 'task', status}], localDirs: []}; },
      async listItems() { return [{id: 'item', status: itemStatus, title: 'review', bot: 'bot'}]; },
      async readScreen() { return ''; }, async prompt() {}, async launch() { return undefined; },
    } }),
  });
  expect((await engine.tick()).snapshot.agents.map(a => a.source)).toEqual(['orca', 'herdr']);
  now += 20_000;
  status = 'blocked';
  expect((await engine.tick()).newEvents).toMatchObject([{source: 'orca', kind: 'agent.blocked'}]);
  expect(polls).toBe(1);
  now += 80_000;
  itemStatus = 'needs_you';
  const down = await engine.tick();
  expect(down.snapshot.health).toMatchObject({herdr: 'absent', orca: 'ok'});
  expect(down.newEvents).toMatchObject([{source: 'orca', kind: 'orca.item'}]);
  expect(down.snapshot.attention.some(a => a.id === 'orca-item:item')).toBe(true);
  now += 90_000;
  await engine.tick();
  expect(polls).toBe(2);
  now += 90_000;
  expect((await engine.tick()).snapshot.health.herdr).toBe('ok');
  expect(polls).toBe(3);
});

it('reconciles a registered read-only entry while another scan is still pending', async () => {
  const { EntryRegistry } = await import('../../plugins/deck/src/adapters/registry.js');
  const t = setup();
  let finish!: () => void;
  let pendingScans = 0;
  let status: AgentStatus = 'working';
  const registry = new EntryRegistry([
    {
      id: 'slow', label: 'Slow', keyPrefix: 'slow:', dispatchKinds: [], capabilities: { scanAgents: true, notifyOnTurnDone: false },
      intervalMs: 1_000, maxBackoffMs: 30_000,
      async scanAgents() {
        pendingScans++;
        await new Promise<void>(resolve => { finish = resolve; });
        return { agents: [] };
      },
    },
    {
      id: 'mock-entry', label: 'Test', keyPrefix: 'mock-entry:', dispatchKinds: [], intervalMs: 1_000, maxBackoffMs: 30_000,
      capabilities: { scanAgents: true, readScreen: true, sendKeys: true, focus: true, notifyOnTurnDone: false },
      async scanAgents() {
        return { agents: [{ key: 'mock-entry:a', source: 'mock-entry', cli: 'mock', title: 'work', status }] };
      },
      async readScreen() { throw new Error('address required'); },
    },
  ]);
  const engine = createEngine({ registry, store: t.store, config: () => config(), statePath: t.statePath, exec: realExec, now: () => now });
  const first = await engine.tick();
  expect(first.snapshot.agents[0].capabilities?.readScreen).toBeFalsy();
  expect(first.snapshot.agents[0].capabilities?.focus).toBeFalsy();
  expect(first.snapshot.agents[0].capabilities?.sendKeys).toBeFalsy();
  now += 1_000;
  status = 'blocked';
  const blocked = await engine.tick();
  expect(blocked.newEvents).toMatchObject([{ kind: 'agent.blocked', source: 'mock-entry' }]);
  now += 1_000;
  status = 'needs_you';
  const equivalent = await engine.tick();
  expect(equivalent.newEvents).toEqual([]);
  expect(equivalent.snapshot.agents[0].statusSince).toBe(blocked.snapshot.agents[0].statusSince);
  now += 1_000;
  status = 'done';
  expect((await engine.tick()).snapshot.attention).toEqual([]);
  expect(pendingScans).toBe(1);
  finish();
});

it('journals a new blocked pane with its excerpt and folds the adopted pane', async () => {
  const t = setup();
  const engine = t.make();
  await engine.tick();
  t.h.state.agents = [agent('blocked')];
  t.h.state.screen = '● choose A';
  expect((await engine.tick()).newEvents).toContainEqual(expect.objectContaining({ kind: 'agent.blocked', detail: '● choose A' }));
  let turn = 'working';
  const adopted = setup({ botmux: () => JSON.stringify({ daemons: [{ sessions: [{
    identity: {sessionId: 's'}, backend: { adopted: true, sessionName: 'w1:p1' }, cli: {id:'claude-code'}, turn, workingDirectory: repo,
  }] }] }) });
  adopted.h.state.agents = [agent('working')];
  const e = adopted.make();
  expect((await e.tick()).snapshot.agents).toMatchObject([{key:'botmux:s', adopted:true}]);
  now += 31_000;
  turn = 'idle';
  adopted.h.state.agents = [agent('done')];
  expect((await e.tick()).newEvents.map(x => x.kind)).toEqual(['session.turn']);
});

it('counts short completed Orca turns, folds workers, tolerates empty items and survives restart', async () => {
  const { createOrcaClient } = await import('../../plugins/deck/src/scan/orca.js');
  const t = setup();
  let answer = 'a', item = 'active';
  const orca = createOrcaClient(async (_, args) => {
    const result = args[0] === 'worktree' ? {worktrees:[{path:repo, agents:[
      {paneKey:'a',orcaSessionId:'1',state:'idle',updatedAt:now,lastAssistantMessage:answer},
      {paneKey:'b',parentPaneKey:'a',state:'done'},
    ]}]} : args[1] === 'list' ? {bots:[{name:'test'}]} : {items:item ? [{uid:'x',title:'review',status:item}] : []};
    return {code:0,stdout:JSON.stringify({ok:true,result}),stderr:''};
  });
  const make = () => createEngine({ registry:createRegistry({orca}), exec:realExec, config:()=>config(), store:t.store, statePath:t.statePath, now:()=>now });
  const engine = make();
  expect((await engine.tick()).snapshot.agents).toMatchObject([{key:'orca:1',workerCount:1}]);
  now += 61_000;
  answer = 'b'; item = '';
  expect((await engine.tick()).newEvents.map(x => x.kind)).toEqual(['agent.turn']);
  now += 61_000;
  item = 'active';
  expect((await engine.tick()).newEvents).toEqual([]);
  expect((await make().tick()).newEvents).toEqual([]);
  now += 61_000;
  item = 'needs_you';
  expect((await make().tick()).newEvents).toMatchObject([{kind:'orca.item'}]);
});
