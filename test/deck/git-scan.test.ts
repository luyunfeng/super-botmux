import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createExec } from '../../plugins/deck/src/core/exec.js';
import { currentBranch, discoverGitRepos, listCommits, repoToplevel, resolveMainRepo, scanRepo } from '../../plugins/deck/src/scan/git.js';

const exec = createExec();
let root: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=master', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function commit(cwd: string, file: string, message: string) {
  writeFileSync(join(cwd, file), message);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', message);
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'deck-git-')));
  repo = join(root, 'proj');
  mkdirSync(repo);
  git(repo, 'init');
  commit(repo, 'a.txt', 'init');
  git(repo, 'branch', 'merged-one');
  git(repo, 'checkout', '-b', 'feat/ahead');
  commit(repo, 'b.txt', '新增 b');
  commit(repo, 'c.txt', '新增 c');
  git(repo, 'checkout', 'master');
  commit(repo, 'd.txt', 'master moves');
  git(repo, 'worktree', 'add', join(root, 'wt'), '-b', 'wt-branch');
  writeFileSync(join(root, 'wt', 'dirty.txt'), 'x');
  writeFileSync(join(root, 'wt', 'dirty2.txt'), 'y');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('scanRepo', () => {
  it('detects default branch, merged state and ahead/behind', async () => {
    const scan = await scanRepo(exec, repo, { now: Date.now() });
    expect(scan.error).toBeUndefined();
    expect(scan.path).toBe(repo);
    expect(scan.name).toBe('proj');
    expect(scan.defaultBranch).toBe('master');
    const by = Object.fromEntries(scan.branches.map(b => [b.name, b]));
    expect(by.master.isDefault).toBe(true);
    expect(by['merged-one']).toMatchObject({ merged: true, ahead: 0, behind: 1 });
    expect(by['feat/ahead']).toMatchObject({ merged: false, ahead: 2, behind: 1, subject: '新增 c' });
    expect(by['feat/ahead'].lastCommitAt).toBeGreaterThan(0);
  });

  it('lists worktrees with dirty counts and honors dirtyCheck=false', async () => {
    const scan = await scanRepo(exec, repo, { now: Date.now() });
    const main = scan.worktrees.find(w => w.isMain)!;
    const wt = scan.worktrees.find(w => w.branch === 'wt-branch')!;
    expect(main.path).toBe(repo);
    expect(main.dirty).toBe(0);
    expect(wt).toMatchObject({ dirty: 2, isMain: false, detached: false, prunable: false });
    const light = await scanRepo(exec, repo, { now: Date.now(), dirtyCheck: false });
    expect(light.worktrees.every(w => w.dirty === undefined)).toBe(true);
  });

  it('marks a worktree whose directory vanished as prunable', async () => {
    git(repo, 'worktree', 'add', join(root, 'gone'), '-b', 'gone-branch');
    rmSync(join(root, 'gone'), { recursive: true, force: true });
    const scan = await scanRepo(exec, repo, { now: Date.now() });
    expect(scan.worktrees.find(w => w.branch === 'gone-branch')?.prunable).toBe(true);
    git(repo, 'worktree', 'prune');
  });

  it('reports an error when the merged query fails instead of calling every branch unmerged', async () => {
    const failing: typeof exec = (cmd, args, o) =>
      args.includes('--merged') ? Promise.resolve({ code: -1, stdout: '', stderr: 'timeout after 15000ms' }) : exec(cmd, args, o);
    const scan = await scanRepo(failing, repo, { now: Date.now() });
    expect(scan.error).toBeTruthy();
    const refs: typeof exec = (cmd, args, o) =>
      args.includes('for-each-ref') ? Promise.resolve({ code: 1, stdout: '', stderr: 'x' }) : exec(cmd, args, o);
    expect((await scanRepo(refs, repo, { now: Date.now() })).error).toBeTruthy();
  });

  it('reports non-repos through error instead of throwing', async () => {
    const scan = await scanRepo(exec, root, { now: Date.now() });
    expect(scan.error).toBeTruthy();
    expect(scan.branches).toEqual([]);
  });

  it('resolves subdirectories to the top level', async () => {
    mkdirSync(join(repo, 'sub'), { recursive: true });
    expect(await repoToplevel(exec, join(repo, 'sub'))).toBe(repo);
    expect(await repoToplevel(exec, root)).toBeUndefined();
    expect(await currentBranch(exec, repo)).toBe('master');
  });
});

describe('listCommits', () => {
  it('parses commits in a range and caps the count', async () => {
    const all = await listCommits(exec, repo, 'master..feat/ahead');
    expect(all.map(c => c.subject)).toEqual(['新增 c', '新增 b']);
    expect(all[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(all[0].at).toBeGreaterThan(1_600_000_000_000);
    expect(all[0].author).toBe('t');
    expect(await listCommits(exec, repo, 'feat/ahead', 1)).toHaveLength(1);
    expect(await listCommits(exec, repo, 'nope..nothing')).toEqual([]);
  });
});

describe('discoverGitRepos & resolveMainRepo', () => {
  it('resolves a repo, a repo subdirectory, and a linked worktree to the main repo', async () => {
    const wtDir = join(root, 'wt');
    expect(resolveMainRepo(wtDir)).toBe(repo);
    expect(await discoverGitRepos(exec, repo)).toEqual({ repos: [repo] });
    expect(await discoverGitRepos(exec, join(repo, 'sub'))).toEqual({ repos: [repo] });
    expect(await discoverGitRepos(exec, wtDir)).toEqual({ repos: [repo] });
  });

  it('recursively discovers child repos under a parent workspace dir and deduplicates worktrees', async () => {
    const ws = join(root, 'workspace');
    const nested = join(ws, 'group', 'sub-repo');
    const skipped = join(ws, 'node_modules', 'fake-pkg');
    const hidden = join(ws, '.hidden-repo');
    mkdirSync(nested, { recursive: true });
    mkdirSync(skipped, { recursive: true });
    mkdirSync(hidden, { recursive: true });
    git(nested, 'init');
    commit(nested, 'n.txt', 'nested init');
    git(skipped, 'init');
    git(hidden, 'init');

    const res = await discoverGitRepos(exec, root);
    expect(res.error).toBeUndefined();
    expect(res.repos).toEqual([repo, nested]);
  });

  it('returns clear errors for missing, empty, or root paths', async () => {
    const emptyDir = join(root, 'empty-dir');
    mkdirSync(emptyDir, { recursive: true });
    expect((await discoverGitRepos(exec, emptyDir)).error).toBeTruthy();
    expect((await discoverGitRepos(exec, join(root, 'does-not-exist'))).error).toBeTruthy();
    expect((await discoverGitRepos(exec, '/')).error).toBeTruthy();
  });
});
