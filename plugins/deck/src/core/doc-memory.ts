// Persistent lightweight document memory (`~/deck/memory/docs.json` + `~/deck/memory/docs.md`).
// Stores ONLY document metadata + rough category tag (never fetches or stores full document body).
import { DEFAULT_CONFIG, loadConfig } from './config.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './paths.js';

export const DEFAULT_DOC_TAGS = [
  'AI工具与Agent',
  '会议纪要',
  '产品PRD',
  '技术方案',
  '政策与公告',
  '日常资料',
] as const;

export interface DocMemoryItem {
  key: string;
  token?: string;
  title: string;
  url: string;
  source: 'feishu' | 'external';
  docType: string;
  ownerId?: string;
  ownerName?: string;
  isMine: boolean;
  isCrossTenant?: boolean;
  tag: string;
  tagLocked?: boolean;
  pinned?: boolean;
  note?: string;
  firstSeenAt: number;
  lastOpenedAt: number;
  updatedAt?: number;
  lastEditedBy?: string;
  openCount: number;
}

export interface DocMemoryState {
  version: 1;
  lastSyncedAt?: number;
  lastSyncError?: string;
  items: DocMemoryItem[];
}

export interface ScannedDocInput {
  token?: string;
  title: string;
  url: string;
  source?: 'feishu' | 'external';
  docType?: string;
  ownerId?: string;
  ownerName?: string;
  isMine?: boolean;
  isCrossTenant?: boolean;
  lastOpenedAt?: number;
  updatedAt?: number;
  lastEditedBy?: string;
  tag?: string;
  note?: string;
}

const MAX_DOCS = 2000;

export function docMemoryJsonPath(deckHome: string): string {
  return join(deckHome, 'memory', 'docs.json');
}

export function docMemoryMarkdownPath(deckHome: string): string {
  return join(deckHome, 'memory', 'docs.md');
}

export function normalizeDocUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    u.hash = '';
    // Keep meaningful query params on non-Feishu URLs; strip Feishu tracking noise.
    if (/(?:feishu\.cn|larkoffice\.com|larksuite\.com)$/i.test(u.hostname)) {
      u.search = '';
    }
    return u.toString().replace(/\/+$/, '');
  } catch {
    return trimmed;
  }
}

export function docMemoryKey(input: Pick<ScannedDocInput, 'token' | 'url'>): string {
  const token = (input.token ?? '').trim();
  if (token) return `feishu:${token}`;
  return `url:${normalizeDocUrl(input.url)}`;
}

const TAG_RULES: Array<{ tag: string; re: RegExp }> = [
  {
    tag: '会议纪要',
    re: /(?:会议|纪要|文字记录|智能纪要|隔日会|周会|站会|复盘会|评审会|协调会|同步会|对齐会|例会|讨论记录)/i,
  },
  {
    tag: '产品PRD',
    re: /(?:PRD|需求文档|需求说明|规划|Roadmap|排期|OKR|指标体系|质量规划|验收标准|产品方案|功能清单)/i,
  },
  {
    tag: 'AI工具与Agent',
    re: /(?:AI|Agent|botmux|Skill|MCP|LLM|大模型|豆包|Claude|Codex|Antigravity|Herdr|Prompt|评测|Fornax|妙搭|OpenClaw|Cursor|GPT|Gemini)/i,
  },
  {
    tag: '政策与公告',
    re: /(?:政策|公告|通知|制度|办公政策|ROI|合规|安全规范|管理规定|指引|指南|手册)/i,
  },
  {
    tag: '技术方案',
    re: /(?:方案|架构|设计|排查|重跑|重构|迁移|接口|部署|CLI|SDK|配置|参考|规范|模板|Debug|Bug|压测|性能|发布|上线|监控)/i,
  },
];

/** Deterministic zero-LLM rough tag classifier based strictly on title & docType. */
export function inferDocTag(title: string, docType?: string, rules = DEFAULT_CONFIG.docRules): string {
  const text = (title ?? '').trim();
  if (TAG_RULES[0].re.test(text)) return TAG_RULES[0].tag;
  const configured = rules?.find(rule => rule.keywords.some(k => text.toLowerCase().includes(k.toLowerCase())));
  if (configured) return configured.tag;
  for (const rule of TAG_RULES) {
    if (rule.re.test(text)) return rule.tag;
  }
  const dt = (docType ?? '').toLowerCase();
  if (dt === 'miaoda' || dt === 'apps') return 'AI工具与Agent';
  if (dt === 'sheet' || dt === 'bitable') return '产品PRD';
  return '日常资料';
}

function cleanTitle(raw: string, fallbackUrl: string): string {
  const t = raw.replace(/<\/?h[b]?>/gi, '').replace(/\s+/g, ' ').trim();
  if (t) return t.slice(0, 200);
  try {
    const u = new URL(fallbackUrl);
    return `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`.slice(0, 160);
  } catch {
    return fallbackUrl.slice(0, 160);
  }
}

export function loadDocMemory(deckHome: string): DocMemoryState {
  const file = docMemoryJsonPath(deckHome);
  if (!existsSync(file)) return { version: 1, items: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DocMemoryState>;
    const items = Array.isArray(parsed.items)
      ? parsed.items.filter((x): x is DocMemoryItem => Boolean(x && typeof x.key === 'string' && typeof x.url === 'string'))
      : [];
    return {
      version: 1,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'number' ? parsed.lastSyncedAt : undefined,
      lastSyncError: typeof parsed.lastSyncError === 'string' ? parsed.lastSyncError : undefined,
      items,
    };
  } catch {
    return { version: 1, items: [] };
  }
}

function formatDate(ts: number, tz = 'Asia/Shanghai'): string {
  try {
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return fmt.format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** Render a compact markdown index (`~/deck/memory/docs.md`) so any agent can grep/read it directly. */
export function renderDocMemoryMarkdown(state: DocMemoryState, tz = 'Asia/Shanghai'): string {
  const lines: string[] = [
    '# 文档记忆索引（仅元数据与标签，不含正文）',
    '',
    `- 收录数：${state.items.length}`,
    ...(state.lastSyncedAt ? [`- 最近同步：${formatDate(state.lastSyncedAt, tz)}`] : []),
    '',
  ];
  const sorted = sortDocItems(state.items);
  const byTag = new Map<string, DocMemoryItem[]>();
  for (const item of sorted) {
    const list = byTag.get(item.tag) ?? [];
    list.push(item);
    byTag.set(item.tag, list);
  }
  for (const [tag, items] of byTag) {
    lines.push(`## ${tag} (${items.length})`, '');
    for (const d of items) {
      const scope = d.source === 'external' ? '外链' : (d.isCrossTenant ? '跨租户' : (d.isMine ? '我的' : `外部/${d.ownerName || '他人'}`));
      const pin = d.pinned ? '★ ' : '';
      const note = d.note ? ` — ${d.note}` : '';
      lines.push(`- ${pin}[${d.title}](${d.url}) \`${d.docType}\` · ${scope} · 打开于 ${formatDate(d.lastOpenedAt, tz)}${note}`);
    }
    lines.push('');
  }
  return `${lines.join('\n').trim()}\n`;
}

export function sortDocItems(items: DocMemoryItem[]): DocMemoryItem[] {
  return [...items].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0);
  });
}

export function saveDocMemory(deckHome: string, state: DocMemoryState): DocMemoryState {
  mkdirSync(join(deckHome, 'memory'), { recursive: true });
  const trimmed: DocMemoryState = {
    version: 1,
    ...(state.lastSyncedAt ? { lastSyncedAt: state.lastSyncedAt } : {}),
    ...(state.lastSyncError ? { lastSyncError: state.lastSyncError } : {}),
    items: sortDocItems(state.items).slice(0, MAX_DOCS),
  };
  writeFileAtomic(docMemoryJsonPath(deckHome), `${JSON.stringify(trimmed, null, 2)}\n`);
  writeFileAtomic(docMemoryMarkdownPath(deckHome), renderDocMemoryMarkdown(trimmed));
  return trimmed;
}

export function mergeScannedDocs(
  deckHome: string,
  scanned: ScannedDocInput[],
  opts: { now?: number; markSynced?: boolean; syncError?: string } = {},
): { state: DocMemoryState; added: number; updated: number } {
  const now = opts.now ?? Date.now();
  const rules = loadConfig(deckHome).docRules;
  const prev = loadDocMemory(deckHome);
  const byKey = new Map<string, DocMemoryItem>(prev.items.map(item => [item.key, { ...item }]));
  let added = 0;
  let updated = 0;

  for (const raw of scanned) {
    const url = normalizeDocUrl(raw.url ?? '');
    if (!url) continue;
    const key = docMemoryKey({ token: raw.token, url });
    const title = cleanTitle(raw.title ?? '', url);
    const docType = (raw.docType ?? 'docx').toLowerCase();
    const openedAt = raw.lastOpenedAt && raw.lastOpenedAt > 0 ? raw.lastOpenedAt : now;
    const existing = byKey.get(key);

    if (!existing) {
      const explicitTag = (raw.tag ?? '').trim();
      byKey.set(key, {
        key,
        ...(raw.token ? { token: raw.token } : {}),
        title,
        url,
        source: raw.source ?? 'feishu',
        docType,
        ...(raw.ownerId ? { ownerId: raw.ownerId } : {}),
        ...(raw.ownerName ? { ownerName: raw.ownerName } : {}),
        isMine: Boolean(raw.isMine),
        ...(raw.isCrossTenant ? { isCrossTenant: true } : {}),
        tag: explicitTag || inferDocTag(title, docType, rules),
        ...(explicitTag ? { tagLocked: true } : {}),
        ...(raw.note?.trim() ? { note: raw.note.trim().slice(0, 200) } : {}),
        firstSeenAt: now,
        lastOpenedAt: openedAt,
        ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
        ...(raw.lastEditedBy ? { lastEditedBy: raw.lastEditedBy } : {}),
        openCount: 1,
      });
      added++;
    } else {
      const newerOpen = openedAt > existing.lastOpenedAt;
      existing.title = title || existing.title;
      existing.url = url;
      if (raw.token) existing.token = raw.token;
      if (raw.docType) existing.docType = docType;
      if (raw.ownerId) existing.ownerId = raw.ownerId;
      if (raw.ownerName) existing.ownerName = raw.ownerName;
      if (typeof raw.isMine === 'boolean') existing.isMine = raw.isMine;
      if (typeof raw.isCrossTenant === 'boolean') existing.isCrossTenant = raw.isCrossTenant || undefined;
      if (raw.updatedAt && (!existing.updatedAt || raw.updatedAt > existing.updatedAt)) existing.updatedAt = raw.updatedAt;
      if (raw.lastEditedBy) existing.lastEditedBy = raw.lastEditedBy;
      if (newerOpen) {
        existing.lastOpenedAt = openedAt;
        existing.openCount = (existing.openCount || 1) + 1;
      }
      if (!existing.tagLocked) {
        const explicitTag = (raw.tag ?? '').trim();
        existing.tag = explicitTag || inferDocTag(existing.title, existing.docType, rules);
        if (explicitTag) existing.tagLocked = true;
      }
      if (raw.note?.trim()) existing.note = raw.note.trim().slice(0, 200);
      byKey.set(key, existing);
      updated++;
    }
  }

  const next = saveDocMemory(deckHome, {
    version: 1,
    lastSyncedAt: opts.markSynced ? now : prev.lastSyncedAt,
    lastSyncError: opts.syncError,
    items: [...byKey.values()],
  });
  return { state: next, added, updated };
}

export function patchDocMemoryItem(
  deckHome: string,
  key: string,
  patch: { tag?: string; pinned?: boolean; note?: string | null; title?: string },
): DocMemoryItem {
  const state = loadDocMemory(deckHome);
  const target = state.items.find(x => x.key === key);
  if (!target) throw new Error('找不到这条文档记忆');
  if (typeof patch.tag === 'string') {
    const cleanTag = patch.tag.trim().slice(0, 32);
    if (!cleanTag) throw new Error('标签不能为空');
    target.tag = cleanTag;
    target.tagLocked = true;
  }
  if (typeof patch.pinned === 'boolean') {
    target.pinned = patch.pinned || undefined;
  }
  if (patch.note !== undefined) {
    const n = patch.note === null ? '' : patch.note.trim().slice(0, 200);
    target.note = n || undefined;
  }
  if (typeof patch.title === 'string' && patch.title.trim()) {
    target.title = patch.title.trim().slice(0, 200);
  }
  saveDocMemory(deckHome, state);
  return target;
}

export function deleteDocMemoryItem(deckHome: string, key: string): boolean {
  const state = loadDocMemory(deckHome);
  const next = state.items.filter(x => x.key !== key);
  if (next.length === state.items.length) return false;
  saveDocMemory(deckHome, { ...state, items: next });
  return true;
}

export function queryDocMemory(
  state: DocMemoryState,
  filter: { q?: string; tag?: string; scope?: 'all' | 'mine' | 'external' | 'pinned'; limit?: number } = {},
): { items: DocMemoryItem[]; total: number; tags: Array<{ name: string; count: number }> } {
  const sorted = sortDocItems(state.items);
  const tagCounts = new Map<string, number>();
  for (const item of sorted) {
    tagCounts.set(item.tag, (tagCounts.get(item.tag) ?? 0) + 1);
  }
  const tags = [...tagCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));

  const scope = filter.scope ?? 'all';
  const tag = (filter.tag ?? '').trim();
  const terms = (filter.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);

  const matched = sorted.filter(item => {
    if (scope === 'mine' && !item.isMine) return false;
    if (scope === 'external' && item.isMine) return false;
    if (scope === 'pinned' && !item.pinned) return false;
    if (tag && item.tag !== tag) return false;
    if (terms.length > 0) {
      const hay = [item.title, item.tag, item.ownerName ?? '', item.note ?? '', item.docType, item.url].join(' ').toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  });

  const limit = Math.max(1, Math.min(500, filter.limit ?? 200));
  return {
    items: matched.slice(0, limit),
    total: matched.length,
    tags,
  };
}
