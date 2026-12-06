// Persistent per-agent plain-language summaries (<=10-char title, brief, recent turns, next input).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentSummary } from '../types.js';
import { writeFileAtomic } from './paths.js';

const MAX_ENTRIES = 200;
const MAX_AGE_MS = 14 * 24 * 3_600_000;

export type AgentSummaryMap = Record<string, AgentSummary>;

export function agentSummariesPath(deckHome: string): string {
  return join(deckHome, 'state', 'agent-summaries.json');
}

function cleanList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map(x => x.trim().slice(0, 120))
    .slice(0, 5);
}

function normalizeEntry(raw: unknown): AgentSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const title = typeof r.title === 'string' ? r.title.trim().slice(0, 24) : '';
  const brief = typeof r.brief === 'string' ? r.brief.trim().slice(0, 180) : '';
  if (!title && !brief) return undefined;
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now();
  const nextInput = typeof r.nextInput === 'string' && r.nextInput.trim() ? r.nextInput.trim().slice(0, 120) : undefined;
  return {
    title: title || brief.slice(0, 10),
    brief,
    history: cleanList(r.history),
    ...(nextInput ? { nextInput } : {}),
    updatedAt,
    ...(r.manual === true ? { manual: true } : {}),
  };
}

export function loadAgentSummaries(deckHome: string): AgentSummaryMap {
  try {
    const raw = JSON.parse(readFileSync(agentSummariesPath(deckHome), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: AgentSummaryMap = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const entry = normalizeEntry(v);
      if (entry) out[k] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveAgentSummaries(deckHome: string, map: AgentSummaryMap, now = Date.now()): void {
  const entries = Object.entries(map)
    .filter(([, v]) => v.manual === true || now - v.updatedAt <= MAX_AGE_MS)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_ENTRIES);
  writeFileAtomic(agentSummariesPath(deckHome), JSON.stringify(Object.fromEntries(entries), null, 2) + '\n');
}

export function upsertAgentSummary(
  deckHome: string,
  agentKey: string,
  summary: AgentSummary,
  now = Date.now(),
): AgentSummary {
  const map = loadAgentSummaries(deckHome);
  const prev = map[agentKey];
  const merged: AgentSummary = {
    title: (prev?.manual && !summary.manual ? prev.title : summary.title).trim().slice(0, 24),
    brief: summary.brief.trim().slice(0, 180),
    history: cleanList(summary.history.length ? summary.history : prev?.history ?? []),
    ...(summary.nextInput?.trim() ? { nextInput: summary.nextInput.trim().slice(0, 120) } : {}),
    updatedAt: summary.updatedAt || now,
    ...(summary.manual === true || prev?.manual === true ? { manual: summary.manual ?? prev?.manual } : {}),
  };
  map[agentKey] = merged;
  saveAgentSummaries(deckHome, map, now);
  return merged;
}

/** Parse structured JSON (or fallback bullet text) from an LLM summary response. */
export function parseAgentSummaryOutput(raw: string, fallbackTitle: string, now = Date.now()): AgentSummary | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const obj = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 16) : '';
      const brief = typeof obj.brief === 'string' ? obj.brief.trim().slice(0, 180) : '';
      const history = cleanList(obj.history);
      const nextInput = typeof obj.nextInput === 'string' && obj.nextInput.trim() ? obj.nextInput.trim().slice(0, 120) : undefined;
      if (title || brief) {
        return {
          title: title || fallbackTitle.slice(0, 12),
          brief: brief || history[0] || title,
          history,
          ...(nextInput ? { nextInput } : {}),
          updatedAt: now,
        };
      }
    } catch { /* fall through to line parser */ }
  }
  const lines = text.split('\n').map(l => l.replace(/^[-*•\d.\s]+/, '').trim()).filter(Boolean);
  if (!lines.length) return undefined;
  return {
    title: fallbackTitle.slice(0, 12),
    brief: lines[0].slice(0, 180),
    history: lines.slice(0, 4).map(l => l.slice(0, 120)),
    updatedAt: now,
  };
}
