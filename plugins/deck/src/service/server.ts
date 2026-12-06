// HTTP server of the deck plugin: web page, JSON API, SSE, Feishu callbacks, scan loop.
// Everything arrives through options so tests can inject fakes.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AgentSummary, AgentView, AssistantCli, AssistantEffort, BoardInput, Card, CardPatch, DeckConfig, DeckEvent, DeckSnapshot, Engine, EventKind, EventQuery, Exec,
  FeishuHandlers, HerdrClient, NewCard, Notifier, Recap, RecapInput, RecapRange, RecapRangeName, Store, TickResult,
} from '../types.js';
import { ASSISTANT_CLIS, ASSISTANT_EFFORTS, CARD_KINDS, CARD_STATUSES } from '../types.js';
import { normalizeCardId } from '../core/ids.js';
import { oneLine, truncate } from '../core/text.js';
import { webTokenPath, writeFileAtomic } from '../core/paths.js';
import { loadAgentSummaries, upsertAgentSummary } from '../core/agent-summaries.js';
import { buildBotRoster, renderBotRosterMarkdown, saveBotRole, type BotRoleTier } from '../core/bot-roster.js';
import {
  buildFallbackPersonalActions,
  dismissMemorySuggestion,
  dismissPersonalAction,
  loadPersonalActionsState,
  restorePersonalAction,
  saveTriagedPersonalActions,
  visiblePersonalActions,
  type DevStoryContext,
  type PersonalActionItem,
  type PersonalStoryEntry,
} from '../core/personal-actions.js';
import {
  addHotMemory,
  archiveHotMemory,
  deleteHotMemory,
  discoverRepoMemories,
  listArchiveWeeks,
  loadHotMemory,
  readArchiveWeek,
  searchArchiveMemory,
  searchRepoMemories,
  updateHotMemory,
} from '../core/personal-memory.js';
import { configPath } from '../core/config.js';
import type { PersonalFeishuSnapshot } from '../scan/feishu-personal.js';
import { dispatchCard } from './dispatch.js';

const VERSION = '0.1.0';
const BODY_LIMIT = 256 * 1024;
const DISPATCH_KINDS = ['claude', 'codex', 'agy', 'gemini', 'opencode'];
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
  herdr?: HerdrClient;
  feishu?: FeishuHandlers;
  notifier?: Notifier;
  exec: Exec;
  loadConfig: () => DeckConfig;
  saveConfig: (cfg: DeckConfig) => void;
  recap: {
    recapRange: (name: RecapRangeName, now: number, tz: string) => RecapRange;
    buildRecap: (input: RecapInput) => Recap;
  };
  writeBoard?: (input: BoardInput) => void;
  dispatch?: typeof dispatchCard;
  summarizeAgent?: (input: { agent: AgentView; screen?: string; events: DeckEvent[] }) => Promise<AgentSummary | undefined>;
  fetchPersonal?: () => Promise<PersonalFeishuSnapshot>;
  digestPersonal?: (snap: PersonalFeishuSnapshot) => Promise<string | undefined>;
  triagePersonal?: (
    snap: PersonalFeishuSnapshot,
    dev?: DevStoryContext,
  ) => Promise<{ digest?: string; items: PersonalActionItem[]; storyline?: PersonalStoryEntry[]; memorySuggestions?: string[]; engine?: string } | undefined>;
  restartService?: (target: 'deck' | 'botmux' | 'herdr-reload') => Promise<{ message: string }>;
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

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain'): void {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > BODY_LIMIT) throw new HttpError(413, 'too_large', '请求内容太大');
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!isObj(v)) throw new Error('not object');
    return v;
  } catch {
    throw new HttpError(400, 'bad_json', '请求内容不是合法的 JSON 对象');
  }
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
      const cleaned = expanded.replace(/\/+$/, '') || '/';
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
    } else if (key === 'feishuWatchTags') {
      if (!isStrArr(value) || value.length > 20) bad('feishuWatchTags 必须是标签名字符串数组（最多 20 个）');
      next.feishuWatchTags = (value as string[]).map(x => oneLine(x).trim().slice(0, 40)).filter(Boolean);
    } else if (key === 'assistant' || key === 'feishuDigest') {
      if (!isObj(value)) bad(`${key} 必须是对象`);
      const cur = next[key] ?? { cli: 'doubao' as AssistantCli };
      const updated = { ...cur };
      for (const [ak, av] of Object.entries(value as Record<string, unknown>)) {
        if (ak === 'cli') {
          if (!isStr(av) || !(ASSISTANT_CLIS as readonly string[]).includes(av)) {
            bad(`${key}.cli 只能是 ${ASSISTANT_CLIS.join('、')}`);
          }
          updated.cli = av as AssistantCli;
        } else if (ak === 'model') {
          if (av === null || av === '') delete updated.model;
          else if (isStr(av) && av.trim().length <= 80 && !/[\s\r\n\0]/.test(av.trim())) updated.model = av.trim();
          else bad(`${key}.model 格式不对（不能包含空白，长度不超过 80）`);
        } else if (ak === 'effort') {
          if (av === null || av === '') delete updated.effort;
          else if (isStr(av) && (ASSISTANT_EFFORTS as readonly string[]).includes(av)) updated.effort = av as AssistantEffort;
          else bad(`${key}.effort 只能是 ${ASSISTANT_EFFORTS.join('、')}`);
        } else {
          bad(`不允许修改 ${key}.${ak}`);
        }
      }
      next[key] = updated;
    } else if (key === 'notify') {
      if (!isObj(value)) bad('notify 必须是对象');
      for (const [nk, nv] of Object.entries(value as Record<string, unknown>)) {
        if (nk === 'enabled' || nk === 'onBlocked' || nk === 'onTurnDone' || nk === 'onPersonalTriage') {
          if (typeof nv !== 'boolean') bad(`notify.${nk} 必须是布尔值`);
          next.notify[nk] = nv as boolean;
        } else if (nk === 'blockedAfterSec') {
          if (!Number.isInteger(nv) || (nv as number) < 10 || (nv as number) > 3600) bad('blockedAfterSec 要在 10 到 3600 之间');
          next.notify.blockedAfterSec = nv as number;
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
  delete copy.notify.ownerOpenId;
  return copy;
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
  const dispatch = opts.dispatch ?? dispatchCard;
  const feishuTimeout = opts.feishuTimeoutMs ?? 2500;
  const sseClients = new Set<ServerResponse>();
  const timers = new Set<NodeJS.Timeout>();
  let closed = false;

  // ── Personal Feishu cache & proactive doubao triage (5 min fetch / 30 min patrol) ──
  const PERSONAL_TTL_MS = 5 * 60_000;
  const TRIAGE_PATROL_MS = 30 * 60_000;
  let personalCache: PersonalFeishuSnapshot | undefined;
  let personalInflight: Promise<PersonalFeishuSnapshot | undefined> | undefined;
  let triageInflight: Promise<void> | undefined;

  const actionsPayload = () => {
    const st = loadPersonalActionsState(opts.deckHome);
    const { active, dismissed } = visiblePersonalActions(st);
    return {
      active,
      dismissed,
      storyline: st.storyline ?? [],
      memorySuggestions: st.memorySuggestions ?? [],
      updatedAt: st.updatedAt,
      engine: st.engine,
      running: Boolean(triageInflight),
    };
  };

  const trackedRepoRoots = (): string[] => {
    const roots = new Set<string>();
    for (const p of opts.loadConfig().repos ?? []) if (p) roots.add(p);
    for (const r of opts.engine.current()?.repos ?? []) if (r.path) roots.add(r.path);
    return [...roots];
  };

  const memoryPayload = () => {
    const hot = loadHotMemory(opts.deckHome);
    const archives = listArchiveWeeks(opts.deckHome);
    const repoMemories = discoverRepoMemories(trackedRepoRoots(), 25);
    const st = loadPersonalActionsState(opts.deckHome);
    const existing = new Set(hot.entries.map(x => x.trim()));
    const suggestions = (st.memorySuggestions ?? []).filter(x => !existing.has(x.trim()));
    return { ...hot, archives, repoMemories, suggestions };
  };

  const loadPersonal = (force = false): Promise<PersonalFeishuSnapshot | undefined> => {
    if (!opts.fetchPersonal) return Promise.resolve(undefined);
    const fresh = personalCache && now() - personalCache.at < PERSONAL_TTL_MS;
    if (!force && fresh) return Promise.resolve(personalCache);
    if (!personalInflight) {
      const prevDigest = personalCache?.digest;
      personalInflight = opts.fetchPersonal()
        .then(snap => {
          if (prevDigest && !snap.digest) snap.digest = prevDigest;
          personalCache = snap;
          // Seed fallback actions on very first fetch if no persisted triage exists yet
          const st = loadPersonalActionsState(opts.deckHome);
          if (st.updatedAt === 0 && st.items.length === 0) {
            saveTriagedPersonalActions(opts.deckHome, buildFallbackPersonalActions(snap, now()), '快速初筛', now());
          }
          return snap;
        })
        .catch(err => {
          console.error('[deck] personal feishu scan failed:', (err as Error).message);
          return personalCache;
        })
        .finally(() => { personalInflight = undefined; });
    }
    if (!force && personalCache) return Promise.resolve(personalCache);
    return personalInflight;
  };

  const runPersonalTriage = async (forceFetch = false, triageOpts?: { notifyForce?: boolean }): Promise<void> => {
    if (!opts.fetchPersonal) return;
    if (triageInflight) return triageInflight;
    triageInflight = (async () => {
      const snap = await loadPersonal(forceFetch);
      if (!snap) return;
      let devCtx: DevStoryContext | undefined;
      try {
        const deckSnap = opts.engine.current();
        if (deckSnap) {
          devCtx = {
            agents: deckSnap.agents.slice(0, 8).map(a => ({
              title: a.summary?.title || a.name || a.title,
              ...(a.summary?.brief ? { brief: a.summary.brief } : {}),
              ...(a.repo ? { repo: a.repo.split('/').pop() } : {}),
              ...(a.branch ? { branch: a.branch } : {}),
              status: a.status,
            })),
            recentCommits: deckSnap.branches
              .filter(b => b.subject)
              .sort((a, b) => b.lastCommitAt - a.lastCommitAt)
              .slice(0, 8)
              .map(b => `${b.repoName}@${b.name}: ${b.subject}`),
          };
        }
      } catch { /* best effort dev context */ }
      let triaged: { digest?: string; items: PersonalActionItem[]; storyline?: PersonalStoryEntry[]; memorySuggestions?: string[]; engine?: string } | undefined;
      if (opts.triagePersonal) {
        try { triaged = await opts.triagePersonal(snap, devCtx); } catch (err) {
          console.error('[deck] personal triage failed:', (err as Error).message);
        }
      }
      const items = triaged && triaged.items.length > 0
        ? triaged.items
        : buildFallbackPersonalActions(snap, now());
      const engine = triaged?.engine ?? '规则兜底';
      saveTriagedPersonalActions(opts.deckHome, items, engine, now(), triaged?.storyline, triaged?.memorySuggestions);
      if (triaged?.digest && personalCache) {
        personalCache.digest = { text: triaged.digest, updatedAt: now() };
      }
      if (opts.notifier?.notifyPersonalTriage) {
        void opts.notifier.notifyPersonalTriage({ force: Boolean(triageOpts?.notifyForce) });
      }
    })().finally(() => { triageInflight = undefined; });
    return triageInflight;
  };

  // ── Engine ticks: serialized, shared by the loop and /api/refresh ─────────
  let inflight: Promise<TickResult> | undefined;
  let pendingSnapshot: DeckSnapshot | undefined;
  let snapshotTimer: NodeJS.Timeout | undefined;
  let lastBoardError = 0;

  const sseSend = (event: string, data: unknown): void => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) c.write(frame);
  };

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
  // At most one run is in flight; a newer tick result replaces a pending one.
  let notifyRunning = false;
  let notifyPending: TickResult | undefined;
  const notifyInBackground = (result: TickResult): void => {
    if (!opts.notifier) return;
    notifyPending = result;
    if (notifyRunning) return;
    notifyRunning = true;
    void (async () => {
      try {
        while (notifyPending && !closed) {
          const next = notifyPending;
          notifyPending = undefined;
          try { await opts.notifier!.onTick(next); } catch (err) { console.error('[deck] notifier failed:', (err as Error).message); }
        }
      } finally {
        notifyRunning = false;
      }
    })();
  };

  const afterTick = async (result: TickResult): Promise<void> => {
    if (result.changed) scheduleSnapshot(result.snapshot);
    if (result.newEvents.length > 0) sseSend('events', { events: result.newEvents });
    notifyInBackground(result);
    if (result.changed && opts.writeBoard) {
      const s = result.snapshot;
      try {
        opts.writeBoard({ at: s.at, cards: s.cards, attention: s.attention, agents: s.agents, branches: s.branches, quip: s.quip, tz: opts.loadConfig().timezone });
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

  const herdrAgent = async (key: string): Promise<{ agent: AgentView; herdr: HerdrClient; pane: string }> => {
    const agent = await findAgent(key);
    if (agent.source !== 'herdr') throw new HttpError(400, 'not_herdr', '这是飞书话题会话，请在飞书里回复');
    if (!opts.herdr) throw new HttpError(503, 'herdr_unavailable', '没有连上 Herdr');
    return { agent, herdr: opts.herdr, pane: agent.paneId ?? key.replace(/^herdr:/, '') };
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

  async function syncHerdrTitle(agent: AgentView, title: string): Promise<boolean> {
    if (agent.source !== 'herdr' || !agent.paneId || !opts.herdr) return false;
    const clean = oneLine(title).trim();
    if (!clean) return false;
    let renamed = false;
    if (opts.herdr.renamePane) {
      try {
        await opts.herdr.renamePane(agent.paneId, clean);
        renamed = true;
      } catch (err) {
        console.error('[deck] herdr pane rename failed:', (err as Error).message);
      }
    }
    if (agent.tabId && agent.tabSinglePane !== false && opts.herdr.renameTab) {
      try {
        await opts.herdr.renameTab(agent.tabId, clean);
        renamed = true;
      } catch (err) {
        console.error('[deck] herdr tab rename failed:', (err as Error).message);
      }
    }
    if (!renamed && opts.herdr.renameAgent && /^[a-z][a-z0-9_-]{0,31}$/.test(clean)) {
      try {
        await opts.herdr.renameAgent(agent.paneId, clean);
        renamed = true;
      } catch (err) {
        console.error('[deck] herdr agent rename failed:', (err as Error).message);
      }
    }
    return renamed;
  }

  async function computeAndSaveAgentSummary(agent: AgentView): Promise<{ summary: AgentSummary; herdrRenamed: boolean }> {
    let screen: string | undefined;
    if (agent.source === 'herdr' && agent.paneId && opts.herdr) {
      try { screen = await opts.herdr.readScreen(agent.paneId, 180); } catch { /* fallback to events */ }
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
        nextInput: agent.status === 'blocked' ? '等待你确认或回复' : '目前不用管',
        updatedAt: now(),
      };
    }
    const saved = upsertAgentSummary(opts.deckHome, agent.key, generated, now());
    const herdrRenamed = await syncHerdrTitle(agent, saved.title);
    return { summary: saved, herdrRenamed };
  }

  // ── Routes ────────────────────────────────────────────────────────────────
  async function api(req: IncomingMessage, res: ServerResponse, method: string, path: string, url: URL): Promise<void> {
    const q = url.searchParams;
    const actor = { source: 'user' as const };
    let m: RegExpExecArray | null;

    if (method === 'GET' && path === '/api/links') {
      const botmuxDir = join(homedir(), '.botmux');
      let dashPort = '7891';
      let dashToken = '';
      try {
        const p = readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8').trim();
        if (/^\d{2,5}$/.test(p)) dashPort = p;
      } catch { /* default 7891 */ }
      try {
        dashToken = readFileSync(join(botmuxDir, '.dashboard-token'), 'utf8').trim();
      } catch { /* no token file */ }
      const reqHost = String(req.headers.host ?? '').trim();
      let host = reqHost ? reqHost.replace(/:\d+$/, '') : '';
      if (!host) {
        const pub = opts.loadConfig().web.publicUrl;
        try { if (pub) host = new URL(pub).hostname; } catch { /* ignore */ }
      }
      if (!host || host === '0.0.0.0') host = '127.0.0.1';
      const base = `http://${host}:${dashPort}`;
      const qTok = dashToken ? `?t=${encodeURIComponent(dashToken)}` : '';
      return sendJson(res, 200, {
        ok: true,
        workbench: `${base}/workbench${qTok}`,
        dashboard: `${base}/${qTok}`,
        bots: `${base}/${qTok}#/bots`,
        roles: `${base}/${qTok}#/roles`,
        schedules: `${base}/${qTok}#/schedules`,
        sessions: `${base}/${qTok}#/sessions`,
      });
    }

    if (method === 'GET' && path === '/api/bots') {
      const snap = await snapshot();
      const cfg = opts.loadConfig();
      const activeBotNames = snap.agents
        .filter(a => a.source === 'botmux' && a.botName)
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
        .filter(a => a.source === 'botmux' && a.botName)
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
        .filter(a => a.source === 'botmux' && a.botName)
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

    if (method === 'GET' && path === '/api/personal') {
      if (!opts.fetchPersonal) return sendJson(res, 200, { ok: true, enabled: false, personal: null, actions: actionsPayload(), memory: memoryPayload() });
      const force = q.get('refresh') === '1' || q.get('refresh') === 'true';
      const personal = await loadPersonal(force);
      return sendJson(res, 200, { ok: true, enabled: true, personal: personal ?? null, actions: actionsPayload(), memory: memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/triage') {
      if (!opts.fetchPersonal) throw new HttpError(503, 'personal_unavailable', '未启用个人飞书聚合');
      await runPersonalTriage(true);
      return sendJson(res, 200, { ok: true, personal: personalCache ?? null, actions: actionsPayload(), memory: memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/push') {
      if (!opts.notifier?.notifyPersonalTriage) throw new HttpError(503, 'notify_unavailable', '未启用飞书私聊推送');
      const pushed = await opts.notifier.notifyPersonalTriage({ force: true });
      if (!pushed) throw new HttpError(400, 'push_failed', '推送失败：请检查设置里的「开启私聊提醒」和飞书通道配置');
      return sendJson(res, 200, { ok: true, message: '已将最新故事线与待处理卡片推送到你的飞书私聊' });
    }

    if (method === 'GET' && path === '/api/personal/memory') {
      return sendJson(res, 200, { ok: true, ...memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/memory') {
      const body = await readJson(req);
      if (!isStr(body.text) || !body.text.trim()) throw new HttpError(400, 'bad_memory', '记忆内容不能为空');
      try {
        addHotMemory(opts.deckHome, body.text);
        dismissMemorySuggestion(opts.deckHome, body.text);
      } catch (err) {
        throw new HttpError(400, 'bad_memory', (err as Error).message);
      }
      return sendJson(res, 200, { ok: true, ...memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/memory/suggestions/dismiss') {
      const body = await readJson(req);
      if (!isStr(body.text) || !body.text.trim()) throw new HttpError(400, 'bad_memory', '缺少要忽略的建议');
      dismissMemorySuggestion(opts.deckHome, body.text);
      return sendJson(res, 200, { ok: true, ...memoryPayload() });
    }

    if (method === 'GET' && path === '/api/personal/memory/archive') {
      const week = (q.get('week') ?? '').trim();
      const query = (q.get('q') ?? '').trim();
      try {
        if (query) {
          return sendJson(res, 200, {
            ok: true,
            query,
            results: searchArchiveMemory(opts.deckHome, query),
            repoHits: searchRepoMemories(trackedRepoRoots(), query, 25),
          });
        }
        if (week) {
          return sendJson(res, 200, { ok: true, week, results: readArchiveWeek(opts.deckHome, week) });
        }
        const weeks = listArchiveWeeks(opts.deckHome);
        const latest = weeks[0]?.week;
        return sendJson(res, 200, {
          ok: true,
          week: latest ?? '',
          archives: weeks,
          results: latest ? readArchiveWeek(opts.deckHome, latest) : [],
        });
      } catch (err) {
        throw new HttpError(400, 'bad_archive', (err as Error).message);
      }
    }

    if (method === 'POST' && (m = /^\/api\/personal\/memory\/(\d+)\/archive$/.exec(path))) {
      const idx = Number(m[1]);
      try {
        const tz = opts.loadConfig().timezone || 'Asia/Shanghai';
        const archived = archiveHotMemory(opts.deckHome, idx, now(), tz);
        return sendJson(res, 200, { ok: true, archivedWeek: archived.archivedWeek, ...memoryPayload() });
      } catch (err) {
        throw new HttpError(400, 'bad_memory', (err as Error).message);
      }
    }

    if ((m = /^\/api\/personal\/memory\/(\d+)$/.exec(path))) {
      const idx = Number(m[1]);
      if (method === 'PATCH') {
        const body = await readJson(req);
        if (!isStr(body.text) || !body.text.trim()) throw new HttpError(400, 'bad_memory', '记忆内容不能为空');
        try { updateHotMemory(opts.deckHome, idx, body.text); } catch (err) {
          throw new HttpError(400, 'bad_memory', (err as Error).message);
        }
        return sendJson(res, 200, { ok: true, ...memoryPayload() });
      }
      if (method === 'DELETE') {
        try { deleteHotMemory(opts.deckHome, idx); } catch (err) {
          throw new HttpError(400, 'bad_memory', (err as Error).message);
        }
        return sendJson(res, 200, { ok: true, ...memoryPayload() });
      }
    }

    if (method === 'POST' && (m = /^\/api\/personal\/actions\/([^/]+)\/(dismiss|restore)$/.exec(path))) {
      const id = decodeURIComponent(m[1]);
      if (m[2] === 'dismiss') dismissPersonalAction(opts.deckHome, id, now());
      else restorePersonalAction(opts.deckHome, id);
      return sendJson(res, 200, { ok: true, actions: actionsPayload() });
    }

    if (method === 'POST' && path === '/api/personal/digest') {
      if (!opts.fetchPersonal) throw new HttpError(503, 'personal_unavailable', '未启用个人飞书聚合');
      await runPersonalTriage(false);
      const personal = personalCache;
      if (!personal) throw new HttpError(503, 'personal_empty', '暂未拉取到个人飞书消息');
      if (!personal.digest) {
        let text: string | undefined;
        if (opts.digestPersonal) {
          try { text = await opts.digestPersonal(personal); } catch { text = undefined; }
        }
        if (!text) {
          const parts = [
            personal.meetings.length ? `近 7 天会议 ${personal.meetings.length} 场` : '',
            personal.atMe.length ? `跨群 @你 ${personal.atMe.length} 条（其中待回复 ${personal.atMe.filter(x => x.needsReply).length} 条）` : '',
            personal.dms.length ? `近 48h 私聊 ${personal.dms.length} 条` : '',
            personal.tasks.length ? `未完成待办 ${personal.tasks.length} 项` : '',
            personal.approvals.length ? `待审批 ${personal.approvals.length} 项` : '',
          ].filter(Boolean);
          text = parts.length ? parts.join('；') : '近期暂无需要关注的飞书消息。';
        }
        personal.digest = { text, updatedAt: now() };
      }
      return sendJson(res, 200, { ok: true, digest: personal.digest, personal, actions: actionsPayload() });
    }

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
        const known = (await snapshot()).branches.find(b => b.repo === repo && b.name === branch);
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
      if (!isStr(body.kind) || !DISPATCH_KINDS.includes(body.kind)) {
        throw new HttpError(400, 'bad_kind', `kind 只能是 ${DISPATCH_KINDS.join('、')}`);
      }
      if (body.extraPrompt !== undefined && (!isStr(body.extraPrompt) || body.extraPrompt.length > 4000)) {
        throw new HttpError(400, 'bad_prompt', '补充要求要少于 4000 字');
      }
      if (!opts.herdr) throw new HttpError(503, 'herdr_unavailable', '没有连上 Herdr');
      const kind = body.kind;
      void dispatch({
        store: opts.store, herdr: opts.herdr, exec: opts.exec, cardId: card.id, kind,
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
      return sendJson(res, 200, { ok: true, summary, herdrRenamed, snapshot: freshSnap });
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
      const herdrRenamed = body.syncHerdr !== false ? await syncHerdrTitle(agent, title) : false;
      const freshSnap = (await runTick({ git: false })).snapshot;
      return sendJson(res, 200, { ok: true, summary, herdrRenamed, snapshot: freshSnap });
    }

    if ((m = /^\/api\/agents\/([^/]+)\/(screen|prompt|keys|focus)$/.exec(path))) {
      const key = decodeURIComponent(m[1]);
      const action = m[2];
      if ((action === 'screen') !== (method === 'GET')) throw new HttpError(405, 'method_not_allowed', '请求方法不对');
      const { agent, herdr, pane } = await herdrAgent(key);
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
          const lines = Math.min(300, Math.max(5, Number(q.get('lines')) || 120));
          return sendJson(res, 200, { text: await herdr.readScreen(pane, lines), status: agent.status, at: now() });
        }
        if (action === 'focus') {
          await herdr.focus(pane);
          return sendJson(res, 200, { ok: true });
        }
        const body = await readJson(req);
        if (action === 'prompt') {
          if (!isStr(body.text) || body.text.length < 1 || body.text.length > 4000) {
            throw new HttpError(400, 'bad_text', '内容要在 1 到 4000 字之间');
          }
          await herdr.prompt(pane, body.text);
          journal('remote.prompt', `网页回复：${truncate(oneLine(body.text), 120)}`, body.text.length > 120 ? body.text : undefined);
          return sendJson(res, 200, { ok: true });
        }
        const keys = body.keys;
        if (!isStrArr(keys) || keys.length < 1 || keys.length > 20 || keys.some(k => !KEY_ALLOWLIST.has(k))) {
          throw new HttpError(400, 'bad_keys', `按键只能是 ${[...KEY_ALLOWLIST].join(' ')}`);
        }
        await herdr.sendKeys(pane, keys);
        journal('remote.keys', `网页按键：${keys.join(' ')}`);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(502, 'herdr_failed', `Herdr 操作失败：${truncate((err as Error).message, 200)}`);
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
        const next = applyConfigPatch(opts.loadConfig(), await readJson(req));
        opts.saveConfig(next);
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
      return sendJson(res, 200, out);
    } catch (err) {
      console.error('[deck] feishu handler failed:', (err as Error).message);
      if (path === '/botmux/commands/v1') return sendJson(res, 200, { schemaVersion: 1, reply: { text: '处理失败，请稍后重试' } });
      return sendJson(res, 200, { schemaVersion: 1, ack: { toast: { type: 'error', content: '处理失败，请稍后重试' } } });
    }
  }

  function servePage(res: ServerResponse): void {
    const file = opts.webHtmlPath ?? fileURLToPath(new URL('../web/index.html', import.meta.url));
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

    if (path === '/health') return sendJson(res, 200, { ok: true, version: VERSION });

    if (path.startsWith('/botmux/') || path === '/api/link') {
      if (!opts.callbackToken) throw new HttpError(503, 'no_callback_token', '服务没有配置回调令牌');
      if (!callbackOk(req)) throw new HttpError(401, 'unauthorized', '回调令牌不对');
      if (path === '/api/link') {
        if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', '请求方法不对');
        const base = opts.loadConfig().web.publicUrl ?? `http://127.0.0.1:${actualPort}`;
        return sendJson(res, 200, { ok: true, url: `${base.replace(/\/+$/, '')}/?t=${webToken}` });
      }
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', '请求方法不对');
      if (path === '/botmux/commands/v1' || path === '/botmux/card-actions/v1') return feishuRoute(req, res, path);
      throw new HttpError(404, 'not_found', '没有这个接口');
    }

    const t = url.searchParams.get('t');
    if (method === 'GET' && path === '/' && t && safeEqual(t, webToken)) {
      res.writeHead(302, {
        'set-cookie': `deck_token=${webToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
        location: '/',
        'cache-control': 'no-store',
      });
      return void res.end();
    }

    const cookie = parseCookies(req.headers.cookie).deck_token;
    const bearer = bearerOf(req);
    const authed = (!!cookie && safeEqual(cookie, webToken)) || (!!bearer && safeEqual(bearer, webToken));
    if (!authed) {
      if (path.startsWith('/api/')) throw new HttpError(401, 'unauthorized', '请先登录：在终端运行 deck open');
      return sendText(res, 401, '<!doctype html><meta charset="utf-8"><title>指挥台</title><p>未登录。请在终端运行 <code>deck open</code>，用打印出的链接打开。</p>', 'text/html');
    }

    if (path.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD' && req.headers['x-deck-csrf'] !== '1') {
        throw new HttpError(403, 'csrf', '缺少 x-deck-csrf 请求头');
      }
      return api(req, res, method, path, url);
    }
    if (method === 'GET' && path === '/') return servePage(res);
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
    server.listen(opts.port, opts.host, () => {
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
    if (opts.fetchPersonal) {
      const warmup = setTimeout(() => {
        timers.delete(warmup);
        if (closed) return;
        const st = loadPersonalActionsState(opts.deckHome);
        if (now() - st.updatedAt > 20 * 60_000) void runPersonalTriage(false);
        else void loadPersonal(false);
      }, 2_000);
      warmup.unref();
      timers.add(warmup);

      const patrol = setInterval(() => {
        if (!closed) void runPersonalTriage(true);
      }, TRIAGE_PATROL_MS);
      patrol.unref();
      timers.add(patrol);
    }
  }
  const ka = setInterval(() => { for (const c of sseClients) c.write(': keepalive\n\n'); }, 20_000);
  ka.unref();
  timers.add(ka);

  return {
    port: actualPort,
    webToken,
    triggerPersonalTriage: (triageOpts) => runPersonalTriage(true, triageOpts),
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
