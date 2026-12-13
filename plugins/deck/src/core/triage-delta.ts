// Only inputs to the model belong here. Calendar thresholds, sent replies and
// notification eligibility are evaluated locally against the full scan every time.
import { createHash } from 'node:crypto';
import type { PersonalFeishuSnapshot, PersonalMessageItem } from '../scan/feishu-personal.js';
import type { RepoMemorySummary } from './personal-memory.js';
import type { DeckSnapshot, FeishuEngineConfig } from '../types.js';
import type { DevStoryContext, PersonalActionItem, TriageCheckpoint } from './personal-actions.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function devStoryContext(snapshot?: DeckSnapshot): DevStoryContext {
  return {
    agents: (snapshot?.agents ?? []).slice(0, 8).map(a => ({
      key: a.key, title: a.summary?.title || a.name || a.title, brief: a.summary?.brief,
      repo: a.repo?.split('/').pop(), branch: a.branch, status: a.status,
    })),
    recentCommits: (snapshot?.branches ?? []).filter(b => b.subject)
      .sort((a, b) => b.lastCommitAt - a.lastCommitAt).slice(0, 8)
      .map(b => `${b.repoName}@${b.name}: ${b.subject}`),
    cards: (snapshot?.cards ?? []).map(({ id, title, status, due }) => ({ id, title, status, due })),
    items: (snapshot?.items ?? snapshot?.orcaItems ?? []).map(({ id, source, bot, title, status }) =>
      ({ id, source, bot, title, status })),
  };
}

function messageFields(m: PersonalMessageItem) {
  return [m.chatId, m.chatName, m.threadId, m.sender, m.partner, m.text, m.deadlineAt,
    m.needsReply, m.bot, m.mentioned, m.direct, m.broadcast];
}

export function prepareTriage(
  snap: PersonalFeishuSnapshot, dev: DevStoryContext, last?: TriageCheckpoint,
  background?: { hot: string[]; repos: RepoMemorySummary[]; engine?: FeishuEngineConfig },
) {
  const scope = hash([snap.profile, snap.ownerName]);
  const previous = last?.scope === scope ? last : undefined;
  const records: Record<string, string> = {};
  const unchanged = new Set<string>();
  const edited = new Set<string>();
  const changed = (key: string, fields: unknown, actionId?: string) => {
    records[key] = hash(fields);
    if (records[key] !== previous?.records[key]) {
      if (actionId) edited.add(actionId);
      return true;
    }
    if (actionId) unchanged.add(actionId);
    return false;
  };

  const hot = background?.hot.filter(entry => changed('memory:' + hash(entry), entry));
  const repos = background?.repos.slice(0, 3).map(r => ({
    ...r, entries: r.entries.slice(0, 6).filter(entry => changed('repo:' + hash([r.repoName, entry]), entry)),
  })).filter(r => r.entries.length);
  if (background) {
    const { engine } = background;
    changed('context', [
      engine?.enabled, engine?.cli, engine?.model, engine?.effort, engine?.bot, engine?.env_id, engine?.profile, [...(snap.watchTags ?? [])].sort()]);
  }
  const delta: PersonalFeishuSnapshot = {
    profile: snap.profile, ownerName: snap.ownerName, at: snap.at, watchTags: snap.watchTags,
    timeline: [], flags: [], gaps: [],
    atMe: snap.atMe.filter(m => changed('at:' + m.id, messageFields(m), 'at:' + m.id)),
    dms: snap.dms.filter(m => changed('dm:' + m.id, messageFields(m), 'dm:' + m.id)),
    tagGroups: snap.tagGroups.map(g => ({
      ...g, messages: g.messages.filter(m => changed(`tag:${g.chatId}:${m.id}`,
        [g.tagName, g.chatName, ...messageFields(m)], 'at:' + m.id)),
    })).filter(g => g.messages.length),
    tasks: snap.tasks.filter(t => changed('task:' + t.id, [t.title, t.status, t.at, t.dayOnly], t.id)),
    approvals: snap.approvals.filter(a => changed('approval:' + a.id, [a.title, a.status, a.urgent], a.id)),
    meetings: snap.meetings.filter(m => changed('meeting:' + m.id,
      [m.topic, m.startAt, m.todos, m.excerpt], 'meeting:' + m.id)),
  };
  const context: DevStoryContext = {
    incremental: !!previous,
    agents: dev.agents.filter(a => changed('agent:' + a.key, a)),
    recentCommits: dev.recentCommits.filter(c => changed('git:' + hash(c), c)),
    cards: dev.cards?.filter(c => changed('card:' + c.id, c)),
    items: dev.items?.filter(i => changed(`item:${i.source ?? ''}:${i.bot}:${i.id}`, i)),
  };

  // A failed source is not evidence of deletion. Keep its previous hashes so
  // recovery does not replay the entire source or close a pending matter.
  const missing = new Set(snap.gaps.map(g => g.area));
  const unavailable = new Set<string>();
  if (missing.has('个人待办')) unavailable.add('task');
  if (missing.has('待审批')) unavailable.add('approval');
  if (missing.has('近期会议')) unavailable.add('meeting');
  if (missing.has('私聊消息')) unavailable.add('dm');
  if (missing.has('跨群 @我')) unavailable.add('at');
  if ([...missing].some(x => /^(飞书标签群|标签「|群消息\()/.test(x))) unavailable.add('tag');
  const removed: string[] = [];
  for (const [key, digest] of Object.entries(previous?.records ?? {})) {
    if (Object.hasOwn(records, key)) continue;
    const kind = key.split(':', 1)[0];
    if (unavailable.has(kind)) {
      records[key] = digest;
      if (kind === 'tag') unchanged.add('at:' + key.split(':').at(-1));
      else if (kind === 'task' || kind === 'approval') unchanged.add(key.slice(kind.length + 1));
      else unchanged.add(key);
    } else if (kind === 'tag') {
      removed.push('at:' + key.split(':').at(-1));
    } else if (['at', 'dm', 'task', 'approval', 'card', 'item', 'meeting'].includes(kind)) {
      removed.push(kind === 'task' || kind === 'approval' ? key.slice(kind.length + 1) : key);
    }
  }
  context.removed = [...new Set(removed)].filter(id => !unchanged.has(id) && !edited.has(id));
  const fingerprint = hash([scope, Object.keys(records).sort().map(key => [key, records[key]])]);
  const retained = (previous?.modelItems ?? []).filter(x => {
    const id = x.source === 'meeting' ? x.id.split(':').slice(0, 2).join(':') : x.id;
    return unchanged.has(id) && !edited.has(id);
  });
  return { delta, context, scope, records, fingerprint, previous, retained, hot, repos, unavailable };
}

/** One matter per conversation. A new signal takes precedence over its cached title. */
export function mergeActions(primary: PersonalActionItem[], secondary: PersonalActionItem[]) {
  const ids = new Set(primary.map(x => x.id));
  const groups = new Set(primary.map(x => x.groupKey).filter(Boolean));
  return [...primary, ...secondary.filter(x => !ids.has(x.id) && !(x.groupKey && groups.has(x.groupKey)))];
}
