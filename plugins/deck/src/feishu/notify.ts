// Direct-message reminders: blocked agents, finished turns, daily recap.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  AgentView, DeckEvent, Notifier, NotifierDeps, TickResult,
} from '../types.js';
import { dayKey, inRanges, localMinutes } from '../core/time.js';
import { loadPersonalActionsState, visiblePersonalActions } from '../core/personal-actions.js';
import { loadHotMemory } from '../core/personal-memory.js';
import { agentAlertCard, agentLabel, recapCard, storyCard } from './cards.js';
import type { RecapFns } from './index.js';

export type NotifierOptions = NotifierDeps & { recap?: RecapFns };

interface NotifyState {
  /** dedupe key → sent at (epoch ms) */
  sent: Record<string, number>;
  recapDay?: string;
  /** agent key → first time the notifier saw it blocked; for agents herdr gives no statusSince. */
  blockedSeen: Record<string, number>;
}

const MAX_KEYS = 500;
const MAX_AGE_MS = 7 * 24 * 3_600_000;
const MAX_TURN_CARDS = 5;
const RECAP_RETRY_MS = 10 * 60_000;
const RECAP_MAX_FAILURES = 3;

function loadState(path: string): NotifyState {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<NotifyState>;
    return {
      sent: raw.sent && typeof raw.sent === 'object' ? raw.sent : {},
      recapDay: raw.recapDay,
      blockedSeen: raw.blockedSeen && typeof raw.blockedSeen === 'object' ? raw.blockedSeen : {},
    };
  } catch {
    return { sent: {}, blockedSeen: {} };
  }
}

function saveState(path: string, state: NotifyState, now: number): void {
  const entries = Object.entries(state.sent)
    .filter(([, ts]) => now - ts <= MAX_AGE_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_KEYS);
  state.sent = Object.fromEntries(entries);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, path);
}

function idempotencyKey(dedupe: string): string {
  return createHash('sha256').update(dedupe).digest('hex').slice(0, 50);
}

/** Detect fake-done screen snapshots while a background shell task is still running. */
export function isBackgroundTaskRunning(snippet: string | undefined): boolean {
  if (!snippet) return false;
  const tail = snippet.split('\n').slice(-8).join('\n').toLowerCase();
  return tail.includes('task(s)') && tail.includes('running');
}

export function createNotifier(deps: NotifierOptions): Notifier {
  const now = () => (deps.now ?? Date.now)();
  let state: NotifyState | undefined;
  let owner: string | undefined;
  let ownerFailureLogged = false;
  let chain: Promise<void> = Promise.resolve();
  let recapFail: { day: string; count: number; lastAt: number } | undefined;

  async function resolveOwner(profile: string): Promise<string | undefined> {
    const configured = deps.config().notify.ownerOpenId;
    if (configured) return configured;
    if (owner) return owner;
    const r = await deps.exec('lark-cli', ['--profile', profile, 'auth', 'status', '--json'], { timeoutMs: 15000 });
    try {
      const id = (JSON.parse(r.stdout) as { identities?: { user?: { openId?: string } } }).identities?.user?.openId;
      if (r.code === 0 && id) {
        owner = id;
        return id;
      }
    } catch { /* fall through */ }
    if (!ownerFailureLogged) {
      ownerFailureLogged = true;
      console.error('[deck] 提醒：解析不到 lark-cli 用户 open_id，已跳过私聊提醒');
    }
    return undefined;
  }

  async function send(profile: string, openId: string, card: Record<string, unknown>, dedupe: string): Promise<boolean> {
    const r = await deps.exec('lark-cli', [
      '--profile', profile, 'im', '+messages-send', '--as', 'bot', '--user-id', openId,
      '--msg-type', 'interactive', '--content', JSON.stringify(card),
      '--idempotency-key', idempotencyKey(dedupe),
    ], { timeoutMs: 20000 });
    if (r.code !== 0) return false;
    try {
      const out = JSON.parse(r.stdout) as { ok?: unknown; code?: unknown };
      if (out.ok === false) return false;
      if (out.code !== undefined && out.code !== 0) return false;
    } catch { /* non-JSON stdout with exit 0 counts as sent */ }
    return true;
  }

  function blockedExcerpt(agentKey: string, result: TickResult): string | undefined {
    const fromTick = result.newEvents.find(e => e.kind === 'agent.blocked' && e.agent === agentKey && e.detail);
    if (fromTick) return fromTick.detail;
    return deps.store.queryEvents({ agent: agentKey, kinds: ['agent.blocked'], limit: 1 })[0]?.detail;
  }

  function turnAgent(e: DeckEvent, result: TickResult): AgentView {
    const known = result.snapshot.agents.find(a => a.key === e.agent);
    if (known) return known;
    return { key: e.agent ?? 'unknown', source: 'herdr', cli: e.agentLabel ?? 'agent', title: e.text, status: 'done' };
  }

  async function run(result: TickResult): Promise<void> {
    const cfg = deps.config();
    const n = cfg.notify;
    if (!n.enabled || !n.larkProfile) return;
    const profile = n.larkProfile;
    const t = now();
    const tz = cfg.timezone;
    state ??= loadState(deps.statePath);
    const st = state;
    const quiet = inRanges(localMinutes(t, tz), n.quietHours);
    let openId: string | undefined;
    const target = async () => (openId ??= await resolveOwner(profile));
    const record = (key: string) => {
      st.sent[key] = t;
      saveState(deps.statePath, st, t);
    };
    const webUrl = deps.webUrl?.();

    if (n.onBlocked) {
      // Agents without a statusSince (already blocked when deck started) count from the first time we saw them.
      const blockedNow = new Set<string>();
      let seenChanged = false;
      for (const a of result.snapshot.agents) {
        if (a.status !== 'blocked') continue;
        blockedNow.add(a.key);
        if (!a.statusSince && st.blockedSeen[a.key] === undefined) {
          st.blockedSeen[a.key] = t;
          seenChanged = true;
        }
      }
      for (const k of Object.keys(st.blockedSeen)) {
        if (!blockedNow.has(k)) { delete st.blockedSeen[k]; seenChanged = true; }
      }
      if (seenChanged) saveState(deps.statePath, st, t);

      if (!quiet) {
        for (const a of result.snapshot.agents) {
          if (a.status !== 'blocked') continue;
          const since = a.statusSince ?? st.blockedSeen[a.key];
          if (!since) continue;
          if (t - since < n.blockedAfterSec * 1000) continue;
          const key = `blocked:${a.key}:${since}`;
          if (st.sent[key]) continue;
          const to = await target();
          if (!to) return;
          const excerpt = blockedExcerpt(a.key, result);
          let summary: string | undefined;
          if (deps.summarize && excerpt?.trim()) {
            try { summary = await deps.summarize({ agent: a, status: 'blocked', excerpt }); } catch { summary = undefined; }
          }
          const card = agentAlertCard(a, excerpt, { now: t, headline: `${agentLabel(a)} 卡住了`, webUrl, summary, template: 'red' });
          if (await send(profile, to, card, key)) record(key);
        }
      }
    }

    if (!quiet && n.onTurnDone) {
      const turns = result.newEvents.filter(e => e.kind === 'agent.turn').slice(0, MAX_TURN_CARDS);
      for (const e of turns) {
        if (isBackgroundTaskRunning(e.detail)) continue;
        const key = `turn:${e.id}`;
        if (st.sent[key]) continue;
        const to = await target();
        if (!to) return;
        const a = turnAgent(e, result);
        let summary: string | undefined;
        if (deps.summarize && e.detail?.trim()) {
          try { summary = await deps.summarize({ agent: a, status: 'done', excerpt: e.detail }); } catch { summary = undefined; }
        }
        const card = agentAlertCard(a, e.detail, { now: t, headline: `✅ ${agentLabel(a)} 已完成`, webUrl, summary, template: 'green' });
        if (await send(profile, to, card, key)) record(key);
      }
    }

    const at = /^(\d{1,2}):(\d{2})$/.exec(n.dailyRecapAt ?? '');
    const today = dayKey(t, tz);
    if (at && st.recapDay !== today && localMinutes(t, tz) >= Number(at[1]) * 60 + Number(at[2])) {
      if (recapFail?.day !== today) recapFail = undefined;
      const backedOff = recapFail && (recapFail.count >= RECAP_MAX_FAILURES || t - recapFail.lastAt < RECAP_RETRY_MS);
      if (backedOff) return;
      const to = await target();
      if (!to) return;
      const fns = deps.recap ?? (await import('../engine/recap.js') as RecapFns);
      const range = fns.recapRange('today', t, tz);
      const recap = fns.buildRecap({
        events: deps.store.queryEvents({ since: range.from, until: range.to, limit: 2000 }),
        cards: deps.store.listCards(), branches: result.snapshot.branches, range, tz, tone: cfg.tone,
      });
      if (await send(profile, to, recapCard(recap), `recap:${today}`)) {
        recapFail = undefined;
        st.recapDay = today;
        saveState(deps.statePath, st, t);
      } else {
        const count = (recapFail?.count ?? 0) + 1;
        recapFail = { day: today, count, lastAt: t };
        if (count >= RECAP_MAX_FAILURES) console.error(`[deck] 提醒：每日战报连续 ${count} 次发送失败，今天不再重试`);
      }
    }
  }

  async function pushPersonalTriage(opts?: { force?: boolean }): Promise<boolean> {
    const cfg = deps.config();
    const n = cfg.notify;
    if (!n.enabled || !n.larkProfile) return false;
    const force = opts?.force === true;
    if (!force && n.onPersonalTriage === false) return false;
    const t = now();
    const tz = cfg.timezone;
    if (!force && inRanges(localMinutes(t, tz), n.quietHours)) return false;

    const actionsState = loadPersonalActionsState(deps.store.home);
    const { active, dismissed } = visiblePersonalActions(actionsState);
    if (!force && active.length === 0 && (actionsState.storyline?.length ?? 0) === 0) return false;

    state ??= loadState(deps.statePath);
    const st = state;
    const important = active.filter(x => x.priority === 'high' || x.source === 'meeting' || x.source === 'approval');
    const unseenImportant = important.filter(x => !st.sent[`pa:${x.id}`]);
    if (!force && unseenImportant.length === 0) return false;

    const to = await resolveOwner(n.larkProfile);
    if (!to) return false;

    const hot = loadHotMemory(deps.store.home);
    const existing = new Set(hot.entries.map(x => x.trim()));
    const suggestions = (actionsState.memorySuggestions ?? []).filter(x => !existing.has(x.trim()));
    const headline = force
      ? `✨ 豆姐故事线 & 待处理（${active.length} 项）`
      : `📌 豆姐巡检：新增 ${unseenImportant.length} 项重点待处理（共 ${active.length} 项）`;
    const card = storyCard(
      {
        storyline: actionsState.storyline ?? [],
        active,
        dismissedCount: dismissed.length,
        memorySuggestions: suggestions,
        updatedAt: actionsState.updatedAt,
        engine: actionsState.engine,
      },
      { now: t, webUrl: deps.webUrl?.(), headline },
    );
    const dedupe = force
      ? `pa-force:${t}`
      : `pa-batch:${unseenImportant.map(x => x.id).sort().join(',')}`;
    const sentOk = await send(n.larkProfile, to, card, dedupe);
    if (sentOk) {
      for (const item of unseenImportant) st.sent[`pa:${item.id}`] = t;
      saveState(deps.statePath, st, t);
    }
    return sentOk;
  }

  return {
    onTick(result) {
      chain = chain.then(() => run(result)).catch(err => {
        console.error('[deck] 提醒失败：', err instanceof Error ? err.message : err);
      });
      return chain;
    },
    notifyPersonalTriage(opts) {
      let ok = false;
      chain = chain.then(async () => { ok = await pushPersonalTriage(opts); }).catch(err => {
        console.error('[deck] 故事线推卡失败：', err instanceof Error ? err.message : err);
      });
      return chain.then(() => ok);
    },
  };
}
