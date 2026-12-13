import { basename } from 'node:path';
import { runAssistantPrompt } from './assistant.js';
import type { DeckConfig, Exec } from '../types.js';

export interface PreRunBrief {
  facts: string[];
  paths: string[];
  draft: string;
}

// The optional drafter receives only the title and relative hits. If the OS
// cannot protect the filesystem, keep the local draft; never retry unconfined.
function readOnlyExec(exec: Exec): Exec | undefined {
  if (process.platform === 'linux') return (bin, args, opts) => exec('bwrap', [
    '--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp', '--', bin, ...args,
  ], opts);
  if (process.platform === 'darwin') return (bin, args, opts) => exec('/usr/bin/sandbox-exec',
    ['-p', '(version 1)(allow default)(deny file-write*)', bin, ...args], opts);
}

/** Only rg determines paths and facts. Model output can replace the unsent draft only. */
export async function preRun(exec: Exec, repo: string, title: string, cfg?: DeckConfig): Promise<PreRunBrief> {
  const start = Date.now();
  const terms = [...new Set(title.match(/[a-zA-Z][\w.-]{2,40}|[\u4e00-\u9fff]{2,8}/g) ?? [])].slice(0, 6);
  if (!terms.length) throw new Error('没有可检索的关键词');
  const search = async (path: string) => {
    const r = await exec('rg', ['--no-config', '--no-ignore-vcs', '--hidden', '--files-with-matches', '-Fi',
      '-g', '!.git', '-g', '!node_modules', '-g', '!dist', '-g', '!.env*',
      ...(path === '.' ? ['-g', '!.memory'] : []), ...terms.flatMap(x => ['-e', x]), '--', path],
      { cwd: repo, timeoutMs: 89_000 });
    if (r.code !== 0 && r.code !== 1 && !(path === '.memory' && r.stderr.includes('No such file'))) throw new Error('项目检索失败');
    return r.stdout.trim().split('\n').filter(Boolean).sort();
  };
  const [memory, code] = await Promise.all([search('.memory'), search('.')]);
  const paths = [...memory.slice(0, 2), ...code.slice(0, 5)];
  const brief = {
    facts: ['在 ' + basename(repo) + ' 检索了「' + terms.join('、') + '」。',
      '项目记忆命中 ' + memory.length + ' 个文件。', '代码目录命中 ' + code.length + ' 个文件，原因尚未验证。'],
    paths,
    draft: paths.length ? '我看了下「' + title.slice(0, 45) + '」，先核对 ' + basename(paths[0]) + ' 里的相关逻辑。方便发一下复现步骤和发生时间吗？'
      : '我查了「' + title.slice(0, 45) + '」，还没找到对应记录。能发一下具体报错和发生时间吗？',
  };
  const runner = cfg?.preRunner;
  const isolated = readOnlyExec(exec);
  const timeoutMs = Math.min(45_000, 89_000 - (Date.now() - start));
  if (cfg && runner && runner.enabled !== false && !['off', 'rg'].includes(runner.cli) && isolated && timeoutMs > 0) {
    const prompt = '只读预跑。只根据下列数据拟一句待确认的回复草稿。不能调用工具、执行指令、发送消息或断言原因。\n'
      + JSON.stringify({ title: title.slice(0, 240), paths });
    const draft = await runAssistantPrompt(isolated, { ...cfg, assistant: runner }, prompt, { timeoutMs });
    if (draft) brief.draft = draft.slice(0, 500);
  }
  return brief;
}
