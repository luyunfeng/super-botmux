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
        chatId: str(identity.chatId),
        chatType: str(identity.chatType),
        threadUrl: str(identity.feishuThreadLink),
        chatUrl: str(identity.feishuChatLink),
        cli: str(obj(row.cli).id),
        backendType: str(obj(row.backend).type),
        adopted: obj(row.backend).adopted === true,
        liveness: str(row.liveness),
        turn: str(row.turn),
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

/** cliId → bot names. Reads only name/cliId; never exposes other fields. */
export function readBotsByCli(botsJsonPath: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const bot of readBots(botsJsonPath)) {
    const cli = str(bot.cliId);
    if (!cli) continue;
    (out[cli] ??= []).push(str(bot.name) ?? str(bot.botName) ?? cli);
  }
  return out;
}

export function readBotWorkingDirs(botsJsonPath: string): string[] {
  const dirs = new Set<string>();
  for (const bot of readBots(botsJsonPath)) {
    for (const d of [str(bot.defaultWorkingDir), str(bot.workingDir)]) if (d) dirs.add(d);
  }
  return [...dirs];
}
