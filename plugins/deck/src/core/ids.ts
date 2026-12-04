// Card id helpers shared by the store, CLI, engine and Feishu handlers.

const ID_IN_TEXT = /(?<![A-Za-z0-9])T-?0*(\d{1,6})(?!\d)/i;

/** `T-42`, `t42`, `T-0042`, `42` → `T-0042`. Returns undefined for anything else. */
export function normalizeCardId(raw: string): string | undefined {
  const m = /^\s*(?:t-?)?0*(\d{1,6})\s*$/i.exec(raw);
  if (!m) return undefined;
  return `T-${m[1].padStart(4, '0')}`;
}

/** First card id mentioned in free text (`fix/T-42-orphan`, `[t-0042] 修复`), normalized. */
export function cardIdFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = ID_IN_TEXT.exec(text);
  return m ? `T-${m[1].padStart(4, '0')}` : undefined;
}

/** `T-0042` → `T42`, for branch names and Herdr labels. */
export function shortCardId(id: string): string {
  const m = /^T-0*(\d+)$/.exec(id);
  return m ? `T${m[1]}` : id;
}

/** Numeric part of a normalized id, 0 when not an id. */
export function cardNumber(id: string): number {
  const m = /^T-(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
}
