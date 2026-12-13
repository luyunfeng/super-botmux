import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { createFeishuHandlers } from '../../plugins/deck/src/feishu/index.js';
import { createEngine } from '../../plugins/deck/src/engine/reconcile.js';
import * as recap from '../../plugins/deck/src/engine/recap.js';
import { createStore } from '../../plugins/deck/src/core/store.js';
import { loadConfig } from '../../plugins/deck/src/core/config.js';
import { saveTriagedPersonalActions } from '../../plugins/deck/src/core/personal-actions.js';
import { startDeckServer, type DeckServer } from '../../plugins/deck/src/service/server.js';

let dir: string, srv: DeckServer, base: string;
const url = 'https://applink.feishu.cn/message/detail';
const dashboard = 'http://10.37.254.93:7891';
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deck-inbox-web-'));
  const store = createStore({ home: dir });
  let cfg = loadConfig(dir);
  cfg.autoDiscoverRepos = false;
  cfg.web.publicUrl = 'http://10.37.254.93:9388';
  const config = () => cfg;
  const exec = async () => ({ code: 0, stdout: '', stderr: '' });
  const engine = createEngine({ store, config, exec, statePath: join(dir, 'scan.json') });
  const createdAt = Date.now() - 1000;
  saveTriagedPersonalActions(dir, [
    { id: 'at:req', source: 'at', title: '<card>@小甲(ou_test) 请确认上线</card>', who: '测试群 · 同事',
      createdAt, signalAt: createdAt, groupKey: 'at-chat:one', url, priority: 'medium' },
    { id: 'at:all', source: 'at', title: '<at user_id="all"></at> @_all 英语作业', priority: 'high', repeated: true, createdAt },
  ], 'test');
  const { snapshot } = await engine.tick();
  snapshot.agents.push({ key: 'demo:agent', source: 'demo', cli: 'test', title: 'Demo agent', status: 'working' });
  srv = await startDeckServer({
    host: '127.0.0.1', port: 0, deckHome: dir, pluginHome: dir, store, engine, exec, loadConfig: config,
    saveConfig: c => { cfg = c; }, recap, disableLoop: true,
    feishu: createFeishuHandlers({ engine, store, config }), callbackToken: 'test-callback',
    feishuH5: { enabled: true, appId: 'cli_test', appSecret: 'test', allowedOpenIds: ['ou_owner'], allowedUnionIds: [] },
    feishuH5Exchanger: async code => ({ openId: code === 'stub' ? 'ou_owner' : 'unknown' }),
    botmuxDashboard: { baseUrl: dashboard, port: 7891, h5Enabled: true }, probeBotmuxHealth: async () => true,
  });
  base = 'http://127.0.0.1:' + srv.port;
});
afterEach(async () => { await srv?.close(); rmSync(dir, { recursive: true, force: true }); });

it('returns a freshly reconciled queue and updates the saved snapshot without waiting for a tick', async () => {
  const call = async (path: string, method = 'GET') => {
    const r = await fetch(base + path, { method, headers: { cookie: 'deck_token=' + srv.webToken,
      'x-deck-csrf': '1', 'user-agent': 'Lark/7.20.0', 'content-type': 'application/json' } });
    expect(r.status).toBe(200);
    return r.json();
  };
  const links = await call('/api/links');
  expect(links.workbench).toBe(dashboard + '/auth/feishu?returnTo=%2F%23%2Fagent-workbench');
  expect(links.dashboard).toBe(dashboard + '/auth/feishu');
  const path = '/api/personal/actions/at%3Areq/';
  const dismissed = await call(path + 'dismiss', 'POST');
  expect(dismissed.attentionInbox).toMatchObject([{ officeId: 'at:all', priority: 'P2', title: '英语作业' }]);
  expect(dismissed.actions.dismissed).toMatchObject([{ id: 'at:req', title: '@小甲 请确认上线', url, dismissedAt: expect.any(Number) }]);
  expect((await call('/api/snapshot')).attentionInbox).toEqual(dismissed.attentionInbox);
  const restored = await call(path + 'restore', 'POST');
  expect(restored.actions.dismissed).toHaveLength(0);
  expect(restored.attentionInbox).toHaveLength(2);
  expect((await call('/api/snapshot')).attentionInbox).toEqual(restored.attentionInbox);
});

it('syncs a Feishu dismissal to the web and restores its original link after the source scan rolls over', async () => {
  const r = await fetch(base + '/botmux/card-actions/v1', {
    method: 'POST', headers: { authorization: 'Bearer test-callback', 'content-type': 'application/json' },
    body: JSON.stringify({ action: { value: { action: 'deck.pa_dismiss', id: 'at:req' } }, privileges: { canOperate: true } }),
  });
  expect((await r.json()).ack.toast.type).toBe('success');
  const headers = { cookie: 'deck_token=' + srv.webToken, 'x-deck-csrf': '1' };
  expect((await (await fetch(base + '/api/snapshot', { headers })).json()).attentionInbox).toHaveLength(1);
  saveTriagedPersonalActions(dir, [], 'test');
  const restore = await fetch(base + '/api/personal/actions/at%3Areq/restore', { method: 'POST', headers });
  expect((await restore.json()).attentionInbox).toMatchObject([{ officeId: 'at:req', priority: 'P2', url }]);
});

const executablePath = process.env.DECK_CHROMIUM || chromium.executablePath();
it.runIf(existsSync(executablePath))('runs H5, hub, tabs, settings, drawer and cross-tab dismiss/restore in Chromium', async () => {
  const browser = await chromium.launch({ executablePath });
  const errors: string[] = [];
  try {
    const context = await browser.newContext({ userAgent: 'Mozilla/5.0 Lark/7.20.0', viewport: { width: 412, height: 870 } });
    context.setDefaultTimeout(7000);
    context.on('page', p => p.on('pageerror', e => errors.push(e.message)));
    context.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    context.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
    await context.addInitScript(() => Object.assign(window, { tt: { requestAccess({ success }: any) { success({ code: 'stub' }); } } }));
    // The real dashboard is a separate process. Verify each outbound destination without sending it any data.
    await context.route(dashboard + '/**', route => route.fulfill({ contentType: 'text/html', body: '<p>dashboard</p>' }));
    const page = await context.newPage();
    await page.goto(base + '/hub');
    await page.waitForURL(base + '/hub');
    const focus = (await (await context.request.get(base + '/api/config')).json()).baseOverview.focusViewUrl;
    expect(await page.locator('#go-base').getAttribute('href')).toBe(focus);
    for (const [id, path] of [['go-wb', '/auth/feishu?returnTo=%2F%23%2Fagent-workbench'], ['go-dash', '/auth/feishu']]) {
      await page.locator('#' + id).click();
      await page.waitForURL(dashboard + path);
      await page.goto(base + '/hub');
    }
    await page.locator('a[href="/architecture"]').click();
    await page.waitForSelector('#graph .node');
    await page.locator('#filters button').first().click();
    await page.goto(base + '/hub');
    await page.locator('#go-deck').click();
    const dismiss = '[data-act=pa-dismiss][data-id="at:req"]';
    await page.waitForSelector(dismiss);
    const twin = await context.newPage();
    await twin.goto(base);
    await twin.waitForSelector(dismiss);
    await page.bringToFront();
    await twin.waitForFunction(() => document.querySelector('#banner')?.hasAttribute('hidden'));
    expect(await page.locator('.queue-head').locator('..').innerText()).not.toMatch(/ou_|<at|@_all|P0/);
    // The UI must update before the network response and roll back on a failed write.
    let unblock!: () => void;
    const deferred = new Promise<void>(resolve => { unblock = resolve; });
    await page.route('**/dismiss', async route => {
      await deferred;
      await route.fulfill({ json: { ok: false } });
    }, { times: 1 });
    await page.locator(dismiss).click();
    expect(await page.locator(dismiss).count()).toBe(0);
    expect(await page.locator('#tab-overview .count').textContent()).toBe('1');
    unblock();
    await page.waitForSelector(dismiss);
    await page.locator(dismiss).click();
    await page.waitForSelector('[data-act=pa-dismissed-toggle]');
    await twin.waitForSelector('[data-act=pa-dismissed-toggle]');
    for (const p of [page, twin]) {
      expect(await p.locator(dismiss).count()).toBe(0);
      expect(await p.locator('#tab-overview .count').textContent()).toBe('1');
    }
    await page.locator('[data-act=pa-dismissed-toggle]').click();
    expect(await page.locator('#ignored-items a').getAttribute('href')).toBe(url);
    await page.locator('[data-act=pa-restore]').click();
    await twin.waitForSelector(dismiss);
    await page.bringToFront();
    await page.waitForSelector(dismiss);
    expect(await page.locator('#tab-overview .count').textContent()).toBe('2');
    await page.locator('[data-act=open-agent]').first().click();
    await page.locator('#drawer [data-act=close-drawer]').click();
    await page.locator('#btn-settings').click();
    expect(await page.locator('#go-base').getAttribute('href')).toBe(focus);
    await page.locator('#base-overview [name=focusViewUrl]').fill(focus + '&demo=1');
    const field = (scope: string, name: string) => page.locator('[data-engine=' + scope + '] [name=' + name + ']');
    expect(await field('assistant', 'cli').inputValue()).toBe('agy');
    expect(await field('preRunner', 'model').inputValue()).toBe('gemini-4-neon-medium');
    expect(await field('feishuDigest', 'profile').inputValue()).toBe('doujie');
    await field('feishuDigest', 'profile').fill('office-ro');
    await field('assistant', 'cli').fill('local-team');
    await field('assistant', 'model').fill('chat-v1');
    await field('assistant', 'effort').fill('balanced');
    await field('preRunner', 'cli').fill('codex');
    await field('preRunner', 'enabled').uncheck();
    await page.locator('[data-act=route-add]').click();
    await page.locator('#route-rows input').nth(0).fill('gateway');
    await page.locator('#route-rows input').nth(1).fill(dir);
    await page.locator('#engine-form [name=quietHours]').fill('10:30-11:00');
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/config') && r.request().method() === 'PATCH'),
      page.locator('#engine-form [type=submit]').click()]);
    const stored = await (await context.request.get(base + '/api/config')).json();
    expect(stored).toMatchObject({
      assistant: { cli: 'local-team', model: 'chat-v1', effort: 'balanced' },
      preRunner: { cli: 'codex', enabled: false },
      feishuDigest: { cli: 'doubao', profile: 'office-ro', env_id: 'vm' },
      projectRoutes: [{ match: 'gateway', repo: dir }],
      notify: { quietHours: ['10:30-11:00'] },
    });
    const arch = await (await context.request.get(base + '/api/architecture')).json();
    expect(arch.runtime.engines).toMatchObject({ assistant: 'local-team · chat-v1 (balanced)',
      profile: 'office-ro', cloudTarget: { bot: 'doujie', env_id: 'vm' }, preRunner: '关闭' });
    await page.locator('#settings [data-act=settings-toggle]').click();
    await page.waitForSelector('#go-base[href$="demo=1"]');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 850 });
    for (const key of await page.locator('#tabs [data-tab]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-tab')))) {
      await page.locator('#tab-' + key).click();
      expect(await page.locator('#view').getAttribute('aria-labelledby')).toBe('tab-' + key);
      if (key === 'architecture') await page.frameLocator('iframe').locator('#graph .node').first().waitFor();
      else expect((await page.locator('#view').innerText()).trim().length).toBeGreaterThan(0);
    }
    expect(errors).toEqual([]);
  } catch (error) {
    console.error(errors);
    throw error;
  } finally { await browser.close(); }
}, 30000);
