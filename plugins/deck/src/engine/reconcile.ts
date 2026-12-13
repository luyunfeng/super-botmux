import { createAttentionInbox } from '../core/attention-inbox.js';
import { EntryRegistry } from '../adapters/registry.js';
import type { EntryAdapter } from '../adapters/types.js';
// The scan engine: one tick reads Herdr, botmux and git, journals what changed,
// and builds the snapshot the web page and Feishu cards render.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { canonicalPath, writeFileAtomic } from '../core/paths.js';
import { loadAgentSummaries } from '../core/agent-summaries.js';
import { inferTags, oneLine, truncate } from '../core/text.js';
import { dayKey, localMinutes, startOfDay } from '../core/time.js';
import { currentBranch, discoverGitRepos, isAncestor, listCommits, repoToplevel, resolveMainRepo, scanRepo, type DiscoverReposResult } from '../scan/git.js';
import { branchView, cardForAgent, cardForCommit, detachedViews } from './link.js';
import { pickQuip } from './quip.js';
import {
  CARD_STATUSES,
  needsUser,
  type AgentStatus,
  type AgentView,
  type Attention,
  type Card,
  type CardStatus,
  type DeckEvent,
  type DeckSnapshot,
  type Engine,
  type EngineDeps,
  type NewDeckEvent,
  type RepoScan,
  type TickResult,
} from '../types.js';

const STATE_VERSION = 1;
const TOPLEVEL_TTL = 5 * 60_000;
const BRANCH_TTL = 30_000;
const GIT_EVERY = 6;
const MAX_REPOS = 50;
const MAX_SCREEN_READS = 5;
const EXIT_AFTER_MISSES = 3;
const COMMIT_MAX_AGE = 7 * 86_400_000;
const SEEN_SHAS = 300;
const DAY_MS = 86_400_000;

interface AgentState {
  status: string;
  /** Undefined = true age unknown (first seen at baseline). */
  since?: number;
  label: string;
  repo?: string;
  branch?: string;
  lastTurnAt?: number;
  /** Herdr `state_change_seq` last seen / of the last turn or blocked event journaled. */
  seq?: number;
  lastSeq?: number;
  responseHash?: string;
  updatedAt?: number;
  /** Consecutive successful lists without this agent (herdr only). */
  missing?: number;
}

interface RepoState {
  branches: Record<string, { head: string; merged: boolean }>;
  seen: string[];
  /** branch → head for which `branch.merged` was already journaled. */
  mergedEmitted?: Record<string, string>;
}

interface State {
  version: number;
  baselines?: Record<string, boolean>;
  orcaBaselined?: boolean;
  itemStatusesByEntry?: Record<string, Record<string, string>>;
  itemStatuses?: Record<string, string>;
  herdrBaselined: boolean;
  botmuxBaselined: boolean;
  agents: Record<string, AgentState>;
  turns: { day: string; counts: Record<string, number> };
  repos: Record<string, RepoState>;
}

const freshState = (): State => ({
  version: STATE_VERSION,
  herdrBaselined: false,
  botmuxBaselined: false,
  agents: {},
  turns: { day: '', counts: {} },
  repos: {},
});

function loadState(path: string): State {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as State;
    return raw?.version === STATE_VERSION ? { ...freshState(), ...raw } : freshState();
  } catch {
    return freshState();
  }
}

function agentLabel(cli: string, workspace?: string, tab?: string, repo?: string): string {
  const where = workspace && tab ? `${workspace}/${tab}` : repo ? basename(repo) : undefined;
  return where ? `${cli} · ${where}` : cli;
}

interface Timed<T> {
  value: T;
  at: number;
}

export function createEngine(deps: EngineDeps): Engine {
  const { store, exec } = deps;
  const registry = deps.registry ?? new EntryRegistry();
  const now = () => (deps.now ? deps.now() : Date.now());
  const state = loadState(deps.statePath);
  const inbox = createAttentionInbox(store.home, exec);

  let tickNo = 0;
  let last: DeckSnapshot | undefined;
  let lastJson = '';
  let inflight: Promise<TickResult> | undefined;
  const baselines = state.baselines ??= { herdr: state.herdrBaselined, botmux: state.botmuxBaselined, orca: !!state.orcaBaselined };
  const revisions = new Map<string, number>();
  let entryDirs: string[] = [];
  const itemStatuses = state.itemStatusesByEntry ??= state.itemStatuses ? { orca: state.itemStatuses } : {};
  let alerts: Attention[] = [];
  let items: NonNullable<DeckSnapshot['items']> = [];
  let scans = new Map<string, RepoScan>();
  // Before the first git scan finishes, assume master/main is the shared default branch.
  const defaultBranchOf = (repo?: string, branch?: string): string | undefined =>
    (repo ? scans.get(repo)?.defaultBranch : undefined) ?? (branch === 'main' || branch === 'master' ? branch : undefined);
  const toplevels = new Map<string, Timed<string | undefined>>();
  const branches = new Map<string, Timed<string | undefined>>();
  const dirExpansions = new Map<string, Timed<DiscoverReposResult | undefined>>();
  /** Agent statuses as persisted before this tick; the auto-move rule needs the transition, not the level. */
  let prevStatus = new Map<string, string>();
  async function cached<T>(
    map: Map<string, Timed<T | undefined>>,
    key: string,
    ttl: number,
    load: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const hit = map.get(key);
    if (hit && now() - hit.at < ttl) return hit.value;
    const value = await load();
    map.set(key, { value, at: now() });
    return value;
  }

  const topOf = (dir: string) => cached(toplevels, dir, TOPLEVEL_TTL, () => repoToplevel(exec, dir));
  const branchOf = (dir: string) => cached(branches, dir, BRANCH_TTL, () => currentBranch(exec, dir));
  const expandDir = (dir: string) => cached(dirExpansions, dir, TOPLEVEL_TTL, () => discoverGitRepos(exec, dir));

  async function locate(dir: string | undefined): Promise<{ repo?: string; branch?: string }> {
    if (!dir) return {};
    const top = await topOf(dir);
    if (!top) return {};
    return { repo: resolveMainRepo(top), branch: await branchOf(dir) };
  }

  // ── agents ───────────────────────────────────────────────────────────────

  function touchStatus(key: string, status: AgentStatus, label: string, baselined: boolean, repo?: string, branch?: string): AgentState {
    const prev = state.agents[key];
    const next: AgentState = {
      status,
      since: prev ? (prev.status === status ? prev.since : now()) : baselined ? now() : undefined,
      label,
      repo,
      branch,
      lastTurnAt: prev?.lastTurnAt,
    };
    return next;
  }

  function agentEvent(v: AgentView, e: Omit<NewDeckEvent, 'agent' | 'agentLabel' | 'repo' | 'branch' | 'card'>): NewDeckEvent {
    return {
      ...e,
      agent: v.key,
      agentLabel: state.agents[v.key]?.label ?? agentLabel(v.cli, v.workspace, v.tab, v.repo),
      repo: v.repo,
      branch: v.branch,
      card: v.card,
    };
  }

  // ── lifecycle events ─────────────────────────────────────────────────────

  /** True when the journal already holds this agent's event for this Herdr state change (crash between append and save). */
  function journaled(key: string, kind: 'agent.turn' | 'agent.blocked', seq: number | undefined, t: number): boolean {
    if (seq === undefined) return false;
    return store
      .queryEvents({ agent: key, kinds: [kind], since: t - 2 * DAY_MS, limit: 50 })
      .some(e => e.data?.seq === seq);
  }

  async function terminalEvents(entry: EntryAdapter, views: AgentView[], out: NewDeckEvent[], budget: { reads: number }, bumpTurn: (k: string) => void) {
    const source = entry.id;
    const baseline = !baselines[source];
    const seen = new Set(views.map(v => v.key));
    const graceKeys = new Set<string>();
    const markSeq = new Map<string, number>();
    for (const v of views) {
      if (baseline && !needsUser(v.status)) continue;
      const prev = state.agents[v.key];
      const label = agentLabel(v.cli, v.workspace, v.tab, v.repo);
      const responseChanged = prev && v.responseHash && v.responseHash !== prev.responseHash &&
        (v.updatedAt ?? Infinity) >= (prev.updatedAt ?? 0);
      const seq = v.responseHash ? Math.max(v.updatedAt ?? 0, (prev?.seq ?? 0) + (responseChanged || v.status !== prev?.status ? 1 : 0)) : v.seq;
      const data = seq !== undefined ? { seq } : undefined;
      const turned = (prev?.status === 'working' || responseChanged) && (v.status === 'idle' || v.status === 'done');
      const blocked = (!prev || !needsUser(prev.status)) && needsUser(v.status);
      if ((turned || blocked) && seq !== undefined && prev?.lastSeq === seq) continue;
      if ((turned || blocked) && journaled(v.key, turned ? 'agent.turn' : 'agent.blocked', seq, now())) {
        if (turned) bumpTurn(v.key);
        markSeq.set(v.key, seq!);
        continue;
      }
      if ((turned || blocked) && seq !== undefined) markSeq.set(v.key, seq);
      if (!prev && !baseline) {
        out.push(agentEvent(v, { kind: 'agent.started', source, text: `${label} 上线：${v.title}` }));
      }
      if (turned) {
        const detail = v.lastSaid ?? await screen(entry, v, budget);
        out.push(
          agentEvent(v, {
            kind: 'agent.turn',
            source,
            text: truncate(oneLine(`${label} 完成一轮：${v.title}`), 500),
            detail,
            tags: inferTags(v.title),
            data,
          }),
        );
        bumpTurn(v.key);
      } else if (blocked) {
        const detail = v.lastSaid ?? await screen(entry, v, budget);
        out.push(
          agentEvent(v, {
            kind: 'agent.blocked',
            source,
            text: truncate(oneLine(`${label} 卡住了：${v.title}`), 500),
            detail,
            tags: ['blocked'],
            data,
          }),
        );
      }
    }
    for (const [key, prev] of Object.entries(state.agents)) {
      if (!key.startsWith(entry.keyPrefix)) continue;
      if (seen.has(key)) {
        delete prev.missing;
        continue;
      }
      // One successful list can omit a pane (detection flicker): wait for consecutive misses.
      prev.missing = (prev.missing ?? 0) + 1;
      if (prev.missing < EXIT_AFTER_MISSES) {
        graceKeys.add(key);
        continue;
      }
      out.push({
        kind: 'agent.exited',
        source,
        agent: key,
        agentLabel: prev.label,
        repo: prev.repo,
        branch: prev.branch,
        text: `${prev.label} 已退出`,
      });
    }
    replaceAgents(entry.keyPrefix, views, graceKeys, markSeq);
    baselines[source] = true;
  }

  function sessionEvents(entry: EntryAdapter, views: AgentView[], out: NewDeckEvent[], bumpTurn: (k: string) => void) {
    const source = entry.id;
    for (const v of views) {
      if (needsUser(v.status) && !needsUser(state.agents[v.key]?.status ?? '')) {
        out.push(agentEvent(v, { kind: 'agent.blocked', source, text: v.title, detail: v.lastSaid || v.title, tags: ['blocked'] }));
      }
    }
    if (baselines[source]) {
      for (const v of views) {
        const prev = state.agents[v.key];
        if (prev?.status === 'working' && v.status === 'idle') {
          const summary = v.title;
          out.push(
            agentEvent(v, {
              kind: 'session.turn',
              source,
              text: summary ? `${v.botName ?? v.cli} 完成一轮：${summary}` : `${v.title}完成一轮`,
              data: { url: v.feishuUrl },
            }),
          );
          bumpTurn(v.key);
        }
      }
    }
    replaceAgents(entry.keyPrefix, views);
    baselines[source] = true;
  }

  function replaceAgents(prefix: string, views: AgentView[], keep: Set<string> = new Set(), markSeq: Map<string, number> = new Map()) {
    const prevs = { ...state.agents };
    for (const key of Object.keys(state.agents)) if (key.startsWith(prefix) && !keep.has(key)) delete state.agents[key];
    for (const v of views) {
      const prev = prevs[v.key];
      state.agents[v.key] = {
        status: v.status,
        since: v.statusSince,
        label: agentLabel(v.cli, v.workspace, v.tab, v.repo),
        repo: v.repo,
        branch: v.branch,
        lastTurnAt: prev?.lastTurnAt,
        responseHash: v.responseHash ?? prev?.responseHash,
        updatedAt: v.updatedAt ?? prev?.updatedAt,
        seq: markSeq.get(v.key) ?? v.seq ?? prev?.seq,
        lastSeq: markSeq.get(v.key) ?? prev?.lastSeq,
      };
    }
  }

  async function screen(entry: EntryAdapter, agent: AgentView, budget: { reads: number }): Promise<string | undefined> {
    if (!entry.eventExcerpt || budget.reads <= 0) return undefined;
    budget.reads--;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([entry.eventExcerpt(agent), new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 100);
      })]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }

  // ── git ──────────────────────────────────────────────────────────────────

  async function gitEvents(scan: RepoScan, cards: Card[], out: NewDeckEvent[]) {
    const prev = state.repos[scan.path];
    const next: RepoState = { branches: {}, seen: prev?.seen ?? [], mergedEmitted: { ...prev?.mergedEmitted } };
    for (const b of scan.branches) next.branches[b.name] = { head: b.head, merged: b.merged };
    state.repos[scan.path] = next;
    if (!prev) return;

    const ordered = [...scan.branches].sort((a, b) => Number(a.isDefault) - Number(b.isDefault));
    for (const b of ordered) {
      const old = prev.branches[b.name];
      const base = { source: 'git' as const, repo: scan.path, branch: b.name };
      if (!old) {
        out.push({ ...base, kind: 'branch.created', text: `${scan.name} 新分支 ${b.name}` });
        if (!b.isDefault && !b.merged) await commitEvents(scan, b.name, scan.defaultBranch, b.head, cards, next, out);
        continue;
      }
      if (!b.isDefault && b.merged && !old.merged && next.mergedEmitted![b.name] !== b.head) {
        next.mergedEmitted![b.name] = b.head;
        out.push({ ...base, kind: 'branch.merged', text: `${scan.name} 分支 ${b.name} 已合并到 ${scan.defaultBranch}` });
      }
      if (old.head !== b.head) await commitEvents(scan, b.name, old.head, b.head, cards, next, out);
    }
    for (const name of Object.keys(next.mergedEmitted!)) if (!next.branches[name]) delete next.mergedEmitted![name];
    for (const name of Object.keys(prev.branches)) {
      if (!next.branches[name]) {
        out.push({ source: 'git', repo: scan.path, branch: name, kind: 'branch.deleted', text: `${scan.name} 分支 ${name} 已删除` });
      }
    }
  }

  async function commitEvents(
    scan: RepoScan,
    branch: string,
    oldHead: string,
    newHead: string,
    cards: Card[],
    repoState: RepoState,
    out: NewDeckEvent[],
  ) {
    const range = (await isAncestor(exec, scan.path, oldHead, newHead)) ? `${oldHead}..${newHead}` : newHead;
    const commits = await listCommits(exec, scan.path, range, range === newHead ? 10 : 20);
    for (const c of commits.reverse()) {
      if (c.at < now() - COMMIT_MAX_AGE || repoState.seen.includes(c.sha)) continue;
      repoState.seen.push(c.sha);
      out.push({
        kind: 'commit',
        source: 'git',
        ts: c.at,
        repo: scan.path,
        branch,
        card: cardForCommit(cards, c.subject, scan.path, branch, scan.defaultBranch)?.id,
        text: truncate(oneLine(c.subject), 500),
        tags: inferTags(c.subject),
        data: { sha: c.sha, author: c.author },
      });
    }
    repoState.seen = repoState.seen.slice(-SEEN_SHAS);
  }

  // ── tick ─────────────────────────────────────────────────────────────────

  async function runTick(opts: { git?: boolean }): Promise<TickResult> {
    const config = deps.config();
    const tz = config.timezone;
    const t = now();
    const day = dayKey(t, tz);
    const errors: string[] = [];
    const health: DeckSnapshot['health'] = { git: 'absent' };
    const pending: NewDeckEvent[] = [];
    const budget = { reads: MAX_SCREEN_READS };
    let cards = store.listCards();

    prevStatus = new Map(Object.entries(state.agents).map(([k, v]) => [k, v.status]));
    if (state.turns.day !== day) state.turns = { day, counts: {} };
    const bumpTurn = (key: string) => {
      state.turns.counts[key] = (state.turns.counts[key] ?? 0) + 1;
      const rec = state.agents[key];
      if (rec) rec.lastTurnAt = t;
    };

    if (opts.git === true) {
      dirExpansions.clear();
      toplevels.clear();
      branches.clear();
    }

    const results = await registry.scan({ now: t });
    alerts = results.flatMap(r => r.alerts?.value ?? []);
    const all = results.flatMap(r => r.scan?.value?.agents ?? []);
    const adopted = all.filter(a => a.adopted);
    const folded = new Set<string>();
    const twins = new Map<string, AgentView>();
    for (const bot of adopted) {
      const panes = all.filter(a => a.adoptHint && a.paneId && !folded.has(a.key));
      const exact = panes.find(a => a.paneId === bot.adoptedPane);
      const matches = panes.filter(a => a.cwd && bot.cwd && canonicalPath(a.cwd) === canonicalPath(bot.cwd) &&
        (a.adoptHint?.cli ?? a.cli) === bot.cli);
      const twin = exact ?? (!bot.adoptedPane && matches.length === 1 && adopted.filter(b => b.cwd === bot.cwd && b.cli === bot.cli).length === 1 ? matches[0] : undefined);
      if (twin) {
        folded.add(twin.key);
        twins.set(bot.key, twin);
        // Carry a blocked episode and the day's count over the identity change.
        if (!state.agents[bot.key] && state.agents[twin.key]) state.agents[bot.key] = state.agents[twin.key];
        if (state.turns.counts[twin.key]) {
          state.turns.counts[bot.key] = (state.turns.counts[bot.key] ?? 0) + state.turns.counts[twin.key];
          delete state.turns.counts[twin.key];
        }
        delete state.agents[twin.key];
      }
    }
    entryDirs = results.flatMap(r => [...(r.scan?.value?.localDirs ?? []), ...(r.dirs?.value ?? [])]);
    const dirs = new Set(results.flatMap(r => (r.scan?.value?.agents ?? [])
      .filter(v => v.cwd && (!v.hostId || v.hostId === 'local')).map(v => v.cwd!)));
    const locations = new Map<string, Awaited<ReturnType<typeof locate>>>();
    const uniqueDirs = [...dirs];
    for (let start = 0; start < uniqueDirs.length; start += 8) {
      await Promise.all(uniqueDirs.slice(start, start + 8).map(async dir => {
        locations.set(dir, await locate(dir));
      }));
    }
    const agentViews: AgentView[] = [];
    items = [];
    for (const { entry, scan, itemScan, dirs, alerts: extra } of results) {
      if (dirs?.error) errors.push(entry.id + ' dirs ' + dirs.error);
      health[entry.id] = scan?.health ?? itemScan?.health ?? extra?.health ?? dirs?.health ?? 'absent';
      if (extra?.error) errors.push(entry.id + ' attention ' + extra.error);
      if (scan?.error && scan.health !== 'absent') errors.push(entry.id + ' ' + scan.error);
      if (itemScan?.error) errors.push(entry.id + ' items ' + itemScan.error);
      if (itemScan?.value) {
        items.push(...itemScan.value.map(item => ({ ...item, source: entry.id })));
        const statuses = itemStatuses[entry.id];
        for (const item of itemScan.value) {
          if (statuses && statuses[item.id] !== item.status) {
            pending.push({ kind: `${entry.id}.item`, source: entry.id, text: item.bot + ' · ' + item.title + ' · ' + item.status, data: { item: item.id, status: item.status } });
          }
        }
        if (itemScan.value.length) itemStatuses[entry.id] = { ...statuses, ...Object.fromEntries(itemScan.value.map(i => [i.id, i.status])) };
      }
      if (!scan?.value) continue;
      const views = scan.value.agents.filter(raw => !folded.has(raw.key)).map(raw => {
        const twin = twins.get(raw.key);
        const v = { ...raw, sourceLabel: entry.label };
        if (twin && needsUser(twin.status)) {
          v.status = twin.status;
          v.lastSaid = twin.lastSaid ?? twin.title;
          v.statusSince = twin.statusSince;
        }
        if (v.repo && (!v.hostId || v.hostId === 'local')) v.repo = canonicalPath(v.repo);
        if (v.updatedAt && v.updatedAt < (state.agents[v.key]?.updatedAt ?? 0)) {
          v.responseHash = state.agents[v.key].responseHash;
          v.updatedAt = state.agents[v.key].updatedAt;
        }
        const location = (!v.hostId || v.hostId === 'local') && v.cwd ? locations.get(v.cwd) : undefined;
        v.repo ??= location?.repo;
        v.branch ||= location?.branch;
        const address = registry.route(v).address;
        v.capabilities = { ...entry.capabilities };
        if (!address) for (const k of ['readScreen', 'sendReply', 'sendKeys', 'focus', 'rename'] as const) delete v.capabilities[k];
        v.card = cardForAgent(cards, v.key, v.repo, v.branch, defaultBranchOf(v.repo, v.branch))?.id
          ?? (twin && cardForAgent(cards, twin.key)?.id);
        const prev = state.agents[v.key];
        if (prev && needsUser(prev.status) && needsUser(v.status)) v.statusSince = prev.since;
        else v.statusSince ??= touchStatus(v.key, v.status, v.title, !!baselines[entry.id]).since;
        return v;
      });
      agentViews.push(...views);
      if (revisions.get(entry.id) === scan.revision && !views.some(v => twins.has(v.key) && state.agents[v.key]?.status !== v.status)) continue;
      revisions.set(entry.id, scan.revision);
      if (entry.sessionTurns) sessionEvents(entry, views, pending, bumpTurn);
      else await terminalEvents(entry, views, pending, budget, bumpTurn);
    }
    for (let i = agentViews.length - 1; i >= 0; i--) {
      const v = agentViews[i];
      if (v.parentKey && ['done', 'exited'].includes(v.status)) agentViews.splice(i, 1);
    }
    const summaries = loadAgentSummaries(store.home);
    for (const v of agentViews) {
      v.card ??= cardForAgent(cards, v.key, v.repo, v.branch, defaultBranchOf(v.repo, v.branch))?.id;
      v.lastTurnAt = state.agents[v.key]?.lastTurnAt;
      v.turnsToday = state.turns.counts[v.key] ?? 0;
      if (summaries[v.key]) v.summary = summaries[v.key];
    }

    // repos + git
    const doGit = opts.git === true || tickNo === 0 || tickNo % GIT_EVERY === 0;
    if (doGit) {
      const { repos: repoPaths, errors: dirErrors } = await repoSet(config, cards, agentViews);
      const fresh = new Map<string, RepoScan>();
      const results = await Promise.all(repoPaths.map(p => scanRepo(exec, p, { now: t, dirtyCheck: true })));
      for (const s of results) if (!fresh.has(s.path)) fresh.set(s.path, s);
      for (const e of dirErrors) {
        if (!fresh.has(e.path)) {
          fresh.set(e.path, { path: e.path, name: basename(e.path) || e.path, defaultBranch: '', branches: [], worktrees: [], error: e.error });
        }
      }
      scans = fresh;
      for (const s of fresh.values()) if (!s.error) await gitEvents(s, cards, pending);
    }
    const scanList = [...scans.values()];
    if (scanList.length) health.git = scanList.some(s => s.error) ? 'partial' : 'ok';
    for (const s of scanList) if (s.error) errors.push(`${s.name}: ${s.error}`);

    // journal
    const newEvents: DeckEvent[] = [];
    for (const e of pending) {
      try {
        newEvents.push(store.appendEvent(e));
      } catch (err) {
        errors.push(`写流水失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // auto rule: a linked agent TRANSITIONS into working → card moves to doing.
    // Level-triggered would bounce a card the user moved back while the agent keeps working.
    if (agentViews.length) {
      let moved = false;
      for (const v of agentViews) {
        const card = v.card ? cards.find(c => c.id === v.card) : undefined;
        const before = prevStatus.get(v.key);
        if (v.status === 'working' && before !== undefined && before !== 'working' && card && (card.status === 'inbox' || card.status === 'todo')) {
          try {
            // ifStatus: re-checked under the card lock, so a human edit made mid-tick wins.
            store.updateCard(card.id, { status: 'doing' }, { source: 'deck' }, '关联的 Agent 开始工作', { ifStatus: ['inbox', 'todo'] });
            moved = true;
          } catch (err) {
            errors.push(`移动卡片失败：${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (moved) cards = store.listCards();
    }

    const snapshot = buildSnapshot({ t, tz, day, cards, agentViews, scanList, health, config });
    snapshot.errors = errors;
    try { snapshot.attentionInbox = inbox(snapshot, config); }
    catch (err) { errors.push('关注队列更新失败 ' + String(err)); }
    tickNo++;
    try {
      writeFileAtomic(deps.statePath, JSON.stringify(state));
    } catch (err) {
      errors.push(`保存状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const json = JSON.stringify({ ...snapshot, at: 0 });
    const changed = json !== lastJson;
    lastJson = json;
    last = snapshot;
    return { snapshot, newEvents, changed };
  }

  async function repoSet(
    config: ReturnType<EngineDeps['config']>,
    cards: Card[],
    agents: AgentView[],
  ): Promise<{ repos: string[]; errors: Array<{ path: string; error: string }> }> {
    const ordered: string[] = [];
    const errors: Array<{ path: string; error: string }> = [];
    const ignoredNorm = config.ignoreRepos.map(p => p.replace(/\/+$/, '') || '/');
    const isIgnored = (p: string): boolean => {
      const n = p.replace(/\/+$/, '') || '/';
      return ignoredNorm.some(ig => n === ig || n.startsWith(ig + '/'));
    };

    for (const entry of config.repos) {
      if (isIgnored(entry)) continue;
      const expanded = (await expandDir(entry)) ?? { repos: [] };
      if (expanded.repos.length > 0) {
        ordered.push(...expanded.repos);
      } else if (expanded.error) {
        errors.push({ path: entry, error: expanded.error });
      }
    }
    for (const c of cards) {
      if (c.repo) ordered.push(resolveMainRepo(c.repo));
    }
    if (config.autoDiscoverRepos) {
      const dirs = [...agents.filter(a => !a.hostId || a.hostId === 'local').map(a => a.cwd), ...entryDirs].filter((d): d is string => !!d);
      for (const d of new Set(dirs)) {
        const top = await topOf(d);
        if (top) ordered.push(resolveMainRepo(top));
      }
    }
    return {
      repos: [...new Set(ordered)].filter(r => !isIgnored(r)).slice(0, MAX_REPOS),
      errors,
    };
  }

  function buildSnapshot(c: {
    t: number;
    tz: string;
    day: string;
    cards: Card[];
    agentViews: AgentView[];
    scanList: RepoScan[];
    health: DeckSnapshot['health'];
    config: ReturnType<EngineDeps['config']>;
  }): DeckSnapshot {
    const { t, tz, day, cards, agentViews, scanList, config } = c;
    const branchViews = scanList.flatMap(scan => {
      if (scan.error) return [];
      const repoPaths = new Set([scan.path, ...scan.worktrees.map(w => w.path)]);
      const views = scan.branches.map(b =>
        branchView(b, scan, {
          staleDays: config.staleDays,
          now: t,
          cards,
          agentsOnBranch: agentViews.filter(a => !!a.repo && repoPaths.has(a.repo) && a.branch === b.name).map(a => a.key),
        }),
      );
      return [...views, ...detachedViews(scan)];
    });

    const todayStart = startOfDay(t, tz);
    const recent = store.queryEvents({ since: Math.min(todayStart, t - DAY_MS), limit: 1000 });
    const { attention, unfiled } = buildAttention({ t, tz, cards, agentViews, branchViews, recent, todayStart });
    const counts = Object.fromEntries(CARD_STATUSES.map(s => [s, 0])) as Record<CardStatus, number>;
    for (const card of cards) counts[card.status]++;

    const blocked = agentViews.filter(a => needsUser(a.status));
    const stale = branchViews.filter(b => b.flags.includes('stale'));
    const stats = {
      blocked: blocked.length,
      longestBlockedMin: Math.floor(Math.max(0, ...blocked.flatMap(a => (a.statusSince === undefined ? [] : [t - a.statusSince]))) / 60_000),
      doneUnmerged: attention.filter(a => a.kind === 'branch-done-unmerged').length,
      unfiled,
      stale: stale.length,
      oldestStaleDays: Math.floor(Math.max(0, ...stale.map(b => t - b.lastCommitAt)) / DAY_MS),
      orphan: branchViews.filter(b => b.flags.includes('orphan')).length,
      doneToday: cards.filter(x => x.doneAt && Date.parse(x.doneAt) >= todayStart).length,
      review: counts.review,
      hour: Math.floor(localMinutes(t, tz) / 60),
    };
    const seed = [day, stats.blocked, stats.doneUnmerged, stats.unfiled, stats.stale, stats.orphan, stats.review, stats.doneToday].join(':');

    return {
      at: t,
      dispatchEntries: registry.dispatchIds(),
      dispatchKinds: Object.fromEntries(registry.dispatchIds().map(id => [id, registry.get(id)!.dispatchKinds])),
      entryLabels: Object.fromEntries(registry.status().map(e => [e.id, e.label])),
      cards,
      agents: agentViews,
      items,
      orcaItems: items.filter(i => i.source === 'orca'),
      branches: branchViews,
      repos: scanList.map(s => ({ path: s.path, name: s.name, defaultBranch: s.defaultBranch, error: s.error })),
      attention,
      counts,
      quip: pickQuip(stats, config.tone, seed),
      health: c.health,
    };
  }

  function buildAttention(c: {
    t: number;
    tz: string;
    cards: Card[];
    agentViews: AgentView[];
    branchViews: DeckSnapshot['branches'];
    recent: DeckEvent[];
    todayStart: number;
  }): { attention: Attention[]; unfiled: number } {
    const { t, tz, cards, recent, todayStart } = c;
    const out: Attention[] = [...alerts];
    const labelOf = (a: AgentView) => state.agents[a.key]?.label ?? agentLabel(a.cli, a.workspace, a.tab, a.repo);

    for (const a of c.agentViews) {
      if (needsUser(a.status)) {
        out.push({ id: `blocked:${a.key}`, kind: 'agent-blocked', severity: 'high', title: `${labelOf(a)} 卡住了，等你确认`, detail: a.title, card: a.card, agent: a.key, repo: a.repo, branch: a.branch, since: a.statusSince });
      } else if (a.status === 'done' && a.capabilities?.notifyOnTurnDone) {
        out.push({ id: `done:${a.key}`, kind: 'agent-done', severity: 'medium', title: `${labelOf(a)} 完成了一轮，等你查看`, detail: a.title, card: a.card, agent: a.key, repo: a.repo, branch: a.branch, since: a.statusSince });
      }
    }

    for (const item of items.filter(i => ['needs_you', 'needs-you'].includes(i.status))) {
      out.push({ id: item.source + '-item:' + item.id, kind: `${item.source}-item`, severity: 'high', title: item.title, detail: item.bot + ' · ' + item.status });
    }
    for (const q of recent.filter(e => e.kind === 'question' && e.ts >= t - DAY_MS)) {
      const answered = q.card && recent.some(e => e.card === q.card && e.source === 'user' && e.ts > q.ts);
      if (answered) continue;
      out.push({ id: `question:${q.id}`, kind: 'question', severity: 'high', title: q.text, card: q.card, agent: q.agent, repo: q.repo, branch: q.branch, since: q.ts });
    }

    const today = dayKey(t, tz);
    for (const card of cards) {
      if (card.status === 'review') {
        out.push({ id: `review:${card.id}`, kind: 'card-review', severity: 'medium', title: `${card.id} ${card.title} 等你验收`, card: card.id, repo: card.repo, branch: card.branch, since: Date.parse(card.updated) || undefined });
      }
      if (card.due && card.due <= today && card.status !== 'done' && card.status !== 'dropped') {
        const late = card.due < today;
        out.push({ id: `due:${card.id}`, kind: 'card-due', severity: 'high', title: `${card.id} ${card.title} ${late ? `已逾期（${card.due}）` : '今天到期'}`, card: card.id, repo: card.repo, branch: card.branch });
      }
    }

    for (const b of c.branchViews.filter(x => x.flags.includes('done-unmerged'))) {
      out.push({ id: `unmerged:${b.repo}:${b.name}`, kind: 'branch-done-unmerged', severity: 'medium', title: `${b.card ?? ''} 已完成，但分支 ${b.name} 还没合并`.trim(), card: b.card, repo: b.repo, branch: b.name, since: b.lastCommitAt || undefined });
    }

    const loose = recent.filter(e => e.kind === 'agent.turn' && registry.get(e.source)?.capabilities.notifyOnTurnDone !== false && e.ts >= todayStart && !cardForAgent(cards, e.agent ?? '', e.repo, e.branch, defaultBranchOf(e.repo, e.branch)) && !(e.card && cards.some(x => x.id === e.card)));
    const groups = new Map<string, DeckEvent[]>();
    for (const e of loose) {
      const id = `unfiled:${e.repo ?? e.agent ?? '-'}:${e.branch ?? '-'}`;
      (groups.get(id) ?? groups.set(id, []).get(id)!).push(e);
    }
    for (const [id, list] of groups) {
      const first = list[0];
      const where = first.branch ? `${first.repo ? basename(first.repo) : ''}/${first.branch}` : first.agentLabel ?? '未知';
      out.push({ id, kind: 'unfiled-activity', severity: 'low', title: `${where} 今天有 ${list.length} 轮 AI 活动没有卡片`, detail: list[list.length - 1].text, agent: first.agent, repo: first.repo, branch: first.branch, since: Math.min(...list.map(e => e.ts)) });
    }

    const rank = { high: 0, medium: 1, low: 2 };
    out.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.since ?? Infinity) - (b.since ?? Infinity));
    return { attention: out, unfiled: loose.length };
  }

  return {
    tick(opts = {}) {
      if (!inflight) {
        inflight = runTick(opts).finally(() => {
          inflight = undefined;
        });
      }
      return inflight;
    },
    current: () => last,
    refreshInbox() {
      if (!last) return;
      last = { ...last, attentionInbox: inbox({ ...last, at: now() }, deps.config()) };
      lastJson = JSON.stringify({ ...last, at: 0 });
      return last;
    },
    requestPreRun: id => inbox.requestPreRun(id, deps.config(), now()),
  };
}
