import { spawn } from 'node:child_process';
import type { Exec, ExecOptions, ExecResult } from '../types.js';

const MAX_OUTPUT = 16 * 1024 * 1024;

/** Real process runner. Never throws: spawn errors and timeouts return code -1. */
export function createExec(defaults: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Exec {
  return (cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> =>
    new Promise(resolve => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result: ExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, args, {
          cwd: opts.cwd,
          env: opts.env ? { ...(defaults.env ?? process.env), ...opts.env } : (defaults.env ?? process.env),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({ code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) });
        return;
      }
      const timeoutMs = opts.timeoutMs ?? defaults.timeoutMs ?? 30_000;
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
        finish({ code: -1, stdout, stderr: `${stderr}\ntimeout after ${timeoutMs}ms`.trim() });
      }, timeoutMs);
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8');
      });
      child.on('error', err => finish({ code: -1, stdout, stderr: err.message }));
      child.on('close', code => finish({ code: code ?? -1, stdout, stderr }));
      child.stdin?.on('error', () => {});
      if (opts.input !== undefined) child.stdin?.end(opts.input);
      else child.stdin?.end();
    });
}
