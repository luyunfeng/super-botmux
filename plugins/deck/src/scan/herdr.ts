// Thin wrapper over the `herdr` CLI. Reads are cheap; write methods are only
// called from explicit user actions.
import type {
  AgentStatus,
  Exec,
  ExecResult,
  HerdrAgentRaw,
  HerdrClient,
  HerdrTabRaw,
  HerdrWorkspaceRaw,
} from '../types.js';

const STATUSES: readonly AgentStatus[] = ['working', 'blocked', 'idle', 'done', 'unknown', 'exited'];

type Json = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function parseJson(text: string): Json | undefined {
  const t = text.trim();
  if (!t.startsWith('{')) return undefined;
  try {
    const v = JSON.parse(t);
    return v && typeof v === 'object' ? (v as Json) : undefined;
  } catch {
    return undefined;
  }
}

function errorMessage(res: ExecResult): string | undefined {
  const body = parseJson(res.stdout) ?? parseJson(res.stderr);
  const err = body?.error as Json | undefined;
  if (err) return str(err.message) ?? str(err.code) ?? 'error';
  if (res.code !== 0) {
    const text = (res.stderr || res.stdout).trim().split('\n')[0];
    return text || `exit ${res.code}`;
  }
  return undefined;
}

function toAgent(a: Json): HerdrAgentRaw | undefined {
  const paneId = str(a.pane_id);
  if (!paneId) return undefined;
  const status = STATUSES.includes(a.agent_status as AgentStatus) ? (a.agent_status as AgentStatus) : 'unknown';
  return {
    paneId,
    tabId: str(a.tab_id) ?? '',
    workspaceId: str(a.workspace_id) ?? '',
    kind: str(a.agent) ?? 'unknown',
    name: str(a.name),
    status,
    cwd: str(a.foreground_cwd) ?? str(a.cwd),
    title: str(a.terminal_title_stripped),
    focused: a.focused === true,
    stateSeq: typeof a.state_change_seq === 'number' && Number.isFinite(a.state_change_seq) ? a.state_change_seq : undefined,
  };
}

/** Deck key names → Herdr logical key names. Unknown names pass through. */
const KEY_MAP: Record<string, string> = {
  Enter: 'enter',
  Escape: 'esc',
  Tab: 'tab',
  Up: 'up',
  Down: 'down',
  Left: 'left',
  Right: 'right',
  Space: 'space',
  BSpace: 'backspace',
  'C-c': 'ctrl+c',
};

export function createHerdrClient(exec: Exec, opts: { bin?: string; timeoutMs?: number } = {}): HerdrClient {
  const bin = opts.bin ?? 'herdr';
  const timeoutMs = opts.timeoutMs ?? 8_000;

  async function run(label: string, args: string[], timeout = timeoutMs): Promise<ExecResult> {
    const res = await exec(bin, args, { timeoutMs: timeout });
    const msg = errorMessage(res);
    if (msg) throw new Error(`herdr ${label}: ${msg}`);
    return res;
  }

  async function runJson(label: string, args: string[], timeout?: number): Promise<Json> {
    const res = await run(label, args, timeout);
    const body = parseJson(res.stdout);
    if (!body) throw new Error(`herdr ${label}: 输出不是 JSON`);
    return (body.result as Json | undefined) ?? {};
  }

  const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

  return {
    async available() {
      const res = await exec(bin, ['workspace', 'list'], { timeoutMs: 3_000 });
      return res.code === 0 && !errorMessage(res);
    },
    async listAgents() {
      const result = await runJson('agent list', ['agent', 'list']);
      return list(result.agents).map(toAgent).filter((a): a is HerdrAgentRaw => !!a);
    },
    async listWorkspaces() {
      const result = await runJson('workspace list', ['workspace', 'list']);
      const out: HerdrWorkspaceRaw[] = [];
      for (const w of list(result.workspaces)) {
        const id = str(w.workspace_id);
        if (id) out.push({ id, label: str(w.label) ?? id });
      }
      return out;
    },
    async listTabs(workspaceId) {
      const args = ['tab', 'list', ...(workspaceId ? ['--workspace', workspaceId] : [])];
      const result = await runJson('tab list', args);
      const out: HerdrTabRaw[] = [];
      for (const t of list(result.tabs)) {
        const id = str(t.tab_id);
        const paneCount = typeof t.pane_count === 'number' && Number.isFinite(t.pane_count) ? t.pane_count : undefined;
        if (id) out.push({ id, workspaceId: str(t.workspace_id) ?? workspaceId ?? '', label: str(t.label) ?? id, ...(paneCount !== undefined ? { paneCount } : {}) });
      }
      return out;
    },
    async readScreen(paneId, lines = 40) {
      const read = (source: string) => run('agent read', ['agent', 'read', paneId, '--source', source, '--lines', String(lines)]);
      try {
        return (await read('recent')).stdout;
      } catch (err) {
        // Herdr refuses `recent` history for a working agent (agent_not_idle); the visible screen still works.
        try {
          return (await read('visible')).stdout;
        } catch {
          throw err;
        }
      }
    },
    async prompt(target, text) {
      // Herdr parses a leading `--xxx` as an option; one space keeps it text.
      await run('agent prompt', ['agent', 'prompt', target, text.startsWith('--') ? ` ${text}` : text]);
    },
    async sendKeys(target, keys) {
      await run('agent send-keys', ['agent', 'send-keys', target, ...keys.map(k => KEY_MAP[k] ?? k)]);
    },
    async focus(target) {
      await run('agent focus', ['agent', 'focus', target]);
    },
    async renameAgent(target, name) {
      await run('agent rename', ['agent', 'rename', target, name]);
    },
    async renamePane(paneId, label) {
      await run('pane rename', ['pane', 'rename', paneId, label]);
    },
    async renameTab(tabId, label) {
      await run('tab rename', ['tab', 'rename', tabId, label]);
    },
    async createTab({ workspaceId, cwd, label }) {
      const args = ['tab', 'create', ...(workspaceId ? ['--workspace', workspaceId] : []), '--cwd', cwd];
      if (label) args.push('--label', label);
      args.push('--no-focus');
      const result = await runJson('tab create', args);
      const tab = result.tab as Json | string | undefined;
      const pane = result.root_pane as Json | string | undefined;
      const tabId = typeof tab === 'string' ? tab : str(tab?.tab_id);
      const paneId = typeof pane === 'string' ? pane : str(pane?.pane_id);
      if (!tabId || !paneId) throw new Error('herdr tab create: 返回里缺少 tab 或 pane 编号');
      return { tabId, paneId };
    },
    async closeTab(tabId) {
      await run('tab close', ['tab', 'close', tabId]);
    },
    async startAgent({ name, kind, paneId, timeoutMs: startTimeout = 30_000 }) {
      await run(
        'agent start',
        ['agent', 'start', name, '--kind', kind, '--pane', paneId, '--timeout', String(startTimeout)],
        startTimeout + 5_000,
      );
    },
  };
}

// ─── Screen cleaning ────────────────────────────────────────────────────────

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const CHROME_ONLY = /^[\s─-╿▀-▟⠀-⣿]*$/;
const BARE_PROMPT = /^[❯>›]\s*$/;
const CHROME_TEXT = [
  /bypass permissions/i,
  /\? for shortcuts/i,
  /esc to interrupt/i,
  /shift\+tab/i,
  /\b\d+(\.\d+)?k?\s*tokens?\b/i,
  /context (left|used)|\d+% (context|left)/i,
];

function isChrome(line: string): boolean {
  const t = line.trim();
  const inner = t.replace(/^│\s*|\s*│$/g, '');
  if (CHROME_ONLY.test(t) || BARE_PROMPT.test(t) || BARE_PROMPT.test(inner)) return true;
  return CHROME_TEXT.some(re => re.test(t));
}

/** Strip ANSI and TUI chrome; keep the last 12 meaningful lines, at most 1200 chars. */
export function cleanScreen(text: string): string {
  const lines = text
    .replace(ANSI, '')
    .replace(/\r/g, '')
    .split('\n')
    .map(l => l.replace(/\s+$/, ''))
    .filter(l => !isChrome(l));
  const out: string[] = [];
  for (const l of lines) {
    if (!l.trim() && (out.length === 0 || !out[out.length - 1].trim())) continue;
    out.push(l);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  let result = out.slice(-12).join('\n');
  if (result.length > 1200) result = result.slice(result.length - 1200);
  return result;
}
