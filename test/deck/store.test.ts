import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore } from '../../plugins/deck/src/core/store.js';
import { parseFrontmatter, stringifyFrontmatter } from '../../plugins/deck/src/core/frontmatter.js';
import { loadConfig, saveConfig, setConfigValue } from '../../plugins/deck/src/core/config.js';
import type { Actor } from '../../plugins/deck/src/types.js';

const user: Actor = { source: 'user' };
let home: string;
let clock: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'deck-store-'));
  clock = Date.parse('2026-12-03T10:00:00Z');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const mk = (tz = 'Asia/Shanghai') => createStore({ home, tz, now: () => clock });

describe('cards', () => {
  it('creates cards with sequential ids and defaults', () => {
    const s = mk();
    const a = s.createCard({ title: '第一张' }, user);
    const b = s.createCard({ title: '第二张' }, user);
    expect([a.id, b.id]).toEqual(['T-0001', 'T-0002']);
    expect(a).toMatchObject({ status: 'inbox', kind: 'other', agents: [], created: '2026-12-03T10:00:00.000Z' });
  });

  it('finds a card by any id form', () => {
    const s = mk();
    const c = s.createCard({ title: 'x' }, user);
    for (const form of ['T-0001', 'T-1', 't1', '1']) expect(s.getCard(form)?.id).toBe(c.id);
    expect(s.getCard('T-9')).toBeUndefined();
    expect(s.getCard('nonsense')).toBeUndefined();
  });

  it('moves a card, sets and clears doneAt, and journals the move', () => {
    const s = mk();
    const c = s.createCard({ title: 'x', status: 'todo' }, user);
    clock += 60_000;
    const doing = s.updateCard(c.id, { status: 'doing' }, user);
    expect(doing.updated).toBe('2026-12-03T10:01:00.000Z');
    const done = s.updateCard(c.id, { status: 'done' }, user);
    expect(done.doneAt).toBe('2026-12-03T10:01:00.000Z');
    expect(s.updateCard(c.id, { status: 'review' }, user).doneAt).toBeUndefined();
    const moved = s.queryEvents({ kinds: ['card.moved'] }).map(e => e.text);
    expect(moved).toContain('T-0001 待办 → 进行中');
    expect(moved).toContain('T-0001 已完成 → 等我验收');
  });

  it('merges patches and null clears optional fields', () => {
    const s = mk();
    const c = s.createCard({ title: 'x', repo: '/r', branch: 'b', due: '2026-12-09' }, user);
    const u = s.updateCard(c.id, { branch: null, outcome: '好了', tags: ['a'] }, user, '补一句');
    expect(u.branch).toBeUndefined();
    expect(u.repo).toBe('/r');
    expect(u.outcome).toBe('好了');
    expect(s.getCard(c.id)?.branch).toBeUndefined();
    const ev = s.queryEvents({ kinds: ['card.updated'] })[0];
    expect(ev.text).toContain('分支');
    expect(ev.detail).toBe('补一句');
  });

  it('writes nothing when a patch changes nothing', () => {
    const s = mk();
    const c = s.createCard({ title: 'x' }, user);
    const before = s.queryEvents({}).length;
    s.updateCard(c.id, { title: 'x' }, user);
    expect(s.queryEvents({}).length).toBe(before);
  });

  it('rejects bad input with Chinese messages', () => {
    const s = mk();
    const c = s.createCard({ title: 'x' }, user);
    expect(() => s.updateCard('T-99', { title: 'y' }, user)).toThrow('找不到卡片');
    expect(() => s.updateCard(c.id, { status: 'nope' as never }, user)).toThrow('不认识的状态');
    expect(() => s.createCard({ title: 'y', kind: 'nope' as never }, user)).toThrow('不认识的类型');
    expect(() => s.createCard({ title: '  ' }, user)).toThrow('标题');
  });

  it('lists by board column order, then newest update first', () => {
    const s = mk();
    const a = s.createCard({ title: 'a', status: 'doing' }, user);
    clock += 1000;
    const b = s.createCard({ title: 'b', status: 'doing' }, user);
    clock += 1000;
    const c = s.createCard({ title: 'c', status: 'todo' }, user);
    expect(s.listCards().map(x => x.id)).toEqual([c.id, b.id, a.id]);
    expect(s.listCards({ status: ['doing'] }).map(x => x.id)).toEqual([b.id, a.id]);
  });

  it('never hands the same id to two stores on one directory', () => {
    const s1 = mk();
    const s2 = mk();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      ids.add((i % 2 ? s1 : s2).createCard({ title: `t${i}` }, user).id);
    }
    expect(ids.size).toBe(20);
    expect(readdirSync(join(home, 'cards')).length).toBe(20);
  });

  it('skips an id whose file was claimed behind its back', () => {
    const s = mk();
    s.createCard({ title: 'a' }, user);
    writeFileSync(join(home, 'cards', 'T-0002.md'), '');
    expect(s.createCard({ title: 'b' }, user).id).toBe('T-0003');
  });

  it('reports a version that moves when a card changes', () => {
    const s = mk();
    expect(s.cardsVersion()).toBe(0);
    const c = s.createCard({ title: 'x' }, user);
    const v1 = s.cardsVersion();
    expect(v1).toBeGreaterThan(0);
    writeFileSync(join(home, 'cards', `${c.id}.md`), readFileSync(join(home, 'cards', `${c.id}.md`)));
    expect(s.cardsVersion()).toBeGreaterThanOrEqual(v1);
  });
});

describe('journal', () => {
  it('files events by day in the configured zone', () => {
    clock = Date.parse('2026-12-03T17:00:00Z'); // 01:00 on 12-04 in Shanghai
    mk('Asia/Shanghai').appendEvent({ kind: 'note', source: 'user', text: 'a' });
    mk('America/Los_Angeles').appendEvent({ kind: 'note', source: 'user', text: 'b' });
    expect(readdirSync(join(home, 'journal')).sort()).toEqual(['2026-12-03.jsonl', '2026-12-04.jsonl']);
  });

  it('truncates long text and detail, and keeps text on one line', () => {
    const ev = mk().appendEvent({ kind: 'note', source: 'user', text: 'a\n' + 'x'.repeat(600), detail: 'd'.repeat(5000) });
    expect(Array.from(ev.text).length).toBe(500);
    expect(ev.text).not.toContain('\n');
    expect(Array.from(ev.detail!).length).toBe(4000);
  });

  it('queries newest first with filters and a limit', () => {
    const s = mk();
    for (let i = 0; i < 5; i++) {
      clock += 1000;
      s.appendEvent({ kind: i % 2 ? 'report' : 'note', source: 'agent', agent: i < 3 ? 'herdr:p1' : 'herdr:p2', repo: '/r', card: 'T-0007', text: `事件 ${i}`, detail: i === 4 ? 'NeedLE' : undefined });
    }
    expect(s.queryEvents({}).map(e => e.text)).toEqual(['事件 4', '事件 3', '事件 2', '事件 1', '事件 0']);
    expect(s.queryEvents({ limit: 2 }).map(e => e.text)).toEqual(['事件 4', '事件 3']);
    expect(s.queryEvents({ kinds: ['report'] })).toHaveLength(2);
    expect(s.queryEvents({ agent: 'herdr:p2' })).toHaveLength(2);
    expect(s.queryEvents({ card: 't7' })).toHaveLength(5);
    expect(s.queryEvents({ repo: '/other' })).toHaveLength(0);
    expect(s.queryEvents({ q: 'needle' }).map(e => e.text)).toEqual(['事件 4']);
  });

  it('applies since and until across day files and skips malformed lines', () => {
    const s = mk();
    const day1 = Date.parse('2026-12-01T04:00:00Z');
    const day2 = Date.parse('2026-12-02T04:00:00Z');
    s.appendEvent({ kind: 'note', source: 'user', text: 'old', ts: day1 });
    s.appendEvent({ kind: 'note', source: 'user', text: 'new', ts: day2 });
    appendFileSync(join(home, 'journal', '2026-12-02.jsonl'), '{broken\n\n');
    expect(s.queryEvents({ since: day2 - 1000 }).map(e => e.text)).toEqual(['new']);
    expect(s.queryEvents({ until: day1 + 1000 }).map(e => e.text)).toEqual(['old']);
    expect(s.queryEvents({}).map(e => e.text)).toEqual(['new', 'old']);
  });

  it('ignores events older than the default 30 days', () => {
    const s = mk();
    s.appendEvent({ kind: 'note', source: 'user', text: 'ancient', ts: clock - 40 * 86_400_000 });
    expect(s.queryEvents({})).toHaveLength(0);
    expect(s.queryEvents({ since: 0 })).toHaveLength(1);
  });
});

describe('frontmatter', () => {
  const tricky = ['a: b', 'say "hi"', '- dash', 'true', 'null', '123', '2026-12-03', ' padded ', '中文：冒号', '#tag', 'x # y', '[x]', "it's", ''];

  it('round-trips tricky strings', () => {
    for (const value of tricky) {
      const text = stringifyFrontmatter({ title: value }, 'body\n', ['title']);
      expect(parseFrontmatter(text).data.title, JSON.stringify(value)).toBe(value);
    }
  });

  it('keeps ids and dates as strings, arrays as arrays, and orders keys', () => {
    const text = stringifyFrontmatter(
      { updated: '2026-12-03T10:00:00.000Z', id: 'T-0042', agents: ['herdr:w1:p2'], gone: undefined },
      '## 笔记\n内容',
      ['id', 'agents', 'updated'],
    );
    expect(text.split('\n').slice(0, 5)).toEqual(['---', 'id: T-0042', 'agents: ["herdr:w1:p2"]', 'updated: 2026-12-03T10:00:00.000Z', '---']);
    const parsed = parseFrontmatter(text);
    expect(parsed.data).toEqual({ id: 'T-0042', agents: ['herdr:w1:p2'], updated: '2026-12-03T10:00:00.000Z' });
    expect(parsed.body).toBe('## 笔记\n内容\n');
  });

  it('survives a card with tricky fields through the store', () => {
    const s = mk();
    const c = s.createCard({ title: '修复: "引号" - 破折号', outcome: 'true', body: '## 笔记\n---\n还有横线', tags: ['a b'] }, user);
    expect(s.getCard(c.id)).toEqual(c);
  });

  it('reads text without frontmatter as body only', () => {
    expect(parseFrontmatter('just text')).toEqual({ data: {}, body: 'just text' });
  });
});

describe('config', () => {
  it('falls back to defaults on a missing or corrupt file and merges partial files', () => {
    expect(loadConfig(home).web.port).toBe(9388);
    writeFileSync(join(home, 'config.json'), '{oops');
    expect(loadConfig(home).tone).toBe('snark');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ notify: { enabled: true }, staleDays: 9 }));
    const cfg = loadConfig(home);
    expect(cfg.notify.enabled).toBe(true);
    expect(cfg.notify.onBlocked).toBe(true);
    expect(cfg.staleDays).toBe(9);
  });

  it('sets values by dotted key with parsing and validation', () => {
    let cfg = loadConfig(home);
    cfg = setConfigValue(cfg, 'notify.enabled', 'true');
    cfg = setConfigValue(cfg, 'web.port', '9400');
    cfg = setConfigValue(cfg, 'tone', 'plain');
    cfg = setConfigValue(cfg, 'repos', '["/a","/b"]');
    cfg = setConfigValue(cfg, 'notify.dailyRecapAt', '18:30');
    expect(cfg).toMatchObject({ notify: { enabled: true, dailyRecapAt: '18:30' }, web: { port: 9400 }, tone: 'plain', repos: ['/a', '/b'] });
    expect(() => setConfigValue(cfg, 'tone', 'loud')).toThrow('tone');
    expect(() => setConfigValue(cfg, 'timezone', 'Mars/Base')).toThrow('时区');
    expect(() => setConfigValue(cfg, 'web.port', '99999')).toThrow('web.port');
    expect(() => setConfigValue(cfg, 'staleDays', '0')).toThrow('staleDays');
    expect(() => setConfigValue(cfg, 'nope.key', '1')).toThrow('没有这个配置项');
    saveConfig(home, cfg);
    expect(loadConfig(home).web.port).toBe(9400);
  });

  it('uses the configured time zone when no tz is passed', () => {
    saveConfig(home, setConfigValue(loadConfig(home), 'timezone', 'America/Los_Angeles'));
    clock = Date.parse('2026-12-03T03:00:00Z');
    createStore({ home, now: () => clock }).appendEvent({ kind: 'note', source: 'user', text: 'x' });
    expect(readdirSync(join(home, 'journal'))).toEqual(['2026-12-02.jsonl']);
  });
});

describe('card update guard and lock', () => {
  it('ifStatus applies only when the freshly read status matches, otherwise writes nothing', () => {
    const s = mk();
    const c = s.createCard({ title: 'x', status: 'todo' }, user);
    const before = s.queryEvents({}).length;
    // a human moved the card on after the caller listed it
    s.updateCard(c.id, { status: 'done', outcome: 'ok' }, user);
    const events = s.queryEvents({}).length;
    const res = s.updateCard(c.id, { status: 'doing' }, { source: 'deck' }, 'auto', { ifStatus: ['inbox', 'todo'] });
    expect(res.status).toBe('done');
    expect(s.getCard(c.id)).toMatchObject({ status: 'done', outcome: 'ok' });
    expect(s.queryEvents({}).length).toBe(events);
    expect(events).toBeGreaterThan(before);
    expect(s.updateCard(s.createCard({ title: 'y', status: 'inbox' }, user).id, { status: 'doing' }, user, undefined, { ifStatus: ['inbox'] }).status).toBe('doing');
  });

  it('removes its lock file after the update and after a failure', () => {
    const s = mk();
    const c = s.createCard({ title: 'x' }, user);
    s.updateCard(c.id, { title: 'y' }, user);
    expect(() => s.updateCard(c.id, { kind: 'nope' as never }, user)).toThrow();
    expect(readdirSync(join(home, 'cards')).filter(n => n.endsWith('.lock'))).toEqual([]);
  });

  it('waits at most about 2 s for a live foreign lock, then fails without writing', () => {
    const s = mk();
    const c = s.createCard({ title: 'x' }, user);
    const lock = join(home, 'cards', `.${c.id}.lock`);
    writeFileSync(lock, '');
    const t0 = Date.now();
    expect(() => s.updateCard(c.id, { title: 'y' }, user)).toThrow(/另一个进程/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_500);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(s.getCard(c.id)?.title).toBe('x');
    expect(existsSync(lock)).toBe(true);
  });

  it('breaks a stale lock left by a crashed writer', () => {
    const s = mk();
    const c = s.createCard({ title: 'x' }, user);
    const lock = join(home, 'cards', `.${c.id}.lock`);
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 30_000);
    utimesSync(lock, old, old);
    expect(s.updateCard(c.id, { title: 'y' }, user).title).toBe('y');
    expect(existsSync(lock)).toBe(false);
  });
});

describe('time zone follows the config', () => {
  it('a tz getter is re-read per call, and queries find events written under the old zone', () => {
    let zone = 'Asia/Shanghai';
    const svc = createStore({ home, tz: () => zone, now: () => clock });
    clock = Date.UTC(2026, 11, 3, 17, 0, 0); // 01:00 Dec 4 in Shanghai, 09:00 Dec 3 in Los Angeles
    svc.appendEvent({ kind: 'note', source: 'user', text: 'written in Shanghai' });
    zone = 'America/Los_Angeles';
    svc.appendEvent({ kind: 'note', source: 'user', text: 'written in LA' });
    expect(readdirSync(join(home, 'journal')).sort()).toEqual(['2026-12-03.jsonl', '2026-12-04.jsonl']);
    // "today" in LA: 2026-12-03 00:00 PST .. 23:59 PST
    const from = Date.UTC(2026, 11, 3, 8, 0, 0);
    const to = Date.UTC(2026, 11, 4, 7, 59, 59);
    expect(svc.queryEvents({ since: from, until: to }).map(e => e.text).sort()).toEqual(['written in LA', 'written in Shanghai']);
    expect(svc.queryEvents({ since: from, until: Date.UTC(2026, 11, 3, 16, 0, 0) })).toEqual([]);
  });

  it('widens the scanned day files on both sides, filtering by ts', () => {
    let zone = 'America/Los_Angeles';
    const s = createStore({ home, tz: () => zone, now: () => clock });
    clock = Date.UTC(2026, 11, 3, 17, 0, 0);
    s.appendEvent({ kind: 'note', source: 'user', text: 'la' }); // file 2026-12-03
    zone = 'Asia/Shanghai';
    clock = Date.UTC(2026, 11, 3, 17, 10, 0);
    s.appendEvent({ kind: 'note', source: 'user', text: 'sh' }); // file 2026-12-04
    // `since` already falls on 12-04 in Shanghai, but the LA-written event lives in the 12-03 file
    expect(s.queryEvents({ since: Date.UTC(2026, 11, 3, 16, 59, 0) }).map(e => e.text).sort()).toEqual(['la', 'sh']);
    // `until` falls on 12-03 in LA, but the Shanghai-written event lives in the 12-04 file
    zone = 'America/Los_Angeles';
    expect(s.queryEvents({ since: Date.UTC(2026, 11, 3, 0, 0, 0), until: Date.UTC(2026, 11, 3, 17, 30, 0) }).map(e => e.text).sort()).toEqual(['la', 'sh']);
  });
});
