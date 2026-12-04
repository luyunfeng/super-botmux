// "Dispatch an agent for a card": optional git worktree, Herdr tab, agent start, first prompt.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { Card, CardPatch, Exec, HerdrClient, Store } from '../types.js';
import { shortCardId } from '../core/ids.js';
import { slugify, truncate } from '../core/text.js';

export interface DispatchInput {
  store: Store;
  herdr: HerdrClient;
  exec: Exec;
  cardId: string;
  kind: string;
  worktree?: boolean;
  extraPrompt?: string;
  now?: () => number;
  defaultBranchOf?: (repo: string) => Promise<string>;
}

export interface DispatchResult {
  ok: boolean;
  message: string;
  paneId?: string;
  worktreePath?: string;
}

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** First prompt sent to the dispatched agent. */
export function buildDispatchPrompt(card: Card, extraPrompt?: string): string {
  const head = [
    `你被派来做指挥台卡片 ${card.id}：${card.title}`,
    `- 卡片号：${card.id}`,
    ...(card.repo ? [`- 仓库：${card.repo}`] : []),
    ...(card.branch ? [`- 分支：${card.branch}`] : []),
  ];
  const notes = card.body.trim() ? ['', '卡片笔记：', card.body.trim()] : [];
  const extra = extraPrompt?.trim() ? ['', '补充要求：', extraPrompt.trim()] : [];
  const rules = [
    '',
    '工作约定：',
    '1. 开工先运行 `deck context`，看清卡片和最近流水。',
    '2. 每完成一步，运行 `deck log "做了什么" --tag fix`（或 feat、test 等）。',
    `3. 全部做完，运行 \`deck move ${card.id} review --outcome "做成了什么"\`，交给我验收。`,
    '4. 不要把卡片标成 done，那是我来点的。',
    '5. 不要 push，不要合并分支。',
  ];
  return [...head, ...notes, ...extra, ...rules].join('\n');
}

async function defaultBranch(exec: Exec, repo: string): Promise<string> {
  const head = await exec('git', ['-C', repo, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const name = head.code === 0 ? head.stdout.trim().replace(/^origin\//, '') : '';
  if (name) return name;
  for (const b of ['main', 'master']) {
    const r = await exec('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`]);
    if (r.code === 0) return b;
  }
  return 'main';
}

export async function dispatchCard(input: DispatchInput): Promise<DispatchResult> {
  const { store, herdr, exec, kind } = input;
  const actor = { source: 'deck' as const };
  let tabId: string | undefined;
  try {
    const card = store.getCard(input.cardId);
    if (!card) return { ok: false, message: `找不到卡片 ${input.cardId}` };
    if (!card.repo) return { ok: false, message: '卡片没有关联仓库，先填仓库路径' };
    const repo = card.repo;
    const short = shortCardId(card.id);
    const slug = slugify(card.title);

    // Validate the agent name before anything is created.
    const live = new Set((await herdr.listAgents()).map(a => a.name).filter((n): n is string => !!n));
    const base = `${short.toLowerCase()}-${kind}`;
    let name = base;
    for (let i = 2; live.has(name); i++) name = `${base}-${i}`;
    if (!NAME_RE.test(name)) return { ok: false, message: `Agent 名称不合法：${name}` };

    let cwd = card.worktree ?? repo;
    let branch = card.branch;
    let worktreePath: string | undefined;

    if (card.worktree && existsSync(card.worktree)) {
      // A previous dispatch already made this worktree: reuse it.
      cwd = card.worktree;
      worktreePath = card.worktree;
    } else if (input.worktree) {
      branch = card.branch ?? `${card.kind === 'fix' ? 'fix' : 'feat'}/${short}-${slug}`;
      worktreePath = `${repo}-worktrees/${short}-${slug}`;
      if (existsSync(worktreePath)) return { ok: false, message: `工作树目录已存在：${worktreePath}` };
      const exists = await exec('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      const args = exists.code === 0
        ? ['-C', repo, 'worktree', 'add', worktreePath, branch]
        : ['-C', repo, 'worktree', 'add', '-b', branch, worktreePath, await (input.defaultBranchOf ?? ((r: string) => defaultBranch(exec, r)))(repo)];
      const added = await exec('git', args);
      if (added.code !== 0) return { ok: false, message: `创建工作树失败：${truncate(added.stderr.trim() || '未知错误', 200)}` };
      cwd = worktreePath;
      // Persist at once so a later failure still leaves the card pointing at the worktree.
      const cur = store.getCard(card.id);
      if (cur) {
        store.updateCard(card.id, { worktree: worktreePath, ...(cur.branch ? {} : { branch }) }, actor, '创建了工作树');
      }
    }

    const workspaces = await herdr.listWorkspaces();
    const workspace = workspaces.find(w => w.label === basename(repo)) ?? workspaces[0];
    const tab = await herdr.createTab({
      workspaceId: workspace?.id,
      cwd,
      label: `${short} ${truncate(card.title, 18)}`,
    });
    tabId = tab.tabId;

    await herdr.startAgent({ name, kind, paneId: tab.paneId, timeoutMs: 60000 });
    await herdr.prompt(name, buildDispatchPrompt(card, input.extraPrompt));

    // startAgent may take a minute: re-read the card and write back only what this dispatch produced.
    const agentKey = `herdr:${tab.paneId}`;
    const message = `已派 ${kind} 到 ${name}`;
    const fresh = store.getCard(card.id);
    let finalBranch = fresh?.branch ?? branch;
    if (fresh) {
      const patch: CardPatch = {};
      if (!fresh.agents.includes(agentKey)) patch.agents = [...fresh.agents, agentKey];
      if (!fresh.branch && branch) patch.branch = branch;
      if (!fresh.worktree && worktreePath) patch.worktree = worktreePath;
      if (Object.keys(patch).length) store.updateCard(card.id, patch, actor, message);
      store.updateCard(card.id, { status: 'doing' }, actor, message, { ifStatus: ['inbox', 'todo'] });
      finalBranch = fresh.branch ?? branch;
    }
    store.appendEvent({
      kind: 'dispatch',
      source: 'deck',
      card: card.id,
      repo,
      branch: finalBranch,
      agent: agentKey,
      text: `${message}：${truncate(card.title, 60)}`,
      data: { name, kind, paneId: tab.paneId, ...(worktreePath ? { worktree: worktreePath } : {}) },
      ts: input.now?.(),
    });
    return { ok: true, message, paneId: tab.paneId, worktreePath };
  } catch (err) {
    if (tabId) await herdr.closeTab?.(tabId).catch(() => undefined);
    return { ok: false, message: `派活失败：${truncate(err instanceof Error ? err.message : String(err), 300)}` };
  }
}
