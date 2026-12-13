import { HttpError, isObj, isStr, isStrArr, readJson, sendJson } from './routes/http.js';
import { createOfficeRoutes } from './routes/office.js';
import { botmuxLinks, canUseDashboardExchange, hasDashboardSession, portalApi, resolveBotmuxBase } from './routes/portal.js';
import { devApi } from './routes/dev.js';
import { loadPersonalActionsState, type DevStoryContext, type PersonalActionItem, type PersonalStoryEntry } from '../core/personal-actions.js';
import { loadDocMemory, type ScannedDocInput } from '../core/doc-memory.js';
import { EntryRegistry } from '../adapters/registry.js';
// HTTP server of the deck plugin: web page, JSON API, SSE, Feishu callbacks, scan loop.
// Everything arrives through options so tests can inject fakes.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentSummary, AgentView, BoardInput, Card, CardPatch, DeckConfig, DeckEvent, DeckSnapshot, Engine, EventKind, EventQuery, Exec,
  FeishuHandlers, NewCard, Notifier, Recap, RecapInput, RecapRange, RecapRangeName, Store, TickResult,
} from '../types.js';
import { DEFAULT_BASE_OVERVIEW, DEFAULT_ENGINES, patchBaseOverview, patchEngine, personalProfile } from '../core/config.js';
import { CARD_KINDS, CARD_STATUSES, needsUser } from '../types.js';
import { normalizeCardId } from '../core/ids.js';
import { oneLine, truncate } from '../core/text.js';
import { canonicalPath, webTokenPath, writeFileAtomic } from '../core/paths.js';
import { loadAgentSummaries, upsertAgentSummary } from '../core/agent-summaries.js';
import type { PersonalFeishuSnapshot } from '../scan/feishu-personal.js';
import { dispatchCard } from './dispatch.js';
import {
  createDeckFeishuH5Exchanger,
  deckWebLink,
  handleDeckFeishuH5Request,
  isFeishuClientUserAgent,
  safeDeckReturnTo,
  sendFeishuH5Entry,
  type DeckFeishuH5Config,
  type DeckFeishuH5Exchanger,
} from './feishu-h5-auth.js';
import { readArchitecture } from '../core/architecture.js';
import { renderHubPageHtml } from './hub-page.js';

const VERSION = '0.1.0';
const KEY_ALLOWLIST = new Set([
  'Enter', 'Escape', 'Tab', 'Up', 'Down', 'Left', 'Right', 'Space', 'BSpace', 'y', 'n',
  '1', '2', '3', '4', '5', '6', '7', '8', '9', 'C-c',
]);

export interface DeckServerOptions {
  port: number;
  host: string;
  deckHome: string;
  pluginHome: string;
  botsJsonPath?: string;
  callbackToken?: string;
  store: Store;
  engine: Engine;
  registry?: EntryRegistry;
  feishu?: FeishuHandlers;
  notifier?: Notifier;
  exec: Exec;
  loadConfig: () => DeckConfig;
  updateConfig?: (fn: (cfg: DeckConfig) => DeckConfig) => DeckConfig;
  saveConfig: (cfg: DeckConfig) => void;
  recap: {
    recapRange: (name: RecapRangeName, now: number, tz: string) => RecapRange;
    buildRecap: (input: RecapInput) => Recap;
  };
  writeBoard?: (input: BoardInput) => void;
  dispatch?: typeof dispatchCard;
  summarizeAgent?: (input: { agent: AgentView; screen?: string; events: DeckEvent[] }) => Promise<AgentSummary | undefined>;
  fetchPersonal?: () => Promise<PersonalFeishuSnapshot>;
  fetchRecentDocs?: (opts?: { since?: string; maxPages?: number }) => Promise<{ docs: ScannedDocInput[]; error?: string }>;
  digestPersonal?: (snap: PersonalFeishuSnapshot) => Promise<string | undefined>;
  triagePersonal?: (
    snap: PersonalFeishuSnapshot,
    dev: DevStoryContext,
    prompt: string,
  ) => Promise<{ digest?: string; items: PersonalActionItem[]; storyline?: PersonalStoryEntry[]; memorySuggestions?: string[]; engine?: string } | undefined>;
  restartService?: (target: 'deck' | 'botmux' | 'herdr-reload') => Promise<{ message: string }>;
  feishuH5?: DeckFeishuH5Config;
  feishuH5Exchanger?: DeckFeishuH5Exchanger;
  botmuxDashboard?: { baseUrl?: string; port: number; h5Enabled: boolean; h5EntryPath?: string };
  probeBotmuxHealth?: () => Promise<boolean>;
  now?: () => number;
  tickMs?: number;
  disableLoop?: boolean;
  webHtmlPath?: string;
  /** Feishu handler budget before the fallback reply. Default 2500. */
  feishuTimeoutMs?: number;
}

export interface DeckServer {
  port: number;
  close(): Promise<void>;
  webToken: string;
  triggerPersonalTriage(opts?: { notifyForce?: boolean }): Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function loadWebToken(pluginHome: string): string {
  const path = webTokenPath(pluginHome);
  try {
    const t = readFileSync(path, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch { /* create below */ }
  const token = randomBytes(32).toString('base64url');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, token + '\n', 0o600);
  return token;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function bearerOf(req: IncomingMessage): string | undefined {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  return m?.[1];
}

function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain'): void {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

function humanizeBranch(branch: string): string {
  const stripped = branch.replace(/^[a-z]+\//i, '').replace(/[-_]+/g, ' ').trim();
  return stripped || branch;
}

function validateNewCard(body: Record<string, unknown>): NewCard {
  const out: NewCard = { title: '' };
  if (!isStr(body.title) || !oneLine(body.title)) throw new HttpError(400, 'bad_title', '标题不能为空');
  out.title = truncate(oneLine(body.title), 200);
  if (body.status !== undefined) {
    if (!CARD_STATUSES.includes(body.status as never)) throw new HttpError(400, 'bad_status', '状态不合法');
    out.status = body.status as NewCard['status'];
  }
  if (body.kind !== undefined) {
    if (!CARD_KINDS.includes(body.kind as never)) throw new HttpError(400, 'bad_kind', '类型不合法');
    out.kind = body.kind as NewCard['kind'];
  }
  for (const k of ['repo', 'branch', 'worktree', 'due', 'body', 'outcome'] as const) {
    if (body[k] === undefined) continue;
    if (!isStr(body[k])) throw new HttpError(400, `bad_${k}`, `${k} 必须是字符串`);
    out[k] = body[k] as string;
  }
  for (const k of ['tags', 'links', 'agents'] as const) {
    if (body[k] === undefined) continue;
    if (!isStrArr(body[k])) throw new HttpError(400, `bad_${k}`, `${k} 必须是字符串数组`);
    out[k] = body[k] as string[];
  }
  return out;
}

function validatePatch(body: Record<string, unknown>): CardPatch {
  const patch: CardPatch = {};
  if (body.title !== undefined) {
    if (!isStr(body.title) || !oneLine(body.title)) throw new HttpError(400, 'bad_title', '标题不能为空');
    patch.title = truncate(oneLine(body.title), 200);
  }
  if (body.status !== undefined) {
    if (!CARD_STATUSES.includes(body.status as never)) throw new HttpError(400, 'bad_status', '状态不合法');
    patch.status = body.status as CardPatch['status'];
  }
  if (body.kind !== undefined) {
    if (!CARD_KINDS.includes(body.kind as never)) throw new HttpError(400, 'bad_kind', '类型不合法');
    patch.kind = body.kind as CardPatch['kind'];
  }
  for (const k of ['repo', 'branch', 'worktree', 'due', 'outcome'] as const) {
    if (body[k] === undefined) continue;
    if (body[k] !== null && !isStr(body[k])) throw new HttpError(400, `bad_${k}`, `${k} 必须是字符串或 null`);
    patch[k] = body[k] as string | null;
  }
  if (body.body !== undefined) {
    if (!isStr(body.body)) throw new HttpError(400, 'bad_body', 'body 必须是字符串');
    patch.body = body.body;
  }
  for (const k of ['tags', 'links', 'agents'] as const) {
    if (body[k] === undefined) continue;
    if (!isStrArr(body[k])) throw new HttpError(400, `bad_${k}`, `${k} 必须是字符串数组`);
    patch[k] = body[k] as string[];
  }
  return patch;
}

/** Apply the whitelisted config fields; throws HttpError on bad input. */
function applyConfigPatch(cfg: DeckConfig, body: Record<string, unknown>): DeckConfig {
  const next = structuredClone(cfg);
  const bad = (m: string): never => { throw new HttpError(400, 'bad_config', m); };
  const absPaths = (v: unknown, name: string): string[] => {
    if (!isStrArr(v) || v.length > 200) bad(`${name} 必须是绝对路径数组`);
    const out: string[] = [];
    for (const raw of v as string[]) {
      const trimmed = raw.trim();
      const expanded = trimmed === '~' ? homedir() : trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : trimmed;
      if (!expanded.startsWith('/')) bad(`${name} 必须是绝对路径数组`);
      const cleaned = canonicalPath(expanded);
      if (cleaned === '/') bad(`${name} 不能直接填写根目录 /`);
      if (!out.includes(cleaned)) out.push(cleaned);
    }
    return out;
  };
  for (const [key, value] of Object.entries(body)) {
    if (key === 'tone') {
      if (value !== 'snark' && value !== 'plain') bad('tone 只能是 snark 或 plain');
      next.tone = value as DeckConfig['tone'];
    } else if (key === 'staleDays') {
      if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 365) bad('staleDays 要在 1 到 365 之间');
      next.staleDays = value as number;
    } else if (key === 'repos') {
      next.repos = absPaths(value, 'repos');
    } else if (key === 'ignoreRepos') {
      next.ignoreRepos = absPaths(value, 'ignoreRepos');
    } else if (key === 'baseOverview') {
      try { next.baseOverview = patchBaseOverview(cfg.baseOverview, value); }
      catch (e) { bad((e as Error).message); }
    } else if (key === 'feishuWatchTags') {
      if (!isStrArr(value) || value.length > 20) bad('feishuWatchTags 必须是标签名字符串数组（最多 20 个）');
      next.feishuWatchTags = (value as string[]).map(x => oneLine(x).trim().slice(0, 40)).filter(Boolean);
    } else if (key === 'assistant' || key === 'feishuDigest' || key === 'preRunner') {
      try {
        next[key] = patchEngine(next, key, value);
      } catch (e) { bad((e as Error).message); }
    } else if (key === 'projectRoutes') {
      if (!Array.isArray(value) || value.length > 200) return bad('项目路由最多 200 条');
      const matches = new Set<string>();
      next.projectRoutes = value.map(row => {
        if (!isObj(row) || Object.keys(row).some(k => !['match', 'repo', 'branch'].includes(k))
          || !isStr(row.match) || !row.match.trim() || row.match.length > 120 || !isStr(row.repo)
          || (row.branch !== undefined && !isStr(row.branch))) return bad('请检查路由关键词、仓库路径和分支');
        const match = row.match.trim();
        const branch = (row.branch as string | undefined)?.trim();
        if (matches.has(match) || /[\r\n\0]/.test(match + row.repo + (branch || ''))) return bad('路由关键词重复或含非法字符');
        matches.add(match);
        const [repo] = absPaths([row.repo], 'projectRoutes.repo');
        // Test commands can be configured locally only. Keep them bound to their original repo.
        const test = cfg.projectRoutes?.find(r => canonicalPath(r.repo) === repo && r.test)?.test;
        return { match, repo, ...(branch ? { branch } : {}), ...(test ? { test } : {}) };
      });
    } else if (key === 'notify') {
      if (!isObj(value)) bad('notify 必须是对象');
      for (const [nk, nv] of Object.entries(value as Record<string, unknown>)) {
        if (nk === 'enabled' || nk === 'onBlocked' || nk === 'onTurnDone' || nk === 'onPersonalTriage') {
          if (typeof nv !== 'boolean') bad(`notify.${nk} 必须是布尔值`);
          next.notify[nk] = nv as boolean;
        } else if (nk === 'blockedAfterSec') {
          if (!Number.isInteger(nv) || (nv as number) < 10 || (nv as number) > 3600) bad('blockedAfterSec 要在 10 到 3600 之间');
          next.notify.blockedAfterSec = nv as number;
        } else if (nk === 'quietHours') {
          if (!isStrArr(nv) || nv.length > 48 || nv.some(r =>
            !/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(r) || r.slice(0, 5) === r.slice(6)))
            return bad('静默时段格式应为 HH:MM-HH:MM，起止时间不能相同');
          next.notify.quietHours = [...new Set(nv)];
        } else if (nk === 'dailyRecapAt') {
          if (nv === null || nv === '') delete next.notify.dailyRecapAt;
          else if (isStr(nv) && /^([01]\d|2[0-3]):[0-5]\d$/.test(nv)) next.notify.dailyRecapAt = nv;
          else bad('dailyRecapAt 格式应为 HH:MM');
        } else {
          bad(`不允许修改 notify.${nk}`);
        }
      }
    } else {
      bad(`不允许修改 ${key}`);
    }
  }
  return next;
}

function publicConfig(cfg: DeckConfig): unknown {
  const copy = structuredClone(cfg);
  copy.baseOverview ??= DEFAULT_BASE_OVERVIEW;
  delete copy.notify.ownerOpenId;
  copy.feishuDigest = { ...(cfg.feishuDigest ?? DEFAULT_ENGINES.feishuDigest), profile: personalProfile(cfg) };
  return { ...copy, engineDefaults: DEFAULT_ENGINES };
}

const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
  'x-content-type-options': 'nosniff',
};

export async function startDeckServer(opts: DeckServerOptions): Promise<DeckServer> {
  const now = opts.now ?? Date.now;
  const webToken = loadWebToken(opts.pluginHome);
  const registry = opts.registry ?? new EntryRegistry();
  const dispatch = opts.dispatch ?? dispatchCard;
  const feishuTimeout = opts.feishuTimeoutMs ?? 2500;
  const sseClients = new Set<ServerResponse>();
  const timers = new Set<NodeJS.Timeout>();
  let closed = false;

  // ── Engine ticks: serialized, shared by the loop and /api/refresh ─────────
  let inflight: Promise<TickResult> | undefined;
  let pendingSnapshot: DeckSnapshot | undefined;
  let snapshotTimer: NodeJS.Timeout | undefined;
  let lastBoardError = 0;

  const sseSend = (event: string, data: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) c.write(frame);
  };

  const { officeApi, publishActions, loadPersonal, runPersonalTriage, runDocSync, TRIAGE_PATROL_MS, DOC_SYNC_PATROL_MS } =
    createOfficeRoutes(opts, now, actions => {
      const refreshed = opts.engine.refreshInbox?.();
      if (refreshed) {
        // An older queued frame must not undo a dismissal in other tabs.
        pendingSnapshot = undefined;
        sseSend('snapshot', refreshed);
      }
      sseSend('personal-actions', actions);
    });

  const scheduleSnapshot = (snap: DeckSnapshot): void => {
    pendingSnapshot = snap;
    if (snapshotTimer) return;
    snapshotTimer = setTimeout(() => {
      snapshotTimer = undefined;
      if (pendingSnapshot) sseSend('snapshot', pendingSnapshot);
      pendingSnapshot = undefined;
    }, 500);
    snapshotTimer.unref();
  };

  // The notifier shells out to lark-cli (up to 20 s per send): never make a tick wait for it.
  // Keep only the latest snapshot when the backlog fills. Merge events by journal id.
  let notifyRunning = false;
  const notifyPending: TickResult[] = [];
  const notifyInBackground = (result: TickResult): void => {
    if (!opts.notifier) return;
    const pending = new Set(notifyPending.flatMap(t => t.newEvents.map(e => e.id)));
    const events = result.newEvents.filter(e => !pending.has(e.id) && pending.add(e.id));
    const last = notifyPending.at(-1);
    if (last && (notifyPending.length >= 8 || !events.length)) {
      last.snapshot = result.snapshot;
      last.newEvents = [...last.newEvents, ...events].slice(-200);
    } else notifyPending.push({ ...result, newEvents: events.slice(-200) });
    if (notifyRunning) return;
    notifyRunning = true;
    void (async () => {
      try {
        while (notifyPending.length && !closed) {
          const next = notifyPending.shift()!;
          try { await opts.notifier!.onTick(next); } catch (err) { console.error('[deck] notifier failed:', (err as Error).message); }
        }
      } finally {
        notifyRunning = false;
      }
    })();
  };

  let officePending: TickResult | undefined;
  let officeRunning = false;
  async function notifyOffice(result: TickResult) {
    if (!opts.notifier?.onOfficeTick) return;
    officePending = result;
    if (officeRunning) return;
    officeRunning = true;
    try {
      while (officePending && !closed) {
        const next = officePending;
        officePending = undefined;
        await opts.notifier.onOfficeTick(next);
      }
    } finally { officeRunning = false; }
  }

  const afterTick = async (result: TickResult): Promise<void> => {
    if (result.changed) scheduleSnapshot(result.snapshot);
    if (result.newEvents.length > 0) sseSend('events', { events: result.newEvents });
    notifyInBackground(result);
    void notifyOffice(result).catch(err => console.error('[deck] 办公通知失败', err));
    if (result.changed && opts.writeBoard) {
      const s = result.snapshot;
      try {
        opts.writeBoard({ at: s.at, cards: s.cards, attention: s.attention, agents: s.agents, items: s.items, orcaItems: s.orcaItems, branches: s.branches, quip: s.quip, tz: opts.loadConfig().timezone });
      } catch (err) {
        if (now() - lastBoardError > 60_000) {
          lastBoardError = now();
          console.error('[deck] write board failed:', (err as Error).message);
        }
      }
    }
  };

  const runTick = (tickOpts?: { git?: boolean }): Promise<TickResult> => {
    const run = async (): Promise<TickResult> => {
      const result = await opts.engine.tick(tickOpts);
      await afterTick(result);
      return result;
    };
    if (inflight) {
      // A forced git scan must not be satisfied by an older plain tick.
      if (!tickOpts?.git) return inflight;
      const next = inflight.catch(() => undefined).then(run);
      inflight = next;
      next.finally(() => { if (inflight === next) inflight = undefined; }).catch(() => undefined);
      return next;
    }
    const p = run();
    inflight = p;
    p.finally(() => { if (inflight === p) inflight = undefined; }).catch(() => undefined);
    return p;
  };

  const snapshot = async (): Promise<DeckSnapshot> => opts.engine.current() ?? (await runTick()).snapshot;

  // ── Helpers ───────────────────────────────────────────────────────────────
  const findAgent = async (key: string): Promise<AgentView> => {
    const agent = (await snapshot()).agents.find(a => a.key === key);
    if (!agent) throw new HttpError(404, 'agent_not_found', '找不到这个 Agent，可能已退出');
    return agent;
  };

  const agentLabel = (a: AgentView): string => `${a.cli} · ${a.title}`;

  const race = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), feishuTimeout); });
    try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer); }
  };

  const cardOr404 = (raw: string): Card => {
    const id = normalizeCardId(raw) ?? raw;
    const card = opts.store.getCard(id);
    if (!card) throw new HttpError(404, 'card_not_found', `找不到卡片 ${raw}`);
    return card;
  };

  async function syncAgentTitle(agent: AgentView, title: string): Promise<boolean> {
    const { entry, address } = registry.route(agent);
    if (!entry?.capabilities.rename || !address) return false;
    return await entry.rename?.(agent, title) ?? false;
  }

  async function computeAndSaveAgentSummary(agent: AgentView): Promise<{ summary: AgentSummary; herdrRenamed: boolean }> {
    let screen: string | undefined;
    const { entry, address } = registry.route(agent);
    if (entry?.capabilities.readScreen && address) {
      try { screen = await entry.readScreen?.(address, 180); } catch { /* fallback to events */ }
    }
    const events = opts.store.queryEvents({ agent: agent.key, limit: 20 });
    let generated: AgentSummary | undefined;
    if (opts.summarizeAgent) {
      try { generated = await opts.summarizeAgent({ agent, screen, events }); } catch { generated = undefined; }
    }
    if (!generated) {
      const recent = events.map(e => oneLine(e.text)).filter(Boolean).slice(0, 4);
      const fallbackTitle = truncate(oneLine(agent.title || agent.name || agent.cli), 10);
      const fallbackBrief = recent[0]
        ? truncate(recent[0], 100)
        : (agent.title && agent.title !== agent.name ? truncate(oneLine(agent.title), 100) : '暂无近期输出，点「看屏幕」查看现场');
      generated = {
        title: fallbackTitle,
        brief: fallbackBrief,
        history: recent,
        nextInput: needsUser(agent.status) ? '等待你确认或回复' : '目前不用管',
        updatedAt: now(),
      };
    }
    const saved = upsertAgentSummary(opts.deckHome, agent.key, generated, now());
    const herdrRenamed = await syncAgentTitle(agent, saved.title);
    return { summary: saved, herdrRenamed };
  }

  // ── Routes ────────────────────────────────────────────────────────────────
  async function api(req: IncomingMessage, res: ServerResponse, method: string, path: string, url: URL): Promise<void> {
    const q = url.searchParams;
    const actor = { source: 'user' as const };
    let m: RegExpExecArray | null;

    if (/^\/api\/(links|bots|hub)(\/|$)/.test(path)) return portalApi(opts, now, snapshot, actualPort, req, res, method, path);
    if (/^\/api\/(docs|personal)(\/|$)/.test(path)) return officeApi(req, res, method, path, q);
    if (/^\/api\/(dirty|branches)\//.test(path)) return devApi(opts, now, await snapshot(), req, res, method, path);

    if (method === 'POST' && path === '/api/service/restart') {
      if (!opts.restartService) throw new HttpError(503, 'restart_unavailable', '当前环境不支持网页端重启服务');
      const body = await readJson(req);
      const target = body.target;
      if (target !== 'deck' && target !== 'botmux' && target !== 'herdr-reload') {
        throw new HttpError(400, 'bad_target', 'target 只能是 deck、botmux 或 herdr-reload');
      }
      const out = await opts.restartService(target);
      return sendJson(res, 202, { ok: true, target, message: out.message });
    }

    if (method === 'GET' && path === '/api/architecture') {
      return sendJson(res, 200, await readArchitecture(registry, await snapshot(), opts.loadConfig()));
    }
    if (method === 'GET' && path === '/api/snapshot') return sendJson(res, 200, await snapshot());
    if (method === 'POST' && path === '/api/refresh') return sendJson(res, 200, (await runTick({ git: true })).snapshot);

    if (method === 'GET' && path === '/api/events') {
      const query: EventQuery = { limit: Math.min(1000, Math.max(1, Number(q.get('limit')) || 200)) };
      const since = Number(q.get('since'));
      if (q.get('since') && Number.isFinite(since)) query.since = since;
      const until = Number(q.get('until'));
      if (q.get('until') && Number.isFinite(until)) query.until = until;
      const card = q.get('card');
      if (card) query.card = normalizeCardId(card) ?? card;
      const kinds = q.get('kind');
      if (kinds) query.kinds = kinds.split(',').filter(Boolean) as EventKind[];
      if (q.get('source')) query.source = q.get('source')!;
      if (q.get('agent')) query.agent = q.get('agent')!;
      if (q.get('repo')) query.repo = q.get('repo')!;
      if (q.get('q')) query.q = q.get('q')!;
      return sendJson(res, 200, { events: opts.store.queryEvents(query) });
    }

    if (method === 'GET' && path === '/api/recap') {
      const name = (q.get('range') ?? 'today') as RecapRangeName;
      if (!['today', 'yesterday', '7d'].includes(name)) throw new HttpError(400, 'bad_range', 'range 只能是 today、yesterday、7d');
      const cfg = opts.loadConfig();
      const range = opts.recap.recapRange(name, now(), cfg.timezone);
      const snap = await snapshot();
      const recap = opts.recap.buildRecap({
        events: opts.store.queryEvents({ since: range.from, until: range.to, limit: 5000 }),
        cards: opts.store.listCards(),
        branches: snap.branches,
        range,
        tz: cfg.timezone,
        tone: cfg.tone,
      });
      return sendJson(res, 200, recap);
    }

    if (method === 'POST' && path === '/api/cards') {
      const body = await readJson(req);
      let input: NewCard;
      if (isStr(body.fromAgent)) {
        const agent = await findAgent(body.fromAgent);
        input = {
          title: agent.title || agent.name || agent.key,
          repo: agent.repo,
          branch: agent.branch,
          agents: [agent.key],
          status: agent.status === 'working' ? 'doing' : 'todo',
        };
      } else if (isObj(body.fromBranch)) {
        const { repo, branch } = body.fromBranch;
        if (!isStr(repo) || !isStr(branch) || !repo || !branch) throw new HttpError(400, 'bad_branch', 'fromBranch 需要 repo 和 branch');
        const known = (await snapshot()).branches.find(b => canonicalPath(b.repo) === canonicalPath(repo) && b.name === branch);
        const title = humanizeBranch(branch) + (known?.subject ? ` · ${known.subject}` : '');
        input = {
          title: truncate(title, 200),
          repo,
          branch,
          kind: branch.startsWith('fix/') ? 'fix' : branch.startsWith('feat/') ? 'feat' : 'other',
        };
      } else {
        input = validateNewCard(body);
      }
      return sendJson(res, 200, { card: opts.store.createCard(input, actor) });
    }

    if ((m = /^\/api\/cards\/([^/]+)$/.exec(path))) {
      const card = cardOr404(decodeURIComponent(m[1]));
      if (method === 'GET') return sendJson(res, 200, { card, events: opts.store.queryEvents({ card: card.id, limit: 100 }) });
      if (method === 'PATCH') {
        const body = await readJson(req);
        const patch = validatePatch(body);
        const note = isStr(body.note) && body.note.trim() ? body.note.trim() : undefined;
        return sendJson(res, 200, { card: opts.store.updateCard(card.id, patch, actor, note) });
      }
    }

    if (method === 'POST' && (m = /^\/api\/cards\/([^/]+)\/note$/.exec(path))) {
      const card = cardOr404(decodeURIComponent(m[1]));
      const body = await readJson(req);
      if (!isStr(body.text) || !body.text.trim()) throw new HttpError(400, 'bad_text', '笔记不能为空');
      const text = body.text.trim().slice(0, 4000);
      const event = opts.store.appendEvent({
        kind: 'note', source: 'user', card: card.id, repo: card.repo, branch: card.branch,
        text: truncate(oneLine(text), 500), ...(text.length > 500 || text.includes('\n') ? { detail: text } : {}),
      });
      return sendJson(res, 200, { event });
    }

    if (method === 'POST' && (m = /^\/api\/cards\/([^/]+)\/dispatch$/.exec(path))) {
      const card = cardOr404(decodeURIComponent(m[1]));
      const body = await readJson(req);
      if (!isStr(body.kind) || !body.kind || !registry.dispatchEntry(isStr(body.backend) ? body.backend : undefined, body.kind)) {
        throw new HttpError(400, 'bad_kind', `kind 只能是 ${registry.status().flatMap(e => e.dispatchKinds).join('、')}`);
      }
      if (body.extraPrompt !== undefined && (!isStr(body.extraPrompt) || body.extraPrompt.length > 4000)) {
        throw new HttpError(400, 'bad_prompt', '补充要求要少于 4000 字');
      }
      const backend = body.backend;
      if (backend !== undefined && (typeof backend !== 'string' || !registry.dispatchEntry(backend))) throw new HttpError(400, 'bad_backend', '入口不支持派活');
      if (!registry.dispatchEntry(backend)) throw new HttpError(503, 'dispatch_unavailable', '没有可派活的入口');
      const kind = body.kind;
      void dispatch({
        store: opts.store, registry, backend: backend as string | undefined, exec: opts.exec, cardId: card.id, kind,
        worktree: body.worktree === true, extraPrompt: body.extraPrompt as string | undefined, now,
      }).then(r => r, err => ({ ok: false, message: String(err instanceof Error ? err.message : err) }))
        .then(r => {
          if (r.ok) return;
          try {
            opts.store.appendEvent({
              kind: 'dispatch', source: 'deck', card: card.id, repo: card.repo,
              text: truncate(`派活失败：${r.message}`, 500), tags: ['error'],
            });
          } catch { /* journal is best effort here */ }
        });
      return sendJson(res, 202, { ok: true, message: '已开始派活' });
    }

    if (method === 'POST' && path === '/api/agents/summarize-all') {
      const force = q.get('force') === '1' || q.get('force') === 'true';
      const snap = await snapshot();
      const existing = loadAgentSummaries(opts.deckHome);
      const targets = snap.agents.filter(a => {
        if (force) return true;
        const cur = existing[a.key];
        return !cur || (now() - cur.updatedAt > 10 * 60_000 && !cur.manual);
      });
      const updated: Record<string, AgentSummary> = {};
      const CONCURRENCY = 3;
      let cursor = 0;
      const runOne = async (agent: AgentView): Promise<void> => {
        const res = await computeAndSaveAgentSummary(agent);
        if (res.summary) updated[agent.key] = res.summary;
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
        while (cursor < targets.length) {
          const nextAgent = targets[cursor++];
          try { await runOne(nextAgent); } catch { /* best effort per agent */ }
        }
      }));
      const freshSnap = (await runTick({ git: false })).snapshot;
      return sendJson(res, 200, { ok: true, count: Object.keys(updated).length, summaries: updated, snapshot: freshSnap });
    }

    if (method === 'POST' && (m = /^\/api\/agents\/([^/]+)\/summarize$/.exec(path))) {
      const key = decodeURIComponent(m[1]);
      const snap = await snapshot();
      const agent = snap.agents.find(a => a.key === key);
      if (!agent) throw new HttpError(404, 'not_found', '找不到这个 Agent');
      const { summary, herdrRenamed } = await computeAndSaveAgentSummary(agent);
      const freshSnap = (await runTick({ git: false })).snapshot;
      return sendJson(res, 200, { ok: true, summary, renamed: herdrRenamed, herdrRenamed, snapshot: freshSnap });
    }

    if (method === 'PATCH' && (m = /^\/api\/agents\/([^/]+)\/summary$/.exec(path))) {
      const key = decodeURIComponent(m[1]);
      const snap = await snapshot();
      const agent = snap.agents.find(a => a.key === key);
      if (!agent) throw new HttpError(404, 'not_found', '找不到这个 Agent');
      const body = await readJson(req);
      const prev = loadAgentSummaries(opts.deckHome)[key];
      const title = isStr(body.title) ? body.title.trim().slice(0, 24) : (prev?.title ?? agent.name ?? agent.title).slice(0, 24);
      if (!title) throw new HttpError(400, 'bad_title', '标题不能为空');
      const brief = isStr(body.brief) ? body.brief.trim().slice(0, 180) : (prev?.brief ?? '');
      const nextInput = isStr(body.nextInput) ? body.nextInput.trim().slice(0, 120) : prev?.nextInput;
      const summary = upsertAgentSummary(opts.deckHome, key, {
        title,
        brief,
        history: prev?.history ?? [],
        ...(nextInput ? { nextInput } : {}),
        updatedAt: now(),
        manual: true,
      }, now());
      const herdrRenamed = (body.syncRename ?? body.syncHerdr) !== false ? await syncAgentTitle(agent, title) : false;
      const freshSnap = (await runTick({ git: false })).snapshot;
      return sendJson(res, 200, { ok: true, summary, renamed: herdrRenamed, herdrRenamed, snapshot: freshSnap });
    }

    if ((m = /^\/api\/agents\/([^/]+)\/(screen|prompt|keys|focus)$/.exec(path))) {
      const key = decodeURIComponent(m[1]);
      const action = m[2];
      if ((action === 'screen') !== (method === 'GET')) throw new HttpError(405, 'method_not_allowed', '请求方法不对');
      const agent = await findAgent(key);
      const { entry: client, address: pane } = registry.route(agent);
      if (!client || !pane) throw new HttpError(400, 'unsupported', agent.feishuUrl ? '请在飞书话题里回复' : '这个会话只支持查看状态');
      const journal = (kind: 'remote.prompt' | 'remote.keys', text: string, detail?: string): void => {
        // The keys are already sent: a journal failure must not turn into a 502.
        try {
          opts.store.appendEvent({
            kind, source: 'user', agent: agent.key, agentLabel: agentLabel(agent), card: agent.card,
            repo: agent.repo, branch: agent.branch, text, ...(detail ? { detail } : {}),
          });
        } catch (err) { console.error('[deck] journal failed:', (err as Error).message); }
      };
      try {
        if (action === 'screen') {
          if (!client.capabilities.readScreen || !client.readScreen) throw new HttpError(400, 'unsupported', '入口不支持看屏');
          const lines = Math.min(300, Math.max(5, Number(q.get('lines')) || 120));
          return sendJson(res, 200, { text: await client.readScreen!(pane, lines), status: agent.status, at: now() });
        }
        if (action === 'focus') {
          if (!client.capabilities.focus || !client.focus) throw new HttpError(400, 'unsupported', '入口不支持聚焦会话');
          await client.focus(pane);
          return sendJson(res, 200, { ok: true });
        }
        const body = await readJson(req);
        if (action === 'prompt') {
          if (!isStr(body.text) || body.text.length < 1 || body.text.length > 4000) {
            throw new HttpError(400, 'bad_text', '内容要在 1 到 4000 字之间');
          }
          if (!client.capabilities.sendReply || !client.sendReply) throw new HttpError(400, 'unsupported', '入口不支持回话');
          await client.sendReply(pane, body.text);
          journal('remote.prompt', `网页回复：${truncate(oneLine(body.text), 120)}`, body.text.length > 120 ? body.text : undefined);
          return sendJson(res, 200, { ok: true });
        }
        const keys = body.keys;
        if (!isStrArr(keys) || keys.length < 1 || keys.length > 20 || keys.some(k => !KEY_ALLOWLIST.has(k))) {
          throw new HttpError(400, 'bad_keys', `按键只能是 ${[...KEY_ALLOWLIST].join(' ')}`);
        }
        if (!client.capabilities.sendKeys || !client.sendKeys) throw new HttpError(400, 'unsupported', '入口不支持发送快捷键');
        await client.sendKeys(pane, keys);
        journal('remote.keys', `网页按键：${keys.join(' ')}`);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(502, agent.source + '_failed', `${agent.source} 操作失败：${truncate((err as Error).message, 200)}`);
      }
    }

    if (method === 'GET' && path === '/api/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      const snap = await snapshot();
      res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
      sseClients.add(res);
      res.on('close', () => sseClients.delete(res));
      return;
    }

    if (path === '/api/config') {
      if (method === 'GET') return sendJson(res, 200, publicConfig(opts.loadConfig()));
      if (method === 'PATCH') {
        const body = await readJson(req);
        const patch = (cfg: DeckConfig) => applyConfigPatch(cfg, body);
        const next = opts.updateConfig ? opts.updateConfig(patch) : patch(opts.loadConfig());
        if (!opts.updateConfig) opts.saveConfig(next);

        return sendJson(res, 200, publicConfig(next));
      }
    }

    throw new HttpError(404, 'not_found', '没有这个接口');
  }

  async function feishuRoute(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (!opts.feishu) throw new HttpError(503, 'feishu_unavailable', '飞书处理器未启用');
    const body = await readJson(req);
    try {
      if (path === '/botmux/commands/v1') {
        const out = await race(opts.feishu.handleCommand(body as never), {
          schemaVersion: 1 as const, reply: { text: '处理中，稍后用 /deck 查看' },
        });
        return sendJson(res, 200, out);
      }
      const out = await race(opts.feishu.handleCardAction(body as never), {
        schemaVersion: 1 as const, ack: { toast: { type: 'info' as const, content: '处理中，请稍后刷新' } },
      });
      if ((body.actionName || (body.action as { value?: { action?: string } })?.value?.action) === 'deck.pa_dismiss'
          && out.ack?.toast?.type === 'success') publishActions();
      return sendJson(res, 200, out);
    } catch (err) {
      console.error('[deck] feishu handler failed:', (err as Error).message);
      if (path === '/botmux/commands/v1') return sendJson(res, 200, { schemaVersion: 1, reply: { text: '处理失败，请稍后重试' } });
      return sendJson(res, 200, { schemaVersion: 1, ack: { toast: { type: 'error', content: '处理失败，请稍后重试' } } });
    }
  }

  function servePage(res: ServerResponse, page = 'index.html'): void {
    const file = (page === 'index.html' && opts.webHtmlPath) || fileURLToPath(new URL('../web/' + page, import.meta.url));
    if (!existsSync(file)) return sendText(res, 503, '页面文件缺失，请重新构建插件');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...PAGE_HEADERS });
    res.end(readFileSync(file));
  }

  const callbackOk = (req: IncomingMessage): boolean => {
    const t = bearerOf(req);
    return !!t && !!opts.callbackToken && safeEqual(t, opts.callbackToken);
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://deck.local');
    const path = url.pathname;

    if (method === 'GET' && path === '/favicon.ico') { res.writeHead(204); return void res.end(); }
    if (path === '/health') return sendJson(res, 200, { ok: true, version: VERSION });

    const cookies = parseCookies(req.headers.cookie);
    const cookie = cookies.deck_token;
    const cookieOk = !!cookie && safeEqual(cookie, webToken);
    if (path === '/auth/feishu' || path === '/auth/feishu/exchange') {
      if (method === 'GET' && path === '/auth/feishu' && opts.feishuH5?.enabled && cookieOk) {
        const location = safeDeckReturnTo(url.searchParams.get('returnTo') ?? url.searchParams.get('next'));
        res.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return void res.end();
      }
      const h5Cfg = opts.feishuH5 ?? { enabled: false, appId: '', appSecret: '', allowedOpenIds: [], allowedUnionIds: [] };
      const exchanger = opts.feishuH5Exchanger ?? createDeckFeishuH5Exchanger(h5Cfg);
      const handled = await handleDeckFeishuH5Request({
        req,
        res,
        url,
        config: h5Cfg,
        webToken,
        exchanger,
        readJsonBody: readJson,
      });
      if (handled) return;
    }

    if (path.startsWith('/botmux/') || path === '/api/link') {
      if (!opts.callbackToken) throw new HttpError(503, 'no_callback_token', '服务没有配置回调令牌');
      if (!callbackOk(req)) throw new HttpError(401, 'unauthorized', '回调令牌不对');
      if (path === '/api/link') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', '请求方法不对');
        const base = opts.loadConfig().web.publicUrl ?? `http://127.0.0.1:${actualPort}`;
        const useH5 = !!opts.feishuH5?.enabled && (url.searchParams.get('client') === 'feishu'
          || isFeishuClientUserAgent(req.headers['user-agent']));
        return sendJson(res, 200, { ok: true, url: deckWebLink(base, useH5, webToken) });
      }
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请求方法不对');
      if (path === '/botmux/commands/v1' || path === '/botmux/card-actions/v1') return feishuRoute(req, res, path);
      throw new HttpError(404, 'not_found', '没有这个接口');
    }

    const t = url.searchParams.get('t');
    if (method === 'GET' && (path === '/' || path === '/hub' || path === '/architecture') && t && safeEqual(t, webToken)) {
      // /hub is opened via cross-site Feishu applink.feishu.cn redirects; SameSite=Strict
      // drops the cookie on the post-302 GET in Chromium/Electron WebView, whereas SameSite=Lax
      // preserves top-level GET navigations while keeping CSRF protection on mutating requests.
      const sameSite = path === '/hub' ? 'Lax' : 'Strict';
      res.writeHead(302, {
        'set-cookie': `deck_token=${webToken}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=31536000`,
        location: path,
        'cache-control': 'no-store',
      });
      return void res.end();
    }

    const bearer = bearerOf(req);
    const authed = cookieOk || (!!bearer && safeEqual(bearer, webToken));
    if (!authed) {
      if (path.startsWith('/api/')) throw new HttpError(401, 'unauthorized', '请先登录：在终端运行 deck open');
      if (method === 'GET' && (path === '/' || path === '/hub' || path === '/architecture') && opts.feishuH5?.enabled && isFeishuClientUserAgent(req.headers['user-agent'])) {
        res.writeHead(302, {
          location: `/auth/feishu?returnTo=${encodeURIComponent(path)}`,
          'cache-control': 'no-store',
        });
        return void res.end();
      }
      return sendText(res, 401, '<!doctype html><meta charset="utf-8"><title>指挥台</title><p>未登录。请在终端运行 <code>deck open</code>，用打印出的链接打开。</p>', 'text/html');
    }

    if (path.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD' && req.headers['x-deck-csrf'] !== '1') {
        throw new HttpError(403, 'csrf', '缺少 x-deck-csrf 请求头');
      }
      return api(req, res, method, path, url);
    }
    if (method === 'GET' && path === '/architecture') return servePage(res, 'architecture.html');
    if (method === 'GET' && path === '/') return servePage(res);
    if (method === 'GET' && path === '/hub') return sendText(res, 200, renderHubPageHtml(opts.loadConfig().baseOverview), 'text/html');
    if (method === 'GET' && (path === '/hub/go/dashboard' || path === '/hub/go/workbench')) {
      const dashboard = opts.botmuxDashboard;
      const h5 = dashboard?.h5Enabled && (isFeishuClientUserAgent(req.headers['user-agent']) || url.searchParams.get('client') === 'feishu');
      const base = resolveBotmuxBase(opts, req.socket.localAddress);
      const workbench = path === '/hub/go/workbench';
      let target: string;
      if (h5 && opts.feishuH5?.enabled) {
        if (!canUseDashboardExchange(opts, req, base)) {
          return sendText(res, 409, '请用与 Botmux 相同的主机地址打开总控台。');
        }
        target = base + (workbench ? '/#/agent-workbench' : '/');
        if (!await hasDashboardSession(dashboard.port, cookies.botmux_dashboard_session, opts.feishuH5.appId)) {
          return sendFeishuH5Entry(res, opts.feishuH5.appId, '/api/hub/dashboard-exchange', target);
        }
      } else {
        const links = botmuxLinks(base, !!h5, false, dashboard?.h5EntryPath);
        target = workbench ? links.workbench : links.dashboard;
      }
      res.writeHead(302, {
        location: target,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      return void res.end();
    }
    throw new HttpError(404, 'not_found', '没有这个页面');
  }

  let actualPort = opts.port;
  const server: Server = createServer((req, res) => {
    handle(req, res).catch(err => {
      if (res.headersSent) { res.end(); return; }
      if (err instanceof HttpError) return sendJson(res, err.status, { ok: false, error: err.code, message: err.message });
      console.error('[deck] request failed:', (err as Error).message);
      sendJson(res, 500, { ok: false, error: 'internal', message: '服务内部错误' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host || '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (addr && typeof addr === 'object') actualPort = addr.port;

  // ── Loop ──────────────────────────────────────────────────────────────────
  if (!opts.disableLoop) {
    const tickMs = opts.tickMs ?? 10_000;
    const loop = (): void => {
      if (closed) return;
      const next = (): void => {
        if (closed) return;
        const t = setTimeout(() => {
          timers.delete(t);
          loop();
        }, tickMs);
        timers.add(t);
      };
      if (inflight) return next();
      runTick().catch(err => console.error('[deck] tick failed:', (err as Error).message)).finally(next);
    };
    loop();
    // Scheduled office jobs have their own failure boundary, including local persistence failures.
    const officeJob = (job: () => Promise<unknown>) => {
      void Promise.resolve().then(job).catch(err => console.error('[deck] 个人办公同步失败', err));
    };
    if (opts.fetchPersonal) {
      const warmup = setTimeout(() => {
        timers.delete(warmup);
        if (closed) return;
        const st = loadPersonalActionsState(opts.deckHome);
        if (now() - st.updatedAt > 20 * 60_000) officeJob(() => runPersonalTriage(false));
        else officeJob(() => loadPersonal(false));
      }, 2_000);
      warmup.unref();
      timers.add(warmup);

      const quick = setInterval(() => {
        if (!closed) officeJob(() => loadPersonal(false));
      }, 5 * 60_000);
      quick.unref();
      timers.add(quick);
      const patrol = setInterval(() => {
        if (!closed) officeJob(() => runPersonalTriage(true));
      }, TRIAGE_PATROL_MS);
      patrol.unref();
      timers.add(patrol);
    }
    if (opts.fetchRecentDocs) {
      const docWarmup = setTimeout(() => {
        timers.delete(docWarmup);
        if (closed) return;
        const st = loadDocMemory(opts.deckHome);
        if (!st.lastSyncedAt || now() - st.lastSyncedAt > 10 * 60_000) {
          officeJob(() => runDocSync({ since: '30d', maxPages: 3 }));
        }
      }, 3_500);
      docWarmup.unref();
      timers.add(docWarmup);

      const docPatrol = setInterval(() => {
        if (!closed) officeJob(() => runDocSync({ since: '14d', maxPages: 2 }));
      }, DOC_SYNC_PATROL_MS);
      docPatrol.unref();
      timers.add(docPatrol);
    }
  }
  const ka = setInterval(() => { for (const c of sseClients) c.write(': keepalive\n\n'); }, 20_000);
  ka.unref();
  timers.add(ka);

  return {
    port: actualPort,
    webToken,
    triggerPersonalTriage: (triageOpts) => runPersonalTriage(true, { ...triageOpts, force: true }),
    async close() {
      closed = true;
      for (const t of timers) { clearTimeout(t); clearInterval(t); }
      if (snapshotTimer) clearTimeout(snapshotTimer);
      for (const c of sseClients) c.end();
      sseClients.clear();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
