import type { AgentView, Attention, HerdrClient, OrcaClient, EntryItem, Exec } from '../types.js';
import type { EntryAdapter, EntryScan, ScanContext } from './types.js';
import { orcaEntry, localOrcaClient } from './orca.js';
import { herdrEntry, createHerdrClient } from './herdr.js';
import { rankAdoptBots, readBotAdoptInfos } from '../scan/botmux.js';
import { botmuxEntry } from './botmux.js';

// Each poll owns its result and retry clock. Slow commands finish in the background.
function poll<T>(interval: number, ceiling: number, offline?: (err: unknown) => boolean) {
  let next = 0, failures = 0, revision = 0;
  let value: T | undefined, running: Promise<void> | undefined;
  let health: 'ok' | 'error' | 'absent' = 'absent';
  let error: string | undefined;
  let delivered = true;
  const run = async (now: number, read: () => Promise<T>) => {
    const started = !running;
    if (!running && delivered && now >= next) {
      running = Promise.resolve().then(read).then(result => {
        value = result;
        revision++;
        failures = 0;
        health = 'ok';
        error = undefined;
      }, err => {
        failures++;
        health = offline?.(err) ? 'absent' : 'error';
        error = String(err);
        if (health === 'absent') value = undefined;
      }).finally(() => {
        delivered = false;
        next = now + Math.min(ceiling, interval * 2 ** Math.min(20, failures));
        running = undefined;
      });
    }
    if (running && started) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([running, new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); })]);
      } finally { clearTimeout(timer); }
    }
    if (!running) delivered = true;
    return { value, health, revision, error };
  };
  return Object.assign(run, { status: () => ({
    intervalMs: interval, health: !revision && !failures ? 'pending' : health,
    running: !!running, failures, nextPollAt: next || null,
  }) });
}

function runtime(entry: EntryAdapter) {
  const agents = poll<EntryScan>(entry.intervalMs, entry.maxBackoffMs, entry.isOffline);
  const items = poll<EntryItem[]>(entry.itemsIntervalMs ?? entry.intervalMs, entry.maxBackoffMs);
  const attention = poll<Attention[]>(entry.intervalMs, entry.maxBackoffMs);
  const directories = poll<string[]>(60_000, entry.maxBackoffMs);
  const run = async (ctx: ScanContext) => {
    const [scan, itemScan, dirs, alerts] = await Promise.all([
      entry.capabilities.scanAgents && entry.scanAgents ? agents(ctx.now, () => entry.scanAgents!(ctx)) : undefined,
      entry.capabilities.scanItems && entry.scanItems ? items(ctx.now, () => entry.scanItems!()) : undefined,
      entry.discoveryDirs ? directories(ctx.now, async () => entry.discoveryDirs!()) : undefined,
      entry.scanAttention ? attention(ctx.now, () => entry.scanAttention!(ctx)) : undefined,
    ]);
    return { entry, scan, itemScan, dirs, alerts };
  };
  return Object.assign(run, { status: () => ({
    id: entry.id, label: entry.label, keyPrefix: entry.keyPrefix, dispatchKinds: entry.dispatchKinds, capabilities: entry.capabilities, maxBackoffMs: entry.maxBackoffMs,
    polls: {
      agents: entry.capabilities.scanAgents ? agents.status() : null,
      items: entry.capabilities.scanItems ? items.status() : null,
      attention: entry.scanAttention ? attention.status() : null,
      directories: entry.discoveryDirs ? directories.status() : null,
    },
  }) });
}

export class EntryRegistry {
  private readonly unavailable = new Set<string>();
  private readonly entries = new Map<string, EntryAdapter>();
  private readonly scans: ReturnType<typeof runtime>[] = [];
  constructor(entries: EntryAdapter[] = []) {
    for (const entry of entries) this.register(entry);
  }
  register(entry: EntryAdapter) {
    if (!/^[a-z][\w-]*$/.test(entry.id) || !entry.keyPrefix || [...this.entries.values()].some(e =>
      e.keyPrefix.startsWith(entry.keyPrefix) || entry.keyPrefix.startsWith(e.keyPrefix))) throw new Error('入口标识不合法或重复');
    if (this.entries.has(entry.id)) throw new Error('重复入口 ' + entry.id);
    this.entries.set(entry.id, entry);
    this.scans.push(runtime(entry));
  }
  async scan(ctx: ScanContext) {
    const results = await Promise.all(this.scans.map(scan => scan(ctx)));
    for (const { entry, scan } of results) {
      if (scan?.error) this.unavailable.add(entry.id);
      else this.unavailable.delete(entry.id);
    }
    return results;
  }
  status() { return this.scans.map(scan => scan.status()); }
  get(id: string) { return this.entries.get(id); }
  dispatchIds() { return [...this.entries.values()].filter(e => e.capabilities.dispatch && e.dispatch).map(e => e.id); }
  detectContext(env: NodeJS.ProcessEnv) {
    for (const entry of this.entries.values()) {
      const id = entry.detectContext?.(env);
      if (id) return entry.keyPrefix + id;
    }
    return undefined;
  }
  dispatchEntry(id?: string, kind?: string) {
    const entries = id === undefined
      ? [...this.entries.values()].filter(entry => !this.unavailable.has(entry.id))
      : [this.get(id)];
    return entries.find(e => e?.capabilities.dispatch && e.dispatch && (!kind || e.dispatchKinds.includes(kind)));
  }
  route(agent: AgentView) {
    const entry = this.get(agent.source);
    const address = entry?.address ? entry.address(agent) : agent.paneId;
    return { entry, address };
  }
}

interface Clients {
  orca?: OrcaClient;
  herdr?: HerdrClient;
  botmuxBin?: string;
  exec?: Exec;
  herdrIntervalMs?: number;
  botsJsonPath?: string;
  entries?: string[];
}
export function createRegistry(deps: Clients) {
  const hints = deps.botsJsonPath ? () => {
    const infos = readBotAdoptInfos(deps.botsJsonPath!);
    return (cli: string, ctx: {cwd?: string; workspace?: string}) => rankAdoptBots(infos, cli, ctx);
  } : undefined;
  const available = [
    ...(deps.exec ? [botmuxEntry(deps.exec, deps.botmuxBin, deps.botsJsonPath)] : []),
    ...(deps.orca ? [orcaEntry(deps.orca)] : []),
    ...(deps.herdr ? [herdrEntry(deps.herdr, deps.herdrIntervalMs, hints)] : []),
  ];
  return new EntryRegistry(deps.entries ? deps.entries.flatMap(id => available.filter(e => e.id === id)) : available);
}

export function createServiceRegistry(exec: Exec, botsJsonPath?: string, botmuxBin?: string, entries?: string[]) {
  return createRegistry({ entries, exec, botsJsonPath, botmuxBin, orca: localOrcaClient(exec), herdr: createHerdrClient(exec) });
}
