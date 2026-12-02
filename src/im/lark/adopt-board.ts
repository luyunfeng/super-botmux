import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveCliSpawn } from '../../core/self-spawn.js';
import { fleetDistDir } from '../../core/fleet-runtime.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../config.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { getBot } from '../../bot-registry.js';
import { validateAdoptTarget, type AdoptableSession } from '../../core/session-discovery.js';
import type { DaemonSession } from '../../core/types.js';
import { sendMessage, updateMessage } from './client.js';
import { putChatTopNotice } from './chat-top-notice.js';

type Snapshot = { at: number; targets: AdoptableSession[] };
const snapshots = new Map<string, Snapshot>();
const busy = new Set<string>();
const pageSize = 5;

function file(app: string, chat: string) {
  const dir = join(config.session.dataDir, 'adopt-boards');
  mkdirSync(dir, { recursive: true });
  return join(dir, createHash('sha256').update(JSON.stringify([app, chat])).digest('hex'));
}
function current(app: string, chat: string) {
  const path = file(app, chat);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}
const text = (content: string) => ({ tag: 'plain_text', content });
const targetKey = (s: AdoptableSession) => createHash('sha256').update(JSON.stringify([
  s.herdrSessionName, s.herdrPaneId, s.cliPid, s.sessionId, s.cwd, s.startedAt,
])).digest('hex').slice(0, 32);
const states: Record<string, string> = { working: '工作中', blocked: '等输入', idle: '空闲', done: '已结束本轮' };

export function renderAdoptBoard(chat: string, snapshot?: Snapshot, requestedPage = 0, notice?: string, topicUrl?: string) {
  const button = (label: string, op: string, extra = {}) => ({
    tag: 'button', text: text(label), type: op === 'take' ? 'primary' : 'default',
    value: { action: 'adopt_board', chat, op, ...extra },
  });
  const row = (content: string) => ({ tag: 'div', text: text(content) });
  const elements: object[] = [];
  if (notice) elements.push(row(notice));
  if (topicUrl) elements.push({ tag: 'action', actions: [{tag:'button',text:text('进入工作话题'),url:topicUrl,type:'primary'}] });
  elements.push({ tag: 'action', actions: [button('刷新现场', 'refresh')] });
  if (!snapshot) elements.push(row('点刷新，查看当前机器人可以接管的 Herdr 会话。'));
  else {
    const { targets, at } = snapshot;
    const pages = Math.max(1, Math.ceil(targets.length / pageSize));
    const page = Math.max(0, Math.min(pages - 1, Math.floor(requestedPage) || 0));
    elements.push(row(`可接管 ${targets.length} 个 · 工作中 ${targets.filter(s => s.herdrStatus === 'working').length} 个 · 更新于 ${new Date(at).toLocaleTimeString('zh-CN', {timeZone:'Asia/Shanghai'})}`));
    for (const s of targets.slice(page * pageSize, (page + 1) * pageSize)) {
      elements.push({ tag: 'div', text: text(`${s.title || s.herdrAgentName || s.cliId} · ${states[s.herdrStatus ?? ''] ?? '状态未知'}\n${s.cwd}`),
        extra: button('接管', 'take', { key: targetKey(s) }) });
    }
    if (pages > 1) elements.push({tag:'action',actions:[
      ...(page ? [button('上一页','page',{page:page-1})] : []),
      ...(page+1 < pages ? [button('下一页','page',{page:page+1})] : []),
    ]});
  }
  return JSON.stringify({ config: {wide_screen_mode:true, update_multi:true}, header:{template:'blue',title:text('现场 Agent')}, elements });
}

export async function installAdoptBoard(app: string, chat: string) {
  const existing = current(app, chat);
  if (existing) {
    try { await putChatTopNotice(app, chat, existing); return; }
    catch (err) {
      // Permission and transient errors must not produce duplicate cards.
      if (!(err instanceof Error) || !err.message.startsWith('message_chat_unavailable:')) throw err;
    }
  }
  const id = await sendMessage(app, chat, renderAdoptBoard(chat), 'interactive');
  atomicWriteFileSync(file(app, chat), id);
  await putChatTopNotice(app, chat, id);
}

function occupied(s: AdoptableSession, sessions: Iterable<DaemonSession>) {
  for (const ds of sessions) {
    if (ds.session.status !== 'active') continue;
    const origin = ds.adoptedFrom ?? ds.session.adoptedFrom;
    if (origin?.source === 'herdr' && origin.herdrSessionName === s.herdrSessionName && origin.herdrPaneId === s.herdrPaneId) return true;
    const owned = ds.session.persistentBackendTarget;
    if (owned?.backendType === 'herdr' && owned.sessionName === s.herdrSessionName && owned.agentName && owned.agentName === s.herdrAgentName) return true;
  }
  return false;
}

export function handleAdoptBoard(input: {
  app: string; chat: string; card: string; op: unknown; page?: unknown; key?: unknown;
  sessions: Map<string, DaemonSession>; authorized: () => boolean;
  attach: (target: AdoptableSession) => Promise<false | { topicUrl?: string }>;
}) {
  const {app, chat, card, op} = input;
  const toast = (content: string) => ({toast:{type:'info',content}});
  if (!input.authorized() || current(app,chat) !== card) return toast('这张接管卡已失效或当前用户无权操作');
  const snapshot = snapshots.get(card);
  const fresh = snapshot && Date.now() - snapshot.at < 10 * 60_000 ? snapshot : undefined;
  if (busy.has(card)) return toast('正在处理上一次点击');
  if (op === 'page') return JSON.parse(renderAdoptBoard(chat,fresh,Number(input.page)));
  const target = fresh?.targets.find(s => targetKey(s) === input.key);
  if (op !== 'refresh' && (op !== 'take' || !target)) return toast('现场列表已变化，请刷新后再接管');
  busy.add(card);
  // Acknowledge the Lark callback before shell discovery and network writes.
  setImmediate(async () => {
    try {
      if (!input.authorized() || current(app,chat) !== card) return;
      const cfg = getBot(app).config;
      if (op === 'refresh') {
        const scan = resolveCliSpawn(join(fleetDistDir(),'cli.js'), ['__adopt-board-scan', cfg.cliId, ...(cfg.cliRuntime?.executable ? [cfg.cliRuntime.executable] : [])]);
        const { stdout } = await promisify(execFile)(scan.command,scan.args,{timeout:30_000,maxBuffer:4*1024*1024});
        const scanned: AdoptableSession[] = JSON.parse(stdout);
        if (!input.authorized() || current(app,chat) !== card) return;
        const targets = scanned
          .filter(s => s.cliPid && !occupied(s,input.sessions.values()))
          .sort((a,b) => Number(b.herdrStatus === 'working') - Number(a.herdrStatus === 'working'));
        const next = { at:Date.now(), targets };
        await updateMessage(app,card,renderAdoptBoard(chat,next));
        snapshots.set(card,next);
      } else if (target && fresh) {
        const lock = JSON.stringify([target.herdrSessionName,target.herdrPaneId]);
        if (busy.has(lock)) return;
        busy.add(lock);
        try {
          const live = target.cliId === cfg.cliId && !occupied(target,input.sessions.values()) && validateAdoptTarget(target,cfg.cliRuntime?.executable);
          const ok = live && await input.attach(target);
          fresh.targets = fresh.targets.filter(s => targetKey(s) !== input.key);
          await updateMessage(app,card,renderAdoptBoard(chat,fresh,0,ok ? '已接管，进入群里的新话题继续。' : '未接管，刷新可查看最新现场。', ok ? ok.topicUrl : undefined));
        } finally { busy.delete(lock); }
      }
    } catch {
      await updateMessage(app,card,renderAdoptBoard(chat,undefined,0, '操作未完成，请检查 Herdr 连接或群权限后刷新。')).catch(() => {});
    } finally { busy.delete(card); }
  });
  return toast(op === 'refresh' ? '正在读取 Herdr 现场' : '正在核对并接管原会话');
}
