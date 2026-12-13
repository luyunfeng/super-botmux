// File-backed ledger behind the Store contract.
import type { Actor, Card, CardPatch, CardStatus, DeckEvent, NewCard, NewDeckEvent, Store } from '../types.js';
import { CARD_KINDS, CARD_STATUSES, STATUS_LABEL } from '../types.js';
import { cardsMtime, createCardFile, readAllCards, readCard, withCardLock, writeCard } from './cards.js';
import { loadConfig } from './config.js';
import { normalizeCardId } from './ids.js';
import { appendJournalEvent, queryJournal } from './journal.js';
import { canonicalPath, ensureDeckDirs } from './paths.js';

export interface StoreOptions {
  home: string;
  /** IANA zone, or a getter re-read on every call so a config change reaches a running service. */
  tz?: string | (() => string);
  now?: () => number;
}

const FIELD_LABEL: Record<string, string> = {
  title: '标题',
  kind: '类型',
  repo: '仓库',
  branch: '分支',
  worktree: '工作树',
  due: '截止日',
  outcome: '结果',
  body: '笔记',
  tags: '标签',
  links: '链接',
  agents: 'Agent',
};

const actorFields = (actor: Actor) => ({
  source: actor.source,
  ...(actor.agent ? { agent: actor.agent } : {}),
  ...(actor.agentLabel ? { agentLabel: actor.agentLabel } : {}),
});

export function createStore(opts: StoreOptions): Store {
  const { home } = opts;
  const now = opts.now ?? Date.now;
  const tz = (): string => (typeof opts.tz === 'function' ? opts.tz() : opts.tz ?? loadConfig(home).timezone);
  ensureDeckDirs(home);

  const appendEvent = (event: NewDeckEvent): DeckEvent => appendJournalEvent(home, tz(), now(), event);

  const lookup = (id: string): Card | undefined => {
    const norm = normalizeCardId(id);
    return norm ? readCard(home, norm) : undefined;
  };

  return {
    home,
    listCards(filter) {
      const cards = readAllCards(home);
      const want = filter?.status;
      return want?.length ? cards.filter(c => want.includes(c.status)) : cards;
    },
    getCard: lookup,
    createCard(input: NewCard, actor: Actor): Card {
      const title = input.title?.trim();
      if (!title) throw new Error('卡片标题不能为空。');
      const status = input.status ?? 'inbox';
      const kind = input.kind ?? 'other';
      assertStatus(status);
      assertKind(kind);
      const stamp = new Date(now()).toISOString();
      const card = createCardFile(home, id => ({
        id,
        title,
        status,
        kind,
        repo: input.repo && canonicalPath(input.repo),
        branch: input.branch,
        worktree: input.worktree && canonicalPath(input.worktree),
        agents: input.agents ?? [],
        links: input.links ?? [],
        tags: input.tags ?? [],
        due: input.due,
        outcome: input.outcome,
        created: stamp,
        updated: stamp,
        doneAt: status === 'done' ? stamp : undefined,
        body: input.body ?? '',
      }));
      appendEvent({
        kind: 'card.created',
        ...actorFields(actor),
        card: card.id,
        repo: card.repo,
        branch: card.branch,
        text: `${card.id} ${card.title}`,
      });
      return card;
    },
    updateCard(id: string, patch: CardPatch, actor: Actor, note?: string, uopts?: { ifStatus?: CardStatus[] }): Card {
      const norm = normalizeCardId(id);
      if (!norm) throw new Error(`找不到卡片：${id}`);
      return withCardLock(home, norm, () => applyUpdate(norm, patch, actor, note, uopts));
    },
    appendEvent,
    queryEvents: q => queryJournal(home, tz(), now(), q),
    cardsVersion: () => cardsMtime(home),
  };

  function applyUpdate(id: string, patch: CardPatch, actor: Actor, note: string | undefined, uopts?: { ifStatus?: CardStatus[] }): Card {
      const old = lookup(id);
      if (!old) throw new Error(`找不到卡片：${id}`);
      if (uopts?.ifStatus && !uopts.ifStatus.includes(old.status)) return old;
      if (patch.status !== undefined) assertStatus(patch.status);
      if (patch.kind !== undefined) assertKind(patch.kind);
      const next: Card = { ...old };
      const target = next as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        target[key] = value === null ? undefined : value;
      }
      if (next.repo) next.repo = canonicalPath(next.repo);
      if (next.worktree) next.worktree = canonicalPath(next.worktree);
      if (patch.title !== undefined && !patch.title.trim()) throw new Error('卡片标题不能为空。');
      const stamp = new Date(now()).toISOString();
      if (next.status === 'done' && old.status !== 'done') next.doneAt = stamp;
      else if (next.status !== 'done' && old.status === 'done') next.doneAt = undefined;

      const changed = Object.keys(FIELD_LABEL).filter(
        k => JSON.stringify((old as unknown as Record<string, unknown>)[k]) !== JSON.stringify(target[k]),
      );
      const moved = next.status !== old.status;
      if (!moved && changed.length === 0 && !note) return old;
      if (moved || changed.length) {
        next.updated = stamp;
        writeCard(home, next);
      }
      const base = { ...actorFields(actor), card: next.id, repo: next.repo, branch: next.branch };
      if (moved) {
        appendEvent({
          ...base,
          kind: 'card.moved',
          text: `${next.id} ${STATUS_LABEL[old.status]} → ${STATUS_LABEL[next.status]}`,
          detail: note,
        });
      } else {
        const what = changed.length ? changed.map(k => FIELD_LABEL[k]).join('、') : '备注';
        appendEvent({ ...base, kind: 'card.updated', text: `${next.id} 更新了${what}`, detail: note });
      }
      return next;
  }
}

function assertStatus(status: string): asserts status is CardStatus {
  if (!(CARD_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`不认识的状态：${status}。可用：${CARD_STATUSES.join('、')}。`);
  }
}

function assertKind(kind: string): void {
  if (!(CARD_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`不认识的类型：${kind}。可用：${CARD_KINDS.join('、')}。`);
  }
}
