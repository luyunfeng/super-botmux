// Proactive personal action inbox triaged by Feishu digest assistant (doubao CLI) + persistent dismiss/restore state.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PersonalFeishuSnapshot } from '../scan/feishu-personal.js';
import { writeFileAtomic } from './paths.js';
import { oneLine, truncate } from './text.js';

export type PersonalActionSource = 'meeting' | 'at' | 'dm' | 'task' | 'approval';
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
  agents: Array<{ title: string; brief?: string; repo?: string; branch?: string; status: string }>;
  recentCommits: string[];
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
}

export interface DismissedActionMeta {
  id: string;
  source: PersonalActionSource;
  title: string;
  who?: string;
  dismissedAt: number;
}

export interface PersonalActionsState {
  updatedAt: number;
  engine?: string;
  items: PersonalActionItem[];
  storyline: PersonalStoryEntry[];
  dismissed: Record<string, DismissedActionMeta>;
}

const VALID_SOURCES = new Set<PersonalActionSource>(['meeting', 'at', 'dm', 'task', 'approval']);
const VALID_PRIOS = new Set<PersonalActionPriority>(['high', 'medium', 'low']);
const VALID_STORY_STATUS = new Set<StoryStatus>(['active', 'waiting', 'done']);
const MAX_DISMISSED = 400;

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
    const dismissed = raw.dismissed && typeof raw.dismissed === 'object' && !Array.isArray(raw.dismissed)
      ? raw.dismissed
      : {};
    return {
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      ...(typeof raw.engine === 'string' ? { engine: raw.engine } : {}),
      items,
      storyline,
      dismissed,
    };
  } catch {
    return { updatedAt: 0, items: [], storyline: [], dismissed: {} };
  }
}

function savePersonalActionsState(deckHome: string, state: PersonalActionsState): PersonalActionsState {
  // Prune oldest dismissed records if over cap
  const entries = Object.entries(state.dismissed);
  if (entries.length > MAX_DISMISSED) {
    entries.sort((a, b) => b[1].dismissedAt - a[1].dismissedAt);
    state.dismissed = Object.fromEntries(entries.slice(0, MAX_DISMISSED));
  }
  writeFileAtomic(personalActionsPath(deckHome), JSON.stringify(state, null, 2) + '\n');
  return state;
}

function stableId(source: PersonalActionSource, seed: string): string {
  const clean = seed.trim();
  if (/^[a-zA-Z0-9:_-]{4,80}$/.test(clean)) return clean;
  return `${source}:${createHash('sha1').update(`${source}|${clean}`).digest('hex').slice(0, 12)}`;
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
      title: truncate(oneLine(a.title), 40),
      who: '飞书审批',
      priority: 'high',
      url: a.url,
      createdAt: a.at ?? now,
    });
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
  for (const m of snap.atMe.filter(x => x.needsReply).slice(0, 8)) {
    push({
      id: `at:${m.id}`,
      source: 'at',
      title: truncate(oneLine(m.text), 40),
      who: m.sender || '群成员',
      detail: m.text.length > 40 ? truncate(m.text, 160) : undefined,
      priority: m.deadlineAt ? 'high' : 'medium',
      url: m.url,
      createdAt: m.ts,
    });
  }
  for (const m of snap.dms.filter(x => x.needsReply).slice(0, 6)) {
    push({
      id: `dm:${m.id}`,
      source: 'dm',
      title: truncate(oneLine(m.text), 40),
      who: m.partner || m.sender || '私聊',
      detail: m.text.length > 40 ? truncate(m.text, 160) : undefined,
      priority: m.deadlineAt ? 'high' : 'medium',
      url: m.url,
      createdAt: m.ts,
    });
  }
  return out;
}

/** Build the structured prompt sent to the Feishu triage engine (doubao CLI) — fuses tagged groups, meetings, @me, DMs, tasks, approvals & local dev progress into a work storyline + action inbox. */
export function buildPersonalTriagePrompt(snap: PersonalFeishuSnapshot, dev?: DevStoryContext): string {
  const owner = snap.ownerName || '我';
  const sections: string[] = [];

  if (snap.tagGroups?.length) {
    sections.push(`【飞书重点标签群（${(snap.watchTags || ['on track']).join(' / ')}）近期讨论】`);
    for (const g of snap.tagGroups.slice(0, 6)) {
      const msgLines = g.messages.slice(0, 6).map(m => {
        const tm = new Date(m.ts + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
        return `    · [at:${m.id}] ${tm} ${m.sender || '群成员'}: ${truncate(m.text, 100)} url=${m.url ?? ''}`;
      });
      sections.push(`- [标签:${g.tagName}] 群《${g.chatName}》(${g.messages.length}条近72h消息)${msgLines.length ? '\n' + msgLines.join('\n') : ''}`);
    }
  }
  if (snap.meetings.length) {
    sections.push('\n【近期视频会议与纪要/妙记】');
    for (const m of snap.meetings.slice(0, 4)) {
      const dateStr = m.startAt ? new Date(m.startAt + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ') : '';
      const todoText = m.todos?.length ? `\n  纪要待办: ${m.todos.slice(0, 5).join(' | ')}` : '';
      const excerpt = m.excerpt ? `\n  纪要摘录: ${oneLine(m.excerpt).slice(0, 420)}` : '';
      sections.push(`- [meeting:${m.id}] ${dateStr} 《${m.topic}》 url=${m.url ?? ''}${todoText}${excerpt}`);
    }
  }
  if (snap.atMe.length) {
    sections.push('\n【近 48h 跨群 @我】');
    for (const m of snap.atMe.slice(0, 12)) {
      sections.push(`- [at:${m.id}] ${m.sender || '群成员'}: ${truncate(m.text, 100)} url=${m.url ?? ''}`);
    }
  }
  if (snap.dms.length) {
    sections.push('\n【近 48h 私聊】');
    for (const m of snap.dms.slice(0, 10)) {
      sections.push(`- [dm:${m.id}] ${m.partner || m.sender || '私聊'}: ${truncate(m.text, 100)} url=${m.url ?? ''}`);
    }
  }
  if (snap.tasks.length) {
    sections.push('\n【飞书未完成待办】');
    for (const t of snap.tasks.slice(0, 8)) {
      sections.push(`- [${t.id}] ${t.title} url=${t.url ?? ''}`);
    }
  }
  if (snap.approvals.length) {
    sections.push('\n【待审批】');
    for (const a of snap.approvals.slice(0, 6)) {
      sections.push(`- [${a.id}] ${a.title} url=${a.url ?? ''}`);
    }
  }
  if (dev && (dev.agents.length || dev.recentCommits.length)) {
    sections.push('\n【本机近期研发与 Agent 进展】');
    for (const a of dev.agents.slice(0, 5)) {
      sections.push(`- [Herdr/${a.status}] ${a.title}${a.repo ? ` (${a.repo}${a.branch ? '@' + a.branch : ''})` : ''}${a.brief ? `：${truncate(a.brief, 80)}` : ''}`);
    }
    for (const c of dev.recentCommits.slice(0, 5)) {
      sections.push(`- [git] ${truncate(c, 90)}`);
    }
  }

  return [
    `你是 ${owner} 的专属个人工作管家（豆姐）。不要调用任何外部工具，直接结合下方「重点标签群讨论、近期视频会议纪要、跨群@我、私聊、待办/审批、本机研发进展」，输出两件事：`,
    `一、上班故事线（storyline，3~6条）：把分散在会议、标签群、私聊和本地代码里的同一件事/同一条项目线索串起来，讲清来龙去脉、当前卡在哪、下一步是什么；`,
    `二、待处理事项清单（items，最多15条，按重要紧急排序）：严格过滤纯闲聊与机器人播报，重点保留会议里留给 ${owner} 的事（source="meeting"）、别人找我确认/催进度的事（source="at"|"dm"）、待审批（source="approval"）与飞书待办（source="task"）。`,
    '严格只输出一个合法 JSON 对象，不要 markdown 代码块，不要开场白：',
    '{"digest":"3~5条人话总览，用\\n分隔，每条-开头","storyline":[{"id":"story:简短英文slug","topic":"<=18字项目或事件线索名","status":"active|waiting|done","summary":"1~2句人话讲清整件事的来龙去脉与现状","timeline":["MM-DD 会议/群里定了什么","MM-DD 谁私聊或代码推进到哪"],"nextStep":"下一步要干嘛，没有就留空","sources":["标签群名或会议名或Herdr"],"url":"最相关的飞书链接没有就留空"}],"items":[{"id":"沿用方括号里的原始ID如 at:om_xxx 或 meeting:xxx:1","source":"meeting|at|dm|task|approval","title":"<=24字动词开头说清要干嘛","who":"谁找我或哪场会议","detail":"一句话补充原话背景或具体要求","due":"截止时间没有就留空","priority":"high|medium|low","url":"原样保留对应的url没有就留空"}]}',
    '',
    sections.join('\n'),
  ].join('\n');
}

/** Parse structured JSON output from doubao/LLM triage; safely falls back to deterministic extraction. */
export function parsePersonalTriageOutput(
  raw: string,
  snap: PersonalFeishuSnapshot,
  now = Date.now(),
): { digest?: string; items: PersonalActionItem[]; storyline: PersonalStoryEntry[] } | undefined {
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

  // Build lookup map of source URLs so LLM never drops or hallucinates links
  const urlById = new Map<string, string>();
  for (const m of snap.meetings) if (m.url) urlById.set(`meeting:${m.id}`, m.url);
  for (const m of snap.atMe) if (m.url) urlById.set(`at:${m.id}`, m.url);
  for (const m of snap.dms) if (m.url) urlById.set(`dm:${m.id}`, m.url);
  for (const g of snap.tagGroups ?? []) {
    for (const m of g.messages) if (m.url) urlById.set(`at:${m.id}`, m.url);
  }
  for (const t of snap.tasks) if (t.url) urlById.set(t.id, t.url);
  for (const a of snap.approvals) if (a.url) urlById.set(a.id, a.url);

  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const items: PersonalActionItem[] = [];
  const seen = new Set<string>();
  for (const r of rawItems) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Record<string, unknown>;
    const source = VALID_SOURCES.has(row.source as PersonalActionSource) ? (row.source as PersonalActionSource) : 'at';
    const title = typeof row.title === 'string' ? truncate(oneLine(row.title), 48) : '';
    if (!title) continue;
    const rawId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `${source}:${title}`;
    const id = stableId(source, rawId);
    if (seen.has(id)) continue;
    seen.add(id);
    const baseKey = rawId.split(':').slice(0, 2).join(':');
    const url = (typeof row.url === 'string' && /^https?:\/\//.test(row.url.trim()) ? row.url.trim() : undefined)
      ?? urlById.get(rawId)
      ?? urlById.get(baseKey);
    const priority = VALID_PRIOS.has(row.priority as PersonalActionPriority) ? (row.priority as PersonalActionPriority) : 'medium';
    items.push({
      id,
      source,
      title,
      ...(typeof row.who === 'string' && row.who.trim() ? { who: truncate(oneLine(row.who), 40) } : {}),
      ...(typeof row.detail === 'string' && row.detail.trim() ? { detail: truncate(oneLine(row.detail), 180) } : {}),
      ...(typeof row.due === 'string' && row.due.trim() ? { due: truncate(oneLine(row.due), 32) } : {}),
      priority,
      ...(url ? { url } : {}),
      createdAt: now,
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
    const url = typeof row.url === 'string' && /^https?:\/\//.test(row.url.trim()) ? row.url.trim() : undefined;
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

  const digest = typeof parsed.digest === 'string' && parsed.digest.trim() ? parsed.digest.trim().slice(0, 600) : undefined;
  return { ...(digest ? { digest } : {}), items, storyline };
}

export function saveTriagedPersonalActions(
  deckHome: string,
  items: PersonalActionItem[],
  engine: string | undefined,
  now = Date.now(),
  storyline?: PersonalStoryEntry[],
): PersonalActionsState {
  const prev = loadPersonalActionsState(deckHome);
  const next: PersonalActionsState = {
    updatedAt: now,
    ...(engine ? { engine } : {}),
    items,
    storyline: storyline !== undefined ? storyline : prev.storyline,
    dismissed: prev.dismissed,
  };
  return savePersonalActionsState(deckHome, next);
}

export function dismissPersonalAction(
  deckHome: string,
  id: string,
  now = Date.now(),
): PersonalActionsState {
  const state = loadPersonalActionsState(deckHome);
  const found = state.items.find(x => x.id === id);
  state.dismissed[id] = {
    id,
    source: found?.source ?? 'at',
    title: found?.title ?? id,
    ...(found?.who ? { who: found.who } : {}),
    dismissedAt: now,
  };
  return savePersonalActionsState(deckHome, state);
}

export function restorePersonalAction(deckHome: string, id: string): PersonalActionsState {
  const state = loadPersonalActionsState(deckHome);
  delete state.dismissed[id];
  return savePersonalActionsState(deckHome, state);
}

export function visiblePersonalActions(state: PersonalActionsState): {
  active: PersonalActionItem[];
  dismissed: DismissedActionMeta[];
} {
  const active = state.items.filter(x => !state.dismissed[x.id]);
  const dismissed = Object.values(state.dismissed).sort((a, b) => b.dismissedAt - a.dismissedAt);
  return { active, dismissed };
}
