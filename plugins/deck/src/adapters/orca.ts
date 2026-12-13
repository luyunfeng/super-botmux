import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from '../types.js';
import { createOrcaClient } from '../scan/orca.js';
import type { OrcaClient } from '../types.js';
import { DEFAULT_DISPATCH_KINDS, type EntryAdapter } from './types.js';

export function orcaEntry(client: OrcaClient): EntryAdapter {
  return {
    id: 'orca', keyPrefix: 'orca:', label: 'Orca', dispatchKinds: DEFAULT_DISPATCH_KINDS,
    detectContext: env => env.ORCA_AGENT_SESSION_ID?.replace(/^orca_session_id:/, ''),
    intervalMs: 20_000, itemsIntervalMs: 60_000, maxBackoffMs: 300_000,
    capabilities: { scanAgents: true, scanItems: true, readScreen: true, sendReply: true, dispatch: true, notifyOnTurnDone: false },
    scanAgents: () => client.scanWorkspaces(), scanItems: () => client.listItems(),
    readScreen: (address, lines) => client.readScreen(address, lines),
    sendReply: (address, text) => client.prompt(address, text),
    createWorktree: (repo, name, branch) => client.createWorktree(repo, name, branch),
    dispatch: ({ cwd, kind, prompt }) => client.launch(cwd, kind, prompt),
  };
}

export function localOrcaClient(exec: Exec) {
  const local = join(homedir(), '.orca', 'cli', 'bin', 'orca');
  return createOrcaClient(exec, existsSync(local) ? local : 'orca');
}
