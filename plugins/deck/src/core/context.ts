import { canonicalPath } from './paths.js';
// Who is calling: cwd, git repo/branch, agent identity, and the card they belong to.
import { createServiceRegistry, type EntryRegistry } from '../adapters/registry.js';
import { resolveMainRepo } from '../scan/git.js';
import { basename } from 'node:path';
import type { AgentContext, Card, Exec } from '../types.js';
import { cardIdFromText } from './ids.js';

export interface DetectInput {
  registry?: EntryRegistry;
  entries?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  exec: Exec;
}

function detectCli(env: NodeJS.ProcessEnv): string | undefined {
  if (env.DECK_AGENT_CLI) return env.DECK_AGENT_CLI;
  if (env.CLAUDECODE === '1') return 'claude';
  if (env.CODEX_SANDBOX || env.CODEX_MANAGED_BY_NPM) return 'codex';
  return undefined;
}

export async function detectContext({ cwd, env, exec, registry, entries }: DetectInput): Promise<AgentContext> {
  cwd = canonicalPath(cwd);
  const top = await exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel']);
  const repo = top.code === 0 && top.stdout.trim() ? resolveMainRepo(top.stdout.trim()) : undefined;
  let branch: string | undefined;
  let defaultBranch: string | undefined;
  if (repo) {
    const b = await exec('git', ['-C', cwd, 'branch', '--show-current']);
    branch = b.code === 0 && b.stdout.trim() ? b.stdout.trim() : undefined;
    const head = await exec('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'origin/HEAD']);
    const remote = head.code === 0 ? head.stdout.trim().replace(/^origin\//, '') : '';
    defaultBranch = remote && remote !== 'HEAD' ? remote : branch === 'main' || branch === 'master' ? branch : undefined;
  }
  const agent = (registry ?? createServiceRegistry(exec, undefined, undefined, entries)).detectContext(env);
  const cli = detectCli(env);
  const isAgent =
    env.DECK_ACTOR === 'user' ? false : Boolean(agent || env.CLAUDECODE || env.DECK_AGENT_CLI);
  const agentLabel = `${cli ?? 'agent'} · ${basename(repo ?? cwd)}${branch ? '@' + branch : ''}`;
  return { cwd, repo, branch, defaultBranch, agent, agentLabel, cli, isAgent };
}

const closed = (c: Card) => c.status === 'done' || c.status === 'dropped';

/** Pick the card that best matches the caller: bound agent, then repo+branch, then card id in branch. */
export function findCardForContext(cards: Card[], ctx: AgentContext): Card | undefined {
  const pick = (list: Card[]) => list.find(c => !closed(c)) ?? list[0];
  if (ctx.agent) {
    const hit = pick(cards.filter(c => c.agents.includes(ctx.agent!)));
    if (hit) return hit;
  }
  if (ctx.repo && ctx.branch && ctx.branch !== ctx.defaultBranch) {
    const hit = pick(cards.filter(c => c.repo && canonicalPath(c.repo) === canonicalPath(ctx.repo!) && c.branch === ctx.branch));
    if (hit) return hit;
  }
  const id = cardIdFromText(ctx.branch);
  return id ? cards.find(c => c.id === id) : undefined;
}
