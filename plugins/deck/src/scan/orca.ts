import { createHash } from 'node:crypto';
import type { AgentStatus, AgentView, Exec, OrcaClient, OrcaItem } from '../types.js';
import { oneLine, truncate } from '../core/text.js';

interface OrcaAgentRow {
  address?: string;
  orcaSessionId?: string;
  paneKey?: string;
  parentPaneKey?: string;
  parentSessionId?: string;
  updatedAt?: number;
  itemId?: string;
  agentType?: string;
  taskTitle?: string;
  conversationName?: string;
  displayName?: string;
  state?: string;
  agentWait?: { reason?: string } | null;
  programStatus?: { state?: string; kind?: string } | null;
  prompt?: string;
  lastAssistantMessage?: string;
  stateStartedAt?: number;
}

interface Workspace {
  path: string;
  branch?: string;
  bot?: string;
  displayName?: string;
  hostId?: string;
  agents?: OrcaAgentRow[];
  linkedItems?: Array<{ uid?: string; itemId?: string }>;
}

function status(raw?: string): AgentStatus {
  switch (raw) {
    case 'waiting': case 'needs-you': case 'needs_you': case 'waiting_for_input': return 'needs_you';
    case 'blocked': return 'blocked';
    case 'working': case 'idle': case 'done': case 'exited': return raw;
    default: return 'unknown';
  }
}

const excerpt = (text?: string) => text ? truncate(oneLine(text), 300) : undefined;

function parseOrcaAgents(rows: Workspace[]): AgentView[] {
  const views = new Map<string, AgentView>();
  for (const w of rows) {
    const byPane = new Map(w.agents?.map(a => [a.paneKey, a.orcaSessionId || a.address || a.paneKey]));
    for (const a of w.agents ?? []) {
      const id = a.orcaSessionId || a.address || a.paneKey;
      if (!id) continue;
      const key = 'orca:' + id.replace(/^orca_session_id:/, '');
      const program = a.programStatus;
      const blocked = a.agentWait || (program?.state === 'blocked' &&
        (a.state === 'working' || (a.state === 'done' && program.kind === 'auth')));
      const lastAsked = excerpt(a.prompt);
      const lastSaid = excerpt(a.lastAssistantMessage);
      const parent = a.parentSessionId || (a.parentPaneKey && (byPane.get(a.parentPaneKey) || a.parentPaneKey));
      const updatedAt = Number(a.updatedAt) || undefined;
      const responseHash = a.lastAssistantMessage ? createHash('sha256').update(a.lastAssistantMessage).digest('hex').slice(0, 20) : undefined;
      views.set(key, {
        parentKey: parent ? 'orca:' + parent.replace(/^orca_session_id:/, '') : undefined,
        itemId: a.itemId ?? (w.linkedItems?.length === 1 ? w.linkedItems[0].uid ?? w.linkedItems[0].itemId : undefined),
        updatedAt, responseHash,
        decision: !parent && /✅/.test(a.lastAssistantMessage || '') && /决策|拍板|请选择|待确认|需要你/.test(a.lastAssistantMessage || '') && !/无需决策\s*$/.test(a.lastAssistantMessage || ''),
        key, source: 'orca', cli: a.agentType || 'agent', name: a.displayName || undefined,
        paneId: a.address || undefined, workspace: w.displayName, branch: w.branch || undefined,
        cwd: w.path, hostId: w.hostId, botName: w.bot || undefined,
        status: blocked ? 'blocked' : status(a.state), statusSince: a.stateStartedAt, lastAsked, lastSaid,
        title: excerpt(a.taskTitle || a.conversationName) || lastAsked || lastSaid || a.agentType || 'Orca',
      });
    }
  }
  for (const v of views.values()) {
    if (!v.parentKey || !['done', 'exited'].includes(v.status)) continue;
    const parent = views.get(v.parentKey);
    if (parent) parent.workerCount = (parent.workerCount ?? 0) + 1;
  }
  return [...views.values()];
}

export function createOrcaClient(exec: Exec, bin = 'orca'): OrcaClient {
  async function run<T>(args: string[], timeoutMs = 15_000): Promise<T> {
    const r = await exec(bin, [...args, '--json'], { timeoutMs });
    let body;
    try { body = JSON.parse(r.stdout); } catch { throw new Error(r.stderr.trim() || 'Orca 返回的 JSON 无效'); }
    if (r.code !== 0 || !body?.ok || !body.result) {
      throw new Error(body?.error?.message || r.stderr.trim() || 'Orca 未返回结果');
    }
    return body.result;
  }
  return {
    async scanWorkspaces() {
      const args = ['worktree', 'ps', '--agent-wait', '--limit'];
      type Page = { worktrees: Workspace[]; truncated?: boolean };
      let page = await run<Page>([...args, '250']);
      if (page.truncated) page = await run<Page>([...args, '10000']);
      if (page.truncated) throw new Error('Orca 工作区列表不完整');
      const localDirs = page.worktrees.filter(w => !w.hostId || w.hostId === 'local').map(w => w.path);
      return { agents: parseOrcaAgents(page.worktrees), localDirs };
    },
    async listItems() {
      const { bots } = await run<{ bots: Array<{name: string; on?: string; onClient?: string}> }>(['bot', 'list']);
      const pages = await Promise.all(bots.filter(b => !b.on && !b.onClient).map(async bot => {
        const items: OrcaItem[] = [];
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page: {items: Array<{uid: string; title: string; status: string}>; nextCursor?: string} =
            await run(['bot', 'item', 'list', '--bot', bot.name, '--all', '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])]);
          for (const i of page.items) items.push({ id: i.uid, title: i.title, status: i.status, bot: bot.name });
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw new Error('Orca 分页游标重复');
          if (cursor) seen.add(cursor);
        } while (cursor);
        return items;
      }));
      return pages.flat();
    },
    async readScreen(target, lines = 40) {
      if (target.startsWith('term_')) {
        const {terminal} = await run<{terminal: {tail: string[]}}>(['terminal', 'read', '--terminal', target, '--screen', '--limit', String(lines)]);
        return terminal.tail.join('\n');
      }
      const {entries} = await run<{entries: Array<{role?: string; text?: string}>}>(['agent', 'read', target, '--limit', String(Math.min(100, lines))]);
      return entries.filter(e => e.text).map(e => (e.role || '') + ' ' + e.text).join('\n').split('\n').slice(-lines).join('\n');
    },
    async prompt(target, text) {
      const args = target.startsWith('term_')
        ? ['terminal', 'send', '--terminal', target, '--text', text, '--enter']
        : ['agent', 'send', '--id', target, '--text', text];
      await run(args);
    },
    async createWorktree(repo, name, branch) {
      const result = await run<{worktree: { path: string; branch: string }}>([
        'worktree', 'create', '--repo', 'path:' + repo, '--name', name, '--branch', branch, '--no-parent',
      ], 180_000);
      if (!result.worktree?.path || !result.worktree.branch) throw new Error('请在 Orca 确认新工作树的目录和分支');
      return result.worktree;
    },
    async launch(cwd, kind, prompt) {
      const {outcome, prompt: receipt} = await run<{outcome?: {sessionId?: string; handle?: string}; prompt?: {outcome?: string}}>([
        'agent', 'launch', '--worktree', 'path:' + cwd, '--agent', kind === 'agy' ? 'antigravity' : kind, '--prompt', prompt,
      ], 180_000);
      if (receipt && !['journaled', 'handed-to-terminal'].includes(receipt.outcome || '')) {
        throw new Error('Orca 已启动会话，任务交付状态为 ' + receipt.outcome + '，请查看会话后再操作');
      }
      const handle = outcome?.handle;
      if (handle?.startsWith('term_')) {
        const scan = await this.scanWorkspaces().catch(() => undefined);
        return scan?.agents.find(v => v.paneId === handle)?.key.slice(5);
      }
      return (handle?.startsWith('orca_session_id:') ? handle : outcome?.sessionId)?.replace(/^orca_session_id:/, '');
    },
  };
}
