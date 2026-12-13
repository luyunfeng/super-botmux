import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';
import { chromium } from 'playwright';
import { WebSocket as WsClient, WebSocketServer } from 'ws';
import { createDashboardH5AuthController, DashboardSessionStore } from '../../src/dashboard/h5-auth.js';
import { resolveDashboardIdentity, resolveDashboardRequestGate } from '../../src/dashboard/request-identity.js';
import { classifyManagementUpgrade, managementUpgradeOrigin } from '../../src/dashboard/control-csrf.js';
import { TerminalControlManager } from '../../src/dashboard/terminal-control.js';
import { createTerminalFrontProxy, TERMINAL_CONTROL_HEADER } from '../../src/dashboard/terminal-front-proxy.js';
import { verifyTerminalControlGrant } from '../../src/core/terminal-control-grant.js';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDeckServer, type DeckServer } from '../../plugins/deck/src/service/server.js';
import { resolveBotmuxBase } from '../../plugins/deck/src/service/routes/portal.js';
import { dashboardConnection, resolveDeckFeishuH5Config, safeDeckReturnTo } from '../../plugins/deck/src/service/feishu-h5-auth.js';
import { loadConfig } from '../../plugins/deck/src/core/config.js';
import { createStore } from '../../plugins/deck/src/core/store.js';

const servers: DeckServer[] = [];
const dirs: string[] = [];
const dashboards: Server[] = [];
const macUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Lark/7.20.0 WebApp/1.0';
const executablePath = process.env.DECK_CHROMIUM || chromium.executablePath();

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  for (const server of dashboards.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function makeServer(overrides: Partial<Parameters<typeof startDeckServer>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'deck-hub-test-'));
  dirs.push(dir);
  const store = createStore({ home: dir });
  const cfg = loadConfig(dir);
  cfg.web.publicUrl = 'http://10.37.254.93:9388';
  const engine = {
    current: () => ({
      at: Date.now(),
      health: { herdr: 'ok', botmux: 'ok', git: 'ok' },
      agents: [{ key: 'a1', title: 'test', status: 'working', source: 'herdr', updatedAt: Date.now() }],
      repos: [{ path: '/tmp/r', name: 'r', defaultBranch: 'main' }],
      branches: [{ name: 'feat/x', flags: ['dirty'], ahead: 1, behind: 0 }],
      cards: [],
      attention: [],
    }),
    tick: async () => ({ snapshot: engine.current(), events: [] }),
  } as any;
  const srv = await startDeckServer({
    port: 0,
    host: '127.0.0.1',
    deckHome: dir,
    pluginHome: dir,
    store,
    engine,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    loadConfig: () => cfg,
    saveConfig: () => {},
    recap: { recapRange: name => ({ name, from: 0, to: 0, label: name }), buildRecap: () => ({} as any) },
    disableLoop: true,
    ...overrides,
  });
  servers.push(srv);
  return { srv, base: `http://127.0.0.1:${srv.port}`, dir };
}

async function listen(server: Server) {
  dashboards.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

// Use the actual Dashboard gate, session store and terminal proxy. Only the
// provider, SPA assets, session data and terminal worker are fixtures.
async function makeSiblings(entryPath = '/auth/feishu') {
  const allowed = 'ou_owner_123456';
  const feishuH5 = {
    enabled: true, appId: 'cli_test_app', appSecret: 'fixture', allowedOpenIds: [allowed], allowedUnionIds: [],
  };
  const requests: IncomingHttpHeaders[] = [];
  const probes: IncomingHttpHeaders[] = [];
  const sessions = new DashboardSessionStore({ ttlMs: 86400000 });
  const audit = { append: vi.fn() };
  const dashboard = createDashboardH5AuthController({
    config: { ...feishuH5, brand: 'feishu', entryPath, sessionTtlMs: 86400000,
      secureCookies: false, trustedProxyHops: 0 },
    sessions, audit,
    exchanger: { exchange: async code => ({ openId: code.startsWith('dashboard-') ? allowed : 'ou_denied_123456' }) },
  });
  const resolveActor = (req: IncomingMessage) => resolveDashboardIdentity({
    h5: dashboard.resolve(req), activeToken: null, legacyCookie: undefined,
    platformMachineId: null, roleHeader: undefined, actorHeader: undefined, scopesHeader: undefined,
    platformActorScope: vi.fn(), legacyAuthSessionId: vi.fn(),
  });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === dashboard.exchangePath) requests.push(req.headers);
    if (await dashboard.handle(req, res, url)) return;
    if (url.pathname === '/api/workbench/h5-context') probes.push(req.headers);
    const identity = resolveActor(req);
    const gate = resolveDashboardRequestGate({
      identity, method: req.method!, pathname: url.pathname, hasTokenParam: url.searchParams.has('t'),
      activeToken: null, tokenFromRequest: undefined, publicReadOnly: false,
    });
    if (gate.decision.kind === 'deny401') {
      res.writeHead(401, gate.workbenchOnlyIdentity ? { 'x-botmux-auth-scope': 'workbench' } : {}).end();
      return;
    }
    if (url.pathname === '/api/workbench/h5-context') {
      res.end(JSON.stringify({ ok: true, h5: { enabled: true, appId: feishuH5.appId } }));
    } else if (url.pathname === '/api/sessions') {
      res.end(JSON.stringify([{ id: 'demo' }]));
    } else if (url.pathname === '/assets/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end('window.dashboardLoaded = true;');
    } else if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(
        '<script src="/assets/app.js"></script><body>' + (identity ? 'signed-in' : 'anonymous'));
    } else res.writeHead(404).end();
  });
  const port = await listen(server);
  const baseUrl = 'http://127.0.0.1:' + port;
  const deck = await makeServer({
    callbackToken: 'callback-only', feishuH5, feishuH5Exchanger: async code => ({ openId: code === 'deck-1' ? allowed : 'ou_denied_123456' }),
    botmuxDashboard: { baseUrl, port, h5Enabled: true, h5EntryPath: entryPath }, probeBotmuxHealth: async () => true,
  });
  return { ...deck, requests, probes, baseUrl, sessions, audit, server, resolveActor };
}

async function attachTerminal({ server, resolveActor, sessions, audit }: Awaited<ReturnType<typeof makeSiblings>>) {
  const secret = 'test-terminal-signing-key';
  const worker = createServer();
  const ws = new WebSocketServer({ noServer: true });
  worker.on('upgrade', (req, socket, head) => {
    const grant = verifyTerminalControlGrant(secret, req.headers[TERMINAL_CONTROL_HEADER], 'demo');
    if (!grant.ok || req.headers.cookie || req.headers.authorization) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    ws.handleUpgrade(req, socket, head, client => client.send(grant.claims.scope));
  });
  const port = await listen(worker);
  const proxy = createTerminalFrontProxy({
    resolvePort: id => id === 'demo' ? port : undefined, resolveActor,
    control: new TerminalControlManager({ secret, audit }),
    isAuthSessionLive: id => sessions.liveAuthSession(id),
  });
  server.on('upgrade', (req, socket, head) => {
    const route = classifyManagementUpgrade(req.url!);
    if (!managementUpgradeOrigin(req.headers, route.surface).ok || !proxy.handleUpgrade(req, socket, head)) socket.destroy();
  });
}

describe('Deck Feishu H5 auth and /hub unified portal', () => {
  it('uses the server-side LAN address when no public URL exists and honors the configured hostname otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deck-hub-address-'));
    dirs.push(dir);
    const config = loadConfig(dir);
    const options = { loadConfig: () => config, botmuxDashboard: dashboardConnection('', {}) };
    expect(resolveBotmuxBase(options, '::ffff:10.37.254.93')).toBe('http://10.37.254.93:7891');
    expect(resolveBotmuxBase(options, '2001:db8::1')).toBe('http://[2001:db8::1]:7891');
    config.web.publicUrl = 'https://deck.example:9388/hub?private=value';
    expect(resolveBotmuxBase(options, '127.0.0.1')).toBe('https://deck.example:7891');
  });

  it('resolves Feishu H5 config from bots.json (union_id) and .env (open_id), failing closed when incomplete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deck-h5-cfg-'));
    dirs.push(dir);
    const botsPath = join(dir, 'bots.json');
    const envPath = join(dir, '.env');
    writeFileSync(botsPath, JSON.stringify([{
      name: 'doujie',
      larkAppId: 'cli_test_app_1234',
      larkAppSecret: 'sec_test_1234',
      allowedUsers: ['on_union_owner_123456'],
    }]));
    writeFileSync(envPath, 'BOTMUX_DASHBOARD_FEISHU_H5_ALLOWED_OPEN_IDS=ou_open_owner_123456\n');

    const cfg = resolveDeckFeishuH5Config({ botsJsonPath: botsPath, preferredBot: 'doujie', envFilePath: envPath });
    expect(cfg.enabled).toBe(true);
    expect(cfg.appId).toBe('cli_test_app_1234');
    expect(cfg.allowedUnionIds).toContain('on_union_owner_123456');
    expect(cfg.allowedOpenIds).toContain('ou_open_owner_123456');

    writeFileSync(botsPath, JSON.stringify([{ name: 'doujie', larkAppId: 'cli_only', allowedUsers: [] }]));
    const empty = resolveDeckFeishuH5Config({ botsJsonPath: botsPath, preferredBot: 'doujie' });
    expect(empty.enabled).toBe(false);
  });

  it('never mixes the preferred notification bot with a different explicitly configured H5 app', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deck-h5-app-'));
    dirs.push(dir);
    const botsJsonPath = join(dir, 'bots.json'), envFilePath = join(dir, '.env');
    writeFileSync(botsJsonPath, JSON.stringify([{ name: 'notify', larkAppId: 'cli_notify',
      larkAppSecret: 'notify-secret', allowedUsers: ['ou_notify_owner'] }]));
    writeFileSync(envFilePath, 'BOTMUX_DASHBOARD_FEISHU_H5_APP_ID=cli_other');
    expect(resolveDeckFeishuH5Config({ botsJsonPath, envFilePath, preferredBot: 'notify' }))
      .toMatchObject({ enabled: false, appSecret: '', allowedOpenIds: [] });
  });

  it('sanitizes returnTo strictly to /hub or /', () => {
    expect(safeDeckReturnTo('/')).toBe('/');
    expect(safeDeckReturnTo('/hub')).toBe('/hub');
    expect(safeDeckReturnTo('https://evil.example/phish')).toBe('/hub');
    expect(safeDeckReturnTo('//evil.example')).toBe('/hub');
    expect(safeDeckReturnTo('')).toBe('/hub');
  });

  it('handles Feishu H5 login exchange, enforces allowlist, redirects Feishu UA, and serves /hub + /api/hub/status', async () => {
    const exchanger = vi.fn(async (code: string) => {
      if (code === 'good_union_code') return { openId: 'ou_other_123456', unionId: 'on_owner_union_123456' };
      if (code === 'good_open_code') return { openId: 'ou_owner_open_123456' };
      return { openId: 'ou_stranger_999999', unionId: 'on_stranger_999999' };
    });
    const { base } = await makeServer({
      feishuH5: {
        enabled: true,
        appId: 'cli_ab81bd3f11f89c0c',
        appSecret: 'sec_hidden_never_leak',
        allowedOpenIds: ['ou_owner_open_123456'],
        allowedUnionIds: ['on_owner_union_123456'],
      },
      feishuH5Exchanger: exchanger,
      botmuxDashboard: { baseUrl: 'http://10.37.254.93:7891', port: 7891, h5Enabled: true },
      probeBotmuxHealth: async () => true,
    });

    // Unauthenticated /hub from desktop browser -> 401
    const desktop401 = await fetch(`${base}/hub`, { redirect: 'manual' });
    expect(desktop401.status).toBe(401);

    // Unauthenticated /hub from Feishu WebView -> 302 to /auth/feishu?returnTo=%2Fhub
    const feishuRedir = await fetch(`${base}/hub`, {
      redirect: 'manual',
      headers: { 'user-agent': 'Mozilla/5.0 Lark/7.20.0' },
    });
    expect(feishuRedir.status).toBe(302);
    expect(feishuRedir.headers.get('location')).toBe('/auth/feishu?returnTo=%2Fhub');

    // /auth/feishu entry page embeds appId, never leaks appSecret
    const entry = await fetch(`${base}/auth/feishu?returnTo=https://evil.com`);
    expect(entry.status).toBe(200);
    const entryHtml = await entry.text();
    expect(entryHtml).toContain('cli_ab81bd3f11f89c0c');
    expect(entryHtml).not.toContain('sec_hidden_never_leak');
    expect(entryHtml).not.toContain('evil.com');

    // Non-JSON content-type rejected (login-CSRF guard)
    const badCt = await fetch(`${base}/auth/feishu/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ code: 'good_open_code' }),
    });
    expect(badCt.status).toBe(415);

    // Stranger rejected with 403 and no cookie
    const denied = await fetch(`${base}/auth/feishu/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'stranger_code' }),
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get('set-cookie')).toBeNull();

    // Owner matched via union_id gets persistent deck_token cookie
    const okRes = await fetch(`${base}/auth/feishu/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'good_union_code' }),
    });
    expect(okRes.status).toBe(200);
    const setCookie = okRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('deck_token=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const cookieHeader = setCookie.split(';')[0];

    // Authenticated /hub renders unified portal for all 3 systems
    const hubRes = await fetch(`${base}/hub`, { headers: { cookie: cookieHeader } });
    expect(hubRes.status).toBe(200);
    const hubHtml = await hubRes.text();
    expect(hubHtml).toContain('Super Agent 指挥台');
    expect(hubHtml).toContain('Botmux 管理面板');
    expect(hubHtml).toContain('Botmux 工作台');
    expect(hubHtml).toContain('data:image/svg+xml');

    // Authenticated /api/hub/status returns live stats and clean H5/direct links without tokens
    const stRes = await fetch(`${base}/api/hub/status`, { headers: { cookie: cookieHeader } });
    expect(stRes.status).toBe(200);
    const st = await stRes.json() as any;
    expect(st.ok).toBe(true);
    expect(st.deck.agents).toBe(1);
    expect(st.deck.branches).toBe(1);
    expect(st.botmux.online).toBe(true);
    expect(st.botmux.h5Enabled).toBe(true);
    expect(st.botmux.dashboardH5Url).toBe('http://10.37.254.93:7891/auth/feishu');
    expect(st.botmux.workbenchH5Url).toBe('http://10.37.254.93:7891/auth/feishu?returnTo=%2F%23%2Fagent-workbench');
    expect(JSON.stringify(st)).not.toContain('?t=');
    const crossHost = await fetch(base + '/api/hub/dashboard-exchange', {
      method: 'POST', headers: { cookie: cookieHeader, 'x-deck-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'invalid code' }),
    });
    expect(crossHost.status).toBe(404);
    const go = await fetch(base + '/hub/go/dashboard', { redirect: 'manual', headers: { cookie: cookieHeader, 'user-agent': macUa } });
    expect(go.status).toBe(409);
    expect(go.headers.has('location')).toBe(false);
  });

  it('redirects authenticated /hub/go/* to Botmux without delegated credentials while keeping /api/hub/status token-free', async () => {
    const home = mkdtempSync(join(tmpdir(), 'deck-dashboard-auth-'));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    mkdirSync(join(home, '.botmux'));
    writeFileSync(join(home, '.botmux', '.dashboard-token'), 'bm_token_v1');
    const { srv, base } = await makeServer({
      botmuxDashboard: {
        baseUrl: 'http://10.37.254.93:7891',
        port: 7891,
        h5Enabled: true,
      },
      probeBotmuxHealth: async () => true,
    });

    // Unauthenticated /hub/go/* must be rejected
    const unauth = await fetch(`${base}/hub/go/workbench`, { redirect: 'manual' });
    expect(unauth.status).toBe(401);

    // /hub?t=<token> sets SameSite=Lax so cross-site applink.feishu.cn redirects keep the cookie
    const hubLogin = await fetch(`${base}/hub?t=${srv.webToken}`, { redirect: 'manual' });
    expect(hubLogin.status).toBe(302);
    expect(hubLogin.headers.get('location')).toBe('/hub');
    expect(hubLogin.headers.get('set-cookie')).toContain('SameSite=Lax');

    const authHeader = { cookie: `deck_token=${srv.webToken}` };
    const st = await (await fetch(`${base}/api/hub/status`, { headers: authHeader })).json() as any;
    expect(st.botmux.tokenReady).toBeUndefined();
    const links = await (await fetch(base + '/api/links', { headers: authHeader })).json();
    expect(JSON.stringify(links)).not.toContain('?t=');
    expect(JSON.stringify(st)).not.toContain('bm_token_v1');

    const goDash = await fetch(`${base}/hub/go/dashboard`, { redirect: 'manual', headers: authHeader });
    expect(goDash.status).toBe(302);
    expect(goDash.headers.get('location')).toBe('http://10.37.254.93:7891/');
    expect(goDash.headers.get('cache-control')).toBe('no-store');
    expect(goDash.headers.get('referrer-policy')).toBe('no-referrer');

    const goWb = await fetch(`${base}/hub/go/workbench`, { redirect: 'manual', headers: authHeader });
    expect(goWb.status).toBe(302);
    expect(goWb.headers.get('location')).toBe('http://10.37.254.93:7891/workbench');
  });
  it('returns clean Feishu plugin links through the callback proxy and retains desktop login', async () => {
    const { base, srv } = await makeSiblings();
    const headers = { authorization: 'Bearer callback-only' };
    const desktop = await fetch(base + '/api/link', { headers });
    expect((await desktop.json()).url).toContain(srv.webToken);
    for (const [suffix, ua] of [['?client=feishu', 'proxy'], ['', macUa]]) {
      const r = await fetch(base + '/api/link' + suffix, { headers: { ...headers, 'user-agent': ua } });
      expect(await r.json()).toEqual({ ok: true, url: 'http://10.37.254.93:9388/' });
    }
    expect((await fetch(base + '/api/link?client=feishu')).status).toBe(401);
  });

  it('requires an authenticated Deck request and a separate allowed Dashboard login on the same host', async () => {
    const { base, srv, requests, baseUrl } = await makeSiblings();
    const headers = { cookie: 'deck_token=' + srv.webToken, 'user-agent': macUa };
    const links = await (await fetch(base + '/api/links', { headers })).json();
    expect(links).toMatchObject({ dashboard: '/hub/go/dashboard', workbench: '/hub/go/workbench' });
    const status = await (await fetch(base + '/api/hub/status', { headers })).json();
    expect(status.botmux).toMatchObject({ dashboardH5Url: links.dashboard, workbenchH5Url: links.workbench });
    const existing = await fetch(base + '/auth/feishu?returnTo=//evil.example', { headers, redirect: 'manual' });
    expect(existing.status).toBe(302);
    expect(existing.headers.get('location')).toBe('/hub');
    const endpoint = base + '/api/hub/dashboard-exchange';
    const post = (code: string, extra: Record<string, string>) => fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', ...extra },
      body: JSON.stringify({ code, workflowView: true, resultOnly: true, target: 'https://evil.example' }),
    });
    const auth = { ...headers, 'x-deck-csrf': '1', authorization: 'Bearer unrelated' };
    expect((await post('dashboard-ok', {})).status).toBe(401);
    expect((await post('dashboard-ok', headers)).status).toBe(403);
    expect((await post('dashboard-ok', { ...auth, origin: baseUrl })).status).toBe(403);
    expect((await post('dashboard-ok', { ...auth, 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await post('dashboard-ok', { ...auth, 'content-type': 'text/plain' })).status).toBe(415);
    expect((await post('a b c', auth)).status).toBe(400);
    expect(requests).toHaveLength(0);
    const denied = await post('stranger', auth);
    expect(denied.status).toBe(403);
    expect(denied.headers.get('set-cookie')).toBeNull();
    const ok = await post('dashboard-ok', auth);
    expect(await ok.json()).toEqual({ ok: true });
    const cookie = ok.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^botmux_dashboard_session=.+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=86400$/);
    const session = await fetch(baseUrl + '/auth/feishu/session', { headers: { cookie: cookie.split(';')[0] } });
    expect(session.status).toBe(200);
    expect((await post('dashboard-ok', auth)).status).toBe(409);
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.cookie).toBeUndefined();
      expect(request.authorization).toBeUndefined();
    }
  });

  it('uses the configured exchange path and reuses only a live workbench session', async () => {
    const config = dashboardConnection('BOTMUX_DASHBOARD_FEISHU_H5_ENABLED="true" # enabled\nBOTMUX_DASHBOARD_FEISHU_H5_ENTRY_PATH="/login/h5/"', {});
    expect(config).toMatchObject({ h5Enabled: true, h5EntryPath: '/login/h5' });
    expect(dashboardConnection('', { BOTMUX_DASHBOARD_FEISHU_H5_ENTRY_PATH: '//other.example' }).h5EntryPath).toBe('/auth/feishu');
    const { base, baseUrl, srv, sessions, probes, requests } = await makeSiblings(config.h5EntryPath);
    const cookie = 'deck_token=' + srv.webToken;
    const go = (session: string) => fetch(base + '/hub/go/dashboard?client=feishu', {
      redirect: 'manual',
      headers: { cookie: cookie + '; botmux_dashboard_token=owner; botmux_dashboard_session=' + session, authorization: 'Bearer unrelated' },
    });
    const scoped = sessions.create('ou_other_123456', undefined, 'result');
    expect((await go(scoped.token)).status).toBe(200);
    const login = await fetch(base + '/api/hub/dashboard-exchange', {
      method: 'POST', headers: { cookie, origin: base, 'x-deck-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'dashboard-fresh', entryPath: '/untrusted' }),
    });
    expect(login.status).toBe(200);
    const session = login.headers.get('set-cookie')!.split(';')[0].split('=')[1];
    const existing = await go(session);
    expect(existing.status).toBe(302);
    expect(existing.headers.get('location')).toBe(baseUrl + '/');
    expect(existing.headers.get('referrer-policy')).toBe('no-referrer');
    expect(existing.headers.has('set-cookie')).toBe(false);
    sessions.revokeToken(session);
    expect((await go(session)).status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(probes.map(p => p.cookie)).toEqual([scoped.token, session, session].map(t => 'botmux_dashboard_session=' + t));
    for (const probe of probes) expect(probe.authorization).toBeUndefined();
  });

  it('refuses redirects and unexpected cookies without exposing secrets in logs, URLs or errors', async () => {
    const session = 'session-secret-'.repeat(3);
    const code = 'one-time-login-code';
    const logs = ['warn', 'error', 'log', 'info'] as const;
    const spies = logs.map(method => vi.spyOn(console, method).mockImplementation(() => {}));
    const urls: string[] = [];
    const cookie = 'botmux_dashboard_session=' + session + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=1800';
    const responses = [
      { location: '/not-allowed' },
      { 'set-cookie': cookie + '; Domain=example.org' },
      { 'set-cookie': cookie + '; Secure' },
      { 'set-cookie': cookie.replace('1800', '99999') },
      { 'set-cookie': [cookie, 'botmux_dashboard_token=untrusted'] },
    ];
    const port = await listen(createServer((req, res) => {
      urls.push(req.url!);
      const response = responses.shift()!;
      res.writeHead(response?.location ? 307 : 200, response).end(JSON.stringify({ ok: true, session, code }));
    }));
    const { base, srv } = await makeServer({
      feishuH5: { enabled: true, appId: 'cli_fixture', appSecret: 'fixture', allowedOpenIds: ['ou_owner'], allowedUnionIds: [] },
      botmuxDashboard: { port, baseUrl: 'http://127.0.0.1:' + port, h5Enabled: true },
    });
    const errors: string[] = [];
    const count = responses.length;
    for (let i = 0; i < count; i++) {
      const result = await fetch(base + '/api/hub/dashboard-exchange', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-deck-csrf': '1', cookie: 'deck_token=' + srv.webToken },
        body: JSON.stringify({ code }),
      });
      expect(result.status).toBe(502);
      expect(result.headers.has('set-cookie')).toBe(false);
      expect(result.headers.has('location')).toBe(false);
      errors.push(await result.text());
    }
    expect(urls).toEqual(Array(count).fill('/auth/feishu/exchange'));
    const visible = JSON.stringify([errors, urls, spies.map(spy => spy.mock.calls)]);
    for (const secret of [code, session, srv.webToken]) expect(visible.includes(secret)).toBe(false);
  });

  it('rejects Deck-only credentials for HTTP and WS and accepts only a valid Dashboard session', async () => {
    const siblings = await makeSiblings();
    await attachTerminal(siblings);
    const { base, baseUrl, srv } = siblings;
    const cookie = 'deck_token=' + srv.webToken;
    const terminal = (cookie: string) => new Promise<string | number>((resolve, reject) => {
      const client = new WsClient(baseUrl.replace('http:', 'ws:') + '/s/demo/ws', {
        origin: baseUrl, headers: { cookie }, handshakeTimeout: 3000,
      });
      client.on('error', reject);
      client.on('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode!);
        client.terminate();
      });
      client.on('message', data => { resolve(data.toString()); client.close(); });
    });
    expect((await fetch(baseUrl + '/api/sessions', { headers: { cookie } })).status).toBe(401);
    expect(await terminal(cookie)).toBe(401);
    const res = await fetch(base + '/api/hub/dashboard-exchange', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-deck-csrf': '1', cookie },
      body: JSON.stringify({ code: 'dashboard-ws' }),
    });
    const both = cookie + '; ' + res.headers.get('set-cookie')!.split(';')[0];
    expect((await fetch(baseUrl + '/api/sessions', { headers: { cookie: both } })).status).toBe(200);
    expect(await terminal(both)).toBe('read');
    await fetch(baseUrl + '/auth/feishu/logout', { method: 'POST', headers: { cookie: both } });
    expect(await terminal(both)).toBe(401);
  });

  it.runIf(existsSync(executablePath))('opens Dashboard from a cold /hub, loads static assets, API and a controlled WebSocket, then enforces logout', async () => {
    const siblings = await makeSiblings();
    const { base, baseUrl, requests, srv, audit } = siblings;
    await attachTerminal(siblings);
    const browser = await chromium.launch({ executablePath });
    try {
      const page = await browser.newPage({ userAgent: macUa });
      page.setDefaultTimeout(4000);
      const urls: string[] = [], logs: string[] = [];
      page.on('console', message => logs.push(message.text()));
      page.on('request', req => urls.push(req.url()));
      page.on('websocket', ws => urls.push(ws.url()));
      await page.addInitScript(() => {
        Object.assign(window, { tt: {
          requestAccess({ success }: { success: (result: { code: string }) => void }) {
            const count = Number(sessionStorage.count || 0) + 1;
            sessionStorage.count = count;
            success({ code: count === 1 ? 'deck-1' : 'dashboard-' + count });
          },
        } });
      });
      await page.goto(base + '/hub');
      await page.locator('#go-dash').click();
      await page.waitForURL(baseUrl + '/');
      expect(await page.evaluate(() => 'dashboardLoaded' in window)).toBe(true);
      const api = () => page.evaluate(async () => {
        const sessions = await fetch('/api/sessions');
        const settings = await fetch('/api/settings');
        return [sessions.status, settings.status, settings.headers.get('x-botmux-auth-scope')];
      });
      const terminal = () => page.evaluate(() => new Promise<string>(resolve => {
        const socket = new WebSocket('ws://' + location.host + '/s/demo/ws');
        socket.onmessage = event => { resolve(event.data); socket.close(); };
        socket.onerror = () => resolve('rejected');
      }));
      expect(await api()).toEqual([200, 401, 'workbench']);
      expect(await terminal()).toBe('read');
      const session = (await page.context().cookies()).find(c => c.name === 'botmux_dashboard_session')!;
      expect(session.httpOnly).toBe(true);
      expect(await page.evaluate(() => document.cookie)).toBe('');
      await page.goto(base + '/hub');
      await page.locator('#go-wb').click();
      await page.waitForURL(baseUrl + '/#/agent-workbench');
      expect(requests).toHaveLength(1);
      expect(urls.some(url => url.startsWith(baseUrl + '/auth/'))).toBe(false);
      await page.evaluate(() => fetch('/auth/feishu/logout', { method: 'POST' }).then(r => r.json()));
      expect(await api()).toEqual([401, 401, null]);
      expect(await terminal()).toBe('rejected');
      await page.goto(base + '/hub');
      await page.locator('#go-dash').click();
      await page.waitForURL(baseUrl + '/');
      expect(await api()).toEqual([200, 401, 'workbench']);
      expect(requests).toHaveLength(2);
      const transcript = JSON.stringify({ urls, logs, audit: audit.append.mock.calls });
      for (const secret of [session.value, srv.webToken, 'deck-1', 'dashboard-2', 'dashboard-3']) {
        expect(transcript.includes(secret)).toBe(false);
      }
      expect(urls.join(' ')).not.toMatch(/[?&](t|code|token|viewToken)=/);
    } finally {
      await browser.close();
    }
  }, 20000);

  it.runIf(existsSync(executablePath))('boots the SDK under CSP with an incomplete tt, retries, and signs in across ports', async () => {
    const { base, baseUrl, requests, srv } = await makeSiblings();
    const browser = await chromium.launch({ executablePath });
    try {
      const page = await browser.newPage({ userAgent: macUa });
      page.setDefaultTimeout(4000);
      const urls: string[] = [];
      page.on('request', r => urls.push(r.url()));
      await page.addInitScript(() => { Object.assign(window, { tt: {} }); });
      // Mirror the real SDK's global lookup. The browser must enforce production
      // CSP, load the pinned script and execute it before h5sdk.ready.
      const sdk = `
        const root = new Function("return this;")();
        root.h5sdk = {ready(cb){setTimeout(cb, 0)}};
        root.tt.requestAccess = ({appID, fail}) => {
          if (appID === 'cli_test_app') fail({errno: '103'});
        };
        root.tt.requestAuthCode = ({appId, success}) => {
          if (appId === 'cli_test_app') {
            const count = Number(sessionStorage.counter || 0) + 1;
            sessionStorage.counter = count;
            success({ code: (count === 1 ? 'deck-' : 'dashboard-') + count });
          }
        };
      `;
      const hash = 'sha256-' + createHash('sha256').update(sdk).digest('base64');
      await page.route(/\/(auth\/feishu\?|hub\/go\/)/, async route => {
        const response = await route.fetch({ maxRedirects: 0 });
        const body = (await response.text()).replace(/sha256-[A-Za-z0-9+/=]+/, hash);
        await route.fulfill({ response, body });
      });
      let first = true;
      await page.route('https://lf-scm-cn.feishucdn.com/**', async route => {
        await route.fulfill({ contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' },
          body: first ? 'window.untrusted = true' : sdk });
        first = false;
      });
      await page.goto(base + '/auth/feishu?returnTo=%2Fhub');
      await page.locator('#retry').waitFor();
      expect(await page.evaluate(() => 'untrusted' in window)).toBe(false);
      await page.locator('#retry').click();
      await page.waitForURL(base + '/hub');
      await page.waitForSelector('#entry-url-preview', { state: 'attached' });
      expect(await page.locator('#entry-url-preview').textContent()).toBe(base + '/hub');
      for (const [id, path] of [['go-wb', '/#/agent-workbench'], ['go-dash', '/']]) {
        await page.locator('#' + id).click();
        await page.waitForURL(baseUrl + path);
        expect(await page.locator('body').textContent()).toBe('signed-in');
        await page.goto(base + '/hub');
      }
      expect(requests).toHaveLength(1);
      expect(urls.join(' ')).not.toContain(srv.webToken);
      expect(urls.join(' ')).not.toMatch(/[?&](t|code|token)=/);
      expect(urls.some(url => url.startsWith(baseUrl + '/auth/'))).toBe(false);
    } finally {
      await browser.close();
    }
  }, 20000);
});
