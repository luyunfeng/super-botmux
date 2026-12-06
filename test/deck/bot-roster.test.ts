import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBotRoster, saveBotRole } from '../../plugins/deck/src/core/bot-roster.js';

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

    saveBotRole(dir, 'cli_free', {
      role: '多项目机动研发',
      tier: 'free',
      summary: '随时弹选仓卡片切入任意仓库开发',
      dirNote: '全部业务与实验仓库根目录',
    }, 2000);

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
  });
});
