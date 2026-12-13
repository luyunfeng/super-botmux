// Personal Feishu aggregator for deck: calendar, @me mentions, DMs, flags, tasks, approvals.
// Runs locally via `lark-cli --as user` with bounded single-page queries and in-memory TTL caching.
import { feishuText, hasBroadcast, isAcknowledgement } from '../core/feishu-text.js';
import { DEFAULT_CONFIG } from '../core/config.js';
import type { Exec } from '../types.js';
import { oneLine, truncate } from '../core/text.js';

export interface PersonalTimelineItem {
  id: string;
  kind: 'event' | 'task' | 'approval' | 'deadline';
  status?: string;
  title: string;
  at?: number;
  endAt?: number;
  dayOnly?: boolean;
  urgent?: boolean;
  subtitle?: string;
  url?: string;
}

export interface PersonalMessageItem {
  id: string;
  bucket: 'at' | 'dm' | 'flag';
  chatId?: string;
  chatName?: string;
  threadId?: string;
  sender?: string;
  partner?: string;
  text: string;
  ts: number;
  deadlineAt?: number;
  needsReply?: boolean;
  bot?: boolean;
  mentioned?: boolean;
  direct?: boolean;
  broadcast?: boolean;
  url?: string;
}

export interface PersonalMeetingItem {
  id: string;
  topic: string;
  startAt?: number;
  endAt?: number;
  noteId?: string;
  minuteToken?: string;
  url?: string;
  excerpt?: string;
  todos?: string[];
}

export interface PersonalTagGroup {
  tagName: string;
  chatId: string;
  chatName: string;
  messages: PersonalMessageItem[];
}

export interface PersonalFeishuSnapshot {
  at: number;
  profile: string;
  ownerName?: string;
  watchTags?: string[];
  timeline: PersonalTimelineItem[];
  sentByMe?: PersonalMessageItem[];
  atMe: PersonalMessageItem[];
  dms: PersonalMessageItem[];
  flags: PersonalMessageItem[];
  tasks: PersonalTimelineItem[];
  approvals: PersonalTimelineItem[];
  meetings: PersonalMeetingItem[];
  tagGroups: PersonalTagGroup[];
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

function extractChatName(row: Row): string | undefined {
  const raw = typeof row.chat_name === 'string' ? row.chat_name : (typeof row.chat?.name === 'string' ? row.chat.name : '');
  const clean = raw.trim();
  return clean ? truncate(oneLine(clean), 40) : undefined;
}

function extractThreadId(row: Row, url?: string): string | undefined {
  if (typeof row.thread_id === 'string' && row.thread_id.trim()) return row.thread_id.trim();
  if (url) {
    const m = /[?&](?:open_thread_id|openthreadid)=([^&#]+)/i.exec(url);
    if (m?.[1]) return decodeURIComponent(m[1]).trim() || undefined;
  }
  return undefined;
}

export async function fetchPersonalFeishu(
  exec: Exec,
  profile: string,
  now = Date.now(),
  watchTags: string[] = DEFAULT_CONFIG.feishuWatchTags ?? [],
): Promise<PersonalFeishuSnapshot> {
  const gaps: PersonalFeishuSnapshot['gaps'] = [];
  const timeline: PersonalTimelineItem[] = [];
  const atMe: PersonalMessageItem[] = [];
  const dms: PersonalMessageItem[] = [];
  const flags: PersonalMessageItem[] = [];
  const tasks: PersonalTimelineItem[] = [];
  const approvals: PersonalTimelineItem[] = [];
  const meetings: PersonalMeetingItem[] = [];
  const tagGroups: PersonalTagGroup[] = [];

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
  let ownerName = '';
  try {
    const authRes = await exec('lark-cli', ['--profile', profile, 'auth', 'status', '--json'], { timeoutMs: 8_000, env });
    if (authRes.code === 0) {
      const auth = JSON.parse(authRes.stdout) as Row;
      ownerOpenId = String(auth?.identities?.user?.openId ?? '');
      ownerName = String(auth?.identities?.user?.name ?? auth?.identities?.user?.userName ?? '');
    }
  } catch { /* best effort */ }

  const dayStart = Date.parse(`${bjDate(now)}T00:00:00+08:00`);
  const calStart = bjIsoNoMs(dayStart);
  const calEnd = bjIsoNoMs(dayStart + 48 * HOUR);
  const sentByMe: PersonalMessageItem[] = [];
  // --is-at-me also returns @all. Only an explicit owner match overrides a broadcast.
  const messageFields = (r: Row, text: string, searched = false) => {
    const mentions = Array.isArray(r.mentions) ? r.mentions : [];
    const ids = mentions.map((m: Row) => m.id?.open_id ?? m.open_id ?? m.id);
    const explicitIds = [...text.matchAll(/(?:user_id\s*=\s*["']|[(（])(ou_[\w-]+)["')）]/gi)].map(m => m[1]);
    const direct = Boolean(ownerOpenId && (ids.includes(ownerOpenId) || explicitIds.includes(ownerOpenId))) ||
      Boolean(searched && ownerName && !ids.length && !explicitIds.length && text.includes('@' + ownerName));
    const broadcast = !direct && (hasBroadcast(text) || ids.includes('all'));
    const clean = feishuText(text);
    const mentioned = !broadcast && (direct || (searched && !ids.length && !explicitIds.length));
    return { text: truncate(clean, 180), broadcast, mentioned, direct,
      needsReply: !broadcast && !isAcknowledgement(clean) && NEEDS_REPLY_RE.test(clean) };
  };
  const isBot = (r: Row) => r.is_bot === true || r.sender?.is_bot === true || /^(app|bot)$/i.test(r.sender?.sender_type ?? r.sender?.type ?? r.sender_type ?? '') || senderName(r) === '机器人';
  const msgSince = bjIsoNoMs(now - 48 * HOUR);
  const tagMsgSince = bjIsoNoMs(now - 72 * HOUR);
  const vcSince = bjIsoNoMs(now - 7 * 24 * HOUR);
  const vcEnd = bjIsoNoMs(now);
  const normalizedTags = watchTags.map(t => t.trim()).filter(Boolean);

  await Promise.all([
    // sent_by_me: this CLI exposes the authenticated user's open_id via --sender.
    (async () => {
      if (!ownerOpenId) return;
      const reply = await callLark('本人已发', ['im', '+messages-search', '--sender', ownerOpenId,
        '--start', bjIsoNoMs(now - 24 * HOUR), '--page-size', '50', '--page-all', '--page-limit', '10', '--no-reactions']);
      if (!reply) return;
      for (const r of rowsOf(reply, ['messages', 'items'])) {
        const sid = r.sender?.id?.open_id ?? r.sender?.open_id ?? r.sender?.id;
        const ts = parseTs(r.create_time);
        const text = extractText(r.content ?? r.body?.content);
        if (!text || !r.message_id || r.deleted || !ts || ts < now - 24 * HOUR || (sid && sid !== ownerOpenId) || isBot(r)) continue;
        const url = messageUrl(r);
        sentByMe.push({ id: String(r.message_id), bucket: r.chat_type === 'p2p' ? 'dm' : 'at',
          chatId: r.chat_id, threadId: extractThreadId(r, url), chatName: extractChatName(r), text: truncate(text, 300), ts, url });
      }
    })(),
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
        const url = messageUrl(r);
        const chatName = extractChatName(r);
        const threadId = extractThreadId(r, url);
        const item: PersonalMessageItem = {
          id: String(r.message_id),
          bucket: 'at', bot: isBot(r),
          chatId: typeof r.chat_id === 'string' ? r.chat_id : undefined,
          ...(chatName ? { chatName } : {}),
          ...(threadId ? { threadId } : {}),
          sender: senderName(r) || '群成员',
          ...messageFields(r, text, true),
          ts,
          deadlineAt,
          url,
        };
        atMe.push(item);
        if (deadlineAt) {
          timeline.push({
            id: `deadline:${item.id}`,
            kind: 'deadline',
            title: truncate(feishuText(text), 70),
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
        const url = messageUrl(r);
        const threadId = extractThreadId(r, url);
        dms.push({
          id: String(r.message_id),
          bucket: 'dm', bot: isBot(r),
          chatId: typeof r.chat_id === 'string' ? r.chat_id : undefined,
          ...(threadId ? { threadId } : {}),
          sender: senderName(r),
          partner: partnerName(r),
          ...messageFields(r, text),
          ts,
          deadlineAt: inferDeadline(text, ts),
          url,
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
          ...(r.status != null ? { status: String(r.status) } : {}),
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
          ...(r.status != null ? { status: String(r.status) } : {}),
          urgent: r.is_urgent === true || r.urgent === true,
          title: truncate(oneLine(String(r.title || r.approval_name || '待处理审批')), 80),
          at: parseTs(r.start_time ?? r.create_time),
          subtitle: '飞书审批',
          url: typeof r.open_url === 'string' ? r.open_url : undefined,
        });
      }
    })(),

    // 7. Recent video meetings & AI notes / minutes action items (last 7 days, capped to latest 6)
    (async () => {
      const searchReply = await callLark('近期会议', ['vc', '+search', '--start', vcSince, '--end', vcEnd, '--page-size', '10']);
      if (!searchReply) return;
      const rawMeetings = rowsOf(searchReply, ['meetings', 'meeting_list', 'items']).slice(0, 6);
      if (!rawMeetings.length) return;
      const byId = new Map<string, PersonalMeetingItem>();
      const ids: string[] = [];
      for (const r of rawMeetings) {
        const id = String(r.meeting_id ?? r.id ?? '').trim();
        if (!id || byId.has(id)) continue;
        ids.push(id);
        byId.set(id, {
          id,
          topic: truncate(oneLine(String(r.topic ?? r.meeting_topic ?? r.title ?? '视频会议')), 80),
          startAt: parseTs(r.start_time ?? r.create_time),
          endAt: parseTs(r.end_time),
          url: typeof r.url === 'string' ? r.url : undefined,
        });
      }
      if (!ids.length) return;
      const detailReply = await callLark('会议详情', ['vc', '+detail', '--meeting-ids', ids.join(',')]);
      if (detailReply) {
        for (const r of rowsOf(detailReply, ['meetings', 'meeting_details', 'items'])) {
          const id = String(r.meeting_id ?? r.id ?? '').trim();
          const item = byId.get(id);
          if (!item) continue;
          if (typeof r.topic === 'string' && r.topic.trim()) item.topic = truncate(oneLine(r.topic), 80);
          const st = parseTs(r.start_time);
          const et = parseTs(r.end_time);
          if (st) item.startAt = st;
          if (et) item.endAt = et;
          const noteId = String(r.note_id ?? r.note?.note_id ?? '').trim();
          const minTok = String(r.minute_token ?? r.recording?.minute_token ?? r.minute?.token ?? '').trim();
          if (noteId) item.noteId = noteId;
          if (minTok) item.minuteToken = minTok;
          const link = r.note_url ?? r.minute_url ?? r.recording?.url ?? r.url;
          if (typeof link === 'string' && link) item.url = link;
        }
      }
      // Fetch AI meeting notes in parallel (up to 4 latest meetings)
      const withNotes = [...byId.values()].filter(m => m.noteId).slice(0, 4);
      await Promise.all(withNotes.map(async m => {
        const noteReply = await callLark('会议纪要', ['note', '+detail', '--note-id', m.noteId!]);
        if (!noteReply) return;
        const data = (noteReply.data ?? noteReply) as Row;
        const docToken = String(data.note_doc_token ?? data.note?.note_doc_token ?? '').trim();
        const docUrl = data.note_doc_url ?? data.note?.note_doc_url ?? data.url;
        if (typeof docUrl === 'string' && docUrl) m.url = docUrl;
        else if (docToken && !m.url) m.url = `https://feishu.cn/docx/${encodeURIComponent(docToken)}`;
        if (docToken) {
          const docReply = await callLark('纪要正文', ['docs', '+fetch', '--doc', docToken, '--doc-format', 'markdown'], 20_000);
          const md = String(
            docReply?.data?.document?.content ??
            docReply?.data?.document?.markdown ??
            docReply?.data?.markdown ??
            docReply?.data?.content ??
            docReply?.markdown ??
            '',
          ).trim();
          if (md) {
            m.excerpt = md.slice(0, 2200);
            const todos = md
              .split(/\r?\n/)
              .map(l => l.trim())
              .filter(l => !l.startsWith('#') && /^(?:[-*•]\s*\[[ x]?\]|[-*•]\s*(?:待办|行动项|TODO|Action)|.*(?:待办|跟进|负责|确认|输出|提交|排查|修复))/.test(l))
              .map(l => truncate(oneLine(l.replace(/^[-*•]\s*(\[[ x]?\])?\s*/, '')), 140))
              .slice(0, 8);
            if (todos.length) m.todos = todos;
          }
        }
      }));
      // Fallback: batch fetch minutes AI todos/summary for meetings without note_doc_token
      const needMin = [...byId.values()].filter(m => !m.excerpt && m.minuteToken).slice(0, 4);
      if (needMin.length) {
        const minReply = await callLark('会议妙记', [
          'minutes', '+detail',
          '--minute-tokens', needMin.map(m => m.minuteToken!).join(','),
          '--todo', '--summary',
        ]);
        if (minReply) {
          for (const r of rowsOf(minReply, ['minutes', 'items'])) {
            const tok = String(r.minute_token ?? r.token ?? '').trim();
            const item = needMin.find(m => m.minuteToken === tok);
            if (!item) continue;
            if (typeof r.url === 'string' && r.url) item.url = r.url;
            const summary = typeof r.summary === 'string' ? r.summary : (typeof r.ai_summary === 'string' ? r.ai_summary : '');
            if (summary) item.excerpt = summary.slice(0, 1800);
            const rawTodos = Array.isArray(r.todos) ? r.todos : (Array.isArray(r.ai_todos) ? r.ai_todos : []);
            const todos = rawTodos
              .map((t: unknown) => (typeof t === 'string' ? t : oneLine(String((t as Row)?.content ?? (t as Row)?.title ?? (t as Row)?.text ?? ''))))
              .filter(Boolean)
              .map(s => truncate(s, 140))
              .slice(0, 8);
            if (todos.length) item.todos = todos;
          }
        }
      }
      for (const m of byId.values()) meetings.push(m);
    })(),

    // 8. Tagged high-signal groups — captures full context even without @me
    (async () => {
      if (!normalizedTags.length) return;
      const listReply = await callLark('飞书标签群', ['im', '+feed-group-list']);
      if (!listReply) return;
      const wanted = new Set(normalizedTags.map(t => t.toLowerCase()));
      const matched = rowsOf(listReply, ['groups', 'feed_groups', 'items']).filter(g => {
        const name = String(g.name ?? '').trim().toLowerCase();
        return name && wanted.has(name);
      });
      for (const grp of matched.slice(0, 4)) {
        const gid = String(grp.group_id ?? grp.id ?? '').trim();
        const tagName = String(grp.name ?? '').trim();
        if (!gid) continue;
        const itemsReply = await callLark(`标签「${tagName}」`, ['im', '+feed-group-list-item', '--feed-group-id', gid]);
        if (!itemsReply) continue;
        const chats = rowsOf(itemsReply, ['items', 'feed_group_items']).slice(0, 8);
        await Promise.all(chats.map(async ch => {
          const chatId = String(ch.feed_id ?? ch.chat_id ?? '').trim();
          const chatName = truncate(oneLine(String(ch.chat_name ?? ch.name ?? chatId)), 50);
          if (!chatId) return;
          const msgReply = await callLark(`群消息(${chatName})`, [
            'im', '+chat-messages-list',
            '--chat-id', chatId,
            '--start', tagMsgSince,
            '--page-size', '15',
            '--no-reactions',
          ], 15_000);
          const msgs: PersonalMessageItem[] = [];
          if (msgReply) {
            for (const r of rowsOf(msgReply, ['messages', 'items'])) {
              if (!r.message_id || r.deleted) continue;
              const text = extractText(r.content ?? r.body?.content);
              if (!text) continue;
              const ts = parseTs(r.create_time) ?? now;
              const url = messageUrl(r);
              const threadId = extractThreadId(r, url);
              msgs.push({
                id: String(r.message_id),
                bucket: 'at', bot: isBot(r),
                chatId,
                chatName,
                ...(threadId ? { threadId } : {}),
                sender: senderName(r) || '群成员',
                ...messageFields(r, text),
                ts,
                deadlineAt: inferDeadline(text, ts),
                url,
              });
            }
          }
          msgs.sort((a, b) => b.ts - a.ts);
          tagGroups.push({ tagName, chatId, chatName, messages: msgs });
        }));
      }
    })(),
  ]);

  // Backfill chatName on @me messages from matched tagGroups when absent
  const chatNameById = new Map<string, string>();
  for (const g of tagGroups) {
    if (g.chatId && g.chatName) chatNameById.set(g.chatId, g.chatName);
  }
  for (const m of atMe) {
    if (!m.chatName && m.chatId && chatNameById.has(m.chatId)) {
      m.chatName = chatNameById.get(m.chatId);
    }
  }

  timeline.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  atMe.sort((a, b) => b.ts - a.ts);
  dms.sort((a, b) => b.ts - a.ts);
  flags.sort((a, b) => b.ts - a.ts);
  meetings.sort((a, b) => (b.startAt ?? 0) - (a.startAt ?? 0));

  return {
    at: now,
    profile,
    ...(ownerName ? { ownerName } : {}),
    watchTags: normalizedTags,
    timeline,
    sentByMe,
    atMe,
    dms,
    flags,
    tasks,
    approvals,
    meetings,
    tagGroups,
    gaps,
  };
}
