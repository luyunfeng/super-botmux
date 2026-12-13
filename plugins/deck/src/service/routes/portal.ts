import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeckServerOptions } from '../server.js';
import { HttpError, isStr, readJson, sendJson } from './http.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isFeishuClientUserAgent } from '../feishu-h5-auth.js';
import { loadPersonalActionsState, visiblePersonalActions } from '../../core/personal-actions.js';
import type { DeckSnapshot } from '../../types.js';
import { buildBotRoster, renderBotRosterMarkdown, saveBotRole, type BotRoleTier } from '../../core/bot-roster.js';
import { configPath } from '../../core/config.js';

export function botmuxLinks(base: string, h5: boolean) {
  return {
    dashboard: h5 ? base + '/auth/feishu' : base + '/',
    workbench: h5 ? base + '/auth/feishu?returnTo=%2F%23%2Fagent-workbench' : base + '/workbench',
  };
}

export async function portalApi(opts: DeckServerOptions, now: () => number, snapshot: () => Promise<DeckSnapshot>,
  actualPort: number, resolveBotmuxBase: () => string, req: IncomingMessage, res: ServerResponse, method: string, path: string) {
    let m: RegExpExecArray | null;
    if (method === 'GET' && path === '/api/links') {
      const base = resolveBotmuxBase();
      const h5 = !!opts.botmuxDashboard?.h5Enabled && isFeishuClientUserAgent(req.headers['user-agent']);
      return sendJson(res, 200, {
        ok: true,
        ...botmuxLinks(base, h5),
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
      const bmBase = resolveBotmuxBase();
      const direct = botmuxLinks(bmBase, false);
      const feishu = botmuxLinks(bmBase, true);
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
