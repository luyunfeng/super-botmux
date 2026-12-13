import { canonicalPath } from './paths.js';
// Journal: journal/<YYYY-MM-DD>.jsonl, one event per line, day in the configured zone.
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DeckEvent, EventQuery, NewDeckEvent } from '../types.js';
import { dayKey } from './time.js';
import { normalizeCardId } from './ids.js';
import { oneLine, truncate } from './text.js';

const DAY_MS = 86_400_000;
const journalDir = (home: string) => join(home, 'journal');

function randomSuffix(): string {
  let s = '';
  while (s.length < 6) s += Math.floor(Math.random() * 36).toString(36);
  return s;
}

export function appendJournalEvent(home: string, tz: string, now: number, input: NewDeckEvent): DeckEvent {
  const ts = input.ts ?? now;
  const { ts: _ts, ...rest } = input;
  const event: DeckEvent = {
    ...rest,
    id: ts.toString(36) + randomSuffix(),
    ts,
    text: truncate(oneLine(input.text), 500),
  };
  if (input.detail !== undefined) event.detail = truncate(input.detail, 4000);
  mkdirSync(journalDir(home), { recursive: true });
  appendFileSync(join(journalDir(home), `${dayKey(ts, tz)}.jsonl`), JSON.stringify(event) + '\n', 'utf8');
  return event;
}

function readDay(home: string, file: string): DeckEvent[] {
  let text: string;
  try {
    text = readFileSync(join(journalDir(home), file), 'utf8');
  } catch {
    return [];
  }
  const out: DeckEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as DeckEvent;
      if (ev && typeof ev.ts === 'number' && typeof ev.kind === 'string') out.push(ev);
    } catch { /* skip malformed line */ }
  }
  return out;
}

function matches(ev: DeckEvent, q: EventQuery, card: string | undefined, needle: string | undefined): boolean {
  if (q.since !== undefined && ev.ts < q.since) return false;
  if (q.until !== undefined && ev.ts > q.until) return false;
  if (card && ev.card !== card) return false;
  if (q.kinds?.length && !q.kinds.includes(ev.kind) && !(q.kinds.includes('*.item') && ev.kind.endsWith('.item'))) return false;
  if (q.agent && ev.agent !== q.agent) return false;
  if (q.source && ev.source !== q.source) return false;
  if (q.repo && (!ev.repo || canonicalPath(ev.repo) !== canonicalPath(q.repo))) return false;
  if (needle && !`${ev.text}\n${ev.detail ?? ''}`.toLowerCase().includes(needle)) return false;
  return true;
}

export function queryJournal(home: string, tz: string, now: number, q: EventQuery): DeckEvent[] {
  const limit = q.limit ?? 200;
  const since = q.since ?? now - 30 * DAY_MS;
  const query = { ...q, since };
  const card = q.card ? normalizeCardId(q.card) ?? q.card : undefined;
  const needle = q.q ? q.q.toLowerCase() : undefined;
  // Files are named by the zone that wrote them, which may differ from `tz` after a config change:
  // scan one extra day on each side; `matches` filters by ts.
  const from = dayKey(since - DAY_MS, tz);
  const to = q.until !== undefined ? dayKey(q.until + DAY_MS, tz) : undefined;
  let files: string[];
  try {
    files = readdirSync(journalDir(home)).filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
  } catch {
    return [];
  }
  files = files
    .filter(n => n.slice(0, 10) >= from && (!to || n.slice(0, 10) <= to))
    .sort()
    .reverse();
  const out: DeckEvent[] = [];
  for (const file of files) {
    for (const ev of readDay(home, file)) if (matches(ev, query, card, needle)) out.push(ev);
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1)).slice(0, limit);
}
