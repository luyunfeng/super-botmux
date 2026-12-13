import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { DeckServerOptions } from '../server.js';
import { HttpError, isStr, readJson, sendJson } from './http.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dashboardH5EntryPath, isFeishuClientUserAgent } from '../feishu-h5-auth.js';
import { loadPersonalActionsState, visiblePersonalActions } from '../../core/personal-actions.js';
import type { DeckSnapshot } from '../../types.js';
import { buildBotRoster, renderBotRosterMarkdown, saveBotRole, type BotRoleTier } from '../../core/bot-roster.js';
import { configPath } from '../../core/config.js';

export function resolveBotmuxBase(opts: Pick<DeckServerOptions, 'botmuxDashboard' | 'loadConfig'>, localAddress?: string): string {
  const dashboard = opts.botmuxDashboard;
  const port = dashboard?.port ?? 7891;
  if (dashboard?.baseUrl) return dashboard.baseUrl.replace(/\/+$/, '');
  const publicUrl = opts.loadConfig().web.publicUrl;
  if (publicUrl && URL.canParse(publicUrl)) {
    const u = new URL(publicUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') return `${u.protocol}//${u.hostname}:${port}`;
  }
  // A LAN WebView's 127.0.0.1 is the phone/laptop. Use the server's actual
  // listening address when no public URL is set, never an arbitrary Host.
  const ip = localAddress?.replace(/^::ffff:/i, '') || '127.0.0.1';
  return `http://${ip.includes(':') ? '[' + ip + ']' : ip}:${port}`;
}

// Host-only cookies work across ports, never across hosts. Only use the local
// exchange for Deck's configured sibling Dashboard. Host never selects an upstream.
export function canUseDashboardExchange(opts: DeckServerOptions, req: IncomingMessage, base: string): boolean {
  const dashboard = opts.botmuxDashboard;
  if (!opts.feishuH5?.enabled || !dashboard?.h5Enabled || !req.headers.host) return false;
  try {
    const target = new URL(base);
    const source = new URL(target.protocol + '//' + req.headers.host);
    return target.origin === base && ['http:', 'https:'].includes(target.protocol)
      && Number(target.port) === dashboard.port
      && source.host === req.headers.host.toLowerCase() && source.hostname === target.hostname
      && source.port !== target.port;
  } catch { return false; }
}

export function botmuxLinks(base: string, h5: boolean, local = false, entryPath?: string) {
  if (h5 && local) return { dashboard: '/hub/go/dashboard', workbench: '/hub/go/workbench' };
  const entry = base + dashboardH5EntryPath(entryPath);
  return {
    dashboard: h5 ? entry : base + '/',
    workbench: h5 ? entry + '?returnTo=%2F%23%2Fagent-workbench' : base + '/workbench',
  };
}

interface DashboardReply {
  status: number;
  cookie?: string;
  body?: { ok?: boolean; h5?: { enabled?: boolean; appId?: string } };
}

// Only these two calls carry credentials. Dial the literal loopback address
// without redirects, the global fetch dispatcher or an environment proxy.
async function dashboardRequest(port: number, input: { session: string } | { code: string; entryPath?: string }) {
  const probe = 'session' in input;
  const body = probe ? undefined : JSON.stringify({ code: input.code });
  return new Promise<DashboardReply>((resolve, reject) => {
    const call = request({
      hostname: '127.0.0.1', port, agent: false, method: probe ? 'GET' : 'POST',
      path: probe ? '/api/workbench/h5-context' : dashboardH5EntryPath(input.entryPath) + '/exchange',
      headers: probe ? { cookie: 'botmux_dashboard_session=' + input.session } : { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(probe ? 1500 : 10_000),
    }, response => {
      const status = response.statusCode ?? 502;
      const cookies = response.headers['set-cookie'];
      if (status !== 200) {
        response.destroy();
        return resolve({ status });
      }
      let text = '';
      response.setEncoding('utf8');
      response.on('error', reject);
      response.on('data', chunk => {
        text += chunk;
        if (text.length > 16_384) response.destroy(new Error('oversize dashboard response'));
      });
      response.on('end', () => {
        try { resolve({ status, body: JSON.parse(text), cookie: cookies?.length === 1 ? cookies[0] : undefined }); }
        catch { resolve({ status: 502 }); }
      });
    });
    call.on('error', reject);
    call.end(body);
  }).catch((): DashboardReply => ({ status: 502 }));
}

// /session also accepts result-only cookies. Check a Workbench-only API.
export async function hasDashboardSession(port: number, session: string | undefined, appId: string): Promise<boolean> {
  if (!session || !/^[\w-]{32,256}$/.test(session)) return false;
  const { body } = await dashboardRequest(port, { session });
  return body?.ok === true && body.h5?.enabled === true && body.h5.appId === appId;
}

// A fresh code goes to Dashboard's own allowlist, audit and session store. Never
// forward cookies, bearer credentials, scope flags or a caller-supplied URL.
async function exchangeDashboardCode(req: IncomingMessage, res: ServerResponse, base: string,
  dashboard: NonNullable<DeckServerOptions['botmuxDashboard']>) {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if ((site && site !== 'same-origin') || (origin && origin !== new URL(base).protocol + '//' + req.headers.host?.toLowerCase())) {
    throw new HttpError(403, 'csrf', '请从总控台发起免登');
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type', '请使用 JSON 请求');
  }
  const { code } = await readJson(req);
  if (typeof code !== 'string' || code.length < 4 || code.length > 2048 || /[\s\0]/.test(code)) {
    throw new HttpError(400, 'invalid_code', '授权码无效');
  }
  const { status, body, cookie = '' } = await dashboardRequest(dashboard.port, { code, entryPath: dashboard.h5EntryPath });
  if (status !== 200) {
    const errorStatus = [400, 403, 409, 429, 503].includes(status) ? status : 502;
    throw new HttpError(errorStatus, 'dashboard_exchange_failed', 'Botmux 身份校验失败');
  }
  // Only the host-only, expiring session issued by dashboardSessionCookie.
  const match = /^botmux_dashboard_session=[\w-]{32,256}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=([1-9]\d{0,4})(; Secure)?$/.exec(cookie);
  if (body?.ok !== true || !match || Number(match[1]) > 86400 || (match[2] && !base.startsWith('https://'))) {
    throw new HttpError(502, 'dashboard_session_missing', 'Botmux 未返回有效会话');
  }
  res.setHeader('set-cookie', cookie);
  return sendJson(res, 200, { ok: true });
}

export async function portalApi(opts: DeckServerOptions, now: () => number, snapshot: () => Promise<DeckSnapshot>,
  actualPort: number, req: IncomingMessage, res: ServerResponse, method: string, path: string) {
    let m: RegExpExecArray | null;
    if (method === 'POST' && path === '/api/hub/dashboard-exchange') {
      const base = resolveBotmuxBase(opts, req.socket.localAddress);
      if (!opts.botmuxDashboard || !canUseDashboardExchange(opts, req, base)) {
        throw new HttpError(404, 'not_found', '未启用同主机免登');
      }
      return exchangeDashboardCode(req, res, base, opts.botmuxDashboard);
    }

    if (method === 'GET' && path === '/api/links') {
      const base = resolveBotmuxBase(opts, req.socket.localAddress);
      const h5 = !!opts.botmuxDashboard?.h5Enabled && isFeishuClientUserAgent(req.headers['user-agent']);
      return sendJson(res, 200, {
        ok: true,
        ...botmuxLinks(base, h5, canUseDashboardExchange(opts, req, base), opts.botmuxDashboard?.h5EntryPath),
        bots: `${base}/#/bots`,
        roles: `${base}/#/roles`,
        schedules: `${base}/#/schedules`,
        sessions: `${base}/#/sessions`,
      });
    }

    if (method === 'GET' && path === '/api/bots') {
      const snap = await snapshot();
      const cfg = opts.loadConfig();
      const activeBotNames = snap.agents
        .filter(a => a.botName && a.feishuUrl)
        .map(a => a.botName!);
      const roster = buildBotRoster({
        botsJsonPath: opts.botsJsonPath ?? join(homedir(), '.botmux', 'bots.json'),
        deckHome: opts.deckHome,
        config: cfg,
        feishuChannelProfile: cfg.notify.larkProfile,
        activeBotNames,
        now: now(),
      });
      return sendJson(res, 200, { ok: true, configFile: configPath(opts.deckHome), ...roster });
    }

    if (method === 'GET' && path === '/api/bots/markdown') {
      const snap = await snapshot();
      const cfg = opts.loadConfig();
      const activeBotNames = snap.agents
        .filter(a => a.botName && a.feishuUrl)
        .map(a => a.botName!);
      const roster = buildBotRoster({
        botsJsonPath: opts.botsJsonPath ?? join(homedir(), '.botmux', 'bots.json'),
        deckHome: opts.deckHome,
        config: cfg,
        feishuChannelProfile: cfg.notify.larkProfile,
        activeBotNames,
        now: now(),
      });
      return sendJson(res, 200, { ok: true, markdown: renderBotRosterMarkdown(roster, cfg) });
    }

    if (method === 'PATCH' && (m = /^\/api\/bots\/([^/]+)\/role$/.exec(path))) {
      const id = decodeURIComponent(m[1]).trim();
      if (!id) throw new HttpError(400, 'bad_bot_id', '机器人标识不能为空');
      const body = await readJson(req);
      const validTiers = new Set(['hub', 'project', 'free', 'ops', 'legacy']);
      if (body.tier !== undefined && (!isStr(body.tier) || !validTiers.has(body.tier))) {
        throw new HttpError(400, 'bad_tier', '层级只能是 hub、project、free、ops 或 legacy');
      }
      const saved = saveBotRole(
        opts.deckHome,
        id,
        {
          ...(isStr(body.role) ? { role: body.role } : {}),
          ...(isStr(body.tier) ? { tier: body.tier as BotRoleTier } : {}),
          ...(isStr(body.summary) ? { summary: body.summary } : {}),
          ...(isStr(body.dirNote) ? { dirNote: body.dirNote } : {}),
        },
        now(),
      );
      const snap = await snapshot();
      const cfg = opts.loadConfig();
      const activeBotNames = snap.agents
        .filter(a => a.botName && a.feishuUrl)
        .map(a => a.botName!);
      const roster = buildBotRoster({
        botsJsonPath: opts.botsJsonPath ?? join(homedir(), '.botmux', 'bots.json'),
        deckHome: opts.deckHome,
        config: cfg,
        feishuChannelProfile: cfg.notify.larkProfile,
        activeBotNames,
        now: now(),
      });
      return sendJson(res, 200, { ok: true, saved, configFile: configPath(opts.deckHome), ...roster });
    }

    if (method === 'GET' && path === '/api/hub/status') {
      const snap = await snapshot();
      const actions = loadPersonalActionsState(opts.deckHome);
      const pa = visiblePersonalActions(actions);
      const bmPort = opts.botmuxDashboard?.port ?? 7891;
      const hostBase = opts.loadConfig().web.publicUrl;
      const bmBase = resolveBotmuxBase(opts, req.socket.localAddress);
      const direct = botmuxLinks(bmBase, false);
      const feishu = botmuxLinks(bmBase, true, canUseDashboardExchange(opts, req, bmBase), opts.botmuxDashboard?.h5EntryPath);
      const probe = opts.probeBotmuxHealth ?? (async () => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 1_500);
        timer.unref?.();
        try {
          const r = await fetch(`http://127.0.0.1:${bmPort}/`, { method: 'HEAD', signal: ac.signal });
          return r.status < 500;
        } catch {
          return false;
        } finally {
          clearTimeout(timer);
        }
      });
      const online = await probe();
      const h5Enabled = opts.botmuxDashboard?.h5Enabled ?? false;

      const dirtyBranches = (snap.branches ?? []).filter(b => b.flags.length > 0).length;
      return sendJson(res, 200, {
        ok: true,
        deck: {
          online: true,
          url: hostBase ? `${hostBase.replace(/\/+$/, '')}/` : `http://127.0.0.1:${actualPort}/`,
          agents: snap.agents.length,
          needsYou: pa.active.length,
          stories: actions.storyline.length,
          triageMetrics: actions.triage?.metrics,
          branches: dirtyBranches,
        },
        botmux: {
          online,
          port: bmPort,
          h5Enabled,

          dashboardUrl: direct.dashboard,
          workbenchUrl: direct.workbench,
          dashboardH5Url: feishu.dashboard,
          workbenchH5Url: feishu.workbench,
        },
      });
    }

    throw new HttpError(404, 'not_found', '没有这个接口');
}
