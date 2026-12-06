// Bot roster & division-of-labor metadata: reads bots.json (safe fields) + ~/deck/config.json (`botRoles`).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BotRoleNote, BotRoleTier, DeckConfig } from '../types.js';
import { loadConfig, saveConfig } from './config.js';
import { resolveAssistantSpec, resolveFeishuDigestSpec } from './assistant.js';
import { writeFileAtomic } from './paths.js';
import { oneLine, truncate } from './text.js';

export type { BotRoleNote, BotRoleTier };

export interface BotRosterEntry {
  appId: string;
  name: string;
  cliId: string;
  model?: string;
  mode: 'fixed' | 'picker';
  defaultWorkingDir?: string;
  workingDir?: string;
  oncallDirs: string[];
  replyDelivery?: string;
  isFeishuChannel: boolean;
  activeSessions: number;
  role: string;
  tier: BotRoleTier;
  summary: string;
  dirNote?: string;
}

export interface DirMappingEntry {
  path: string;
  name: string;
  mode: 'fixed' | 'picker' | 'group';
  bots: Array<{ appId: string; name: string; tier: BotRoleTier; role: string }>;
  note: string;
}

export interface BotRosterSnapshot {
  at: number;
  feishuChannelProfile?: string;
  bots: BotRosterEntry[];
  directories: DirMappingEntry[];
}

export const ROSTER_SYNC_START = '<!-- deck:roster:start -->';
export const ROSTER_SYNC_END = '<!-- deck:roster:end -->';

const VALID_TIERS = new Set<BotRoleTier>(['hub', 'project', 'free', 'ops', 'legacy']);
const OPS_RE = /(?:^|[\/\-_])(boss|ops|admin|infra|sre)(?:$|[\/\-_])/i;

function legacyBotRolesPath(deckHome: string): string {
  return join(deckHome, 'state', 'bot-roles.json');
}

function sanitizeRoleMap(raw: unknown): Record<string, BotRoleNote> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, BotRoleNote> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const r = v as Record<string, unknown>;
    const tier = VALID_TIERS.has(r.tier as BotRoleTier) ? (r.tier as BotRoleTier) : 'project';
    out[k] = {
      role: typeof r.role === 'string' ? truncate(oneLine(r.role), 32) : '',
      tier,
      summary: typeof r.summary === 'string' ? truncate(oneLine(r.summary), 200) : '',
      ...(typeof r.dirNote === 'string' && r.dirNote.trim() ? { dirNote: truncate(oneLine(r.dirNote), 120) } : {}),
      updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
    };
  }
  return out;
}

/** Load bot role metadata from ~/deck/config.json (`botRoles`), falling back once to legacy state/bot-roles.json. */
export function loadBotRoles(deckHome: string, cfg?: DeckConfig): Record<string, BotRoleNote> {
  const fromConfig = sanitizeRoleMap((cfg ?? loadConfig(deckHome)).botRoles);
  if (Object.keys(fromConfig).length > 0) return fromConfig;
  const legacy = legacyBotRolesPath(deckHome);
  if (!existsSync(legacy)) return {};
  try {
    return sanitizeRoleMap(JSON.parse(readFileSync(legacy, 'utf8')));
  } catch {
    return {};
  }
}

/** Persist bot role metadata directly into ~/deck/config.json (`botRoles`) and remove legacy split file if present. */
export function saveBotRole(
  deckHome: string,
  id: string,
  patch: Partial<Pick<BotRoleNote, 'role' | 'tier' | 'summary' | 'dirNote'>>,
  now = Date.now(),
): BotRoleNote {
  const cfg = loadConfig(deckHome);
  const all = loadBotRoles(deckHome, cfg);
  const prev = all[id] ?? { role: '', tier: 'project' as BotRoleTier, summary: '', updatedAt: 0 };
  const tier = patch.tier && VALID_TIERS.has(patch.tier) ? patch.tier : prev.tier;
  const next: BotRoleNote = {
    role: patch.role !== undefined ? truncate(oneLine(patch.role), 32) : prev.role,
    tier,
    summary: patch.summary !== undefined ? truncate(oneLine(patch.summary), 200) : prev.summary,
    ...(patch.dirNote !== undefined
      ? (patch.dirNote.trim() ? { dirNote: truncate(oneLine(patch.dirNote), 120) } : {})
      : (prev.dirNote ? { dirNote: prev.dirNote } : {})),
    updatedAt: now,
  };
  all[id] = next;
  cfg.botRoles = all;
  saveConfig(deckHome, cfg);
  const legacy = legacyBotRolesPath(deckHome);
  if (existsSync(legacy)) {
    try { rmSync(legacy, { force: true }); } catch { /* best effort cleanup */ }
  }
  return next;
}

function inferDefaultRole(raw: {
  name: string;
  cliId: string;
  defaultWorkingDir?: string;
  workingDir?: string;
  isFeishuChannel: boolean;
}): { role: string; tier: BotRoleTier; summary: string } {
  if (raw.isFeishuChannel) {
    return {
      role: '飞书总入口 / 中转站',
      tier: 'hub',
      summary: '负责飞书消息、日程、待办、提醒与上下文中转分发',
    };
  }
  if (OPS_RE.test(raw.name) || (raw.defaultWorkingDir && OPS_RE.test(raw.defaultWorkingDir))) {
    return {
      role: '运维管家',
      tier: 'ops',
      summary: '负责本机服务、botmux / Herdr 运维与排障',
    };
  }
  if (!raw.defaultWorkingDir) {
    return {
      role: '自由选仓研发',
      tier: 'free',
      summary: '无固定目录，新话题自动弹选仓卡片，承接多项目开发',
    };
  }
  return {
    role: '项目专属研发',
    tier: 'project',
    summary: `固定工作目录 ${basename(raw.defaultWorkingDir)}，专注对应项目开发`,
  };
}

function normPath(p: string): string {
  return p.replace(/^\/data00(?=\/home\/)/, '').replace(/\/+$/, '');
}

const TIER_ORDER: Record<BotRoleTier, number> = { hub: 0, project: 1, free: 2, ops: 3, legacy: 4 };

export function buildBotRoster(input: {
  botsJsonPath: string;
  deckHome: string;
  config?: DeckConfig;
  feishuChannelProfile?: string;
  activeBotNames?: string[];
  now?: number;
}): BotRosterSnapshot {
  const now = input.now ?? Date.now();
  const roles = loadBotRoles(input.deckHome, input.config);
  const activeCount = new Map<string, number>();
  for (const bn of input.activeBotNames ?? []) {
    activeCount.set(bn, (activeCount.get(bn) ?? 0) + 1);
  }

  let rawList: Array<Record<string, unknown>> = [];
  try {
    if (existsSync(input.botsJsonPath)) {
      const parsed = JSON.parse(readFileSync(input.botsJsonPath, 'utf8')) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).bots : undefined);
      if (Array.isArray(arr)) rawList = arr.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
    }
  } catch { /* ignore unreadable bots.json */ }

  const bots: BotRosterEntry[] = [];
  for (const row of rawList) {
    const appId = typeof row.larkAppId === 'string' ? row.larkAppId.trim() : '';
    const name = (typeof row.name === 'string' && row.name.trim()) ? row.name.trim() : (appId || 'unnamed');
    const cliId = typeof row.cliId === 'string' && row.cliId.trim() ? row.cliId.trim() : 'unknown';
    const model = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : undefined;
    const defaultWorkingDir = typeof row.defaultWorkingDir === 'string' && row.defaultWorkingDir.trim()
      ? row.defaultWorkingDir.trim()
      : undefined;
    const workingDir = typeof row.workingDir === 'string' && row.workingDir.trim()
      ? row.workingDir.trim()
      : undefined;
    const oncallDirs: string[] = [];
    if (Array.isArray(row.oncallChats)) {
      for (const oc of row.oncallChats) {
        if (oc && typeof oc === 'object' && typeof (oc as Record<string, unknown>).workingDir === 'string') {
          const d = String((oc as Record<string, unknown>).workingDir).trim();
          if (d && !oncallDirs.includes(d)) oncallDirs.push(d);
        }
      }
    }
    const isFeishuChannel = Boolean(
      input.feishuChannelProfile &&
      (input.feishuChannelProfile === name || input.feishuChannelProfile === appId),
    );
    const saved = roles[appId] ?? roles[name];
    const fallback = inferDefaultRole({ name, cliId, defaultWorkingDir, workingDir, isFeishuChannel });
    bots.push({
      appId: appId || name,
      name,
      cliId,
      ...(model ? { model } : {}),
      mode: defaultWorkingDir ? 'fixed' : 'picker',
      ...(defaultWorkingDir ? { defaultWorkingDir } : {}),
      ...(workingDir ? { workingDir } : {}),
      oncallDirs,
      ...(typeof row.replyDelivery === 'string' ? { replyDelivery: row.replyDelivery } : {}),
      isFeishuChannel,
      activeSessions: activeCount.get(name) ?? 0,
      role: saved?.role || fallback.role,
      tier: saved?.tier ?? fallback.tier,
      summary: saved?.summary || fallback.summary,
      ...(saved?.dirNote ? { dirNote: saved.dirNote } : {}),
    });
  }

  bots.sort((a, b) => (TIER_ORDER[a.tier] - TIER_ORDER[b.tier]) || a.name.localeCompare(b.name, 'zh-CN'));

  const dirMap = new Map<string, DirMappingEntry>();
  const touchDir = (rawPath: string, mode: 'fixed' | 'picker' | 'group', bot: BotRosterEntry): void => {
    const key = normPath(rawPath);
    if (!key) return;
    let entry = dirMap.get(key);
    if (!entry) {
      entry = {
        path: rawPath.replace(/\/+$/, ''),
        name: basename(rawPath.replace(/\/+$/, '')) || rawPath,
        mode,
        bots: [],
        note: bot.dirNote || '',
      };
      dirMap.set(key, entry);
    } else if (!entry.note && bot.dirNote) {
      entry.note = bot.dirNote;
    }
    if (!entry.bots.some(x => x.appId === bot.appId)) {
      entry.bots.push({ appId: bot.appId, name: bot.name, tier: bot.tier, role: bot.role });
    }
  };

  for (const b of bots) {
    if (b.defaultWorkingDir) touchDir(b.defaultWorkingDir, 'fixed', b);
    else if (b.workingDir) touchDir(b.workingDir, 'picker', b);
    for (const d of b.oncallDirs) touchDir(d, 'group', b);
  }

  const directories = [...dirMap.values()].sort((a, b) => {
    const minTier = (d: DirMappingEntry) => Math.min(...d.bots.map(x => TIER_ORDER[x.tier]));
    return (minTier(a) - minTier(b)) || a.name.localeCompare(b.name, 'zh-CN');
  });

  return {
    at: now,
    feishuChannelProfile: input.feishuChannelProfile,
    bots,
    directories,
  };
}

function mdCell(s: string): string {
  return oneLine(s).replace(/\|/g, '\\|');
}

/** Render live Markdown tables from bots.json + ~/deck/config.json (single source of truth). */
export function renderBotRosterMarkdown(roster: BotRosterSnapshot, cfg: DeckConfig): string {
  const asst = resolveAssistantSpec(cfg);
  const fd = resolveFeishuDigestSpec(cfg);
  const channel = cfg.notify.larkProfile || roster.feishuChannelProfile || '未配置';
  const asstText = asst ? `${asst.cli}${asst.model ? ` / ${asst.model}` : ''}` : '关闭';
  const fdText = fd ? `${fd.cli}${fd.model ? ` / ${fd.model}` : ''}` : '关闭';

  const botRows = roster.bots.map(b => {
    const dirDesc = b.mode === 'fixed'
      ? `固定 \`${b.defaultWorkingDir}\``
      : `无固定目录（选仓根 \`${b.workingDir || '~/code-work'}\`）`;
    const cliDesc = `\`${b.cliId}\`${b.model ? ` / \`${b.model}\`` : ''}`;
    const roleDesc = `**${mdCell(b.role)}**${b.isFeishuChannel ? '（飞书通道）' : ''}：${mdCell(b.summary)}`;
    return `| **${mdCell(b.name)}** | \`${mdCell(b.appId)}\` | ${cliDesc} | ${roleDesc} | ${dirDesc} |`;
  });

  const dirRows = roster.directories.map(d => {
    const modeLabel = d.mode === 'picker' ? '自动弹选仓卡片' : d.mode === 'fixed' ? '固定默认直进' : '群绑定直进';
    const who = d.bots.map(b => `**${mdCell(b.name)}**`).join('、');
    return `| \`${mdCell(d.path)}\` | ${modeLabel} | ${who} | ${mdCell(d.note || d.bots.map(b => b.role).join(' / '))} |`;
  });

  return [
    '> 本区块由 `deck roster sync` 从 `~/.botmux/bots.json` 与 `~/deck/config.json` 自动生成，请勿手改明细。',
    '',
    '### 机器人台账',
    '| 飞书名称 | App ID | CLI / 模型 | 分工定位 | 目录模式 |',
    '| --- | --- | --- | --- | --- |',
    ...botRows,
    '',
    '### 目录 ↔ 机器人对照',
    '| 目录路径 | 启动方式 | 归属机器人 | 用途说明 |',
    '| --- | --- | --- | --- |',
    ...dirRows,
    '',
    '### 指挥台后台引擎配置（`~/deck/config.json`）',
    `- **代码 / Agent 卡片总结 & 3 行提醒提炼**：\`${asstText}\``,
    `- **飞书消息 AI 归纳**：\`${fdText}\``,
    `- **飞书个人读取 & 私聊提醒通道**：\`${channel}\``,
  ].join('\n');
}

/** Update the auto-synced block inside `targetFile` (or append/create it if markers are absent). */
export function syncBotRosterMarkdown(targetFile: string, roster: BotRosterSnapshot, cfg: DeckConfig): string {
  const block = `${ROSTER_SYNC_START}\n${renderBotRosterMarkdown(roster, cfg)}\n${ROSTER_SYNC_END}`;
  let next: string;
  if (existsSync(targetFile)) {
    const existing = readFileSync(targetFile, 'utf8');
    const startIdx = existing.indexOf(ROSTER_SYNC_START);
    const endIdx = existing.indexOf(ROSTER_SYNC_END);
    if (startIdx >= 0 && endIdx > startIdx) {
      next = existing.slice(0, startIdx) + block + existing.slice(endIdx + ROSTER_SYNC_END.length);
    } else {
      next = `${existing.trimEnd()}\n\n${block}\n`;
    }
  } else {
    next = `${block}\n`;
  }
  writeFileAtomic(targetFile, next);
  return block;
}
