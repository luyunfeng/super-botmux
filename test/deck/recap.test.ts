import { describe, expect, it } from 'vitest';
import { branchView, cardForAgent, cardForBranch, cardForCommit } from '../../plugins/deck/src/engine/link.js';
import { pickQuip, type QuipStats } from '../../plugins/deck/src/engine/quip.js';
import { buildRecap, recapRange } from '../../plugins/deck/src/engine/recap.js';
import type { BranchRaw, BranchView, Card, DeckEvent, RepoScan } from '../../plugins/deck/src/types.js';

const TZ = 'Asia/Shanghai';
const NOW = Date.parse('2026-12-03T14:00:00+08:00');
const at = (hhmm: string, day = '2026-12-03') => Date.parse(`${day}T${hhmm}:00+08:00`);

function card(over: Partial<Card> & { id: string }): Card {
  return {
    title: '标题', status: 'todo', kind: 'other', agents: [], links: [], tags: [],
    created: '2026-12-01T00:00:00+08:00', updated: '2026-12-01T00:00:00+08:00', body: '', ...over,
  };
}

let n = 0;
function ev(over: Partial<DeckEvent> & Pick<DeckEvent, 'kind' | 'text' | 'ts'>): DeckEvent {
  return { id: `e${n++}`, source: 'git', ...over };
}

const calm: QuipStats = { blocked: 0, longestBlockedMin: 0, doneUnmerged: 0, unfiled: 0, stale: 0, oldestStaleDays: 0, orphan: 0, doneToday: 1, review: 0, hour: 15 };

describe('recapRange', () => {
  it('builds today, yesterday and 7d windows in the configured zone', () => {
    const today = recapRange('today', NOW, TZ);
    expect(today).toMatchObject({ from: at('00:00'), to: NOW, label: '今天 12-03' });
    const y = recapRange('yesterday', NOW, TZ);
    expect(y).toMatchObject({ from: at('00:00', '2026-12-02'), to: at('00:00'), label: '昨天 12-02' });
    const week = recapRange('7d', NOW, TZ);
    expect(week).toMatchObject({ from: at('00:00', '2026-11-27'), to: NOW, label: '近 7 天 11-27 ~ 12-03' });
  });
});

describe('buildRecap', () => {
  const range = recapRange('today', NOW, TZ);
  const cards = [
    card({ id: 'T-0001', title: '修复接管残留', kind: 'fix', status: 'done', doneAt: new Date(at('11:00')).toISOString(), outcome: '失败时补说明' }),
    card({ id: 'T-0002', title: '昨天做完', kind: 'feat', status: 'done', doneAt: new Date(at('10:00', '2026-12-02')).toISOString() }),
    card({ id: 'T-0003', title: '待验收', status: 'review' }),
  ];
  const events: DeckEvent[] = [
    ev({ kind: 'commit', text: 'fix: 空指针', ts: at('09:00'), repo: '/r/app', branch: 'fix/T-1', tags: ['fix'] }),
    ev({ kind: 'commit', text: '新增 导出按钮', ts: at('09:30'), repo: '/r/app', branch: 'feat/x' }),
    ev({ kind: 'commit', text: 'docs: 说明', ts: at('09:40'), repo: '/r/app', branch: 'feat/x' }),
    ev({ kind: 'report', text: '修了登录超时', ts: at('10:00'), source: 'agent', tags: ['fix'], card: 'T-0009' }),
    ev({ kind: 'agent.turn', text: 'claude 完成一轮：整理周报', ts: at('10:30'), source: 'herdr', agent: 'herdr:w1:p1', agentLabel: 'claude · fin/主干', repo: '/r/app', branch: 'master' }),
    ev({ kind: 'agent.turn', text: 'claude 完成一轮：改样式', ts: at('11:30'), source: 'herdr', agent: 'herdr:w1:p1', agentLabel: 'claude · fin/主干', repo: '/r/app', branch: 'master' }),
    ev({ kind: 'agent.turn', text: 'codex 完成一轮', ts: at('12:30'), source: 'herdr', agent: 'herdr:w1:p2', agentLabel: 'codex · fin/评审', card: 'T-0003' }),
    ev({ kind: 'session.turn', text: '小A 话题完成一轮', ts: at('13:00'), source: 'botmux', agent: 'botmux:s1', agentLabel: 'claude-code · 小A 话题' }),
    ev({ kind: 'commit', text: 'fix: 昨天的', ts: at('09:00', '2026-12-02'), repo: '/r/app', branch: 'master', tags: ['fix'] }),
  ];
  const branches: BranchView[] = [
    { repo: '/r/app', repoName: 'app', name: 'old', isDefault: false, head: 'h', subject: '', lastCommitAt: 0, ahead: 1, behind: 0, merged: false, agents: [], flags: ['stale', 'orphan'] },
    { repo: '/r/app', repoName: 'app', name: 'ok', isDefault: false, head: 'h', subject: '', lastCommitAt: 0, ahead: 0, behind: 0, merged: true, agents: [], flags: ['merged'] },
  ];
  const recap = buildRecap({ events, cards, branches, range, tz: TZ, tone: 'plain' });

  it('collects only what falls in range', () => {
    expect(recap.doneCards.map(c => c.id)).toEqual(['T-0001']);
    expect(recap.commitsByRepo).toEqual([
      expect.objectContaining({ repo: '/r/app', name: 'app', count: 3, branches: ['fix/T-1', 'feat/x'] }),
    ]);
  });

  it('separates fixes from features', () => {
    expect(recap.fixes).toContain('T-0001 修复接管残留 — 失败时补说明');
    expect(recap.fixes.some(l => l.includes('空指针'))).toBe(true);
    expect(recap.fixes.some(l => l.includes('登录超时'))).toBe(true);
    expect(recap.fixes.some(l => l.includes('昨天的'))).toBe(false);
    expect(recap.features.some(l => l.includes('导出按钮'))).toBe(true);
    expect(recap.features.some(l => l.includes('说明'))).toBe(false);
  });

  it('counts agent turns per agent and finds unfiled work', () => {
    expect(recap.agentTurns[0]).toMatchObject({ agent: 'herdr:w1:p1', turns: 2, label: 'claude · fin/主干' });
    expect(recap.agentTurns.map(a => a.agent)).toContain('botmux:s1');
    expect(recap.unfiled).toEqual([expect.objectContaining({ agent: 'herdr:w1:p1', branch: 'master', count: 2 })]);
    expect(recap.unfiled[0].sample).toContain('改样式');
  });

  it('keeps only real branch issues', () => {
    expect(recap.branchIssues).toEqual([{ repo: '/r/app', repoName: 'app', branch: 'old', flags: ['stale', 'orphan'] }]);
  });

  it('renders pasteable Markdown and omits empty sections', () => {
    for (const h of ['已完成', '修了什么', '做了什么', '提交', 'Agent 干活', '未归档', '分支问题']) expect(recap.markdown).toContain(`## ${h}`);
    expect(recap.markdown).toContain('今天 12-03');
    const empty = buildRecap({ events: [], cards: [], range, tz: TZ, tone: 'plain' });
    expect(empty.markdown).not.toContain('## ');
    expect(empty.quip).toBeTruthy();
  });
});

describe('pickQuip', () => {
  it('follows the priority order', () => {
    const order: Array<Partial<QuipStats>> = [
      { blocked: 2, longestBlockedMin: 17, doneUnmerged: 1, unfiled: 1, stale: 1 },
      { doneUnmerged: 3, unfiled: 1, stale: 1 },
      { unfiled: 4, stale: 1, orphan: 1 },
      { stale: 7, oldestStaleDays: 12, orphan: 1 },
      { orphan: 5 },
      { review: 3 },
      { doneToday: 0 },
    ];
    const expected = ['2', '3', '4', '7', '5', '3', '完成'];
    order.forEach((patch, i) => {
      const out = pickQuip({ ...calm, ...patch }, 'plain', 'seed');
      expect(out).toContain(expected[i]);
    });
    expect(pickQuip({ ...calm, doneToday: 0 }, 'plain', 's')).not.toBe(pickQuip({ ...calm, doneToday: 0, hour: 9 }, 'plain', 's'));
  });

  it('is deterministic per seed and varies across seeds', () => {
    const s = { ...calm, stale: 7, oldestStaleDays: 12 };
    expect(pickQuip(s, 'snark', 'x')).toBe(pickQuip(s, 'snark', 'x'));
    const seen = new Set(Array.from({ length: 40 }, (_, i) => pickQuip(s, 'snark', `seed-${i}`)));
    expect(seen.size).toBeGreaterThan(1);
    expect(pickQuip(s, 'snark', 'x')).toContain('7');
    expect(pickQuip(s, 'snark', 'x')).toContain('12');
  });

  it('uses different texts for plain and snark', () => {
    const s = { ...calm, blocked: 1, longestBlockedMin: 9 };
    const snark = new Set(Array.from({ length: 20 }, (_, i) => pickQuip(s, 'snark', `${i}`)));
    const plain = new Set(Array.from({ length: 20 }, (_, i) => pickQuip(s, 'plain', `${i}`)));
    expect([...snark].some(t => plain.has(t))).toBe(false);
  });
});

describe('linking rules', () => {
  const cards = [
    card({ id: 'T-0042', status: 'doing', repo: '/r/app', branch: 'fix/other', agents: ['herdr:w1:p1'] }),
    card({ id: 'T-0007', status: 'doing', repo: '/r/app', branch: 'feat/seven' }),
    card({ id: 'T-0008', status: 'dropped', repo: '/r/app', branch: 'gone' }),
  ];

  it('prefers explicit agent binding, then repo+branch, then card id in branch name', () => {
    expect(cardForAgent(cards, 'herdr:w1:p1', '/r/app', 'feat/seven')?.id).toBe('T-0042');
    expect(cardForAgent(cards, 'herdr:w9:p9', '/r/app', 'feat/seven')?.id).toBe('T-0007');
    expect(cardForAgent(cards, 'herdr:w9:p9', '/r/app', 'fix/T-42-orphan')?.id).toBe('T-0042');
    expect(cardForAgent(cards, 'herdr:w9:p9', '/r/app', 'nothing')).toBeUndefined();
    expect(cardForAgent(cards, 'herdr:w9:p9')).toBeUndefined();
  });

  it('does not match work on the shared default branch by branch name alone', () => {
    const onMaster = [...cards, card({ id: 'T-0009', status: 'doing', repo: '/r/app', branch: 'master', agents: ['herdr:w2:p1'] })];
    expect(cardForAgent(onMaster, 'herdr:w9:p9', '/r/app', 'master', 'master')).toBeUndefined();
    expect(cardForAgent(onMaster, 'herdr:w2:p1', '/r/app', 'master', 'master')?.id).toBe('T-0009');
    expect(cardForCommit(onMaster, '顺手修了个错别字', '/r/app', 'master', 'master')).toBeUndefined();
    expect(cardForCommit(onMaster, '[T-9] 收尾', '/r/app', 'master', 'master')?.id).toBe('T-0009');
  });

  it('ignores dropped cards and resolves commits by id before branch', () => {
    expect(cardForBranch(cards, '/r/app', 'gone')).toBeUndefined();
    expect(cardForCommit(cards, '[T-7] 补测试', '/r/app', 'fix/other')?.id).toBe('T-0007');
    expect(cardForCommit(cards, '补测试', '/r/app', 'fix/other')?.id).toBe('T-0042');
  });
});

describe('branchView flags', () => {
  const scan: RepoScan = {
    path: '/r/app', name: 'app', defaultBranch: 'master', branches: [],
    worktrees: [
      { path: '/r/app', branch: 'master', head: 'a', detached: false, prunable: false, isMain: true, dirty: 3 },
      { path: '/w/gone', branch: 'gone-wt', head: 'b', detached: false, prunable: true, isMain: false },
      { path: '/w/live', branch: 'in-wt', head: 'c', detached: false, prunable: false, isMain: false, dirty: 0 },
    ],
  };
  const raw = (over: Partial<BranchRaw> & { name: string }): BranchRaw => ({
    head: 'h', subject: 's', lastCommitAt: NOW - 86_400_000, ahead: 1, behind: 0, merged: false, isDefault: false, ...over,
  });
  const ctx = (cards: Card[] = []) => ({ staleDays: 5, now: NOW, cards, agentsOnBranch: ['herdr:w1:p1'] });

  it('flags stale and orphan, but not merged branches', () => {
    const v = branchView(raw({ name: 'x', lastCommitAt: NOW - 9 * 86_400_000 }), scan, ctx());
    expect(v.flags).toEqual(['stale', 'orphan']);
    expect(v.agents).toEqual(['herdr:w1:p1']);
    const merged = branchView(raw({ name: 'y', merged: true, lastCommitAt: 0 }), scan, ctx());
    expect(merged.flags).toEqual(['merged']);
    expect(merged.suggestion).toBe('git -C /r/app branch -d y');
  });

  it('does not suggest deleting a branch that is checked out in a worktree', () => {
    const v = branchView(raw({ name: 'in-wt', merged: true }), scan, ctx());
    expect(v.suggestion).toBeUndefined();
    expect(v.worktree).toBe('/w/live');
  });

  it('flags done-unmerged, gone upstream, prunable and default-branch dirt', () => {
    const done = card({ id: 'T-0001', status: 'done', repo: '/r/app', branch: 'feat/z' });
    const v = branchView(raw({ name: 'feat/z', upstreamGone: true }), scan, ctx([done]));
    expect(v.flags).toEqual(['done-unmerged', 'gone-upstream']);
    expect(v.card).toBe('T-0001');
    const p = branchView(raw({ name: 'gone-wt' }), scan, ctx([card({ id: 'T-0002', repo: '/r/app', branch: 'gone-wt' })]));
    expect(p.flags).toEqual(['prunable']);
    expect(p.suggestion).toBe('git -C /r/app worktree prune');
    const def = branchView(raw({ name: 'master', isDefault: true, merged: true }), scan, ctx());
    expect(def.flags).toEqual(['dirty']);
    expect(def.dirty).toBe(3);
  });
});
