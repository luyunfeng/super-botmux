import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDeckServer, type DeckServer, type DeckServerOptions } from '../../plugins/deck/src/service/server.js';
import type { AgentView, Card, DeckConfig, DeckSnapshot, NewCard } from '../../plugins/deck/src/types.js';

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
    agents: [agent({}), agent({ key: 'botmux:s1', source: 'botmux', paneId: undefined, status: 'idle', title: '话题' })],
    branches: [{ repo: '/r', repoName: 'r', name: 'fix/login-bug', isDefault: false, head: 'a', subject: '修登录', lastCommitAt: 0, ahead: 1, behind: 0, merged: false, agents: [], flags: [] }],
    health: { herdr: 'ok', botmux: 'ok', git: 'ok', errors: [] },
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
    store, herdr, exec: async () => ({ code: 0, stdout: '', stderr: '' }),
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

describe('events', () => {
  it('forwards paging and filters to the store', async () => {
    const { call, queries } = await boot();
    const r = await call('/api/events?since=100&until=1700&kind=commit,report&limit=50');
    expect(r.status).toBe(200);
    expect(queries.at(-1)).toMatchObject({ since: 100, until: 1700, kinds: ['commit', 'report'], limit: 50 });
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
    expect((await call('/api/config', { method: 'PATCH', body: { assistant: { cli: 'vim' } } })).status).toBe(400);
    expect((await call('/api/config', { method: 'PATCH', body: { assistant: { model: 'bad model' } } })).status).toBe(400);
  });
});

describe('background notifier', () => {
  const tickResult = (n: number) => {
    const snap = makeSnapshot();
    return { snapshot: { ...snap, at: n }, newEvents: [], changed: false };
  };

  it('does not make /api/refresh wait for a slow notifier; runs one at a time and keeps only the newest pending result', async () => {
    const started: number[] = [];
    const gates: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const notifier = {
      onTick: async (r: any) => {
        started.push(r.snapshot.at);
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
    expect(started).toEqual([1, 3]); // tick 2 was replaced by tick 3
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
    const { call, events } = await boot({ herdr });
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
