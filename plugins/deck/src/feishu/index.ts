import { EntryRegistry } from '../adapters/registry.js';
// Feishu entry points: the /deck command and `deck.*` card callbacks.
import type {
  AgentView, Card, CardStatus, DeckSnapshot, FeishuDeps, FeishuHandlers, PluginCardActionRequest,
  PluginCardActionResponse, PluginCommandRequest, NewDeckEvent, PluginCommandResponse, Recap, RecapInput, RecapRange,
  RecapRangeName,
} from '../types.js';
import { CARD_STATUSES, STATUS_LABEL } from '../types.js';
import { normalizeCardId } from '../core/ids.js';
import {
  dismissMemorySuggestion,
  dismissPersonalAction,
  loadPersonalActionsState,
  visiblePersonalActions,
} from '../core/personal-actions.js';
import {
  addHotMemory,
  archiveHotMemory,
  discoverRepoMemories,
  listArchiveWeeks,
  loadHotMemory,
  searchArchiveMemory,
  searchRepoMemories,
} from '../core/personal-memory.js';
import { oneLine, truncate } from '../core/text.js';
import {
  adoptCard, agentScreenCard, agentsCard, boardCard, branchesCard, memoryCard, recapCard, storyCard,
} from './cards.js';

export { createNotifier } from './notify.js';

export interface RecapFns {
  recapRange(name: RecapRangeName, now: number, tz: string): RecapRange;
  buildRecap(input: RecapInput): Recap;
}

export type FeishuHandlerDeps = FeishuDeps & { recap?: RecapFns };

const DENIED = '只有这个机器人的管理员可以使用指挥台。';
const STARTING = '指挥台还在启动，稍后再试。';
const AGENT_GONE = '这个 Agent 已经不在了，请刷新';
const IN_TOPIC = '请在飞书话题里直接回复';
const PENDING = '已提交，稍后点「刷新屏幕」确认';
const STALE = 'Agent 状态已变化，请先刷新屏幕';
const SNAPSHOT_WAIT_MS = 2000;
const SCREEN_WAIT_MS = 2000;
const TOTAL_WAIT_MS = 2400;

export const KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  'Enter', 'Escape', 'Tab', 'Up', 'Down', 'Left', 'Right', 'Space', 'BSpace', 'y', 'n',
  '1', '2', '3', '4', '5', '6', '7', '8', '9', 'C-c',
]);

const HELP = [
  '/deck dispatch <卡片号> <Agent 类型> [入口] · 派活',
  '指挥台用法：',
  '/deck  看板',
  '/deck story  上班故事线与会议/飞书待处理（可原地取消关注、转任务卡）',
  '/deck mem [关键词]  查看长期记忆或跨周/仓库深度查找',
  '/deck mem add <内容>  随手新增一条长期热记忆',
  '/deck agents  现场 Agent',
  '/deck add <标题>  记一张卡',
  '/deck done <卡片号> [结果]  完成卡片',
  '/deck recap [today|yesterday|7d]  战报',
  '/deck branches  分支体检',
].join('\n');

const TIMEOUT = Symbol('timeout');

async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<typeof TIMEOUT>(r => { timer = setTimeout(() => r(TIMEOUT), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type Toast = NonNullable<NonNullable<PluginCardActionResponse['ack']>['toast']>;
const toast = (type: Toast['type'], content: string, card?: Record<string, unknown>): PluginCardActionResponse =>
  ({ schemaVersion: 1, ack: { toast: { type, content }, ...(card ? { card } : {}) } });
const text = (t: string): PluginCommandResponse => ({ schemaVersion: 1, reply: { text: t } });
const cardReply = (c: Record<string, unknown>): PluginCardActionResponse => ({ schemaVersion: 1, ack: { card: c } });

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function createFeishuHandlers(deps: FeishuHandlerDeps): FeishuHandlers {
  const registry = deps.registry ?? new EntryRegistry();
  const now = () => (deps.now ?? Date.now)();
  const tz = () => deps.config().timezone;

  async function snapshot(): Promise<DeckSnapshot | undefined> {
    const cur = deps.engine.current();
    if (cur) return cur;
    const r = await within(deps.engine.tick().catch(() => undefined), SNAPSHOT_WAIT_MS);
    return r === TIMEOUT ? undefined : r?.snapshot;
  }

  /** Overlay the live ledger so card moves and new cards show at once. */
  function fresh(snap: DeckSnapshot): DeckSnapshot {
    const cards = deps.store.listCards();
    const counts = { ...snap.counts };
    for (const s of CARD_STATUSES) counts[s] = cards.filter(c => c.status === s).length;
    const agents = snap.agents.map(a =>
      a.card ? a : { ...a, card: cards.find(c => c.agents.includes(a.key))?.id });
    return { ...snap, cards, counts, agents };
  }

  const trackedRepoRoots = (snap?: DeckSnapshot): string[] => {
    const roots = new Set<string>();
    for (const p of deps.repoPaths?.() ?? []) if (p) roots.add(p);
    for (const p of deps.config().repos ?? []) if (p) roots.add(p);
    for (const r of snap?.repos ?? []) if (r.path) roots.add(r.path);
    return [...roots];
  };

  const buildStoryCard = () => {
    const st = loadPersonalActionsState(deps.store.home);
    const { active, dismissed } = visiblePersonalActions(st);
    const hot = loadHotMemory(deps.store.home);
    const existing = new Set(hot.entries.map(x => x.trim()));
    const suggestions = (st.memorySuggestions ?? []).filter(x => !existing.has(x.trim()));
    return storyCard(
      {
        storyline: st.storyline ?? [],
        active,
        dismissedCount: dismissed.length,
        memorySuggestions: suggestions,
        updatedAt: st.updatedAt,
        engine: st.engine,
      },
      { now: now(), webUrl: deps.webUrl?.(), assistantName: deps.config().assistantName },
    );
  };

  const buildMemoryCard = (snap: DeckSnapshot | undefined, query?: string) => {
    const hot = loadHotMemory(deps.store.home);
    const archives = listArchiveWeeks(deps.store.home);
    const roots = trackedRepoRoots(snap);
    const repoMemories = discoverRepoMemories(roots, 20);
    const q = query?.trim();
    if (q) {
      const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
      const hotHits = hot.entries.filter(e => tokens.every(t => e.toLowerCase().includes(t)));
      const archiveHits = searchArchiveMemory(deps.store.home, q, 20);
      const repoHits = searchRepoMemories(roots, q, 20);
      return memoryCard(
        { hot, archives, repoMemories, query: q, searchHits: { hot: hotHits, archive: archiveHits, repo: repoHits } },
        { webUrl: deps.webUrl?.() },
      );
    }
    return memoryCard({ hot, archives, repoMemories }, { webUrl: deps.webUrl?.() });
  };

  const board = (snap: DeckSnapshot) => {
    const st = loadPersonalActionsState(deps.store.home);
    const personalActiveCount = visiblePersonalActions(st).active.length;
    return boardCard(snap, { now: now(), tz: tz(), webUrl: deps.webUrl?.(), personalActiveCount });
  };

  async function loadRecap(snap: DeckSnapshot, name: RecapRangeName): Promise<Record<string, unknown>> {
    const fns = deps.recap ?? (await import('../engine/recap.js') as RecapFns);
    const range = fns.recapRange(name, now(), tz());
    const events = deps.store.queryEvents({ since: range.from, until: range.to, limit: 2000 });
    const recap = fns.buildRecap({
      events, cards: deps.store.listCards(), branches: snap.branches, range, tz: tz(), tone: deps.config().tone,
    });
    return recapCard(recap);
  }

  async function view(snap: DeckSnapshot, value: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    switch (str(value.view)) {
      case 'board': return board(snap);
      case 'story': return buildStoryCard();
      case 'memory': return buildMemoryCard(snap);
      case 'agents': return agentsCard(snap, Number(value.page) || 0, now());
      case 'recap': {
        const r = str(value.range);
        return loadRecap(snap, r === 'yesterday' || r === '7d' ? r : 'today');
      }
      case 'branches': return branchesCard(snap.branches, now());
      default: return undefined;
    }
  }

  // ─── /deck ────────────────────────────────────────────────────────────────

  async function command(req: PluginCommandRequest): Promise<PluginCommandResponse> {
    if (req.privileges?.canOperate !== true) return text(DENIED);
    if (req.command.replace(/^\//, '') !== 'deck') return text(HELP);
    const args = req.args.trim();
    const [sub = '', ...rest] = args.split(/\s+/);
    const tail = args.slice(sub.length).trim();
    const actor = { source: 'feishu' as const };

    if (sub === 'dispatch') {
      const [card, requestedKind, backend] = rest;
      const kinds = registry.dispatchEntry(backend)?.dispatchKinds ?? [];
      const kind = requestedKind || (kinds.includes('codex') ? 'codex' : kinds[0]);
      const cardId = normalizeCardId(card ?? '');
      if (!cardId || !kind || !registry.dispatchEntry(backend, kind)) return text('用法：/deck dispatch <卡片号> <Agent 类型>，可选 ' + kinds.join('、'));
      if (!deps.dispatch) return text('派活入口不可用');
      const result = await within(deps.dispatch(cardId, kind, backend).then(r => {
        if (!r.ok) journal({ kind: 'dispatch', source: 'feishu', card: cardId, text: r.message, tags: ['error'] });
        return r;
      }), SCREEN_WAIT_MS);
      return text(result === TIMEOUT ? '正在派活，请查看卡片流水确认结果' : result.message);
    }
    if (sub === 'add') {
      const title = oneLine(tail);
      if (!title) return text('用法：/deck add <标题>');
      const c = deps.store.createCard({ title: truncate(title, 200), status: 'inbox' }, actor);
      return text(`已记下 ${c.id}：${c.title}`);
    }
    if (sub === 'done') {
      const id = normalizeCardId(rest[0] ?? '');
      if (!id) return text('用法：/deck done <卡片号> [结果]');
      if (!deps.store.getCard(id)) return text(`找不到卡片 ${id}。`);
      const outcome = oneLine(rest.slice(1).join(' '));
      const c = deps.store.updateCard(id, { status: 'done', ...(outcome ? { outcome } : {}) }, actor);
      return text(`已完成 ${c.id}：${c.title}`);
    }

    if (sub === 'story' || sub === 'today') {
      return { schemaVersion: 1, reply: { card: buildStoryCard() } };
    }
    if (sub === 'mem' || sub === 'memory') {
      const snap0 = deps.engine.current();
      if (rest[0] === 'add') {
        const content = tail.replace(/^add\s+/i, '').trim();
        if (!content) return text('用法：/deck mem add <要长期记住的内容>');
        try {
          addHotMemory(deps.store.home, content);
          dismissMemorySuggestion(deps.store.home, content);
        } catch (err) {
          return text(err instanceof Error ? err.message : '写入记忆失败');
        }
        return { schemaVersion: 1, reply: { card: buildMemoryCard(snap0) } };
      }
      return { schemaVersion: 1, reply: { card: buildMemoryCard(snap0, tail || undefined) } };
    }

    const known = ['', 'agents', 'recap', 'branches'];
    if (!known.includes(sub)) return text(HELP);
    const snap = await snapshot();
    if (!snap) return text(STARTING);
    const live = fresh(snap);
    if (sub === '') return { schemaVersion: 1, reply: { card: board(live) } };
    if (sub === 'agents') return { schemaVersion: 1, reply: { card: agentsCard(live, 0, now()) } };
    if (sub === 'branches') return { schemaVersion: 1, reply: { card: branchesCard(live.branches, now()) } };
    const arg = rest[0] ?? 'today';
    if (arg !== 'today' && arg !== 'yesterday' && arg !== '7d') return text('用法：/deck recap [today|yesterday|7d]');
    return { schemaVersion: 1, reply: { card: await loadRecap(live, arg) } };
  }

  // ─── card callbacks ───────────────────────────────────────────────────────

  function topicRedirect(agent: AgentView): PluginCardActionResponse {
    if (!agent.feishuUrl) return toast('info', IN_TOPIC);
    const c = {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'fill' },
      header: { title: { tag: 'plain_text', content: '飞书话题会话' }, template: 'grey' },
      body: {
        elements: [
          { tag: 'markdown', content: IN_TOPIC },
          {
            tag: 'column_set', flex_mode: 'flow',
            columns: [
              { tag: 'column', width: 'auto', elements: [{ tag: 'button', text: { tag: 'plain_text', content: '打开话题' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: agent.feishuUrl }] }] },
              { tag: 'column', width: 'auto', elements: [{ tag: 'button', text: { tag: 'plain_text', content: '返回现场' }, type: 'default', behaviors: [{ type: 'callback', value: { action: 'deck.view', view: 'agents', page: 0 } }] }] },
            ],
          },
        ],
      },
    };
    return { schemaVersion: 1, ack: { toast: { type: 'info', content: IN_TOPIC }, card: c } };
  }

  function journal(e: NewDeckEvent): void {
    try { deps.store.appendEvent(e); } catch (err) { console.error('[deck] journal failed:', (err as Error).message); }
  }

  function label(a: AgentView): string {
    return a.name ?? a.cli;
  }

  async function action(req: PluginCardActionRequest): Promise<PluginCardActionResponse> {
    if (req.privileges?.canOperate !== true) return toast('error', DENIED);
    const value = req.action.value ?? {};
    const name = req.actionName || str(value.action);
    const actor = { source: 'feishu' as const };
    if (!name.startsWith('deck.')) return toast('warning', '未知操作');

    if (name === 'deck.view' && value.view === 'story') return cardReply(buildStoryCard());
    if (name === 'deck.view' && value.view === 'memory') return cardReply(buildMemoryCard(deps.engine.current()));
    switch (name) {
      case 'deck.pa_prerun': {
        const status = deps.engine.requestPreRun?.(str(value.id).trim());
        if (!status) return toast('warning', '事项已失效或未启用项目预排查');
        if (status === 'busy') return toast('warning', '预排查任务已满，请稍后重试');
        if (status === 'running') return toast('info', '正在预排查，稍后可在指挥中心查看');
        return toast('success', '已启动只读预排查，稍后可在指挥中心查看');
      }
      case 'deck.pa_dismiss': {
        const id = str(value.id).trim();
        if (!id) return toast('warning', '缺少待办标识');
        dismissPersonalAction(deps.store.home, id, now());
        return toast('success', '已取消关注，后续巡检不再重复提醒', buildStoryCard());
      }
      case 'deck.pa_mkcard': {
        const id = str(value.id).trim();
        const st = loadPersonalActionsState(deps.store.home);
        const item = st.items.find(x => x.id === id);
        if (!item) return toast('warning', '找不到这条待办，请刷新卡片');
        const body = [item.who ? `来源：${item.who}` : '', item.detail ?? '', item.url ? `原链接：${item.url}` : ''].filter(Boolean).join('\n');
        const c = deps.store.createCard({
          title: truncate(oneLine(item.title), 200),
          status: 'todo',
          body,
          ...(item.url ? { links: [item.url] } : {}),
        }, actor);
        return toast('success', `已转为看板任务卡 ${c.id}`, buildStoryCard());
      }
      case 'deck.story_refresh': {
        if (!deps.triggerPersonalTriage) return toast('info', '当前环境未启用后台重扫');
        deps.triggerPersonalTriage();
        return toast('info', '豆包 Pro 正在后台深度重扫，完成后将自动推送新卡片');
      }
      case 'deck.mem_sug_add': {
        const idx = Number(value.i);
        const st = loadPersonalActionsState(deps.store.home);
        const hot = loadHotMemory(deps.store.home);
        const existing = new Set(hot.entries.map(x => x.trim()));
        const sugs = (st.memorySuggestions ?? []).filter(x => !existing.has(x.trim()));
        const chosen = Number.isInteger(idx) ? sugs[idx] : undefined;
        if (!chosen) return toast('warning', '这条建议已经处理过了', buildStoryCard());
        try {
          addHotMemory(deps.store.home, chosen);
          dismissMemorySuggestion(deps.store.home, chosen);
        } catch (err) {
          return toast('warning', err instanceof Error ? err.message : '写入失败');
        }
        return toast('success', '已收入长期热记忆', buildStoryCard());
      }
      case 'deck.mem_sug_drop': {
        const idx = Number(value.i);
        const st = loadPersonalActionsState(deps.store.home);
        const hot = loadHotMemory(deps.store.home);
        const existing = new Set(hot.entries.map(x => x.trim()));
        const sugs = (st.memorySuggestions ?? []).filter(x => !existing.has(x.trim()));
        const chosen = Number.isInteger(idx) ? sugs[idx] : undefined;
        if (chosen) dismissMemorySuggestion(deps.store.home, chosen);
        return toast('info', '已忽略该条建议', buildStoryCard());
      }
      case 'deck.mem_add': {
        const content = str(req.action.formValue?.text).trim();
        if (!content) return toast('warning', '请先输入要记住的内容');
        try {
          addHotMemory(deps.store.home, content);
          dismissMemorySuggestion(deps.store.home, content);
        } catch (err) {
          return toast('warning', err instanceof Error ? err.message : '写入记忆失败');
        }
        return toast('success', '已存入长期热记忆', buildMemoryCard(deps.engine.current()));
      }
      case 'deck.mem_archive': {
        const idx = Number(value.i);
        try {
          const r = archiveHotMemory(deps.store.home, idx, now(), tz());
          return toast('success', `已归档到 ${r.archivedWeek}，随时可跨周检索`, buildMemoryCard(deps.engine.current()));
        } catch (err) {
          return toast('warning', err instanceof Error ? err.message : '归档失败');
        }
      }
      case 'deck.mem_search': {
        const query = str(req.action.formValue?.query).trim();
        return cardReply(buildMemoryCard(deps.engine.current(), query || undefined));
      }

    }
    const snap0 = await snapshot();
    if (!snap0) return toast('warning', STARTING);
    const snap = fresh(snap0);
    const agent = snap.agents.find(a => a.key === str(value.agent));

    switch (name) {
      case 'deck.view': {
        const c = await view(snap, value);
        return c ? cardReply(c) : toast('warning', '未知视图');
      }
      case 'deck.peek': {
        if (!agent) return toast('warning', AGENT_GONE);
        if (agent.feishuUrl && !registry.get(agent.source)?.capabilities.readScreen) return topicRedirect(agent);
        const { entry: client, address } = registry.route(agent);
        if (!client?.capabilities.readScreen || !client.readScreen || !address) return toast('warning', agent.source + ' 暂无可操作的会话地址');
        const screen = await within(client.readScreen(address, 60).catch(() => undefined), SCREEN_WAIT_MS);
        if (screen === TIMEOUT || screen === undefined) return toast('error', '读取屏幕超时，稍后再试');
        return cardReply(agentScreenCard({ ...agent, capabilities: client.capabilities }, screen, now()));
      }
      case 'deck.prompt': {
        if (!agent) return toast('warning', AGENT_GONE);
        if (agent.feishuUrl && !registry.get(agent.source)?.capabilities.sendReply) return topicRedirect(agent);
        const input = str(req.action.formValue?.text).trim();
        if (!input) return toast('warning', '请先写点内容');
        if (input.length > 2000) return toast('warning', '内容太长，最多 2000 字');
        const { entry: client, address } = registry.route(agent);
        if (!client?.capabilities.sendReply || !client.sendReply || !address) return toast('warning', agent.source + ' 暂无可操作的会话地址');
        // Journal when herdr actually answers, even after the guard expired: a late ack is still a delivery.
        const sent = await within(client.sendReply(address, input).then(() => {
          journal({
            kind: 'remote.prompt', source: 'feishu', agent: agent.key, agentLabel: label(agent), card: agent.card,
            text: '飞书回复：' + truncate(oneLine(input), 400),
          });
          return true;
        }, () => false), SCREEN_WAIT_MS);
        if (sent === TIMEOUT) return toast('info', PENDING);
        if (!sent) return toast('error', '发送失败，请看屏幕确认');
        return toast('success', `已发给 ${label(agent)}`);
      }
      case 'deck.keys': {
        if (!agent) return toast('warning', AGENT_GONE);
        if (agent.feishuUrl && !registry.get(agent.source)?.capabilities.sendKeys) return topicRedirect(agent);
        const raw = value.keys;
        const keys = Array.isArray(raw) ? raw.map(str) : [str(raw)];
        if (!keys.length || !keys.every(k => KEY_ALLOWLIST.has(k))) return toast('error', '这个按键不在允许范围内');
        // Buttons carry the status the card was drawn with; a changed status means the key may hit another prompt.
        if (value.since !== undefined && String(value.since) !== String(agent.statusSince ?? 'unknown')) {
          return toast('warning', STALE);
        }
        const { entry, address } = registry.route(agent);
        if (!entry?.capabilities.sendKeys || !entry.sendKeys || !address) return toast('info', '入口不支持快捷键');
        const sent = await within(entry.sendKeys(address, keys).then(() => {
          journal({
            kind: 'remote.keys', source: 'feishu', agent: agent.key, agentLabel: label(agent), card: agent.card,
            text: `飞书按键：${keys.join(' ')}`,
          });
          return true;
        }, () => false), SCREEN_WAIT_MS);
        if (sent === TIMEOUT) return toast('info', PENDING);
        if (!sent) return toast('error', '发送失败，请看屏幕确认');
        return toast('success', `已发送 ${keys.join(' ')}`);
      }
      case 'deck.move': {
        const id = normalizeCardId(str(value.card));
        const status = str(value.status) as CardStatus;
        if (!id || !CARD_STATUSES.includes(status)) return toast('warning', '参数不对');
        try {
          deps.store.updateCard(id, { status }, actor);
        } catch {
          return toast('warning', `找不到卡片 ${id}`);
        }
        return toast('success', `${id} 已移到${STATUS_LABEL[status]}`, board(fresh(snap0)));
      }
      case 'deck.mkcard': {
        if (!agent) return toast('warning', AGENT_GONE);
        if (agent.card) return toast('info', `已关联卡片 ${agent.card}`);
        const c: Card = deps.store.createCard({
          title: truncate(oneLine(agent.title) || `${label(agent)} 的任务`, 200),
          repo: agent.repo, branch: agent.branch, agents: [agent.key],
          status: agent.status === 'working' ? 'doing' : 'todo',
        }, actor);
        return toast('success', `已建卡 ${c.id}`, agentsCard(fresh(snap0), 0, now()));
      }
      case 'deck.adopt':
        if (agent && !agent.adoptHint) return toast('info', '暂无接管信息');
        return agent ? cardReply(adoptCard(agent)) : toast('warning', AGENT_GONE);
      default:
        return toast('warning', '未知操作');
    }
  }

  function guarded<A, R>(fn: (a: A) => Promise<R>, onTimeout: R, onError: (e: unknown) => R): (a: A) => Promise<R> {
    return async a => {
      const r = await within(fn(a).catch(onError), TOTAL_WAIT_MS);
      return r === TIMEOUT ? onTimeout : r;
    };
  }

  const failText = (e: unknown) => text(`出错了：${e instanceof Error ? truncate(e.message, 80) : '未知错误'}`);
  const failToast = (e: unknown) => toast('error', `出错了：${e instanceof Error ? truncate(e.message, 80) : '未知错误'}`);

  return {
    handleCommand: guarded(command, text('指挥台响应超时，稍后再试。'), failText),
    handleCardAction: guarded(action, toast('warning', '处理中，稍后点刷新'), failToast),
  };
}
