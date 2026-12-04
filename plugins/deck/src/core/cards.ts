// Card files: cards/<id>.md. Pure file operations; events are the store's job.
import { closeSync, existsSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { Card, CardKind, CardStatus } from '../types.js';
import { BOARD_COLUMNS, CARD_KINDS, CARD_STATUSES } from '../types.js';
import { cardNumber, normalizeCardId } from './ids.js';
import { CARD_KEY_ORDER, parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { writeFileAtomic } from './paths.js';

const cardsDir = (home: string) => join(home, 'cards');

export function cardPath(home: string, id: string): string {
  return join(cardsDir(home), `${id}.md`);
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function parseCard(text: string): Card | undefined {
  const { data, body } = parseFrontmatter(text);
  const id = typeof data.id === 'string' ? normalizeCardId(data.id) : undefined;
  if (!id) return undefined;
  const status = CARD_STATUSES.includes(data.status as CardStatus) ? (data.status as CardStatus) : 'inbox';
  const kind = CARD_KINDS.includes(data.kind as CardKind) ? (data.kind as CardKind) : 'other';
  return {
    id,
    title: str(data.title) ?? id,
    status,
    kind,
    repo: str(data.repo),
    branch: str(data.branch),
    worktree: str(data.worktree),
    agents: strList(data.agents),
    links: strList(data.links),
    tags: strList(data.tags),
    due: str(data.due),
    outcome: str(data.outcome),
    created: str(data.created) ?? '',
    updated: str(data.updated) ?? str(data.created) ?? '',
    doneAt: str(data.doneAt),
    body: body.replace(/\n$/, ''),
  };
}

export function serializeCard(card: Card): string {
  const { body, ...rest } = card;
  return stringifyFrontmatter({ ...rest }, body, CARD_KEY_ORDER);
}

export function readCard(home: string, id: string): Card | undefined {
  try {
    return parseCard(readFileSync(cardPath(home, id), 'utf8'));
  } catch {
    return undefined;
  }
}

export function writeCard(home: string, card: Card): void {
  writeFileAtomic(cardPath(home, card.id), serializeCard(card));
}

function cardFileNames(home: string): string[] {
  try {
    return readdirSync(cardsDir(home)).filter(n => /^T-\d+\.md$/.test(n));
  } catch {
    return [];
  }
}

const statusRank = (s: CardStatus) => {
  const i = BOARD_COLUMNS.indexOf(s);
  return i >= 0 ? i : BOARD_COLUMNS.length;
};

export function readAllCards(home: string): Card[] {
  const cards: Card[] = [];
  for (const name of cardFileNames(home)) {
    const card = readCard(home, name.slice(0, -3));
    if (card) cards.push(card);
  }
  return cards.sort(
    (a, b) => statusRank(a.status) - statusRank(b.status) || (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0),
  );
}

/** Claim the next free id with an exclusive create, then fill the file. */
export function createCardFile(home: string, make: (id: string) => Card): Card {
  for (;;) {
    const max = cardFileNames(home).reduce((m, n) => Math.max(m, cardNumber(n.slice(0, -3))), 0);
    for (let n = max + 1; ; n++) {
      const id = `T-${String(n).padStart(4, '0')}`;
      let fd: number;
      try {
        fd = openSync(cardPath(home, id), 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      const card = make(id);
      try {
        writeSync(fd, serializeCard(card));
      } finally {
        closeSync(fd);
      }
      return card;
    }
  }
}

/** Largest mtime of card files; 0 when none. */
export function cardsMtime(home: string): number {
  let max = 0;
  for (const name of cardFileNames(home)) {
    try {
      max = Math.max(max, statSync(join(cardsDir(home), name)).mtimeMs);
    } catch { /* file vanished */ }
  }
  return max;
}

export function cardExists(home: string, id: string): boolean {
  return existsSync(cardPath(home, id));
}

const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const LOCK_STEP_MS = 15;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Cross-process mutex for one card's read-modify-write: `cards/.<id>.lock`, created with `wx`.
 * A lock older than 10 s belongs to a crashed holder and is removed. Gives up after 2 s.
 */
export function withCardLock<T>(home: string, id: string, fn: () => T): T {
  const lock = join(cardsDir(home), `.${id}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch { /* lock vanished: retry */ }
      if (Date.now() >= deadline) throw new Error(`卡片 ${id} 正被另一个进程写入，请稍后重试。`);
      sleepSync(LOCK_STEP_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}
