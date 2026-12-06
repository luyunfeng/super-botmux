// Two-tier personal long-term memory:
// 1. Hot memory (`~/deck/memory/active.md`, §-separated, 4000-char cap) injected into triage prompts.
// 2. Weekly cold archive (`~/deck/memory/archive/YYYY-Www.md`) for completed/older facts + cross-week deep search.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeFileAtomic } from './paths.js';

export const HOT_MEMORY_LIMIT = 4000;
const ENTRY_SEP = '\n§\n';
const WEEK_RE = /^\d{4}-W\d{2}$/;

export interface HotMemorySnapshot {
  limit: number;
  used: number;
  entries: string[];
}

export interface ArchiveWeekSummary {
  week: string;
  count: number;
}

export interface ArchiveMemoryEntry {
  week: string;
  date?: string;
  text: string;
}

export interface RepoMemorySummary {
  repoName: string;
  repoPath: string;
  memoryFile: string;
  entries: string[];
  totalCount: number;
}

export interface RepoMemoryHit {
  repoName: string;
  file: string;
  text: string;
}

export function memoryDirPath(deckHome: string): string {
  return join(deckHome, 'memory');
}

export function activeMemoryPath(deckHome: string): string {
  return join(deckHome, 'memory', 'active.md');
}

export function archiveDirPath(deckHome: string): string {
  return join(deckHome, 'memory', 'archive');
}

export function archiveWeekPath(deckHome: string, week: string): string {
  if (!WEEK_RE.test(week)) throw new Error(`周标识格式不对：${week}（应为 YYYY-Www）`);
  return join(deckHome, 'memory', 'archive', `${week}.md`);
}

function localDateParts(ts: number, tz = 'Asia/Shanghai'): { y: number; m: number; d: number; hh: string; mm: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ts)).map(p => [p.type, p.value]));
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    hh: parts.hour === '24' ? '00' : parts.hour,
    mm: parts.minute,
  };
}

/** ISO 8601 week key (`YYYY-Www`) in the configured time zone. */
export function isoWeekKey(ts = Date.now(), tz = 'Asia/Shanghai'): string {
  const { y, m, d } = localDateParts(ts, tz);
  const utc = new Date(Date.UTC(y, m - 1, d));
  const dayNum = utc.getUTCDay() || 7; // Mon=1 .. Sun=7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum); // Nearest Thursday determines ISO week-year
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function formatArchiveDate(ts: number, tz = 'Asia/Shanghai'): string {
  const { y, m, d, hh, mm } = localDateParts(ts, tz);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} ${hh}:${mm}`;
}

function sanitizeEntry(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\s*§\s*/g, ' ').trim();
}

function serializeHot(entries: string[]): string {
  return entries.join(ENTRY_SEP);
}

function saveHotEntries(deckHome: string, entries: string[]): HotMemorySnapshot {
  mkdirSync(memoryDirPath(deckHome), { recursive: true });
  const body = serializeHot(entries);
  writeFileAtomic(activeMemoryPath(deckHome), body ? `${body}\n` : '');
  return { limit: HOT_MEMORY_LIMIT, used: body.length, entries };
}

export function loadHotMemory(deckHome: string): HotMemorySnapshot {
  const file = activeMemoryPath(deckHome);
  if (!existsSync(file)) return { limit: HOT_MEMORY_LIMIT, used: 0, entries: [] };
  try {
    const raw = readFileSync(file, 'utf8').trim();
    if (!raw) return { limit: HOT_MEMORY_LIMIT, used: 0, entries: [] };
    const entries = raw.split(/\n§\n|\n§$|^§\n|§/).map(x => x.trim()).filter(Boolean);
    const body = serializeHot(entries);
    return { limit: HOT_MEMORY_LIMIT, used: body.length, entries };
  } catch {
    return { limit: HOT_MEMORY_LIMIT, used: 0, entries: [] };
  }
}

export function addHotMemory(deckHome: string, rawText: string): HotMemorySnapshot {
  const text = sanitizeEntry(rawText);
  if (!text) throw new Error('记忆内容不能为空');
  const cur = loadHotMemory(deckHome);
  if (cur.entries.includes(text)) {
    throw new Error('这条记忆已经在热记忆里了');
  }
  const next = [...cur.entries, text];
  const nextLen = serializeHot(next).length;
  if (nextLen > HOT_MEMORY_LIMIT) {
    const over = nextLen - HOT_MEMORY_LIMIT;
    throw new Error(`热记忆超过 ${HOT_MEMORY_LIMIT} 字上限（超出 ${over} 字），请先将已完成或较早的条目「归档到本周」释放空间`);
  }
  return saveHotEntries(deckHome, next);
}

export function updateHotMemory(deckHome: string, index: number, rawText: string): HotMemorySnapshot {
  const text = sanitizeEntry(rawText);
  if (!text) throw new Error('记忆内容不能为空');
  const cur = loadHotMemory(deckHome);
  if (!Number.isInteger(index) || index < 0 || index >= cur.entries.length) {
    throw new Error('找不到这条记忆');
  }
  const next = cur.entries.slice();
  next[index] = text;
  const nextLen = serializeHot(next).length;
  if (nextLen > HOT_MEMORY_LIMIT) {
    const over = nextLen - HOT_MEMORY_LIMIT;
    throw new Error(`修改后热记忆超过 ${HOT_MEMORY_LIMIT} 字上限（超出 ${over} 字），请先精简或归档旧条目`);
  }
  return saveHotEntries(deckHome, next);
}

export function deleteHotMemory(deckHome: string, index: number): HotMemorySnapshot {
  const cur = loadHotMemory(deckHome);
  if (!Number.isInteger(index) || index < 0 || index >= cur.entries.length) {
    throw new Error('找不到这条记忆');
  }
  const next = cur.entries.filter((_, i) => i !== index);
  return saveHotEntries(deckHome, next);
}

function appendToWeekArchive(deckHome: string, week: string, text: string, now: number, tz: string): void {
  mkdirSync(archiveDirPath(deckHome), { recursive: true });
  const file = archiveWeekPath(deckHome, week);
  const line = `- [${formatArchiveDate(now, tz)}] ${text.replace(/\n+/g, ' / ')}`;
  let nextContent: string;
  if (existsSync(file)) {
    const prev = readFileSync(file, 'utf8').trimEnd();
    nextContent = `${prev}\n${line}\n`;
  } else {
    nextContent = `# 周归档记忆 ${week}\n\n${line}\n`;
  }
  writeFileAtomic(file, nextContent);
}

/** Archive one hot memory entry into the current ISO week's cold archive file (`archive/YYYY-Www.md`). */
export function archiveHotMemory(
  deckHome: string,
  index: number,
  now = Date.now(),
  tz = 'Asia/Shanghai',
): { archivedWeek: string; archivedText: string; hot: HotMemorySnapshot } {
  const cur = loadHotMemory(deckHome);
  if (!Number.isInteger(index) || index < 0 || index >= cur.entries.length) {
    throw new Error('找不到这条记忆');
  }
  const archivedText = cur.entries[index];
  const archivedWeek = isoWeekKey(now, tz);
  appendToWeekArchive(deckHome, archivedWeek, archivedText, now, tz);
  const next = cur.entries.filter((_, i) => i !== index);
  const hot = saveHotEntries(deckHome, next);
  return { archivedWeek, archivedText, hot };
}

function parseArchiveLines(week: string, raw: string): ArchiveMemoryEntry[] {
  const out: ArchiveMemoryEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) continue;
    const body = trimmed.slice(2).trim();
    const m = /^\[(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\]\s*(.+)$/.exec(body);
    if (m) {
      out.push({ week, date: m[1], text: m[2].trim() });
    } else if (body) {
      out.push({ week, text: body });
    }
  }
  return out;
}

export function listArchiveWeeks(deckHome: string): ArchiveWeekSummary[] {
  const dir = archiveDirPath(deckHome);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter(f => f.endsWith('.md') && WEEK_RE.test(f.slice(0, -3)))
    .sort((a, b) => b.localeCompare(a));
  return files.map(f => {
    const week = f.slice(0, -3);
    try {
      const entries = parseArchiveLines(week, readFileSync(join(dir, f), 'utf8'));
      return { week, count: entries.length };
    } catch {
      return { week, count: 0 };
    }
  });
}

export function readArchiveWeek(deckHome: string, week: string): ArchiveMemoryEntry[] {
  const file = archiveWeekPath(deckHome, week);
  if (!existsSync(file)) return [];
  try {
    return parseArchiveLines(week, readFileSync(file, 'utf8')).reverse();
  } catch {
    return [];
  }
}

/** Deep keyword search across all weekly archive files (case-insensitive, space-separated multi-token AND match). */
export function searchArchiveMemory(deckHome: string, rawQuery: string, limit = 50): ArchiveMemoryEntry[] {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const weeks = listArchiveWeeks(deckHome);
  const hits: ArchiveMemoryEntry[] = [];
  for (const w of weeks) {
    const entries = readArchiveWeek(deckHome, w.week);
    for (const entry of entries) {
      const hay = `${entry.week} ${entry.date ?? ''} ${entry.text}`.toLowerCase();
      if (tokens.every(t => hay.includes(t))) {
        hits.push(entry);
        if (hits.length >= limit) return hits;
      }
    }
  }
  return hits;
}

// ─── Read-only tracked-repo `.memory/` bridge ───────────────────────────────

function canonicalDirKey(p: string): string {
  return p.replace(/^\/data00(?=\/home\/)/, '').replace(/\/+$/, '');
}

function expandRepoCandidates(roots: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (dir: string) => {
    const clean = dir.replace(/\/+$/, '');
    if (!clean || clean === '/') return;
    const key = canonicalDirKey(clean);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const raw of roots) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    add(trimmed);
    // Also check immediate parent (e.g. a tracked sub-repo inside a workspace like `workbench-project`)
    const parent = dirname(trimmed.replace(/\/+$/, ''));
    if (parent && parent !== '/' && parent !== trimmed) add(parent);
  }
  return out;
}

function cleanRepoMemoryLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('- ') && !trimmed.startsWith('* ')) return '';
  const body = trimmed.slice(2).trim();
  if (!body) return '';
  // Convert markdown link `[Title](file.md) — desc` into readable `Title：desc`
  const mdLink = /^\[([^\]]+)\]\(([^)]+)\)\s*(?:[—–:-]\s*)?(.*)$/.exec(body);
  if (mdLink) {
    const title = mdLink[1].trim();
    const desc = mdLink[3].trim();
    return desc ? `${title}：${desc}` : title;
  }
  return body;
}

/** Read-only discovery of `.memory/MEMORY.md` or `.memory/index.md` under tracked repos/parents. Never writes to repos. */
export function discoverRepoMemories(roots: string[], maxEntriesPerRepo = 25): RepoMemorySummary[] {
  const candidates = expandRepoCandidates(roots);
  const out: RepoMemorySummary[] = [];
  for (const dir of candidates) {
    const memDir = join(dir, '.memory');
    if (!existsSync(memDir)) continue;
    const indexFile = ['MEMORY.md', 'index.md'].map(f => join(memDir, f)).find(p => existsSync(p));
    if (!indexFile) continue;
    try {
      const raw = readFileSync(indexFile, 'utf8');
      const allLines = raw.split(/\r?\n/).map(cleanRepoMemoryLine).filter(Boolean);
      if (!allLines.length) continue;
      out.push({
        repoName: basename(dir) || dir,
        repoPath: dir,
        memoryFile: indexFile,
        entries: allLines.slice(0, maxEntriesPerRepo),
        totalCount: allLines.length,
      });
    } catch { /* ignore unreadable repo memory */ }
  }
  return out;
}

/** Read-only deep search across discovered `.memory/` directories (index + topic `.md` files). */
export function searchRepoMemories(roots: string[], rawQuery: string, limit = 30): RepoMemoryHit[] {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const repos = discoverRepoMemories(roots, 200);
  const hits: RepoMemoryHit[] = [];
  const seen = new Set<string>();

  for (const repo of repos) {
    // 1. Search index entries first (fast, concise)
    for (const line of repo.entries) {
      const hay = `${repo.repoName} ${line}`.toLowerCase();
      if (tokens.every(t => hay.includes(t))) {
        const key = `${repo.repoName}|${line}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({ repoName: repo.repoName, file: basename(repo.memoryFile), text: line });
          if (hits.length >= limit) return hits;
        }
      }
    }
    // 2. Search individual topic `.md` files in `.memory/`
    const memDir = join(repo.repoPath, '.memory');
    try {
      const files = readdirSync(memDir)
        .filter(f => f.endsWith('.md') && f !== 'MEMORY.md' && f !== 'index.md')
        .slice(0, 80);
      for (const f of files) {
        const full = join(memDir, f);
        try {
          if (statSync(full).size > 64_000) continue;
          const content = readFileSync(full, 'utf8');
          const hay = `${repo.repoName} ${f} ${content}`.toLowerCase();
          if (!tokens.every(t => hay.includes(t))) continue;
          const matchedLine = content
            .split(/\r?\n/)
            .map(l => l.trim())
            .find(l => l && !l.startsWith('---') && tokens.some(t => l.toLowerCase().includes(t)))
            ?? content.split(/\r?\n/).find(l => l.trim() && !l.startsWith('---'))
            ?? f;
          const clean = matchedLine.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim().slice(0, 180);
          const key = `${repo.repoName}|${f}|${clean}`;
          if (!seen.has(key)) {
            seen.add(key);
            hits.push({ repoName: repo.repoName, file: f, text: clean });
            if (hits.length >= limit) return hits;
          }
        } catch { /* skip unreadable topic file */ }
      }
    } catch { /* skip unreadable memDir */ }
  }
  return hits;
}
