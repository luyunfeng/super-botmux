import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, type CliDeps } from '../../plugins/deck/src/cli/run.js';
import cliCommands, { CLI_COMMANDS } from '../../plugins/deck/src/cli/index.js';
import { createExec } from '../../plugins/deck/src/core/exec.js';
import { createStore } from '../../plugins/deck/src/core/store.js';
import type { Exec, Recap, RecapInput, RecapRange, RepoScan } from '../../plugins/deck/src/types.js';

let tmp: string;
let home: string;
let clock: number;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'deck-cli-'));
  home = join(tmp, 'deck');
  clock = Date.parse('2026-12-03T10:00:00Z');
  USER_ENV = { HOME: tmp, BOTMUX_PLUGIN_HOME: join(tmp, 'plugin') };
  AGENT_ENV = { ...USER_ENV, CLAUDECODE: '1', HERDR_PANE_ID: 'w1:p2' };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const noGit: Exec = async () => ({ code: 128, stdout: '', stderr: 'not a git repository' });
let USER_ENV: NodeJS.ProcessEnv;
let AGENT_ENV: NodeJS.ProcessEnv;

async function run(argv: string[], extra: Partial<CliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: s => out.push(s), err: s => err.push(s) }, {
    env: USER_ENV,
    cwd: tmp,
    exec: noGit,
    now: () => clock,
    home,
    ...extra,
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function makeRepo(branch: string): string {
  const dir = join(tmp, 'work', 'my-repo');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-c', 'init.defaultBranch=master', 'init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  return dir;
}

const store = () => createStore({ home, tz: 'Asia/Shanghai', now: () => clock });

describe('cards', () => {
  it('adds a card as todo by default and writes BOARD.md and README.md', async () => {
    const r = await run(['add', '修复', '接管', '--kind', 'fix']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('T-0001');
    expect(store().getCard('1')).toMatchObject({ title: '修复 接管', status: 'todo', kind: 'fix' });
    expect(readFileSync(join(home, 'BOARD.md'), 'utf8')).toContain('T-0001 修复 接管');
    expect(existsSync(join(home, 'README.md'))).toBe(true);
  });

  it('rejects bad input with exit 1 or 2 and a Chinese message', async () => {
    expect((await run(['add'])).code).toBe(2);
    const badKind = await run(['add', 'x', '--kind', 'nope']);
    expect(badKind).toMatchObject({ code: 2 });
    expect(badKind.err).toContain('不认识的类型');
    const missing = await run(['move', 'T-9', 'doing']);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('找不到卡片');
    expect((await run(['add', 'x', '--nope'])).code).toBe(2);
    expect((await run(['frobnicate'])).code).toBe(2);
  });

  it('moves a card and records the transition', async () => {
    await run(['add', 'x']);
    const r = await run(['move', 't1', 'doing']);
    expect(r.out).toBe('T-0001 待办 → 进行中');
    expect(store().getCard('T-1')?.status).toBe('doing');
  });

  it('lets a user finish a card and sets the outcome', async () => {
    await run(['add', 'x']);
    await run(['done', 'T-1', '--outcome', '好了']);
    expect(store().getCard('T-1')).toMatchObject({ status: 'done', outcome: '好了' });
  });

  it('moves to review instead of done when an agent finishes a card', async () => {
    await run(['add', 'x']);
    const r = await run(['done', 'T-1', '--outcome', '做完了'], { env: AGENT_ENV });
    expect(r.out).toBe('已移到「等我验收」，由你确认完成。');
    const card = store().getCard('T-1');
    expect(card).toMatchObject({ status: 'review', outcome: '做完了' });
    expect(card?.doneAt).toBeUndefined();
    const moved = await run(['move', 'T-1', 'done'], { env: AGENT_ENV });
    expect(moved.out).toContain('等我验收');
    expect(store().getCard('T-1')?.status).toBe('review');
  });

  it('honours DECK_ACTOR=user inside an agent environment', async () => {
    await run(['add', 'x']);
    await run(['done', 'T-1'], { env: { ...AGENT_ENV, DECK_ACTOR: 'user' } });
    expect(store().getCard('T-1')?.status).toBe('done');
  });

  it('lists cards, filters by status, and prints JSON', async () => {
    await run(['add', 'a']);
    await run(['add', 'b', '--status', 'doing']);
    const all = await run(['ls']);
    expect(all.out.split('\n')).toHaveLength(2);
    const doing = await run(['ls', '--status', 'doing']);
    expect(doing.out).toContain('b');
    expect(doing.out).not.toContain('T-0001');
    const json = JSON.parse((await run(['ls', '--json'])).out);
    expect(json.cards).toHaveLength(2);
    expect((await run(['ls', '--status', 'bogus'])).code).toBe(2);
  });

  it('shows a card with its body and timeline', async () => {
    await run(['add', 'x', '--body', '## 笔记\n内容', '--due', '2026-12-09']);
    await run(['note', 'T-1', '补充一句']);
    const r = await run(['show', 'T-1']);
    expect(r.out).toContain('T-0001 x');
    expect(r.out).toContain('截止：2026-12-09');
    expect(r.out).toContain('内容');
    expect(r.out).toContain('补充一句');
    expect(JSON.parse((await run(['show', 'T-1', '--json'])).out).events.length).toBeGreaterThan(0);
  });
});

describe('journal commands', () => {
  it('logs a report with inferred tags and the caller identity', async () => {
    const repo = makeRepo('fix/T-1-adopt');
    await run(['add', 'x', '--repo', repo, '--branch', 'fix/T-1-adopt']);
    const r = await run(['log', '修复了残留根消息'], { env: AGENT_ENV, cwd: repo, exec: createExec() });
    expect(r.code).toBe(0);
    const [ev] = store().queryEvents({ kinds: ['report'] });
    expect(ev).toMatchObject({
      source: 'agent', card: 'T-0001', agent: 'herdr:w1:p2', branch: 'fix/T-1-adopt', tags: ['fix'],
    });
    expect(ev.repo).toMatch(/my-repo$/);
    expect(ev.agentLabel).toBe('claude · my-repo@fix/T-1-adopt');
  });

  it('uses explicit tags and card when given', async () => {
    await run(['add', 'x']);
    await run(['log', '修复了', '--card', '1', '--tag', 'docs,Test']);
    expect(store().queryEvents({ kinds: ['report'] })[0]).toMatchObject({ source: 'user', card: 'T-0001', tags: ['docs', 'test'] });
    expect((await run(['log', 'x', '--card', 'T-77'])).code).toBe(1);
  });

  it('records a question tagged for the attention list', async () => {
    const r = await run(['ask', '用方案 A 还是 B？']);
    expect(r.out).toContain('等你回应');
    expect(store().queryEvents({ kinds: ['question'] })[0]).toMatchObject({ text: '用方案 A 还是 B？', tags: ['question'] });
  });
});

describe('context and link', () => {
  it('finds the card from the git branch and prints it', async () => {
    const repo = makeRepo('fix/T-1-adopt');
    await run(['add', '修接管']);
    const r = await run(['context'], { cwd: repo, exec: createExec(), env: AGENT_ENV });
    expect(r.out).toContain('分支：fix/T-1-adopt');
    expect(r.out).toContain('卡片：T-0001');
    const json = JSON.parse((await run(['context', '--json'], { cwd: repo, exec: createExec() })).out);
    expect(json.card.id).toBe('T-0001');
    expect(json.context.isAgent).toBe(false);
  });

  it('does not attach other agents on the default branch to a card by branch name', async () => {
    const repo = makeRepo('master');
    await run(['add', '主干上的活', '--here'], { cwd: repo, exec: createExec(), env: AGENT_ENV });
    const other = { ...AGENT_ENV, HERDR_PANE_ID: 'w9:p9' };
    expect((await run(['context'], { cwd: repo, exec: createExec(), env: other })).out).toContain('没有对应卡片');
    await run(['log', '顺手修了个错别字'], { cwd: repo, exec: createExec(), env: other });
    expect(store().queryEvents({ kinds: ['report'] })[0].card).toBeUndefined();
    expect((await run(['context'], { cwd: repo, exec: createExec(), env: AGENT_ENV })).out).toContain('卡片：T-0001');
  });

  it('suggests creating a card when none matches', async () => {
    expect((await run(['context'])).out).toContain('没有对应卡片');
  });

  it('links the current repo, branch and agent with --here', async () => {
    const repo = makeRepo('feat/work');
    await run(['add', 'x']);
    const r = await run(['link', 'T-1', '--here'], { cwd: repo, exec: createExec(), env: AGENT_ENV });
    expect(r.code).toBe(0);
    const card = store().getCard('T-1')!;
    expect(card.branch).toBe('feat/work');
    expect(card.repo).toMatch(/my-repo$/);
    expect(card.agents).toEqual(['herdr:w1:p2']);
    const again = await run(['link', 'T-1', '--agent', 'herdr:w1:p2']);
    expect(again.code).toBe(0);
    expect(store().getCard('T-1')!.agents).toEqual(['herdr:w1:p2']);
  });

  it('adds a card from the current branch with --here and refuses outside git', async () => {
    const repo = makeRepo('feat/work');
    await run(['add', '新活', '--here'], { cwd: repo, exec: createExec() });
    expect(store().getCard('T-1')).toMatchObject({ branch: 'feat/work' });
    await run(['add', '我手上的活', '--here'], { cwd: repo, exec: createExec(), env: AGENT_ENV });
    expect(store().getCard('T-2')!.agents).toEqual(['herdr:w1:p2']);
    expect((await run(['add', 'y', '--here'])).code).toBe(1);
    expect((await run(['link', 'T-1'])).code).toBe(2);
  });
});

describe('recap and branches via injected modules', () => {
  const range = (): RecapRange => ({ name: 'today', from: clock - 1000, to: clock + 1000, label: '今天' });
  const recap = (): Recap => ({
    range: range(), doneCards: [], fixes: ['修了一个 bug'], features: [], commitsByRepo: [], agentTurns: [],
    unfiled: [], branchIssues: [], quip: '还行。', markdown: '# 战报\n修了一个 bug',
  });
  const seen: RecapInput[] = [];
  const loadRecap = async () => ({
    recapRange: (name: string) => ({ ...range(), name: name as RecapRange['name'] }),
    buildRecap: (input: RecapInput) => (seen.push(input), recap()),
  });

  it('prints a compact recap, markdown or JSON and passes events and config through', async () => {
    await run(['add', 'x']);
    const human = await run(['recap'], { loadRecap });
    expect(human.out).toContain('修了一个 bug');
    expect(seen[0]).toMatchObject({ tz: 'Asia/Shanghai', tone: 'snark' });
    expect(seen[0].events.length).toBeGreaterThan(0);
    expect((await run(['recap', '7d', '--md'], { loadRecap })).out).toBe('# 战报\n修了一个 bug');
    expect(JSON.parse((await run(['recap', '--json'], { loadRecap })).out).quip).toBe('还行。');
    expect((await run(['recap', 'lastyear'], { loadRecap })).code).toBe(2);
  });

  it('flags merged, stale and dirty branches from a scan', async () => {
    const day = 86_400_000;
    const scan: RepoScan = {
      path: '/r/app', name: 'app', defaultBranch: 'master',
      branches: [
        { name: 'master', head: 'a', subject: '', lastCommitAt: clock, ahead: 0, behind: 0, merged: true, isDefault: true },
        { name: 'fix/merged', head: 'b', subject: '', lastCommitAt: clock, ahead: 0, behind: 2, merged: true, isDefault: false },
        { name: 'feat/old', head: 'c', subject: '', lastCommitAt: clock - 9 * day, ahead: 3, behind: 0, merged: false, isDefault: false },
        { name: 'feat/fresh', head: 'd', subject: '', lastCommitAt: clock - day, ahead: 0, behind: 0, merged: false, isDefault: false },
        { name: 'feat/wip', head: 'e', subject: '', lastCommitAt: clock, ahead: 1, behind: 0, merged: false, isDefault: false },
      ],
      worktrees: [{ path: '/r/wip', branch: 'feat/wip', head: 'e', detached: false, prunable: false, dirty: 2, isMain: false }],
    };
    const loadGit = async () => ({ scanRepo: async () => scan });
    const cfgFile = await run(['repo', 'add', tmp]);
    expect(cfgFile.code).toBe(0);
    const r = await run(['branches', '--json'], { loadGit });
    const names = JSON.parse(r.out)[0].branches.map((b: { name: string; flags: string[] }) => [b.name, b.flags]);
    expect(names).toEqual([
      ['fix/merged', ['merged']],
      ['feat/old', ['stale']],
      ['feat/wip', ['dirty']],
    ]);
    const human = await run(['branches'], { loadGit });
    expect(human.out).toContain('feat/old');
    expect(human.out).not.toContain('feat/fresh');
  });

  it('asks for a tracked repo when there is none', async () => {
    const r = await run(['branches'], { loadGit: async () => ({ scanRepo: async () => ({}) as RepoScan }) });
    expect(r.code).toBe(1);
    expect(r.err).toContain('deck repo add');
  });
});

describe('repo, config, open', () => {
  it('adds, lists and removes repos', async () => {
    expect((await run(['repo', 'add', tmp])).out).toContain(tmp);
    expect((await run(['repo', 'ls'])).out).toBe(tmp);
    expect((await run(['repo', 'add', join(tmp, 'missing')])).code).toBe(1);
    await run(['repo', 'rm', tmp]);
    expect((await run(['repo', 'ls'])).out).toContain('没有');
    expect((await run(['repo', 'rm', tmp])).code).toBe(1);
  });

  it('reads and writes config values', async () => {
    expect((await run(['config', 'get', 'web.port'])).out).toBe('9388');
    expect((await run(['config', 'set', 'tone', 'plain'])).code).toBe(0);
    expect((await run(['config', 'get', 'tone'])).out).toBe('plain');
    const bad = await run(['config', 'set', 'web.port', 'abc']);
    expect(bad.code).toBe(1);
    expect((await run(['config', 'get', 'nope'])).code).toBe(1);
  });

  it('prints the web address with the token, or explains the service is down', async () => {
    const down = await run(['open']);
    expect(down.code).toBe(1);
    expect(down.err).toContain('botmux plugin service start deck');
    mkdirSync(join(tmp, 'plugin', 'private'), { recursive: true });
    writeFileSync(join(tmp, 'plugin', 'private', 'web-token'), 'abc123\n');
    expect((await run(['open'])).out).toBe('http://127.0.0.1:9388/?t=abc123');
    await run(['config', 'set', 'web.publicUrl', 'https://deck.example.com/']);
    expect((await run(['open'])).out).toBe('https://deck.example.com/?t=abc123');
  });
});

describe('install', () => {
  it('copies the skill, keeps a differing file unless forced, and refuses the shim from source', async () => {
    const target = join(tmp, '.claude', 'skills', 'deck', 'SKILL.md');
    const first = await run(['install', '--claude-skill']);
    expect(first.code).toBe(0);
    expect(readFileSync(target, 'utf8')).toMatch(/^---\nname: deck/);
    expect((await run(['install', '--claude-skill'])).out).toContain('已是最新');
    writeFileSync(target, 'mine');
    const clash = await run(['install', '--claude-skill']);
    expect(clash.code).toBe(1);
    expect(clash.out).toContain('--force');
    expect(readFileSync(target, 'utf8')).toBe('mine');
    await run(['install', '--claude-skill', '--force']);
    expect(readFileSync(target, 'utf8')).toMatch(/^---\nname: deck/);
    const shim = await run(['install', '--shim']);
    expect(shim.code).toBe(1);
    expect(shim.out).toContain('源码');
    expect(existsSync(join(tmp, '.local', 'bin', 'deck'))).toBe(false);
  });
});

describe('board and help', () => {
  it('prints the board, help, and defaults to the board without arguments', async () => {
    await run(['add', '一件事', '--status', 'doing']);
    const board = await run([]);
    expect(board.out).toContain('# 指挥台看板');
    expect(board.out).toContain('T-0001 一件事');
    expect(JSON.parse((await run(['board', '--json'])).out).cards).toHaveLength(1);
    expect((await run(['--help'])).code).toBe(0);
  });
});

describe('botmux plugin commands', () => {
  it('runs a subcommand through the plugin wrapper and returns its text', async () => {
    const cmds = cliCommands as Record<string, { run(ctx: { args: string[] }): Promise<string | number> }>;
    expect(CLI_COMMANDS.map(c => c.name)).toContain('deck:board');
    process.env.DECK_HOME = home;
    try {
      const added = await cmds['deck:add'].run({ args: ['来自插件'] });
      expect(String(added)).toContain('已建卡');
      expect(String(await cmds['deck:ls'].run({ args: [] }))).toContain('来自插件');
    } finally {
      delete process.env.DECK_HOME;
    }
  });
});

it('keeps the service-owned scene intact across CLI writes', async () => {
  await run(['add', 'one']);
  const path = join(home, 'BOARD.md');
  writeFileSync(path, 'active scene and attention');
  for (const args of [['add', 'two'], ['move','1','doing'], ['note','1','x'], ['link','1','--agent','x:1'], ['done','1']]) {
    expect((await run(args)).code).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe('active scene and attention');
  }
});
