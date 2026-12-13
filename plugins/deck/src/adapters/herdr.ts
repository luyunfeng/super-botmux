import { basename } from 'node:path';
import { oneLine } from '../core/text.js';
export { createHerdrClient } from '../scan/herdr.js';
import { cleanScreen } from '../scan/herdr.js';
import { HERDR_KIND_TO_BOTMUX_CLI, type HerdrClient, type AgentView } from '../types.js';
import { DEFAULT_DISPATCH_KINDS, type EntryAdapter } from './types.js';

const SHELL_TITLE = /^[\w.-]+@[\w.-]+(:\s|\s)/;

/** Terminal titles are often shell prompts or `topic | project`; show something meaningful instead. */
export function displayTitle(
  raw: string | undefined,
  ctx: { name?: string; tab?: string; cwd?: string; repo?: string; workspace?: string; kind: string },
): string {
  let title = (raw ?? '').trim();
  if (title && (SHELL_TITLE.test(title) || title === ctx.cwd)) title = '';
  const m = /^(.*\S)\s+\|\s+([^|]+?)\s*$/.exec(title);
  if (m) {
    const known = [ctx.repo, ctx.cwd].filter((x): x is string => !!x).map(x => basename(x));
    if (ctx.workspace) known.push(ctx.workspace);
    if (known.includes(m[2])) title = m[1];
  }
  return title || ctx.name || ctx.tab || ctx.kind;
}

export function herdrEntry(client: HerdrClient, intervalMs = 90_000, adoptHintProvider?: () => (cli: string, ctx: { cwd?: string; workspace?: string }) => string[]): EntryAdapter {
  return {
    id: 'herdr', keyPrefix: 'herdr:', label: 'Herdr', dispatchKinds: DEFAULT_DISPATCH_KINDS,
    detectContext: env => env.HERDR_PANE_ID,
    intervalMs, maxBackoffMs: 900_000,
    capabilities: { scanAgents: true, readScreen: true, sendReply: true, sendKeys: true, focus: true, rename: client.renamePane || client.renameAgent || client.renameTab ? true : undefined, dispatch: true, notifyOnTurnDone: true },
    isOffline: err => /ENOENT|ECONNREFUSED|no herdr server is running|not running|connection refused|failed to connect|no such file/i.test(String(err)),
    address: a => a.paneId,
    async scanAgents() {
      const hints = adoptHintProvider?.();
      const rows = await client.listAgents();
      const [workspaces, tabs] = await Promise.all([
        client.listWorkspaces().catch(() => []),
        Promise.all([...new Set(rows.map(a => a.workspaceId))].map(id => client.listTabs(id).catch(() => []))),
      ]);
      const ws = new Map(workspaces.map(w => [w.id, w.label]));
      const tabMap = new Map(tabs.flat().map(t => [t.id, t]));
      return { agents: rows.map((a): AgentView => {
        const workspace = ws.get(a.workspaceId), tab = tabMap.get(a.tabId);
        const bots = hints?.(HERDR_KIND_TO_BOTMUX_CLI[a.kind] ?? a.kind, { cwd: a.cwd, workspace });
        return {
          key: 'herdr:' + a.paneId, source: 'herdr', cli: a.kind, name: a.name, cwd: a.cwd,
          title: displayTitle(a.title, { name: a.name, tab: tab?.label, cwd: a.cwd, workspace, kind: a.kind }),
          status: a.status, workspace, tab: tab?.label, tabId: a.tabId,
          tabSinglePane: tab?.paneCount === undefined ? undefined : tab.paneCount === 1,
          paneId: a.paneId, focused: a.focused, seq: a.stateSeq,
          adoptHint: { bots: bots ?? [], command: '/adopt ' + a.paneId, cli: HERDR_KIND_TO_BOTMUX_CLI[a.kind] ?? a.kind },
        };
      }) };
    },
    eventExcerpt: async a => a.paneId ? cleanScreen(await client.readScreen(a.paneId, 60)) || undefined : undefined,
    readScreen: (id, lines) => client.readScreen(id, lines),
    sendReply: (id, text) => client.prompt(id, text),
    sendKeys: (id, keys) => client.sendKeys(id, keys),
    focus: id => client.focus(id),
    async prepareName(base) {
      const live = new Set((await client.listAgents()).map(a => a.name));
      let name = base;
      for (let i = 2; live.has(name); i++) name = base + '-' + i;
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) throw new Error('Agent 名称不合法：' + name);
      return name;
    },
    async dispatch({ repo, cwd, kind, prompt, name, label }) {
      const workspaces = await client.listWorkspaces();
      const workspace = workspaces.find(w => w.label === basename(repo)) ?? workspaces[0];
      const tab = await client.createTab({ workspaceId: workspace?.id, cwd, label });
      try {
        await client.startAgent({ name, kind, paneId: tab.paneId, timeoutMs: 60000 });
        await client.prompt(name, prompt);
        return tab.paneId;
      } catch (err) {
        await client.closeTab?.(tab.tabId).catch(() => undefined);
        throw err;
      }
    },
    async rename(agent, title) {
      if (!agent.paneId) return false;
      const clean = oneLine(title).trim();
      if (!clean) return false;
      let renamed = false;
      if (client.renamePane) {
        try {
          await client.renamePane(agent.paneId, clean);
          renamed = true;
        } catch (err) {
          console.error('[deck] herdr pane rename failed:', (err as Error).message);
        }
      }
      if (agent.tabId && agent.tabSinglePane !== false && client.renameTab) {
        try {
          await client.renameTab(agent.tabId, clean);
          renamed = true;
        } catch (err) {
          console.error('[deck] herdr tab rename failed:', (err as Error).message);
        }
      }
      if (!renamed && client.renameAgent && /^[a-z][a-z0-9_-]{0,31}$/.test(clean)) {
        try {
          await client.renameAgent(agent.paneId, clean);
          renamed = true;
        } catch (err) {
          console.error('[deck] herdr agent rename failed:', (err as Error).message);
        }
      }
      return renamed;
    },
  };
}
