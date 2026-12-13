import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnTsEvalWithRepoImports } from '../helpers/ts-runner.js';
import { createAttentionInbox } from '../../plugins/deck/src/core/attention-inbox.js';
import { createExec } from '../../plugins/deck/src/core/exec.js';
import { loadConfig, saveConfig } from '../../plugins/deck/src/core/config.js';
import { createStore } from '../../plugins/deck/src/core/store.js';
import { detectContext, findCardForContext } from '../../plugins/deck/src/core/context.js';
import { buildFallbackPersonalActions, parsePersonalTriageOutput, dismissPersonalAction, loadPersonalActionsState, saveTriagedPersonalActions, visiblePersonalActions } from '../../plugins/deck/src/core/personal-actions.js';
import { fetchPersonalFeishu } from '../../plugins/deck/src/scan/feishu-personal.js';
import { preRun } from '../../plugins/deck/src/core/pre-runner.js';
import { EntryRegistry } from '../../plugins/deck/src/adapters/registry.js';
import { readArchitecture } from '../../plugins/deck/src/core/architecture.js';
import type { DeckSnapshot, Exec } from '../../plugins/deck/src/types.js';

let home: string;
const now = Date.parse('2026-12-11T10:00:00+08:00');
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'deck-inbox-')); });
afterEach(() => rmSync(home, {recursive:true,force:true}));
const snapshot = () => ({ at: now, agents: [], repos: [], attention: [], branches: [] } as unknown as DeckSnapshot);

it('uses the same real directory for card lookup, configuration and journal filtering', async () => {
  const alias = join(home, 'alias'), repo = join(home, 'repo');
  mkdirSync(repo);
  symlinkSync(repo, alias);
  saveConfig(home, {...loadConfig(home), repos:[alias, repo]});
  expect(loadConfig(home).repos).toEqual([repo]);
  const store = createStore({home});
  const card = store.createCard({title:'work', repo:alias, branch:'feature'}, {source:'user'});
  const exec: Exec = async (_cmd,args) => ({code:0,stdout:args.includes('--show-toplevel') ? alias : args.includes('branch') ? 'feature' : 'origin/main',stderr:''});
  const ctx = await detectContext({cwd:alias,exec,env:{HERDR_PANE_ID:'p',BOTMUX_SESSION_ID:'s'}});
  expect(ctx.agent).toBe('botmux:s');
  expect(findCardForContext(store.listCards(),ctx)?.id).toBe(card.id);
  for (const source of ['other','custom']) store.appendEvent({source,repo,kind:source + '.item' as 'custom.item',text:'x'});
  expect(store.queryEvents({source:'custom',repo:alias,kinds:['*.item']})).toMatchObject([{source:'custom'}]);
});

it('serializes cross-process config edits around the read as well as the write', async () => {
  await Promise.all([1,2,3,4].map(i => new Promise<void>((resolve,reject) => {
    const worker = spawnTsEvalWithRepoImports([
      "import {updateConfig} from './plugins/deck/src/core/config.ts';",
      "updateConfig(process.env.TEST_DECK_DIR, cfg => {",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,40);",
      "cfg.repos.push('/project-" + i + "'); return cfg; });",
    ].join('\n'), {env:{...process.env, TEST_DECK_DIR:home}});
    let output = '';
    worker.stderr?.on('data', d => { output += d; });
    worker.once('error',reject);
    worker.once('close',code => code ? reject(new Error(output)) : resolve());
  })));
  expect(loadConfig(home).repos.sort()).toEqual(['/project-1','/project-2','/project-3','/project-4']);
});

it('waits for a normal CLI response and publishes dynamically registered adapter metadata', async () => {
  const registry = new EntryRegistry();
  registry.register({id:'extra',keyPrefix:'x:',label:'Extra',dispatchKinds:['novel'],intervalMs:500,maxBackoffMs:5000,
    capabilities:{scanAgents:true,dispatch:true,notifyOnTurnDone:false},dispatch:async()=>undefined,
    detectContext:env=>env.X_ID, scanAttention:async()=>[{id:'alert',kind:'question',severity:'high',title:'test'}],
    async scanAgents(){ await new Promise(resolve => setTimeout(resolve,70)); return {agents:[]}; }});
  expect(registry.detectContext({X_ID:'one'})).toBe('x:one');
  expect(registry.dispatchEntry(undefined,'novel')?.label).toBe('Extra');
  expect(registry.dispatchEntry('extra','codex')).toBeUndefined();
  expect((await registry.scan({now}))[0]).toMatchObject({scan:{health:'ok'},alerts:{value:[{id:'alert'}]}});
  const data = await readArchitecture(registry,snapshot());
  expect(data.runtime.adapters).toMatchObject([{label:'Extra',health:'ok'}]);
  expect(data.stages.find(s=>s.id===data.current)?.active).toContain('entry-extra');
});

it('reconciles a later reply, a promise and its delivery only within the same thread', async () => {
  const row = (id:string, text:string, offset:number, thread='th', bot=false) => ({
    message_id:id,chat_id:'c',thread_id:thread,create_time:String(now + offset),content:text,
    sender:{id:{open_id:id.startsWith('self')?'ou_self':'ou_t'},sender_type:bot?'app':'user'},
  });
  const sent = [row('self1','晚点发你',-1000)];
  const incoming = [row('q','请确认？',-2000),row('unrelated','能否处理？',-2000,'other')];
  const exec:Exec = async (_,args) => ({code:0,stderr:'',stdout:JSON.stringify(args.includes('auth') ?
    {identities:{user:{openId:'ou_self'}}} : {data:{messages:args.includes('--sender') ? sent : args.includes('--is-at-me') ? incoming : []}})});
  const load = async () => buildFallbackPersonalActions(await fetchPersonalFeishu(exec,'test',now,[]),now);
  expect((await load()).map(x=>x.source).sort()).toEqual(['at','promise-debt']);
  sent.push(row('self2','已处理，见附件',-500));
  const result = await load();
  expect(result.find(x=>x.id==='at:q')?.status).toBe('resolved');
  expect(result.find(x=>x.id==='at:unrelated')?.status).toBe('open');
  expect(result.some(x=>x.source==='promise-debt')).toBe(false);
  saveTriagedPersonalActions(home,result,'test',now);
  dismissPersonalAction(home,'at:unrelated',now);
  const active = async () => {
    saveTriagedPersonalActions(home,await load(),'test',now+3000);
    return visiblePersonalActions(loadPersonalActionsState(home)).active;
  };
  incoming.push(row('bot','报警？',1000,'other',true));
  expect(await active()).toEqual([]);
  incoming.push(row('human','请确认？',2000,'other'));
  expect(await active()).toMatchObject([{id:'at:human'}]);
});

it('merges external and agent requests, persists read-only briefs and keeps idle dirty work in the Friday report', async () => {
  const snap = snapshot();
  const cfg = {...loadConfig(home),preRunner:{cli:'rg'},projectRoutes:[{match:'gateway',repo:home,branch:'topic'}]};
  saveTriagedPersonalActions(home,[{source:'at',title:'gateway timeout',id:'m',createdAt:now,priority:'medium',groupKey:'at-thread:chat:th'}],'test',now);
  snap.agents = [{key:'test:1',source:'test',title:'work',cli:'cli',status:'blocked',repo:home,branch:'topic'}];
  snap.attention = [{id:'a',kind:'agent-blocked',title:'blocked',agent:'test:1',severity:'high',repo:home,branch:'topic'}];
  snap.branches = [{repo:home,repoName:'repo',name:'draft',head:'a',agents:[],dirty:1,dirtyAt:now-7200001,cleanup:'C'} as any];
  const exec:Exec = async (cmd,args,opts) => {
    expect(cmd).toBe('rg');
    expect(opts!.timeoutMs!).toBeLessThanOrEqual(90000);
    return {code:0,stdout:args.at(-1)==='.'?'gateway.ts':'.memory/incident.md',stderr:''};
  };
  const inbox = createAttentionInbox(home,exec);
  expect(inbox(snap,cfg)).toMatchObject([{priority:'P0',members:['a','office:m']},{priority:'P2'}]);
  await new Promise(resolve => setImmediate(resolve));
  const items = inbox(snap,cfg);
  expect(items[0].brief?.facts).toHaveLength(3);
  expect(JSON.parse(readFileSync(join(home,'state','friday-cleanup.json'),'utf8')).items).toHaveLength(1);
  snap.agents[0].status='working';
  snap.agents[0].branch='draft';
  expect(createAttentionInbox(home,exec)(snap,cfg)).toHaveLength(1);
});

it('reads real project memory and code without invoking an agent', async () => {
  mkdirSync(join(home,'.memory'));
  writeFileSync(join(home,'.memory','a.md'),'gateway');
  writeFileSync(join(home,'app.ts'),'gateway');
  const brief = await preRun(createExec(),home,'gateway');
  expect(brief.paths.map(x=>x.replace(/^\.\//,''))).toEqual(['.memory/a.md','app.ts']);
});

it.runIf(['linux', 'darwin'].includes(process.platform))('isolates the draft CLI and ignores previous engine results after a switch', async () => {
  const cfg = { ...loadConfig(home), projectRoutes: [{ match: 'gateway', repo: home }],
    preRunner: { enabled: false, cli: 'team-runner', model: 'small', effort: 'fast' } };
  saveTriagedPersonalActions(home, [{ source: 'at', title: 'gateway', id: 'm', createdAt: now, priority: 'medium' }], 'test', now);
  const calls: string[][] = [];
  let finish!: () => void;
  const delayed = new Promise<void>(r => { finish = r; });
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'rg') return { code: 0, stdout: 'gateway.ts', stderr: '' };
    if (args.includes('small')) await delayed;
    return { code: 0, stdout: args.includes('small') ? 'old' : 'new', stderr: '' };
  };
  const inbox = createAttentionInbox(home, exec);
  const snap = snapshot();
  inbox(snap, cfg);
  expect(calls).toHaveLength(0);
  cfg.preRunner.enabled = true;
  inbox(snap, cfg);
  await new Promise(r => setImmediate(r));
  expect(calls[2][0]).toMatch(/bwrap|sandbox-exec/);
  expect(calls[2]).toEqual(expect.arrayContaining(['team-runner', '--model', 'small', '--effort', 'fast']));
  cfg.preRunner.model = 'large';
  inbox(snap, cfg);
  await new Promise(r => setImmediate(r));
  finish();
  await new Promise(r => setImmediate(r));
  expect(inbox(snap, cfg)[0].brief).toMatchObject({ draft: 'new', paths: ['gateway.ts', 'gateway.ts'] });
  cfg.preRunner.enabled = false;
  expect(inbox(snap, cfg)[0].brief).toBeUndefined();
});

it('keeps broadcasts silent through scan, model and inbox, and counts only unanswered personal requests', async () => {
  const row = (chat_id: string, content: string, i: number, sender_type = 'user') => ({
    chat_id, message_id: chat_id + i, content, create_time: String(now - 10000 + i),
    sender: { name: '同事', sender_type, id: { open_id: 'ou_other' } },
  });
  const incoming = [
    row('class', '<at user_id="all"></at> 请提交作业', 1),
    row('class', '@_all  今天截止', 2),
    row('group', '@所有人 核心告警', 1),
    row('follow', '<at user_id="ou_self">我</at> 请确认修复进度', 1),
    row('follow', '<card> @我(ou_self)\n  请跟进</card>', 2),
    row('single', '@我(ou_self) 能否确认？', 1),
    row('single', '@_all 请确认', 2),
    row('single', '@我(ou_self) 请跟进', 3, 'app'),
    row('unknown', '请处理', 1), row('unknown', '请跟进', 2),
    ...['对的', '好的', '收到！', 'ok', '嗯', '谢谢'].map((t, i) => row('follow', '@我(ou_self) ' + t, i + 3)),
  ];
  const exec: Exec = async (_, args) => ({ code: 0, stderr: '', stdout: JSON.stringify(args.includes('auth') ?
    { identities: { user: { openId: 'ou_self' } } } : { data: { messages: args.includes('--is-at-me') ? incoming : [] } }) });
  const scan = await fetchPersonalFeishu(exec, 'test', now, []);
  const items = buildFallbackPersonalActions(scan, now);
  saveTriagedPersonalActions(home, items, 'test', now);
  const inbox = createAttentionInbox(home, exec);
  const read = () => inbox(snapshot(), loadConfig(home));
  expect(read().filter(x => x.priority === 'P0')).toMatchObject([{ officeId: 'at:follow2', title: '@我 请跟进' }]);
  expect(read().filter(x => x.priority === 'P2').map(x => x.officeId).sort()).toEqual(['at:class2', 'at:group1']);
  expect(read().find(x => x.officeId === 'at:follow2')?.detail).not.toMatch(/收到|好的|ou_|<card>|<at/);
  const model = parsePersonalTriageOutput(JSON.stringify({ items: [
    { source: 'at', id: 'at:class2', title: '生产故障', priority: 'high' },
    { source: 'at', id: 'at:follow3', title: '核心告警', priority: 'high' },
  ] }), scan, now)!;
  saveTriagedPersonalActions(home, model.items, 'test', now);
  expect(read()).toMatchObject([{ priority: 'P2', officeId: 'at:class2' }]);
  scan.sentByMe = [{ bucket: 'at', id: 'sent', chatId: 'follow', ts: now - 9999, text: '处理中' }];
  saveTriagedPersonalActions(home, buildFallbackPersonalActions(scan, now), 'test', now);
  expect(read().some(x => x.priority === 'P0')).toBe(false);
});

it('admits urgent approvals, imminent calendar events and active incidents but rejects legacy false positives', () => {
  const scan = { at: now, profile: 'test', gaps: [], tagGroups: [], flags: [], dms: [], tasks: [], meetings: [],
    timeline: [0, 20, 21].map(m => ({ kind: 'event' as const, id: 'cal-' + m, at: now + m * 60000, title: '项目评审' })),
    approvals: ['普通', '加急'].map(title => ({ kind: 'approval' as const, id: title, title })),
    atMe: ['核心告警', '线上故障', '生产故障已恢复'].map(text => ({ id: text, bucket: 'at' as const, text, ts: now, mentioned: true })),
  };
  const actions = buildFallbackPersonalActions(scan, now);
  for (const title of ['@_all 作业', '<at user_id="all"></at> 生产故障', '@老师(ou_abc) 收到', '对的']) {
    actions.push({ source: 'at', id: title, title, createdAt: now, signalAt: now, repeated: true, priority: 'high' });
  }
  saveTriagedPersonalActions(home, actions, 'test', now);
  const inbox = createAttentionInbox(home, createExec());
  const items = inbox(snapshot(), loadConfig(home));
  expect(items.filter(x => x.priority === 'P0').map(x => x.officeId).sort()).toEqual(['at:核心告警','at:线上故障','cal-20','加急'].sort());
  expect(items.filter(x => x.priority === 'P2')).toHaveLength(4);
  expect(inbox({ ...snapshot(), at: now + 1200000 }, loadConfig(home)).find(x => x.officeId === 'cal-20')?.priority).toBe('P2');
});

it('rechecks the active item and project route for manual pre-runs and shares the automatic job', async () => {
  const cfg = { ...loadConfig(home), preRunner: { cli: 'rg' }, projectRoutes: [{ match: 'gateway', repo: home }] };
  saveTriagedPersonalActions(home, [{ id: 'm', title: 'gateway', source: 'at', priority: 'medium', createdAt: now }], 'test', now);
  const calls: string[] = [];
  const inbox = createAttentionInbox(home, async (cmd, _args, opts) => {
    calls.push(cmd + ':' + opts?.cwd);
    return { code: 0, stdout: 'gateway.ts', stderr: '' };
  });
  expect(inbox(snapshot(), cfg)[0].briefKey).toBeTruthy();
  expect(inbox.requestPreRun('m', cfg, now)).toBe('running');
  await new Promise(r => setImmediate(r));
  expect(inbox.requestPreRun('m', { ...cfg, projectRoutes: [] }, now)).toBeUndefined();
  expect(inbox.requestPreRun('m', cfg, now)).toBe('started');
  await new Promise(r => setImmediate(r));
  expect(inbox(snapshot(), cfg)[0].brief?.paths).toContain('gateway.ts');
  dismissPersonalAction(home, 'm', now);
  expect(inbox.requestPreRun('m', cfg, now)).toBeUndefined();
  expect(calls).toEqual(Array(4).fill('rg:' + home));
});

it('does not mint a new P0 key when polling a pending approval with no server timestamp', () => {
  const scan = { at: now, profile: 'test', gaps: [], tagGroups: [], flags: [], dms: [], tasks: [], meetings: [],
    timeline: [], atMe: [], approvals: [{ kind: 'approval' as const, id: 'pending', title: '上线申请', urgent: true }] };
  const inbox = createAttentionInbox(home, createExec());
  for (const at of [now, now + 300000]) {
    saveTriagedPersonalActions(home, buildFallbackPersonalActions(scan, at), 'test', at);
    expect(inbox({ ...snapshot(), at }, loadConfig(home))).toMatchObject([{ priority: 'P0', since: now }]);
  }
});

it.runIf(['linux', 'darwin'].includes(process.platform))('uses agy for drafts by default and never retries outside the read-only wrapper', async () => {
  const calls: {bin: string; args: string[]}[] = [];
  const exec: Exec = async (bin, args) => {
    calls.push({bin, args});
    if (bin === 'rg') return {code:0,stdout:args.at(-1) === '.' ? 'gateway.ts' : '',stderr:''};
    return {code:1,stdout:'',stderr:'isolation unavailable'};
  };
  const result = await preRun(exec, home, 'gateway', loadConfig(home));
  expect(calls).toHaveLength(3);
  expect(calls[2].bin).toMatch(/bwrap|sandbox-exec/);
  expect(calls[2].args).toEqual(expect.arrayContaining([expect.stringMatching(/(^|\/)agy$/), '--model', 'gemini-4-neon-medium']));
  expect(result.paths).toEqual(['gateway.ts']);
  expect(result.draft).toBeTruthy();
});
