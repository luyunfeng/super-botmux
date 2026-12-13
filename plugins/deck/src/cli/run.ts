// `deck` command implementation. Pure over injected deps so tests need no real HOME or processes.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type {
  Actor, AgentContext, Card, CardStatus, DeckConfig, DeckEvent, Exec, RepoScan, Recap, RecapInput,
  RecapRange, RecapRangeName, Store,
} from '../types.js';
import { CARD_KINDS, CARD_STATUSES, KIND_LABEL, STATUS_LABEL } from '../types.js';
import { renderBoardMarkdown, writeBoardFiles } from '../core/board-md.js';
import { buildBotRoster, renderBotRosterMarkdown, syncBotRosterMarkdown } from '../core/bot-roster.js';
import { loadConfig, updateConfig, setConfigValue } from '../core/config.js';
import { detectContext, findCardForContext } from '../core/context.js';
import { createExec } from '../core/exec.js';
import { canonicalPath, resolveDeckHome, resolvePluginHome, webTokenPath, writeFileAtomic } from '../core/paths.js';
import { createStore } from '../core/store.js';
import { inferTags, oneLine } from '../core/text.js';
import { shortStamp } from '../core/time.js';

export interface CliIo {
  out(s: string): void;
  err(s: string): void;
}

export interface CliDeps {
  env: NodeJS.ProcessEnv;
  cwd: string;
  exec: Exec;
  now: () => number;
  home?: string;
  store?: Store;
  loadRecap?: () => Promise<{
    recapRange: (name: RecapRangeName, now: number, tz: string) => RecapRange;
    buildRecap: (input: RecapInput) => Recap;
  }>;
  loadGit?: () => Promise<{
    scanRepo: (exec: Exec, repoPath: string, opts: { now: number; dirtyCheck?: boolean }) => Promise<RepoScan>;
    discoverGitRepos?: (exec: Exec, dir: string) => Promise<{ repos: string[]; error?: string }>;
  }>;
}

class CliError extends Error {
  constructor(message: string, readonly code = 1) {
    super(message);
  }
}

const USAGE = `用法：deck <命令>
  board                      看板
  context                    当前目录对应的卡片和最近流水
  add <标题> [--kind --status --repo --branch|--here --due --body]
  move <卡片> <状态> [--outcome]    状态：${CARD_STATUSES.join(' ')}
  done <卡片> [--outcome]
  log <文本> [--card] [--tag fix,feat]
  ask <问题> [--card]
  note <卡片> <文本>
  show <卡片>
  ls [--status doing,review]
  link <卡片> (--branch <b> [--repo <dir>] | --agent <key> | --here)
  recap [today|yesterday|7d] [--md]
  branches
  repo add|rm <目录> / repo ls
  config get [key] / config set <key> <value>
  roster [sync <md路径>]      导出或自动同步机器人与目录分工台账
  open                       打印带 token 的 Web 地址
  install [--shim] [--claude-skill] [--force]
大多数命令支持 --json。`;

interface Ctx {
  deps: CliDeps;
  store: Store;
  home: string;
  config(): DeckConfig;
  context(): Promise<AgentContext>;
  actor(): Promise<Actor>;
  out(s: string): void;
  json: boolean;
}

type Handler = (args: string[], c: Ctx) => Promise<void>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Values = Record<string, any>;

function parse(args: string[], options: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>) {
  try {
    const r = parseArgs({ args, options: { json: { type: 'boolean' }, ...options }, allowPositionals: true, strict: true });
    return { values: r.values as Values, positionals: r.positionals };
  } catch (err) {
    throw new CliError(`参数错误：${(err as Error).message}\n${USAGE}`, 2);
  }
}

const tagList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v ? [v] : [])
    .flatMap(x => String(x).split(','))
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);

// Display width: CJK characters take two columns.
function width(s: string): number {
  let w = 0;
  for (const ch of s) w += /[　-鿿＀-￯]/.test(ch) ? 2 : 1;
  return w;
}
const pad = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - width(s)));

function requireText(parts: string[], what: string): string {
  const text = parts.join(' ').trim();
  if (!text) throw new CliError(`缺少${what}。`, 2);
  return text;
}

function requireCard(c: Ctx, raw: string | undefined): Card {
  if (!raw) throw new CliError('缺少卡片号。', 2);
  const card = c.store.getCard(raw);
  if (!card) throw new CliError(`找不到卡片：${raw}`);
  return card;
}

function parseStatus(raw: string | undefined): CardStatus {
  if (!raw || !(CARD_STATUSES as readonly string[]).includes(raw)) {
    throw new CliError(`不认识的状态：${raw ?? '（空）'}。可用：${CARD_STATUSES.join('、')}。`, 2);
  }
  return raw as CardStatus;
}

function cardRow(card: Card): string {
  return `${card.id}  ${pad(`[${STATUS_LABEL[card.status]}]`, 11)}${pad(KIND_LABEL[card.kind], 5)}${card.title}`;
}

function eventRow(ev: DeckEvent, tz: string): string {
  const card = ev.card ? ` ${ev.card}` : '';
  return `${shortStamp(ev.ts, tz)} ${pad(ev.kind, 13)}${card} ${ev.text}`.trimEnd();
}

function printJson(c: Ctx, value: unknown): void {
  c.out(JSON.stringify(value, null, 2));
}

// ─── commands ───────────────────────────────────────────────────────────────

const board: Handler = async (args, c) => {
  parse(args, {});
  const cards = c.store.listCards();
  if (c.json) return printJson(c, { cards });
  c.out(renderBoardMarkdown({ at: c.deps.now(), cards, tz: c.config().timezone }).trimEnd());
};

const context: Handler = async (args, c) => {
  parse(args, {});
  const ctx = await c.context();
  const card = findCardForContext(c.store.listCards(), ctx);
  const events = c.store.queryEvents({
    limit: 10,
    ...(card ? { card: card.id } : ctx.repo ? { repo: ctx.repo } : {}),
  });
  if (c.json) return printJson(c, { context: ctx, card, events });
  const tz = c.config().timezone;
  const lines = [`目录：${ctx.cwd}`];
  if (ctx.repo) lines.push(`仓库：${ctx.repo}`);
  if (ctx.branch) lines.push(`分支：${ctx.branch}`);
  lines.push(ctx.isAgent ? `Agent：${ctx.agentLabel}${ctx.agent ? `（${ctx.agent}）` : ''}` : '身份：用户');
  lines.push(card ? `卡片：${card.id} [${STATUS_LABEL[card.status]}] ${card.title}` : '卡片：没有对应卡片。可用 `deck add <标题> --here` 新建。');
  if (events.length) lines.push('最近流水：', ...events.map(e => '  ' + eventRow(e, tz)));
  c.out(lines.join('\n'));
};

const add: Handler = async (args, c) => {
  const { values, positionals } = parse(args, {
    kind: { type: 'string' }, status: { type: 'string' }, repo: { type: 'string' },
    branch: { type: 'string' }, here: { type: 'boolean' }, due: { type: 'string' }, body: { type: 'string' },
  });
  const title = requireText(positionals, '标题');
  const kind = values.kind ?? 'other';
  if (!(CARD_KINDS as readonly string[]).includes(kind)) {
    throw new CliError(`不认识的类型：${kind}。可用：${CARD_KINDS.join('、')}。`, 2);
  }
  if (values.due && !/^\d{4}-\d{2}-\d{2}$/.test(values.due)) throw new CliError('截止日格式应为 YYYY-MM-DD。', 2);
  let repo: string | undefined = values.repo ? canonicalPath(resolve(c.deps.cwd, values.repo)) : undefined;
  let branch: string | undefined = values.branch;
  let agents: string[] | undefined;
  if (values.here) {
    const ctx = await c.context();
    if (!ctx.repo) throw new CliError('当前目录不在 git 仓库里。');
    repo ??= ctx.repo;
    branch ??= ctx.branch;
    if (ctx.agent) agents = [ctx.agent];
  }
  const card = c.store.createCard(
    { title, kind, status: parseStatus(values.status ?? 'todo'), repo, branch, agents, due: values.due, body: values.body },
    await c.actor(),
  );
  if (c.json) return printJson(c, { card });
  c.out(`已建卡 ${card.id} [${STATUS_LABEL[card.status]}] ${card.title}`);
};

async function moveCard(c: Ctx, rawId: string | undefined, status: CardStatus, outcome: string | undefined): Promise<void> {
  const ctx = await c.context();
  const card = requireCard(c, rawId);
  const toReview = ctx.isAgent && status === 'done';
  const target: CardStatus = toReview ? 'review' : status;
  const updated = c.store.updateCard(card.id, { status: target, ...(outcome ? { outcome } : {}) }, await c.actor());
  if (c.json) return printJson(c, { card: updated, movedToReview: toReview });
  c.out(
    toReview
      ? '已移到「等我验收」，由你确认完成。'
      : `${updated.id} ${STATUS_LABEL[card.status]} → ${STATUS_LABEL[updated.status]}`,
  );
}

const move: Handler = async (args, c) => {
  const { values, positionals } = parse(args, { outcome: { type: 'string' } });
  await moveCard(c, positionals[0], parseStatus(positionals[1]), values.outcome);
};

const done: Handler = async (args, c) => {
  const { values, positionals } = parse(args, { outcome: { type: 'string' } });
  await moveCard(c, positionals[0], 'done', values.outcome);
};

const log: Handler = async (args, c) => {
  const { values, positionals } = parse(args, { card: { type: 'string' }, tag: { type: 'string', multiple: true } });
  const text = requireText(positionals, '内容');
  const ctx = await c.context();
  const card = values.card ? requireCard(c, values.card) : findCardForContext(c.store.listCards(), ctx);
  const tags = values.tag ? tagList(values.tag) : inferTags(text);
  const event = c.store.appendEvent({
    kind: 'report',
    ...(await c.actor()),
    card: card?.id,
    repo: ctx.repo,
    branch: ctx.branch,
    agent: ctx.agent,
    agentLabel: ctx.agentLabel,
    text,
    tags,
  });
  if (c.json) return printJson(c, { event });
  c.out(`已记录${card ? `（${card.id}）` : ''}：${event.text}`);
};

const ask: Handler = async (args, c) => {
  const { values, positionals } = parse(args, { card: { type: 'string' } });
  const text = requireText(positionals, '问题');
  const ctx = await c.context();
  const card = values.card ? requireCard(c, values.card) : findCardForContext(c.store.listCards(), ctx);
  const event = c.store.appendEvent({
    kind: 'question',
    ...(await c.actor()),
    card: card?.id,
    repo: ctx.repo,
    branch: ctx.branch,
    agent: ctx.agent,
    agentLabel: ctx.agentLabel,
    text,
    tags: ['question'],
  });
  if (c.json) return printJson(c, { event });
  c.out(`已提问${card ? `（${card.id}）` : ''}：${event.text}。等你回应。`);
};

const note: Handler = async (args, c) => {
  const { positionals } = parse(args, {});
  const card = requireCard(c, positionals[0]);
  const text = requireText(positionals.slice(1), '备注内容');
  const event = c.store.appendEvent({ kind: 'note', ...(await c.actor()), card: card.id, repo: card.repo, branch: card.branch, text });
  if (c.json) return printJson(c, { event });
  c.out(`已给 ${card.id} 添加备注。`);
};

const show: Handler = async (args, c) => {
  const { positionals } = parse(args, {});
  const card = requireCard(c, positionals[0]);
  const events = c.store.queryEvents({ card: card.id, limit: 20 });
  if (c.json) return printJson(c, { card, events });
  const tz = c.config().timezone;
  const lines = [
    `${card.id} ${card.title}`,
    `状态：${STATUS_LABEL[card.status]}　类型：${KIND_LABEL[card.kind]}`,
  ];
  if (card.repo) lines.push(`仓库：${card.repo}`);
  if (card.branch) lines.push(`分支：${card.branch}`);
  if (card.worktree) lines.push(`工作树：${card.worktree}`);
  if (card.agents.length) lines.push(`Agent：${card.agents.join(' ')}`);
  if (card.links.length) lines.push(`链接：${card.links.join(' ')}`);
  if (card.tags.length) lines.push(`标签：${card.tags.join(' ')}`);
  if (card.due) lines.push(`截止：${card.due}`);
  if (card.outcome) lines.push(`结果：${card.outcome}`);
  lines.push(`创建：${card.created}　更新：${card.updated}`);
  if (card.body.trim()) lines.push('', card.body.trimEnd());
  if (events.length) lines.push('', '最近流水：', ...events.map(e => '  ' + eventRow(e, tz)));
  c.out(lines.join('\n'));
};

const ls: Handler = async (args, c) => {
  const { values } = parse(args, { status: { type: 'string' } });
  const status = values.status ? tagList(values.status).map(parseStatus) : undefined;
  const cards = c.store.listCards(status ? { status } : undefined);
  if (c.json) return printJson(c, { cards });
  c.out(cards.length ? cards.map(cardRow).join('\n') : '没有卡片。');
};

const link: Handler = async (args, c) => {
  const { values, positionals } = parse(args, {
    branch: { type: 'string' }, repo: { type: 'string' }, agent: { type: 'string' }, here: { type: 'boolean' },
  });
  const card = requireCard(c, positionals[0]);
  const patch: { repo?: string; branch?: string; agents?: string[] } = {};
  const addAgent = (key: string) => {
    patch.agents = card.agents.includes(key) ? card.agents : [...card.agents, key];
  };
  if (values.here) {
    const ctx = await c.context();
    if (!ctx.repo) throw new CliError('当前目录不在 git 仓库里。');
    patch.repo = ctx.repo;
    if (ctx.branch) patch.branch = ctx.branch;
    if (ctx.agent) addAgent(ctx.agent);
  } else if (values.branch) {
    patch.branch = values.branch;
    patch.repo = values.repo ? canonicalPath(resolve(c.deps.cwd, values.repo)) : card.repo ?? (await c.context()).repo;
  } else if (values.agent) {
    addAgent(values.agent);
  } else {
    throw new CliError('需要 --branch、--agent 或 --here 之一。', 2);
  }
  const updated = c.store.updateCard(card.id, patch, await c.actor());
  if (c.json) return printJson(c, { card: updated });
  const parts = [updated.branch && `分支 ${updated.branch}`, updated.agents.length && `Agent ${updated.agents.join(' ')}`];
  c.out(`已关联 ${updated.id}：${parts.filter(Boolean).join('，')}`);
};

function recapText(r: Recap): string {
  const lines = [`${r.range.label} 战报`, r.quip];
  if (r.doneCards.length) {
    lines.push('', '完成的卡片：');
    for (const d of r.doneCards) lines.push(`  ${d.id} ${d.title}${d.outcome ? ` · ${oneLine(d.outcome)}` : ''}`);
  }
  if (r.fixes.length) lines.push('', '修复：', ...r.fixes.map(x => `  ${x}`));
  if (r.features.length) lines.push('', '功能：', ...r.features.map(x => `  ${x}`));
  if (r.commitsByRepo.length) {
    lines.push('', '提交：');
    for (const x of r.commitsByRepo) lines.push(`  ${x.name}：${x.count} 次`);
  }
  if (r.agentTurns.length) {
    lines.push('', 'Agent：');
    for (const x of r.agentTurns) lines.push(`  ${x.label}：${x.turns} 轮`);
  }
  if (r.unfiled.length) {
    lines.push('', '未归档：');
    for (const x of r.unfiled) lines.push(`  ${x.label ?? x.agent ?? '未知'}：${x.count} 条，如「${x.sample}」`);
  }
  if (r.branchIssues.length) {
    lines.push('', '分支问题：');
    for (const x of r.branchIssues) lines.push(`  ${x.repoName}@${x.branch}：${x.flags.join(' ')}`);
  }
  return lines.join('\n');
}

const recap: Handler = async (args, c) => {
  const { values, positionals } = parse(args, { md: { type: 'boolean' } });
  const name = (positionals[0] ?? 'today') as RecapRangeName;
  if (!['today', 'yesterday', '7d'].includes(name)) throw new CliError('范围只能是 today、yesterday 或 7d。', 2);
  const { recapRange, buildRecap } = await (c.deps.loadRecap ?? (() => import('../engine/recap.js')))();
  const cfg = c.config();
  const range = recapRange(name, c.deps.now(), cfg.timezone);
  const result = buildRecap({
    events: c.store.queryEvents({ since: range.from, until: range.to, limit: 5000 }),
    cards: c.store.listCards(),
    range,
    tz: cfg.timezone,
    tone: cfg.tone,
  });
  if (c.json) return printJson(c, result);
  c.out((values.md ? result.markdown : recapText(result)).trimEnd());
};

const DAY_MS = 86_400_000;

function branchFlags(scan: RepoScan, staleDays: number, now: number) {
  const dirtyBranches = new Set(scan.worktrees.filter(w => (w.dirty ?? 0) > 0 && w.branch).map(w => w.branch));
  return scan.branches
    .filter(b => !b.isDefault)
    .map(b => {
      const flags: string[] = [];
      if (b.merged) flags.push('merged');
      else if (now - b.lastCommitAt > staleDays * DAY_MS) flags.push('stale');
      if (dirtyBranches.has(b.name)) flags.push('dirty');
      return { ...b, flags };
    })
    .filter(b => b.flags.length > 0 || b.ahead > 0);
}

const FLAG_LABEL: Record<string, string> = { merged: '已合并', stale: '久未提交', dirty: '有未提交改动' };

const branches: Handler = async (args, c) => {
  parse(args, {});
  const cfg = c.config();
  const gitMod = await (c.deps.loadGit ?? (() => import('../scan/git.js')))();
  const expanded: string[] = [];
  for (const entry of cfg.repos) {
    if (gitMod.discoverGitRepos) {
      const found = await gitMod.discoverGitRepos(c.deps.exec, entry);
      expanded.push(...(found.repos.length ? found.repos : [entry]));
    } else {
      expanded.push(entry);
    }
  }
  const roots = [...new Set([...expanded, ...c.store.listCards().map(x => x.repo).filter((r): r is string => !!r)])]
    .filter(r => !cfg.ignoreRepos.includes(r));
  if (!roots.length) throw new CliError('没有已跟踪的仓库。先用 `deck repo add <目录>` 添加。');
  const now = c.deps.now();
  const result = [];
  for (const root of roots) {
    const scan = await gitMod.scanRepo(c.deps.exec, root, { now, dirtyCheck: true });
    result.push({ scan, items: scan.error ? [] : branchFlags(scan, cfg.staleDays, now) });
  }
  if (c.json) {
    return printJson(c, result.map(r => ({ repo: r.scan.path, name: r.scan.name, defaultBranch: r.scan.defaultBranch, error: r.scan.error, branches: r.items })));
  }
  const lines: string[] = [];
  for (const { scan, items } of result) {
    lines.push(`${scan.name}（${scan.defaultBranch}）`);
    if (scan.error) lines.push(`  扫描失败：${scan.error}`);
    else if (!items.length) lines.push('  没有需要处理的分支。');
    for (const b of items) {
      const flags = b.flags.map(f => FLAG_LABEL[f] ?? f).join('、');
      lines.push(`  ${pad(b.name, 32)}领先 ${b.ahead} 落后 ${b.behind}${flags ? `  ${flags}` : ''}`);
    }
  }
  c.out(lines.join('\n'));
};

const repo: Handler = async (args, c) => {
  const { positionals } = parse(args, {});
  const [sub, dir] = positionals;
  const cfg = c.config();
  if (sub === 'ls' || !sub) {
    if (c.json) return printJson(c, { repos: cfg.repos });
    return c.out(cfg.repos.length ? cfg.repos.join('\n') : '没有显式跟踪的仓库。');
  }
  if (sub !== 'add' && sub !== 'rm') throw new CliError('用法：deck repo add|rm <目录> / deck repo ls', 2);
  if (!dir) throw new CliError('缺少目录。', 2);
  const abs = canonicalPath(resolve(c.deps.cwd, dir));
  if (sub === 'add') {
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new CliError(`目录不存在：${abs}`);
    if (cfg.repos.includes(abs)) return c.out(`已在跟踪：${abs}`);
    updateConfig(c.home, cur => ({ ...cur, repos: [...cur.repos, abs] }));
    return c.out(`已添加仓库：${abs}`);
  }
  if (!cfg.repos.includes(abs)) throw new CliError(`没有跟踪这个仓库：${abs}`);
  updateConfig(c.home, cur => ({ ...cur, repos: cur.repos.filter(r => r !== abs) }));
  c.out(`已移除仓库：${abs}`);
};

function lookupKey(cfg: DeckConfig, key: string): unknown {
  let node: unknown = cfg;
  for (const seg of key.split('.')) {
    if (typeof node !== 'object' || node === null || !(seg in node)) throw new CliError(`没有这个配置项：${key}`);
    node = (node as Record<string, unknown>)[seg];
  }
  return node;
}

const config: Handler = async (args, c) => {
  const { positionals } = parse(args, {});
  const [sub, key, ...rest] = positionals;
  const cfg = c.config();
  if (sub === 'get' || !sub) {
    const value = key ? lookupKey(cfg, key) : cfg;
    return c.out(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  }
  if (sub !== 'set' || !key || !rest.length) throw new CliError('用法：deck config get [key] / deck config set <key> <value>', 2);
  try {
    const next = updateConfig(c.home, cur => setConfigValue(cur, key, rest.join(' ')));
    c.out(`已设置 ${key} = ${JSON.stringify(lookupKey(next, key))}`);
  } catch (err) {
    throw new CliError((err as Error).message);
  }
};

const open: Handler = async (args, c) => {
  parse(args, {});
  const path = webTokenPath(resolvePluginHome(c.deps.env));
  let token: string;
  try {
    token = readFileSync(path, 'utf8').trim();
  } catch {
    token = '';
  }
  if (!token) throw new CliError('指挥台服务还没有启动。请先运行：botmux plugin service start deck');
  const { web } = c.config();
  const base = (web.publicUrl ?? `http://${web.bind === '0.0.0.0' ? '127.0.0.1' : web.bind}:${web.port}`).replace(/\/+$/, '');
  const url = `${base}/?t=${token}`;
  c.out(c.json ? JSON.stringify({ url }) : url);
};

const modulePath = () => fileURLToPath(import.meta.url);

function installShim(home: string, force: boolean): string {
  const file = modulePath();
  if (file.endsWith('.ts')) throw new CliError('当前从源码运行，不能安装命令。请先构建：node plugins/deck/scripts/build.mjs');
  const bin = resolve(dirname(file), '..', 'bin', 'deck.js');
  if (!existsSync(bin)) throw new CliError(`找不到 ${bin}。请先构建插件。`);
  const target = join(home, '.local', 'bin', 'deck');
  return writeGuarded(target, `#!/bin/sh\nexec node "${bin}" "$@"\n`, force, 0o755);
}

function installSkill(home: string, force: boolean): string {
  const dir = dirname(modulePath());
  const src = [join(dir, '..', 'skills', 'deck', 'SKILL.md'), join(dir, '..', '..', 'skills', 'deck', 'SKILL.md')].find(existsSync);
  if (!src) throw new CliError('找不到 SKILL.md。请先构建插件。');
  return writeGuarded(join(home, '.claude', 'skills', 'deck', 'SKILL.md'), readFileSync(src, 'utf8'), force);
}

function writeGuarded(target: string, text: string, force: boolean, mode?: number): string {
  if (existsSync(target)) {
    if (readFileSync(target, 'utf8') === text) return `已是最新：${target}`;
    if (!force) throw new CliError(`已存在且内容不同：${target}。加 --force 覆盖。`);
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileAtomic(target, text, mode);
  return `已写入：${target}`;
}

const install: Handler = async (args, c) => {
  const { values } = parse(args, { shim: { type: 'boolean' }, 'claude-skill': { type: 'boolean' }, force: { type: 'boolean' } });
  const all = !values.shim && !values['claude-skill'];
  const home = c.deps.env.HOME || homedir();
  const lines: string[] = [];
  let failed: CliError | undefined;
  for (const [wanted, run] of [
    [all || values.shim, () => installShim(home, !!values.force)],
    [all || values['claude-skill'], () => installSkill(home, !!values.force)],
  ] as const) {
    if (!wanted) continue;
    try {
      lines.push(run());
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      lines.push(err.message);
      failed = err;
    }
  }
  c.out(lines.join('\n'));
  if (failed) throw new CliError('', failed.code);
};

const rosterCmd: Handler = async (args, c) => {
  const { positionals } = parse(args, {});
  const [sub, target] = positionals;
  const cfg = c.config();
  const botsJsonPath = join(homedir(), '.botmux', 'bots.json');
  const snap = buildBotRoster({
    botsJsonPath,
    deckHome: c.home,
    config: cfg,
    feishuChannelProfile: cfg.notify.larkProfile,
    now: c.deps.now(),
  });
  if (sub === 'sync') {
    if (!target) throw new CliError('用法：deck roster sync <Markdown 文件路径>', 2);
    const abs = resolve(c.deps.cwd, target);
    syncBotRosterMarkdown(abs, snap, cfg);
    c.out(c.json ? JSON.stringify({ ok: true, file: abs, bots: snap.bots.length }) : `已同步机器人与目录台账到 ${abs}`);
    return;
  }
  if (c.json) return c.out(JSON.stringify(snap, null, 2));
  c.out(renderBotRosterMarkdown(snap, cfg));
};

const COMMANDS: Record<string, { run: Handler; writes: boolean }> = {
  board: { run: board, writes: false },
  context: { run: context, writes: false },
  add: { run: add, writes: true },
  move: { run: move, writes: true },
  done: { run: done, writes: true },
  log: { run: log, writes: true },
  ask: { run: ask, writes: true },
  note: { run: note, writes: true },
  show: { run: show, writes: false },
  ls: { run: ls, writes: false },
  link: { run: link, writes: true },
  recap: { run: recap, writes: false },
  branches: { run: branches, writes: false },
  repo: { run: repo, writes: false },
  config: { run: config, writes: false },
  roster: { run: rosterCmd, writes: false },
  open: { run: open, writes: false },
  install: { run: install, writes: false },
};

export async function runCli(argv: string[], io: CliIo, partial: Partial<CliDeps> = {}): Promise<number> {
  const env = partial.env ?? process.env;
  const cwd = partial.cwd ?? process.cwd();
  const deps: CliDeps = { ...partial, env, cwd, exec: partial.exec ?? createExec(), now: partial.now ?? Date.now };
  const [first, ...rest] = argv;
  if (first === 'help' || first === '--help' || first === '-h') {
    io.out(USAGE);
    return 0;
  }
  const name = first === undefined || first.startsWith('-') ? 'board' : first;
  const args = name === first ? rest : argv;
  const cmd = COMMANDS[name];
  if (!cmd) {
    io.err(`不认识的命令：${name}\n${USAGE}`);
    return 2;
  }
  const home = deps.home ?? resolveDeckHome(env);
  try {
    const store = deps.store ?? createStore({ home, now: deps.now });
    let ctxPromise: Promise<AgentContext> | undefined;
    const c: Ctx = {
      deps,
      store,
      home,
      config: () => loadConfig(home),
      context: () => (ctxPromise ??= detectContext({ cwd, env, exec: deps.exec, entries: loadConfig(home).entries })),
      actor: async () => {
        const ctx = await c.context();
        return ctx.isAgent ? { source: 'agent', agent: ctx.agent, agentLabel: ctx.agentLabel } : { source: 'user' };
      },
      out: s => io.out(s),
      json: args.includes('--json'),
    };
    await cmd.run(args, c);
    if (cmd.writes) refreshBoard(c);
    return 0;
  } catch (err) {
    if (err instanceof CliError) {
      if (err.message) io.err(err.message);
      return err.code;
    }
    io.err(`出错了：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function refreshBoard(c: Ctx): void {
  try {
    if (!existsSync(join(c.home, 'BOARD.md'))) writeBoardFiles(c.home, { at: c.deps.now(), cards: c.store.listCards(), tz: c.config().timezone }, true);
  } catch { /* the board is a convenience copy; never fail the command for it */ }
}
