import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteDocMemoryItem,
  docMemoryMarkdownPath,
  inferDocTag,
  loadDocMemory,
  mergeScannedDocs,
  patchDocMemoryItem,
  queryDocMemory,
} from '../../plugins/deck/src/core/doc-memory.js';
import { fetchRecentOpenedFeishuDocs } from '../../plugins/deck/src/scan/feishu-docs.js';
import { startDeckServer, type DeckServer } from '../../plugins/deck/src/service/server.js';
import { createMcpHandler } from '../../plugins/deck/src/mcp/server.js';
import { loadConfig, saveConfig } from '../../plugins/deck/src/core/config.js';
import { createStore } from '../../plugins/deck/src/core/store.js';

const dirs: string[] = [];
const servers: DeckServer[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

describe('doc memory store & auto-tagging', () => {
  it('classifies rough tags strictly from title/docType without reading body', () => {
    expect(inferDocTag('财务AI工作台-隔日会', 'wiki')).toBe('会议纪要');
    expect(inferDocTag('集团职能 10、11 月账期任务数变化与重跑问题', 'docx')).toBe('财务AI工作台');
    expect(inferDocTag('Project 模板 MCP Server 快速配置 CLI 开发技术方案', 'docx')).toBe('AI工具与Agent');
    expect(inferDocTag('公司 AI 办公政策变动解读与高 ROI 使用指南', 'wiki')).toBe('AI工具与Agent');
    expect(inferDocTag('办公合规安全制度公告', 'docx')).toBe('政策与公告');
    expect(inferDocTag('季度排期与质量规划', 'docx')).toBe('产品PRD');
    expect(inferDocTag('极简技术方案模板', 'docx')).toBe('技术方案');
    expect(inferDocTag('杂记', 'docx')).toBe('日常资料');
  });

  it('merges scanned docs, preserves locked user tags and pins, and writes markdown index', () => {
    const dir = makeTempDir('deck-doc-mem-');
    const first = mergeScannedDocs(dir, [
      {
        token: 'doc_a',
        title: '集团职能账期重跑排查',
        url: 'https://bytedance.larkoffice.com/docx/doc_a?from=chat',
        docType: 'docx',
        ownerId: 'ou_me',
        ownerName: '陆云烽',
        isMine: true,
        lastOpenedAt: 1_700_000_000_000,
      },
      {
        token: 'wiki_b',
        title: 'AI Agent 架构参考',
        url: 'https://bytedance.larkoffice.com/wiki/wiki_b',
        docType: 'wiki',
        ownerId: 'ou_other',
        ownerName: '张三',
        isMine: false,
        isCrossTenant: true,
        lastOpenedAt: 1_700_000_100_000,
      },
    ], { now: 1_700_000_200_000, markSynced: true });

    expect(first.added).toBe(2);
    expect(first.state.items).toHaveLength(2);
    expect(first.state.items[0].url).toBe('https://bytedance.larkoffice.com/wiki/wiki_b');
    expect(first.state.items[1].url).toBe('https://bytedance.larkoffice.com/docx/doc_a');
    expect(existsSync(docMemoryMarkdownPath(dir))).toBe(true);
    const md = readFileSync(docMemoryMarkdownPath(dir), 'utf8');
    expect(md).toContain('集团职能账期重跑排查');
    expect(md).toContain('AI Agent 架构参考');

    // User overrides tag & pins doc_a
    const patched = patchDocMemoryItem(dir, 'feishu:doc_a', { tag: '重点跟进', pinned: true, note: '周会要讲' });
    expect(patched.tag).toBe('重点跟进');
    expect(patched.tagLocked).toBe(true);
    expect(patched.pinned).toBe(true);

    // Subsequent sync updates open time/count but MUST NOT overwrite locked tag or pin
    const second = mergeScannedDocs(dir, [{
      token: 'doc_a',
      title: '集团职能账期重跑排查（更新）',
      url: 'https://bytedance.larkoffice.com/docx/doc_a',
      docType: 'docx',
      isMine: true,
      lastOpenedAt: 1_700_000_500_000,
    }], { now: 1_700_000_600_000, markSynced: true });

    expect(second.added).toBe(0);
    expect(second.updated).toBe(1);
    const reloaded = loadDocMemory(dir);
    expect(reloaded.items[0].key).toBe('feishu:doc_a'); // pinned floats to top
    expect(reloaded.items[0].tag).toBe('重点跟进');
    expect(reloaded.items[0].openCount).toBe(2);

    // Search & filter
    const ext = queryDocMemory(reloaded, { scope: 'external', q: '张三' });
    expect(ext.total).toBe(1);
    expect(ext.items[0].key).toBe('feishu:wiki_b');

    expect(deleteDocMemoryItem(dir, 'feishu:wiki_b')).toBe(true);
    expect(loadDocMemory(dir).items).toHaveLength(1);
  });
});

describe('Feishu recent-opened docs scanner (metadata only)', () => {
  it('parses lark-cli drive +search output across pages and marks isMine accurately', async () => {
    const calls: string[][] = [];
    const exec = async (_bin: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'auth') {
        return { code: 0, stdout: JSON.stringify({ identities: { user: { openId: 'ou_owner_1' } } }), stderr: '' };
      }
      if (!args.includes('--page-token')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              has_more: true,
              page_token: 'p2',
              results: [{
                entity_type: 'WIKI',
                title_highlighted: '<h>外部</h>架构指南',
                result_meta: {
                  token: 'wik1',
                  url: 'https://bytedance.larkoffice.com/wiki/wik1',
                  doc_types: 'DOCX',
                  owner_id: 'ou_other_2',
                  owner_name: '李四',
                  last_open_time: 1796988936,
                  update_time: 1796974107,
                  is_cross_tenant: true,
                },
              }],
            },
          }),
          stderr: '[lark-cli] [WARN] proxy detected',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            has_more: false,
            results: [{
              entity_type: 'DOC',
              title_highlighted: '我的技术方案',
              result_meta: {
                token: 'doc2',
                url: 'https://bytedance.larkoffice.com/docx/doc2',
                doc_types: 'DOCX',
                owner_id: 'ou_owner_1',
                owner_name: '陆云烽',
                last_open_time: 1796988000,
              },
            }],
          },
        }),
        stderr: '',
      };
    };

    const res = await fetchRecentOpenedFeishuDocs(exec, { profile: 'doujie', since: '7d', maxPages: 3 });
    expect(res.error).toBeUndefined();
    expect(res.docs).toHaveLength(2);
    expect(res.docs[0]).toMatchObject({
      token: 'wik1',
      title: '外部架构指南',
      docType: 'wiki',
      isMine: false,
      isCrossTenant: true,
      ownerName: '李四',
    });
    expect(res.docs[1]).toMatchObject({
      token: 'doc2',
      title: '我的技术方案',
      docType: 'docx',
      isMine: true,
    });
    // Never invokes docs +fetch
    expect(calls.some(a => a.includes('+fetch'))).toBe(false);
  });
});

describe('Deck server /api/docs routes & deck_docs MCP tool', () => {
  it('supports sync, manual external add, tag patch, delete, and MCP search', async () => {
    const dir = makeTempDir('deck-doc-api-');
    const store = createStore({ home: dir });
    const cfg = loadConfig(dir);
    const engine = {
      current: () => ({ at: Date.now(), health: { herdr: 'ok', botmux: 'ok', git: 'ok' }, agents: [], repos: [], branches: [], cards: [], attention: [] }),
      tick: async () => ({ snapshot: engine.current(), events: [] }),
    } as any;
    const srv = await startDeckServer({
      port: 0,
      host: '127.0.0.1',
      deckHome: dir,
      pluginHome: dir,
      store,
      engine,
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      loadConfig: () => cfg,
      saveConfig: () => {},
      recap: { recapRange: () => ({ from: 0, to: 0, label: 'today' }), buildRecap: () => ({} as any) },
      fetchRecentDocs: async () => ({
        docs: [{
          token: 'wik_live',
          title: '财务AI工作台接口清单',
          url: 'https://bytedance.larkoffice.com/wiki/wik_live',
          docType: 'wiki',
          ownerName: '王五',
          isMine: false,
          lastOpenedAt: Date.now(),
        }],
      }),
      disableLoop: true,
    });
    servers.push(srv);

    const base = `http://127.0.0.1:${srv.port}`;
    const headers = { cookie: `deck_token=${srv.webToken}`, 'content-type': 'application/json', 'x-deck-csrf': '1' };

    // Sync Feishu docs
    const syncRes = await fetch(`${base}/api/docs/sync`, { method: 'POST', headers, body: '{}' });
    expect(syncRes.status).toBe(200);
    const syncJson = await syncRes.json() as any;
    expect(syncJson.sync.added).toBe(1);
    expect(syncJson.items[0].tag).toBe('财务AI工作台');

    // Add manual external link
    const addRes = await fetch(`${base}/api/docs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'https://github.com/dickwu/apple-design-skill', title: 'Apple Design Skill', tag: 'AI工具与Agent' }),
    });
    expect(addRes.status).toBe(200);
    const addJson = await addRes.json() as any;
    expect(addJson.allCount).toBe(2);

    // Patch tag + note
    const patchRes = await fetch(`${base}/api/docs`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ key: 'feishu:wik_live', tag: '核心接口', pinned: true, note: '联调参考' }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = await patchRes.json() as any;
    expect(patchJson.item.tag).toBe('核心接口');
    expect(patchJson.item.pinned).toBe(true);

    // MCP deck_docs tool finds it immediately
    saveConfig(dir, { ...cfg, allowPersonalTools: true });
    const mcp = createMcpHandler({ store, exec: async () => ({ code: 0, stdout: '', stderr: '' }), env: {}, cwd: dir });
    const mcpReply = await mcp.handle({
      id: 1,
      method: 'tools/call',
      params: { name: 'deck_docs', arguments: { q: '核心接口' } },
    }) as any;
    const text = mcpReply.result.content[0].text as string;
    expect(text).toContain('财务AI工作台接口清单');
    expect(text).toContain('https://bytedance.larkoffice.com/wiki/wik_live');

    // Delete external link
    const delRes = await fetch(`${base}/api/docs?key=${encodeURIComponent('url:https://github.com/dickwu/apple-design-skill')}`, {
      method: 'DELETE',
      headers,
    });
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json() as any;
    expect(delJson.allCount).toBe(1);
  });
});
