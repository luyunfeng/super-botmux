import { createServiceRegistry } from '../adapters/registry.js';
// Process entry of the deck plugin service. Wires real modules into startDeckServer.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { formatAssistantLabel, resolveFeishuDigestSpec, runAssistantPrompt, runFeishuDigestPrompt } from '../core/assistant.js';
import { createExec } from '../core/exec.js';
import { loadConfig, saveConfig, updateConfig } from '../core/config.js';
import { parseAgentSummaryOutput } from '../core/agent-summaries.js';
import { buildPersonalTriagePrompt, parsePersonalTriageOutput, type DevStoryContext } from '../core/personal-actions.js';
import { discoverRepoMemories, loadHotMemory } from '../core/personal-memory.js';
import { ensureDeckDirs, resolveDeckHome, resolvePluginHome } from '../core/paths.js';
import { createStore } from '../core/store.js';
import { writeBoardFiles } from '../core/board-md.js';
import { dispatchCard } from './dispatch.js';
import { fetchPersonalFeishu, type PersonalFeishuSnapshot } from '../scan/feishu-personal.js';
import { fetchRecentOpenedFeishuDocs } from '../scan/feishu-docs.js';
import { createEngine } from '../engine/reconcile.js';
import { buildRecap, recapRange } from '../engine/recap.js';
import { createFeishuHandlers, createNotifier } from '../feishu/index.js';
import { startDeckServer, type DeckServer } from './server.js';
import { resolveDeckFeishuH5Config } from './feishu-h5-auth.js';

async function main(): Promise<void> {
  const deckHome = resolveDeckHome(process.env);
  const pluginHome = resolvePluginHome(process.env);
  ensureDeckDirs(deckHome);
  const config = () => loadConfig(deckHome);
  const port = Number(process.env.PORT) || 9388;
  const host = process.env.DECK_BIND || config().web.bind;

  const exec = createExec();
  const store = createStore({ home: deckHome, tz: () => config().timezone });
  const botsJsonPath = join(homedir(), '.botmux', 'bots.json');
  const registry = createServiceRegistry(exec, botsJsonPath, process.env.BOTMUX_BIN, config().entries);
  const engine = createEngine({
    registry,
    store,
    config,
    exec,
    statePath: join(deckHome, 'state', 'scan.json'),
  });

  let server: DeckServer | undefined;
  const webUrl = (): string | undefined => {
    const base = config().web.publicUrl;
    return base && server ? `${base.replace(/\/+$/, '')}/?t=${server.webToken}` : undefined;
  };
  const runFlashPrompt = (prompt: string): Promise<string | undefined> =>
    runAssistantPrompt(exec, config(), prompt);
  const summarizeAgent = async (input: {
    agent: { key: string; name?: string; cli: string; title: string; status: string; repo?: string; branch?: string; cwd?: string };
    screen?: string;
    events: Array<{ ts: number; text: string; detail?: string }>;
  }) => {
    const snippet = (input.screen ?? '').split('\n').slice(-150).join('\n').slice(-5500);
    const recentEvents = input.events
      .slice(0, 15)
      .map(e => `- ${e.text}${e.detail ? ` (${e.detail.split('\n').slice(-3).join(' / ').slice(0, 140)})` : ''}`)
      .join('\n');
    const context = [
      `代号: ${input.agent.name || input.agent.cli} | 类型: ${input.agent.cli} | 状态: ${input.agent.status}`,
      input.agent.repo ? `仓库: ${input.agent.repo.split('/').pop()} | 分支: ${input.agent.branch ?? ''}` : (input.agent.cwd ? `目录: ${input.agent.cwd}` : ''),
      input.agent.title ? `原标题: ${input.agent.title}` : '',
      recentEvents ? `最近几轮记录:\n${recentEvents}` : '',
      snippet.trim() ? `当前终端输出:\n${snippet}` : '',
    ].filter(Boolean).join('\n');
    const prompt = [
      '你是个人 AI 工作台的进度提炼助手。不要调用任何工具，直接根据下方信息，用大白话简体中文总结这个 Agent 最近在干什么。',
      '严格要求只输出一个合法 JSON 对象，不要 markdown 代码块，不要多余解释：',
      '{"title":"10个汉字以内的业务标题，让人一眼认出在干嘛，禁止用代号/路径/文件名","brief":"1句话(<=45字)说清现在进展与结果","history":["前几轮做了什么1","前几轮做了什么2","前几轮做了什么3"],"nextInput":"需要我输入/拍板什么，不需要就写：目前不用管"}',
      '',
      context,
    ].join('\n');
    const out = await runFlashPrompt(prompt);
    if (!out) return undefined;
    return parseAgentSummaryOutput(out, input.agent.title || input.agent.name || input.agent.cli);
  };
  const repoPaths = (): string[] => {
    const roots = new Set<string>();
    for (const p of config().repos ?? []) if (p) roots.add(p);
    for (const r of engine.current()?.repos ?? []) if (r.path) roots.add(r.path);
    return [...roots];
  };
  const feishu = createFeishuHandlers({
    registry,
    dispatch: (cardId, kind, backend) => dispatchCard({ store, exec, registry, backend, cardId, kind }),
    store,
    engine,
    config,
    webUrl,
    repoPaths,
    triggerPersonalTriage: () => { void server?.triggerPersonalTriage({ notifyForce: true }); },
  });
  const notifier = createNotifier({ exec, config, store, statePath: join(deckHome, 'state', 'notify.json'), webUrl, registry });
  const fetchPersonal = (): Promise<PersonalFeishuSnapshot> => {
    const cfg = config();
    const profile = cfg.notify.larkProfile || 'default';
    const watchTags = cfg.feishuWatchTags ?? [];
    return fetchPersonalFeishu(exec, profile, Date.now(), watchTags);
  };
  let cachedSelfOpenId: string | undefined;
  const fetchRecentDocs = async (scanOpts?: { since?: string; maxPages?: number }) => {
    const profile = config().notify.larkProfile || 'default';
    const res = await fetchRecentOpenedFeishuDocs(exec, {
      profile,
      since: scanOpts?.since ?? '30d',
      maxPages: scanOpts?.maxPages ?? 3,
      selfOpenId: cachedSelfOpenId,
    });
    if (res.selfOpenId) cachedSelfOpenId = res.selfOpenId;
    return { docs: res.docs, ...(res.error ? { error: res.error } : {}) };
  };
  const digestPersonal = async (snap: PersonalFeishuSnapshot): Promise<string | undefined> => {
    const atLines = snap.atMe.slice(0, 12).map(m => `- [@我] ${m.sender || '群成员'}: ${m.text}`);
    const dmLines = snap.dms.slice(0, 12).map(m => `- [私聊 ${m.partner || m.sender || ''}] ${m.text}`);
    const taskLines = snap.tasks.slice(0, 8).map(t => `- [待办] ${t.title}`);
    const appLines = snap.approvals.slice(0, 8).map(a => `- [待审批] ${a.title}`);
    const body = [...atLines, ...dmLines, ...taskLines, ...appLines].join('\n');
    if (!body.trim()) return '近期暂无需要关注的飞书消息。';
    const prompt = [
      '你是个人工作台的消息归纳助手。不要调用任何工具，直接把下面最近的飞书消息提炼成 3~5 条简明要点（每条一句话，总字数不超过 180 字）。',
      '重点标出：谁在催/等你回复、有没有明确截止时间、哪些可以晚点看。直接输出项目符号列表（- 开头），不要开场白。',
      '',
      body,
    ].join('\n');
    const out = await runFeishuDigestPrompt(exec, config(), prompt);
    return out ? out.trim().slice(0, 600) : undefined;
  };

  const triagePersonal = async (snap: PersonalFeishuSnapshot, dev?: DevStoryContext) => {
    const cfg = config();
    const spec = resolveFeishuDigestSpec(cfg);
    if (!spec) return undefined;
    const hasData = snap.meetings.length || snap.tagGroups.length || snap.atMe.length || snap.dms.length || snap.tasks.length || snap.approvals.length;
    const engine = formatAssistantLabel(spec);
    if (!hasData) return { digest: '近期暂无需要关注的飞书消息或会议遗留。', items: [], storyline: [], memorySuggestions: [], engine };
    const hot = loadHotMemory(deckHome);
    const repoMemories = discoverRepoMemories(repoPaths(), 12);
    const prompt = buildPersonalTriagePrompt(snap, dev, hot.entries, repoMemories);
    const out = await runFeishuDigestPrompt(exec, cfg, prompt, { timeoutMs: 240_000 });
    if (!out) return undefined;
    const parsed = parsePersonalTriageOutput(out, snap);
    if (!parsed) {
      console.error(`[deck] personal triage parse failed (len=${out.length})`);
      return undefined;
    }
    const existingSet = new Set(hot.entries.map(x => x.trim()));
    const memorySuggestions = parsed.memorySuggestions.filter(x => !existingSet.has(x.trim()));
    return { ...parsed, memorySuggestions, engine };
  };

  const restartService = async (target: 'deck' | 'botmux' | 'herdr-reload'): Promise<{ message: string }> => {
    if (target === 'herdr-reload') {
      const r = await exec('herdr', ['server', 'reload-config'], { timeoutMs: 8_000 });
      if (r.code !== 0) {
        const reason = (r.stderr || r.stdout).trim().split('\n')[0] || `exit ${r.code}`;
        throw new Error(`Herdr 重载配置失败：${reason}`);
      }
      return { message: '已重载 Herdr 客户端配置（不影响运行中窗格）' };
    }
    const localWrapper = join(homedir(), '.botmux', 'bin', 'botmux');
    const botmuxBin = existsSync(localWrapper) ? localWrapper : (process.env.BOTMUX_BIN || 'botmux');
    const args = target === 'deck' ? ['plugin', 'service', 'restart', 'deck'] : ['restart'];
    // Delay slightly so the 202 HTTP response flushes before the service restarts itself.
    const t = setTimeout(() => {
      try {
        const child = spawn(botmuxBin, args, {
          detached: true,
          stdio: 'ignore',
          env: process.env,
        });
        child.unref();
      } catch (err) {
        console.error('[deck] service restart spawn failed:', (err as Error).message);
      }
    }, 350);
    t.unref();
    return {
      message: target === 'deck'
        ? '正在重启指挥台服务，约 3 秒后页面自动恢复…'
        : '正在重启全部 botmux 机器人，活动会话会自动恢复…',
    };
  };

  const botmuxEnvPath = join(homedir(), '.botmux', '.env');
  const feishuH5 = resolveDeckFeishuH5Config({
    botsJsonPath,
    preferredBot: config().notify.larkProfile ?? 'default',
    envFilePath: botmuxEnvPath,
  });
  let botmuxH5Enabled = process.env.BOTMUX_DASHBOARD_FEISHU_H5_ENABLED?.toLowerCase() === 'true';
  let botmuxPort = Number(process.env.BOTMUX_DASHBOARD_PORT || 7891) || 7891;
  if (existsSync(botmuxEnvPath)) {
    try {
      const envText = readFileSync(botmuxEnvPath, 'utf8');
      if (/^\s*BOTMUX_DASHBOARD_FEISHU_H5_ENABLED\s*=\s*true\b/im.test(envText)) botmuxH5Enabled = true;
      const pm = /^\s*BOTMUX_DASHBOARD_PORT\s*=\s*(\d+)/m.exec(envText);
      if (pm?.[1]) botmuxPort = Number(pm[1]) || botmuxPort;
    } catch { /* ignore unreadable .env */ }
  }
  try {
    const activePort = Number(readFileSync(join(homedir(), '.botmux', '.dashboard-port'), 'utf8').trim());
    if (Number.isInteger(activePort) && activePort > 0 && activePort <= 65535) botmuxPort = activePort;
  } catch { /* use configured port until the dashboard is running */ }
  let botmuxBaseUrl = `http://127.0.0.1:${botmuxPort}`;
  if (config().web.publicUrl) {
    try {
      const u = new URL(config().web.publicUrl!);
      botmuxBaseUrl = `${u.protocol}//${u.hostname}:${botmuxPort}`;
    } catch { /* fallback */ }
  }

  server = await startDeckServer({
    registry,
    port,
    host,
    deckHome,
    pluginHome,
    botsJsonPath,
    callbackToken: process.env.BOTMUX_PLUGIN_CARD_ACTION_TOKEN,
    feishuH5,
    botmuxDashboard: {
      baseUrl: botmuxBaseUrl,
      port: botmuxPort,
      h5Enabled: botmuxH5Enabled,
    },
    store,
    engine,
    feishu,
    notifier,
    summarizeAgent,
    fetchPersonal,
    fetchRecentDocs,
    digestPersonal,
    triagePersonal,
    restartService,
    exec,
    loadConfig: config,
    updateConfig: fn => updateConfig(deckHome, fn),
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
