// Minimal MCP stdio server (newline-delimited JSON-RPC 2.0), no SDK.
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Actor, AgentContext, CardKind, CardStatus, Exec, Store } from '../types.js';
import { CARD_KINDS, CARD_STATUSES, STATUS_LABEL } from '../types.js';
import { loadConfig } from '../core/config.js';
import { detectContext, findCardForContext } from '../core/context.js';
import { createExec } from '../core/exec.js';
import { resolveDeckHome } from '../core/paths.js';
import { createStore } from '../core/store.js';
import { inferTags } from '../core/text.js';
import { shortStamp } from '../core/time.js';
import { loadDocMemory, queryDocMemory } from '../core/doc-memory.js';

export interface McpDeps {
  store: Store;
  exec: Exec;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<string>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

class ToolError extends Error {}

function props(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export function createMcpHandler(deps: McpDeps) {
  const { store, exec, env } = deps;

  const context = (args: Record<string, unknown>): Promise<AgentContext> =>
    detectContext({ entries: loadConfig(store.home).entries, cwd: str(args.cwd) ?? deps.cwd, env, exec });

  const actor = (ctx: AgentContext): Actor => ({
    source: 'agent',
    agent: ctx.agent,
    agentLabel: ctx.agentLabel,
  });

  const cardFor = (ctx: AgentContext, raw: unknown) => {
    const id = str(raw);
    if (!id) return findCardForContext(store.listCards(), ctx);
    const card = store.getCard(id);
    if (!card) throw new ToolError(`找不到卡片：${id}`);
    return card;
  };

  const tools: Tool[] = [
    {
      name: 'deck_context',
      description: '查看当前目录对应的指挥台卡片和最近流水。开工前先调用。',
      inputSchema: props({ cwd: { type: 'string', description: '工作目录，默认当前目录' } }),
      async run(args) {
        const ctx = await context(args);
        const card = findCardForContext(store.listCards(), ctx);
        const tz = loadConfig(store.home).timezone;
        const events = store.queryEvents({ limit: 10, ...(card ? { card: card.id } : ctx.repo ? { repo: ctx.repo } : {}) });
        const lines = [
          `仓库：${ctx.repo ?? '无'}`,
          `分支：${ctx.branch ?? '无'}`,
          card ? `卡片：${card.id} [${STATUS_LABEL[card.status]}] ${card.title}` : '卡片：没有对应卡片。可用 deck_add 新建。',
        ];
        if (events.length) lines.push('最近流水：', ...events.map(e => `  ${shortStamp(e.ts, tz)} ${e.kind} ${e.text}`));
        return lines.join('\n');
      },
    },
    {
      name: 'deck_log',
      description: '记录一件做完的事（修复、功能、决定）。一句话，写清做了什么。',
      inputSchema: props({
        text: { type: 'string', description: '做了什么' },
        card: { type: 'string', description: '卡片号，如 T-42；省略则按分支匹配' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签，如 fix、feat' },
        cwd: { type: 'string' },
      }, ['text']),
      async run(args) {
        const text = str(args.text);
        if (!text) throw new ToolError('缺少 text。');
        const ctx = await context(args);
        const card = cardFor(ctx, args.card);
        const given = Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === 'string') : [];
        const event = store.appendEvent({
          kind: 'report',
          ...actor(ctx),
          card: card?.id,
          repo: ctx.repo,
          branch: ctx.branch,
          text,
          tags: given.length ? given.map(t => t.toLowerCase()) : inferTags(text),
        });
        return `已记录${card ? `（${card.id}）` : ''}：${event.text}`;
      },
    },
    {
      name: 'deck_ask',
      description: '向用户提一个需要拍板的问题。用户会在指挥台的「需要你」里看到。',
      inputSchema: props({
        question: { type: 'string' },
        card: { type: 'string' },
        cwd: { type: 'string' },
      }, ['question']),
      async run(args) {
        const text = str(args.question);
        if (!text) throw new ToolError('缺少 question。');
        const ctx = await context(args);
        const card = cardFor(ctx, args.card);
        store.appendEvent({
          kind: 'question',
          ...actor(ctx),
          card: card?.id,
          repo: ctx.repo,
          branch: ctx.branch,
          text,
          tags: ['question'],
        });
        return '已提问，等用户回应。';
      },
    },
    {
      name: 'deck_add',
      description: '新建一张卡片。没有对应卡片时才建，不要重复建。',
      inputSchema: props({
        title: { type: 'string' },
        kind: { type: 'string', enum: [...CARD_KINDS] },
        status: { type: 'string', enum: [...CARD_STATUSES] },
        here: { type: 'boolean', description: '把当前仓库和分支写进卡片' },
        cwd: { type: 'string' },
      }, ['title']),
      async run(args) {
        const title = str(args.title);
        if (!title) throw new ToolError('缺少 title。');
        const ctx = await context(args);
        const card = store.createCard(
          {
            title,
            kind: (str(args.kind) as CardKind | undefined) ?? 'other',
            status: (str(args.status) as CardStatus | undefined) ?? 'doing',
            ...(args.here ? { repo: ctx.repo, branch: ctx.branch } : {}),
            agents: ctx.agent ? [ctx.agent] : [],
          },
          actor(ctx),
        );
        return `已建卡 ${card.id} [${STATUS_LABEL[card.status]}] ${card.title}`;
      },
    },
    {
      name: 'deck_move',
      description: '移动卡片。做完请移到 review 并写 outcome。Agent 不能直接标完成，done 会改为 review。',
      inputSchema: props({
        card: { type: 'string', description: '卡片号，如 T-42' },
        status: { type: 'string', enum: [...CARD_STATUSES] },
        outcome: { type: 'string', description: '做成了什么' },
      }, ['card', 'status']),
      async run(args) {
        const status = str(args.status);
        if (!status || !(CARD_STATUSES as readonly string[]).includes(status)) {
          throw new ToolError(`不认识的状态：${status ?? '（空）'}。可用：${CARD_STATUSES.join('、')}。`);
        }
        const card = store.getCard(str(args.card) ?? '');
        if (!card) throw new ToolError(`找不到卡片：${str(args.card) ?? '（空）'}`);
        const ctx = await context(args);
        const target: CardStatus = status === 'done' ? 'review' : (status as CardStatus);
        const outcome = str(args.outcome);
        const updated = store.updateCard(card.id, { status: target, ...(outcome ? { outcome } : {}) }, actor(ctx));
        return status === 'done'
          ? `${updated.id} 已移到「等我验收」，由用户确认完成。`
          : `${updated.id} ${STATUS_LABEL[card.status]} → ${STATUS_LABEL[updated.status]}`;
      },
    },
    {
      name: 'deck_docs',
      description: '检索用户文档记忆（按关键词、标签或来源快速找回最近看过/写过的文档链接，不含正文）。',
      inputSchema: props({
        q: { type: 'string', description: '关键词（匹配标题、标签、作者、备注或链接）' },
        tag: { type: 'string', description: '按标签筛选，例如 AI工具与Agent、会议纪要、产品PRD、技术方案' },
        scope: { type: 'string', enum: ['all', 'mine', 'external', 'pinned'], description: '范围筛选，默认 all' },
        limit: { type: 'number', description: '最多返回条数，默认 20' },
      }),
      async run(args) {
        const state = loadDocMemory(store.home);
        const scopeRaw = str(args.scope);
        const scope = (scopeRaw === 'mine' || scopeRaw === 'external' || scopeRaw === 'pinned') ? scopeRaw : 'all';
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 20;
        const res = queryDocMemory(state, { q: str(args.q), tag: str(args.tag), scope, limit });
        if (!res.items.length) return `未匹配到文档记忆（当前共收录 ${state.items.length} 篇）。`;
        const tz = loadConfig(store.home).timezone;
        const lines = res.items.map(d => {
          const who = d.source === 'external' ? '外链' : (d.isMine ? '我的' : `外部/${d.ownerName || '他人'}`);
          const pin = d.pinned ? '★ ' : '';
          const note = d.note ? ` · ${d.note}` : '';
          return `- ${pin}[${d.tag}] ${d.title} (${d.docType}, ${who}, ${shortStamp(d.lastOpenedAt, tz)})${note}\n  ${d.url}`;
        });
        return `匹配 ${res.total} 篇（展示前 ${res.items.length} 篇）：\n${lines.join('\n')}`;
      },
    },
  ];

  const availableTools = () => loadConfig(store.home).allowPersonalTools === true
    ? tools : tools.filter(t => t.name !== 'deck_docs');

  async function call(params: Record<string, unknown>) {
    const tool = availableTools().find(t => t.name === params.name);
    if (!tool) return { content: [{ type: 'text', text: `没有这个工具：${String(params.name)}` }], isError: true };
    try {
      const text = await tool.run((params.arguments as Record<string, unknown>) ?? {});
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  }

  return {
    async handle(message: unknown): Promise<object | undefined> {
      const msg = message as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
      if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
        return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
      }
      const hasId = msg.id !== undefined && msg.id !== null;
      if (msg.method.startsWith('notifications/') || !hasId) return undefined;
      const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
      switch (msg.method) {
        case 'initialize':
          return reply({
            protocolVersion: str(msg.params?.protocolVersion) ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'deck', version: '0.1.0' },
          });
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({
            tools: availableTools().map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          });
        case 'tools/call':
          return reply(await call(msg.params ?? {}));
        default:
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
      }
    },
  };
}

function runStdio(): void {
  const env = process.env;
  const home = resolveDeckHome(env);
  const handler = createMcpHandler({ store: createStore({ home }), exec: createExec(), env, cwd: process.cwd() });
  const rl = createInterface({ input: process.stdin });
  const send = (obj: object) => process.stdout.write(JSON.stringify(obj) + '\n');
  rl.on('line', line => {
    if (!line.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    handler.handle(msg).then(res => res && send(res), () => {});
  });
}

/** botmux starts us through the symlinked runtime dir, so compare real paths, not URLs. */
export function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1], import.meta.url)) runStdio();
