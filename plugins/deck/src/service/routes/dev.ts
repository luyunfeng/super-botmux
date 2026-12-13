import type { IncomingMessage, ServerResponse } from 'node:http';
import { canonicalPath } from '../../core/paths.js';
import { inspectDirty, commitReviewed } from '../../core/dirty-guard.js';
import { cleanupBranch } from '../../scan/git.js';
import type { DeckSnapshot } from '../../types.js';
import type { DeckServerOptions } from '../server.js';
import { HttpError, isStr, readJson, sendJson } from './http.js';

export async function devApi(opts: DeckServerOptions, now: () => number, snap: DeckSnapshot,
  req: IncomingMessage, res: ServerResponse, method: string, path: string) {
  const cfg = opts.loadConfig();
  if (method === 'GET' && path === '/api/branches/report') {
    return sendJson(res, 200, { branches: snap.branches.filter(b => b.cleanup) });
  }
  if (method !== 'POST') throw new HttpError(405, 'method', '仅允许 POST');
  const body = await readJson(req);
  const b = snap.branches.find(x => x.repo === body.repo && x.name === body.branch);
  if (!b || !b.cleanup || b.agents.some(k => snap.agents.some(a => a.key === k && a.status === 'working')))
    throw new HttpError(409, 'busy', '工作区不可用或仍有任务运行');
  const dir = b.worktree || b.repo;
  if (canonicalPath(dir) !== dir) throw new HttpError(409, 'moved', '目录已变化，请重新扫描');
  const route = cfg.projectRoutes?.find(r => canonicalPath(r.repo) === b.repo);
  try {
    if (path === '/api/branches/cleanup') {
      if (b.cleanup === 'C' || body.confirm !== true || body.head !== b.head || body.tier !== b.cleanup)
        throw new HttpError(409, 'unsafe', '请重新确认分支版本及清理级别');
      return sendJson(res, 200, await cleanupBranch(opts.exec, b.repo, b.name, b.head, b.cleanup, now()));
    }
    if (!snap.attentionInbox?.some(item => item.dirtyPath === dir))
      throw new HttpError(409, 'active', '仅处理已闲置两小时的工作区');
    if (path === '/api/dirty/inspect') {
      if (body.test === true && !route?.test?.length) throw new HttpError(400, 'no_test', '项目未配置单测命令');
      return sendJson(res, 200, { ...await inspectDirty(opts.exec, dir, body.test === true ? route?.test : undefined), canTest: !!route?.test?.length });
    }
    if (path === '/api/dirty/commit' && body.confirm === true && isStr(body.message) && isStr(body.fingerprint)) {
      return sendJson(res, 200, await commitReviewed(opts.exec, dir, body.fingerprint, body.message));
    }
    throw new HttpError(400, 'confirmation', '需要明确确认');
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(409, 'git', (e as Error).message);
  }
}
