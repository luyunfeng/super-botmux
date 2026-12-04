// Filesystem locations and the one atomic-write helper everyone reuses.
import { chmodSync, mkdirSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export function resolveDeckHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DECK_HOME || join(homedir(), 'deck');
}

export function resolvePluginHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BOTMUX_PLUGIN_HOME || join(homedir(), '.botmux', 'plugins', 'deck');
}

export function webTokenPath(pluginHome: string): string {
  return join(pluginHome, 'private', 'web-token');
}

export function ensureDeckDirs(home: string): void {
  for (const dir of ['cards', 'journal', 'recaps', 'state']) {
    mkdirSync(join(home, dir), { recursive: true });
  }
}

let counter = 0;

/** Write to a temp file in the same directory, then rename over the target. */
export function writeFileAtomic(path: string, text: string, mode?: number): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${Date.now().toString(36)}.${counter++}.tmp`);
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}
