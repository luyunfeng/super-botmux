import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildFallbackPersonalActions,
  buildPersonalTriagePrompt,
  dismissPersonalAction,
  loadPersonalActionsState,
  parsePersonalTriageOutput,
  restorePersonalAction,
  saveTriagedPersonalActions,
  visiblePersonalActions,
} from '../../plugins/deck/src/core/personal-actions.js';
import { fetchPersonalFeishu } from '../../plugins/deck/src/scan/feishu-personal.js';
import type { Exec } from '../../plugins/deck/src/types.js';

describe('fetchPersonalFeishu', () => {
  it('aggregates calendar, @me, DMs, flags, tasks, approvals and records missing-scope gaps', async () => {
    const seenArgs: string[][] = [];
    const now = Date.parse('2026-12-04T14:00:00+08:00');

    const exec: Exec = async (_bin, args) => {
      seenArgs.push(args);
      if (args.includes('auth') && args.includes('status')) {
        return {
          code: 0,
          stdout: JSON.stringify({ identities: { user: { openId: 'ou_self' } } }),
          stderr: '',
        };
      }
      if (args.includes('+agenda')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              events: [
                {
                  event_id: 'ev1',
                  summary: '架构评审',
                  start_time: { timestamp: String(Math.floor(Date.parse('2026-12-04T15:00:00+08:00') / 1000)) },
                  end_time: { timestamp: String(Math.floor(Date.parse('2026-12-04T16:00:00+08:00') / 1000)) },
                  location: { name: '302 会议室' },
                  app_link: 'https://applink.feishu.cn/event/ev1',
                },
                {
                  event_id: 'ev2',
                  summary: '已拒绝会议',
                  self_rsvp_status: 'declined',
                  start_time: { timestamp: String(Math.floor(Date.parse('2026-12-04T16:00:00+08:00') / 1000)) },
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('--is-at-me')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: 'm_self',
                  sender: { id: { open_id: 'ou_self' }, name: '我' },
                  content: JSON.stringify({ text: '我自己发的消息' }),
                  create_time: String(now - 60_000),
                },
                {
                  message_id: 'm_at1',
                  chat_id: 'oc_1',
                  sender: { id: { open_id: 'ou_alice' }, name: 'Alice' },
                  content: JSON.stringify({ text: '请确认今天 18:00 前能不能发版？' }),
                  create_time: String(now - 120_000),
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('p2p')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: 'm_dm1',
                  chat_id: 'oc_dm',
                  sender: { id: { open_id: 'ou_bob' }, name: 'Bob' },
                  chat_partner: { name: 'Bob' },
                  content: JSON.stringify({ text: '麻烦看下文档权限' }),
                  create_time: String(now - 300_000),
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('+flag-list')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              flag_items: [
                {
                  item_id: 'm_flag1',
                  message: {
                    message_id: 'm_flag1',
                    sender: { name: 'Carol' },
                    content: JSON.stringify({ text: '上线检查清单' }),
                    create_time: String(now - 600_000),
                  },
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('+get-my-tasks')) {
        return {
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { message: 'missing scope', missing_scopes: ['task:task:read'] },
          }),
          stderr: '',
        };
      }
      if (args.includes('approval')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              tasks: [
                {
                  task_id: 'ap1',
                  title: '发布变更审批',
                  start_time: String(now - 900_000),
                  open_url: 'https://applink.feishu.cn/approval/ap1',
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('vc') && args.includes('+search')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              meetings: [
                { meeting_id: 'mtg_1', topic: '编辑锁评审会', start_time: String(now - 3600_000) },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('vc') && args.includes('+detail')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              meetings: [{ meeting_id: 'mtg_1', note_id: 'note_1' }],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('note') && args.includes('+detail')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { note_doc_token: 'doc_note_1', note_doc_url: 'https://feishu.cn/docx/doc_note_1' },
          }),
          stderr: '',
        };
      }
      if (args.includes('docs') && args.includes('+fetch')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { markdown: '## 待办\n- 确认任务级编辑锁边界并同步前端' },
          }),
          stderr: '',
        };
      }
      if (args.includes('+feed-group-list')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { groups: [{ group_id: 'ofg_1', name: 'on track' }] },
          }),
          stderr: '',
        };
      }
      if (args.includes('+feed-group-list-item')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { items: [{ feed_id: 'oc_proj1', chat_name: '产研干活群' }] },
          }),
          stderr: '',
        };
      }
      if (args.includes('+chat-messages-list')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: 'm_tag1',
                  sender: { name: 'Bob' },
                  content: JSON.stringify({ text: '清单里再加一个上线日期' }),
                  create_time: String(now - 600_000),
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const snap = await fetchPersonalFeishu(exec, 'test-profile', now);

    // Ensure timestamps passed to lark-cli have no milliseconds (RFC3339 +08:00)
    const searchCall = seenArgs.find(a => a.includes('--is-at-me'));
    expect(searchCall).toBeTruthy();
    expect(searchCall).toContain('--page-all');
    expect(searchCall).toContain('--page-limit');
    const startIdx = searchCall!.indexOf('--start');
    expect(searchCall![startIdx + 1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);

    // Declined event filtered out; calendar event + inferred deadline included in timeline
    expect(snap.timeline.map(x => x.kind)).toEqual(['event', 'deadline']);
    expect(snap.timeline[0].title).toBe('架构评审');
    expect(snap.timeline[1].at).toBe(Date.parse('2026-12-04T18:00:00+08:00'));

    // Self message filtered out from @me; needsReply detected
    expect(snap.atMe).toHaveLength(1);
    expect(snap.atMe[0].sender).toBe('Alice');
    expect(snap.atMe[0].needsReply).toBe(true);
    expect(snap.atMe[0].url).toContain('m_at1');

    // DM + Flag + Approval + Missing scope gap
    expect(snap.dms).toHaveLength(1);
    expect(snap.dms[0].partner).toBe('Bob');
    expect(snap.flags).toHaveLength(1);
    expect(snap.flags[0].text).toBe('上线检查清单');
    expect(snap.approvals).toHaveLength(1);
    expect(snap.approvals[0].title).toBe('发布变更审批');
    expect(snap.meetings).toHaveLength(1);
    expect(snap.meetings[0].topic).toBe('编辑锁评审会');
    expect(snap.meetings[0].todos).toEqual(['确认任务级编辑锁边界并同步前端']);
    expect(snap.tagGroups).toHaveLength(1);
    expect(snap.tagGroups[0].chatName).toBe('产研干活群');
    expect(snap.tagGroups[0].messages[0].text).toBe('清单里再加一个上线日期');
    expect(snap.gaps).toEqual([
      { area: '个人待办', reason: 'missing scope', missingScope: 'task:task:read' },
    ]);

    // Triage parsing (storyline + actions), persistent dismiss across future scans, and restore
    const tmp = mkdtempSync(join(tmpdir(), 'deck-pa-'));
    try {
      const parsed = parsePersonalTriageOutput(
        JSON.stringify({
          digest: '- 会议遗留：确认编辑锁边界',
          storyline: [
            {
              id: 'story:lock',
              topic: '任务级编辑锁方案',
              status: 'waiting',
              summary: '评审会敲定只锁任务级，待补齐未保存覆盖策略',
              timeline: ['12-03 评审会确认不做节点级锁', '12-04 产研群讨论上线日期'],
              nextStep: '同步前端并确认未保存处理逻辑',
              sources: ['on track · 产研干活群', '编辑锁评审会'],
              url: 'https://feishu.cn/docx/doc_note_1',
            },
          ],
          items: [
            { id: 'meeting:mtg_1:0', source: 'meeting', title: '确认任务级编辑锁边界', who: '编辑锁评审会', priority: 'high' },
            { id: 'at:m_at1', source: 'at', title: '回复发版时间确认', who: 'Alice', priority: 'medium' },
          ],
        }),
        snap,
        now,
      );
      expect(parsed?.items).toHaveLength(2);
      expect(parsed?.storyline).toHaveLength(1);
      expect(parsed?.storyline[0].topic).toBe('任务级编辑锁方案');
      expect(parsed?.items[0].url).toBe('https://feishu.cn/docx/doc_note_1');
      expect(parsed?.items[1].url).toContain('m_at1');

      saveTriagedPersonalActions(tmp, parsed!.items, 'doubao · 5', now, parsed!.storyline);
      dismissPersonalAction(tmp, 'at:m_at1', now + 1000);
      // Re-scanning later must keep dismissed item hidden while preserving storyline
      saveTriagedPersonalActions(tmp, parsed!.items, 'doubao · 5', now + 2000, parsed!.storyline);
      let st = loadPersonalActionsState(tmp);
      let vis = visiblePersonalActions(st);
      expect(st.storyline).toHaveLength(1);
      expect(vis.active.map(x => x.id)).toEqual(['meeting:mtg_1:0']);
      expect(vis.dismissed.map(x => x.id)).toEqual(['at:m_at1']);

      restorePersonalAction(tmp, 'at:m_at1');
      vis = visiblePersonalActions(loadPersonalActionsState(tmp));
      expect(vis.active.map(x => x.id)).toEqual(['meeting:mtg_1:0', 'at:m_at1']);
      expect(buildFallbackPersonalActions(snap, now).length).toBeGreaterThanOrEqual(3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('merges same-thread and same-flat-group messages into one action item with group name and sibling dismiss', () => {
    const now = Date.parse('2026-12-09T17:30:00+08:00');
    const snap = {
      at: now,
      profile: 'doujie',
      ownerName: '陆云烽',
      watchTags: ['on track'],
      timeline: [],
      atMe: [
        {
          id: 'om_89',
          bucket: 'at' as const,
          chatId: 'oc_topic_group',
          chatName: '财务AI工作台 mew',
          threadId: 'omt_state_machine',
          sender: '王立佳',
          text: '请按最新状态机修改文档 wording，怕AI改错',
          ts: now - 60_000,
          needsReply: true,
          url: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_topic_group&open_thread_id=omt_state_machine&thread_position=89',
        },
        {
          id: 'om_87',
          bucket: 'at' as const,
          chatId: 'oc_topic_group',
          chatName: '财务AI工作台 mew',
          threadId: 'omt_state_machine',
          sender: '王立佳',
          text: '待确认是否仅自动执行中状态不能删除？',
          ts: now - 120_000,
          needsReply: true,
          url: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_topic_group&open_thread_id=omt_state_machine&thread_position=87',
        },
        {
          id: 'om_ppe',
          bucket: 'at' as const,
          chatId: 'oc_topic_group',
          chatName: '财务AI工作台 mew',
          threadId: 'omt_ppe_perm',
          sender: '王立佳',
          text: '请排查侯永飞PPE权限打不开',
          ts: now - 180_000,
          needsReply: true,
          url: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_topic_group&open_thread_id=omt_ppe_perm&thread_position=0',
        },
        {
          id: 'om_flat_2',
          bucket: 'at' as const,
          chatId: 'oc_flat_group',
          chatName: '发版沟通群',
          sender: '马盛康',
          text: '请拍板是否明天上会回归？',
          ts: now - 30_000,
          needsReply: true,
          url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_flat_group&position=122',
        },
        {
          id: 'om_flat_1',
          bucket: 'at' as const,
          chatId: 'oc_flat_group',
          chatName: '发版沟通群',
          sender: '游奕航',
          text: '本期改动1万行，请确认今晚还上不上？',
          ts: now - 90_000,
          needsReply: true,
          url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_flat_group&position=121',
        },
      ],
      dms: [],
      flags: [],
      tasks: [],
      approvals: [],
      meetings: [],
      tagGroups: [],
      gaps: [],
    };

    // 1. Prompt pre-groups the 5 messages into 3 conversation blocks (same thread merged, flat group merged, distinct thread separate)
    const prompt = buildPersonalTriagePrompt(snap);
    expect(prompt).toContain('《财务AI工作台 mew》');
    expect(prompt).toContain('《发版沟通群》');
    expect(prompt).toContain('[at:om_89]');
    expect(prompt).not.toContain('[at:om_87]');
    expect(prompt).toContain('[at:om_ppe]');
    expect(prompt).toContain('[at:om_flat_2]');
    expect(prompt).not.toContain('[at:om_flat_1]');

    // 2. Fallback consolidates into 3 items (1 per thread / flat group) with group names
    const fallback = buildFallbackPersonalActions(snap, now);
    expect(fallback).toHaveLength(3);
    const stateMachineFb = fallback.find(x => x.id === 'at:om_89');
    expect(stateMachineFb?.who).toBe('财务AI工作台 mew · 王立佳');
    expect(stateMachineFb?.mergedIds).toEqual(['at:om_89', 'at:om_87']);
    const flatFb = fallback.find(x => x.id === 'at:om_flat_2');
    expect(flatFb?.who).toBe('发版沟通群 · 马盛康、游奕航');

    // 3. Parse-time hard-merge catches LLM splitting same thread or same flat group
    const parsed = parsePersonalTriageOutput(
      JSON.stringify({
        digest: '- 状态机口径与发版确认',
        storyline: [],
        items: [
          { id: 'at:om_89', source: 'at', title: '按最新状态机改文档wording', who: '王立佳', detail: '按最新状态机修改文档措辞', priority: 'high' },
          { id: 'at:om_87', source: 'at', title: '确认可删除状态口径', who: '王立佳', detail: '是否仅自动执行中不能删除', priority: 'medium' },
          { id: 'at:om_ppe', source: 'at', title: '排查侯永飞PPE权限', who: '王立佳', detail: '已开权限但打不开', priority: 'medium' },
          { id: 'at:om_flat_1', source: 'at', title: '确认今晚是否上线', who: '游奕航', detail: '1万行改动是否今晚上', priority: 'medium' },
          { id: 'at:om_flat_2', source: 'at', title: '拍板明天上会回归', who: '马盛康', detail: '建议明天上会充分回归', priority: 'high' },
        ],
      }),
      snap,
      now,
    );
    expect(parsed?.items).toHaveLength(3);
    const mergedState = parsed!.items.find(x => x.id === 'at:om_89');
    expect(mergedState?.who).toBe('财务AI工作台 mew · 王立佳');
    expect(mergedState?.detail).toContain('按最新状态机修改文档措辞');
    expect(mergedState?.detail).toContain('是否仅自动执行中不能删除');
    expect(mergedState?.mergedIds).toEqual(expect.arrayContaining(['at:om_89', 'at:om_87']));

    const mergedFlat = parsed!.items.find(x => x.id === 'at:om_flat_2');
    expect(mergedFlat?.priority).toBe('high');
    expect(mergedFlat?.who).toBe('发版沟通群 · 游奕航、马盛康');
    expect(mergedFlat?.url).toContain('position=122');

    // 4. Dismissing the merged card hides sibling om_87 on future rescans, while a brand-new message still shows up
    const tmp = mkdtempSync(join(tmpdir(), 'deck-pa-merge-'));
    try {
      saveTriagedPersonalActions(tmp, parsed!.items, 'doubao · 5', now);
      dismissPersonalAction(tmp, 'at:om_89', now + 1000);
      // Rescan picks sibling om_87 as id -> still hidden!
      saveTriagedPersonalActions(tmp, [
        { id: 'at:om_87', source: 'at', title: '确认可删除状态口径', who: '财务AI工作台 mew · 王立佳', priority: 'high', createdAt: now + 2000 },
        { id: 'at:om_95', source: 'at', title: '新问题：上线后指标核对', who: '财务AI工作台 mew · 王立佳', priority: 'medium', createdAt: now + 2000 },
      ], 'doubao · 5', now + 2000);
      const vis = visiblePersonalActions(loadPersonalActionsState(tmp));
      expect(vis.dismissed).toHaveLength(1);
      expect(vis.active.map(x => x.id)).toEqual(['at:om_95']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
