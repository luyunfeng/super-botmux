// Owner-only Feishu monitoring. The personal timeline never uses the current group as a destination.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';

const run = promisify(execFile);
const hour = 3_600_000;
const zone = 'Asia/Shanghai';
const format = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' });
const stamp = (ms: number) => format.format(ms);
const date = (ms: number) => stamp(ms).slice(0, 10);
type Row = Record<string, any>;
type Kind = '疑似漏单' | '会议' | '任务' | '待核对消息' | '已标记' | '待审批';
export interface AgendaItem { id: string; kind: Kind; title: string; at?: number; dayOnly?: boolean; url?: string }
type Read = (args: string[]) => Promise<Row>;

function timestamp(value: any): number | undefined {
  if (value && typeof value === 'object') return timestamp(value.timestamp ?? value.datetime ?? value.date);
  if (!value) return undefined;
  const s = String(value).trim();
  const ms = /^\d+$/.test(s) ? Number(s) * (s.length <= 10 ? 1000 : 1)
    : Date.parse(s.length === 10 ? s + 'T00:00:00+08:00' : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/.test(s) ? s.replace(' ', 'T') + '+08:00' : s);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function rows(reply: Row, keys: string[]): Row[] {
  const data = reply.data ?? reply;
  if (Array.isArray(data)) return data;
  for (const key of keys) if (Array.isArray(data[key])) return data[key];
  throw new Error('响应缺少事项列表');
}

function messageText(raw: unknown): string {
  if (typeof raw === 'string') {
    try { const obj = JSON.parse(raw); return typeof obj.text === 'string' ? obj.text : raw; } catch { return raw; }
  }
  return raw && typeof raw === 'object' && 'text' in raw ? String(raw.text) : '';
}

// A chat request without a reliable deadline stays in the review list.
function messageDeadline(text: string, created?: number): number | undefined {
  const m = /(?:(\d{4}-\d{2}-\d{2})|(今天|明天))\s*(\d{1,2})[:：](\d{2})\s*(?:前|截止)/u.exec(text);
  if (!m || (!m[1] && !created)) return undefined;
  const d = m[1] ?? date(created! + (m[2] === '明天' ? 24 * hour : 0));
  return timestamp(d + 'T' + m[3].padStart(2, '0') + ':' + m[4] + ':00+08:00');
}

export async function readPersonalAgenda(read: Read, owner: string, now: number, groups: string[] = []) {
  const items = new Map<string, AgendaItem>();
  const errors: string[] = [];
  const closedThreads = new Map<string, number>();
  const threadItems = new Map<string, {thread: string; at: number}>();
  const day = date(now);
  const dayStart = Date.parse(day + 'T00:00:00+08:00');
  const since = stamp(now - 48 * hour).replace(' ', 'T') + ':00+08:00';
  async function load(label: string, args: string[], keys: string[], project: (row: Row, data: Row) => AgendaItem | undefined) {
    try {
      const reply = await read(args);
      const data = reply.data ?? reply;
      if (data.has_more) errors.push(label + '还有后续分页');
      for (const row of rows(reply, keys)) {
        const item = project(row, data);
        if (item) items.set(item.id, item);
      }
    } catch { errors.push(label + '读取失败'); }
  }
  function message(row: Row): AgendaItem | undefined {
    const sender = row.sender?.id?.open_id ?? row.sender?.open_id ?? row.sender?.id;
    if (!row.message_id || row.deleted) return;
    const title = messageText(row.content ?? row.body?.content);
    const thread = row.thread_id && row.chat_id ? row.chat_id + ':' + row.thread_id : undefined;
    if (sender === owner) {
      if (thread && /^(?:已完成|已处理|已提交|已解决)[。！!\s]*$/u.test(title.trim())) closedThreads.set(thread, Math.max(closedThreads.get(thread) ?? 0, timestamp(row.create_time) ?? 0));
      return;
    }
    if (!/(?:请你|请确认|请审核|请回复|请处理|请查收|麻烦|帮忙|待确认|能否|需要你|截止|评审前|DDL|deadline|could you)/i.test(title)) return;
    if (thread) threadItems.set('im:' + row.message_id, {thread, at: timestamp(row.create_time) ?? Infinity});
    return { kind: '待核对消息', id: 'im:' + row.message_id, title, at: messageDeadline(title, timestamp(row.create_time)),
      url: row.message_app_link || 'https://applink.feishu.cn/client/message/link/open?message_id=' + encodeURIComponent(row.message_id) };
  }
  async function scanGroup(chat: string) {
    const label = '小队群 ' + chat;
    try {
      const list = await read(['im','+chat-messages-list','--chat-id',chat,'--start',since,'--no-reactions']);
      const data = list.data ?? list;
      if (data.has_more) errors.push(label + '还有后续分页');
      const messages = rows(list, ['messages','items']);
      for (const root of messages) {
        const sent = timestamp(root.create_time);
        if (!sent || now - sent < 5 * 60_000 || now - sent > 48 * hour || root.deleted || root.root_id ||
            root.mentions?.length || root.sender?.sender_type === 'app' || root.sender?.sender_type === 'bot') continue;
        const title = messageText(root.content ?? root.body?.content);
        if (!root.message_id || !/(请.{0,8}(?:确认|补|核对|跟进|提交)|麻烦|需要有人|谁能|帮忙|could someone)/iu.test(title)) continue;
        let replies = messages.filter(row => row.parent_id === root.message_id || row.root_id === root.message_id);
        if (root.thread_id) {
          const thread = await read(['im','+threads-messages-list','--thread',root.thread_id,'--order','desc','--no-reactions']);
          if ((thread.data ?? thread).has_more) { errors.push(label + '话题记录不完整'); continue; }
          replies = [...replies, ...rows(thread, ['messages','items'])];
        }
        const claimed = replies.some(r => !r.deleted && r.message_id !== root.message_id &&
          /^(?:我来(?:处理|负责|跟进|接手)|我认领|我接了|已完成|已处理|已提交|已解决)(?:[。！!，,\s]|$)/u.test(messageText(r.content ?? r.body?.content).trim()));
        const id = 'im:' + root.message_id;
        if (!claimed) items.set('group:' + id, { id: 'group:' + id, kind: '疑似漏单', title, url: root.message_app_link });
      }
    } catch { errors.push(label + '读取失败'); }
  }
  await Promise.all([
    ...[...new Set(groups)].map(scanGroup),
    load('个人日历', ['calendar', '+agenda', '--start', new Date(dayStart).toISOString(), '--end', new Date(dayStart + 48 * hour).toISOString()], ['events','items'], r => {
      if (!r.event_id || r.status === 'cancelled' || ['decline','declined'].includes(r.self_rsvp_status)) return;
      const at = timestamp(r.start_time);
      if (!at || (timestamp(r.end_time) ?? Infinity) < now) return;
      return { id: 'event:' + r.event_id + ':' + at, kind: '会议', title: r.summary || '日程', at, dayOnly: !!r.start_time?.date, url: r.app_link };
    }),
    load('个人待办', ['task','+get-my-tasks','--complete=false','--page-all'], ['tasks','items'], r => {
      if (!(r.guid ?? r.task_guid ?? r.id) || Number(r.completed_at) > 0 || r.status === 'done') return;
      return { id: 'task:' + (r.guid ?? r.task_guid ?? r.id), kind: '任务', title: r.summary ?? r.title, at: timestamp(r.due ?? r.due_time), dayOnly: r.due?.is_all_day === true, url: r.url };
    }),
    ...[['私聊','--chat-type','p2p'], ['跨群提及','--is-at-me']].map(([label,...filter]) =>
      load(label, ['im','+messages-search',...filter,'--start',since,'--page-all','--no-reactions'], ['messages','items'], message)),
    load('标记', ['im','+flag-list','--page-all'], ['flag_items'], (r,data) => {
      if (!r.item_id) return;
      const msg = r.message ?? data.messages?.find((v: Row) => v.message_id === r.item_id);
      return { id: 'flag:' + r.item_id, kind: '已标记', title: messageText(msg?.content ?? msg?.body?.content) || String(r.item_id) };
    }),
    load('待审批', ['approval','tasks','query','--params','{"topic":"1","page_size":100}'], ['tasks','items'], r =>
      r.task_id ? { id: 'approval:' + r.task_id, kind: '待审批', title: r.title || '待处理审批' } : undefined),
  ]);
  for (const [id, source] of threadItems) {
    if ((closedThreads.get(source.thread) ?? 0) > source.at) items.delete(id);
  }
  return { items: [...items.values()].sort((a,b) => (a.at ?? Infinity) - (b.at ?? Infinity) || a.id.localeCompare(b.id)), errors: errors.sort() };
}

function line(item: AgendaItem, now: number) {
  const when = item.at ? (item.dayOnly ? date(item.at) + ' 全天' : stamp(item.at)) : '时间待定';
  const overdue = item.kind === '任务' && item.at && (item.dayOnly ? date(item.at) < date(now) : item.at < now);
  return `${when}  ${item.kind}${overdue ? '（逾期）' : ''}  ${String(item.title || item.id).replace(/\s+/g, ' ').slice(0, 180)}${item.url ? '  ' + item.url : ''}`;
}

export function agendaNotices(snapshot: Awaited<ReturnType<typeof readPersonalAgenda>>, now: number) {
  const notices: Array<{key: string; text: string}> = [];
  const local = stamp(now);
  const h = Number(local.slice(11,13));
  if (h < 8 || h >= 22 || (h >= 12 && h < 14)) return notices;
  const window = h >= 18 ? '晚报' : h >= 9 && h < 12 ? '早报' : '';
  if (window) notices.push({ key: [date(now),window,...snapshot.errors].join(':'), text: '个人飞书' + window + '\n' + agendaBrief(snapshot, now) });
  for (const item of snapshot.items) {
    if (item.kind === '疑似漏单') {
      notices.push({ key: item.id, text: '无人认领，请核对\n' + line(item, now) });
      continue;
    }
    if (!item.at || (item.dayOnly && item.kind === '会议')) continue;
    const deadline = item.dayOnly ? Date.parse(date(item.at) + 'T23:59:59+08:00') : item.at;
    const remaining = deadline - now;
    const lead = item.kind === '会议' ? (remaining <= hour / 4 ? '会前15分钟' : '')
      : remaining <= hour ? '截止前1小时' : remaining <= 24 * hour ? '截止前24小时' : '';
    if (remaining > 0 && lead) notices.push({ key: [item.id,item.at,lead].join(':'), text: lead + '\n' + line(item, now) });
  }
  return notices;
}

export function agendaBrief(snapshot: Awaited<ReturnType<typeof readPersonalAgenda>>, now: number) {
  const timed = snapshot.items.filter(item => item.at);
  const lines = timed.map(item => line(item, now));
  for (const kind of ['疑似漏单','任务','待审批','已标记','待核对消息'] as const) {
    const group = snapshot.items.filter(item => !item.at && item.kind === kind);
    if (!group.length) continue;
    lines.push(`
${kind}（${group.length} 项，未提供时间）`);
    lines.push(...group.slice(0, 8).map(item => line(item, now)));
    if (group.length > 8) lines.push(`其余 ${group.length - 8} 项折叠`);
  }
  lines.push(...snapshot.errors.map(e => '覆盖缺口：' + e));
  return lines.join('\n') || '当前没有待汇总事项';
}

export async function deliverAgendaNotices(db: DatabaseSyncLike, receiver: string[], notices: ReturnType<typeof agendaNotices>,
  now: number, send: (text: string, id: string) => Promise<void>) {
  db.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, sent INTEGER NOT NULL)');
  for (const notice of notices) {
    const id = createHash('sha256').update(JSON.stringify([...receiver, notice.key])).digest('hex').slice(0, 40);
    if (db.prepare('SELECT 1 FROM receipts WHERE id=?').get(id)) continue;
    await send(notice.text, id);
    db.prepare('INSERT OR IGNORE INTO receipts VALUES (?,?)').run(id, now);
  }
  db.prepare('DELETE FROM receipts WHERE sent < ?').run(now - 7 * 24 * hour);
}

export async function personalAgenda(argv: string[], squadGroups: () => string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    profile: { type: 'string', default: 'luyunfeng-llm-wiki' }, 'notify-self': { type: 'boolean' }, once: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  const [mode = 'brief'] = positionals;
  if (values.help) { console.log('botmux personal brief|watch [--profile NAME] [--notify-self] [--once]'); return; }
  if (!['brief','watch'].includes(mode) || positionals.length > 1 || ((values['notify-self'] || values.once) && mode !== 'watch')) throw new Error('请使用 personal --help 查看参数');
  if (process.env.BOTMUX_CHAT_ID || process.env.BOTMUX_SESSION_ID) throw new Error('请在个人终端运行');
  const profile = values.profile!;
  async function lark(args: string[]) {
    let stdout: string;
    try {
      ({ stdout } = await run('lark-cli', ['--profile', profile, ...args], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }));
    } catch { throw new Error('lark-cli 请求失败，请检查当前 profile 的授权和网络'); }
    const reply = JSON.parse(stdout);
    if (reply.ok === false || (reply.code && reply.code !== 0)) throw new Error('飞书请求失败');
    return reply;
  }
  async function identity() {
    const auth = await lark(['auth','status','--json']);
    const id = auth.identities?.user?.openId;
    if (typeof id !== 'string' || !/^ou_[\w-]+$/.test(id)) throw new Error('需要此 profile 的飞书用户授权');
    return id;
  }
  const owner = await identity();
  const groups = squadGroups().filter(id => /^oc_[\w-]+$/.test(id));
  const read: Read = args => lark([...args,'--as','user']);
  if (mode === 'brief') { const now = Date.now(); console.log(agendaBrief(await readPersonalAgenda(read, owner, now, groups), now)); return; }
  const dir = join(resolveBotmuxDataDir(), 'personal-agenda');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = openDatabaseSyncOrThrow(join(dir, 'receipts.db'));
  try {
    for (;;) {
      if (await identity() !== owner) throw new Error('飞书身份已变更，请重新启动个人巡检');
      const snapshot = await readPersonalAgenda(read, owner, Date.now(), groups);
      if (snapshot.errors.length) console.error(snapshot.errors.join('，'));
      const now = Date.now();
      const notify = values['notify-self'] === true;
      try {
        await deliverAgendaNotices(db, [profile,owner,notify ? 'dm' : 'terminal'], agendaNotices(snapshot, now), now, async (text, id) => {
          if (notify) await lark(['im','+messages-send','--as','bot','--user-id',owner,'--text',text.slice(0,9000),'--idempotency-key',id]);
          else console.log(text);
        });
      } catch {
        if (values.once) throw new Error('个人提醒投递失败');
        console.error('个人提醒投递失败，下轮重试');
      }
      if (values.once) return;
      await sleep(5 * 60_000);
    }
  } finally { db.close(); }
}
