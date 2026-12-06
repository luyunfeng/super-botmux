// ~/deck/config.json: defaults, tolerant loading, validated dotted-key edits.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASSISTANT_CLIS, ASSISTANT_EFFORTS, type DeckConfig } from '../types.js';
import { writeFileAtomic } from './paths.js';

export const DEFAULT_CONFIG: DeckConfig = {
  repos: [],
  ignoreRepos: [],
  autoDiscoverRepos: true,
  staleDays: 5,
  timezone: 'Asia/Shanghai',
  tone: 'snark',
  assistant: {
    cli: 'doubao',
    model: '5',
    effort: 'high',
  },
  feishuDigest: {
    cli: 'doubao',
    model: '5',
    effort: 'high',
  },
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
  return merge(structuredClone(DEFAULT_CONFIG), file) as DeckConfig;
}

export function saveConfig(home: string, cfg: DeckConfig): void {
  writeFileAtomic(configPath(home), JSON.stringify(cfg, null, 2) + '\n');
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
  if ((key === 'assistant.cli' || key === 'feishuDigest.cli') && !(typeof value === 'string' && (ASSISTANT_CLIS as readonly string[]).includes(value))) {
    throw new Error(`${key} 只能是 ${ASSISTANT_CLIS.join('、')}。`);
  }
  if ((key === 'assistant.effort' || key === 'feishuDigest.effort') && value !== null && !(typeof value === 'string' && (ASSISTANT_EFFORTS as readonly string[]).includes(value))) {
    throw new Error(`${key} 只能是 ${ASSISTANT_EFFORTS.join('、')}。`);
  }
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
  const optional = ['assistant.model', 'assistant.effort', 'feishuDigest.model', 'feishuDigest.effort', 'notify.larkProfile', 'notify.ownerOpenId', 'notify.dailyRecapAt', 'notify.summaryModel', 'notify.onPersonalTriage', 'web.publicUrl'].includes(dottedKey);
  if (!known && !optional) throw new Error(`没有这个配置项：${dottedKey}`);
  const sample = isObject(parent) ? parent[last] : undefined;
  const value = typeof sample === 'string' || (optional && !/^([[{"]|null$)/.test(raw.trim())) ? raw : parseRaw(raw);
  validate(dottedKey, value);
  if (sample !== undefined && typeof sample !== typeof value && !(Array.isArray(sample) && Array.isArray(value))) {
    throw new Error(`${dottedKey} 的值类型不对。`);
  }
  if (Array.isArray(sample) && !Array.isArray(value)) throw new Error(`${dottedKey} 需要 JSON 数组。`);
  node[last] = value === null ? undefined : value;
  return next as unknown as DeckConfig;
}
