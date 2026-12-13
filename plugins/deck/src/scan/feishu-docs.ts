// Metadata-only Feishu recently-opened document scanner.
// Calls `lark-cli drive +search --query "" --opened-since <days>d --sort open_time` (never reads doc body).
import type { Exec } from '../types.js';
import type { ScannedDocInput } from '../core/doc-memory.js';

interface RawSearchResult {
  entity_type?: string;
  title_highlighted?: string;
  title?: string;
  url?: string;
  result_meta?: {
    token?: string;
    url?: string;
    doc_types?: string;
    owner_id?: string;
    owner_name?: string;
    edit_user_name?: string;
    is_cross_tenant?: boolean;
    last_open_time?: number;
    update_time?: number;
  };
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const v = JSON.parse(text.slice(start, end + 1)) as unknown;
    return v && typeof v === 'object' ? v as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function unixToMs(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined;
  return v > 1e12 ? v : v * 1000;
}

function resolveDocType(r: RawSearchResult): string {
  const metaType = (r.result_meta?.doc_types ?? '').trim().toLowerCase();
  const entityType = (r.entity_type ?? '').trim().toLowerCase();
  if (entityType === 'wiki' && (!metaType || metaType === 'docx')) return 'wiki';
  if (metaType) return metaType;
  if (entityType) return entityType;
  return 'docx';
}

export async function resolveLarkSelfOpenId(exec: Exec, profile: string): Promise<string | undefined> {
  const args = ['auth', 'status'];
  if (profile && profile !== 'default') args.push('--profile', profile);
  const res = await exec('lark-cli', args, { timeoutMs: 8_000 });
  if (res.code !== 0) return undefined;
  const parsed = parseJsonObject(res.stdout);
  const identities = parsed?.identities as Record<string, Record<string, unknown>> | undefined;
  const openId = identities?.user?.openId;
  return typeof openId === 'string' && openId.trim() ? openId.trim() : undefined;
}

export async function fetchRecentOpenedFeishuDocs(
  exec: Exec,
  opts: { profile?: string; since?: string; maxPages?: number; pageSize?: number; selfOpenId?: string } = {},
): Promise<{ docs: ScannedDocInput[]; selfOpenId?: string; error?: string }> {
  const profile = (opts.profile ?? 'default').trim() || 'default';
  const since = (opts.since ?? '30d').trim() || '30d';
  const maxPages = Math.max(1, Math.min(10, opts.maxPages ?? 3));
  const pageSize = Math.max(1, Math.min(20, opts.pageSize ?? 20));
  const selfOpenId = opts.selfOpenId ?? await resolveLarkSelfOpenId(exec, profile);

  const docs: ScannedDocInput[] = [];
  const seen = new Set<string>();
  let pageToken = '';

  for (let page = 0; page < maxPages; page++) {
    const args = [
      'drive', '+search',
      '--as', 'user',
      '--query', '',
      '--opened-since', since,
      '--sort', 'open_time',
      '--page-size', String(pageSize),
      '--format', 'json',
    ];
    if (profile && profile !== 'default') args.push('--profile', profile);
    if (pageToken) args.push('--page-token', pageToken);

    const res = await exec('lark-cli', args, { timeoutMs: 15_000 });
    const parsed = parseJsonObject(res.stdout);
    if (res.code !== 0 || !parsed || parsed.ok === false) {
      const errObj = parsed?.error as Record<string, unknown> | undefined;
      const errMsg = typeof errObj?.message === 'string'
        ? errObj.message
        : (res.stderr || res.stdout || `exit ${res.code}`).trim().split('\n')[0];
      if (docs.length > 0) return { docs, selfOpenId, error: errMsg };
      return { docs: [], selfOpenId, error: errMsg || '飞书文档检索失败' };
    }

    const data = (parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed) as Record<string, unknown>;
    const rawList = Array.isArray(data.results) ? data.results as RawSearchResult[] : [];
    for (const r of rawList) {
      const meta = r.result_meta ?? {};
      const url = (meta.url ?? r.url ?? '').trim();
      const token = (meta.token ?? '').trim();
      if (!url) continue;
      const dedupeKey = token || url;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const rawTitle = (r.title_highlighted ?? r.title ?? '').replace(/<\/?h[b]?>/gi, '').trim();
      const ownerId = (meta.owner_id ?? '').trim() || undefined;
      const ownerName = (meta.owner_name ?? '').trim() || undefined;
      docs.push({
        ...(token ? { token } : {}),
        title: rawTitle || url,
        url,
        source: 'feishu',
        docType: resolveDocType(r),
        ownerId,
        ownerName,
        isMine: Boolean(selfOpenId && ownerId && ownerId === selfOpenId),
        isCrossTenant: Boolean(meta.is_cross_tenant),
        lastOpenedAt: unixToMs(meta.last_open_time),
        updatedAt: unixToMs(meta.update_time),
        lastEditedBy: (meta.edit_user_name ?? '').trim() || undefined,
      });
    }

    const hasMore = Boolean(data.has_more);
    const nextToken = typeof data.page_token === 'string' ? data.page_token.trim() : '';
    if (!hasMore || !nextToken) break;
    pageToken = nextToken;
  }

  return { docs, selfOpenId };
}
