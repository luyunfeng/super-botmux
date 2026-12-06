// Personal Feishu aggregator for deck: calendar, @me mentions, DMs, flags, tasks, approvals.
// Runs locally via `lark-cli --as user` with bounded single-page queries and in-memory TTL caching.
import type { Exec } from '../types.js';
import { oneLine, truncate } from '../core/text.js';

export interface PersonalTimelineItem {
  id: string;
  kind: 'event' | 'task' | 'approval' | 'deadline';
  title: string;
  at?: number;
  endAt?: number;
  dayOnly?: boolean;
  subtitle?: string;
  url?: string;
}

export interface PersonalMessageItem {
  id: string;
  bucket: 'at' | 'dm' | 'flag';
  chatId?: string;
  sender?: string;
  partner?: string;
  text: string;
  ts: number;
  deadlineAt?: number;
  needsReply?: boolean;
  url?: string;
}

export interface PersonalFeishuSnapshot {
  at: number;
  profile: string;
  timeline: PersonalTimelineItem[];
  atMe: PersonalMessageItem[];
  dms: PersonalMessageItem[];
  flags: PersonalMessageItem[];
  tasks: PersonalTimelineItem[];
  approvals: PersonalTimelineItem[];
  gaps: Array<{ area: string; reason: string; missingScope?: string }>;
  digest?: { text: string; updatedAt: number };
}

type Row = Record<string, any>;

const HOUR = 3_600_000;
const NEEDS_REPLY_RE = /(?:请你|请确认|请审核|请回复|请处理|请查收|麻烦|帮忙|待确认|能否|需要你|截止|评审前|DDL|deadline|could you|\?|？)/i;

function bjDate(ms: number): string {
  return new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
}

function bjIsoNoMs(ms: number): string {
  return new Date(ms + 8 * HOUR).toISOString().slice(0, 19) + '+08:00';
}

function parseTs(v: unknown): number | undefined {
  if (v == null) return undefined;
  if (typeof v === 'object') {
    const o = v as Row;
    if (o.timestamp) return parseTs(o.timestamp);
    if (o.date) return Date.parse(`${o.date}T00:00:00+08:00`) || undefined;
    return undefined;
  }
  const s = String(v).trim();
  if (/^\d{10,13}$/.test(s)) return s.length === 10 ? Number(s) * 1000 : Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

function extractText(raw: unknown): string {
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('{')) {
      try {
        const obj = JSON.parse(t) as Row;
        if (typeof obj.text === 'string') return oneLine(obj.text);
        if (typeof obj.title === 'string') return oneLine(obj.title);
      } catch { /* plain text */ }
    }
    return oneLine(t);
  }
  if (raw && typeof raw === 'object') {
    const o = raw as Row;
    if (typeof o.text === 'string') return oneLine(o.text);
  }
  return '';
}

function inferDeadline(text: string, created?: number): number | undefined {
  const m = /(?:(\d{4}-\d{2}-\d{2})|(今天|明天))\s*(\d{1,2})[:：](\d{2})\s*(?:前|截止)/u.exec(text);
  if (!m || (!m[1] && !created)) return undefined;
  const d = m[1] ?? bjDate((created ?? Date.now()) + (m[2] === '明天' ? 24 * HOUR : 0));
  return parseTs(`${d}T${m[3].padStart(2, '0')}:${m[4]}:00+08:00`);
}

function rowsOf(reply: Row, keys: string[]): Row[] {
  const data = reply.data ?? reply;
  for (const k of keys) {
    if (Array.isArray(data?.[k])) return data[k] as Row[];
  }
  return [];
}

function senderName(row: Row): string {
  const s = row.sender;
  if (s && typeof s === 'object') {
    if (typeof s.name === 'string' && s.name) return s.name;
    if (typeof s.sender_name === 'string' && s.sender_name) return s.sender_name;
    if (s.sender_type === 'app' || s.sender_type === 'bot') return '机器人';
  }
  return '';
}

function partnerName(row: Row): string {
  const p = row.chat_partner;
  if (p && typeof p === 'object') {
    if (typeof p.name === 'string' && p.name) return p.name;
  }
  return senderName(row) || '私聊';
}

function messageUrl(row: Row): string | undefined {
  if (typeof row.message_app_link === 'string' && row.message_app_link) return row.message_app_link;
  if (typeof row.message_id === 'string' && row.message_id) {
    return `https://applink.feishu.cn/client/message/link/open?message_id=${encodeURIComponent(row.message_id)}`;
  }
  return undefined;
}

export async function fetchPersonalFeishu(
  exec: Exec,
  profile: string,
  now = Date.now(),
): Promise<PersonalFeishuSnapshot> {
  const gaps: PersonalFeishuSnapshot['gaps'] = [];
  const timeline: PersonalTimelineItem[] = [];
  const atMe: PersonalMessageItem[] = [];
  const dms: PersonalMessageItem[] = [];
  const flags: PersonalMessageItem[] = [];
  const tasks: PersonalTimelineItem[] = [];
  const approvals: PersonalTimelineItem[] = [];

  const env = {
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
  };

  async function callLark(area: string, args: string[], timeoutMs = 25_000): Promise<Row | undefined> {
    const r = await exec('lark-cli', ['--profile', profile, ...args, '--as', 'user'], { timeoutMs, env });
    const raw = (r.stdout || r.stderr || '').trim();
    let parsed: Row | undefined;
    try { parsed = JSON.parse(raw) as Row; } catch { /* non-JSON */ }
    if (r.code !== 0 || parsed?.ok === false) {
      const err = parsed?.error as Row | undefined;
      const missing = Array.isArray(err?.missing_scopes) ? String(err.missing_scopes[0] ?? '') : undefined;
      const msg = typeof err?.message === 'string' ? err.message : (raw.split('\n')[0] || `exit ${r.code}`);
      gaps.push({ area, reason: truncate(oneLine(msg), 90), ...(missing ? { missingScope: missing } : {}) });
      return undefined;
    }
    return parsed ?? {};
  }

  let ownerOpenId = '';
  try {
    const authRes = await exec('lark-cli', ['--profile', profile, 'auth', 'status', '--json'], { timeoutMs: 8_000, env });
    if (authRes.code === 0) {
      const auth = JSON.parse(authRes.stdout) as Row;
      ownerOpenId = String(auth?.identities?.user?.openId ?? '');
    }
  } catch { /* best effort */ }

  const dayStart = Date.parse(`${bjDate(now)}T00:00:00+08:00`);
  const calStart = bjIsoNoMs(dayStart);
  const calEnd = bjIsoNoMs(dayStart + 48 * HOUR);
  const msgSince = bjIsoNoMs(now - 48 * HOUR);

  await Promise.all([
    // 1. Calendar (today + tomorrow)
    (async () => {
      const reply = await callLark('个人日历', ['calendar', '+agenda', '--start', calStart, '--end', calEnd]);
      if (!reply) return;
      for (const r of rowsOf(reply, ['events', 'items'])) {
        if (!r.event_id || r.status === 'cancelled' || ['decline', 'declined'].includes(String(r.self_rsvp_status ?? ''))) continue;
        const at = parseTs(r.start_time);
        const endAt = parseTs(r.end_time);
        if (!at) continue;
        timeline.push({
          id: `event:${r.event_id}:${at}`,
          kind: 'event',
          title: truncate(oneLine(String(r.summary || '日程')), 80),
          at,
          endAt,
          dayOnly: Boolean(r.start_time?.date),
          subtitle: r.location?.name ? `地点：${truncate(oneLine(String(r.location.name)), 30)}` : '日历日程',
          url: typeof r.app_link === 'string' ? r.app_link : undefined,
        });
      }
    })(),

    // 2. Cross-group @me mentions (Feishu search pages can be sparse with --is-at-me, so cap at 4 pages)
    (async () => {
      const reply = await callLark('跨群 @我', ['im', '+messages-search', '--is-at-me', '--start', msgSince, '--page-size', '50', '--page-all', '--page-limit', '4', '--no-reactions']);
      if (!reply) return;
      for (const r of rowsOf(reply, ['messages', 'items'])) {
        if (!r.message_id || r.deleted) continue;
        const sid = String(r.sender?.id?.open_id ?? r.sender?.open_id ?? r.sender?.id ?? '');
        if (ownerOpenId && sid === ownerOpenId) continue;
        const text = extractText(r.content ?? r.body?.content);
        if (!text) continue;
        const ts = parseTs(r.create_time) ?? now;
        const deadlineAt = inferDeadline(text, ts);
        const item: PersonalMessageItem = {
          id: String(r.message_id),
          bucket: 'at',
          chatId: typeof r.chat_id === 'string' ? r.chat_id : undefined,
          sender: senderName(r) || '群成员',
          text: truncate(text, 160),
          ts,
          deadlineAt,
          needsReply: NEEDS_REPLY_RE.test(text),
          url: messageUrl(r),
        };
        atMe.push(item);
        if (deadlineAt) {
          timeline.push({
            id: `deadline:${item.id}`,
            kind: 'deadline',
            title: truncate(text, 70),
            at: deadlineAt,
            subtitle: `消息截止 · ${item.sender}`,
            url: item.url,
          });
        }
      }
    })(),

    // 3. Direct messages (bounded single page of latest 40, grouped by partner later in UI)
    (async () => {
      const reply = await callLark('私聊消息', ['im', '+messages-search', '--chat-type', 'p2p', '--start', msgSince, '--page-size', '40', '--no-reactions']);
      if (!reply) return;
      for (const r of rowsOf(reply, ['messages', 'items'])) {
        if (!r.message_id || r.deleted) continue;
        const sid = String(r.sender?.id?.open_id ?? r.sender?.open_id ?? r.sender?.id ?? '');
        if (ownerOpenId && sid === ownerOpenId) continue;
        const text = extractText(r.content ?? r.body?.content);
        if (!text) continue;
        const ts = parseTs(r.create_time) ?? now;
        dms.push({
          id: String(r.message_id),
          bucket: 'dm',
          chatId: typeof r.chat_id === 'string' ? r.chat_id : undefined,
          sender: senderName(r),
          partner: partnerName(r),
          text: truncate(text, 160),
          ts,
          deadlineAt: inferDeadline(text, ts),
          needsReply: NEEDS_REPLY_RE.test(text),
          url: messageUrl(r),
        });
      }
    })(),

    // 4. Flagged messages
    (async () => {
      const reply = await callLark('标记消息', ['im', '+flag-list', '--page-size', '30']);
      if (!reply) return;
      const data = reply.data ?? reply;
      for (const r of rowsOf(reply, ['flag_items', 'items'])) {
        const id = String(r.item_id ?? r.message_id ?? '');
        if (!id) continue;
        const msg = r.message ?? (Array.isArray(data?.messages) ? data.messages.find((v: Row) => v.message_id === id) : undefined);
        const text = extractText(msg?.content ?? msg?.body?.content) || id;
        flags.push({
          id,
          bucket: 'flag',
          sender: msg ? senderName(msg) : undefined,
          text: truncate(text, 160),
          ts: parseTs(msg?.create_time ?? r.create_time) ?? now,
          url: msg ? messageUrl(msg) : undefined,
        });
      }
    })(),

    // 5. Tasks (auto-activates once task:task:read is granted)
    (async () => {
      const reply = await callLark('个人待办', ['task', '+get-my-tasks', '--complete=false', '--page-limit', '1']);
      if (!reply) return;
      for (const r of rowsOf(reply, ['tasks', 'items'])) {
        const id = String(r.guid ?? r.task_guid ?? r.id ?? '');
        if (!id || Number(r.completed_at) > 0 || r.status === 'done') continue;
        const at = parseTs(r.due ?? r.due_time);
        const item: PersonalTimelineItem = {
          id: `task:${id}`,
          kind: 'task',
          title: truncate(oneLine(String(r.summary ?? r.title ?? '待办任务')), 80),
          at,
          dayOnly: r.due?.is_all_day === true,
          subtitle: '飞书待办',
          url: typeof r.url === 'string' ? r.url : undefined,
        };
        tasks.push(item);
        if (at) timeline.push(item);
      }
    })(),

    // 6. Approvals (auto-activates once approval:task:read is granted)
    (async () => {
      const reply = await callLark('待审批', ['approval', 'tasks', 'query', '--params', '{"topic":"1","page_size":30}']);
      if (!reply) return;
      for (const r of rowsOf(reply, ['tasks', 'items'])) {
        const id = String(r.task_id ?? r.id ?? '');
        if (!id) continue;
        approvals.push({
          id: `approval:${id}`,
          kind: 'approval',
          title: truncate(oneLine(String(r.title || r.approval_name || '待处理审批')), 80),
          at: parseTs(r.start_time ?? r.create_time),
          subtitle: '飞书审批',
          url: typeof r.open_url === 'string' ? r.open_url : undefined,
        });
      }
    })(),
  ]);

  timeline.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  atMe.sort((a, b) => b.ts - a.ts);
  dms.sort((a, b) => b.ts - a.ts);
  flags.sort((a, b) => b.ts - a.ts);

  return { at: now, profile, timeline, atMe, dms, flags, tasks, approvals, gaps };
}
