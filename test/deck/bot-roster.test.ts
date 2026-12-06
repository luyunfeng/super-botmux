import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBotRoster, saveBotRole, syncBotRosterMarkdown } from '../../plugins/deck/src/core/bot-roster.js';
import { configPath, loadConfig } from '../../plugins/deck/src/core/config.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'deck-roster-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('bot roster & division-of-labor metadata', () => {
  it('builds sanitized roster, sorts by tier, derives dir map, and persists role edits', () => {
    const botsJson = join(dir, 'bots.json');
    writeFileSync(botsJson, JSON.stringify([
      {
        larkAppId: 'cli_ops',
        larkAppSecret: 'super-secret-must-never-leak',
        name: 'botmux-boss',
        cliId: 'antigravity',
        model: 'gemini-4-neon-medium',
        defaultWorkingDir: '/home/u/botmux-boss',
      },
      {
        larkAppId: 'cli_hub',
        larkAppSecret: 'another-secret',
        name: 'hub-bot',
        cliId: 'doubao',
        model: '5',
        defaultWorkingDir: '/home/u/code-work/hub-workspace',
      },
      {
        larkAppId: 'cli_free',
        name: 'dev-free',
        cliId: 'antigravity',
        workingDir: '/home/u/code-work',
      },
    ]));

    const snap1 = buildBotRoster({
      botsJsonPath: botsJson,
      deckHome: dir,
      feishuChannelProfile: 'hub-bot',
      activeBotNames: ['hub-bot', 'hub-bot'],
      now: 1000,
    });

    expect(JSON.stringify(snap1)).not.toContain('super-secret');
    expect(snap1.bots.map(b => [b.name, b.tier, b.mode, b.isFeishuChannel, b.activeSessions])).toEqual([
      ['hub-bot', 'hub', 'fixed', true, 2],
      ['dev-free', 'free', 'picker', false, 0],
      ['botmux-boss', 'ops', 'fixed', false, 0],
    ]);
    expect(snap1.directories.map(d => [d.name, d.mode])).toEqual([
      ['hub-workspace', 'fixed'],
      ['code-work', 'picker'],
      ['botmux-boss', 'fixed'],
    ]);

    const legacyPath = join(dir, 'state', 'bot-roles.json');
    mkdirSync(join(dir, 'state'), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify({ cli_ops: { role: '旧运维', tier: 'ops', summary: 'old', updatedAt: 1 } }));

    saveBotRole(dir, 'cli_free', {
      role: '多项目机动研发',
      tier: 'free',
      summary: '随时弹选仓卡片切入任意仓库开发',
      dirNote: '全部业务与实验仓库根目录',
    }, 2000);

    // Persisted into single source ~/deck/config.json and legacy split file removed
    expect(existsSync(configPath(dir))).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
    expect(loadConfig(dir).botRoles?.cli_free?.role).toBe('多项目机动研发');
    expect(loadConfig(dir).botRoles?.cli_ops?.role).toBe('旧运维');

    const snap2 = buildBotRoster({
      botsJsonPath: botsJson,
      deckHome: dir,
      feishuChannelProfile: 'hub-bot',
      now: 2000,
    });
    const freeBot = snap2.bots.find(b => b.appId === 'cli_free')!;
    expect(freeBot.role).toBe('多项目机动研发');
    expect(freeBot.summary).toBe('随时弹选仓卡片切入任意仓库开发');
    expect(snap2.directories.find(d => d.name === 'code-work')?.note).toBe('全部业务与实验仓库根目录');

    // Auto-sync Markdown preserves surrounding manual text while replacing only the marked block
    const mdFile = join(dir, 'index.md');
    writeFileSync(mdFile, '# 顶部手写说明\n\n<!-- deck:roster:start -->\n旧内容\n<!-- deck:roster:end -->\n\n## 底部手写说明\n');
    syncBotRosterMarkdown(mdFile, snap2, loadConfig(dir));
    const mdAfter = readFileSync(mdFile, 'utf8');
    expect(mdAfter).toContain('# 顶部手写说明');
    expect(mdAfter).toContain('## 底部手写说明');
    expect(mdAfter).not.toContain('旧内容');
    expect(mdAfter).toContain('多项目机动研发');
    expect(mdAfter).toContain('doubao · 5 (high)');
  });
});
