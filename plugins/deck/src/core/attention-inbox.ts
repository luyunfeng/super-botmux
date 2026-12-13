import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Attention, DeckConfig, DeckSnapshot, Exec } from '../types.js';
import { canonicalPath, writeFileAtomic } from './paths.js';
import { loadPersonalActionsState, visiblePersonalActions } from './personal-actions.js';
import { preRun, type PreRunBrief } from './pre-runner.js';
import { dayKey, localMinutes } from './time.js';

export interface InboxItem extends Attention {
  correlationKey: string;
  priority: 'P0' | 'P1' | 'P2';
  members: string[];
  officeId?: string;
  url?: string;
  dirtyPath?: string;
  brief?: PreRunBrief;
  briefKey?: string;
  firstSeen: number;
}
interface State {
  items: InboxItem[];
  dirty: Record<string, { at: number; changes: string }>;
}

export function batchSlot(now: number, tz: string) {
  const min = localMinutes(now, tz);
  return [600, 960].includes(min) ? dayKey(now, tz) + ':' + min : undefined;
}

export function createAttentionInbox(home: string, exec: Exec) {
  const path = join(home, 'state', 'attention-inbox.json');
  let state: State = { items: [], dirty: {} };
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (Array.isArray(saved.items) && saved.dirty) state = saved;
  } catch { /* first scan */ }
  const briefs = new Map<string, PreRunBrief>();
  const running = new Set<string>();
  const retry = new Map<string, number>();
  let initialized = false;
  let lastReport = '';
  return (snap: DeckSnapshot, cfg: DeckConfig): InboxItem[] => {
    const now = snap.at;
    const aliases = new Map<string, string>();
    for (const a of snap.agents) {
      const repoKey = a.repo && a.branch && canonicalPath(a.repo) + '@' + a.branch;
      const chatKey = a.chatId && 'feishu:' + a.chatId + ':' + (a.threadId || '');
      if (chatKey && repoKey) aliases.set(chatKey, repoKey);
      if (a.itemId && (repoKey || chatKey)) aliases.set(a.source + ':' + a.itemId, (repoKey || chatKey)!);
    }
    const byKey = new Map<string, InboxItem>();
    const previous = new Map(state.items.map(x => [x.correlationKey, x]));
    const add = (a: Attention, priority: InboxItem['priority'], fallback = a.id, extra: Partial<InboxItem> = {}) => {
      const correlationKey = a.repo && a.branch ? canonicalPath(a.repo) + '@' + a.branch : aliases.get(fallback) ?? fallback;
      const old = byKey.get(correlationKey);
      const prev = previous.get(correlationKey);
      const item: InboxItem = { ...a, priority, correlationKey, members: [a.id], firstSeen: prev?.priority === priority && prev.members.includes(a.id) ? prev.firstSeen : now, ...extra };
      if (!old) { byKey.set(correlationKey, item); return item; }
      const [first, other] = old.priority <= priority ? [old, item] : [item, old];
      const merged = { ...other, ...first, members: [...new Set([...old.members, a.id])],
        detail: [first.detail, other.title].filter(Boolean).join(' · ') };
      byKey.set(correlationKey, merged);
      return merged;
    };
    const agents = new Map<string, string>();
    for (const a of snap.agents) {
      const key = a.chatId ? 'feishu:' + a.chatId + ':' + (a.threadId || '') : a.itemId ? a.source + ':' + a.itemId : a.key;
      agents.set(a.key, key);
      if (a.decision && !a.parentKey && !['blocked', 'needs_you', 'working'].includes(a.status))
        add({ id: 'decision:' + a.key, kind: 'question', severity: 'medium', title: a.title, detail: a.lastSaid,
          agent: a.key, repo: a.repo, branch: a.branch, since: a.updatedAt }, 'P1', key);
    }
    for (const a of snap.attention) {
      if (a.kind === 'unfiled-activity' || a.kind === 'agent-done') continue;
      const fallback = a.agent ? agents.get(a.agent) : a.id.replace('-item:', ':');
      const tier = a.kind === 'agent-blocked' || a.kind.endsWith('-item') ? 'P0' : a.kind === 'branch-done-unmerged' ? 'P2' : 'P1';
      add(a, tier, fallback);
    }
    const dirty: State['dirty'] = {};
    for (const b of snap.branches) {
      if (!b.dirty) continue;
      const dir = canonicalPath(b.worktree || b.repo);
      const busy = snap.agents.some(a => a.status === 'working' && (b.agents.includes(a.key) ||
        (a.cwd && canonicalPath(a.cwd) === dir) || (a.repo === b.repo && a.branch === b.name)));
      const changes = b.name + ':' + b.head + ':' + b.dirty + ':' + (b.dirtyAt ?? '');
      const old = state.dirty[dir];
      const at = busy ? now : old?.changes === changes ? old.at : old ? now : b.dirtyAt || now;
      dirty[dir] = { at, changes };
      if (busy || now - at < 7_200_000) continue;
      add({ kind: 'dirty', id: 'dirty:' + dir, title: b.repoName + ' · ' + b.name + ' 有 ' + b.dirty + ' 处未提交改动',
        severity: 'low', repo: b.repo, branch: b.name, since: at }, 'P2', dir, { dirtyPath: dir });
    }
    for (const x of visiblePersonalActions(loadPersonalActionsState(home)).active) {
      const key = x.groupKey?.replace(/^(at|dm)-chat:(.+)$/, 'feishu:$2:').replace(/^at-thread:/, 'feishu:');
      const route = cfg.projectRoutes?.find(r => r.match && [x.who, x.title, x.detail, x.groupKey].some(v => v?.includes(r.match)));
      const repo = route?.repo && canonicalPath(route.repo);
      const branch = route?.branch || snap.repos.find(r => r.path === repo)?.defaultBranch;
      const priority = x.source === 'promise-debt' ? 'P1' : x.repeated || /生产故障|P0告警/.test(x.title) ? 'P0' : x.priority === 'low' ? 'P2' : 'P1';
      const item = add({ kind: 'office', id: 'office:' + x.id, title: x.title, detail: [x.who, x.detail].filter(Boolean).join(' · '),
        severity: priority === 'P0' ? 'high' : priority === 'P1' ? 'medium' : 'low', since: x.createdAt, repo, branch },
        priority, key, { officeId: x.id, url: x.url });
      if (!repo || priority === 'P2' || !['at','dm'].includes(x.source)) continue;
      const prev = previous.get(item.correlationKey);
      if (cfg.preRunner?.enabled === false || cfg.preRunner?.cli === 'off') continue;
      const job = createHash('sha256').update(JSON.stringify([repo, x.id, x.title, cfg.preRunner])).digest('hex');
      item.briefKey = job;
      item.brief = briefs.get(job) ?? (prev?.briefKey === job ? prev.brief : undefined);
      if (!item.brief && !running.has(job) && (retry.get(job) ?? 0) <= now && running.size < 2) {
        running.add(job);
        void preRun(exec, repo, x.title, cfg).then(brief => {
          briefs.set(job, brief);
          if (briefs.size > 100) briefs.delete(briefs.keys().next().value!);
        }).catch(() => {
          retry.set(job, now + 30 * 60_000);
          if (retry.size > 100) retry.delete(retry.keys().next().value!);
        }).finally(() => running.delete(job));
      }
    }
    const items = [...byKey.values()].sort((a,b) => a.priority.localeCompare(b.priority) || a.firstSeen - b.firstSeen);
    const next = { items, dirty };
    if (!initialized || JSON.stringify(next) !== JSON.stringify(state)) writeFileAtomic(path, JSON.stringify(next), 0o600);
    const day = dayKey(now, cfg.timezone);
    if (new Date(day).getUTCDay() === 5) {
      const report = { day, branches: snap.branches.filter(b => b.cleanup), items: items.filter(x => x.priority === 'P2') };
      const json = JSON.stringify(report);
      if (json !== lastReport) {
        writeFileAtomic(join(home, 'state', 'friday-cleanup.json'), json, 0o600);
        lastReport = json;
      }
    }
    initialized = true;
    state = next;
    return items;
  };
}
