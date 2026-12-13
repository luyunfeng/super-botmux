import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createExec } from '../../plugins/deck/src/core/exec.js';
import { commitReviewed, inspectDirty } from '../../plugins/deck/src/core/dirty-guard.js';
import { cleanupBranch, cleanupClass, scanRepo } from '../../plugins/deck/src/scan/git.js';

let repo: string;
const exec = createExec();
const git = (...args: string[]) => execFileSync('git', ['-C',repo,...args],{encoding:'utf8'}).trim();
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(),'deck-guard-'));
  git('init','-q','-b','main');
  git('config','user.name','test');
  git('config','user.email','test@example.invalid');
  git('commit','--allow-empty','-qm','base');
});
afterEach(() => rmSync(repo,{recursive:true,force:true}));

it('inspects wild directories, blocks stale reviews and commits only staged files', async () => {
  mkdirSync(join(repo,'wild'));
  writeFileSync(join(repo,'wild','a'),'untracked');
  writeFileSync(join(repo,'tracked'),'one');
  git('add','tracked');
  const first = await inspectDirty(exec,repo,['git','status','--short']);
  expect(first.summary).toHaveLength(3);
  expect(first.wild).toEqual(['wild/']);
  expect(git('log','-1','--format=%s')).toBe('base');
  writeFileSync(join(repo,'tracked'),'two');
  git('add','tracked');
  await expect(commitReviewed(exec,repo,first.fingerprint,first.message)).rejects.toThrow();
  const second = await inspectDirty(exec,repo);
  await commitReviewed(exec,repo,second.fingerprint,second.message);
  expect(git('ls-tree','-r','--name-only','HEAD')).toBe('tracked');
  expect(git('status','--short')).toContain('?? wild/');
});

it('guards live worktrees, deletes only merged A and archives stale B atomically', async () => {
  const now = Date.now() + 15 * 86400000;
  git('branch','merged');
  const base = git('rev-parse','HEAD');
  const pending = git('commit-tree','HEAD^{tree}','-p','HEAD','-m','unmerged');
  git('branch','topic',pending);
  git('update-ref','refs/remotes/origin/topic',pending);
  const read = async () => {
    const scan = await scanRepo(exec,repo,{now});
    return Object.fromEntries(scan.branches.map(b=>[b.name,cleanupClass(scan,b,now)]));
  };
  writeFileSync(join(repo,'new'),'dirty');
  expect((await read()).main).toBe('C');
  await expect(cleanupBranch(exec,repo,'merged',base,'A',now)).rejects.toThrow();
  rmSync(join(repo,'new'));
  expect(await read()).toMatchObject({merged:'A',topic:'B'});
  await expect(cleanupBranch(exec,repo,'topic',pending,'B',Date.now())).rejects.toThrow();
  await expect(cleanupBranch(exec,repo,'topic',base,'B',now)).rejects.toThrow();
  await cleanupBranch(exec,repo,'merged',base,'A',now);
  const {archive} = await cleanupBranch(exec,repo,'topic',pending,'B',now);
  expect(git('rev-parse','refs/tags/'+archive)).toBe(pending);
  expect(git('rev-parse','refs/remotes/origin/topic')).toBe(pending);
  expect(git('branch','--format=%(refname:short)')).toBe('main');
});

it('leaves the branch intact when its archive tag already points elsewhere', async () => {
  const pending = git('commit-tree','HEAD^{tree}','-p','HEAD','-m','pending');
  git('branch','topic',pending);
  git('tag','archive/topic-'+pending.slice(0,8));
  await expect(cleanupBranch(exec,repo,'topic',pending,'B',Date.now()+15*86400000)).rejects.toThrow();
  expect(git('rev-parse','topic')).toBe(pending);
});
