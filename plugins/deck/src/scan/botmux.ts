// botmux session discovery: `botmux observe --active` plus bots.json hints.
import { readFileSync } from 'node:fs';
import type { BotmuxSessionRaw, Exec } from '../types.js';

type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export async function readBotmuxSessions(exec: Exec, botmuxBin: string): Promise<BotmuxSessionRaw[]> {
  const res = await exec(botmuxBin, ['observe', '--active', '--include-task'], { timeoutMs: 15_000 });
  if (res.code !== 0) {
    const reason = (res.stderr || res.stdout).trim().split('\n')[0] || `exit ${res.code}`;
    throw new Error(`botmux observe: ${reason}`);
  }
  let body: Json;
  try {
    body = obj(JSON.parse(res.stdout));
  } catch {
    throw new Error('botmux observe: 输出不是 JSON');
  }
  const out: BotmuxSessionRaw[] = [];
  const daemons = Array.isArray(body.daemons) ? body.daemons : [];
  for (const d of daemons) {
    const sessions = Array.isArray(obj(d).sessions) ? (obj(d).sessions as unknown[]) : [];
    for (const s of sessions) {
      const row = obj(s);
      if (row.closed === true) continue;
      const identity = obj(row.identity);
      const task = obj(row.task);
      const sessionId = str(identity.sessionId);
      if (!sessionId) continue;
      out.push({
        sessionId,
        larkAppId: str(identity.larkAppId) ?? str(obj(d).larkAppId) ?? '',
        botName: str(identity.botName),
        chatId: str(identity.chatId), threadId: str(identity.threadId),
        adoptedPane: str(obj(row.backend).herdrPaneId) ?? str(obj(row.backend).paneId) ?? str(obj(row.backend).sessionName)?.match(/(?:^|:)(w\d+:p[\w-]+)$/)?.[1],
        chatType: str(identity.chatType),
        threadUrl: str(identity.feishuThreadLink),
        chatUrl: str(identity.feishuChatLink),
        cli: str(obj(row.cli).id),
        backendType: str(obj(row.backend).type),
        adopted: obj(row.backend).adopted === true,
        liveness: str(row.liveness),
        turn: obj(row.attention).kind === 'needs_you' || row.turn === 'stalled' ? 'blocked' : str(row.turn),
        closed: false,
        lastActivityAt: num(row.lastActivityAt),
        workingDirectory: str(row.workingDirectory),
        taskSummary: str(task.summary),
        taskKind: str(task.kind),
        taskAt: num(task.at),
      });
    }
  }
  return out;
}

function readBots(botsJsonPath: string): Json[] {
  try {
    const raw = JSON.parse(readFileSync(botsJsonPath, 'utf8')) as unknown;
    const list = Array.isArray(raw) ? raw : obj(raw).bots;
    return Array.isArray(list) ? list.map(obj) : [];
  } catch {
    return [];
  }
}

export interface BotAdoptInfo {
  name: string;
  cli: string;
  workingDir?: string;
}

/** cliId → bot names. Reads only name/cliId; never exposes other fields. */
export function readBotsByCli(botsJsonPath: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const b of readBotAdoptInfos(botsJsonPath)) {
    (out[b.cli] ??= []).push(b.name);
  }
  return out;
}

export function readBotAdoptInfos(botsJsonPath: string): BotAdoptInfo[] {
  const out: BotAdoptInfo[] = [];
  for (const bot of readBots(botsJsonPath)) {
    const cli = str(bot.cliId);
    if (!cli) continue;
    out.push({
      name: str(bot.name) ?? str(bot.botName) ?? cli,
      cli,
      workingDir: str(bot.defaultWorkingDir) ?? str(bot.workingDir),
    });
  }
  return out;
}

const OPS_HINT_RE = /(?:^|[\/\-_])(boss|ops|admin|infra|deploy|sre)(?:$|[\/\-_])/i;

function normDir(p: string | undefined): string {
  return (p ?? '').replace(/^\/data00(?=\/home\/)/, '').replace(/\/+$/, '');
}

/** Rank matching bots for `/adopt`: exact/child dir match first, then dev bots for dev repos and ops bots for ops repos. */
export function rankAdoptBots(
  bots: BotAdoptInfo[],
  cli: string,
  ctx: { cwd?: string; repo?: string; workspace?: string },
): string[] {
  const candidates = bots.filter(b => b.cli === cli);
  if (candidates.length <= 1) return candidates.map(b => b.name);
  const targetDirs = [normDir(ctx.cwd), normDir(ctx.repo)].filter(Boolean);
  const targetIsOps = [ctx.cwd, ctx.repo, ctx.workspace].some(v => v && OPS_HINT_RE.test(v));
  const scored = candidates.map((b, idx) => {
    let score = 0;
    const bDir = normDir(b.workingDir);
    if (bDir) {
      if (targetDirs.some(t => t === bDir || t.startsWith(`${bDir}/`) || bDir.startsWith(`${t}/`))) {
        score += 100;
      }
    }
    const botIsOps = OPS_HINT_RE.test(b.name) || (bDir ? OPS_HINT_RE.test(bDir) : false);
    if (botIsOps) score += targetIsOps ? 50 : -20;
    return { name: b.name, score, idx };
  });
  scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  return scored.map(s => s.name);
}

export function readBotWorkingDirs(botsJsonPath: string): string[] {
  const dirs = new Set<string>();
  for (const bot of readBots(botsJsonPath)) {
    for (const d of [str(bot.defaultWorkingDir), str(bot.workingDir)]) if (d) dirs.add(d);
  }
  return [...dirs];
}
