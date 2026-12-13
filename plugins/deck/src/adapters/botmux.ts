import { oneLine, truncate } from '../core/text.js';
import { readBotmuxSessions, readBotWorkingDirs } from '../scan/botmux.js';
import type { BotmuxSessionRaw, Exec, AgentView } from '../types.js';
import type { EntryAdapter } from './types.js';

const FRESH_BOTMUX_MS = 24 * 3_600_000;

/** Keep working sessions and ones with activity in the last 24h. */
export function botmuxSessionVisible(s: BotmuxSessionRaw, t: number): boolean {
  if (s.turn !== 'idle') return true;
  if (s.lastActivityAt === undefined && s.taskAt === undefined) return true; // age unknown: don't hide
  return t - Math.max(s.lastActivityAt ?? 0, s.taskAt ?? 0) <= FRESH_BOTMUX_MS;
}

export function botmuxEntry(exec: Exec, bin?: string, botsJsonPath?: string): EntryAdapter {
  return {
    id: 'botmux', keyPrefix: 'botmux:', label: '飞书', dispatchKinds: [],
    detectContext: env => env.BOTMUX_SESSION_ID,
    intervalMs: 30_000, maxBackoffMs: 300_000, sessionTurns: true,
    capabilities: { scanAgents: bin ? true : undefined, notifyOnTurnDone: false },
    discoveryDirs: botsJsonPath ? () => readBotWorkingDirs(botsJsonPath) : undefined,
    async scanAgents({ now }) {
      const sessions = bin ? await readBotmuxSessions(exec, bin) : [];
      const agents = sessions.filter(s => botmuxSessionVisible(s, now)).map((s): AgentView => ({
        key: 'botmux:' + s.sessionId, source: 'botmux', cli: s.cli ?? 'botmux',
        adopted: s.adopted, adoptedPane: s.adoptedPane, chatId: s.chatId, threadId: s.threadId,
        status: s.turn === 'blocked' || s.turn === 'needs_you' || s.turn === 'working' ? s.turn : 'idle', cwd: s.workingDirectory,
        title: truncate(oneLine(s.taskSummary || ''), 60) || (s.botName ?? 'botmux') + ' 话题',
        feishuUrl: s.threadUrl ?? s.chatUrl, botName: s.botName,
      }));
      return { agents };
    },
  };
}
