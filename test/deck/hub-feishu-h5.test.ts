import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDeckServer, type DeckServer } from '../../plugins/deck/src/service/server.js';
import { resolveDeckFeishuH5Config, safeDeckReturnTo } from '../../plugins/deck/src/service/feishu-h5-auth.js';
import { loadConfig } from '../../plugins/deck/src/core/config.js';
import { createStore } from '../../plugins/deck/src/core/store.js';

const servers: DeckServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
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
    recap: { recapRange: () => ({ from: 0, to: 0, label: 'today' }), buildRecap: () => ({} as any) },
    disableLoop: true,
    ...overrides,
  });
  servers.push(srv);
  return { srv, base: `http://127.0.0.1:${srv.port}`, dir };
}

describe('Deck Feishu H5 auth and /hub unified portal', () => {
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
});
