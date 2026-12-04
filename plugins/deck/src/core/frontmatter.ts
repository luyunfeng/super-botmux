// Minimal YAML-subset frontmatter: `key: scalar` or `key: JSON`.

export interface Parsed {
  data: Record<string, unknown>;
  body: string;
}

export const CARD_KEY_ORDER = [
  'id', 'title', 'status', 'kind', 'repo', 'branch', 'worktree', 'agents', 'links', 'tags',
  'due', 'outcome', 'created', 'updated', 'doneAt',
];

function parseValue(raw: string): unknown {
  const v = raw.trim();
  if (v === '') return '';
  if (/^[[{"]/.test(v)) {
    try { return JSON.parse(v); } catch { return v; }
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null') return null;
  return v;
}

export function parseFrontmatter(text: string): Parsed {
  const src = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(src);
  if (!m) return { data: {}, body: src };
  const data: Record<string, unknown> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):(?:\s+(.*)|\s*)$/.exec(line);
    if (kv) data[kv[1]] = parseValue(kv[2] ?? '');
  }
  return { data, body: m[2].replace(/^\n/, '') };
}

function plainSafe(s: string): boolean {
  if (s === '' || s !== s.trim()) return false;
  if (/[\n\r]/.test(s) || s.includes(': ') || s.includes(' #') || s.endsWith(':')) return false;
  if (/^[[{"'!&*?|>%@\-`]/.test(s)) return false;
  if (/^(true|false|null|~)$/i.test(s)) return false;
  if (/^[-+]?(\d|\.\d)/.test(s) && Number.isFinite(Number(s))) return false;
  return true;
}

function stringifyValue(v: unknown): string {
  if (typeof v === 'string') return plainSafe(v) ? v : JSON.stringify(v);
  return JSON.stringify(v);
}

export function stringifyFrontmatter(
  data: Record<string, unknown>,
  body: string,
  keyOrder: string[] = [],
): string {
  const keys = [
    ...keyOrder.filter(k => k in data),
    ...Object.keys(data).filter(k => !keyOrder.includes(k)),
  ];
  const lines = keys
    .filter(k => data[k] !== undefined)
    .map(k => `${k}: ${stringifyValue(data[k])}`);
  const tail = body ? `\n${body}\n` : '';
  return `---\n${lines.join('\n')}\n---\n${tail}`;
}
