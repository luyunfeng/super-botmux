import { describe, expect, it } from 'vitest';
import { cleanScreen, createHerdrClient } from '../../plugins/deck/src/scan/herdr.js';
import { readBotmuxSessions } from '../../plugins/deck/src/scan/botmux.js';
import type { Exec, ExecResult } from '../../plugins/deck/src/types.js';

function fakeExec(reply: (args: string[]) => Partial<ExecResult>) {
  const calls: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '', ...reply(args) };
  };
  return { exec, calls };
}

const json = (result: unknown) => JSON.stringify({ id: 'x', result });

describe('herdr client', () => {
  it('parses agents, preferring foreground cwd and the stripped title', async () => {
    const { exec } = fakeExec(() => ({
      stdout: json({
        agents: [
          {
            agent: 'claude',
            agent_status: 'blocked',
            cwd: '/a',
            foreground_cwd: '/b',
            focused: true,
            name: 'fin-coder',
            pane_id: 'w1:p2Z',
            tab_id: 'w1:t2A',
            workspace_id: 'w1',
            terminal_title_stripped: '前端分支',
          },
          { agent: 'codex', agent_status: 'weird', cwd: '/c', pane_id: 'w1:p3', tab_id: 'w1:t3', workspace_id: 'w1' },
          { agent: 'x' },
        ],
      }),
    }));
    const agents = await createHerdrClient(exec).listAgents();
    expect(agents).toHaveLength(2);
    expect(agents[0]).toMatchObject({ paneId: 'w1:p2Z', kind: 'claude', status: 'blocked', cwd: '/b', name: 'fin-coder', title: '前端分支', focused: true });
    expect(agents[1]).toMatchObject({ status: 'unknown', cwd: '/c' });
  });

  it('parses workspaces and tabs', async () => {
    const { exec, calls } = fakeExec(args =>
      args[0] === 'workspace'
        ? { stdout: json({ workspaces: [{ workspace_id: 'w1', label: 'finance' }] }) }
        : { stdout: json({ tabs: [{ tab_id: 'w1:t1', workspace_id: 'w1', label: '主干' }] }) },
    );
    const client = createHerdrClient(exec);
    expect(await client.listWorkspaces()).toEqual([{ id: 'w1', label: 'finance' }]);
    expect(await client.listTabs('w1')).toEqual([{ id: 'w1:t1', workspaceId: 'w1', label: '主干' }]);
    expect(calls[1]).toEqual(['tab', 'list', '--workspace', 'w1']);
  });

  it('maps JSON errors and non-zero exits to Error with the subcommand', async () => {
    const jsonErr = fakeExec(() => ({ stdout: JSON.stringify({ error: { code: 'agent_not_found', message: 'agent target x not found' } }) }));
    await expect(createHerdrClient(jsonErr.exec).readScreen('x')).rejects.toThrow('herdr agent read: agent target x not found');
    const exit = fakeExec(() => ({ code: 2, stderr: 'boom\nmore' }));
    await expect(createHerdrClient(exit.exec).listAgents()).rejects.toThrow('herdr agent list: boom');
    const timeout = fakeExec(() => ({ code: -1, stderr: 'timeout after 8000ms' }));
    await expect(createHerdrClient(timeout.exec).prompt('a', 'hi')).rejects.toThrow(/herdr agent prompt/);
  });

  it('falls back to the visible screen when herdr refuses history for a working agent', async () => {
    const { exec, calls } = fakeExec(args =>
      args.includes('recent')
        ? { code: 1, stdout: JSON.stringify({ error: { code: 'agent_not_idle', message: 'cannot read 60 lines while w8:p13 is working' } }) }
        : { stdout: '● 正在跑测试\n' },
    );
    await expect(createHerdrClient(exec).readScreen('w8:p13', 60)).resolves.toBe('● 正在跑测试\n');
    expect(calls.map(a => a[a.indexOf('--source') + 1])).toEqual(['recent', 'visible']);
  });

  it('reports availability without throwing', async () => {
    expect(await createHerdrClient(fakeExec(() => ({ stdout: json({ workspaces: [] }) })).exec).available()).toBe(true);
    expect(await createHerdrClient(fakeExec(() => ({ code: -1 })).exec).available()).toBe(false);
  });

  it('builds write commands and maps deck key names', async () => {
    const { exec, calls } = fakeExec(args =>
      args[0] === 'tab' ? { stdout: json({ tab: { tab_id: 'w1:t9' }, root_pane: { pane_id: 'w1:p9' } }) } : {},
    );
    const client = createHerdrClient(exec, { bin: '/opt/herdr' });
    await client.prompt('w1:p2', '继续');
    await client.sendKeys('w1:p2', ['Enter', 'Escape', 'y', 'C-c']);
    await client.focus('w1:p2');
    const tab = await client.createTab({ workspaceId: 'w1', cwd: '/repo', label: 'T42' });
    await client.startAgent({ name: 'worker', kind: 'claude', paneId: tab.paneId, timeoutMs: 20_000 });
    expect(tab).toEqual({ tabId: 'w1:t9', paneId: 'w1:p9' });
    expect(calls).toEqual([
      ['agent', 'prompt', 'w1:p2', '继续'],
      ['agent', 'send-keys', 'w1:p2', 'enter', 'esc', 'y', 'ctrl+c'],
      ['agent', 'focus', 'w1:p2'],
      ['tab', 'create', '--workspace', 'w1', '--cwd', '/repo', '--label', 'T42', '--no-focus'],
      ['agent', 'start', 'worker', '--kind', 'claude', '--pane', 'w1:p9', '--timeout', '20000'],
    ]);
  });

  it('closes a tab and shields a prompt that starts with -- from option parsing', async () => {
    const { exec, calls } = fakeExec(() => ({}));
    const client = createHerdrClient(exec);
    await client.closeTab!('w1:t9');
    await client.prompt('w1:p2', '--wait 然后继续');
    await client.prompt('w1:p2', '-x hello');
    expect(calls).toEqual([
      ['tab', 'close', 'w1:t9'],
      ['agent', 'prompt', 'w1:p2', ' --wait 然后继续'],
      ['agent', 'prompt', 'w1:p2', '-x hello'],
    ]);
  });

  it('parses state_change_seq into stateSeq', async () => {
    const { exec } = fakeExec(() => ({
      stdout: json({ agents: [{ pane_id: 'w1:p1', agent_status: 'idle', state_change_seq: 42 }, { pane_id: 'w1:p2', agent_status: 'idle' }] }),
    }));
    const agents = await createHerdrClient(exec).listAgents();
    expect(agents.map(a => a.stateSeq)).toEqual([42, undefined]);
  });

  it('fails createTab when ids are missing', async () => {
    const { exec } = fakeExec(() => ({ stdout: json({}) }));
    await expect(createHerdrClient(exec).createTab({ cwd: '/r' })).rejects.toThrow('herdr tab create');
  });

  it('renames pane and tab with Chinese labels and parses pane_count', async () => {
    const { exec, calls } = fakeExec(args => {
      if (args[0] === 'tab' && args[1] === 'list') {
        return { stdout: json({ tabs: [{ tab_id: 'w1:t2', workspace_id: 'w1', label: '老名字', pane_count: 1 }] }) };
      }
      return {};
    });
    const client = createHerdrClient(exec);
    const tabs = await client.listTabs('w1');
    expect(tabs).toEqual([{ id: 'w1:t2', workspaceId: 'w1', label: '老名字', paneCount: 1 }]);
    await client.renamePane!('w1:p9', '导出模块重构');
    await client.renameTab!('w1:t2', '导出模块重构');
    expect(calls.slice(1)).toEqual([
      ['pane', 'rename', 'w1:p9', '导出模块重构'],
      ['tab', 'rename', 'w1:t2', '导出模块重构'],
    ]);
  });
});

describe('cleanScreen', () => {
  const claude = [
    '\u001b[2m╭────────────────────────────────────────╮\u001b[0m',
    '● 已修改 src/cli.ts，新增 --json 选项',
    '',
    '',
    '● Bash(bun run build)',
    '  ⎿  构建成功',
    '╭────────────────────────────────────────╮',
    '│ > ',
    '╰────────────────────────────────────────╯',
    '❯',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    '  ? for shortcuts',
    '  esc to interrupt · 12.3k tokens',
  ].join('\n');

  it('drops chrome and ANSI, keeps the work lines', () => {
    const out = cleanScreen(claude);
    expect(out).toContain('已修改 src/cli.ts');
    expect(out).toContain('构建成功');
    expect(out).not.toMatch(/bypass|shortcuts|interrupt|tokens|\u001b|[╭╰│]/);
    expect(out).not.toMatch(/\n\n\n/);
  });

  it('keeps the tail of a long codex screen within limits', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `step ${i} ${'x'.repeat(150)}`);
    const out = cleanScreen(`${lines.join('\n')}\n› \n`);
    expect(out.split('\n').length).toBeLessThanOrEqual(12);
    expect(out.length).toBeLessThanOrEqual(1200);
    expect(out).toContain('step 39');
    expect(out).not.toContain('step 5 ');
  });

  it('returns empty for chrome-only screens', () => {
    expect(cleanScreen('───────\n❯\n? for shortcuts\n')).toBe('');
  });
});

describe('botmux sessions', () => {
  it('flattens daemons, skips closed sessions and throws on failure', async () => {
    const body = {
      daemons: [
        {
          larkAppId: 'cli_a',
          sessions: [
            {
              identity: { sessionId: 's1', larkAppId: 'cli_a', botName: '小A', feishuThreadLink: 'https://t/1', feishuChatLink: 'https://c/1' },
              cli: { id: 'claude-code' },
              backend: { type: 'tmux', adopted: true },
              liveness: 'alive',
              turn: 'working',
              closed: false,
              lastActivityAt: 5,
              workingDirectory: '/repo',
            },
            { identity: { sessionId: 's2' }, closed: true },
          ],
        },
      ],
    };
    const { exec } = fakeExec(() => ({ stdout: JSON.stringify(body) }));
    const sessions = await readBotmuxSessions(exec, '/bin/botmux');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionId: 's1', botName: '小A', threadUrl: 'https://t/1', cli: 'claude-code', adopted: true, turn: 'working', workingDirectory: '/repo' });
    await expect(readBotmuxSessions(fakeExec(() => ({ code: 1, stderr: 'down' })).exec, 'b')).rejects.toThrow('botmux observe');
    await expect(readBotmuxSessions(fakeExec(() => ({ stdout: 'nope' })).exec, 'b')).rejects.toThrow('botmux observe');
  });
});
