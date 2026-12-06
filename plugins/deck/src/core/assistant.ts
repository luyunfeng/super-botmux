// One-shot assistant prompt runner (doubao / agy / claude / codex) for context summaries and Feishu digests.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AssistantCli, AssistantEffort, DeckConfig, Exec } from '../types.js';

export interface ResolvedAssistant {
  cli: Exclude<AssistantCli, 'off'>;
  model?: string;
  effort?: AssistantEffort;
}

export const DEFAULT_ASSISTANT_MODEL: Record<Exclude<AssistantCli, 'off'>, string | undefined> = {
  doubao: '5',
  agy: 'gemini-4-hydrogen-low',
  claude: undefined,
  codex: undefined,
};

export const DEFAULT_ASSISTANT_EFFORT: AssistantEffort = 'high';

export function formatAssistantLabel(spec: ResolvedAssistant | undefined): string {
  if (!spec) return '关闭';
  const base = spec.model ? `${spec.cli} · ${spec.model}` : spec.cli;
  return spec.cli === 'doubao' && spec.effort ? `${base} (${spec.effort})` : base;
}

/** Resolve active default assistant CLI, model, and effort from DeckConfig. Defaults to Doubao 2.1 Pro (high). */
export function resolveAssistantSpec(cfg: DeckConfig): ResolvedAssistant | undefined {
  const cli: AssistantCli = cfg.assistant?.cli ?? 'doubao';
  if (cli === 'off') return undefined;
  const legacyModel = cfg.notify?.summaryModel?.trim();
  if (!cfg.assistant && legacyModel === 'off') return undefined;
  const rawModel = cfg.assistant?.model !== undefined
    ? cfg.assistant.model.trim()
    : (cli === 'agy' ? (legacyModel || DEFAULT_ASSISTANT_MODEL.agy) : DEFAULT_ASSISTANT_MODEL[cli]);
  if (rawModel === 'off') return undefined;
  const effort: AssistantEffort | undefined = cli === 'doubao'
    ? (cfg.assistant?.effort ?? DEFAULT_ASSISTANT_EFFORT)
    : cfg.assistant?.effort;
  return {
    cli,
    ...(rawModel ? { model: rawModel } : {}),
    ...(effort ? { effort } : {}),
  };
}

/** Resolve dedicated assistant for Feishu personal digest & storyline (defaults to Doubao 2.1 Pro / high). */
export function resolveFeishuDigestSpec(cfg: DeckConfig): ResolvedAssistant | undefined {
  const cli: AssistantCli = cfg.feishuDigest?.cli ?? 'doubao';
  if (cli === 'off') return undefined;
  const rawModel = cfg.feishuDigest?.model !== undefined
    ? cfg.feishuDigest.model.trim()
    : DEFAULT_ASSISTANT_MODEL[cli];
  if (rawModel === 'off') return undefined;
  const effort: AssistantEffort | undefined = cli === 'doubao'
    ? (cfg.feishuDigest?.effort ?? DEFAULT_ASSISTANT_EFFORT)
    : cfg.feishuDigest?.effort;
  return {
    cli,
    ...(rawModel ? { model: rawModel } : {}),
    ...(effort ? { effort } : {}),
  };
}

function defaultResolveBin(name: string): string {
  const local = join(homedir(), '.local', 'bin', name);
  return existsSync(local) ? local : name;
}

/** Build the non-interactive CLI invocation for an assistant spec. */
export function buildAssistantCommand(
  spec: ResolvedAssistant,
  prompt: string,
  resolveBin: (name: string) => string = defaultResolveBin,
): { bin: string; args: string[]; env?: Record<string, string>; input?: string } {
  const bin = resolveBin(spec.cli);
  if (spec.cli === 'agy') {
    const args = ['-p', prompt];
    if (spec.model) args.push('--model', spec.model);
    args.push('--disable-slash-commands', '--print-timeout', '25s', '--output-format', 'text');
    return { bin, args };
  }
  if (spec.cli === 'doubao') {
    const args = ['-p', '-'];
    if (spec.model) args.push('--model', spec.model);
    args.push('--effort', spec.effort ?? DEFAULT_ASSISTANT_EFFORT, '-C', '/tmp');
    return { bin, args, env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' }, input: prompt };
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

/** Clean CLI-specific preamble lines (e.g. doubao's leading `{"type":"session",...}` JSON line). */
export function cleanAssistantOutput(cli: Exclude<AssistantCli, 'off'>, raw: string): string {
  let out = raw.trim();
  if (cli === 'doubao') {
    const lines = out.split(/\r?\n/);
    while (lines.length && /^\s*\{"type"\s*:\s*"session"/.test(lines[0])) {
      lines.shift();
    }
    out = lines.join('\n').trim();
  }
  return out;
}

async function runSpec(
  exec: Exec,
  spec: ResolvedAssistant | undefined,
  prompt: string,
  opts: { resolveBin?: (name: string) => string; timeoutMs?: number } = {},
): Promise<string | undefined> {
  if (!spec) return undefined;
  const { bin, args, env, input } = buildAssistantCommand(spec, prompt, opts.resolveBin);
  const defaultTimeout = spec.cli === 'doubao' && spec.effort === 'high' ? 90_000 : 45_000;
  const res = await exec(bin, args, {
    cwd: '/tmp',
    timeoutMs: opts.timeoutMs ?? defaultTimeout,
    ...(env ? { env } : {}),
    ...(input !== undefined ? { input } : {}),
  });
  const out = cleanAssistantOutput(spec.cli, res.stdout);
  if (res.code !== 0 || !out) {
    console.error(`[deck] assistant(${spec.cli}) failed: code=${res.code} outLen=${out.length} err=${res.stderr.trim().slice(0, 140)}`);
    return undefined;
  }
  return out;
}

/** Execute a one-shot prompt via the configured default assistant. Never throws; returns undefined on failure or disabled. */
export async function runAssistantPrompt(
  exec: Exec,
  cfg: DeckConfig,
  prompt: string,
  opts: { resolveBin?: (name: string) => string; timeoutMs?: number } = {},
): Promise<string | undefined> {
  return runSpec(exec, resolveAssistantSpec(cfg), prompt, opts);
}

/** Execute a one-shot prompt via the dedicated Feishu digest assistant (defaults to Doubao 2.1 Pro / high). */
export async function runFeishuDigestPrompt(
  exec: Exec,
  cfg: DeckConfig,
  prompt: string,
  opts: { resolveBin?: (name: string) => string; timeoutMs?: number } = {},
): Promise<string | undefined> {
  return runSpec(exec, resolveFeishuDigestSpec(cfg), prompt, { timeoutMs: 120_000, ...opts });
}
