// Process entry of the deck plugin service. Wires real modules into startDeckServer.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createExec } from '../core/exec.js';
import { loadConfig, saveConfig } from '../core/config.js';
import { ensureDeckDirs, resolveDeckHome, resolvePluginHome } from '../core/paths.js';
import { createStore } from '../core/store.js';
import { writeBoardFiles } from '../core/board-md.js';
import { createHerdrClient } from '../scan/herdr.js';
import { createEngine } from '../engine/reconcile.js';
import { buildRecap, recapRange } from '../engine/recap.js';
import { createFeishuHandlers, createNotifier } from '../feishu/index.js';
import { startDeckServer, type DeckServer } from './server.js';

async function main(): Promise<void> {
  const deckHome = resolveDeckHome(process.env);
  const pluginHome = resolvePluginHome(process.env);
  ensureDeckDirs(deckHome);
  const config = () => loadConfig(deckHome);
  const port = Number(process.env.PORT) || 9388;
  const host = process.env.DECK_BIND || config().web.bind;

  const exec = createExec();
  const store = createStore({ home: deckHome, tz: () => config().timezone });
  const herdr = createHerdrClient(exec);
  const engine = createEngine({
    store,
    config,
    exec,
    herdr,
    botmuxBin: process.env.BOTMUX_BIN,
    botsJsonPath: join(homedir(), '.botmux', 'bots.json'),
    statePath: join(deckHome, 'state', 'scan.json'),
  });

  let server: DeckServer | undefined;
  const webUrl = (): string | undefined => {
    const base = config().web.publicUrl;
    return base && server ? `${base.replace(/\/+$/, '')}/?t=${server.webToken}` : undefined;
  };
  const feishu = createFeishuHandlers({ store, engine, herdr, config, webUrl });
  const notifier = createNotifier({ exec, config, store, statePath: join(deckHome, 'state', 'notify.json'), webUrl });

  server = await startDeckServer({
    port,
    host,
    deckHome,
    pluginHome,
    callbackToken: process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN,
    store,
    engine,
    herdr,
    feishu,
    notifier,
    exec,
    loadConfig: config,
    saveConfig: cfg => saveConfig(deckHome, cfg),
    recap: { recapRange, buildRecap },
    writeBoard: input => writeBoardFiles(deckHome, input),
  });
  console.log(`[deck] listening on http://${host}:${server.port}`);

  const stop = (): void => {
    void server!.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch(err => {
  console.error('[deck] failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
