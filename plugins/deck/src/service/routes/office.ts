import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeckServerOptions } from '../server.js';
import { personalProfile } from '../../core/config.js';
import { resolveFeishuDigestSpec } from '../../core/assistant.js';
import { feishuText } from '../../core/feishu-text.js';
import { HttpError, isStr, readJson, sendJson } from './http.js';
import type { PersonalFeishuSnapshot } from '../../scan/feishu-personal.js';
import {
  buildFallbackPersonalActions, buildPersonalTriagePrompt, officePriority, reconcilePersonalReplies,
  dismissMemorySuggestion,
  dismissPersonalAction,
  loadPersonalActionsState,
  restorePersonalAction,
  saveTriagedPersonalActions,
  visiblePersonalActions,
  type PersonalActionItem,
  type PersonalActionsState,
  type TriageCheckpoint,
} from '../../core/personal-actions.js';
import { devStoryContext, mergeActions, prepareTriage } from '../../core/triage-delta.js';
import {
  addHotMemory,
  archiveHotMemory,
  deleteHotMemory,
  discoverRepoMemories,
  listArchiveWeeks,
  loadHotMemory,
  readArchiveWeek,
  searchArchiveMemory,
  searchRepoMemories,
  updateHotMemory,
} from '../../core/personal-memory.js';
import {
  DEFAULT_DOC_TAGS,
  deleteDocMemoryItem,
  loadDocMemory,
  mergeScannedDocs,
  patchDocMemoryItem,
  queryDocMemory,
} from '../../core/doc-memory.js';
export function createOfficeRoutes(opts: DeckServerOptions, now: () => number, publish: (actions: unknown) => void) {
  // ── Personal Feishu cache & proactive doubao triage (5 min fetch / 30 min patrol) ──
  const PERSONAL_TTL_MS = 5 * 60_000;
  const TRIAGE_PATROL_MS = 30 * 60_000;
  const profile = () => personalProfile(opts.loadConfig());
  const digestKey = (cfg = opts.loadConfig()) => JSON.stringify([personalProfile(cfg), cfg.feishuDigest]);
  let cacheProfile = profile();
  let personalCache: PersonalFeishuSnapshot | undefined;
  let personalInflight: Promise<PersonalFeishuSnapshot | undefined> | undefined;
  let triageInflight: Promise<void> | undefined;

  const actionsPayload = () => {
    const st = loadPersonalActionsState(opts.deckHome);
    const { active, dismissed } = visiblePersonalActions(st);
    return {
      active: active.map(x => ({ ...x, title: feishuText(x.title), who: feishuText(x.who),
        detail: feishuText(x.detail), tier: officePriority(x, now()) })),
      dismissed: dismissed.map(x => ({ ...x, title: feishuText(x.title), who: feishuText(x.who) })),
      storyline: st.storyline ?? [],
      memorySuggestions: st.memorySuggestions ?? [],
      updatedAt: st.updatedAt,
      engine: st.engine,
      running: Boolean(triageInflight),
      metrics: st.triage?.metrics,
    };
  };

  const publishActions = () => {
    const actions = actionsPayload();
    publish(actions);
    return actions;
  };

  const trackedRepoRoots = (): string[] => {
    const roots = new Set<string>();
    for (const p of opts.loadConfig().repos ?? []) if (p) roots.add(p);
    for (const r of opts.engine.current()?.repos ?? []) if (r.path) roots.add(r.path);
    return [...roots];
  };

  const memoryPayload = () => {
    const hot = loadHotMemory(opts.deckHome);
    const archives = listArchiveWeeks(opts.deckHome);
    const repoMemories = discoverRepoMemories(trackedRepoRoots(), 25);
    const st = loadPersonalActionsState(opts.deckHome);
    const existing = new Set(hot.entries.map(x => x.trim()));
    const suggestions = (st.memorySuggestions ?? []).filter(x => !existing.has(x.trim()));
    return { ...hot, archives, repoMemories, suggestions };
  };

  const reconcileDebts = (snap: PersonalFeishuSnapshot, items: PersonalActionItem[], prev: PersonalActionsState) => {
    const open = prev.items.filter(x => x.source === 'promise-debt' && x.status !== 'resolved' &&
      !items.some(y => y.groupKey === x.groupKey));
    return [...items, ...reconcilePersonalReplies(snap, open).filter(x => open.some(y => x.id === y.id))];
  };

  // A cached model item can annotate a current request, but must not mask a
  // different, newer request in the same conversation. Recompute local P0
  // signals and promise debts from all messages, even on a cache hit.
  const materialize = (
    snap: PersonalFeishuSnapshot, modelItems: PersonalActionItem[], prev: PersonalActionsState,
    unavailable: Set<string>, quick = false,
  ) => {
    const t = now();
    const current = buildFallbackPersonalActions(snap, t);
    const annotations = reconcilePersonalReplies(snap, modelItems).filter(x =>
      !x.groupKey || !current.some(y => y.groupKey === x.groupKey && x.id !== y.id &&
        (y.createdAt >= x.createdAt || officePriority(y, t) === 'P0' || y.source === 'promise-debt')));
    const reconciled = reconcileDebts(snap, mergeActions(annotations, current), prev);
    const preserved = prev.items.filter(x => x.source !== 'promise-debt' && !x.startAt &&
      ((quick && !prev.triage && !x.groupKey) || unavailable.has(x.source) || x.status === 'resolved') &&
      (x.status !== 'resolved' || t - x.createdAt < 3 * 86400000));
    return mergeActions(reconciled, preserved);
  };

  const loadPersonal = (force = false, waitForScan = false): Promise<PersonalFeishuSnapshot | undefined> => {
    if (!opts.fetchPersonal) return Promise.resolve(undefined);
    const currentProfile = profile();
    if (currentProfile !== cacheProfile) {
      cacheProfile = currentProfile;
      personalCache = undefined;
      // Discard a late scan before fetching with the new application identity.
      if (personalInflight) return personalInflight.then(() => loadPersonal(true, waitForScan));
    }
    const fresh = personalCache && now() - personalCache.at < PERSONAL_TTL_MS;
    if (!force && fresh) return Promise.resolve(personalCache);
    if (!personalInflight) {
      personalInflight = opts.fetchPersonal()
        .then(snap => {
          if (currentProfile !== profile()) return undefined;
          // Persist direct replies before waiting on optional language-model triage.
          const st = loadPersonalActionsState(opts.deckHome);
          const { previous, retained, unavailable } = prepareTriage(snap, devStoryContext(), st.triage);
          if (previous?.digest && !snap.digest) snap.digest = previous.digest;
          const current = materialize(snap, retained, st, unavailable, true);
          saveTriagedPersonalActions(opts.deckHome, current, st.engine ?? '快速初筛', now());
          personalCache = snap;
          return snap;
        })
        .catch(err => {
          console.error('[deck] personal feishu scan failed:', (err as Error).message);
          return undefined;
        })
        .finally(() => { personalInflight = undefined; });
    }
    if (!force && !waitForScan && personalCache) return Promise.resolve(personalCache);
    return waitForScan ? personalInflight : personalInflight.then(s => s ?? personalCache);
  };

  const runPersonalTriage = async (forceFetch = false, triageOpts?: { force?: boolean; notifyForce?: boolean; digest?: boolean }): Promise<void> => {
    if (!opts.fetchPersonal) return;
    if (triageInflight) {
      if (!triageOpts?.force) return triageInflight;
      await triageInflight;
      if (triageInflight) return triageInflight;
    }
    triageInflight = (async () => {
      const snap = await loadPersonal(forceFetch, true);
      if (!snap) return;
      const cfg = opts.loadConfig();
      const requested = digestKey(cfg);
      if (resolveFeishuDigestSpec(cfg) && (opts.triagePersonal || (triageOpts?.digest && opts.digestPersonal))) {
        const st = loadPersonalActionsState(opts.deckHome);
        const dev = devStoryContext(opts.engine.current());
        const hot = loadHotMemory(opts.deckHome).entries;
        const repos = discoverRepoMemories(trackedRepoRoots(), 12);
        const plan = prepareTriage(snap, dev, st.triage, { hot, repos, engine: cfg.feishuDigest });
        const { delta, context, scope, records, fingerprint, previous, retained } = plan;
        const metrics = { ...(st.triage?.metrics ?? { skippedUnchangedCount: 0, estimatedSavedCalls: 0, estimatedSavedTokens: 0 }) };
        // Estimate input tokens only, at about three UTF-8 bytes per token.
        const fullBytes = Buffer.byteLength(buildPersonalTriagePrompt(snap, dev, hot, repos));
        if (previous?.fingerprint === fingerprint && !triageOpts?.force) {
          metrics.skippedUnchangedCount++;
          metrics.estimatedSavedCalls++;
          metrics.estimatedSavedTokens += Math.ceil(fullBytes / 3);
          saveTriagedPersonalActions(opts.deckHome, st.items, st.engine, now(), undefined, undefined, { ...previous, metrics });
          return;
        }
        if (previous?.fingerprint === fingerprint) {
          context.reviewDigest = previous.digest?.text || retained.map(x => x.title).join('、') || '暂无待办';
        }
        const prompt = buildPersonalTriagePrompt(delta, context, plan.hot, plan.repos);
        let result;
        try { result = await opts.triagePersonal?.(delta, context, prompt); }
        catch (err) { console.error('[deck] personal triage failed:', (err as Error).message); }
        // Do not commit a failed or superseded pass. The quick scan has
        // already saved local actions and the next patrol will retry the delta.
        if (personalCache !== snap || requested !== digestKey()) return;
        if (triageOpts?.digest && !result?.digest && (!opts.triagePersonal || !previous?.digest) && opts.digestPersonal) {
          // The legacy text-only fallback must obey the same delta boundary.
          const digest = await opts.digestPersonal(delta).catch(() => undefined);
          if (personalCache !== snap || requested !== digestKey()) return;
          if (digest) {
            snap.digest = { text: digest, updatedAt: now() };
            // A text-only success cannot mark a failed structured pass as complete.
            if (result || !opts.triagePersonal) result = { items: [], ...result, digest };
          }
        }
        if (result) {
          const current = loadPersonalActionsState(opts.deckHome);
          const modelItems = mergeActions(result.items, retained);
          const digest = result.digest ? { text: result.digest, updatedAt: now() } : previous?.digest;
          metrics.estimatedSavedTokens += Math.max(0, Math.floor((fullBytes - Buffer.byteLength(prompt)) / 3));
          const checkpoint: TriageCheckpoint = { scope, fingerprint, records, modelItems, digest, metrics };
          const stories = result.storyline ?? [];
          const oldStories = previous ? current.storyline.filter(x => !stories.some(y => x.id === y.id || x.topic === y.topic)) : [];
          const suggestions = [...new Set([...(result.memorySuggestions ?? []), ...(previous ? current.memorySuggestions ?? [] : [])])];
          const items = materialize(snap, modelItems, current, plan.unavailable);
          saveTriagedPersonalActions(opts.deckHome, items, result.engine ?? st.engine, now(),
            [...stories, ...oldStories].slice(0, 8), suggestions.slice(0, 6), checkpoint);
          snap.digest = digest;
        }
      }
      if (triageOpts?.notifyForce && opts.notifier?.notifyPersonalTriage) {
        void opts.notifier.notifyPersonalTriage({ force: true });
      }
    })().finally(() => { triageInflight = undefined; });
    return triageInflight;
  };

  let docSyncInflight: Promise<{ added: number; updated: number; error?: string }> | undefined;
  const DOC_SYNC_PATROL_MS = 15 * 60_000;
  const runDocSync = (syncOpts?: { since?: string; maxPages?: number }): Promise<{ added: number; updated: number; error?: string }> => {
    if (!opts.fetchRecentDocs) return Promise.resolve({ added: 0, updated: 0, error: '未启用飞书文档同步' });
    if (docSyncInflight) return docSyncInflight;
    docSyncInflight = (async () => {
      try {
        const res = await opts.fetchRecentDocs!(syncOpts);
        if (res.error && res.docs.length === 0) {
          mergeScannedDocs(opts.deckHome, [], { now: now(), markSynced: false, syncError: res.error });
          return { added: 0, updated: 0, error: res.error };
        }
        const merged = mergeScannedDocs(opts.deckHome, res.docs, {
          now: now(),
          markSynced: true,
          syncError: res.error,
        });
        return { added: merged.added, updated: merged.updated, ...(res.error ? { error: res.error } : {}) };
      } catch (err) {
        const msg = (err as Error).message || '文档同步失败';
        mergeScannedDocs(opts.deckHome, [], { now: now(), markSynced: false, syncError: msg });
        return { added: 0, updated: 0, error: msg };
      }
    })().finally(() => { docSyncInflight = undefined; });
    return docSyncInflight;
  };

  const docsPayload = (filter: { q?: string; tag?: string; scope?: 'all' | 'mine' | 'external' | 'pinned'; limit?: number } = {}) => {
    const state = loadDocMemory(opts.deckHome);
    const result = queryDocMemory(state, filter);
    return {
      items: result.items,
      total: result.total,
      allCount: state.items.length,
      tags: result.tags,
      defaultTags: [...(opts.loadConfig().docRules ?? []).map(r => r.tag), ...DEFAULT_DOC_TAGS],
      lastSyncedAt: state.lastSyncedAt ?? null,
      lastSyncError: state.lastSyncError ?? null,
      syncing: Boolean(docSyncInflight),
      canSync: Boolean(opts.fetchRecentDocs),
    };
  };


  async function officeApi(req: IncomingMessage, res: ServerResponse, method: string, path: string, q: URLSearchParams) {
    let m: RegExpExecArray | null;
    if (method === 'GET' && path === '/api/docs') {
      const scopeRaw = (q.get('scope') ?? 'all').trim();
      const scope = (scopeRaw === 'mine' || scopeRaw === 'external' || scopeRaw === 'pinned') ? scopeRaw : 'all';
      const limit = Number(q.get('limit')) || 200;
      return sendJson(res, 200, {
        ok: true,
        ...docsPayload({ q: q.get('q') ?? undefined, tag: q.get('tag') ?? undefined, scope, limit }),
      });
    }

    if (method === 'POST' && path === '/api/docs/sync') {
      if (!opts.fetchRecentDocs) throw new HttpError(503, 'docs_sync_unavailable', '未启用飞书文档同步');
      const body = await readJson(req);
      const since = isStr(body.since) && /^\d+[dmy]$/.test(body.since.trim()) ? body.since.trim() : '30d';
      const maxPages = typeof body.maxPages === 'number' && Number.isFinite(body.maxPages) ? Math.max(1, Math.min(5, Math.floor(body.maxPages))) : 3;
      const syncRes = await runDocSync({ since, maxPages });
      if (syncRes.error && syncRes.added === 0 && syncRes.updated === 0) {
        throw new HttpError(502, 'docs_sync_failed', syncRes.error);
      }
      return sendJson(res, 200, { ok: true, sync: syncRes, ...docsPayload() });
    }

    if (method === 'POST' && path === '/api/docs') {
      const body = await readJson(req);
      const urlRaw = isStr(body.url) ? body.url.trim() : '';
      if (!urlRaw || !/^https?:\/\//i.test(urlRaw)) throw new HttpError(400, 'bad_url', '请输入以 http:// 或 https:// 开头的文档链接');
      const titleRaw = isStr(body.title) ? body.title.trim() : '';
      const tagRaw = isStr(body.tag) ? body.tag.trim() : undefined;
      const noteRaw = isStr(body.note) ? body.note.trim() : undefined;
      const isFeishuUrl = /^https?:\/\/[^/]*(?:feishu\.cn|larkoffice\.com|larksuite\.com)\//i.test(urlRaw);
      const merged = mergeScannedDocs(opts.deckHome, [{
        url: urlRaw,
        title: titleRaw || urlRaw,
        source: isFeishuUrl ? 'feishu' : 'external',
        docType: isFeishuUrl ? 'docx' : 'link',
        isMine: false,
        lastOpenedAt: now(),
        ...(tagRaw ? { tag: tagRaw } : {}),
        ...(noteRaw ? { note: noteRaw } : {}),
      }], { now: now() });
      return sendJson(res, 200, { ok: true, added: merged.added, ...docsPayload() });
    }

    if (method === 'PATCH' && path === '/api/docs') {
      const body = await readJson(req);
      const key = (isStr(body.key) ? body.key : q.get('key') ?? '').trim();
      if (!key) throw new HttpError(400, 'bad_key', '缺少文档 key');
      try {
        const item = patchDocMemoryItem(opts.deckHome, key, {
          ...(isStr(body.tag) ? { tag: body.tag } : {}),
          ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
          ...(body.note === null || isStr(body.note) ? { note: body.note as string | null } : {}),
          ...(isStr(body.title) ? { title: body.title } : {}),
        });
        return sendJson(res, 200, { ok: true, item, ...docsPayload() });
      } catch (err) {
        throw new HttpError(400, 'bad_doc_patch', (err as Error).message);
      }
    }

    if (method === 'DELETE' && path === '/api/docs') {
      let key = (q.get('key') ?? '').trim();
      if (!key) {
        const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
        if (isStr(body.key)) key = body.key.trim();
      }
      if (!key) throw new HttpError(400, 'bad_key', '缺少文档 key');
      const removed = deleteDocMemoryItem(opts.deckHome, key);
      if (!removed) throw new HttpError(404, 'not_found', '找不到这条文档记忆');
      return sendJson(res, 200, { ok: true, ...docsPayload() });
    }

    if (method === 'GET' && path === '/api/personal') {
      if (!opts.fetchPersonal) return sendJson(res, 200, { ok: true, enabled: false, personal: null, actions: actionsPayload(), memory: memoryPayload() });
      const force = q.get('refresh') === '1' || q.get('refresh') === 'true';
      const personal = await loadPersonal(force);
      return sendJson(res, 200, { ok: true, enabled: true, personal: personal ? { ...personal, sentByMe: undefined } : null, actions: actionsPayload(), memory: memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/triage') {
      if (!opts.fetchPersonal) throw new HttpError(503, 'personal_unavailable', '未启用个人飞书聚合');
      await runPersonalTriage(true, { force: true });
      return sendJson(res, 200, { ok: true, personal: personalCache ? { ...personalCache, sentByMe: undefined } : null, actions: actionsPayload(), memory: memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/push') {
      if (!opts.notifier?.notifyPersonalTriage) throw new HttpError(503, 'notify_unavailable', '未启用飞书私聊推送');
      const pushed = await opts.notifier.notifyPersonalTriage({ force: true });
      if (!pushed) throw new HttpError(400, 'push_failed', '推送失败：请检查设置里的「开启私聊提醒」和飞书通道配置');
      return sendJson(res, 200, { ok: true, message: '已将最新故事线与待处理卡片推送到你的飞书私聊' });
    }

    if (method === 'GET' && path === '/api/personal/memory') {
      return sendJson(res, 200, { ok: true, ...memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/memory') {
      const body = await readJson(req);
      if (!isStr(body.text) || !body.text.trim()) throw new HttpError(400, 'bad_memory', '记忆内容不能为空');
      try {
        addHotMemory(opts.deckHome, body.text);
        dismissMemorySuggestion(opts.deckHome, body.text);
      } catch (err) {
        throw new HttpError(400, 'bad_memory', (err as Error).message);
      }
      return sendJson(res, 200, { ok: true, ...memoryPayload() });
    }

    if (method === 'POST' && path === '/api/personal/memory/suggestions/dismiss') {
      const body = await readJson(req);
      if (!isStr(body.text) || !body.text.trim()) throw new HttpError(400, 'bad_memory', '缺少要忽略的建议');
      dismissMemorySuggestion(opts.deckHome, body.text);
      return sendJson(res, 200, { ok: true, ...memoryPayload() });
    }

    if (method === 'GET' && path === '/api/personal/memory/archive') {
      const week = (q.get('week') ?? '').trim();
      const query = (q.get('q') ?? '').trim();
      try {
        if (query) {
          return sendJson(res, 200, {
            ok: true,
            query,
            results: searchArchiveMemory(opts.deckHome, query),
            repoHits: searchRepoMemories(trackedRepoRoots(), query, 25),
          });
        }
        if (week) {
          return sendJson(res, 200, { ok: true, week, results: readArchiveWeek(opts.deckHome, week) });
        }
        const weeks = listArchiveWeeks(opts.deckHome);
        const latest = weeks[0]?.week;
        return sendJson(res, 200, {
          ok: true,
          week: latest ?? '',
          archives: weeks,
          results: latest ? readArchiveWeek(opts.deckHome, latest) : [],
        });
      } catch (err) {
        throw new HttpError(400, 'bad_archive', (err as Error).message);
      }
    }

    if (method === 'POST' && (m = /^\/api\/personal\/memory\/(\d+)\/archive$/.exec(path))) {
      const idx = Number(m[1]);
      try {
        const tz = opts.loadConfig().timezone || 'Asia/Shanghai';
        const archived = archiveHotMemory(opts.deckHome, idx, now(), tz);
        return sendJson(res, 200, { ok: true, archivedWeek: archived.archivedWeek, ...memoryPayload() });
      } catch (err) {
        throw new HttpError(400, 'bad_memory', (err as Error).message);
      }
    }

    if ((m = /^\/api\/personal\/memory\/(\d+)$/.exec(path))) {
      const idx = Number(m[1]);
      if (method === 'PATCH') {
        const body = await readJson(req);
        if (!isStr(body.text) || !body.text.trim()) throw new HttpError(400, 'bad_memory', '记忆内容不能为空');
        try { updateHotMemory(opts.deckHome, idx, body.text); } catch (err) {
          throw new HttpError(400, 'bad_memory', (err as Error).message);
        }
        return sendJson(res, 200, { ok: true, ...memoryPayload() });
      }
      if (method === 'DELETE') {
        try { deleteHotMemory(opts.deckHome, idx); } catch (err) {
          throw new HttpError(400, 'bad_memory', (err as Error).message);
        }
        return sendJson(res, 200, { ok: true, ...memoryPayload() });
      }
    }

    if (method === 'POST' && (m = /^\/api\/personal\/actions\/([^/]+)\/(dismiss|restore)$/.exec(path))) {
      const id = decodeURIComponent(m[1]);
      if (m[2] === 'dismiss') dismissPersonalAction(opts.deckHome, id, now());
      else restorePersonalAction(opts.deckHome, id);
      const actions = publishActions();
      return sendJson(res, 200, { ok: true, actions, attentionInbox: opts.engine.current()?.attentionInbox });
    }

    if (method === 'POST' && path === '/api/personal/digest') {
      if (!opts.fetchPersonal) throw new HttpError(503, 'personal_unavailable', '未启用个人飞书聚合');
      await runPersonalTriage(false, { digest: true });
      const personal = personalCache;
      if (!personal) throw new HttpError(503, 'personal_empty', '暂未拉取到个人飞书消息');
      if (!personal.digest) {
        const parts = [
          personal.meetings.length ? `近 7 天会议 ${personal.meetings.length} 场` : '',
          personal.atMe.length ? `跨群 @你 ${personal.atMe.length} 条（其中待回复 ${personal.atMe.filter(x => x.needsReply).length} 条）` : '',
          personal.dms.length ? `近 48h 私聊 ${personal.dms.length} 条` : '',
          personal.tasks.length ? `未完成待办 ${personal.tasks.length} 项` : '',
          personal.approvals.length ? `待审批 ${personal.approvals.length} 项` : '',
        ].filter(Boolean);
        const text = parts.length ? parts.join('；') : '近期暂无需要关注的飞书消息。';
        personal.digest = { text, updatedAt: now() };
      }
      return sendJson(res, 200, { ok: true, digest: personal.digest, personal: { ...personal, sentByMe: undefined }, actions: actionsPayload() });
    }

    throw new HttpError(404, 'not_found', '没有这个接口');
  }
  return { officeApi, publishActions, loadPersonal, runPersonalTriage, runDocSync, TRIAGE_PATROL_MS, DOC_SYNC_PATROL_MS };
}
