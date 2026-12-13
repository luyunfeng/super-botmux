// Shared contract of the deck plugin. Every module imports its cross-module
// types from here. Change this file only together with every consumer.

// ─── Cards ──────────────────────────────────────────────────────────────────

export type CardStatus = 'inbox' | 'todo' | 'doing' | 'review' | 'done' | 'dropped';
export const CARD_STATUSES: readonly CardStatus[] = ['inbox', 'todo', 'doing', 'review', 'done', 'dropped'];
/** Columns shown on the board, left to right. `dropped` is hidden. */
export const BOARD_COLUMNS: readonly CardStatus[] = ['inbox', 'todo', 'doing', 'review', 'done'];
export const STATUS_LABEL: Record<CardStatus, string> = {
  inbox: '收集箱',
  todo: '待办',
  doing: '进行中',
  review: '等我验收',
  done: '已完成',
  dropped: '已放弃',
};

export type CardKind = 'feat' | 'fix' | 'chore' | 'research' | 'ops' | 'other';
export const CARD_KINDS: readonly CardKind[] = ['feat', 'fix', 'chore', 'research', 'ops', 'other'];
export const KIND_LABEL: Record<CardKind, string> = {
  feat: '功能',
  fix: '修复',
  chore: '杂项',
  research: '调研',
  ops: '运维',
  other: '其他',
};

/** One unit of intent. Stored as `cards/<id>.md`: frontmatter + Markdown body. */
export interface Card {
  /** `T-0042`. Lookups also accept `T-42`, `t42` and `42`. */
  id: string;
  title: string;
  status: CardStatus;
  kind: CardKind;
  /** Absolute path of the git top level this card works in. */
  repo?: string;
  branch?: string;
  /** Absolute worktree path when the card has its own worktree. */
  worktree?: string;
  /** Agent keys bound to this card, e.g. `herdr:w1:p2Z`, `botmux:<sessionId>`. */
  agents: string[];
  links: string[];
  tags: string[];
  /** `YYYY-MM-DD`. */
  due?: string;
  /** What was achieved. Filled when the card reaches review or done. */
  outcome?: string;
  /** ISO 8601 timestamps. */
  created: string;
  updated: string;
  doneAt?: string;
  /** Free Markdown notes after the frontmatter. */
  body: string;
}

export interface NewCard {
  title: string;
  status?: CardStatus;
  kind?: CardKind;
  repo?: string;
  branch?: string;
  worktree?: string;
  due?: string;
  body?: string;
  tags?: string[];
  links?: string[];
  agents?: string[];
  outcome?: string;
}

/** `null` clears an optional field. */
export interface CardPatch {
  title?: string;
  status?: CardStatus;
  kind?: CardKind;
  repo?: string | null;
  branch?: string | null;
  worktree?: string | null;
  due?: string | null;
  outcome?: string | null;
  body?: string;
  tags?: string[];
  links?: string[];
  agents?: string[];
}

// ─── Journal ────────────────────────────────────────────────────────────────

export type EventSource = string;

export type EventKind =
  | 'card.created'
  | 'card.moved'
  | 'card.updated'
  | 'card.linked'
  | 'note'
  | 'report'
  | 'question'
  | `${string}.item`
  | 'agent.turn'
  | 'agent.blocked'
  | 'agent.started'
  | 'agent.exited'
  | 'session.turn'
  | 'commit'
  | 'branch.created'
  | 'branch.merged'
  | 'branch.deleted'
  | 'remote.prompt'
  | 'remote.keys'
  | 'dispatch'
  | 'recap';

/** One line of `journal/<YYYY-MM-DD>.jsonl` (day in the configured time zone). */
export interface DeckEvent {
  /** Sortable unique id: base36 time + random suffix. */
  id: string;
  /** Epoch milliseconds. */
  ts: number;
  kind: EventKind;
  source: EventSource;
  card?: string;
  repo?: string;
  branch?: string;
  /** Agent key, e.g. `herdr:w1:p2Z`. */
  agent?: string;
  /** Human label, e.g. `claude · finance-ai-hub/主干开发`. */
  agentLabel?: string;
  /** One line, at most 500 characters. */
  text: string;
  /** Optional longer text, at most 4000 characters (screen excerpt, notes). */
  detail?: string;
  /** Lower-case tags: fix, feat, refactor, docs, test, chore, decision, question, blocked, done. */
  tags?: string[];
  data?: Record<string, unknown>;
}

export type NewDeckEvent = Omit<DeckEvent, 'id' | 'ts'> & { ts?: number };

export interface EventQuery {
  source?: string;
  since?: number;
  until?: number;
  card?: string;
  kinds?: EventKind[];
  agent?: string;
  repo?: string;
  /** Case-insensitive substring match on text and detail. */
  q?: string;
  /** Default 200. */
  limit?: number;
}

export interface Actor {
  source: EventSource;
  agent?: string;
  agentLabel?: string;
}

/** File-backed ledger. Synchronous on purpose: every call is a few small files. */
export interface Store {
  readonly home: string;
  listCards(filter?: { status?: CardStatus[] }): Card[];
  getCard(id: string): Card | undefined;
  /** Allocates the next id atomically, writes the file, appends `card.created`. */
  createCard(input: NewCard, actor: Actor): Card;
  /**
   * Appends `card.moved` when status changes, otherwise `card.updated`. Throws on unknown id.
   * Read-modify-write runs under a cross-process lock. With `ifStatus`, the update applies only
   * when the card's current status is listed; otherwise the current card is returned unchanged.
   */
  updateCard(id: string, patch: CardPatch, actor: Actor, note?: string, opts?: { ifStatus?: CardStatus[] }): Card;
  appendEvent(event: NewDeckEvent): DeckEvent;
  /** Newest first. */
  queryEvents(query: EventQuery): DeckEvent[];
  /** Largest mtime (ms) in the cards directory; 0 when empty. Used for change detection. */
  cardsVersion(): number;
}

// ─── Config ─────────────────────────────────────────────────────────────────

export type Tone = 'snark' | 'plain';

export type AssistantCli = string;
export const ASSISTANT_CLIS = ['agy', 'doubao', 'claude', 'codex', 'off'] as const;
export type AssistantEffort = string;
export const ASSISTANT_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface EngineConfig {
  enabled?: boolean;
  cli: AssistantCli;
  model?: string;
  effort?: AssistantEffort;
}

export interface FeishuEngineConfig extends EngineConfig {
  /** Lark user profile for reading messages and documents. Sending uses notify.larkProfile. */
  profile?: string;
  bot?: string;
  env_id?: 'vm';
}

export type BotRoleTier = 'hub' | 'project' | 'free' | 'ops' | 'legacy';

export interface BotRoleNote {
  role: string;
  tier: BotRoleTier;
  summary: string;
  dirNote?: string;
  updatedAt: number;
}

export interface BaseOverview {
  enabled: boolean;
  baseToken: string;
  url: string;
  focusViewUrl: string;
  dashboardId: string;
}

/** `~/deck/config.json`. Every field has a default; see core/config.ts. */
export interface DeckConfig {
  baseOverview?: BaseOverview;
  entries?: string[];
  allowPersonalTools?: boolean;
  assistantName?: string;
  projectRoutes?: Array<{ match: string; repo: string; branch?: string; test?: string[] }>;
  docRules?: Array<{ tag: string; keywords: string[] }>;
  /** Explicitly tracked repo roots or parent watch directories (absolute). */
  repos: string[];
  ignoreRepos: string[];
  /** Also track repos found under Herdr/botmux working directories and bots.json defaults. */
  autoDiscoverRepos: boolean;
  /** A branch with no commit for this many days is stale. Default 5. */
  staleDays: number;
  /** IANA time zone for day boundaries. Default `Asia/Shanghai`. */
  timezone: string;
  /** Default `snark`. */
  tone: Tone;
  assistant?: EngineConfig;
  /** The Doubao route delegates to doujie on its cloud VM. */
  feishuDigest?: FeishuEngineConfig;
  /** Local rg supplies evidence. An isolated CLI drafts the response. */
  preRunner?: EngineConfig;
  /** Feishu sidebar feed-group tag names watched proactively by the personal triage engine (e.g. `['on track']`). */
  feishuWatchTags?: string[];
  /** Division-of-labor metadata keyed by bot larkAppId (single source of truth in ~/deck/config.json). */
  botRoles?: Record<string, BotRoleNote>;
  notify: {
    /** Default false until a profile is configured. */
    enabled: boolean;
    /** lark-cli profile that sends direct messages (bot identity). */
    larkProfile?: string;
    /** Owner open_id under that profile's app. Resolved via `lark-cli auth status` when absent. */
    ownerOpenId?: string;
    /** Default true. */
    onBlocked: boolean;
    /** Seconds an agent must stay blocked before a notification. Default 90. */
    blockedAfterSec: number;
    /** Default false. */
    onTurnDone: boolean;
    /** Push interactive Feishu card when proactive personal triage finds new high-priority/meeting items. Default true. */
    onPersonalTriage?: boolean;
    /** `HH:MM` local time for the daily recap direct message; absent = off. */
    dailyRecapAt?: string;
    /** Optional lightweight LLM model (e.g. `gemini-4-hydrogen-low`) for plain-language summaries; `off` disables it. */
    summaryModel?: string;
    /** Ranges like `12:00-14:00`, `22:00-08:00`. */
    quietHours: string[];
  };
  web: {
    /** Default 127.0.0.1. */
    bind: string;
    /** Default 9388. Must match the plugin service descriptor. */
    port: number;
    /** Optional URL reachable from other devices; used for Feishu buttons. */
    publicUrl?: string;
  };
}

// ─── Process execution ──────────────────────────────────────────────────────

export interface ExecResult {
  /** Process exit code; -1 when the process could not start or timed out. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
}

/** Never throws. Every external command (git, herdr, botmux, lark-cli) goes through this. */
export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

// ─── Who is calling (CLI / MCP) ─────────────────────────────────────────────

export interface AgentContext {
  cwd: string;
  /** Git top level of cwd. */
  repo?: string;
  branch?: string;
  /** The repo's default branch; cards are never matched by this branch name alone. */
  defaultBranch?: string;
  /** Agent key when running inside an agent (Herdr pane or botmux session). */
  agent?: string;
  agentLabel?: string;
  /** claude | codex | agy | doubao | ... when detectable. */
  cli?: string;
  /** True inside an AI agent; agents cannot mark cards done (they move them to review). */
  isAgent: boolean;
}

// ─── Herdr ──────────────────────────────────────────────────────────────────

export type AgentStatus = 'working' | 'needs_you' | 'blocked' | 'idle' | 'done' | 'unknown' | 'exited';

export function needsUser(status: string): boolean {
  return status === 'blocked' || status === 'needs_you';
}

export interface HerdrAgentRaw {
  paneId: string;
  tabId: string;
  workspaceId: string;
  /** Agent kind reported by Herdr: claude, codex, agy, ... */
  kind: string;
  /** Live agent name when set (`fin-coder`). */
  name?: string;
  status: AgentStatus;
  cwd?: string;
  /** Terminal title without the spinner glyph. */
  title?: string;
  focused?: boolean;
  /** Herdr `state_change_seq`: increases on every status change; stable across deck restarts. */
  stateSeq?: number;
}

export interface HerdrWorkspaceRaw {
  id: string;
  label: string;
}

export interface HerdrTabRaw {
  id: string;
  workspaceId: string;
  label: string;
  paneCount?: number;
}

/** Thin wrapper over the `herdr` CLI. Methods throw `Error` with a short message on failure. */
export interface HerdrClient {
  available(): Promise<boolean>;
  listAgents(): Promise<HerdrAgentRaw[]>;
  listWorkspaces(): Promise<HerdrWorkspaceRaw[]>;
  listTabs(workspaceId?: string): Promise<HerdrTabRaw[]>;
  /** Plain text of the recent screen, last `lines` lines (default 40). */
  readScreen(paneId: string, lines?: number): Promise<string>;
  /** Submits text plus Enter. Does not wait for the turn. */
  prompt(target: string, text: string): Promise<void>;
  sendKeys(target: string, keys: string[]): Promise<void>;
  focus(target: string): Promise<void>;
  createTab(opts: { workspaceId?: string; cwd: string; label?: string }): Promise<{ tabId: string; paneId: string }>;
  startAgent(opts: { name: string; kind: string; paneId: string; timeoutMs?: number }): Promise<void>;
  renameAgent?(target: string, name: string): Promise<void>;
  renamePane?(paneId: string, label: string): Promise<void>;
  renameTab?(tabId: string, label: string): Promise<void>;
  closeTab?(tabId: string): Promise<void>;
}

/** Herdr agent kind → botmux cliId, for `/adopt` hints. Unknown kinds map to themselves. */
export const HERDR_KIND_TO_BOTMUX_CLI: Record<string, string> = {
  claude: 'claude-code',
  codex: 'codex',
  agy: 'antigravity',
  gemini: 'gemini',
  cursor: 'cursor',
  opencode: 'opencode',
  copilot: 'copilot',
  kimi: 'kimi',
  qwen: 'qwen',
  grok: 'grok',
  pi: 'pi',
};

// ─── botmux ─────────────────────────────────────────────────────────────────

/** One session from `botmux observe --active` (fields we use). */
export interface BotmuxSessionRaw {
  sessionId: string;
  larkAppId: string;
  botName?: string;
  chatId?: string;
  chatType?: string;
  threadUrl?: string;
  chatUrl?: string;
  cli?: string;
  backendType?: string;
  adopted?: boolean;
  adoptedPane?: string;
  threadId?: string;
  liveness?: string;
  /** `working` | `idle` | ... as reported. */
  turn?: string;
  closed?: boolean;
  lastActivityAt?: number;
  workingDirectory?: string;
  /** Latest task summary from `observe --include-task` (topic title). */
  taskSummary?: string;
  taskKind?: string;
  taskAt?: number;
}

// ─── git ────────────────────────────────────────────────────────────────────

export interface BranchRaw {
  name: string;
  head: string;
  subject: string;
  /** Epoch ms of the head commit. */
  lastCommitAt: number;
  author?: string;
  upstream?: string;
  upstreamGone?: boolean;
  /** Commits on this branch not on the default branch. */
  ahead: number;
  /** Commits on the default branch not on this branch. */
  behind: number;
  /** Fully merged into the default branch. */
  merged: boolean;
  isDefault: boolean;
}

export interface WorktreeRaw {
  path: string;
  branch?: string;
  head: string;
  detached: boolean;
  prunable: boolean;
  /** Count of changed tracked + untracked files; undefined when not checked. */
  dirty?: number;
  dirtyAt?: number;
  cleanup?: 'A' | 'B' | 'C';
  isMain: boolean;
}

export interface RepoScan {
  path: string;
  name: string;
  defaultBranch: string;
  branches: BranchRaw[];
  worktrees: WorktreeRaw[];
  error?: string;
}

export interface CommitRaw {
  sha: string;
  /** Epoch ms. */
  at: number;
  author: string;
  subject: string;
}

// ─── Snapshot (what the web page and Feishu cards render) ───────────────────

export interface AgentSummary {
  /** Short plain-language title (<=10 Chinese chars recommended). */
  title: string;
  /** One-sentence current status in plain language. */
  brief: string;
  /** Recent work items from the last few turns (shown on hover / detail). */
  history: string[];
  /** What input or decision is needed from the user right now, if any. */
  nextInput?: string;
  /** Epoch ms when the summary was generated or edited. */
  updatedAt: number;
  /** True when the user manually edited the title. */
  manual?: boolean;
}

export interface AgentView {
  /** `herdr:<paneId>` or `botmux:<sessionId>`. */
  key: string;
  source: string;
  seq?: number;
  responseHash?: string;
  updatedAt?: number;
  parentKey?: string;
  workerCount?: number;
  decision?: boolean;
  adopted?: boolean;
  adoptedPane?: string;
  chatId?: string;
  threadId?: string;
  itemId?: string;
  sourceLabel?: string;
  capabilities?: import('./adapters/types.js').EntryAdapter['capabilities'];
  /** Execution host reported by Orca. */
  hostId?: string;
  lastAsked?: string;
  lastSaid?: string;
  /** claude | codex | agy | doubao | ... */
  cli: string;
  name?: string;
  title: string;
  status: AgentStatus;
  /** Epoch ms when the deck first saw the current status. */
  statusSince?: number;
  cwd?: string;
  repo?: string;
  branch?: string;
  workspace?: string;
  tab?: string;
  tabId?: string;
  tabSinglePane?: boolean;
  paneId?: string;
  focused?: boolean;
  card?: string;
  feishuUrl?: string;
  botName?: string;
  /** Present when some configured botmux bot can `/adopt` this pane. */
  adoptHint?: { bots: string[]; command: string; cli?: string };
  lastTurnAt?: number;
  /** Agent turns recorded today. */
  turnsToday?: number;
  /** Cached plain-language summary generated on demand or edited by the user. */
  summary?: AgentSummary;
}

export type BranchFlag =
  | 'stale'
  | 'orphan'
  | 'merged'
  | 'done-unmerged'
  | 'dirty'
  | 'detached'
  | 'gone-upstream'
  | 'prunable';

export interface BranchView {
  repo: string;
  repoName: string;
  name: string;
  isDefault: boolean;
  head: string;
  subject: string;
  lastCommitAt: number;
  author?: string;
  ahead: number;
  behind: number;
  merged: boolean;
  upstream?: string;
  worktree?: string;
  dirty?: number;
  dirtyAt?: number;
  cleanup?: 'A' | 'B' | 'C';
  card?: string;
  agents: string[];
  flags: BranchFlag[];
  /** Copyable shell command that resolves the main flag, when safe to suggest. */
  suggestion?: string;
}

export type AttentionKind =
  | `${string}-item`
  | 'office' | 'dirty'
  | 'agent-blocked'
  | 'agent-done'
  | 'question'
  | 'card-review'
  | 'card-due'
  | 'branch-done-unmerged'
  | 'unfiled-activity';

export interface Attention {
  /** Stable across ticks for the same underlying item. */
  id: string;
  kind: AttentionKind;
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail?: string;
  card?: string;
  agent?: string;
  repo?: string;
  branch?: string;
  since?: number;
}

export interface RepoView {
  path: string;
  name: string;
  defaultBranch: string;
  error?: string;
}

export type HealthState = 'ok' | 'error' | 'absent' | 'partial' | 'pending';
export interface DeckSnapshot {
  attentionInbox?: import('./core/attention-inbox.js').InboxItem[];
  errors?: string[];
  entryLabels?: Record<string, string>;
  dispatchKinds?: Record<string, readonly string[]>;
  dispatchEntries?: string[];
  items?: EntryItem[];
  /** Compatibility with Deck's original Orca-only snapshot. */
  orcaItems?: OrcaItem[];
  at: number;
  cards: Card[];
  agents: AgentView[];
  branches: BranchView[];
  repos: RepoView[];
  attention: Attention[];
  counts: Record<CardStatus, number>;
  quip: string;
  health: Record<string, HealthState>;
}

// ─── Engine ─────────────────────────────────────────────────────────────────

export interface EntryItem {
  source?: string;
  id: string;
  bot: string;
  title: string;
  status: string;
}

export type OrcaItem = EntryItem;

export interface OrcaClient extends Pick<HerdrClient, 'readScreen' | 'prompt'> {
  scanWorkspaces(): Promise<{ agents: AgentView[]; localDirs: string[] }>;
  listItems(): Promise<OrcaItem[]>;
  createWorktree(repo: string, name: string, branch: string): Promise<{ path: string; branch: string }>;
  launch(cwd: string, kind: string, prompt: string): Promise<string | undefined>;
}

export interface EngineDeps {
  registry?: import('./adapters/registry.js').EntryRegistry;
  store: Store;
  config: () => DeckConfig;
  exec: Exec;
  /** Persisted scan state (JSON). */
  statePath: string;
  now?: () => number;
}

export interface TickResult {
  snapshot: DeckSnapshot;
  /** Events appended during this tick (already in the journal). */
  newEvents: DeckEvent[];
  /** True when the snapshot differs from the previous one in anything visible. */
  changed: boolean;
}

export interface Engine {
  refreshInbox?(): DeckSnapshot | undefined;
  requestPreRun?(officeId: string): 'started' | 'running' | 'busy' | undefined;
  /** `git: true` forces a git scan this tick; otherwise git runs every few ticks. */
  tick(opts?: { git?: boolean }): Promise<TickResult>;
  current(): DeckSnapshot | undefined;
}

// ─── Recap ──────────────────────────────────────────────────────────────────

export type RecapRangeName = 'today' | 'yesterday' | '7d';

export interface RecapRange {
  name: RecapRangeName;
  from: number;
  to: number;
  label: string;
}

export interface Recap {
  range: RecapRange;
  doneCards: { id: string; title: string; kind: CardKind; outcome?: string; repo?: string; branch?: string }[];
  /** Bullet lines describing fixes (done fix cards, fix reports, fix commits). */
  fixes: string[];
  features: string[];
  commitsByRepo: { repo: string; name: string; count: number; branches: string[]; subjects: string[] }[];
  agentTurns: { agent: string; label: string; turns: number; lastTitle?: string }[];
  unfiled: { agent?: string; label?: string; repo?: string; branch?: string; count: number; sample: string }[];
  branchIssues: { repo: string; repoName: string; branch: string; flags: BranchFlag[] }[];
  quip: string;
  markdown: string;
}

export interface RecapInput {
  events: DeckEvent[];
  cards: Card[];
  branches?: BranchView[];
  range: RecapRange;
  tz: string;
  tone: Tone;
}

// ─── botmux plugin protocol (subset we use) ─────────────────────────────────

export interface PluginPrivileges {
  canOperate?: boolean;
  canTalk?: boolean;
}

export interface PluginCommandRequest {
  schemaVersion: 1;
  eventId?: string | null;
  larkAppId: string;
  command: string;
  args: string;
  chat?: { chatId?: string; chatType?: string; anchor?: string };
  sender?: { openId?: string; unionId?: string };
  privileges?: PluginPrivileges;
  locale?: string;
}

export interface PluginCommandResponse {
  schemaVersion: 1;
  reply?: { text: string } | { card: Record<string, unknown> };
}

export interface PluginCardActionRequest {
  schemaVersion: 1;
  eventId: string | null;
  larkAppId: string;
  operator: { open_id?: string; union_id?: string } & Record<string, unknown>;
  context: { open_message_id?: string; open_chat_id?: string } & Record<string, unknown>;
  actionName: string;
  action: {
    name: string | null;
    value: Record<string, unknown>;
    option: unknown;
    formValue: Record<string, unknown>;
  };
  privileges?: PluginPrivileges;
}

export interface PluginCardActionResponse {
  schemaVersion: 1;
  ack?: {
    toast?: { type: 'success' | 'info' | 'warning' | 'error'; content: string };
    card?: Record<string, unknown>;
  };
}

export interface FeishuHandlers {
  handleCommand(req: PluginCommandRequest): Promise<PluginCommandResponse>;
  handleCardAction(req: PluginCardActionRequest): Promise<PluginCardActionResponse>;
}

export interface FeishuDeps {
  registry?: import('./adapters/registry.js').EntryRegistry;
  dispatch?: (card: string, kind: string, backend?: string) => Promise<{ok: boolean; message: string}>;
  store: Store;
  engine: Engine;
  config: () => DeckConfig;
  /** Web page URL with token for "open web" buttons; undefined when not reachable. */
  webUrl?: () => string | undefined;
  /** Optional trigger to run a background personal Feishu + Doubao Pro triage and push the updated card. */
  triggerPersonalTriage?: () => void;
  /** Optional provider of tracked repository paths for read-only `.memory/` discovery. */
  repoPaths?: () => string[];
  now?: () => number;
}

export interface Notifier {
  /** Called after every engine tick. Never throws. */
  onTick(result: TickResult): Promise<void>;
  onOfficeTick?(result: TickResult): Promise<void>;
  /** Push an interactive storyline & personal-action card after triage (deduped unless force=true). Never throws. */
  notifyPersonalTriage?(opts?: { force?: boolean }): Promise<boolean>;
}

export interface NotifierDeps {
  registry?: import('./adapters/registry.js').EntryRegistry;
  exec: Exec;
  config: () => DeckConfig;
  store: Store;
  /** Persisted dedupe state (JSON). */
  statePath: string;
  now?: () => number;
  webUrl?: () => string | undefined;

}

// ─── Board Markdown (AI-readable snapshot) ──────────────────────────────────

export interface BoardInput {
  items?: EntryItem[];
  /** Compatibility with Deck's original Orca-only snapshot. */
  orcaItems?: OrcaItem[];
  at: number;
  cards: Card[];
  attention?: Attention[];
  agents?: AgentView[];
  branches?: BranchView[];
  quip?: string;
  tz: string;
}
