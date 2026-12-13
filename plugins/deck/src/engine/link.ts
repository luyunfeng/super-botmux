import { canonicalPath } from '../core/paths.js';
// Pure linking rules: agent/branch/commit → card, and branch flags (DESIGN §3).
import { cleanupClass } from '../scan/git.js';
import { cardIdFromText } from '../core/ids.js';
import type { BranchFlag, BranchRaw, BranchView, Card, RepoScan, WorktreeRaw } from '../types.js';

const DAY_MS = 86_400_000;

const isLive = (c: Card) => c.status !== 'dropped';
/** Prefer cards still in flight over finished ones when several match. */
const byActivity = (a: Card, b: Card) => Number(a.status === 'done') - Number(b.status === 'done');

function pick(cards: Card[]): Card | undefined {
  return cards.filter(isLive).sort(byActivity)[0];
}

function byId(cards: Card[], id: string | undefined): Card | undefined {
  return id ? cards.find(c => c.id === id && isLive(c)) : undefined;
}

export function cardForBranch(cards: Card[], repo: string, branch: string): Card | undefined {
  return pick(cards.filter(c => c.repo && canonicalPath(c.repo) === canonicalPath(repo) && c.branch === branch)) ?? byId(cards, cardIdFromText(branch));
}

/** The default branch is shared by unrelated work, so only explicit links count there. */
export function cardForAgent(cards: Card[], agentKey: string, repo?: string, branch?: string, defaultBranch?: string): Card | undefined {
  const direct = pick(cards.filter(c => c.agents.includes(agentKey)));
  if (direct) return direct;
  return repo && branch && branch !== defaultBranch ? cardForBranch(cards, repo, branch) : undefined;
}

export function cardForCommit(cards: Card[], subject: string, repo: string, branch: string, defaultBranch?: string): Card | undefined {
  return byId(cards, cardIdFromText(subject)) ?? (branch === defaultBranch ? undefined : cardForBranch(cards, repo, branch));
}

export interface BranchContext {
  staleDays: number;
  now: number;
  cards: Card[];
  agentsOnBranch: string[];
}

function branchFlags(
  b: BranchRaw,
  card: Card | undefined,
  wt: WorktreeRaw | undefined,
  ctx: BranchContext,
): BranchFlag[] {
  const flags: BranchFlag[] = [];
  const old = ctx.now - b.lastCommitAt > ctx.staleDays * DAY_MS;
  if (!b.isDefault) {
    if (!b.merged && old) flags.push('stale');
    if (!card && !b.merged) flags.push('orphan');
    if (b.merged) flags.push('merged');
    if (card?.status === 'done' && !b.merged) flags.push('done-unmerged');
    if (b.upstreamGone) flags.push('gone-upstream');
  }
  if (wt?.dirty) flags.push('dirty');
  if (wt?.prunable) flags.push('prunable');
  return flags;
}

function suggest(repo: string, b: BranchRaw, wt: WorktreeRaw | undefined): string | undefined {
  if (wt?.prunable) return `git -C ${repo} worktree prune`;
  if (b.merged && !b.isDefault && !wt) return `git -C ${repo} branch -d ${b.name}`;
  return undefined;
}

export function branchView(raw: BranchRaw, scan: RepoScan, ctx: BranchContext): BranchView {
  const card = raw.isDefault ? undefined : cardForBranch(ctx.cards, scan.path, raw.name);
  const wt = scan.worktrees.find(w => w.branch === raw.name);
  return {
    repo: scan.path,
    repoName: scan.name,
    name: raw.name,
    isDefault: raw.isDefault,
    head: raw.head,
    subject: raw.subject,
    lastCommitAt: raw.lastCommitAt,
    author: raw.author,
    ahead: raw.ahead,
    behind: raw.behind,
    merged: raw.merged,
    upstream: raw.upstream,
    worktree: wt && !wt.isMain ? wt.path : undefined,
    dirty: wt?.dirty, dirtyAt: wt?.dirtyAt, cleanup: cleanupClass(scan, raw, ctx.now),
    card: card?.id,
    agents: ctx.agentsOnBranch,
    flags: branchFlags(raw, card, wt, ctx),
    suggestion: suggest(scan.path, raw, wt),
  };
}

/** Detached worktrees have no branch; show them as pseudo branches so they are not lost. */
export function detachedViews(scan: RepoScan): BranchView[] {
  return scan.worktrees
    .filter(w => w.detached && !w.isMain)
    .map(w => {
      const flags: BranchFlag[] = ['detached'];
      if (w.dirty) flags.push('dirty');
      if (w.prunable) flags.push('prunable');
      return {
        repo: scan.path,
        repoName: scan.name,
        name: `(游离 ${w.head.slice(0, 7)})`,
        isDefault: false,
        head: w.head,
        subject: '',
        lastCommitAt: 0,
        ahead: 0,
        behind: 0,
        merged: false,
        worktree: w.path,
        dirty: w.dirty, dirtyAt: w.dirtyAt, cleanup: w.dirty ? 'C' as const : undefined,
        agents: [],
        flags,
        suggestion: w.prunable ? `git -C ${scan.path} worktree prune` : undefined,
      };
    });
}
