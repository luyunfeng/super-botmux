import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { readPersonalAgenda, agendaBrief, agendaNotices, deliverAgendaNotices } from '../src/cli/personal-agenda.js';

it('summarizes the private timeline across conversations and renews reminders only when the deadline changes', async () => {
  const now = Date.parse('2026-12-02T09:30:00+08:00');
  const task = { guid: 'task1', summary: '交付评审稿', due: { timestamp: now + 45 * 60_000 }, completed_at: '0' };
  const message = { message_id: 'om_request', content: '麻烦明天10:00前确认材料', create_time: String(now), sender: { id: 'ou_peer' } };
  const read = async ([, action]: string[]) => {
    if (action === '+agenda') return { data: [{ event_id: 'meeting', summary: '早会', start_time: { datetime: '2026-12-02T09:40:00+08:00' } }] };
    if (action === '+get-my-tasks') return { data: { tasks: [task] } };
    if (action === '+messages-search') return { data: { messages: [message,{ ...message, message_id:'mine', sender:{ id:'ou_owner' } }] } };
    if (action === '+flag-list') return { data: { flag_items: [] } };
    throw new Error('approval scope');
  };
  const first = await readPersonalAgenda(read, 'ou_owner', now);
  expect(first.items.map(i => i.kind)).toEqual(['会议','任务','待核对消息']);
  expect(agendaBrief(first, now)).toContain('覆盖缺口：待审批读取失败');
  const notices = agendaNotices(first, now);
  expect(notices.map(n=>n.text.split('\n')[0])).toEqual(['个人飞书早报','会前15分钟','截止前1小时']);
  expect(agendaNotices(first, now + 60_000).map(n=>n.key)).toEqual(notices.map(n=>n.key));
  task.due.timestamp += 4 * 3_600_000;
  expect(agendaNotices(await readPersonalAgenda(read, 'ou_owner', now), now).at(-1)?.key).not.toBe(notices.at(-1)?.key);
  task.completed_at = String(now);
  expect((await readPersonalAgenda(read, 'ou_owner', now)).items.some(i => i.kind === '任务')).toBe(false);
  expect(agendaNotices(first, Date.parse('2026-12-02T12:30:00+08:00'))).toEqual([]);
});

it('模拟飞书群：漏单发现、重放去重、认领和完结静默', async () => {
  const now = Date.parse('2026-12-02T15:00:00+08:00');
  const root = { message_id:'om_root', thread_id:'omt_topic', create_time:now-600_000, content:'麻烦哪位同事在今天评审前把测试清单补全一下，谢谢！' };
  let response = '';
  const fixture = async ([,cmd]:string[]) => {
    if (cmd === '+chat-messages-list') return {data:{items:[root,root]}};
    if (cmd === '+threads-messages-list') return {data:{items:response ? [{message_id:'om_reply',content:response}] : []}};
    return {data:[]};
  };
  const scan = async () => agendaNotices(await readPersonalAgenda(fixture,'ou_owner',now,['oc_demo']),now);
  const notices = await scan();
  expect(notices).toHaveLength(1);
  expect(notices[0].text).toContain(root.content);
  const dir = mkdtempSync(join(tmpdir(), 'simulated-lark-'));
  const sent: string[] = [];
  const poll = async () => {
    const db = openDatabaseSyncOrThrow(join(dir, 'receipts.db'));
    try { await deliverAgendaNotices(db, ['oc_demo'], await scan(), now, async text => { sent.push(text); }); }
    finally { db.close(); }
  };
  try {
    await poll();
    await poll(); // Restart with the same receipt database and replay the event.
    expect(sent).toHaveLength(1);
    response = '我来负责。';
    await poll();
    response = '已完成。';
    await poll();
    expect(sent).toHaveLength(1);
  } finally { rmSync(dir, {recursive:true, force:true}); }
  response = '我来负责。';
  expect(await scan()).toEqual([]);
  response = '已完成。';
  expect(await scan()).toEqual([]);
});
