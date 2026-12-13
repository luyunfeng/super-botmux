// ~/deck/config.json: defaults, tolerant loading, validated dotted-key edits.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASSISTANT_CLIS, ASSISTANT_EFFORTS, type BaseOverview, type DeckConfig, type FeishuEngineConfig } from '../types.js';
import { canonicalPath, withFileLock, writeFileAtomic } from './paths.js';

const baseToken = 'O559bs25ka87zosUA5Wcr9WInsg';
const baseUrl = `https://bytedance.larkoffice.com/base/${baseToken}`;
export const DEFAULT_BASE_OVERVIEW: BaseOverview = {
  enabled: true, baseToken, url: baseUrl,
  focusViewUrl: baseUrl + '?table=tblV4HYYdQc3zLUN&view=vew68nwq2J',
  dashboardId: 'blkk0bwaqRInSk8R',
};

export const DEFAULT_ENGINES = {
  assistant: { enabled: true, cli: 'agy', model: 'gemini-4-hydrogen-low', effort: '' },
  preRunner: { enabled: true, cli: 'agy', model: 'gemini-4-neon-medium', effort: '' },
  feishuDigest: { enabled: true, cli: 'doubao', model: '5', effort: 'high', bot: 'doujie', profile: 'doujie', env_id: 'vm' },
} as const;

export function personalProfile(cfg: DeckConfig): string {
  return cfg.feishuDigest?.profile?.trim() || cfg.notify?.larkProfile?.trim() || DEFAULT_ENGINES.feishuDigest.profile;
}

export const DEFAULT_CONFIG: DeckConfig = {
  baseOverview: DEFAULT_BASE_OVERVIEW,
  allowPersonalTools: false,
  assistantName: '助手',
  projectRoutes: [],
  docRules: [{ tag: '财务AI工作台', keywords: ['财务','管报','结账','账期','工作台','核算','总账','报销','预算','月结','财报','凭证','科目','PPE','finance'] }],
  repos: [],
  ignoreRepos: [],
  autoDiscoverRepos: true,
  staleDays: 5,
  timezone: 'Asia/Shanghai',
  tone: 'snark',
  ...DEFAULT_ENGINES,
  feishuWatchTags: ['on track'],
  botRoles: {},
  notify: {
    enabled: false,
    onBlocked: true,
    blockedAfterSec: 90,
    onTurnDone: false,
    onPersonalTriage: true,
    quietHours: ['12:00-14:00', '22:00-08:00'],
  },
  web: { bind: '127.0.0.1', port: 9388 },
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function patchBaseOverview(current: BaseOverview = DEFAULT_BASE_OVERVIEW, patch: unknown): BaseOverview {
  if (!isObject(patch)) throw new Error('baseOverview 必须是对象');
  const next = { ...current };
  for (const [key, raw] of Object.entries(patch)) {
    if (key === 'enabled' && typeof raw === 'boolean') { next.enabled = raw; continue; }
    const v = typeof raw === 'string' ? raw.trim() : '';
    if ((key === 'baseToken' || key === 'dashboardId') && /^[\w-]{1,128}$/.test(v)) {
      next[key] = v;
    } else if (key === 'url' || key === 'focusViewUrl') {
      const url = URL.canParse(v) ? new URL(v) : undefined;
      if (!url || url.protocol !== 'https:' || url.username || url.password || v.length > 2048 ||
          !/(^|\.)(feishu\.cn|larkoffice\.com|larksuite\.com)$/i.test(url.hostname))
        throw new Error('请填写飞书多维表格的 HTTPS 链接');
      next[key] = url.href;
    } else throw new Error('baseOverview.' + key + ' 不可修改或格式不对');
  }
  return next;
}

function merge(base: unknown, over: unknown): unknown {
  if (!isObject(base) || !isObject(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : v;
  return out;
}

export function configPath(home: string): string {
  return join(home, 'config.json');
}

export function loadConfig(home: string): DeckConfig {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(configPath(home), 'utf8'));
  } catch {
    file = undefined;
  }
  if (!isObject(file)) return structuredClone(DEFAULT_CONFIG);
  const defaults = structuredClone(DEFAULT_CONFIG);
  // Keep previously selected read profiles. Do not reuse an app-scoped notification owner ID for reads.
  if (isObject(file.notify) && typeof file.notify.larkProfile === 'string' && file.notify.larkProfile.trim()) {
    defaults.feishuDigest!.profile = file.notify.larkProfile.trim();
  }
  for (const key of ['assistant', 'preRunner', 'feishuDigest'] as const) {
    const engine = file[key];
    if (isObject(engine) && engine.cli && engine.cli !== defaults[key]!.cli) {
      delete defaults[key]!.model;
      delete defaults[key]!.effort;
    }
  }
  if (!file.assistant && isObject(file.notify) && typeof file.notify.summaryModel === 'string' && file.notify.summaryModel.trim())
    defaults.assistant!.model = file.notify.summaryModel.trim();
  return normalizeConfig(merge(defaults, file) as DeckConfig);
}

export function saveConfig(home: string, cfg: DeckConfig): void {
  updateConfig(home, () => cfg);
}

function normalizeConfig(cfg: DeckConfig) {
  try { cfg.baseOverview = patchBaseOverview(undefined, cfg.baseOverview ?? {}); }
  catch { cfg.baseOverview = { ...DEFAULT_BASE_OVERVIEW, enabled: false }; }
  for (const k of ['repos', 'ignoreRepos'] as const)
    cfg[k] = [...new Set((Array.isArray(cfg[k]) ? cfg[k] : []).filter(p => typeof p === 'string' && p).map(canonicalPath))];
  if (cfg.entries && (!Array.isArray(cfg.entries) || !cfg.entries.every(k => typeof k === 'string'))) delete cfg.entries;
  if (cfg.entries) cfg.entries = [...new Set(cfg.entries)];
  cfg.projectRoutes = (Array.isArray(cfg.projectRoutes) ? cfg.projectRoutes : []).filter(r =>
    !!r && typeof r.match === 'string' && typeof r.repo === 'string' && r.repo.startsWith('/') &&
    (!r.test || (Array.isArray(r.test) && r.test.every(a => typeof a === 'string'))));
  return cfg;
}

export function updateConfig(home: string, mutate: (current: DeckConfig) => DeckConfig): DeckConfig {
  mkdirSync(home, { recursive: true });
  return withFileLock(configPath(home) + '.lock', () => {
    const next = normalizeConfig(mutate(loadConfig(home)));
    writeFileAtomic(configPath(home), JSON.stringify(next, null, 2) + '\n', 0o600);
    return next;
  });
}

function parseRaw(raw: string): unknown {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if (t !== '' && Number.isFinite(Number(t))) return Number(t);
  if (/^[[{"]/.test(t)) {
    try { return JSON.parse(t); } catch { throw new Error(`值不是合法的 JSON：${raw}`); }
  }
  return raw;
}

function validate(key: string, value: unknown): void {
  if (key === 'entries' && (!Array.isArray(value) || value.some(k => typeof k !== 'string' || !/^[a-z][\w-]*$/.test(k)) || new Set(value).size !== value.length)) {
    throw new Error('entries 必须是不重复的入口名称数组。');
  }
  if (key === 'tone' && value !== 'snark' && value !== 'plain') {
    throw new Error('tone 只能是 snark 或 plain。');
  }
  if (key === 'timezone') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: String(value) });
    } catch {
      throw new Error(`不认识的时区：${String(value)}。请用 IANA 名称，如 Asia/Shanghai。`);
    }
  }
  if (key === 'web.port' && !(Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535)) {
    throw new Error('web.port 必须是 1 到 65535 的整数。');
  }
  if (key === 'staleDays' && !(typeof value === 'number' && value > 0)) {
    throw new Error('staleDays 必须大于 0。');
  }
}

type EngineKey = 'assistant' | 'feishuDigest' | 'preRunner';

/** Validate both Web and CLI edits. Custom executables are single names on PATH, never shell fragments. */
export function patchEngine(cfg: DeckConfig, key: EngineKey, patch: unknown): FeishuEngineConfig {
  if (!isObject(patch)) throw new Error(key + ' 必须是对象');
  const out: Partial<FeishuEngineConfig> = {};
  for (const [field, raw] of Object.entries(patch)) {
    const v = typeof raw === 'string' ? raw.trim() : raw;
    if (field === 'enabled' && typeof v === 'boolean') out.enabled = v;
    else if (key === 'feishuDigest' && (field === 'profile' || field === 'bot') && typeof v === 'string' &&
      /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(v)) out[field] = v;
    else if (key === 'feishuDigest' && field === 'env_id' && v === DEFAULT_ENGINES.feishuDigest.env_id) out.env_id = v;
    else if (field === 'cli' && typeof v === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,79}$/.test(v)
      && (key !== 'feishuDigest' || ASSISTANT_CLIS.some(c => c === v))) out.cli = v;
    else if (field === 'model' && (v === null || (typeof v === 'string' && !/^-|[\s\0]/.test(v) && v.length <= 128))) out.model = v ?? '';
    else if (field === 'effort' && (v === null || v === '' || (typeof v === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,39}$/.test(v)
      && (key !== 'feishuDigest' || ASSISTANT_EFFORTS.some(e => e === v))))) out.effort = v ?? '';
    else throw new Error(key + '.' + field + ' 不可修改或格式不对');
  }
  const cur = cfg[key] ?? { cli: DEFAULT_ENGINES[key].cli };
  const updated = { ...cur, ...out };
  if (out.cli && out.cli !== cur.cli) {
    if (out.model === undefined) delete updated.model;
    if (out.effort === undefined) delete updated.effort;
  }
  // Keep explicit empty strings for built-in defaults so reload cannot resurrect a cleared model.
  if (updated.cli !== DEFAULT_ENGINES[key].cli && updated.cli !== 'doubao') {
    if (!updated.model) delete updated.model;
    if (!updated.effort) delete updated.effort;
  }
  return updated;
}

/** Returns a new config with `dottedKey` set. Throws a Chinese error on bad key or value. */
export function setConfigValue(cfg: DeckConfig, dottedKey: string, raw: string): DeckConfig {
  const path = dottedKey.split('.');
  const next = structuredClone(cfg) as unknown as Record<string, unknown>;
  let node = next;
  let defNode: unknown = DEFAULT_CONFIG;
  for (const seg of path.slice(0, -1)) {
    defNode = isObject(defNode) ? defNode[seg] : undefined;
    if (!isObject(node[seg])) {
      if (!isObject(defNode)) throw new Error(`没有这个配置项：${dottedKey}`);
      node[seg] = {};
    }
    node = node[seg] as Record<string, unknown>;
  }
  const last = path[path.length - 1];
  const parent = path.length === 1 ? DEFAULT_CONFIG : defNode;
  const known = isObject(parent) && last in parent;
  const optional = ['entries', 'assistant.model', 'assistant.effort', 'feishuDigest.model', 'feishuDigest.effort', 'notify.larkProfile', 'notify.ownerOpenId', 'notify.dailyRecapAt', 'notify.summaryModel', 'notify.onPersonalTriage', 'web.publicUrl'].includes(dottedKey);
  if (!known && !optional) throw new Error(`没有这个配置项：${dottedKey}`);
  const sample = isObject(parent) ? parent[last] : undefined;
  const value = typeof sample === 'string' || (optional && !/^([[{"]|null$)/.test(raw.trim())) ? raw : parseRaw(raw);
  validate(dottedKey, value);
  if (sample !== undefined && typeof sample !== typeof value && !(Array.isArray(sample) && Array.isArray(value))) {
    throw new Error(`${dottedKey} 的值类型不对。`);
  }
  if (Array.isArray(sample) && !Array.isArray(value)) throw new Error(`${dottedKey} 需要 JSON 数组。`);
  if (path[0] === 'baseOverview') {
    next.baseOverview = patchBaseOverview(cfg.baseOverview, path.length === 1 ? value : { [last]: value });
  } else if (path.length === 2 && (path[0] === 'assistant' || path[0] === 'preRunner' || path[0] === 'feishuDigest')) {
    next[path[0]] = patchEngine(cfg, path[0], { [last]: value });
  } else if (dottedKey === 'assistant' || dottedKey === 'preRunner' || dottedKey === 'feishuDigest') {
    node[last] = patchEngine(cfg, dottedKey, value);
  } else node[last] = value === null ? undefined : value;
  return next as unknown as DeckConfig;
}
