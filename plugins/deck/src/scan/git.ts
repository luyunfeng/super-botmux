// Read-only git scanning. Never throws: failures land in RepoScan.error.
import { basename } from 'node:path';
import type { BranchRaw, CommitRaw, Exec, RepoScan, WorktreeRaw } from '../types.js';

const US = '\u001f';
const GIT_TIMEOUT = 15_000;
const MAX_AHEAD_BEHIND = 60;
const MAX_DIRTY_CHECKS = 12;
const BATCH = 8;

async function git(exec: Exec, repo: string, args: string[]): Promise<string | undefined> {
  const res = await exec('git', ['-C', repo, ...args], { timeoutMs: GIT_TIMEOUT });
  return res.code === 0 ? res.stdout : undefined;
}

export async function repoToplevel(exec: Exec, dir: string): Promise<string | undefined> {
  const out = await git(exec, dir, ['rev-parse', '--show-toplevel']);
  return out?.trim() || undefined;
}

export async function currentBranch(exec: Exec, dir: string): Promise<string | undefined> {
  const out = await git(exec, dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return out?.trim() || undefined;
}

export async function listCommits(exec: Exec, repo: string, range: string, max = 20): Promise<CommitRaw[]> {
  const out = await git(exec, repo, ['log', '--format=%H%x1f%ct%x1f%an%x1f%s', '-n', String(max), range]);
  if (!out) return [];
  const commits: CommitRaw[] = [];
  for (const line of out.split('\n')) {
    const [sha, ct, author, ...rest] = line.split(US);
    if (!sha || !ct) continue;
    commits.push({ sha, at: Number(ct) * 1000, author: author ?? '', subject: rest.join(US) });
  }
  return commits;
}

async function detectDefaultBranch(exec: Exec, repo: string, names: Set<string>): Promise<string> {
  const ref = (await git(exec, repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']))?.trim();
  if (ref) {
    const name = ref.replace(/^origin\//, '');
    if (names.has(name)) return name;
  }
  for (const c of ['master', 'main']) if (names.has(c)) return c;
  return (await currentBranch(exec, repo)) ?? [...names][0] ?? 'master';
}

function parseBranches(text: string): Omit<BranchRaw, 'ahead' | 'behind' | 'merged' | 'isDefault'>[] {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const [name, head, ts, author, upstream, track, ...subject] = line.split(US);
    if (!name || name.includes('HEAD detached')) continue;
    out.push({
      name,
      head: head ?? '',
      lastCommitAt: Number(ts) * 1000 || 0,
      author: author || undefined,
      upstream: upstream || undefined,
      upstreamGone: track?.includes('gone') || undefined,
      subject: subject.join(US),
    });
  }
  return out;
}

function parseWorktrees(text: string): WorktreeRaw[] {
  const out: WorktreeRaw[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    let wt: WorktreeRaw | undefined;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wt = { path: line.slice(9), head: '', detached: false, prunable: false, isMain: out.length === 0 };
      else if (!wt) continue;
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'detached') wt.detached = true;
      else if (line.startsWith('prunable')) wt.prunable = true;
    }
    if (wt) out.push(wt);
  }
  return out;
}

async function inBatches<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) await Promise.all(items.slice(i, i + BATCH).map(fn));
}

export async function scanRepo(
  exec: Exec,
  repoPath: string,
  opts: { now: number; dirtyCheck?: boolean },
): Promise<RepoScan> {
  const base: RepoScan = { path: repoPath, name: basename(repoPath), defaultBranch: '', branches: [], worktrees: [] };
  try {
    const top = await repoToplevel(exec, repoPath);
    if (!top) return { ...base, error: '不是 git 仓库' };
    base.path = top;
    base.name = basename(top);

    const refs = await git(exec, top, [
      'for-each-ref',
      'refs/heads',
      '--format=%(refname:short)%1f%(objectname)%1f%(committerdate:unix)%1f%(authorname)%1f%(upstream:short)%1f%(upstream:track)%1f%(subject)',
    ]);
    if (refs === undefined) return { ...base, error: '读取分支失败' };
    const parsed = parseBranches(refs);
    const names = new Set(parsed.map(b => b.name));
    const defaultBranch = await detectDefaultBranch(exec, top, names);

    const [mergedOut, wtOut] = await Promise.all([
      git(exec, top, ['branch', '--merged', defaultBranch, '--format=%(refname:short)']),
      git(exec, top, ['worktree', 'list', '--porcelain']),
    ]);
    // Treating a failed query as "nothing merged" would later flip every branch to merged and spam events.
    if (mergedOut === undefined) return { ...base, defaultBranch, error: '读取合并状态失败' };
    const merged = new Set(mergedOut.split('\n').map(s => s.trim()).filter(Boolean));

    const branches: BranchRaw[] = parsed.map(b => ({
      ...b,
      ahead: 0,
      behind: 0,
      merged: merged.has(b.name),
      isDefault: b.name === defaultBranch,
    }));

    const targets = branches.filter(b => !b.isDefault).slice(0, MAX_AHEAD_BEHIND);
    await inBatches(targets, async b => {
      const out = await git(exec, top, ['rev-list', '--left-right', '--count', `${defaultBranch}...${b.name}`]);
      const [behind, ahead] = (out ?? '').trim().split(/\s+/).map(Number);
      if (Number.isFinite(behind) && Number.isFinite(ahead)) {
        b.behind = behind;
        b.ahead = ahead;
      }
    });

    const worktrees = parseWorktrees(wtOut ?? '');
    if (opts.dirtyCheck !== false) {
      const checkable = worktrees.filter(w => !w.prunable).slice(0, MAX_DIRTY_CHECKS);
      await inBatches(checkable, async w => {
        const out = await git(exec, w.path, ['status', '--porcelain=v1', '--untracked-files=normal']);
        if (out !== undefined) w.dirty = out.split('\n').filter(Boolean).length;
      });
    }
    return { ...base, defaultBranch, branches, worktrees };
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) };
  }
}

/** True when `ancestor` is reachable from `descendant`. */
export async function isAncestor(exec: Exec, repo: string, ancestor: string, descendant: string): Promise<boolean> {
  const res = await exec('git', ['-C', repo, 'merge-base', '--is-ancestor', ancestor, descendant], { timeoutMs: GIT_TIMEOUT });
  return res.code === 0;
}
