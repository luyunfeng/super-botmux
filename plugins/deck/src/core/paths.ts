// Filesystem locations and the one atomic-write helper everyone reuses.
import { closeSync, openSync, statSync, unlinkSync, realpathSync, chmodSync, mkdirSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { normalize, basename, dirname, join } from 'node:path';

export function canonicalPath(path: string): string {
  if (!path) return path;
  try { return realpathSync(path); }
  catch { return normalize(path).replace(/\/+$/, '') || '/'; }
}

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

const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const LOCK_STEP_MS = 15;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withFileLock<T>(lock: string, fn: () => T): T {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch { /* lock vanished: retry */ }
      if (Date.now() >= deadline) throw new Error(`文件 ${lock} 正被另一个进程写入，请稍后重试。`);
      sleepSync(LOCK_STEP_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}
