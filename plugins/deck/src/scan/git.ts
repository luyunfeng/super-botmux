// Read-only git scanning. Never throws: failures land in RepoScan.error.
import { canonicalPath } from '../core/paths.js';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { BranchRaw, CommitRaw, Exec, RepoScan, WorktreeRaw } from '../types.js';

const US = '\u001f';
const GIT_TIMEOUT = 15_000;
const MAX_AHEAD_BEHIND = 60;
const MAX_DIRTY_CHECKS = 12;
const BATCH = 8;
const DISCOVER_MAX_DEPTH = 3;
const DISCOVER_MAX_DIRS = 500;
const DISCOVER_MAX_REPOS = 50;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '__pycache__',
  'venv',
  'coverage',
  'tmp',
  'logs',
]);

async function git(exec: Exec, repo: string, args: string[]): Promise<string | undefined> {
  const res = await exec('git', ['-C', repo, ...args], { timeoutMs: GIT_TIMEOUT });
  return res.code === 0 ? res.stdout : undefined;
}

export async function repoToplevel(exec: Exec, dir: string): Promise<string | undefined> {
  const out = await git(exec, dir, ['rev-parse', '--show-toplevel']);
  return out?.trim() ? canonicalPath(out.trim()) : undefined;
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
        w.path = canonicalPath(w.path);
        const out = await git(exec, w.path, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal']);
        if (out === undefined) return;
        const files = out.split('\0').filter(Boolean);
        if (files.length > 1000) {
          w.dirty = files.length;
          w.dirtyAt = lstatSync(w.path).mtimeMs;
          return;
        }
        w.dirty = 0;
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          w.dirty++;
          try { w.dirtyAt = Math.max(w.dirtyAt ?? 0, lstatSync(join(w.path, file.slice(3))).mtimeMs); }
          catch { w.dirtyAt ??= 0; }
          if (/^[RC]/.test(file)) i++;
        }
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

/**
 * If `dir` is a linked git worktree (`.git` file pointing to `<main>/.git/worktrees/<name>`),
 * return the main repository root so worktrees are deduplicated with their main repo.
 */
export function resolveMainRepo(dir: string): string {
  const dotGit = join(dir, '.git');
  try {
    if (lstatSync(dotGit).isFile()) {
      const content = readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/m.exec(content);
      if (m) {
        const gitdir = resolve(dir, m[1].trim()).replace(/\\/g, '/');
        const wm = /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(gitdir);
        if (wm) {
          const mainRoot = wm[1] || '/';
          if (existsSync(join(mainRoot, '.git'))) return canonicalPath(mainRoot);
        }
      }
    }
  } catch { /* fall through */ }
  return canonicalPath(dir);
}

export interface DiscoverReposResult {
  repos: string[];
  error?: string;
}

/**
 * Resolve a configured directory into git repository roots:
 * - If `inputDir` is inside a git repo (or is one), returns its main repository root.
 * - Otherwise, walks subdirectories up to `maxDepth` (default 3) to discover child git repos,
 *   deduplicating linked worktrees back to their main repo.
 */
export async function discoverGitRepos(
  exec: Exec,
  inputDir: string,
  opts: { maxDepth?: number; maxDirs?: number; maxRepos?: number } = {},
): Promise<DiscoverReposResult> {
  const trimmed = inputDir.replace(/\/+$/, '') || '/';
  if (trimmed === '/') return { repos: [], error: '不支持直接扫描根目录 /' };

  try {
    const st = statSync(trimmed);
    if (!st.isDirectory()) return { repos: [], error: '路径不是目录' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { repos: [], error: code === 'ENOENT' ? '目录不存在' : '无法访问目录' };
  }

  const top = await repoToplevel(exec, trimmed);
  if (top) return { repos: [resolveMainRepo(top)] };

  const maxDepth = opts.maxDepth ?? DISCOVER_MAX_DEPTH;
  const maxDirs = opts.maxDirs ?? DISCOVER_MAX_DIRS;
  const maxRepos = opts.maxRepos ?? DISCOVER_MAX_REPOS;
  const found: string[] = [];
  const seenRepos = new Set<string>();
  const visitedDirs = new Set<string>([canonicalPath(trimmed)]);
  const queue: Array<{ dir: string; depth: number }> = [{ dir: trimmed, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && visited < maxDirs && found.length < maxRepos) {
    const { dir, depth } = queue.shift()!;
    visited++;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const sub = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        try {
          if (!statSync(sub).isDirectory()) continue;
        } catch {
          continue;
        }
      }
      const realSub = canonicalPath(sub);
      if (visitedDirs.has(realSub)) continue;
      visitedDirs.add(realSub);

      let hasGit = false;
      try {
        lstatSync(join(sub, '.git'));
        hasGit = true;
      } catch { /* not a repo root */ }

      if (hasGit) {
        const mainRepo = resolveMainRepo(sub);
        if (!seenRepos.has(mainRepo)) {
          seenRepos.add(mainRepo);
          found.push(mainRepo);
          if (found.length >= maxRepos) break;
        }
        continue;
      }
      if (depth + 1 < maxDepth) {
        queue.push({ dir: sub, depth: depth + 1 });
      }
    }
  }

  if (found.length === 0) return { repos: [], error: '目录下未发现 git 仓库' };
  return { repos: found };
}

export function cleanupClass(scan: RepoScan, b: BranchRaw, now: number): 'A' | 'B' | 'C' | undefined {
  const wt = scan.worktrees.find(w => w.branch === b.name);
  if (wt?.dirty) return 'C';
  if (wt || b.isDefault || ['main', 'master'].includes(b.name) || !scan.worktrees.length ||
      scan.worktrees.some(w => w.dirty !== 0 || w.prunable)) return;
  if (b.merged) return 'A';
  if (b.lastCommitAt > 0 && now - b.lastCommitAt > 14 * 86_400_000) return 'B';
}

/** One local ref transaction: a failed archive or moved head aborts the entire operation. */
export async function cleanupBranch(exec: Exec, repo: string, name: string, head: string, tier: 'A' | 'B', now: number) {
  const scan = await scanRepo(exec, repo, { now, dirtyCheck: true });
  const branch = scan.branches.find(b => b.name === name);
  const base = scan.branches.find(b => b.isDefault);
  if (scan.error || !branch || !base || branch.head !== head || cleanupClass(scan, branch, now) !== tier ||
      !/^[0-9a-f]{40,64}$/.test(head)) throw new Error('分支状态已变更、工作区不干净或仍被占用');
  const check = await exec('git', ['-C', repo, 'merge-base', '--is-ancestor', head, base.head]);
  if (check.code !== (tier === 'A' ? 0 : 1)) throw new Error('无法确认合并状态');
  const archive = tier === 'B' ? 'archive/' + name + '-' + head.slice(0, 8) : undefined;
  const lines = ['verify refs/heads/' + base.name + ' ' + base.head];
  if (archive) lines.push('create refs/tags/' + archive + ' ' + head);
  lines.push('delete refs/heads/' + name + ' ' + head);
  const update = await exec('git', ['-C', repo, 'update-ref', '--no-deref', '--stdin'], { input: lines.join('\n') + '\n' });
  if (update.code !== 0) throw new Error('本地引用变化或备份标签冲突，清理已取消');
  return { deleted: name, archive };
}
