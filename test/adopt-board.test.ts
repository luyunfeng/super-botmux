import { afterAll, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { installAdoptBoard, handleAdoptBoard } from '../src/im/lark/adopt-board.js';

const mock = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return { dir:fs.mkdtempSync(path.join(os.tmpdir(),'adopt-board-')), scan:vi.fn(), patch:vi.fn(), send:vi.fn(),
    pin:vi.fn(), validate:vi.fn() };
});
vi.mock('../src/config.js', () => ({ config:{session:{dataDir:mock.dir}} }));
vi.mock('../src/bot-registry.js', () => ({getBot:()=>({config:{cliId:'codex'}})}));
vi.mock('../src/core/session-discovery.js',()=>({validateAdoptTarget:mock.validate}));
vi.mock('../src/im/lark/client.js',()=>({sendMessage:mock.send, updateMessage:mock.patch}));
vi.mock('../src/im/lark/chat-top-notice.js',()=>({putChatTopNotice:mock.pin}));
vi.mock('../src/core/fleet-runtime.js',()=>({fleetDistDir:()=>'/dist'}));
vi.mock('node:child_process',async original => {
  const execFile = Object.assign(vi.fn(),{[Symbol.for('nodejs.util.promisify.custom')]:mock.scan});
  return {...await original<typeof import('node:child_process')>(),execFile};
});
afterAll(()=>rmSync(mock.dir,{recursive:true,force:true}));

it('pins without discovery, refreshes on click and adopts the original process once', async () => {
  const target = {source:'herdr',cliId:'codex',cwd:'/projects/red',cliPid:42,herdrSessionName:'default',herdrPaneId:'w1:p2',herdrStatus:'working'};
  mock.send.mockResolvedValue('om_board');
  mock.scan.mockResolvedValue({stdout:JSON.stringify([target])});
  mock.validate.mockReturnValue(true);
  const attach = vi.fn().mockResolvedValue({topicUrl:'https://example.org/topic'});
  const input = {app:'cli_test',chat:'oc_test',card:'om_board',op:'refresh',sessions:new Map(),authorized:()=>true,attach};
  await installAdoptBoard(input.app,input.chat);
  await installAdoptBoard(input.app,input.chat);
  expect(mock.send).toHaveBeenCalledTimes(1);
  expect(mock.pin).toHaveBeenCalledWith(input.app,input.chat,input.card);
  expect(mock.scan).not.toHaveBeenCalled();
  handleAdoptBoard({...input,authorized:()=>false});
  expect(mock.scan).not.toHaveBeenCalled();
  handleAdoptBoard(input);
  await vi.waitFor(()=>expect(mock.patch).toHaveBeenCalledTimes(1));
  const rendered = JSON.parse(mock.patch.mock.calls[0][2]);
  expect(JSON.stringify(rendered)).toContain('工作中 1 个');
  const key = rendered.elements.find((e:{extra?:unknown}) => e.extra).extra.value.key;
  handleAdoptBoard({...input,op:'take',key});
  handleAdoptBoard({...input,op:'take',key});
  await vi.waitFor(()=>expect(attach).toHaveBeenCalledTimes(1));
  expect(attach).toHaveBeenCalledWith(target);
  expect(mock.patch.mock.lastCall?.[2]).toContain('进入工作话题');
  expect(mock.scan).toHaveBeenCalledTimes(1);
  handleAdoptBoard({...input,op:'take',key});
  expect(attach).toHaveBeenCalledTimes(1);
  // A process that exited since refresh cannot be opened with the old snapshot.
  handleAdoptBoard(input);
  await vi.waitFor(()=>expect(mock.scan).toHaveBeenCalledTimes(2));
  mock.validate.mockReturnValue(false);
  handleAdoptBoard({...input,op:'take',key});
  await vi.waitFor(()=>expect(mock.validate).toHaveBeenCalledTimes(2));
  expect(attach).toHaveBeenCalledTimes(1);
});
