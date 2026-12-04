import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpHandler, isEntryPoint } from '../../plugins/deck/src/mcp/server.js';
import { createExec } from '../../plugins/deck/src/core/exec.js';
import { createStore } from '../../plugins/deck/src/core/store.js';

let tmp: string;
let repo: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'deck-mcp-'));
  repo = join(tmp, 'app');
  mkdirSync(repo);
  execFileSync('git', ['-c', 'init.defaultBranch=master', 'init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'symbolic-ref', 'HEAD', 'refs/heads/fix/T-1-x']);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const store = createStore({ home: join(tmp, 'deck'), tz: 'Asia/Shanghai' });
  const { handle } = createMcpHandler({ store, exec: createExec(), env: { BOTMUX_SESSION_ID: 'sess1' }, cwd: repo });
  let id = 0;
  const rpc = async (method: string, params?: Record<string, unknown>) =>
    (await handle({ jsonrpc: '2.0', id: ++id, method, params })) as { result?: any; error?: any };
  const call = async (name: string, args: Record<string, unknown>) => (await rpc('tools/call', { name, arguments: args })).result;
  return { store, handle, rpc, call };
}

describe('mcp entry detection', () => {
  it('treats a launch through a symlinked runtime dir as the entry point', () => {
    const root = mkdtempSync(join(tmpdir(), 'deck-mcp-entry-'));
    try {
      mkdirSync(join(root, 'dist', 'mcp'), { recursive: true });
      const real = join(root, 'dist', 'mcp', 'server.js');
      writeFileSync(real, '');
      symlinkSync(join(root, 'dist'), join(root, 'runtime'));
      const viaLink = join(root, 'runtime', 'mcp', 'server.js');
      expect(isEntryPoint(viaLink, pathToFileURL(real).href)).toBe(true);
      expect(isEntryPoint(join(root, 'other.js'), pathToFileURL(real).href)).toBe(false);
      expect(isEntryPoint(undefined, pathToFileURL(real).href)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('mcp handshake', () => {
  it('answers initialize with the client protocol version and tool capability', async () => {
    const { rpc } = setup();
    const res = await rpc('initialize', { protocolVersion: '2024-11-05' });
    expect(res.result).toMatchObject({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'deck' } });
    expect((await rpc('initialize', {})).result.protocolVersion).toBe('2025-06-18');
  });

  it('ignores notifications, answers ping, and rejects unknown methods', async () => {
    const { handle, rpc } = setup();
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect((await rpc('ping')).result).toEqual({});
    expect((await rpc('nope')).error.code).toBe(-32601);
  });

  it('lists the five deck tools with JSON schemas', async () => {
    const { rpc } = setup();
    const tools = (await rpc('tools/list')).result.tools as { name: string; inputSchema: { type: string; required: string[] } }[];
    expect(tools.map(t => t.name).sort()).toEqual(['deck_add', 'deck_ask', 'deck_context', 'deck_log', 'deck_move']);
    expect(tools.find(t => t.name === 'deck_log')!.inputSchema).toMatchObject({ type: 'object', required: ['text'] });
  });
});

describe('mcp tools', () => {
  it('deck_log writes a report event as the botmux session', async () => {
    const { call, store } = setup();
    const res = await call('deck_log', { text: '修复了残留根消息', tags: ['Fix'] });
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain('已记录');
    expect(store.queryEvents({ kinds: ['report'] })[0]).toMatchObject({
      source: 'agent', agent: 'botmux:sess1', branch: 'fix/T-1-x', tags: ['fix'], text: '修复了残留根消息',
    });
  });

  it('deck_add creates a card for this branch and deck_context then finds it', async () => {
    const { call } = setup();
    const added = await call('deck_add', { title: '修接管', kind: 'fix', here: true });
    expect(added.content[0].text).toContain('T-0001');
    const ctx = await call('deck_context', {});
    expect(ctx.content[0].text).toContain('卡片：T-0001');
    expect(ctx.content[0].text).toContain('分支：fix/T-1-x');
  });

  it('deck_move turns done into review and keeps the outcome', async () => {
    const { call, store } = setup();
    await call('deck_add', { title: 'x' });
    const res = await call('deck_move', { card: 'T-1', status: 'done', outcome: '做完了' });
    expect(res.content[0].text).toContain('等我验收');
    expect(store.getCard('T-1')).toMatchObject({ status: 'review', outcome: '做完了' });
    expect(store.getCard('T-1')!.doneAt).toBeUndefined();
  });

  it('deck_ask records a question', async () => {
    const { call, store } = setup();
    await call('deck_ask', { question: '选 A 还是 B？' });
    expect(store.queryEvents({ kinds: ['question'] })[0]).toMatchObject({ text: '选 A 还是 B？', agent: 'botmux:sess1' });
  });

  it('reports failures as isError results instead of protocol errors', async () => {
    const { call, rpc } = setup();
    expect((await call('deck_move', { card: 'T-9', status: 'review' })).isError).toBe(true);
    expect((await call('deck_move', { card: 'T-9', status: 'bogus' })).content[0].text).toContain('不认识的状态');
    expect((await call('deck_log', {})).isError).toBe(true);
    expect((await call('deck_nope', {})).isError).toBe(true);
    expect((await rpc('tools/call', { name: 'deck_log', arguments: { text: 'x', card: 'T-5' } })).error).toBeUndefined();
  });
});
