// Proactive personal action inbox triaged by Feishu digest assistant (doubao CLI) + persistent dismiss/restore state.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PersonalFeishuSnapshot, PersonalMessageItem } from '../scan/feishu-personal.js';
import type { RepoMemorySummary } from './personal-memory.js';
import type { EntryItem } from '../types.js';
import { writeFileAtomic } from './paths.js';
import { feishuText, hasBroadcast, isAcknowledgement } from './feishu-text.js';
import { oneLine, truncate } from './text.js';

export type PersonalActionSource = 'promise-debt' | 'meeting' | 'at' | 'dm' | 'task' | 'approval';
export type PersonalActionPriority = 'high' | 'medium' | 'low';
export type StoryStatus = 'active' | 'waiting' | 'done';

export interface PersonalStoryEntry {
  id: string;
  topic: string;
  status: StoryStatus;
  summary: string;
  timeline: string[];
  nextStep?: string;
  sources: string[];
  url?: string;
}

export interface DevStoryContext {
  agents: Array<{ key?: string; title: string; brief?: string; repo?: string; branch?: string; status: string }>;
  recentCommits: string[];
  cards?: Array<{ id: string; title: string; status: string; due?: string }>;
  items?: EntryItem[];
  removed?: string[];
  reviewDigest?: string;
  incremental?: boolean;
}

export interface PersonalActionItem {
  id: string;
  source: PersonalActionSource;
  title: string;
  who?: string;
  detail?: string;
  due?: string;
  priority: PersonalActionPriority;
  url?: string;
  createdAt: number;
  /** Conversation cluster key (same group / same topic thread / same DM) used to merge sibling messages into one matter. */
  groupKey?: string;
  signalAt?: number;
  status?: 'resolved' | 'open';
  repeated?: boolean;
  direct?: boolean;
  broadcast?: boolean;
  incident?: boolean;
  urgent?: boolean;
  startAt?: number;
  /** All message/action IDs folded into this item so dismissing one hides sibling messages in the same cluster. */
  mergedIds?: string[];
}

export interface DismissedActionMeta {
  id: string;
  source: PersonalActionSource;
  title: string;
  who?: string;
  dismissedAt: number;
  url?: string;
  groupKey?: string;
  mergedIds?: string[];
}

export interface TriageCheckpoint {
  scope: string;
  fingerprint: string;
  records: Record<string, string>;
  modelItems: PersonalActionItem[];
  digest?: PersonalFeishuSnapshot['digest'];
  metrics: { skippedUnchangedCount: number; estimatedSavedCalls: number; estimatedSavedTokens: number };
}

export interface PersonalActionsState {
  triage?: TriageCheckpoint;
  updatedAt: number;
  engine?: string;
  items: PersonalActionItem[];
  storyline: PersonalStoryEntry[];
  memorySuggestions?: string[];
  dismissed: Record<string, DismissedActionMeta>;
}

const VALID_SOURCES = new Set<PersonalActionSource>(['meeting', 'at', 'dm', 'task', 'approval']);
const VALID_PRIOS = new Set<PersonalActionPriority>(['high', 'medium', 'low']);
const PRIO_RANK: Record<PersonalActionPriority, number> = { high: 3, medium: 2, low: 1 };
const VALID_STORY_STATUS = new Set<StoryStatus>(['active', 'waiting', 'done']);
const MAX_DISMISSED = 400;

/** Extract chatId and threadId from a Feishu applink when message metadata omitted them. */
export function extractConversationFromUrl(url?: string): { chatId?: string; threadId?: string } {
  if (!url) return {};
  const chatM = /[?&](?:open_chat_id|openchatid)=([^&#]+)/i.exec(url);
  const threadM = /[?&](?:open_thread_id|openthreadid)=([^&#]+)/i.exec(url);
  return {
    ...(chatM?.[1] ? { chatId: decodeURIComponent(chatM[1]).trim() } : {}),
    ...(threadM?.[1] ? { threadId: decodeURIComponent(threadM[1]).trim() } : {}),
  };
}

/**
 * Stable conversation cluster key for a Feishu message:
 * - Threaded topic group: `at-thread:<chatId>:<threadId>` (same thread = one matter)
 * - Flat group: `at-chat:<chatId>` (same group = one matter)
 * - Direct message: `dm-chat:<chatId>` or `dm-partner:<partner>` (same partner = one matter)
 */
export function messageConversationKey(
  m: Pick<PersonalMessageItem, 'bucket' | 'id' | 'chatId' | 'threadId' | 'partner' | 'sender' | 'url'>,
): string {
  const fromUrl = extractConversationFromUrl(m.url);
  const chatId = m.chatId || fromUrl.chatId;
  const threadId = m.threadId || fromUrl.threadId;
  if (m.bucket === 'dm') {
    if (chatId) return `dm-chat:${chatId}`;
    const who = (m.partner || m.sender || '').trim();
    return who ? `dm-partner:${who}` : `dm:${m.id}`;
  }
  if (chatId && threadId) return `at-thread:${chatId}:${threadId}`;
  if (chatId) return `at-chat:${chatId}`;
  return `at:${m.id}`;
}

function formatGroupWho(chatName: string | undefined, who: string | undefined): string | undefined {
  const c = chatName ? truncate(oneLine(chatName), 24) : '';
  const w = who ? oneLine(who) : '';
  if (!c) return w ? truncate(w, 48) : undefined;
  if (!w) return c;
  if (w.includes(c)) return truncate(w, 48);
  return truncate(`${c} · ${w}`, 48);
}

function mergeSenders(a?: string, b?: string, chatName?: string): string | undefined {
  const cn = chatName ? truncate(oneLine(chatName), 24) : '';
  const parts = [...(a ? a.split(/[、,·]/).map(s => s.trim()) : []), ...(b ? b.split(/[、,·]/).map(s => s.trim()) : [])]
    .filter(s => s && s !== cn && s !== chatName);
  const uniq = [...new Set(parts)];
  return uniq.length ? truncate(uniq.join('、'), 48) : undefined;
}

function mergeDetailText(primaryTitle: string, primaryDetail: string | undefined, extraTitle: string, extraDetail: string | undefined): string | undefined {
  const base = (primaryDetail || '').trim();
  const addition = (extraDetail || extraTitle || '').trim();
  if (!addition) return base || undefined;
  if (!base) {
    if (primaryTitle && addition.includes(primaryTitle)) return truncate(addition, 180);
    return truncate(addition, 180);
  }
  if (base.includes(addition) || (extraTitle && base.includes(extraTitle))) return truncate(base, 180);
  return truncate(`${base}；${addition}`, 180);
}

interface ConversationCluster {
  key: string;
  bucket: 'at' | 'dm';
  chatId?: string;
  chatName?: string;
  threadId?: string;
  tagName?: string;
  hasAtMe: boolean;
  messages: PersonalMessageItem[];
  latest: PersonalMessageItem;
}

function buildGroupClusters(snap: PersonalFeishuSnapshot): ConversationCluster[] {
  const byMsgId = new Map<string, { msg: PersonalMessageItem; tagName?: string; hasAtMe: boolean }>();
  for (const g of snap.tagGroups ?? []) {
    for (const m of g.messages) {
      byMsgId.set(m.id, {
        msg: { ...m, chatId: m.chatId || g.chatId, chatName: m.chatName || g.chatName },
        tagName: g.tagName,
        hasAtMe: false,
      });
    }
  }
  for (const m of snap.atMe) {
    const prev = byMsgId.get(m.id);
    if (prev) {
      prev.hasAtMe = true;
      prev.msg = {
        ...prev.msg,
        ...m,
        chatId: m.chatId || prev.msg.chatId,
        chatName: m.chatName || prev.msg.chatName,
        threadId: m.threadId || prev.msg.threadId,
        url: m.url || prev.msg.url,
        needsReply: Boolean(prev.msg.needsReply || m.needsReply),
      };
    } else {
      byMsgId.set(m.id, { msg: m, hasAtMe: true });
    }
  }

  const clusters = new Map<string, ConversationCluster>();
  for (const entry of byMsgId.values()) {
    const m = entry.msg;
    const key = messageConversationKey(m);
    const existing = clusters.get(key);
    if (!existing) {
      clusters.set(key, {
        key,
        bucket: 'at',
        chatId: m.chatId || extractConversationFromUrl(m.url).chatId,
        chatName: m.chatName,
        threadId: m.threadId || extractConversationFromUrl(m.url).threadId,
        tagName: entry.tagName,
        hasAtMe: entry.hasAtMe,
        messages: [m],
        latest: m,
      });
    } else {
      existing.messages.push(m);
      if (!existing.chatName && m.chatName) existing.chatName = m.chatName;
      if (!existing.tagName && entry.tagName) existing.tagName = entry.tagName;
      if (entry.hasAtMe) existing.hasAtMe = true;
      if (m.ts >= existing.latest.ts) existing.latest = m;
    }
  }

  const list = [...clusters.values()];
  for (const c of list) {
    c.messages.sort((a, b) => a.ts - b.ts);
  }
  list.sort((a, b) => {
    const aScore = (a.hasAtMe ? 2 : 0) + (a.tagName ? 1 : 0);
    const bScore = (b.hasAtMe ? 2 : 0) + (b.tagName ? 1 : 0);
    if (aScore !== bScore) return bScore - aScore;
    return b.latest.ts - a.latest.ts;
  });
  return list;
}

function buildDmClusters(snap: PersonalFeishuSnapshot): ConversationCluster[] {
  const clusters = new Map<string, ConversationCluster>();
  for (const m of snap.dms) {
    const key = messageConversationKey(m);
    const existing = clusters.get(key);
    if (!existing) {
      clusters.set(key, {
        key,
        bucket: 'dm',
        chatId: m.chatId || extractConversationFromUrl(m.url).chatId,
        chatName: m.partner || m.sender || '私聊',
        hasAtMe: false,
        messages: [m],
        latest: m,
      });
    } else {
      existing.messages.push(m);
      if (m.ts >= existing.latest.ts) existing.latest = m;
    }
  }
  const list = [...clusters.values()];
  for (const c of list) c.messages.sort((a, b) => a.ts - b.ts);
  list.sort((a, b) => b.latest.ts - a.latest.ts);
  return list;
}

export function personalActionsPath(deckHome: string): string {
  return join(deckHome, 'state', 'personal-actions.json');
}

export function loadPersonalActionsState(deckHome: string): PersonalActionsState {
  const path = personalActionsPath(deckHome);
  if (!existsSync(path)) return { updatedAt: 0, items: [], storyline: [], dismissed: {} };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<PersonalActionsState>;
    const items = Array.isArray(raw.items) ? raw.items.filter(x => x && typeof x.id === 'string' && typeof x.title === 'string') : [];
    const storyline = Array.isArray(raw.storyline) ? raw.storyline.filter(x => x && typeof x.topic === 'string') : [];
    const memorySuggestions = Array.isArray(raw.memorySuggestions)
      ? raw.memorySuggestions.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, 6)
      : [];
    const dismissed = raw.dismissed && typeof raw.dismissed === 'object' && !Array.isArray(raw.dismissed)
      ? raw.dismissed
      : {};
    // Older dismissals predate stored links. Recover from the same item or its original Feishu message ID.
    for (const d of Object.values(dismissed)) {
      if (!d || d.url) continue;
      const messageId = /^(?:at|dm):(om_[A-Za-z0-9_-]+)$/.exec(d.id)?.[1];
      d.url = items.find(x => x.id === d.id)?.url ??
        (messageId ? 'https://applink.feishu.cn/client/message/link/open?message_id=' + messageId : undefined);
    }
    return {
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      ...(raw.triage?.records && Array.isArray(raw.triage.modelItems) && raw.triage.metrics ? { triage: raw.triage } : {}),
      ...(typeof raw.engine === 'string' ? { engine: raw.engine } : {}),
      items,
      storyline,
      memorySuggestions,
      dismissed,
    };
  } catch {
    return { updatedAt: 0, items: [], storyline: [], memorySuggestions: [], dismissed: {} };
  }
}

function savePersonalActionsState(deckHome: string, state: PersonalActionsState): PersonalActionsState {
  // Prune oldest dismissed records if over cap
  const entries = Object.entries(state.dismissed);
  if (entries.length > MAX_DISMISSED) {
    entries.sort((a, b) => b[1].dismissedAt - a[1].dismissedAt);
    state.dismissed = Object.fromEntries(entries.slice(0, MAX_DISMISSED));
  }
  writeFileAtomic(personalActionsPath(deckHome), JSON.stringify(state, null, 2) + '\n', 0o600);
  return state;
}

function stableId(source: PersonalActionSource, seed: string): string {
  const clean = seed.trim();
  if (/^[a-zA-Z0-9:_-]{4,80}$/.test(clean)) return clean;
  return `${source}:${createHash('sha1').update(`${source}|${clean}`).digest('hex').slice(0, 12)}`;
}

function broadcast(m: PersonalMessageItem) {
  return m.broadcast || hasBroadcast(m.text);
}

function incident(text: string) {
  return /(?:线上|生产)(?:环境)?故障|(?:核心|P0)\s*告警/i.test(text) &&
    !/已恢复|已解决|解除|演练|复盘|测试告警|误报|无故障/.test(text);
}

export function officePriority(x: PersonalActionItem, now: number): 'P0' | 'P1' | 'P2' {
  if (x.source === 'promise-debt') return 'P1';
  if (x.broadcast || hasBroadcast(x.title) || hasBroadcast(x.detail ?? '') || isAcknowledgement(x.title)) return 'P2';
  if (x.source === 'meeting' && x.startAt) {
    const remaining = x.startAt - now;
    return remaining > 0 && remaining <= 20 * 60_000 ? 'P0' : 'P2';
  }
  if (x.source === 'approval' && (x.urgent ?? /紧急|加急/.test(x.title))) return 'P0';
  if (x.source === 'at' && x.repeated && x.direct && x.signalAt) return 'P0';
  if (['at', 'dm'].includes(x.source) && (x.incident ?? incident(x.title))) return 'P0';
  return x.priority === 'low' ? 'P2' : 'P1';
}

/** Deterministic fallback action items extracted directly from Feishu snapshot (zero LLM required). */
export function buildFallbackPersonalActions(snap: PersonalFeishuSnapshot, now = Date.now()): PersonalActionItem[] {
  const out: PersonalActionItem[] = [];
  const seen = new Set<string>();
  const push = (item: PersonalActionItem) => {
    if (!item.title || seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  };

  for (const a of snap.approvals.slice(0, 8)) {
    push({
      id: a.id,
      source: 'approval',
      title: truncate(feishuText(a.title), 40),
      urgent: a.urgent || /紧急|加急/.test(a.title),
      who: '飞书审批',
      priority: 'high',
      url: a.url,
      createdAt: a.at ?? now,
    });
  }
  for (const event of snap.timeline) {
    if (event.kind !== 'event' || event.dayOnly || !event.at || event.at <= now || event.at - now > 20 * 60_000) continue;
    push({ id: event.id, source: 'meeting', title: feishuText(event.title), who: '飞书日历',
      detail: event.subtitle, startAt: event.at, createdAt: event.at, priority: 'high', url: event.url });
  }
  for (const m of snap.meetings.slice(0, 6)) {
    if (m.todos?.length) {
      m.todos.slice(0, 3).forEach((todo, i) => {
        push({
          id: stableId('meeting', `${m.id}:${i}:${todo}`),
          source: 'meeting',
          title: truncate(oneLine(todo), 40),
          who: `会议 · ${truncate(m.topic, 26)}`,
          detail: todo.length > 40 ? truncate(todo, 160) : undefined,
          priority: 'high',
          url: m.url,
          createdAt: m.startAt ?? now,
        });
      });
    }
  }
  for (const t of snap.tasks.slice(0, 10)) {
    push({
      id: t.id,
      source: 'task',
      title: truncate(oneLine(t.title), 40),
      who: '飞书待办',
      due: t.at ? new Date(t.at + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ') : undefined,
      priority: 'medium',
      url: t.url,
      createdAt: t.at ?? now,
    });
  }
  // Consolidate @me messages by conversation (same group / same topic thread = 1 item)
  const atByCluster = new Map<string, PersonalMessageItem[]>();
  const alerts = snap.tagGroups.flatMap(g => g.messages).filter(m => m.bot && /告警|故障|失败|异常/.test(m.text));
  const requests = [...snap.atMe.filter(x => x.needsReply || x.mentioned || broadcast(x) || incident(x.text)), ...alerts];
  for (const m of new Map(requests.map(x => [x.id, x])).values()) {
    if (isAcknowledgement(m.text)) continue;
    const key = messageConversationKey(m);
    const list = atByCluster.get(key) ?? [];
    list.push(m);
    atByCluster.set(key, list);
  }
  for (const [groupKey, cluster] of atByCluster) {
    const direct = cluster.filter(m => !broadcast(m));
    const msgs = direct.length ? direct : cluster;
    msgs.sort((a, b) => b.ts - a.ts);
    const latest = msgs[0];
    const senders = [...new Set(msgs.map(m => m.sender || '群成员'))].join('、');
    const chatName = msgs.find(m => m.chatName)?.chatName;
    const snippets = msgs.slice(0, 3).map(m => truncate(feishuText(m.text), 52));
    const mergedIds = msgs.map(m => `at:${m.id}`);
    push({
      id: `at:${latest.id}`,
      source: 'at',
      title: truncate(feishuText(latest.text), 40),
      who: formatGroupWho(chatName, senders),
      detail: msgs.length > 1
        ? truncate(snippets.join('；'), 160)
        : (latest.text.length > 40 ? truncate(feishuText(latest.text), 160) : undefined),
      priority: msgs.some(m => m.deadlineAt) ? 'high' : 'medium',
      url: latest.url,
      createdAt: latest.ts,
      groupKey,
      ...(mergedIds.length > 1 ? { mergedIds } : {}),
    });
  }
  // Consolidate DMs by partner/chat (same DM conversation = 1 item)
  const dmByCluster = new Map<string, PersonalMessageItem[]>();
  for (const m of snap.dms.filter(x => (x.needsReply || incident(x.text)) && !isAcknowledgement(x.text))) {
    const key = messageConversationKey(m);
    const list = dmByCluster.get(key) ?? [];
    list.push(m);
    dmByCluster.set(key, list);
  }
  for (const [groupKey, msgs] of dmByCluster) {
    msgs.sort((a, b) => b.ts - a.ts);
    const latest = msgs[0];
    const partner = msgs.find(m => m.partner)?.partner || latest.sender || '私聊';
    const snippets = msgs.slice(0, 3).map(m => truncate(feishuText(m.text), 52));
    const mergedIds = msgs.map(m => `dm:${m.id}`);
    push({
      id: `dm:${latest.id}`,
      source: 'dm',
      title: truncate(feishuText(latest.text), 40),
      who: partner,
      detail: msgs.length > 1
        ? truncate(snippets.join('；'), 160)
        : (latest.text.length > 40 ? truncate(feishuText(latest.text), 160) : undefined),
      priority: msgs.some(m => m.deadlineAt) ? 'high' : 'medium',
      url: latest.url,
      createdAt: latest.ts,
      groupKey,
      ...(mergedIds.length > 1 ? { mergedIds } : {}),
    });
  }
  return reconcilePersonalReplies(snap, out);
}

/** Build the structured prompt sent to the Feishu triage engine (Doubao Pro) — fuses hot memory, tagged groups, meetings, @me, DMs, tasks, approvals & local dev progress into a crisp work storyline + action inbox. */
export function buildPersonalTriagePrompt(
  snap: PersonalFeishuSnapshot,
  dev?: DevStoryContext,
  activeMemory: string[] = [],
  repoMemories: RepoMemorySummary[] = [],
): string {
  const owner = snap.ownerName || '我';
  const sections: string[] = [];
  if (dev?.incremental) {
    sections.push('本轮只含增量。只返回有变化的故事线和事项，允许空数组。不要补写未提供的消息。');
    if (dev.removed?.length) sections.push('已离开当前列表，不再生成待办：' + dev.removed.slice(0, 30).join('、'));
    if (dev.reviewDigest) sections.push('手动刷新，无新增数据。仅复核上次摘要，不新增事项：' + dev.reviewDigest);
  }

  if (activeMemory.length) {
    sections.push('【我的长期热记忆（项目背景/对接人/既定口径）】');
    for (const mem of activeMemory) {
      sections.push(`- ${oneLine(mem).slice(0, 220)}`);
    }
  }
  if (repoMemories.length) {
    const repoLines: string[] = [];
    let budget = 800;
    for (const rm of repoMemories.slice(0, 3)) {
      for (const entry of rm.entries.slice(0, 6)) {
        const line = `- [${rm.repoName}] ${truncate(oneLine(entry), 100)}`;
        if (budget - line.length < 0) break;
        repoLines.push(line);
        budget -= line.length + 1;
      }
    }
    if (repoLines.length) {
      sections.push('\n【跟踪仓库只读项目记忆（供对齐项目背景与口径，禁止修改仓库）】');
      sections.push(...repoLines);
    }
  }
  const groupClusters = buildGroupClusters(snap);
  if (groupClusters.length) {
    sections.push(`\n【群聊会话（已按群/话题预聚合；重点标签：${(snap.watchTags || []).join(' / ')}）】`);
    for (const c of groupClusters.slice(0, 8)) {
      const recent = c.messages.slice(-4);
      const tags: string[] = [];
      if (c.tagName) tags.push(c.tagName);
      if (c.threadId) tags.push('话题');
      if (c.hasAtMe) tags.push('@我');
      const label = c.chatName ? `《${c.chatName}》` : (c.chatId ? `群(${c.chatId.slice(0, 10)})` : '群聊');
      const meta = `${tags.length ? `[${tags.join(' · ')}] ` : ''}${label}（${c.messages.length}条）`;
      const msgLines = recent.map(m => {
        const tm = new Date(m.ts + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
        return `  · ${tm} ${m.sender || '群成员'}: ${truncate(m.text, 85)}`;
      });
      sections.push(`- [at:${c.latest.id}] ${meta}\n${msgLines.join('\n')}`);
    }
  }
  if (snap.meetings.length) {
    sections.push('\n【近期会议纪要】');
    for (const m of snap.meetings.slice(0, 4)) {
      const dateStr = m.startAt ? new Date(m.startAt + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ') : '';
      const todoText = m.todos?.length ? `\n  待办: ${m.todos.slice(0, 4).map(t => truncate(oneLine(t), 60)).join(' | ')}` : '';
      const excerpt = m.excerpt ? `\n  摘录: ${oneLine(m.excerpt).slice(0, 260)}` : '';
      sections.push(`- [meeting:${m.id}] ${dateStr}《${m.topic}》${todoText}${excerpt}`);
    }
  }
  const dmClusters = buildDmClusters(snap);
  if (dmClusters.length) {
    sections.push('\n【私聊（已按对象预聚合）】');
    for (const c of dmClusters.slice(0, 6)) {
      const recent = c.messages.slice(-3);
      const msgLines = recent.map(m => {
        const tm = new Date(m.ts + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
        return `  · ${tm} ${m.sender || c.chatName || '对方'}: ${truncate(m.text, 80)}`;
      });
      sections.push(`- [dm:${c.latest.id}] ${c.chatName || '私聊'}（${c.messages.length}条）\n${msgLines.join('\n')}`);
    }
  }
  if (snap.tasks.length) {
    sections.push('\n【飞书待办】');
    for (const t of snap.tasks.slice(0, 6)) {
      sections.push(`- [${t.id}] ${truncate(t.title, 70)} ${t.status ?? ''}${t.at ? ' 截止 ' + new Date(t.at).toISOString() : ''}`);
    }
  }
  if (snap.approvals.length) {
    sections.push('\n【待审批】');
    for (const a of snap.approvals.slice(0, 5)) {
      sections.push(`- [${a.id}] ${truncate(a.title, 70)} ${a.status ?? ''}${a.urgent ? ' 加急' : ''}`);
    }
  }
  if (dev && (dev.agents.length || dev.recentCommits.length || dev.cards?.length || dev.items?.length)) {
    sections.push('\n【本机研发进展】');
    for (const a of dev.agents.slice(0, 4)) {
      sections.push(`- [Agent/${a.status}] ${a.title}${a.repo ? `(${a.repo})` : ''}${a.brief ? `：${truncate(a.brief, 50)}` : ''}`);
    }
    for (const c of dev.recentCommits.slice(0, 4)) {
      sections.push(`- [git] ${truncate(c, 70)}`);
    }
    for (const c of dev.cards?.slice(0, 12) ?? []) {
      sections.push(`- [看板/${c.id}/${c.status}] ${truncate(c.title, 70)} ${c.due ?? ''}`);
    }
    for (const i of dev.items?.slice(0, 12) ?? []) {
      sections.push(`- [${i.source ?? 'Item'}/${i.id}/${i.status}] ${truncate(i.title, 70)}`);
    }
  }

  return [
    `你是 ${owner} 的工作助手。严禁调用任何工具/命令/网络，仅基于下方文本直接输出一个紧凑合法的 JSON（总输出控制在 1600 字以内，不要 markdown 代码块，不要解释）：`,
    `1. storyline（${dev?.incremental ? '0~5' : '3~5'}条）：把会议、标签群、私聊和代码里的同一条工作线索串起来；summary<=60字，timeline 2~3条每条<=35字，nextStep<=30字。`,
    `2. items（最多8条，按重要紧急排序，**严格按“群/话题/私聊会话”合并成一件事，禁止按单条消息拆分**）：同一个群（或话题群的同一话题）、同一个私聊对象里围绕同一件事的多条讨论，只输出 1 条合并后的 item，使用该会话块的方括号 ID，把多个要点收拢写进 title(<=22字) 和 detail(<=65字)；who 写「群名 · 发起人」或「私聊人名/会议名」。过滤闲聊与机器人播报。`,
    `3. memorySuggestions（0~2条，每条<=50字）：值得长期记住且不在热记忆里的核心口径/对接人，没有输出 []。`,
    'JSON格式：{"digest":"3~4条要点用\\n分隔每条-开头","storyline":[{"id":"story:slug","topic":"<=16字线索名","status":"active|waiting|done","summary":"<=60字","timeline":["MM-DD 关键节点"],"nextStep":"<=30字","sources":["来源名"],"refId":"原始方括号ID如 meeting:xxx"}],"items":[{"id":"原始方括号ID","source":"meeting|at|dm|task|approval","title":"<=22字","who":"群名 · 人或会议","detail":"<=65字","due":"","priority":"high|medium|low"}],"memorySuggestions":[]}',
    '',
    sections.join('\n'),
  ].join('\n');
}

/** Parse structured JSON output from doubao/LLM triage; restores exact Feishu URLs deterministically by ID. */
export function parsePersonalTriageOutput(
  raw: string,
  snap: PersonalFeishuSnapshot,
  now = Date.now(),
): { digest?: string; items: PersonalActionItem[]; storyline: PersonalStoryEntry[]; memorySuggestions: string[] } | undefined {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s < 0 || e <= s) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned.slice(s, e + 1)) as Record<string, unknown>;
  } catch {
    return undefined;
  }

  if (!Array.isArray(parsed.items) && !Array.isArray(parsed.storyline) && typeof parsed.digest !== 'string') return undefined;

  // Build lookup maps of source URLs and conversation metadata so LLM never drops links or splits same-group/thread matters
  const urlById = new Map<string, string>();
  const msgById = new Map<string, PersonalMessageItem>();
  const clusterMsgIds = new Map<string, string[]>();
  const recordMsg = (prefix: 'at' | 'dm', m: PersonalMessageItem, fallbackChatName?: string) => {
    const key = `${prefix}:${m.id}`;
    const enriched: PersonalMessageItem = fallbackChatName && !m.chatName ? { ...m, chatName: fallbackChatName } : m;
    const prev = msgById.get(key);
    msgById.set(key, prev ? {
      ...prev,
      ...enriched,
      chatId: enriched.chatId || prev.chatId,
      chatName: enriched.chatName || prev.chatName,
      threadId: enriched.threadId || prev.threadId,
      url: enriched.url || prev.url,
    } : enriched);
    if (enriched.url) urlById.set(key, enriched.url);
    const ck = messageConversationKey(msgById.get(key)!);
    const list = clusterMsgIds.get(ck) ?? [];
    if (!list.includes(key)) list.push(key);
    clusterMsgIds.set(ck, list);
  };
  for (const m of snap.meetings) if (m.url) urlById.set(`meeting:${m.id}`, m.url);
  for (const g of snap.tagGroups ?? []) {
    for (const m of g.messages) recordMsg('at', { ...m, chatId: m.chatId || g.chatId }, g.chatName);
  }
  for (const m of snap.atMe) recordMsg('at', m);
  for (const m of snap.dms) recordMsg('dm', m);
  for (const t of snap.tasks) if (t.url) urlById.set(t.id, t.url);
  for (const a of snap.approvals) if (a.url) urlById.set(a.id, a.url);

  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const items: PersonalActionItem[] = [];
  const seen = new Set<string>();
  const itemIndexByGroup = new Map<string, number>();
  for (const r of rawItems) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Record<string, unknown>;
    const source = VALID_SOURCES.has(row.source as PersonalActionSource) ? (row.source as PersonalActionSource) : 'at';
    const title = typeof row.title === 'string' ? truncate(feishuText(row.title), 48) : '';
    if (!title) continue;
    const rawId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `${source}:${title}`;
    const id = stableId(source, rawId);
    if (seen.has(id)) continue;
    seen.add(id);
    const baseKey = rawId.split(':').slice(0, 2).join(':');
    const url = urlById.get(rawId) ?? urlById.get(baseKey) ?? (typeof row.url === 'string' && /^https?:\/\//.test(row.url.trim()) ? row.url.trim() : undefined);
    const priority = VALID_PRIOS.has(row.priority as PersonalActionPriority) ? (row.priority as PersonalActionPriority) : 'medium';
    const rawWho = typeof row.who === 'string' && row.who.trim() ? truncate(feishuText(row.who), 40) : undefined;
    const detail = typeof row.detail === 'string' && row.detail.trim() ? truncate(feishuText(row.detail), 180) : undefined;
    const due = typeof row.due === 'string' && row.due.trim() ? truncate(oneLine(row.due), 32) : undefined;

    const srcMsg = msgById.get(rawId) ?? msgById.get(baseKey);
    if (srcMsg && isAcknowledgement(srcMsg.text)) continue;
    const approval = snap.approvals.find(a => a.id === rawId);
    const meeting = snap.meetings.find(m => 'meeting:' + m.id === baseKey);
    let groupKey: string | undefined;
    if (source === 'at' || source === 'dm') {
      if (srcMsg) {
        groupKey = messageConversationKey(srcMsg);
      } else {
        const fromUrl = extractConversationFromUrl(url);
        if (source === 'dm' && fromUrl.chatId) groupKey = `dm-chat:${fromUrl.chatId}`;
        else if (source === 'at' && fromUrl.chatId && fromUrl.threadId) groupKey = `at-thread:${fromUrl.chatId}:${fromUrl.threadId}`;
        else if (source === 'at' && fromUrl.chatId) groupKey = `at-chat:${fromUrl.chatId}`;
      }
    }
    const who = source === 'at' ? formatGroupWho(srcMsg?.chatName, rawWho || srcMsg?.sender) : rawWho || srcMsg?.partner;
    const siblingIds = groupKey ? clusterMsgIds.get(groupKey) : undefined;
    const mergedIds = siblingIds && siblingIds.length > 1 ? [...new Set([id, ...siblingIds])] : undefined;

    // Hard safeguard: if LLM still emitted multiple items from the exact same group/thread/DM, merge them into one card.
    if (groupKey && itemIndexByGroup.has(groupKey)) {
      const idx = itemIndexByGroup.get(groupKey)!;
      const existing = items[idx];
      const existingTs = msgById.get(existing.id)?.ts ?? 0;
      const nextTs = srcMsg?.ts ?? 0;
      const preferNewer = nextTs > existingTs;
      const bestPriority: PersonalActionPriority = PRIO_RANK[priority] > PRIO_RANK[existing.priority] ? priority : existing.priority;
      const combinedIds = [...new Set([...(existing.mergedIds ?? [existing.id]), ...(mergedIds ?? [id])])];
      const mergedWho = source === 'at'
        ? formatGroupWho(srcMsg?.chatName, mergeSenders(existing.who, rawWho, srcMsg?.chatName))
        : mergeSenders(existing.who, rawWho);
      items[idx] = {
        ...existing,
        id: preferNewer ? id : existing.id,
        url: (preferNewer ? url : existing.url) ?? existing.url ?? url,
        priority: bestPriority,
        ...(mergedWho ? { who: mergedWho } : {}),
        ...(existing.due || due ? { due: existing.due || due } : {}),
        detail: mergeDetailText(existing.title, existing.detail, title, detail),
        groupKey,
        mergedIds: combinedIds,
      };
      continue;
    }

    if (groupKey) itemIndexByGroup.set(groupKey, items.length);
    items.push({
      id,
      source,
      title,
      ...(who ? { who } : {}),
      ...(detail ? { detail } : {}),
      ...(due ? { due } : {}),
      priority,
      ...(url ? { url } : {}),
      createdAt: srcMsg?.ts ?? approval?.at ?? meeting?.startAt ?? now,
      incident: !!srcMsg && incident(srcMsg.text),
      broadcast: !!srcMsg && !!broadcast(srcMsg),
      ...(source === 'approval' ? { urgent: !!approval && (approval.urgent || /紧急|加急/.test(approval.title)) } : {}),
      ...(groupKey ? { groupKey } : {}),
      ...(mergedIds ? { mergedIds } : {}),
    });
  }

  const rawStories = Array.isArray(parsed.storyline) ? parsed.storyline : [];
  const storyline: PersonalStoryEntry[] = [];
  for (const r of rawStories.slice(0, 8)) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Record<string, unknown>;
    const topic = typeof row.topic === 'string' ? truncate(oneLine(row.topic), 36) : '';
    const summary = typeof row.summary === 'string' ? truncate(oneLine(row.summary), 220) : '';
    if (!topic || !summary) continue;
    const status = VALID_STORY_STATUS.has(row.status as StoryStatus) ? (row.status as StoryStatus) : 'active';
    const timeline = Array.isArray(row.timeline)
      ? row.timeline.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map(x => truncate(oneLine(x), 120)).slice(0, 5)
      : [];
    const sources = Array.isArray(row.sources)
      ? row.sources.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map(x => truncate(oneLine(x), 36)).slice(0, 4)
      : [];
    const refId = typeof row.refId === 'string' ? row.refId.trim() : '';
    const refBase = refId ? refId.split(':').slice(0, 2).join(':') : '';
    const url = (typeof row.url === 'string' && /^https?:\/\//.test(row.url.trim()) ? row.url.trim() : undefined)
      ?? (refId ? urlById.get(refId) ?? urlById.get(refBase) : undefined);
    storyline.push({
      id: typeof row.id === 'string' && row.id.trim() ? truncate(row.id.trim(), 48) : stableId('meeting', topic),
      topic,
      status,
      summary,
      timeline,
      ...(typeof row.nextStep === 'string' && row.nextStep.trim() ? { nextStep: truncate(oneLine(row.nextStep), 120) } : {}),
      sources,
      ...(url ? { url } : {}),
    });
  }

  const rawMem = Array.isArray(parsed.memorySuggestions) ? parsed.memorySuggestions : [];
  const memorySuggestions = [...new Set(
    rawMem
      .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
      .map(x => truncate(oneLine(x), 180)),
  )].slice(0, 4);

  const digest = typeof parsed.digest === 'string' && parsed.digest.trim() ? parsed.digest.trim().slice(0, 600) : undefined;
  return { ...(digest ? { digest } : {}), items: reconcilePersonalReplies(snap, items), storyline, memorySuggestions };
}

export function saveTriagedPersonalActions(
  deckHome: string,
  items: PersonalActionItem[],
  engine: string | undefined,
  now = Date.now(),
  storyline?: PersonalStoryEntry[],
  memorySuggestions?: string[],
  triage?: TriageCheckpoint,
): PersonalActionsState {
  const prev = loadPersonalActionsState(deckHome);
  // Search for sent messages has a shorter look-back than incoming mentions.
  // A resolved question must not reopen simply because its reply aged out.
  const closed = new Map(prev.items.filter(x => x.groupKey && x.status === 'resolved').map(x => [x.groupKey, x]));
  items = items.map(item => {
    // Approvals without a server timestamp use scan time. Keep the original
    // time for a pending task so polling never creates a new notification key.
    if (item.source === 'approval') {
      const prior = prev.items.find(x => x.source === 'approval' && x.id === item.id);
      if (prior) return { ...item, createdAt: Math.min(prior.createdAt, item.createdAt) };
    }
    const prior = item.groupKey && closed.get(item.groupKey);
    if (prior && item.source !== 'promise-debt' && (item.signalAt ?? 0) <= (prior.signalAt ?? prior.createdAt))
      return { ...item, status: 'resolved' };
    return item;
  });
  const next: PersonalActionsState = {
    triage: triage ?? prev.triage,
    updatedAt: now,
    ...(engine ? { engine } : {}),
    items,
    storyline: storyline !== undefined ? storyline : prev.storyline,
    memorySuggestions: memorySuggestions !== undefined ? memorySuggestions : (prev.memorySuggestions ?? []),
    dismissed: prev.dismissed,
  };
  return savePersonalActionsState(deckHome, next);
}

export function dismissMemorySuggestion(deckHome: string, text: string): PersonalActionsState {
  const state = loadPersonalActionsState(deckHome);
  const clean = text.trim();
  state.memorySuggestions = (state.memorySuggestions ?? []).filter(x => x.trim() !== clean);
  return savePersonalActionsState(deckHome, state);
}

export function dismissPersonalAction(
  deckHome: string,
  id: string,
  now = Date.now(),
): PersonalActionsState {
  const state = loadPersonalActionsState(deckHome);
  const found = state.items.find(x => x.id === id);
  if (!found && state.dismissed[id]) return state;
  state.dismissed[id] = {
    id,
    source: found?.source ?? 'at',
    title: found?.title ?? id,
    ...(found?.who ? { who: found.who } : {}),
    dismissedAt: now,
    ...(found?.url ? { url: found.url } : {}),
    groupKey: found?.groupKey,
    ...(found?.mergedIds?.length ? { mergedIds: found.mergedIds } : {}),
  };
  return savePersonalActionsState(deckHome, state);
}

export function restorePersonalAction(deckHome: string, id: string): PersonalActionsState {
  const state = loadPersonalActionsState(deckHome);
  if (!Object.hasOwn(state.dismissed, id)) return state;
  const record = state.dismissed[id];
  const group = record?.groupKey;
  // A later scan can drop the original message. Restore its saved reference
  // without reviving an obsolete P0 signal or duplicating a newer sibling.
  if (record && !state.items.some(x => x.id === id || (group && x.groupKey === group))) {
    state.items.push({ id, source: record.source, title: record.title, who: record.who, url: record.url,
      groupKey: group, mergedIds: record.mergedIds, priority: 'low', incident: false, urgent: false, createdAt: record.dismissedAt });
  }
  if (group) for (const [k, record] of Object.entries(state.dismissed)) {
    if (record.groupKey === group) delete state.dismissed[k];
  }
  delete state.dismissed[id];
  return savePersonalActionsState(deckHome, state);
}

export function visiblePersonalActions(state: PersonalActionsState): {
  active: PersonalActionItem[];
  dismissed: DismissedActionMeta[];
} {
  const watermarks = new Map<string, number>();
  const dismissedIds = new Set<string>();
  for (const [k, meta] of Object.entries(state.dismissed)) {
    if (meta.groupKey) watermarks.set(meta.groupKey, Math.max(meta.dismissedAt, watermarks.get(meta.groupKey) ?? 0));
    dismissedIds.add(k);
    for (const mid of meta?.mergedIds ?? []) dismissedIds.add(mid);
  }
  const active = state.items.filter(x => {
    if (x.status === 'resolved') return false;
    if (x.groupKey && watermarks.has(x.groupKey)) return (x.signalAt ?? 0) > watermarks.get(x.groupKey)!;
    if (dismissedIds.has(x.id)) return false;
    if (x.mergedIds?.length && x.mergedIds.every(mid => dismissedIds.has(mid))) return false;
    return true;
  });
  const dismissed = Object.values(state.dismissed).sort((a, b) => b.dismissedAt - a.dismissedAt);
  return { active, dismissed };
}

const postponed = /晚点|稍后|下午(?:看|发|给|回)|回头|查下回你|会后拉齐|明天(?:看|发|给|回)|等我/;

export function reconcilePersonalReplies(snap: PersonalFeishuSnapshot, items: PersonalActionItem[]) {
  const messages = [...snap.atMe, ...snap.dms, ...snap.tagGroups.flatMap(g => g.messages)];
  const sent = new Map<string, PersonalMessageItem>();
  for (const m of snap.sentByMe ?? []) {
    const dm = m.chatId && snap.dms.some(x => x.chatId === m.chatId);
    const key = messageConversationKey(dm ? { ...m, bucket: 'dm' } : m);
    if ((sent.get(key)?.ts ?? 0) < m.ts) sent.set(key, m);
  }
  const result: PersonalActionItem[] = [];
  for (const item of items) {
    const key = item.groupKey;
    if (!key) { result.push(item); continue; }
    const group = messages.filter(m => messageConversationKey(m) === key);
    const origin = group.find(m => m.bucket + ':' + m.id === item.id);
    const silent = origin ? broadcast(origin) : item.broadcast || (group.length > 0 && group.every(broadcast));
    const signals = group.filter(m => !broadcast(m) && !isAcknowledgement(m.text) && !m.bot && m.sender !== '机器人' &&
      (m.mentioned || (m.bucket === 'at' && m.mentioned !== false && snap.atMe.includes(m)) || /[?？]|请确认|能否|麻烦|帮忙/.test(m.text)));
    const signalAt = silent ? 0 : Math.max(0, ...signals.map(m => m.ts));
    const reply = sent.get(key);
    const newer = reply && reply.ts > (signalAt || item.createdAt);
    if (item.source === 'promise-debt' && !newer) { result.push(item); continue; }
    if (newer && postponed.test(reply.text)) continue;
    const requests = signals.filter(m => m.bucket === 'at' && m.mentioned && m.direct !== false && m.ts > (reply?.ts ?? 0) &&
      m.sender === origin?.sender && (m.needsReply || /[?？]|请|催|进展|帮|看下|处理|确认|跟进/.test(m.text)));
    const repeated = !!origin && requests.includes(origin) && new Set(requests.map(m => m.id)).size > 1;
    result.push({ ...item, createdAt: origin?.ts ?? (signalAt || item.createdAt), signalAt,
      repeated, direct: origin?.direct ?? origin?.mentioned,
      broadcast: !!silent, incident: !!origin && incident(origin.text),
      priority: silent ? 'low' : item.priority,
      status: newer ? 'resolved' : 'open' });
  }
  for (const [groupKey, m] of sent) {
    if (!postponed.test(m.text)) continue;
    if (result.some(x => x.groupKey === groupKey && (x.id === 'promise:' + m.id || (x.signalAt ?? 0) > m.ts))) continue;
    result.push({ id: 'promise:' + m.id, groupKey, source: 'promise-debt', priority: 'medium',
      title: '待兑现 · ' + truncate(m.text, 50), who: m.chatName, createdAt: m.ts, url: m.url });
  }
  return result;
}
