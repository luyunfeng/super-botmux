import type { AgentView, EntryItem, Attention } from '../types.js';

export interface ScanContext {
  now: number;
}
export interface EntryScan {
  agents: AgentView[];
  localDirs?: string[];
}
export const DEFAULT_DISPATCH_KINDS = ['claude', 'codex', 'agy', 'gemini', 'opencode'];

export interface EntryAdapter {
  label: string;
  keyPrefix: string;
  dispatchKinds: readonly string[];
  detectContext?(env: NodeJS.ProcessEnv): string | undefined;
  scanAttention?(ctx: ScanContext): Promise<Attention[]>;
  id: string;
  intervalMs: number;
  maxBackoffMs: number;
  capabilities: {
    scanAgents?: true; scanItems?: true; readScreen?: true; sendReply?: true;
    sendKeys?: true; focus?: true; rename?: true; dispatch?: true; notifyOnTurnDone: boolean;
  };
  sessionTurns?: boolean;
  scanAgents?(ctx: ScanContext): Promise<EntryScan>;
  itemsIntervalMs?: number;
  discoveryDirs?(): string[];
  scanItems?(): Promise<EntryItem[]>;
  eventExcerpt?(agent: AgentView): Promise<string | undefined>;
  isOffline?(err: unknown): boolean;
  address?(agent: AgentView): string | undefined;
  readScreen?(address: string, lines: number): Promise<string>;
  sendReply?(address: string, text: string): Promise<void>;
  sendKeys?(address: string, keys: string[]): Promise<void>;
  focus?(address: string): Promise<void>;
  rename?(agent: AgentView, title: string): Promise<boolean>;
  prepareName?(base: string): Promise<string>;
  createWorktree?(repo: string, name: string, branch: string): Promise<{ path: string; branch: string }>;
  dispatch?(args: {repo: string; cwd: string; kind: string; prompt: string; name: string; label: string}): Promise<string | undefined>;
}
