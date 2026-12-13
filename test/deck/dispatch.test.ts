import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRegistry } from '../../plugins/deck/src/adapters/registry.js';
import { buildDispatchPrompt, dispatchCard } from '../../plugins/deck/src/service/dispatch.js';
import type { Card, DeckEvent, Exec, HerdrClient, OrcaClient, NewDeckEvent } from '../../plugins/deck/src/types.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-dispatch-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function makeCard(over: Partial<Card> = {}): Card {
  return {
    id: 'T-0042', title: 'Fix adopt orphan', status: 'todo', kind: 'fix', repo: join(dir, 'proj'),
    agents: [], links: [], tags: [], created: '', updated: '', body: '笔记内容', ...over,
  };
}

function setup(card: Card, opts: { branchExists?: boolean; liveNames?: string[] } = {}) {
  const calls: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    if (args.includes('rev-parse')) return { code: opts.branchExists ? 0 : 1, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const rec = { tabs: [] as any[], started: [] as any[], prompts: [] as [string, string][] };
  const herdr = {
    listWorkspaces: async () => [{ id: 'w1', label: 'other' }, { id: 'w2', label: 'proj' }],
    createTab: async (o: any) => { rec.tabs.push(o); return { tabId: 'w2:t1', paneId: 'w2:p9' }; },
    listAgents: async () => (opts.liveNames ?? []).map(name => ({ paneId: 'x', tabId: 'x', workspaceId: 'x', kind: 'claude', status: 'idle', name })),
    startAgent: async (o: any) => { rec.started.push(o); },
    prompt: async (t: string, text: string) => { rec.prompts.push([t, text]); },
  } as unknown as HerdrClient;
  const updates: any[] = [];
  const events: NewDeckEvent[] = [];
  const store = {
    getCard: (id: string) => (id === card.id ? structuredClone(card) : undefined),
    updateCard: (id: string, patch: any, actor: any, note?: string, o?: { ifStatus?: string[] }) => {
      updates.push({ id, patch, actor, note, o });
      if (o?.ifStatus && !o.ifStatus.includes(card.status)) return card;
      Object.assign(card, patch);
      return card;
    },
    appendEvent: (e: NewDeckEvent) => { events.push(e); return e as DeckEvent; },
  } as any;
  return { calls, rec, herdr, registry: createRegistry({ herdr }), store, updates, events, exec };
}

describe('dispatchCard', () => {
  it('refuses a card without repo', async () => {
    const s = setup(makeCard({ repo: undefined }));
    const r = await dispatchCard({ ...s, cardId: 'T-0042', kind: 'claude' });
    expect(r.ok).toBe(false);
    expect(s.rec.tabs).toHaveLength(0);
  });

  it('runs no git operation without worktree and uses the repo as cwd', async () => {
    const card = makeCard();
    const s = setup(card);
    const r = await dispatchCard({ ...s, cardId: card.id, kind: 'claude' });
    expect(r.ok).toBe(true);
    expect(s.calls).toHaveLength(0);
    expect(s.rec.tabs[0]).toMatchObject({ workspaceId: 'w2', cwd: card.repo, label: 'T42 Fix adopt orphan' });
    expect(s.rec.started[0]).toMatchObject({ name: 't42-claude', kind: 'claude', paneId: 'w2:p9', timeoutMs: 60000 });
    expect(s.rec.prompts[0][0]).toBe('t42-claude');
    expect(s.rec.prompts[0][1]).toContain('deck context');
  });

  it('creates a worktree with a new branch from the default branch', async () => {
    const card = makeCard();
    const s = setup(card);
    const r = await dispatchCard({ ...s, cardId: card.id, kind: 'codex', worktree: true, defaultBranchOf: async () => 'master' });
    const wt = `${card.repo}-worktrees/T42-fix-adopt-orphan`;
    expect(r).toMatchObject({ ok: true, worktreePath: wt, paneId: 'w2:p9' });
    expect(s.calls.at(-1)).toEqual(['-C', card.repo, 'worktree', 'add', '-b', 'fix/T42-fix-adopt-orphan', wt, 'master']);
    expect(s.rec.tabs[0].cwd).toBe(wt);
    expect(card).toMatchObject({ status: 'doing', agents: ['herdr:w2:p9'], branch: 'fix/T42-fix-adopt-orphan', worktree: wt });
    expect(s.events.at(-1)).toMatchObject({ kind: 'dispatch', card: 'T-0042', agent: 'herdr:w2:p9' });
  });

  it('reuses an existing branch', async () => {
    const card = makeCard({ branch: 'feat/x' });
    const s = setup(card, { branchExists: true });
    const r = await dispatchCard({ ...s, cardId: card.id, kind: 'claude', worktree: true });
    expect(r.ok).toBe(true);
    expect(s.calls.at(-1)).toEqual(['-C', card.repo, 'worktree', 'add', r.worktreePath, 'feat/x']);
  });

  it('refuses an existing worktree directory', async () => {
    const card = makeCard();
    mkdirSync(`${card.repo}-worktrees/T42-fix-adopt-orphan`, { recursive: true });
    const s = setup(card);
    const r = await dispatchCard({ ...s, cardId: card.id, kind: 'claude', worktree: true });
    expect(r.ok).toBe(false);
    expect(s.rec.tabs).toHaveLength(0);
  });

  it('adds a numeric suffix when the agent name is taken', async () => {
    const card = makeCard();
    const s = setup(card, { liveNames: ['t42-claude', 't42-claude-2'] });
    await dispatchCard({ ...s, cardId: card.id, kind: 'claude' });
    expect(s.rec.started[0].name).toBe('t42-claude-3');
  });

  it('returns ok:false when herdr fails and does not touch the card', async () => {
    const card = makeCard();
    const s = setup(card);
    (s.herdr as any).startAgent = async () => { throw new Error('boom'); };
    const r = await dispatchCard({ ...s, cardId: card.id, kind: 'claude' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('boom');
    expect(s.updates).toHaveLength(0);
  });
});

describe('dispatchCard races and half-done states', () => {
  it('keeps the user edits made during a slow startAgent', async () => {
    const card = makeCard({ agents: ['herdr:pX'] });
    const s = setup(card);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    (s.herdr as any).startAgent = async () => { await gate; };
    const p = dispatchCard({ ...s, cardId: card.id, kind: 'codex' });
    await new Promise(r => setTimeout(r, 10));
    Object.assign(card, { status: 'done', agents: ['herdr:pX', 'herdr:pY'], branch: 'feat/user-chosen', doneAt: 'x' });
    release();
    expect((await p).ok).toBe(true);
    expect(card.status).toBe('done');
    expect(card.branch).toBe('feat/user-chosen');
    expect(card.doneAt).toBe('x');
    expect(card.agents).toEqual(['herdr:pX', 'herdr:pY', 'herdr:w2:p9']);
    for (const u of s.updates) expect(Object.keys(u.patch)).not.toContain('title');
  });

  it('does not overwrite a branch the user set while the agent was starting', async () => {
    const card = makeCard();
    const s = setup(card);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    (s.herdr as any).startAgent = async () => { await gate; };
    const p = dispatchCard({ ...s, cardId: card.id, kind: 'claude', worktree: true, defaultBranchOf: async () => 'main' });
    await new Promise(r => setTimeout(r, 10));
    expect(card.branch).toBe('fix/T42-fix-adopt-orphan');
    card.branch = 'feat/user-chosen';
    release();
    await p;
    expect(card.branch).toBe('feat/user-chosen');
  });

  it('moves only inbox/todo cards to doing', async () => {
    const card = makeCard({ status: 'inbox' });
    const s = setup(card);
    await dispatchCard({ ...s, cardId: card.id, kind: 'claude' });
    expect(card.status).toBe('doing');
    const review = makeCard({ status: 'review' });
    const s2 = setup(review);
    await dispatchCard({ ...s2, cardId: review.id, kind: 'claude' });
    expect(review.status).toBe('review');
  });

  it('rejects a bad agent name before creating a worktree or tab', async () => {
    const card = makeCard();
    const s = setup(card);
    const r = await dispatchCard({ ...s, cardId: card.id, kind: 'Bad Kind', worktree: true });
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
    expect(s.rec.tabs).toHaveLength(0);
  });

  it('records the worktree on the card when createTab fails, and a retry reuses it', async () => {
    const card = makeCard();
    const s = setup(card);
    s.exec = (async (_c: string, args: string[]) => {
      s.calls.push(args);
      if (args.includes('rev-parse')) return { code: 1, stdout: '', stderr: '' };
      if (args.includes('add')) mkdirSync(args[args.indexOf('-b') + 2], { recursive: true });
      return { code: 0, stdout: '', stderr: '' };
    }) as Exec;
    const wt = `${card.repo}-worktrees/T42-fix-adopt-orphan`;
    const create = (s.herdr as any).createTab;
    (s.herdr as any).createTab = async () => { throw new Error('no server'); };
    const r1 = await dispatchCard({ ...s, cardId: card.id, kind: 'claude', worktree: true, defaultBranchOf: async () => 'main' });
    expect(r1.ok).toBe(false);
    expect(existsSync(wt)).toBe(true);
    expect(card).toMatchObject({ worktree: wt, branch: 'fix/T42-fix-adopt-orphan' });
    (s.herdr as any).createTab = create;
    const gitCalls = s.calls.length;
    const r2 = await dispatchCard({ ...s, cardId: card.id, kind: 'claude', worktree: true });
    expect(r2.ok).toBe(true);
    expect(s.calls.length).toBe(gitCalls);
    expect(s.rec.tabs[0].cwd).toBe(wt);
  });

  it('closes the tab when startAgent or prompt fails', async () => {
    for (const failing of ['startAgent', 'prompt'] as const) {
      const card = makeCard();
      const s = setup(card);
      const closed: string[] = [];
      (s.herdr as any).closeTab = async (id: string) => { closed.push(id); };
      (s.herdr as any)[failing] = async () => { throw new Error('boom'); };
      const r = await dispatchCard({ ...s, cardId: card.id, kind: 'claude' });
      expect(r.ok).toBe(false);
      expect(closed).toEqual(['w2:t1']);
      expect(card.agents).toEqual([]);
    }
  });

  it('still reports failure when closeTab itself throws', async () => {
    const card = makeCard();
    const s = setup(card);
    (s.herdr as any).closeTab = async () => { throw new Error('close failed'); };
    (s.herdr as any).startAgent = async () => { throw new Error('boom'); };
    const r = await dispatchCard({ ...s, cardId: card.id, kind: 'claude' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('boom');
  });
});

describe('buildDispatchPrompt', () => {
  it('carries the card facts and the working rules', () => {
    const p = buildDispatchPrompt(makeCard({ branch: 'fix/a' }), '别动配置');
    for (const part of ['T-0042', 'Fix adopt orphan', '笔记内容', 'fix/a', '别动配置', 'deck context', 'deck log', 'review']) {
      expect(p).toContain(part);
    }
  });
});

it('links an Orca dispatch to the card and skips Herdr tab creation', async () => {
  const card = makeCard();
  const s = setup(card);
  const orca = {
    async createWorktree() { throw new Error('unexpected worktree'); },
      async scanWorkspaces() { return {agents: [], localDirs: []}; }, async listItems() { return []; },
    async prompt() {}, async readScreen() { return ''; },
    async launch(cwd: string, kind: string, prompt: string) {
      expect(cwd).toBe(card.repo);
      expect(kind).toBe('codex');
      expect(prompt).toContain(card.id);
      return 'session';
    },
  };
  const result = await dispatchCard({ ...s, registry: createRegistry({ orca, herdr: s.herdr }), backend: 'orca', cardId: card.id, kind: 'codex' });
  expect(result.ok).toBe(true);
  expect(card).toMatchObject({ status: 'doing', agents: ['orca:session'] });
  expect(s.events).toMatchObject([{ kind: 'dispatch', agent: 'orca:session' }]);
  expect(s.rec.tabs).toEqual([]);
});

it('records the Orca-created checkout before launch so a retry reuses it', async () => {
  const card = makeCard();
  const s = setup(card);
  const path = join(dir, 'orca-managed');
  let creates = 0;
  let launches = 0;
  const orca = {
    async createWorktree() {
      creates++;
      mkdirSync(path);
      return {path, branch: 'fix/T42-2'};
    },
    async scanWorkspaces() { return {agents: [], localDirs: []}; },
    async listItems() { return []; }, async prompt() {}, async readScreen() { return ''; },
    async launch(cwd: string, _kind: string, prompt: string) {
      expect(cwd).toBe(path);
      expect(prompt).toContain('fix/T42-2');
      if (++launches === 1) throw new Error('disconnected');
      return 'new-agent';
    },
  };
  const input = { ...s, registry: createRegistry({ orca, herdr: s.herdr }), backend: 'orca' as const, cardId: card.id, kind: 'codex', worktree: true };
  expect((await dispatchCard(input)).ok).toBe(false);
  expect(card).toMatchObject({worktree: path, branch: 'fix/T42-2', status: 'todo'});
  expect((await dispatchCard(input)).ok).toBe(true);
  expect(creates).toBe(1);
  expect(card.agents).toEqual(['orca:new-agent']);
});

it('prefers Orca and releases the shared per-card dispatch lock after failure', async () => {
  const card = makeCard();
  const s = setup(card);
  let launches = 0;
  let fail!: () => void;
  const orca = { async launch() {
    if (++launches === 1) await new Promise<void>((_, reject) => { fail = () => reject(new Error('launch failed')); });
    return 'session';
  } } as OrcaClient;
  const input = { ...s, cardId: card.id, kind: 'codex', registry: createRegistry({ orca, herdr: s.herdr }) };
  const first = dispatchCard(input);
  expect(await dispatchCard({ ...input, backend: 'herdr' })).toMatchObject({ ok: false, message: expect.stringContaining('正在派活') });
  fail();
  expect(await first).toMatchObject({ ok: false, message: expect.stringContaining('launch failed') });
  expect(await dispatchCard(input)).toMatchObject({ ok: true, paneId: 'session' });
  expect(card.agents).toEqual(['orca:session']);
  expect(s.rec.tabs).toHaveLength(0);
});
