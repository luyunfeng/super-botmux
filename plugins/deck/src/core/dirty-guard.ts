import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type { Exec } from '../types.js';

export async function inspectDirty(exec: Exec, dir: string, test?: string[]) {
  const git = async (...args: string[]) => {
    const r = await exec('git', ['-C', dir, '--no-optional-locks', ...args]);
    if (r.code !== 0) throw new Error('无法读取工作区状态');
    return r.stdout;
  };
  const [head, status, diff, staged, branch] = await Promise.all([
    git('rev-parse', 'HEAD'), git('status', '--porcelain=v1', '-z'),
    git('diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--stat'), git('diff', '--cached', '--raw', '--no-abbrev'),
    git('rev-parse', '--abbrev-ref', 'HEAD'),
  ]);
  const files = status.split('\0').filter(Boolean);
  const wild = files.filter(x => x.startsWith('?? ') && x.endsWith('/')).map(x => x.slice(3));
  const tests = test?.length ? await exec(test[0], test.slice(1), { cwd: dir, timeoutMs: 120_000 }) : undefined;
  const summary = [branch.trim().replace(/^refs\/heads\//, '') + ' · ' + (diff.trim().split('\n').at(-1) || '没有已跟踪文件改动'),
    '未跟踪目录 ' + (wild.join('、') || '无'), '单测' + (!tests ? '未运行' : tests.code === 0 ? '通过' : '失败')];
  const scope = basename(dir).replace(/[^a-z0-9_-]/gi,'') || 'repo';
  const subject = files.find(x => !x.startsWith('?? '))?.slice(3) ?? files[0]?.slice(3) ?? scope;
  return { summary, wild, files: files.slice(0,100), diff: diff.slice(0,4000), staged: !!staged && branch.trim() !== 'HEAD',
    message: 'chore(' + scope + '): 更新 ' + basename(subject).slice(0,60),
    fingerprint: createHash('sha256').update(JSON.stringify([head, branch, status, staged, diff])).digest('hex') };
}

export async function commitReviewed(exec: Exec, dir: string, fingerprint: string, message: string) {
  if (!message.trim() || message.length > 300 || /[\r\n\0]/.test(message)) throw new Error('请确认提交标题');
  const current = await inspectDirty(exec, dir);
  if (!current.staged || current.fingerprint !== fingerprint) throw new Error('暂存区为空或已变化，请重新检查');
  const result = await exec('git', ['-C', dir, 'commit', '-m', message]);
  if (result.code !== 0) throw new Error(result.stderr.slice(0,500) || '提交失败');
  return { committed: true };
}
