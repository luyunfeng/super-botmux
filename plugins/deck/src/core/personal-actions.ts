// Proactive personal action inbox triaged by Feishu digest assistant (doubao CLI) + persistent dismiss/restore state.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PersonalFeishuSnapshot } from '../scan/feishu-personal.js';
import type { RepoMemorySummary } from './personal-memory.js';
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
  memorySuggestions?: string[];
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
    const memorySuggestions = Array.isArray(raw.memorySuggestions)
      ? raw.memorySuggestions.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, 6)
      : [];
    const dismissed = raw.dismissed && typeof raw.dismissed === 'object' && !Array.isArray(raw.dismissed)
      ? raw.dismissed
      : {};
    return {
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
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

/** Build the structured prompt sent to the Feishu triage engine (Doubao Pro) — fuses hot memory, tagged groups, meetings, @me, DMs, tasks, approvals & local dev progress into a crisp work storyline + action inbox. */
export function buildPersonalTriagePrompt(
  snap: PersonalFeishuSnapshot,
  dev?: DevStoryContext,
  activeMemory: string[] = [],
  repoMemories: RepoMemorySummary[] = [],
): string {
  const owner = snap.ownerName || '我';
  const sections: string[] = [];
  const seenMsgIds = new Set<string>();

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
  if (snap.tagGroups?.length) {
    sections.push(`\n【重点标签群（${(snap.watchTags || ['on track']).join(' / ')}）】`);
    for (const g of snap.tagGroups.slice(0, 4)) {
      const msgLines = g.messages.slice(0, 4).map(m => {
        seenMsgIds.add(m.id);
        const tm = new Date(m.ts + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
        return `  · [at:${m.id}] ${tm} ${m.sender || '群成员'}: ${truncate(m.text, 75)}`;
      });
      sections.push(`- [${g.tagName}]《${g.chatName}》(${g.messages.length}条)${msgLines.length ? '\n' + msgLines.join('\n') : ''}`);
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
  const dedupAtMe = snap.atMe.filter(m => !seenMsgIds.has(m.id));
  if (dedupAtMe.length) {
    sections.push('\n【跨群 @我】');
    for (const m of dedupAtMe.slice(0, 8)) {
      sections.push(`- [at:${m.id}] ${m.sender || '群成员'}: ${truncate(m.text, 75)}`);
    }
  }
  if (snap.dms.length) {
    sections.push('\n【私聊】');
    for (const m of snap.dms.slice(0, 8)) {
      sections.push(`- [dm:${m.id}] ${m.partner || m.sender || '私聊'}: ${truncate(m.text, 75)}`);
    }
  }
  if (snap.tasks.length) {
    sections.push('\n【飞书待办】');
    for (const t of snap.tasks.slice(0, 6)) {
      sections.push(`- [${t.id}] ${truncate(t.title, 70)}`);
    }
  }
  if (snap.approvals.length) {
    sections.push('\n【待审批】');
    for (const a of snap.approvals.slice(0, 5)) {
      sections.push(`- [${a.id}] ${truncate(a.title, 70)}`);
    }
  }
  if (dev && (dev.agents.length || dev.recentCommits.length)) {
    sections.push('\n【本机研发进展】');
    for (const a of dev.agents.slice(0, 4)) {
      sections.push(`- [Agent/${a.status}] ${a.title}${a.repo ? `(${a.repo})` : ''}${a.brief ? `：${truncate(a.brief, 50)}` : ''}`);
    }
    for (const c of dev.recentCommits.slice(0, 4)) {
      sections.push(`- [git] ${truncate(c, 70)}`);
    }
  }

  return [
    `你是 ${owner} 的专属工作管家（豆姐）。严禁调用任何工具/命令/网络，仅基于下方文本直接输出一个紧凑合法的 JSON（总输出控制在 1600 字以内，不要 markdown 代码块，不要解释）：`,
    `1. storyline（3~5条）：把会议、标签群、私聊和代码里的同一条工作线索串起来；summary<=60字，timeline 2~3条每条<=35字，nextStep<=30字。`,
    `2. items（最多10条，按重要紧急排序）：过滤闲聊与机器人播报，只留会议里留给 ${owner} 的事、别人找我确认/催进度的事、待审批和待办；title<=22字，detail<=40字。`,
    `3. memorySuggestions（0~2条，每条<=50字）：值得长期记住且不在热记忆里的核心口径/对接人，没有输出 []。`,
    'JSON格式：{"digest":"3~4条要点用\\n分隔每条-开头","storyline":[{"id":"story:slug","topic":"<=16字线索名","status":"active|waiting|done","summary":"<=60字","timeline":["MM-DD 关键节点"],"nextStep":"<=30字","sources":["来源名"],"refId":"原始方括号ID如 meeting:xxx"}],"items":[{"id":"原始方括号ID","source":"meeting|at|dm|task|approval","title":"<=22字","who":"人或会议","detail":"<=40字","due":"","priority":"high|medium|low"}],"memorySuggestions":[]}',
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
  return { ...(digest ? { digest } : {}), items, storyline, memorySuggestions };
}

export function saveTriagedPersonalActions(
  deckHome: string,
  items: PersonalActionItem[],
  engine: string | undefined,
  now = Date.now(),
  storyline?: PersonalStoryEntry[],
  memorySuggestions?: string[],
): PersonalActionsState {
  const prev = loadPersonalActionsState(deckHome);
  const next: PersonalActionsState = {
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
