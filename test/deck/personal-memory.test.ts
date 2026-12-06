import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HOT_MEMORY_LIMIT,
  addHotMemory,
  archiveHotMemory,
  deleteHotMemory,
  discoverRepoMemories,
  isoWeekKey,
  listArchiveWeeks,
  loadHotMemory,
  readArchiveWeek,
  searchArchiveMemory,
  searchRepoMemories,
  updateHotMemory,
} from '../../plugins/deck/src/core/personal-memory.js';
import {
  buildPersonalTriagePrompt,
  parsePersonalTriageOutput,
} from '../../plugins/deck/src/core/personal-actions.js';
import type { PersonalFeishuSnapshot } from '../../plugins/deck/src/scan/feishu-personal.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-mem-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('two-tier personal long-term memory', () => {
  it('enforces 4000-char hot budget, supports add/edit/delete, and rejects duplicates', () => {
    const empty = loadHotMemory(dir);
    expect(empty.limit).toBe(HOT_MEMORY_LIMIT);
    expect(empty.used).toBe(0);
    expect(empty.entries).toEqual([]);

    const s1 = addHotMemory(dir, '项目A对接人是张三');
    expect(s1.entries).toEqual(['项目A对接人是张三']);
    expect(() => addHotMemory(dir, '项目A对接人是张三')).toThrow('已经在热记忆里');

    const s2 = addHotMemory(dir, '编辑锁只做任务级，不细拆到节点');
    expect(s2.entries).toHaveLength(2);

    const s3 = updateHotMemory(dir, 0, '项目A核心对接人是张三（研发）');
    expect(s3.entries[0]).toBe('项目A核心对接人是张三（研发）');

    // Overflow beyond 4000 chars fails with archive guidance
    const huge = '很'.repeat(HOT_MEMORY_LIMIT);
    expect(() => addHotMemory(dir, huge)).toThrow('归档到本周');

    const s4 = deleteHotMemory(dir, 1);
    expect(s4.entries).toEqual(['项目A核心对接人是张三（研发）']);
  });

  it('archives hot entries into ISO weekly files and supports cross-week deep search', () => {
    addHotMemory(dir, '第一周决议：接口字段保持向后兼容');
    addHotMemory(dir, '第二周决议：灰度发布先走测试集群');

    const week1Ts = Date.parse('2026-11-30T10:00:00+08:00');
    const week2Ts = Date.parse('2026-12-07T15:30:00+08:00');
    expect(isoWeekKey(week1Ts)).toBe('2026-W49');
    expect(isoWeekKey(week2Ts)).toBe('2026-W50');

    const r1 = archiveHotMemory(dir, 0, week1Ts, 'Asia/Shanghai');
    expect(r1.archivedWeek).toBe('2026-W49');
    expect(r1.hot.entries).toEqual(['第二周决议：灰度发布先走测试集群']);

    const r2 = archiveHotMemory(dir, 0, week2Ts, 'Asia/Shanghai');
    expect(r2.archivedWeek).toBe('2026-W50');
    expect(r2.hot.entries).toEqual([]);

    expect(listArchiveWeeks(dir)).toEqual([
      { week: '2026-W50', count: 1 },
      { week: '2026-W49', count: 1 },
    ]);
    expect(readArchiveWeek(dir, '2026-W49')[0]?.text).toContain('接口字段');

    const hits = searchArchiveMemory(dir, '决议 灰度');
    expect(hits).toHaveLength(1);
    expect(hits[0].week).toBe('2026-W50');

    const allHits = searchArchiveMemory(dir, '决议');
    expect(allHits.map(h => h.week)).toEqual(['2026-W50', '2026-W49']);
  });

  it('injects hot memory into triage prompt without raw URLs and restores URLs via refId', () => {
    const snap: PersonalFeishuSnapshot = {
      at: 1000,
      profile: 'doujie',
      ownerName: '测试用户',
      watchTags: ['on track'],
      tagGroups: [],
      timeline: [],
      meetings: [{
        id: 'm1',
        topic: '评审会',
        startAt: 1000,
        excerpt: '确认下周上线',
        todos: ['补齐单测'],
        url: 'https://example.feishu.cn/docx/doc1',
      }],
      atMe: [{
        id: 'om_1',
        kind: 'at',
        sender: '张三',
        text: '麻烦确认接口',
        ts: 1000,
        needsReply: true,
        url: 'https://example.feishu.cn/client/message/open?messageId=om_1',
      }],
      dms: [],
      flags: [],
      tasks: [],
      approvals: [],
      gaps: [],
    };
    const prompt = buildPersonalTriagePrompt(snap, undefined, ['测试口径：优先保稳定']);
    expect(prompt).toContain('测试口径：优先保稳定');
    expect(prompt).not.toContain('https://example.feishu.cn/');

    const parsed = parsePersonalTriageOutput(JSON.stringify({
      digest: '- 评审会确定下周上线',
      storyline: [{
        id: 'story:review',
        topic: '评审会上线推进',
        status: 'active',
        summary: '下周上线前需补齐单测与接口确认',
        timeline: ['12-06 评审会对齐上线节奏'],
        nextStep: '确认接口并补单测',
        sources: ['评审会'],
        refId: 'meeting:m1',
      }],
      items: [{
        id: 'at:om_1',
        source: 'at',
        title: '回复张三确认接口',
        who: '张三',
        priority: 'high',
      }],
      memorySuggestions: ['评审会拍板下周上线前先完成单测'],
    }), snap);

    expect(parsed?.storyline[0]?.url).toBe('https://example.feishu.cn/docx/doc1');
    expect(parsed?.items[0]?.url).toBe('https://example.feishu.cn/client/message/open?messageId=om_1');
    expect(parsed?.memorySuggestions).toEqual(['评审会拍板下周上线前先完成单测']);
  });

  it('discovers and searches tracked-repo .memory/ read-only (including parent workspace dir)', () => {
    const ws = join(dir, 'demo-workspace');
    const subRepo = join(ws, 'sub-app');
    mkdirSync(join(ws, '.memory'), { recursive: true });
    mkdirSync(subRepo, { recursive: true });
    writeFileSync(
      join(ws, '.memory', 'MEMORY.md'),
      '- [编辑锁规范](lock-rule.md) — 只锁任务级不细拆到节点\n- [发布流程](release.md) — 统一走 release 分支\n',
    );
    writeFileSync(
      join(ws, '.memory', 'lock-rule.md'),
      '# 编辑锁规范\n\n第二个人进入编辑时才提示是否接管编辑权。\n',
    );

    const discovered = discoverRepoMemories([subRepo]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0].repoName).toBe('demo-workspace');
    expect(discovered[0].totalCount).toBe(2);
    expect(discovered[0].entries[0]).toBe('编辑锁规范：只锁任务级不细拆到节点');

    const hits = searchRepoMemories([subRepo], '接管 编辑权');
    expect(hits).toHaveLength(1);
    expect(hits[0].repoName).toBe('demo-workspace');
    expect(hits[0].file).toBe('lock-rule.md');

    const snap: PersonalFeishuSnapshot = {
      at: 1000, profile: 'doujie', watchTags: ['on track'], tagGroups: [], timeline: [],
      meetings: [], atMe: [], dms: [], flags: [], tasks: [], approvals: [], gaps: [],
    };
    const prompt = buildPersonalTriagePrompt(snap, undefined, [], discovered);
    expect(prompt).toContain('跟踪仓库只读项目记忆');
    expect(prompt).toContain('编辑锁规范：只锁任务级不细拆到节点');
  });
});
