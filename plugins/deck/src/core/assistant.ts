// One-shot default assistant prompt runner (agy / claude / codex) for context summaries.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AssistantCli, DeckConfig, Exec } from '../types.js';

export interface ResolvedAssistant {
  cli: Exclude<AssistantCli, 'off'>;
  model?: string;
}

export const DEFAULT_ASSISTANT_MODEL: Record<Exclude<AssistantCli, 'off'>, string | undefined> = {
  agy: 'gemini-4-hydrogen-low',
  claude: undefined,
  codex: undefined,
};

/** Resolve active default assistant CLI and optional model from DeckConfig. Returns undefined when disabled. */
export function resolveAssistantSpec(cfg: DeckConfig): ResolvedAssistant | undefined {
  const cli: AssistantCli = cfg.assistant?.cli ?? 'agy';
  if (cli === 'off') return undefined;
  const legacyModel = cfg.notify?.summaryModel?.trim();
  if (!cfg.assistant && legacyModel === 'off') return undefined;
  const rawModel = cfg.assistant?.model !== undefined
    ? cfg.assistant.model.trim()
    : (cli === 'agy' ? (legacyModel || DEFAULT_ASSISTANT_MODEL.agy) : DEFAULT_ASSISTANT_MODEL[cli]);
  if (rawModel === 'off') return undefined;
  return { cli, ...(rawModel ? { model: rawModel } : {}) };
}

function defaultResolveBin(name: string): string {
  const local = join(homedir(), '.local', 'bin', name);
  return existsSync(local) ? local : name;
}

/** Build the non-interactive CLI invocation for the configured default assistant. */
export function buildAssistantCommand(
  spec: ResolvedAssistant,
  prompt: string,
  resolveBin: (name: string) => string = defaultResolveBin,
): { bin: string; args: string[] } {
  const bin = resolveBin(spec.cli);
  if (spec.cli === 'agy') {
    const args = ['-p', prompt];
    if (spec.model) args.push('--model', spec.model);
    args.push('--disable-slash-commands', '--print-timeout', '25s', '--output-format', 'text');
    return { bin, args };
  }
  if (spec.cli === 'claude') {
    const args = ['-p', prompt, '--no-session-persistence', '--output-format', 'text'];
    if (spec.model) args.push('--model', spec.model);
    return { bin, args };
  }
  // codex
  const args = ['exec', '--skip-git-repo-check', '-s', 'read-only', '-C', '/tmp'];
  if (spec.model) args.push('-m', spec.model);
  args.push(prompt);
  return { bin, args };
}

/** Execute a one-shot prompt via the configured default assistant. Never throws; returns undefined on failure or disabled. */
export async function runAssistantPrompt(
  exec: Exec,
  cfg: DeckConfig,
  prompt: string,
  opts: { resolveBin?: (name: string) => string; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const spec = resolveAssistantSpec(cfg);
  if (!spec) return undefined;
  const { bin, args } = buildAssistantCommand(spec, prompt, opts.resolveBin);
  const res = await exec(bin, args, { cwd: '/tmp', timeoutMs: opts.timeoutMs ?? 30_000 });
  const out = res.stdout.trim();
  return res.code === 0 && out ? out : undefined;
}
