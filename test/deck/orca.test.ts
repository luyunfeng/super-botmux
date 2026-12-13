import { expect, it } from 'vitest';
import { createOrcaClient } from '../../plugins/deck/src/scan/orca.js';
import type { Exec } from '../../plugins/deck/src/types.js';

function fixture(reply: (args: string[]) => unknown) {
  const exec: Exec = async (_cmd, args) => ({
    code: 0, stdout: JSON.stringify({ok: true, result: reply(args)}), stderr: '',
  });
  return createOrcaClient(exec);
}

it('reads workspace metadata and distinguishes terminal waits from idle chats', async () => {
  const client = fixture(() => ({ worktrees: [{
    path: '/repo', branch: 'fix/item', bot: 'ops', agents: [
      { orcaSessionId: '1', address: 'term_1', agentType: 'codex', state: 'working', agentWait: {reason: 'codex-trust-workspace'} },
      { orcaSessionId: '2', address: 'orca_session_id:2', state: 'idle', prompt: 'check\nlogs', lastAssistantMessage: 'logs ready' },
      { paneKey: 'pending', state: 'needs_you' },
    ],
  }, { path: '/unused', agents: [] }] }));
  const scan = await client.scanWorkspaces();
  expect(scan.localDirs).toEqual(['/repo', '/unused']);
  expect(scan.agents).toMatchObject([
    {key: 'orca:1', paneId: 'term_1', cwd: '/repo', branch: 'fix/item', botName: 'ops', status: 'blocked'},
    {key: 'orca:2', status: 'idle', lastAsked: 'check logs', lastSaid: 'logs ready'},
    {key: 'orca:pending', status: 'needs_you'},
  ]);
});

it('reads paginated bot items with their owner and status', async () => {
  const client = fixture(args => {
    if (args[1] === 'list') return {bots: [{name: 'team'}]};
    expect(args).toContain('team');
    return args.includes('--cursor')
      ? {items: [{uid: '2', title: 'archive', status: 'done'}]}
      : {items: [{uid: '1', title: 'review', status: 'needs_you'}], nextCursor: 'next'};
  });
  expect(await client.listItems()).toMatchObject([{id: '1', bot: 'team', status: 'needs_you'}, {id: '2', status: 'done'}]);
});

it('keeps launch, chat and terminal deliveries on their respective targets', async () => {
  const calls: string[][] = [];
  const client = fixture(args => {
    calls.push(args);
    return {outcome: {kind: 'structured', handle: 'orca_session_id:7'}, prompt: {outcome: 'journaled'}};
  });
  expect(await client.launch('/a b', 'agy', 'start')).toBe('7');
  await client.prompt('orca_session_id:7', 'continue');
  await client.prompt('term_9', 'next');
  expect(calls).toEqual([
    ['agent', 'launch', '--worktree', 'path:/a b', '--agent', 'antigravity', '--prompt', 'start', '--json'],
    ['agent', 'send', '--id', 'orca_session_id:7', '--text', 'continue', '--json'],
    ['terminal', 'send', '--terminal', 'term_9', '--text', 'next', '--enter', '--json'],
  ]);
});

it('backs off malformed workspace JSON independently and resumes polling after recovery', async () => {
  const { createRegistry } = await import('../../plugins/deck/src/adapters/registry.js');
  let attempts = 0;
  let broken = true;
  const orca = createOrcaClient(async (_cmd, args) => {
    if (args[0] === 'bot') return { code: 0, stdout: '{"ok":true,"result":{"bots":[]}}', stderr: '' };
    attempts++;
    return { code: 0, stdout: broken ? '{' : '{"ok":true,"result":{"worktrees":[]}}', stderr: '' };
  });
  const registry = createRegistry({ orca });
  const scan = async (now: number) => (await registry.scan({ now }))[0];
  expect((await scan(0)).scan).toMatchObject({ health: 'error', error: expect.stringContaining('JSON') });
  await scan(39_999);
  expect(attempts).toBe(1);
  await scan(40_000);
  await scan(119_999);
  expect(attempts).toBe(2);
  broken = false;
  expect((await scan(120_000)).scan?.health).toBe('ok');
  await scan(140_000);
  expect(attempts).toBe(4);
});
