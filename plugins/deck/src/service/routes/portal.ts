import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeckServerOptions } from '../server.js';
import { HttpError, isStr, readJson, sendJson } from './http.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { loadPersonalActionsState, visiblePersonalActions } from '../../core/personal-actions.js';
import type { DeckSnapshot } from '../../types.js';
import { buildBotRoster, renderBotRosterMarkdown, saveBotRole, type BotRoleTier } from '../../core/bot-roster.js';
import { configPath } from '../../core/config.js';
export async function portalApi(opts: DeckServerOptions, now: () => number, snapshot: () => Promise<DeckSnapshot>,
  actualPort: number, resolveBotmuxBase: () => string, req: IncomingMessage, res: ServerResponse, method: string, path: string) {
    let m: RegExpExecArray | null;
    if (method === 'GET' && path === '/api/links') {
      const botmuxDir = join(homedir(), '.botmux');
      let dashPort = '7891';
      try {
        const p = readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8').trim();
        if (/^\d{2,5}$/.test(p)) dashPort = p;
      } catch { /* default 7891 */ }
      const reqHost = String(req.headers.host ?? '').trim();
      let host = reqHost ? reqHost.replace(/:\d+$/, '') : '';
      if (!host) {
        const pub = opts.loadConfig().web.publicUrl;
        try { if (pub) host = new URL(pub).hostname; } catch { /* ignore */ }
      }
      if (!host || host === '0.0.0.0') host = '127.0.0.1';
      const base = `http://${host}:${dashPort}`;
      return sendJson(res, 200, {
        ok: true,
        workbench: `${base}/workbench`,
        dashboard: `${base}/`,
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
      const pa = visiblePersonalActions(loadPersonalActionsState(opts.deckHome));
      const bmPort = opts.botmuxDashboard?.port ?? 7891;
      const hostBase = opts.loadConfig().web.publicUrl;
      const bmBase = resolveBotmuxBase();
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
          stories: (loadPersonalActionsState(opts.deckHome).storyline ?? []).length,
          branches: dirtyBranches,
        },
        botmux: {
          online,
          port: bmPort,
          h5Enabled,

          dashboardUrl: `${bmBase}/`,
          workbenchUrl: `${bmBase}/workbench`,
          dashboardH5Url: `${bmBase}/auth/feishu`,
          workbenchH5Url: `${bmBase}/auth/feishu?returnTo=%2F%23%2Fagent-workbench`,
        },
      });
    }

    throw new HttpError(404, 'not_found', '没有这个接口');
}
