import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig, updateConfig } from '../../plugins/deck/src/core/config.js';
import {
  dismissPersonalAction, loadPersonalActionsState, officePriority, parsePersonalTriageOutput, visiblePersonalActions,
} from '../../plugins/deck/src/core/personal-actions.js';
import type { PersonalFeishuSnapshot } from '../../plugins/deck/src/scan/feishu-personal.js';
import { createOfficeRoutes } from '../../plugins/deck/src/service/routes/office.js';
import type { DeckServerOptions } from '../../plugins/deck/src/service/server.js';
import type { DeckSnapshot } from '../../plugins/deck/src/types.js';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'deck-patrol-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function fixture() {
  let clock = Date.parse('2026-12-13T10:00:00+08:00');
  const snap: PersonalFeishuSnapshot = {
    at: clock, profile: 'test', timeline: [], gaps: [], flags: [], meetings: [], approvals: [],
    atMe: [{ id: 'request', chatId: 'team', sender: 'Alice', bucket: 'at', text: '请确认接口', ts: clock, mentioned: true, needsReply: true }],
    dms: [{ id: 'dm1', bucket: 'dm', chatId: 'private', text: '请确认时间', ts: clock, needsReply: true }],
    tasks: [{ id: 'task:a', kind: 'task', title: '准备文档', status: 'open' }, { id: 'task:b', kind: 'task', title: '检查日志' }],
    tagGroups: [{ tagName: 'work', chatId: 'tagged', chatName: '值班群',
      messages: [{ id: 'tag1', chatId: 'tagged', bucket: 'at', text: '原群消息', ts: clock }] }],
  };
  const deck = {
    at: clock, agents: [], branches: [], repos: [], cards: [{ id: 'T-1', title: '看板任务', status: 'doing' }],
    items: [{ source: 'orca', bot: 'bot', id: 'i1', title: '修复登录', status: 'open' }],
  } as unknown as DeckSnapshot;
  const model = vi.fn<NonNullable<DeckServerOptions['triagePersonal']>>(async input =>
    parsePersonalTriageOutput(JSON.stringify({
      digest: '摘要 ' + clock,
      items: input.atMe.map(m => ({ id: 'at:' + m.id, source: 'at', title: '模型归纳 ' + m.text })),
      storyline: input.atMe.map(m => ({ id: m.id, topic: m.id, summary: m.text })),
    }), input, clock));
  const options = {
    deckHome: home, loadConfig: () => loadConfig(home), engine: { current: () => deck },
    fetchPersonal: async () => structuredClone({ ...snap, at: clock }), triagePersonal: model,
  } as DeckServerOptions;
  const restart = () => createOfficeRoutes(options, () => clock, () => {});
  const office = restart();
  const patrol = (route = office) => {
    clock += route.TRIAGE_PATROL_MS;
    deck.at = clock;
    return route.runPersonalTriage(true);
  };
  return { snap, deck, model, office, restart, patrol, now: () => clock, state: () => loadPersonalActionsState(home) };
}

it('reuses the last success on quick scans and after restart, ignoring time, ordering and poll noise', async () => {
  const { snap, office, patrol, model, state, restart } = fixture();
  await patrol();
  const first = state().triage!;
  expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  snap.atMe[0].ts += 10;
  snap.tasks.reverse();
  Object.assign(snap, { pollSequence: 99 });
  await office.loadPersonal(true);
  expect(state().items.find(x => x.id === 'at:request')?.title).toBe('模型归纳 请确认接口');
  await patrol();
  const second = restart();
  await patrol(second);
  expect(model).toHaveBeenCalledTimes(1);
  expect(state().triage?.fingerprint).toBe(first.fingerprint);
  expect(state().triage?.metrics).toMatchObject({ skippedUnchangedCount: 2, estimatedSavedCalls: 2 });
  expect(state().triage!.metrics.estimatedSavedTokens).toBeGreaterThan(0);
  expect((await second.loadPersonal())?.digest).toEqual(first.digest);
  expect(state().storyline.map(x => x.topic)).toEqual(['request']);
});

it('sends only new or edited messages, nested group messages and changed task states, then merges unaffected results', async () => {
  const { snap, deck, model, patrol, state, now } = fixture();
  await patrol();
  snap.atMe.push({ ...snap.atMe[0], chatId: 'other', id: 'new', text: '请评审补丁', ts: now() });
  snap.dms[0].text = '日期改为周三';
  snap.tagGroups[0].messages.push({ ...snap.tagGroups[0].messages[0], id: 'tag2', text: '新群消息' });
  snap.tasks[0].status = 'in_progress';
  await patrol();
  const [input, dev, prompt] = model.mock.calls[1];
  expect(input.atMe.map(m => m.id)).toEqual(['new']);
  expect(input.dms.map(m => m.text)).toEqual(['日期改为周三']);
  expect(input.tasks.map(t => t.id)).toEqual(['task:a']);
  expect(input.tagGroups[0].messages.map(m => m.id)).toEqual(['tag2']);
  expect(dev.items).toEqual([]);
  expect(prompt).toContain('in_progress');
  expect(prompt).not.toMatch(/原群消息|请确认接口|检查日志|修复登录/);
  expect(state().items.map(x => x.title)).toEqual(expect.arrayContaining(['模型归纳 请确认接口', '模型归纳 请评审补丁']));
  expect(state().storyline.map(x => x.topic)).toEqual(['new', 'request']);

  deck.items![0].status = 'done';
  deck.cards[0].status = 'review';
  await patrol();
  expect(model.mock.calls[2][0].atMe).toEqual([]);
  expect(model.mock.calls[2][1].items).toMatchObject([{ id: 'i1', status: 'done' }]);
  expect(model.mock.calls[2][2]).toContain('review');
  snap.tasks.shift();
  await patrol();
  expect(model.mock.calls[3][0].tasks).toEqual([]);
  expect(model.mock.calls[3][1].removed).toEqual([expect.stringContaining('task:a')]);
  expect(state().items.some(x => x.id === 'task:a')).toBe(false);
  await patrol();
  expect(model).toHaveBeenCalledTimes(4);
});

it('forces a review without resending unchanged messages or counting a skipped call', async () => {
  const { office, model, patrol, state } = fixture();
  await patrol();
  await office.runPersonalTriage(true, { force: true });
  expect(model).toHaveBeenCalledTimes(2);
  expect(model.mock.calls[1][0].atMe).toEqual([]);
  expect(model.mock.calls[1][1].reviewDigest).toBeTruthy();
  expect(state().triage!.metrics.skippedUnchangedCount).toBe(0);
  expect(state().items.find(x => x.id === 'at:request')?.title).toBe('模型归纳 请确认接口');
});

it('retries a failed delta and never replaces a newer scan with a slow result', async () => {
  const { snap, office, patrol, model, state } = fixture();
  await patrol();
  const first = state().triage!.fingerprint;
  snap.atMe[0].text = '请检查输出';
  model.mockResolvedValueOnce(undefined);
  await patrol();
  expect(state().triage!.fingerprint).toBe(first);
  model.mockImplementationOnce(async () => {
    snap.atMe[0].text = '请确认新版本';
    await office.loadPersonal(true);
    return { digest: '过期结果', items: [] };
  });
  await patrol();
  expect(model.mock.calls[2][0].atMe[0].text).toBe('请检查输出');
  expect(state().triage!.fingerprint).toBe(first);
  expect(state().items.find(x => x.id === 'at:request')?.title).toBe('请确认新版本');
  await patrol();
  expect(state().triage!.fingerprint).not.toBe(first);
  expect(state().triage!.digest!.text).not.toBe('过期结果');
});

it('keeps reply debts and imminent events current on hits and applies P0 rules to the full conversation on a delta', async () => {
  const { snap, patrol, model, state, now } = fixture();
  snap.timeline.push({ id: 'event', kind: 'event', title: '评审会', at: now() + 70 * 60000 });
  await patrol();
  snap.sentByMe = [{ id: 'reply', chatId: 'private', bucket: 'dm', text: '稍后回你', ts: now() }];
  await patrol();
  expect(model).toHaveBeenCalledTimes(1);
  expect(state().items.map(x => x.source)).toContain('promise-debt');
  expect(officePriority(state().items.find(x => x.id === 'event')!, now())).toBe('P0');
  dismissPersonalAction(home, 'at:request', now());
  snap.atMe.push({ ...snap.atMe[0], id: 'second', text: '请再次确认接口', ts: now() + 1 });
  await patrol();
  const active = visiblePersonalActions(state()).active;
  expect(active.some(x => x.id === 'event')).toBe(false);
  expect(officePriority(active.find(x => x.id === 'at:second')!, now())).toBe('P0');
  expect(model.mock.calls[1][0].sentByMe).toBeUndefined();
  expect(model.mock.calls[1][2]).not.toContain('稍后回你');
});

it('does not treat a temporary gap as dismissal or replay the source when it recovers', async () => {
  const { snap, patrol, model, state } = fixture();
  await patrol();
  const mentions = snap.atMe;
  snap.atMe = [];
  snap.gaps.push({ area: '跨群 @我', reason: '临时超时' });
  await patrol();
  expect(state().items.find(x => x.id === 'at:request')?.title).toBe('模型归纳 请确认接口');
  snap.atMe = mentions;
  snap.gaps = [];
  await patrol();
  expect(model).toHaveBeenCalledTimes(1);
});

it('coalesces overlapping patrols without undoing a dismissal made while the model runs', async () => {
  const { patrol, model, state, now } = fixture();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let start!: () => void;
  const running = new Promise<void>(resolve => { start = resolve; });
  model.mockImplementationOnce(async input => {
    start();
    await pending;
    return parsePersonalTriageOutput(JSON.stringify({
      items: [{ id: 'at:request', source: 'at', title: '检查接口' }],
    }), input, now());
  });
  const first = patrol();
  await running;
  dismissPersonalAction(home, 'at:request', now());
  const second = patrol();
  finish();
  await Promise.all([first, second]);
  await patrol();
  expect(model).toHaveBeenCalledTimes(1);
  expect(visiblePersonalActions(state()).dismissed.map(x => x.id)).toContain('at:request');
  expect(visiblePersonalActions(state()).active.map(x => x.id)).not.toContain('at:request');
});

it('does not let a later broadcast mask a repeated direct P0 request in the same group', async () => {
  const { snap, patrol, state, now } = fixture();
  snap.atMe.push({ ...snap.atMe[0], id: 'second', ts: now() + 1 });
  await patrol();
  snap.atMe.push({ ...snap.atMe[0], id: 'all', ts: now() + 2, text: '@_all 通知', broadcast: true, needsReply: false });
  await patrol();
  const group = state().items.filter(x => x.groupKey === 'at-chat:team');
  expect(group.map(x => x.id)).toEqual(['at:second']);
  expect(officePriority(group[0], now())).toBe('P0');
});

it('discards office results from a superseded engine and does not call the model while disabled', async () => {
  const { patrol, model, state } = fixture();
  model.mockImplementationOnce(async () => {
    updateConfig(home, cfg => ({ ...cfg, feishuDigest: {cli:'doubao',enabled:false} }));
    return {digest:'obsolete',items:[]};
  });
  await patrol();
  expect(state().triage).toBeUndefined();
  await patrol();
  expect(model).toHaveBeenCalledTimes(1);
  updateConfig(home, cfg => ({ ...cfg, feishuDigest: {cli:'doubao',profile:'new-office',enabled:true} }));
  await patrol();
  expect(model).toHaveBeenCalledTimes(2);
  expect(state().triage?.digest?.text).not.toBe('obsolete');
});

it('invalidates personal snapshots on profile change without returning the previous profile', async () => {
  const { office, snap } = fixture();
  expect((await office.loadPersonal())?.profile).toBe('test');
  updateConfig(home, cfg => ({ ...cfg, feishuDigest: {cli:'doubao',profile:'other'} }));
  snap.profile = 'other';
  expect((await office.loadPersonal())?.profile).toBe('other');
});
