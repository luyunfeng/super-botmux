import { loadConfig, updateConfig } from '../../plugins/deck/src/core/config.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDeckServer, type DeckServer, type DeckServerOptions } from '../../plugins/deck/src/service/server.js';
import type { AgentView, Card, DeckConfig, DeckSnapshot, NewCard } from '../../plugins/deck/src/types.js';

import { createRegistry, EntryRegistry } from '../../plugins/deck/src/adapters/registry.js';

const CB = 'callback-token';
let dir: string;
let server: DeckServer | undefined;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-server-')); });
afterEach(async () => { await server?.close(); server = undefined; rmSync(dir, { recursive: true, force: true }); });

const agent = (over: Partial<AgentView>): AgentView => ({
  key: 'herdr:w1:p1', source: 'herdr', cli: 'claude', title: '修复登录', status: 'working', repo: '/r', branch: 'fix/a', paneId: 'w1:p1', ...over,
});

function makeSnapshot(): DeckSnapshot {
  return {
    at: 1, cards: [], repos: [], attention: [], quip: '', counts: { inbox: 0, todo: 0, doing: 0, review: 0, done: 0, dropped: 0 },
    agents: [agent({}), agent({ key: 'botmux:s1', source: 'botmux', feishuUrl: 'https://example.com/topic', paneId: undefined, status: 'idle', title: '话题' })],
    branches: [{ repo: '/r', repoName: 'r', name: 'fix/login-bug', isDefault: false, head: 'a', subject: '修登录', lastCommitAt: 0, ahead: 1, behind: 0, merged: false, agents: [], flags: [] }],
    health: { herdr: 'ok', botmux: 'ok', git: 'ok' },
  };
}

const baseConfig = (): DeckConfig => ({
  repos: [], ignoreRepos: [], autoDiscoverRepos: true, staleDays: 5, timezone: 'Asia/Shanghai', tone: 'snark',
  notify: { enabled: false, onBlocked: true, blockedAfterSec: 90, onTurnDone: false, quietHours: [], ownerOpenId: 'ou_secret' },
  web: { bind: '127.0.0.1', port: 9388 },
});

async function boot(over: Partial<DeckServerOptions> = {}) {
  const created: NewCard[] = [];
  const events: any[] = [];
  const herdrCalls: any[] = [];
  const queries: any[] = [];
  let cfg = baseConfig();
  const html = join(dir, 'index.html');
  writeFileSync(html, '<html>deck</html>');
  const snapshot = makeSnapshot();
  const store = {
    home: dir,
    listCards: () => [],
    getCard: (id: string) => (id === 'T-0001' ? ({ id, title: 'x' } as Card) : undefined),
    createCard: (input: NewCard) => { created.push(input); return { id: 'T-0002', ...input } as unknown as Card; },
    updateCard: (id: string, patch: any, _a: any, note?: string) => ({ id, ...patch, note }) as unknown as Card,
    appendEvent: (e: any) => { events.push(e); return { id: 'e', ts: 1, ...e }; },
    queryEvents: (q: any) => { queries.push(q); return []; },
    cardsVersion: () => 0,
  } as any;
  const herdr = {
    readScreen: async () => 'screen text',
    prompt: async (t: string, x: string) => { herdrCalls.push(['prompt', t, x]); },
    sendKeys: async (t: string, k: string[]) => { herdrCalls.push(['keys', t, k]); },
    focus: async (t: string) => { herdrCalls.push(['focus', t]); },
  } as any;
  server = await startDeckServer({
    port: 0, host: '127.0.0.1', deckHome: dir, pluginHome: join(dir, 'plugin'), callbackToken: CB,
    store, registry: createRegistry({ herdr }), exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    engine: { current: () => snapshot, tick: async () => ({ snapshot, newEvents: [], changed: false }) },
    loadConfig: () => cfg, saveConfig: c => { cfg = c; },
    recap: { recapRange: () => ({ name: 'today', from: 0, to: 1, label: '今天' }), buildRecap: () => ({ markdown: 'm' }) as any },
    disableLoop: true, webHtmlPath: html, ...over,
  });
  const base = `http://127.0.0.1:${server.port}`;
  const cookie = `deck_token=${server.webToken}`;
  const call = (path: string, init: RequestInit & { csrf?: boolean; body?: unknown } = {}) =>
    fetch(base + path, {
      redirect: 'manual',
      ...init,
      headers: { cookie, ...(init.csrf === false ? {} : { 'x-deck-csrf': '1' }), 'content-type': 'application/json', ...(init.headers as object) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  return { base, call, created, events, herdrCalls, queries, getCfg: () => cfg };
}

describe('auth', () => {
  it('keeps /health open and gates everything else', async () => {
    const { base } = await boot();
    expect((await fetch(`${base}/health`)).status).toBe(200);
    const api = await fetch(`${base}/api/snapshot`);
    expect(api.status).toBe(401);
    expect((await api.json()).ok).toBe(false);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(401);
    expect(await page.text()).toContain('deck open');
  });

  it('turns ?t= into a cookie and a redirect, then the cookie works', async () => {
    const { base } = await boot();
    const r = await fetch(`${base}/?t=${server!.webToken}`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    const setCookie = r.headers.get('set-cookie')!;
    expect(setCookie).toContain(`deck_token=${server!.webToken}`);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const ok = await fetch(`${base}/api/snapshot`, { headers: { cookie: setCookie.split(';')[0] } });
    expect(ok.status).toBe(200);
    const page = await fetch(`${base}/`, { headers: { cookie: setCookie.split(';')[0] } });
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(await page.text()).toBe('<html>deck</html>');
  });

  it('accepts the web token as bearer, rejects a wrong one', async () => {
    const { base } = await boot();
    expect((await fetch(`${base}/api/snapshot`, { headers: { authorization: `Bearer ${server!.webToken}` } })).status).toBe(200);
    expect((await fetch(`${base}/api/snapshot`, { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
  });

  it('stores the token file with mode 0600', async () => {
    await boot();
    expect(statSync(join(dir, 'plugin', 'private', 'web-token')).mode & 0o777).toBe(0o600);
  });

  it('requires x-deck-csrf on mutating requests', async () => {
    const { call } = await boot();
    const r = await call('/api/cards', { method: 'POST', csrf: false, body: { title: 'x' } });
    expect(r.status).toBe(403);
  });
});

describe('architecture', () => {
  it('serves the protected offline diagram with the same stages as the live API', async () => {
    const { base, call } = await boot();
    for (const path of ['/architecture', '/api/architecture']) {
      expect((await fetch(base + path)).status).toBe(401);
    }
    const login = await fetch(base + '/architecture?t=' + server!.webToken, {redirect: 'manual'});
    expect(login.headers.get('location')).toBe('/architecture');
    const page = await call('/architecture');
    expect(page.headers.get('content-type')).toContain('text/html');
    const embedded = JSON.parse((await page.text()).match(/<script type="application\/json" id="baseline">(.+?)<\/script>/s)![1]);
    const live = await (await call('/api/architecture')).json();
    expect(live.stages.map((s: {id: string}) => s.id)).toEqual(expect.arrayContaining(['P1','P2','P3','P4','P5']));
    const historical = (s: { id: string }) => s.id !== live.current;
    expect(embedded.stages.filter(historical)).toEqual(live.stages.filter(historical));
    const current = live.stages.find((s: { id: string }) => !historical(s));
    expect(current.edges.filter(([, to]: string[]) => to === 'registry').map(([id]: string[]) => id)).toEqual(live.runtime.adapters.map((x: {id: string}) => x.id));
    expect(embedded.nodes).toEqual(live.nodes);
    expect(live.nodes.every((n: {boundary: string}) => n.boundary.length > 0)).toBe(true);
  });

  it('reads the shared registry without polling again and reports each workspace', async () => {
    let attempts = 0;
    const registry = new EntryRegistry([{
      id: 'herdr', keyPrefix: 'herdr:', label: 'Herdr', dispatchKinds: [], capabilities: {scanAgents: true, scanItems: true, notifyOnTurnDone: false},
      scanItems: async () => [],
      intervalMs: 1000, maxBackoffMs: 8000,
      scanAgents: async () => { attempts++; throw Error('private scan error'); },
    }]);
    await registry.scan({now: 1000});
    const snapshot = makeSnapshot();
    snapshot.items = ['done', 'needs_you'].map(status => ({source: 'herdr', id: status, bot: 'test', title: '', status}));
    const root = join(dir, 'managed');
    mkdirSync(root);
    snapshot.repos.push({name: 'super-botmux', path: root, defaultBranch: 'master'});
    const { call } = await boot({registry, engine: {
      current: () => snapshot, tick: async () => ({snapshot, newEvents: [], changed: false}),
    }});
    const { runtime } = await (await call('/api/architecture')).json();
    expect(runtime.adapters).toMatchObject([{id: 'herdr', activeAgents: 1, activeItems: 1,
      capabilities: {scanAgents: true}, polls: {agents: {health: 'error', failures: 1, nextPollAt: 3000}, items: {health: 'ok', failures: 0}}}]);
    expect(runtime.workspaces).toHaveLength(3);
    expect(runtime.workspaces).toContainEqual({id: 'super-botmux', path: root, state: 'directory'});
    expect(JSON.stringify(runtime)).not.toContain('private scan error');
    expect(attempts).toBe(1);
  });
});

describe('events', () => {
  it('forwards paging and filters to the store', async () => {
    const { call, queries } = await boot();
    const r = await call('/api/events?since=100&until=1700&source=custom&kind=commit,report&limit=50');
    expect(r.status).toBe(200);
    expect(queries.at(-1)).toMatchObject({ source: 'custom', since: 100, until: 1700, kinds: ['commit', 'report'], limit: 50 });
  });
});

describe('cards', () => {
  it('creates plain, from-agent and from-branch cards, and patches', async () => {
    const { call, created } = await boot();
    expect((await call('/api/cards', { method: 'POST', body: { title: '  买   咖啡 ' } })).status).toBe(200);
    expect(created[0].title).toBe('买 咖啡');
    expect((await call('/api/cards', { method: 'POST', body: {} })).status).toBe(400);

    await call('/api/cards', { method: 'POST', body: { fromAgent: 'herdr:w1:p1' } });
    expect(created[1]).toMatchObject({ title: '修复登录', repo: '/r', branch: 'fix/a', agents: ['herdr:w1:p1'], status: 'doing' });
    await call('/api/cards', { method: 'POST', body: { fromAgent: 'botmux:s1' } });
    expect(created[2].status).toBe('todo');
    expect((await call('/api/cards', { method: 'POST', body: { fromAgent: 'herdr:nope' } })).status).toBe(404);

    await call('/api/cards', { method: 'POST', body: { fromBranch: { repo: '/r', branch: 'fix/login-bug' } } });
    expect(created[3]).toMatchObject({ title: 'login bug · 修登录', kind: 'fix', repo: '/r', branch: 'fix/login-bug' });

    const p = await call('/api/cards/T-0001', { method: 'PATCH', body: { status: 'review', note: '好了', due: null } });
    expect((await p.json()).card).toMatchObject({ id: 'T-0001', status: 'review', note: '好了', due: null });
    expect((await call('/api/cards/T-0001', { method: 'PATCH', body: { status: 'bogus' } })).status).toBe(400);
    expect((await call('/api/cards/T-0999')).status).toBe(404);
    expect((await (await call('/api/cards/1')).json()).card.id).toBe('T-0001');
  });
});

describe('agents', () => {
  it('rejects remote control of botmux sessions', async () => {
    const { call } = await boot();
    const r = await call('/api/agents/botmux%3As1/prompt', { method: 'POST', body: { text: 'hi' } });
    expect(r.status).toBe(400);
    expect((await r.json()).message).toContain('飞书');
  });

  it('enforces the key allowlist and journals remote actions', async () => {
    const { call, herdrCalls, events } = await boot();
    const bad = await call('/api/agents/herdr%3Aw1%3Ap1/keys', { method: 'POST', body: { keys: ['Enter', 'C-d'] } });
    expect(bad.status).toBe(400);
    const ok = await call('/api/agents/herdr%3Aw1%3Ap1/keys', { method: 'POST', body: { keys: ['y', 'Enter'] } });
    expect(ok.status).toBe(200);
    expect(herdrCalls).toContainEqual(['keys', 'w1:p1', ['y', 'Enter']]);
    await call('/api/agents/herdr%3Aw1%3Ap1/prompt', { method: 'POST', body: { text: '继续' } });
    expect(herdrCalls).toContainEqual(['prompt', 'w1:p1', '继续']);
    expect(events.map(e => e.kind)).toEqual(['remote.keys', 'remote.prompt']);
    expect(events[0]).toMatchObject({ source: 'user', agent: 'herdr:w1:p1' });
    expect((await call('/api/agents/herdr%3Aw1%3Ap1/prompt', { method: 'POST', body: { text: '' } })).status).toBe(400);
    const screen = await call('/api/agents/herdr%3Aw1%3Ap1/screen?lines=30');
    expect(await screen.json()).toMatchObject({ text: 'screen text', status: 'working' });
  });
});

describe('dispatch route', () => {
  it('validates kind, answers 202 and journals background failures', async () => {
    const calls: any[] = [];
    const { call, events } = await boot({ dispatch: async i => { calls.push(i); return { ok: false, message: 'nope' }; } });
    expect((await call('/api/cards/T-0001/dispatch', { method: 'POST', body: { kind: 'vim' } })).status).toBe(400);
    const r = await call('/api/cards/T-0001/dispatch', { method: 'POST', body: { kind: 'claude', worktree: true } });
    expect(r.status).toBe(202);
    await new Promise(r => setTimeout(r, 20));
    expect(calls[0]).toMatchObject({ cardId: 'T-0001', kind: 'claude', worktree: true });
    expect(events[0]).toMatchObject({ kind: 'dispatch', tags: ['error'] });
    expect(events[0].text).toContain('nope');
  });
});

describe('stream', () => {
  it('sends a snapshot event first', async () => {
    const { call } = await boot();
    const ctl = new AbortController();
    const r = await call('/api/stream', { signal: ctl.signal });
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const reader = r.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toMatch(/^event: snapshot\n/);
    ctl.abort();
  });
});

describe('botmux routes', () => {
  const feishu = (delay = 0) => ({
    handleCommand: async (req: any) => { await new Promise(r => setTimeout(r, delay)); return { schemaVersion: 1 as const, reply: { text: `got ${req.command}` } }; },
    handleCardAction: async () => ({ schemaVersion: 1 as const, ack: { toast: { type: 'success' as const, content: 'ok' } } }),
  });
  const post = (base: string, path: string, token?: string) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ command: '/deck' }) });

  it('needs the callback bearer and passes through', async () => {
    const { base } = await boot({ feishu: feishu() });
    expect((await post(base, '/botmux/commands/v1')).status).toBe(401);
    expect((await post(base, '/botmux/commands/v1', server!.webToken)).status).toBe(401);
    const r = await post(base, '/botmux/commands/v1', CB);
    expect(await r.json()).toEqual({ schemaVersion: 1, reply: { text: 'got /deck' } });
    expect((await (await post(base, '/botmux/card-actions/v1', CB)).json()).ack.toast.content).toBe('ok');
  });

  it('answers 503 without callback token or feishu', async () => {
    const a = await boot({ callbackToken: undefined, feishu: feishu() });
    expect((await post(a.base, '/botmux/commands/v1', CB)).status).toBe(503);
    await server!.close();
    const b = await boot({});
    expect((await post(b.base, '/botmux/commands/v1', CB)).status).toBe(503);
  });

  it('falls back when the handler is too slow', async () => {
    const { base } = await boot({ feishu: feishu(300), feishuTimeoutMs: 50 });
    const r = await post(base, '/botmux/commands/v1', CB);
    expect(await r.json()).toEqual({ schemaVersion: 1, reply: { text: '处理中，稍后用 /deck 查看' } });
  });

  it('serves /api/link only with the callback bearer', async () => {
    const { base } = await boot();
    expect((await fetch(`${base}/api/link`, { headers: { cookie: `deck_token=${server!.webToken}` } })).status).toBe(401);
    const r = await fetch(`${base}/api/link`, { headers: { authorization: `Bearer ${CB}` } });
    expect(await r.json()).toEqual({ ok: true, url: `${base}/?t=${server!.webToken}` });
  });
});

describe('config', () => {
  it('hides the owner id and validates patches', async () => {
    const { call, getCfg } = await boot();
    expect(JSON.stringify(await (await call('/api/config')).json())).not.toContain('ou_secret');
    const ok = await call('/api/config', { method: 'PATCH', body: { tone: 'plain', notify: { enabled: true, dailyRecapAt: '18:30' } } });
    expect(ok.status).toBe(200);
    expect(getCfg()).toMatchObject({ tone: 'plain', notify: { enabled: true, dailyRecapAt: '18:30', ownerOpenId: 'ou_secret' } });
    expect((await call('/api/config', { method: 'PATCH', body: { web: { bind: '0.0.0.0' } } })).status).toBe(400);
    expect((await call('/api/config', { method: 'PATCH', body: { notify: { larkProfile: 'x' } } })).status).toBe(400);
    expect((await call('/api/config', { method: 'PATCH', body: { repos: ['relative'] } })).status).toBe(400);
    expect((await call('/api/config', { method: 'PATCH', body: { repos: ['/'] } })).status).toBe(400);
    const expanded = await call('/api/config', { method: 'PATCH', body: { repos: ['~/code-work/', `${homedir()}/code-work`] } });
    expect(expanded.status).toBe(200);
    expect(getCfg().repos).toEqual([join(homedir(), 'code-work')]);

    const asstOk = await call('/api/config', { method: 'PATCH', body: { assistant: { cli: 'claude', model: 'haiku' } } });
    expect(asstOk.status).toBe(200);
    expect(getCfg().assistant).toEqual({ cli: 'claude', model: 'haiku' });
    const asstClear = await call('/api/config', { method: 'PATCH', body: { assistant: { model: null } } });
    expect(asstClear.status).toBe(200);
    expect(getCfg().assistant).toEqual({ cli: 'claude' });
    expect((await call('/api/config', { method: 'PATCH', body: { assistant: { cli: 'bad cli' } } })).status).toBe(400);
    expect((await call('/api/config', { method: 'PATCH', body: { assistant: { model: 'bad model' } } })).status).toBe(400);
  });
});

describe('background notifier', () => {
  const tickResult = (n: number) => {
    const snap = makeSnapshot();
    return { snapshot: { ...snap, at: n }, newEvents: [{ id: n }], changed: false };
  };

  it('does not make /api/refresh wait for a slow notifier; runs one at a time and delivers every pending event in order', async () => {
    const started: number[] = [];
    const gates: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const notifier = {
      onTick: async (r: any) => {
        started.push(...r.newEvents.map((event: { id: number }) => event.id));
        active++; maxActive = Math.max(maxActive, active);
        await new Promise<void>(res => gates.push(res));
        active--;
      },
    };
    let n = 0;
    const engine = { current: () => undefined, tick: async () => tickResult(++n) } as any;
    const { call } = await boot({ notifier, engine });
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) expect((await call('/api/refresh', { method: 'POST' })).status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(1000);
    await new Promise(r => setTimeout(r, 20));
    expect(started).toEqual([1]);
    gates.shift()!();
    await new Promise(r => setTimeout(r, 20));
    expect(started).toEqual([1, 2]);
    gates.shift()!();
    await new Promise(r => setTimeout(r, 20));
    expect(started).toEqual([1, 2, 3]);
    gates.shift()!();
    await new Promise(r => setTimeout(r, 20));
    expect(maxActive).toBe(1);
  });

  it('survives a notifier that throws', async () => {
    let calls = 0;
    const notifier = { onTick: async () => { calls++; throw new Error('boom'); } };
    const engine = { current: () => undefined, tick: async () => tickResult(1) } as any;
    const { call } = await boot({ notifier, engine });
    expect((await call('/api/refresh', { method: 'POST' })).status).toBe(200);
    await new Promise(r => setTimeout(r, 20));
    expect((await call('/api/refresh', { method: 'POST' })).status).toBe(200);
    await new Promise(r => setTimeout(r, 20));
    expect(calls).toBe(2);
  });
});

describe('agent remote routes journal only on success', () => {
  it('a failed herdr prompt/keys is a 502 and leaves no remote.* event', async () => {
    const herdr = {
      readScreen: async () => '', focus: async () => {},
      prompt: async () => { throw new Error('boom'); },
      sendKeys: async () => { throw new Error('boom'); },
    } as any;
    const { call, events } = await boot({ registry: createRegistry({ herdr }) });
    expect((await call('/api/agents/herdr%3Aw1%3Ap1/prompt', { method: 'POST', body: { text: 'x' } })).status).toBe(502);
    expect((await call('/api/agents/herdr%3Aw1%3Ap1/keys', { method: 'POST', body: { keys: ['Enter'] } })).status).toBe(502);
    expect(events).toHaveLength(0);
  });

  it('a journal failure after a delivered prompt does not turn into an error', async () => {
    const store = {
      home: dir, listCards: () => [], getCard: () => undefined, queryEvents: () => [], cardsVersion: () => 0,
      appendEvent: () => { throw new Error('disk full'); },
    } as any;
    const { call, herdrCalls } = await boot({ store });
    const r = await call('/api/agents/herdr%3Aw1%3Ap1/keys', { method: 'POST', body: { keys: ['Enter'] } });
    expect(r.status).toBe(200);
    expect(herdrCalls).toContainEqual(['keys', 'w1:p1', ['Enter']]);
  });
});

describe('service restart route', () => {
  it('validates target and invokes injected restartService callback', async () => {
    const seen: string[] = [];
    const { call } = await boot({
      restartService: async target => {
        seen.push(target);
        return { message: `restarting ${target}` };
      },
    });
    expect((await call('/api/service/restart', { method: 'POST', body: { target: 'unknown' } })).status).toBe(400);
    const ok = await call('/api/service/restart', { method: 'POST', body: { target: 'deck' } });
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ ok: true, target: 'deck', message: 'restarting deck' });
    expect(seen).toEqual(['deck']);
  });
});

it('routes an Orca prompt and declines unsupported shortcuts without calling Herdr', async () => {
  const snapshot = makeSnapshot();
  snapshot.agents.push(agent({key: 'orca:s', source: 'orca', paneId: 'term_a'}));
  const messages: string[][] = [];
  const { call, herdrCalls, events } = await boot({
    engine: {current: () => snapshot, tick: async () => ({snapshot, newEvents: [], changed: false})},
    registry: createRegistry({ orca: {
      async createWorktree() { throw new Error('unexpected worktree'); },
      async scanWorkspaces() { return {agents: [], localDirs: []}; }, async listItems() { return []; },
      async readScreen() { return 'terminal output'; }, async launch() { return 's'; },
      async prompt(target, text) { messages.push([target, text]); },
    } }),
  });
  const path = '/api/agents/orca%3As/';
  expect(await (await call(path + 'screen')).json()).toMatchObject({text: 'terminal output'});
  expect((await call(path + 'prompt', { method: 'POST', body: {text: 'go'} })).status).toBe(200);
  expect((await call(path + 'keys', { method: 'POST', body: {keys: ['Enter']} })).status).toBe(400);
  expect(messages).toEqual([['term_a', 'go']]);
  expect(events).toMatchObject([{kind: 'remote.prompt', agent: 'orca:s'}]);
  expect(herdrCalls).toEqual([]);
});

it('routes a newly registered screen provider and rejects undeclared reply capability', async () => {
  const { EntryRegistry } = await import('../../plugins/deck/src/adapters/registry.js');
  const snapshot = makeSnapshot();
  snapshot.agents = [agent({ key: 'mock-entry:7', source: 'mock-entry', paneId: 'address-7' })];
  const registry = new EntryRegistry([{
    id: 'mock-entry', keyPrefix: 'mock-entry:', label: 'Custom', dispatchKinds: [], intervalMs: 0, maxBackoffMs: 0,
    capabilities: { readScreen: true, notifyOnTurnDone: false },
    async readScreen(address) { return 'reading ' + address; },
  }]);
  const { call } = await boot({ registry, engine: { current: () => snapshot, tick: async () => ({snapshot, newEvents: [], changed: false}) } });
  const url = '/api/agents/mock-entry%3A7/';
  expect(await (await call(url + 'screen')).json()).toMatchObject({ text: 'reading address-7' });
  expect(await (await call(url + 'prompt', {method: 'POST', body: { text: 'hello' }})).json()).toMatchObject({ message: '入口不支持回话' });
});

it('keeps office ticks independent, coalescing repeated IDs while development notifications stall', async () => {
  const office: number[] = [];
  const dev: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let n = 0;
  const {call} = await boot({
    engine: {current: () => undefined, tick: async () => ({
      snapshot: {...makeSnapshot(),at:++n}, changed:false,
      newEvents:[{id: n === 1 ? 'first' : 'duplicate',ts:n,kind:'report',source:'deck',text:'sample'}],
    })},
    notifier: {
      onTick: async result => { dev.push(...result.newEvents.map(x=>x.id)); await gate; },
      onOfficeTick: async result => { office.push(result.snapshot.at); },
    },
  });
  for (let i=0;i<14;i++) await call('/api/refresh',{method:'POST'});
  expect(office.at(-1)).toBe(14);
  expect(dev).toEqual(['first']);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  expect(dev).toEqual(['first','duplicate']);
});

it('rejects dirty and cleanup writes without confirmation before invoking git', async () => {
  const snapshot = makeSnapshot();
  const b = snapshot.branches[0];
  b.cleanup = 'C';
  snapshot.attentionInbox = [{id:'dirty',priority:'P2',members:['dirty'],firstSeen:1,correlationKey:'x',
    dirtyPath:b.repo,kind:'dirty',severity:'low',title:'dirty'}];
  let calls = 0;
  const {call} = await boot({engine:{current:()=>snapshot,tick:async()=>({snapshot,newEvents:[],changed:false})},
    exec:async()=>{calls++;return {code:0,stdout:'',stderr:''};}});
  for (const path of ['/api/dirty/commit','/api/branches/cleanup']) {
    const response = await call(path,{method:'POST',body:{repo:b.repo,branch:b.name}});
    expect(response.status).toBeGreaterThanOrEqual(400);
  }
  expect(calls).toBe(0);
});

it('saves engine, route and quiet-hour changes together under the config lock', async () => {
  const { call } = await boot({
    loadConfig: () => loadConfig(dir),
    updateConfig: fn => updateConfig(dir, fn),
    saveConfig: () => { throw Error('unlocked save'); },
  });
  const patch = (body: any) => call('/api/config', { method: 'PATCH', body });
  updateConfig(dir, c => ({ ...c, projectRoutes: [{ match: 'old', repo: dir, test: ['bun', 'test'] }],
    notify: { ...c.notify, ownerOpenId: 'ou_secret' } }));
  const body = {
    assistant: { cli: 'team-ai', model: 'org/alpha', effort: 'deep', enabled: false },
    preRunner: { cli: 'codex', model: 'beta', effort: 'xhigh', enabled: true },
    feishuDigest: { cli: 'doubao', model: '5', enabled: true },
    projectRoutes: [{ match: 'gateway', repo: dir, branch: 'stable' }],
    notify: { quietHours: ['23:15-08:40'] },
  };
  const r = await patch(body);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject(body);
  const saved = loadConfig(dir);
  expect(saved).toMatchObject({ ...body, feishuDigest: { ...body.feishuDigest, bot: 'doujie', env_id: 'vm' } });
  expect(saved.projectRoutes?.[0].test).toEqual(['bun', 'test']);
  expect(saved.notify.ownerOpenId).toBe('ou_secret');
  expect((await (await call('/api/config')).json()).notify.ownerOpenId).toBeUndefined();
  for (const extra of [
    { preRunner: { cli: 'runner;bad' } }, { assistant: { enabled: 'false' } },
    { feishuDigest: { env_id: 'local' } }, { projectRoutes: [{ match: 'x', repo: 'relative' }] },
    { projectRoutes: [{ match: 'x', repo: dir, test: ['sh'] }] },
    { notify: { quietHours: ['24:00-02:00'] } }, { notify: { quietHours: ['08:00-08:00'] } },
  ]) {
    expect((await patch({ tone: 'plain', ...extra })).status).toBe(400);
    expect(loadConfig(dir)).toEqual(saved);
  }
  expect((await patch({ assistant: { cli: 'claude', enabled: true }, preRunner: { enabled: false },
    notify: { quietHours: [] }, projectRoutes: [] })).status).toBe(200);
  expect(loadConfig(dir)).toMatchObject({ assistant: { cli: 'claude', enabled: true }, preRunner: { enabled: false },
    notify: { quietHours: [] }, projectRoutes: [] });
  expect(loadConfig(dir).assistant?.model).toBeUndefined();
});

it('edits only whitelisted Base fields under the config lock and renders the current focus view on /hub', async () => {
  updateConfig(dir, cfg => ({ ...cfg, web: { bind: '0.0.0.0', port: 9388, publicUrl: 'http://10.37.254.93:9388' } }));
  const { call } = await boot({ loadConfig: () => loadConfig(dir), updateConfig: fn => updateConfig(dir, fn) });
  const patch = (baseOverview: unknown) => call('/api/config', { method: 'PATCH', body: { baseOverview } });
  const defaults = (await (await call('/api/config')).json()).baseOverview;
  expect(defaults).toEqual({
    enabled: true, baseToken: 'O559bs25ka87zosUA5Wcr9WInsg', dashboardId: 'blkk0bwaqRInSk8R',
    url: 'https://bytedance.larkoffice.com/base/O559bs25ka87zosUA5Wcr9WInsg',
    focusViewUrl: 'https://bytedance.larkoffice.com/base/O559bs25ka87zosUA5Wcr9WInsg?table=tblV4HYYdQc3zLUN&view=vew68nwq2J',
  });
  const hub = async () => (await (await call('/hub')).text()).replaceAll('&amp;', '&');
  expect(await hub()).toContain('href="' + defaults.focusViewUrl + '"');
  const focusViewUrl = defaults.url + '?table=tblOther&view=vewOther';
  expect((await patch({ focusViewUrl })).status).toBe(200);
  expect(loadConfig(dir).baseOverview).toEqual({ ...defaults, focusViewUrl });
  expect(await hub()).toContain('href="' + focusViewUrl + '"');
  for (const invalid of [{ enabled: 'true' }, { focusViewUrl: 'javascript:alert(1)' },
    { url: 'https://feishu.cn.invalid/base/fake' }, { ownerOpenId: 'x' }, { baseToken: 123 }, null]) {
    expect((await patch(invalid)).status).toBe(400);
  }
  expect((await patch({ enabled: false })).status).toBe(200);
  expect(await hub()).not.toContain('id="go-base"');
  const cfg = loadConfig(dir);
  expect(cfg.baseOverview).toEqual({ ...defaults, focusViewUrl, enabled: false });
  expect(cfg.web).toEqual({ bind: '0.0.0.0', port: 9388, publicUrl: 'http://10.37.254.93:9388' });
  expect(cfg.notify.quietHours).toContain('12:00-14:00');
  expect(cfg.notify.quietHours).toContain('22:00-08:00');
});

it('uses the saved result for digest requests and forces a fresh pass for web and Feishu rescans', async () => {
  let calls = 0;
  let digests = 0;
  const { call } = await boot({
    fetchPersonal: async () => ({ at: Date.now(), profile: 'test', gaps: [], atMe: [], dms: [], meetings: [], flags: [],
      tagGroups: [], timeline: [], tasks: [{ id: 'task:1', title: '测试', kind: 'task' }], approvals: [] }),
    triagePersonal: async () => ({ items: [], digest: 'result-' + ++calls }),
    digestPersonal: async () => String(++digests),
  });
  const post = async (path: string) => (await call('/api/personal/' + path, { method: 'POST', body: {} })).json();
  expect((await post('digest')).digest.text).toBe('result-1');
  expect((await post('digest')).actions.metrics.skippedUnchangedCount).toBe(1);
  expect((await post('triage')).personal.digest.text).toBe('result-2');
  await server!.triggerPersonalTriage();
  expect(calls).toBe(3);
  expect(digests).toBe(0);
});

it('keeps the read profile separate from app-scoped notification identity and preserves selected engines on reload', async () => {
  updateConfig(dir, cfg => ({
    ...cfg, notify: {...cfg.notify, larkProfile:'sender', ownerOpenId:'ou_sender'},
    assistant:{cli:'claude',model:'sonnet'}, preRunner:{cli:'rg'},
  }));
  const { call } = await boot({loadConfig:()=>loadConfig(dir),updateConfig:fn=>updateConfig(dir,fn)});
  const patch = (body: unknown) => call('/api/config', {method:'PATCH', body});
  expect((await patch({feishuDigest:{profile:'office-read',bot:'office',env_id:'vm'}})).status).toBe(200);
  const saved = loadConfig(dir);
  expect(saved).toMatchObject({notify:{larkProfile:'sender',ownerOpenId:'ou_sender'},
    feishuDigest:{profile:'office-read',bot:'office',env_id:'vm'}, assistant:{cli:'claude',model:'sonnet'},preRunner:{cli:'rg'}});
  expect(saved.preRunner?.model).toBeUndefined();
  for (const invalid of ['bad;name','--foo','a/b','']) {
    expect((await patch({feishuDigest:{profile:invalid},assistant:{cli:'agy'}})).status).toBe(400);
    expect(loadConfig(dir)).toEqual(saved);
  }
});
