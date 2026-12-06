// The scan engine: one tick reads Herdr, botmux and git, journals what changed,
// and builds the snapshot the web page and Feishu cards render.
import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { writeFileAtomic } from '../core/paths.js';
import { loadAgentSummaries } from '../core/agent-summaries.js';
import { inferTags, oneLine, truncate } from '../core/text.js';
import { dayKey, localMinutes, startOfDay } from '../core/time.js';
import { rankAdoptBots, readBotAdoptInfos, readBotWorkingDirs, readBotmuxSessions, type BotAdoptInfo } from '../scan/botmux.js';
import { cleanScreen } from '../scan/herdr.js';
import { currentBranch, discoverGitRepos, isAncestor, listCommits, repoToplevel, resolveMainRepo, scanRepo, type DiscoverReposResult } from '../scan/git.js';
import { branchView, cardForAgent, cardForCommit, detachedViews } from './link.js';
import { pickQuip } from './quip.js';
import {
  CARD_STATUSES,
  HERDR_KIND_TO_BOTMUX_CLI,
  type AgentStatus,
  type AgentView,
  type Attention,
  type BotmuxSessionRaw,
  type Card,
  type CardStatus,
  type DeckEvent,
  type DeckSnapshot,
  type Engine,
  type EngineDeps,
  type HerdrAgentRaw,
  type NewDeckEvent,
  type RepoScan,
  type TickResult,
} from '../types.js';

const STATE_VERSION = 1;
const TOPLEVEL_TTL = 5 * 60_000;
const BRANCH_TTL = 30_000;
const BOTS_TTL = 60_000;
const BOTMUX_EVERY = 3;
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

const SHELL_TITLE = /^[\w.-]+@[\w.-]+(:\s|\s)/;

/** Terminal titles are often shell prompts or `topic | project`; show something meaningful instead. */
export function displayTitle(
  raw: string | undefined,
  ctx: { name?: string; tab?: string; cwd?: string; repo?: string; workspace?: string; kind: string },
): string {
  let title = (raw ?? '').trim();
  if (title && (SHELL_TITLE.test(title) || title === ctx.cwd)) title = '';
  const m = /^(.*\S)\s+\|\s+([^|]+?)\s*$/.exec(title);
  if (m) {
    const known = [ctx.repo, ctx.cwd].filter((x): x is string => !!x).map(x => basename(x));
    if (ctx.workspace) known.push(ctx.workspace);
    if (known.includes(m[2])) title = m[1];
  }
  return title || ctx.name || ctx.tab || ctx.kind;
}

const FRESH_BOTMUX_MS = 24 * 3_600_000;

/** Keep working sessions and ones with activity in the last 24h. */
export function botmuxSessionVisible(s: BotmuxSessionRaw, t: number): boolean {
  if (s.turn !== 'idle') return true;
  if (s.lastActivityAt === undefined && s.taskAt === undefined) return true; // age unknown: don't hide
  return t - Math.max(s.lastActivityAt ?? 0, s.taskAt ?? 0) <= FRESH_BOTMUX_MS;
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
  const { store, exec, herdr } = deps;
  const now = () => (deps.now ? deps.now() : Date.now());
  const state = loadState(deps.statePath);

  let tickNo = 0;
  let last: DeckSnapshot | undefined;
  let lastJson = '';
  let inflight: Promise<TickResult> | undefined;
  let lastBotmuxError = false;
  let herdrViews: AgentView[] = [];
  let botmuxViews: AgentView[] = [];
  let scans = new Map<string, RepoScan>();
  // Before the first git scan finishes, assume master/main is the shared default branch.
  const defaultBranchOf = (repo?: string, branch?: string): string | undefined =>
    (repo ? scans.get(repo)?.defaultBranch : undefined) ?? (branch === 'main' || branch === 'master' ? branch : undefined);
  const toplevels = new Map<string, Timed<string | undefined>>();
  const branches = new Map<string, Timed<string | undefined>>();
  const dirExpansions = new Map<string, Timed<DiscoverReposResult | undefined>>();
  const seqs = new Map<string, number>();
  /** Agent statuses as persisted before this tick; the auto-move rule needs the transition, not the level. */
  let prevStatus = new Map<string, string>();
  let botsCache: Timed<{ infos: BotAdoptInfo[]; dirs: string[] }> | undefined;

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

  function bots() {
    if (!deps.botsJsonPath) return { infos: [] as BotAdoptInfo[], dirs: [] as string[] };
    if (!botsCache || now() - botsCache.at > BOTS_TTL) {
      botsCache = {
        value: { infos: readBotAdoptInfos(deps.botsJsonPath), dirs: readBotWorkingDirs(deps.botsJsonPath) },
        at: now(),
      };
    }
    return botsCache.value;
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

  async function herdrView(
    a: HerdrAgentRaw,
    ws: Map<string, string>,
    tabs: Map<string, { label: string; paneCount?: number }>,
    cards: Card[],
    botInfos: BotAdoptInfo[],
  ): Promise<AgentView> {
    const key = `herdr:${a.paneId}`;
    const { repo, branch } = await locate(a.cwd);
    const workspace = ws.get(a.workspaceId);
    const tabInfo = tabs.get(a.tabId);
    const tab = tabInfo?.label;
    const label = agentLabel(a.kind, workspace, tab, repo);
    const st = touchStatus(key, a.status, label, state.herdrBaselined, repo, branch);
    if (a.stateSeq !== undefined) seqs.set(key, a.stateSeq);
    else seqs.delete(key);
    const botCli = HERDR_KIND_TO_BOTMUX_CLI[a.kind] ?? a.kind;
    const botNames = rankAdoptBots(botInfos, botCli, { cwd: a.cwd, repo, workspace });
    return {
      key,
      source: 'herdr',
      cli: a.kind,
      name: a.name,
      title: displayTitle(a.title, { name: a.name, tab, cwd: a.cwd, repo, workspace, kind: a.kind }),
      status: a.status,
      statusSince: st.since,
      cwd: a.cwd,
      repo,
      branch,
      workspace,
      tab,
      ...(a.tabId ? { tabId: a.tabId } : {}),
      ...(tabInfo?.paneCount !== undefined ? { tabSinglePane: tabInfo.paneCount === 1 } : {}),
      paneId: a.paneId,
      focused: a.focused,
      card: cardForAgent(cards, key, repo, branch, defaultBranchOf(repo, branch))?.id,
      adoptHint: botNames?.length ? { bots: botNames, command: `/adopt ${a.paneId}` } : undefined,
    };
  }

  async function botmuxView(s: BotmuxSessionRaw, cards: Card[]): Promise<AgentView> {
    const key = `botmux:${s.sessionId}`;
    const { repo, branch } = await locate(s.workingDirectory);
    const status: AgentStatus = s.turn === 'working' ? 'working' : 'idle';
    const summary = s.taskSummary ? truncate(oneLine(s.taskSummary), 60) : '';
    const title = summary || `${s.botName ?? 'botmux'} 话题`;
    const st = touchStatus(key, status, `${s.cli ?? 'botmux'} · ${title}`, state.botmuxBaselined, repo, branch);
    return {
      key,
      source: 'botmux',
      cli: s.cli ?? 'botmux',
      title,
      status,
      statusSince: st.since,
      cwd: s.workingDirectory,
      repo,
      branch,
      card: cardForAgent(cards, key, repo, branch, defaultBranchOf(repo, branch))?.id,
      feishuUrl: s.threadUrl ?? s.chatUrl,
      botName: s.botName,
    };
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

  async function herdrEvents(views: AgentView[], out: NewDeckEvent[], budget: { reads: number }, bumpTurn: (k: string) => void) {
    const baseline = !state.herdrBaselined;
    const seen = new Set(views.map(v => v.key));
    const graceKeys = new Set<string>();
    const markSeq = new Map<string, number>();
    if (!baseline) {
      for (const v of views) {
        const prev = state.agents[v.key];
        const label = agentLabel(v.cli, v.workspace, v.tab, v.repo);
        const seq = seqs.get(v.key);
        const data = seq !== undefined ? { seq } : undefined;
        const turned = prev?.status === 'working' && (v.status === 'idle' || v.status === 'done');
        const blocked = !!prev && prev.status !== 'blocked' && v.status === 'blocked';
        if ((turned || blocked) && seq !== undefined && prev?.lastSeq === seq) continue;
        if ((turned || blocked) && journaled(v.key, turned ? 'agent.turn' : 'agent.blocked', seq, now())) {
          if (turned) bumpTurn(v.key);
          markSeq.set(v.key, seq!);
          continue;
        }
        if (turned || blocked) if (seq !== undefined) markSeq.set(v.key, seq);
        if (!prev) {
          out.push(agentEvent(v, { kind: 'agent.started', source: 'herdr', text: `${label} 上线：${v.title}` }));
        } else if (turned) {
          const detail = await screen(v.paneId, budget);
          out.push(
            agentEvent(v, {
              kind: 'agent.turn',
              source: 'herdr',
              text: truncate(oneLine(`${label} 完成一轮：${v.title}`), 500),
              detail,
              tags: inferTags(v.title),
              data,
            }),
          );
          bumpTurn(v.key);
        } else if (blocked) {
          const detail = await screen(v.paneId, budget);
          out.push(
            agentEvent(v, {
              kind: 'agent.blocked',
              source: 'herdr',
              text: truncate(oneLine(`${label} 卡住了：${v.title}`), 500),
              detail,
              tags: ['blocked'],
              data,
            }),
          );
        }
      }
      for (const [key, prev] of Object.entries(state.agents)) {
        if (!key.startsWith('herdr:')) continue;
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
          source: 'herdr',
          agent: key,
          agentLabel: prev.label,
          repo: prev.repo,
          branch: prev.branch,
          text: `${prev.label} 已退出`,
        });
      }
    }
    replaceAgents('herdr:', views, graceKeys, markSeq);
    state.herdrBaselined = true;
  }

  function botmuxEvents(views: AgentView[], summaries: Map<string, string>, out: NewDeckEvent[], bumpTurn: (k: string) => void) {
    if (state.botmuxBaselined) {
      for (const v of views) {
        const prev = state.agents[v.key];
        if (prev?.status === 'working' && v.status === 'idle') {
          const summary = summaries.get(v.key);
          out.push(
            agentEvent(v, {
              kind: 'session.turn',
              source: 'botmux',
              text: summary ? `${v.botName ?? v.cli} 完成一轮：${summary}` : `${v.title}完成一轮`,
              data: { url: v.feishuUrl },
            }),
          );
          bumpTurn(v.key);
        }
      }
    }
    replaceAgents('botmux:', views);
    state.botmuxBaselined = true;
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
        seq: seqs.get(v.key),
        lastSeq: markSeq.get(v.key) ?? prev?.lastSeq,
      };
    }
  }

  async function screen(paneId: string | undefined, budget: { reads: number }): Promise<string | undefined> {
    if (!herdr || !paneId || budget.reads <= 0) return undefined;
    budget.reads--;
    try {
      return cleanScreen(await herdr.readScreen(paneId, 60)) || undefined;
    } catch {
      return undefined;
    }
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
    const health: DeckSnapshot['health'] = { herdr: 'absent', botmux: 'absent', git: 'absent', errors };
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

    const { infos: botInfos, dirs: botDirs } = bots();

    if (opts.git === true) {
      dirExpansions.clear();
      toplevels.clear();
      branches.clear();
    }

    // herdr
    let herdrOk = false;
    if (herdr) {
      try {
        const agents = await herdr.listAgents();
        const [workspaces, tabs] = await Promise.all([
          herdr.listWorkspaces().catch(() => []),
          Promise.all([...new Set(agents.map(a => a.workspaceId))].map(id => herdr.listTabs(id).catch(() => []))),
        ]);
        const ws = new Map(workspaces.map(w => [w.id, w.label]));
        const tabMap = new Map(tabs.flat().map(x => [x.id, { label: x.label, paneCount: x.paneCount }]));
        herdrViews = [];
        for (const a of agents) herdrViews.push(await herdrView(a, ws, tabMap, cards, botInfos));
        herdrOk = true;
        health.herdr = 'ok';
      } catch (err) {
        health.herdr = 'error';
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // botmux
    let sessionsRaw: BotmuxSessionRaw[] = [];
    if (deps.botmuxBin) {
      health.botmux = 'ok';
      if (tickNo % BOTMUX_EVERY === 0) {
        try {
          sessionsRaw = await readBotmuxSessions(exec, deps.botmuxBin);
          botmuxViews = [];
          sessionsRaw = sessionsRaw.filter(s => botmuxSessionVisible(s, now()));
          const summaries = new Map<string, string>();
          for (const s of sessionsRaw) {
            botmuxViews.push(await botmuxView(s, cards));
            if (s.taskSummary) summaries.set(`botmux:${s.sessionId}`, truncate(oneLine(s.taskSummary), 60));
          }
          botmuxEvents(botmuxViews, summaries, pending, bumpTurn);
        } catch (err) {
          health.botmux = 'error';
          errors.push(err instanceof Error ? err.message : String(err));
          lastBotmuxError = true;
        }
        if (health.botmux === 'ok') lastBotmuxError = false;
      } else if (lastBotmuxError) health.botmux = 'error';
    }

    if (herdrOk) await herdrEvents(herdrViews, pending, budget, bumpTurn);

    const agentViews = [...herdrViews, ...botmuxViews];
    const summaries = loadAgentSummaries(dirname(dirname(deps.statePath)));
    for (const v of agentViews) {
      v.lastTurnAt = state.agents[v.key]?.lastTurnAt;
      v.turnsToday = state.turns.counts[v.key] ?? 0;
      if (summaries[v.key]) v.summary = summaries[v.key];
    }

    // repos + git
    const doGit = opts.git === true || tickNo === 0 || tickNo % GIT_EVERY === 0;
    if (doGit) {
      const { repos: repoPaths, errors: dirErrors } = await repoSet(config, cards, agentViews, botDirs);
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
    if (herdrOk || health.botmux === 'ok') {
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
    tickNo++;
    try {
      writeFileAtomic(deps.statePath, JSON.stringify(state));
    } catch (err) {
      snapshot.health.errors.push(`保存状态失败：${err instanceof Error ? err.message : String(err)}`);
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
    botDirs: string[],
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
      const dirs = [...agents.map(a => a.cwd), ...botDirs].filter((d): d is string => !!d);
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

    const blocked = agentViews.filter(a => a.status === 'blocked');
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
      cards,
      agents: agentViews,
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
    const out: Attention[] = [];
    const labelOf = (a: AgentView) => state.agents[a.key]?.label ?? agentLabel(a.cli, a.workspace, a.tab, a.repo);

    for (const a of c.agentViews) {
      if (a.status === 'blocked') {
        out.push({ id: `blocked:${a.key}`, kind: 'agent-blocked', severity: 'high', title: `${labelOf(a)} 卡住了，等你确认`, detail: a.title, card: a.card, agent: a.key, repo: a.repo, branch: a.branch, since: a.statusSince });
      } else if (a.status === 'done' && a.source === 'herdr') {
        out.push({ id: `done:${a.key}`, kind: 'agent-done', severity: 'medium', title: `${labelOf(a)} 完成了一轮，等你查看`, detail: a.title, card: a.card, agent: a.key, repo: a.repo, branch: a.branch, since: a.statusSince });
      }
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

    const loose = recent.filter(e => e.kind === 'agent.turn' && e.ts >= todayStart && !cardForAgent(cards, e.agent ?? '', e.repo, e.branch, defaultBranchOf(e.repo, e.branch)) && !(e.card && cards.some(x => x.id === e.card)));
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
  };
}
