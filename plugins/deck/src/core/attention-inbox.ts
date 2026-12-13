import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Attention, DeckConfig, DeckSnapshot, Exec } from '../types.js';
import { canonicalPath, writeFileAtomic } from './paths.js';
import { feishuText } from './feishu-text.js';
import { loadPersonalActionsState, visiblePersonalActions, officePriority, type PersonalActionItem } from './personal-actions.js';
import { resolvePreRunnerSpec } from './assistant.js';
import { preRun, type PreRunBrief } from './pre-runner.js';
import { clock, dayKey, localMinutes } from './time.js';

export interface InboxItem extends Attention {
  correlationKey: string;
  priority: 'P0' | 'P1' | 'P2';
  members: string[];
  officeId?: string;
  who?: string;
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
  const active = () => visiblePersonalActions(loadPersonalActionsState(home)).active;
  const routeFor = (x: PersonalActionItem, cfg: DeckConfig) =>
    cfg.projectRoutes?.find(r => r.match && [x.who, x.title, x.detail, x.groupKey].some(v => v?.includes(r.match)));
  function jobFor(x: PersonalActionItem, cfg: DeckConfig, repo?: string) {
    const runner = resolvePreRunnerSpec(cfg);
    if (!repo || !['at', 'dm'].includes(x.source) || !runner) return;
    const title = feishuText(x.title);
    const key = createHash('sha256').update(JSON.stringify([repo, x.id, title, runner])).digest('hex');
    return { key, repo, title };
  }
  function start(job: NonNullable<ReturnType<typeof jobFor>>, cfg: DeckConfig, now: number) {
    const { key, repo, title } = job;
    if (running.has(key)) return 'running';
    if (running.size >= 2) return 'busy';
    running.add(key);
    void preRun(exec, repo, title, cfg).then(brief => {
      briefs.set(key, brief);
      if (briefs.size > 100) briefs.delete(briefs.keys().next().value!);
      retry.delete(key);
    }).catch(() => {
      retry.set(key, now + 30 * 60_000);
      if (retry.size > 100) retry.delete(retry.keys().next().value!);
    }).finally(() => running.delete(key));
    return 'started';
  }
  function requestPreRun(id: string, cfg: DeckConfig, now: number) {
    const x = active().find(x => x.id === id);
    if (!x || officePriority(x, now) === 'P2') return;
    const repo = routeFor(x, cfg)?.repo;
    const job = jobFor(x, cfg, repo && canonicalPath(repo));
    if (job) return start(job, cfg, now);
  }
  const scan = (snap: DeckSnapshot, cfg: DeckConfig): InboxItem[] => {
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
    for (const x of active()) {
      const key = x.groupKey?.replace(/^(at|dm)-chat:(.+)$/, 'feishu:$2:').replace(/^at-thread:/, 'feishu:');
      const priority = officePriority(x, now);
      const route = priority !== 'P2' ? routeFor(x, cfg) : undefined;
      const repo = route?.repo && canonicalPath(route.repo);
      const branch = route?.branch || snap.repos.find(r => r.path === repo)?.defaultBranch;
      const who = feishuText(x.who);
      const summary = [x.startAt ? clock(x.startAt, cfg.timezone) + ' 开始' : '', feishuText(x.detail)].filter(Boolean).join(' · ');
      const item = add({ kind: 'office', id: 'office:' + x.id, title: feishuText(x.title),
        detail: [who, summary].filter(Boolean).join(' · '),
        severity: priority === 'P0' ? 'high' : priority === 'P1' ? 'medium' : 'low', since: x.createdAt, repo, branch },
        priority, key, { officeId: x.id, who, url: x.url });
      const job = jobFor(x, cfg, repo);
      if (!job || item.officeId !== x.id) continue;
      const prev = previous.get(item.correlationKey);
      item.briefKey = job.key;
      item.brief = briefs.get(job.key) ?? (prev?.briefKey === job.key ? prev.brief : undefined);
      if (!item.brief && (retry.get(job.key) ?? 0) <= now) start(job, cfg, now);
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
  return Object.assign(scan, { requestPreRun });
}
