// Recap builder: turns a time range of journal events into a report.
import { addDays, dayKey, dayStartFromKey, startOfDay } from '../core/time.js';
import { truncate } from '../core/text.js';
import { pickQuip } from './quip.js';
import type {
  BranchFlag,
  DeckEvent,
  Recap,
  RecapInput,
  RecapRange,
  RecapRangeName,
} from '../types.js';

const DAY_MS = 86_400_000;

export function recapRange(name: RecapRangeName, now: number, tz: string): RecapRange {
  const todayKey = dayKey(now, tz);
  const start = startOfDay(now, tz);
  const md = (key: string) => key.slice(5);
  if (name === 'yesterday') {
    const key = addDays(todayKey, -1);
    return { name, from: dayStartFromKey(key, tz), to: start, label: `昨天 ${md(key)}` };
  }
  if (name === '7d') {
    const key = addDays(todayKey, -6);
    return { name, from: dayStartFromKey(key, tz), to: now, label: `近 7 天 ${md(key)} ~ ${md(todayKey)}` };
  }
  return { name: 'today', from: start, to: now, label: `今天 ${md(todayKey)}` };
}

const FIX_SUBJECT = /^\s*(fix|bugfix|hotfix)\b|^\s*修复|^\s*修正/i;
const FEAT_SUBJECT = /^\s*(feat|feature|add)\b|^\s*新增|^\s*实现|^\s*增加/i;

const hasTag = (e: DeckEvent, tag: string) => !!e.tags?.includes(tag);
const isFix = (e: DeckEvent) => hasTag(e, 'fix') || (e.kind === 'commit' && FIX_SUBJECT.test(e.text));
const isFeat = (e: DeckEvent) => hasTag(e, 'feat') || (e.kind === 'commit' && FEAT_SUBJECT.test(e.text));

function cardLine(c: { id: string; title: string; outcome?: string }): string {
  return c.outcome ? `${c.id} ${c.title} — ${c.outcome}` : `${c.id} ${c.title}`;
}

function eventLine(e: DeckEvent): string {
  return truncate(e.card ? `${e.card} ${e.text}` : e.text, 120);
}

function dedupe(lines: string[]): string[] {
  return [...new Set(lines)];
}

function grouped<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const list = map.get(k);
    if (list) list.push(it);
    else map.set(k, [it]);
  }
  return map;
}

function repoName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

function agentLabel(e: DeckEvent): string {
  return e.agentLabel ?? e.agent ?? '未知 Agent';
}

function commitsByRepo(events: DeckEvent[]): Recap['commitsByRepo'] {
  const commits = events.filter(e => e.kind === 'commit' && e.repo);
  return [...grouped(commits, e => e.repo!)].map(([repo, list]) => ({
    repo,
    name: repoName(repo),
    count: list.length,
    branches: [...new Set(list.map(e => e.branch).filter((b): b is string => !!b))],
    subjects: list.map(e => e.text).slice(0, 8),
  }));
}

function agentTurns(events: DeckEvent[]): Recap['agentTurns'] {
  const turns = events.filter(e => (e.kind === 'agent.turn' || e.kind === 'session.turn') && e.agent);
  return [...grouped(turns, e => e.agent!)]
    .map(([, list]) => {
      const last = list.reduce((a, b) => (b.ts > a.ts ? b : a));
      return { agent: last.agent!, label: agentLabel(last), turns: list.length, lastTitle: last.text };
    })
    .sort((a, b) => b.turns - a.turns);
}

function unfiled(events: DeckEvent[]): Recap['unfiled'] {
  const loose = events.filter(e => e.kind === 'agent.turn' && !e.card);
  return [...grouped(loose, e => `${e.agent}|${e.repo}|${e.branch}`)].map(([, list]) => {
    const last = list.reduce((a, b) => (b.ts > a.ts ? b : a));
    return {
      agent: last.agent,
      label: last.agentLabel,
      repo: last.repo,
      branch: last.branch,
      count: list.length,
      sample: truncate(last.text, 100),
    };
  });
}

function branchIssues(input: RecapInput): Recap['branchIssues'] {
  return (input.branches ?? [])
    .map(b => ({ repo: b.repo, repoName: b.repoName, branch: b.name, flags: b.flags }))
    .filter(b => b.flags.some(f => f !== 'merged'));
}

function render(r: Omit<Recap, 'markdown'>): string {
  const out: string[] = [`# 战报 · ${r.range.label}`, '', `> ${r.quip}`];
  const section = (title: string, lines: string[]) => {
    if (lines.length) out.push('', `## ${title}`, ...lines);
  };
  section('已完成', r.doneCards.map(c => `- ${cardLine(c)}`));
  section('修了什么', r.fixes.map(l => `- ${l}`));
  section('做了什么', r.features.map(l => `- ${l}`));
  section(
    '提交',
    r.commitsByRepo.map(c => `- ${c.name}：${c.count} 个提交（${c.branches.join('、') || '—'}）\n${c.subjects.map(s => `  - ${s}`).join('\n')}`),
  );
  section('Agent 干活', r.agentTurns.map(a => `- ${a.label}：${a.turns} 轮${a.lastTitle ? `，最近：${truncate(a.lastTitle, 60)}` : ''}`));
  section('未归档', r.unfiled.map(u => `- ${u.label ?? u.agent ?? '未知'} @ ${u.branch ?? '—'}：${u.count} 轮，如「${u.sample}」`));
  section('分支问题', r.branchIssues.map(b => `- ${b.repoName}/${b.branch}：${b.flags.join('、')}`));
  return out.join('\n') + '\n';
}

export function buildRecap(input: RecapInput): Recap {
  const { range, cards, tz } = input;
  const events = input.events.filter(e => e.ts >= range.from && e.ts <= range.to);

  const doneCards = cards
    .filter(c => c.status === 'done' && c.doneAt && Date.parse(c.doneAt) >= range.from && Date.parse(c.doneAt) <= range.to)
    .map(c => ({ id: c.id, title: c.title, kind: c.kind, outcome: c.outcome, repo: c.repo, branch: c.branch }));

  const cardFixes = cards
    .filter(c => c.kind === 'fix' && doneCards.some(d => d.id === c.id))
    .map(cardLine);
  const doneFeatures = cards.filter(c => c.kind === 'feat' && doneCards.some(d => d.id === c.id)).map(cardLine);
  const fixes = dedupe([...cardFixes, ...events.filter(e => (e.kind === 'report' || e.kind === 'commit') && isFix(e)).map(eventLine)]);
  const features = dedupe([...doneFeatures, ...events.filter(e => (e.kind === 'report' || e.kind === 'commit') && isFeat(e)).map(eventLine)]);

  const unfiledList = unfiled(events);
  const issues = branchIssues(input);
  const count = (f: BranchFlag) => issues.filter(i => i.flags.includes(f)).length;
  const staleViews = (input.branches ?? []).filter(b => b.flags.includes('stale'));
  const oldest = staleViews.reduce((m, b) => Math.max(m, Math.floor((range.to - b.lastCommitAt) / DAY_MS)), 0);

  const quip = pickQuip(
    {
      blocked: 0,
      longestBlockedMin: 0,
      doneUnmerged: count('done-unmerged'),
      unfiled: unfiledList.reduce((n, u) => n + u.count, 0),
      stale: staleViews.length,
      oldestStaleDays: oldest,
      orphan: count('orphan'),
      doneToday: doneCards.length,
      review: cards.filter(c => c.status === 'review').length,
      hour: 12,
    },
    input.tone,
    `${range.name}:${dayKey(range.to, tz)}`,
  );

  const partial: Omit<Recap, 'markdown'> = {
    range,
    doneCards,
    fixes,
    features,
    commitsByRepo: commitsByRepo(events),
    agentTurns: agentTurns(events),
    unfiled: unfiledList,
    branchIssues: issues,
    quip,
  };
  return { ...partial, markdown: render(partial) };
}
