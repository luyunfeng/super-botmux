import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EntryRegistry } from '../adapters/registry.js';
import { describeEngines } from './assistant.js';
import { DEFAULT_CONFIG } from './config.js';
import type { DeckSnapshot } from '../types.js';
import history from './architecture-data.json' with { type: 'json' };

export async function readArchitecture(registry: EntryRegistry, snapshot: DeckSnapshot, config = DEFAULT_CONFIG) {
  const items = snapshot.items ?? snapshot.orcaItems ?? [];
  const adapters = registry.status().map(entry => ({
    ...entry,
    health: entry.polls.agents?.health ?? entry.polls.items?.health ?? snapshot.health[entry.id] ?? 'absent',
    activeAgents: snapshot.agents.filter(a => a.source === entry.id && ['working', 'needs_you', 'blocked'].includes(a.status)).length,
    activeItems: items.filter(i => i.source === entry.id && !['done', 'closed', 'archived', 'cancelled', 'canceled', 'completed'].includes(i.status.toLowerCase())).length,
  }));
  const workspaces = await Promise.all(history.workspaces.map(async id => {
    const path = snapshot.repos.find(r => r.name === id)?.path ?? join(homedir(), 'code-work', id);
    try {
      return { id, path, state: (await stat(path)).isDirectory() ? 'directory' : 'not-directory' };
    } catch (err) {
      return { id, path, state: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' };
    }
  }));
  // Preserve historical diagrams; the current stage uses only registered entries.
  const diagram = structuredClone(history);
  const stage = diagram.stages.find(s => s.id === diagram.current)!;
  const ids = new Set(diagram.nodes.filter(n => n.adapter).map(n => n.id));
  for (const k of ['active','reduced','retired','planned'] as const)
    stage[k] = stage[k].filter(id => !ids.has(id) && id !== 'new');
  stage.edges = diagram.edges.filter(([from]) => !ids.has(from) && from !== 'new');
  for (const a of adapters) {
    const known = diagram.nodes.find(n => n.adapter === a.id);
    const id = known?.id ?? 'entry-' + a.id;
    if (!known) diagram.nodes.push({ id, title: a.label, layer: 0, adapter: a.id,
      role: '接入现场信号', path: 'plugins/deck/src/adapters/', fix: '动态注册', boundary: '按声明的能力提供操作' });
    stage.active.push(id);
    stage.edges.push([id, 'registry']);
    if (a.capabilities.scanAgents || a.capabilities.scanItems) stage.edges.push([id, 'collector']);
  }
  const baseline = Object.fromEntries(adapters.map(a => [a.id, Object.keys(a.capabilities).filter(k => a.capabilities[k as keyof typeof a.capabilities])]));
  return { ...diagram, baseline, runtime: { at: snapshot.at, engines: describeEngines(config), adapters, workspaces } };
}
