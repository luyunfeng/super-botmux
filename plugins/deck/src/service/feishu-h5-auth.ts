// Feishu H5 Web App JSAPI login for Deck (mirrors Botmux dashboard h5-auth protocol).
// Verifies the user's open_id / union_id against the owner allowlist and mints the deck_token cookie.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface DeckFeishuH5Config {
  enabled: boolean;
  appId: string;
  appSecret: string;
  allowedOpenIds: string[];
  allowedUnionIds: string[];
  openApiBase?: string;
}

export interface DeckFeishuH5Identity {
  openId: string;
  unionId?: string;
}

export type DeckFeishuH5Exchanger = (code: string) => Promise<DeckFeishuH5Identity>;

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{6,128}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{6,128}$/;
const DEFAULT_OPEN_API = 'https://open.feishu.cn';
const EXCHANGE_TIMEOUT_MS = 8_000;

export function safeDeckReturnTo(value: string | null | undefined): '/hub' | '/' | '/architecture' {
  const clean = (value ?? '').trim();
  if (clean === '/' || clean === '/architecture') return clean;
  return '/hub';
}

// Feishu cards and the embedded plugin page must not copy the long-lived
// browser credential into the client's URL history when H5 login is available.
export function deckWebLink(base: string, useH5: boolean, webToken: string): string | undefined {
  if (!URL.canParse(base)) return undefined;
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
  url.pathname = url.pathname.replace(/\/+$/, '') + '/';
  url.hash = '';
  url.search = useH5 ? '' : '?t=' + encodeURIComponent(webToken);
  return url.href;
}

export function isFeishuClientUserAgent(ua: string | undefined): boolean {
  return Boolean(ua && /\b(?:Lark|Feishu)(?:Shell)?\b/i.test(ua));
}

function parseSimpleEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().replace(/^export\s+/, '');
    const v = line.slice(eq + 1).trim();
    const quoted = /^(["'])(.*)\1\s*(?:#.*)?$/.exec(v);
    out[k] = quoted ? quoted[2] : v.split('#', 1)[0].trim();
  }
  return out;
}

// Match Dashboard's configured entry path. Never let the browser choose the
// path which receives a single-use code, even on the fixed loopback origin.
export function dashboardH5EntryPath(value?: string): string {
  const path = value?.trim() ?? '';
  return /^\/[A-Za-z0-9/_-]{1,127}$/.test(path) && !path.includes('//')
    ? path.replace(/\/$/, '') : '/auth/feishu';
}

export function dashboardConnection(envText: string, env: NodeJS.ProcessEnv) {
  const file = parseSimpleEnv(envText);
  const get = (key: string) => env[key]?.trim() ?? file[key];
  const port = Number(get('BOTMUX_DASHBOARD_PORT'));
  return {
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 7891,
    h5Enabled: get('BOTMUX_DASHBOARD_FEISHU_H5_ENABLED')?.toLowerCase() === 'true',
    h5EntryPath: dashboardH5EntryPath(get('BOTMUX_DASHBOARD_FEISHU_H5_ENTRY_PATH')),
  };
}

/**
 * Resolve Deck's Feishu H5 auth credentials from ~/.botmux/bots.json + ~/.botmux/.env.
 * Fails closed (enabled=false) whenever appId, appSecret, or allowlist is missing.
 */
export function resolveDeckFeishuH5Config(opts: {
  botsJsonPath?: string;
  preferredBot?: string;
  envFilePath?: string;
}): DeckFeishuH5Config {
  const allowedOpenIds = new Set<string>();
  const allowedUnionIds = new Set<string>();
  let appId = '';
  let appSecret = '';

  if (opts.envFilePath && existsSync(opts.envFilePath)) {
    try {
      const envMap = parseSimpleEnv(readFileSync(opts.envFilePath, 'utf8'));
      if (envMap.BOTMUX_DASHBOARD_FEISHU_H5_APP_ID) appId = envMap.BOTMUX_DASHBOARD_FEISHU_H5_APP_ID.trim();
      if (envMap.BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET) appSecret = envMap.BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET.trim();
      for (const id of (envMap.BOTMUX_DASHBOARD_FEISHU_H5_ALLOWED_OPEN_IDS ?? '').split(',')) {
        const clean = id.trim();
        if (OPEN_ID_RE.test(clean)) allowedOpenIds.add(clean);
        else if (UNION_ID_RE.test(clean)) allowedUnionIds.add(clean);
      }
    } catch { /* ignore unreadable .env */ }
  }

  if (opts.botsJsonPath && existsSync(opts.botsJsonPath)) {
    try {
      const raw = JSON.parse(readFileSync(opts.botsJsonPath, 'utf8')) as unknown;
      const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).bots) ? (raw as Record<string, unknown>).bots as unknown[] : []);
      const bots = list.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object'));
      const preferred = (opts.preferredBot ?? '').trim().toLowerCase();
      // An explicit H5 app must never inherit a different notification bot's secret or open_ids.
      const target = appId
        ? bots.find(b => b.larkAppId === appId)
        : bots.find(b => preferred && (String(b.name ?? '').toLowerCase() === preferred || String(b.larkAppId ?? '').toLowerCase() === preferred))
          ?? (!preferred && bots.length === 1 ? bots[0] : undefined);
      if (target) {
        if (!appId && typeof target.larkAppId === 'string') appId = target.larkAppId.trim();
        if (!appSecret && typeof target.larkAppSecret === 'string') appSecret = target.larkAppSecret.trim();
        const users = Array.isArray(target.allowedUsers) ? target.allowedUsers : [];
        for (const u of users) {
          const clean = String(u ?? '').trim();
          if (OPEN_ID_RE.test(clean)) allowedOpenIds.add(clean);
          else if (UNION_ID_RE.test(clean)) allowedUnionIds.add(clean);
        }
      }
    } catch { /* ignore invalid bots.json */ }
  }

  const enabled = Boolean(appId && appSecret && (allowedOpenIds.size > 0 || allowedUnionIds.size > 0));
  return {
    enabled,
    appId,
    appSecret,
    allowedOpenIds: [...allowedOpenIds],
    allowedUnionIds: [...allowedUnionIds],
  };
}

export function createDeckFeishuH5Exchanger(
  config: Pick<DeckFeishuH5Config, 'appId' | 'appSecret' | 'openApiBase'>,
  fetchImpl: typeof fetch = fetch,
): DeckFeishuH5Exchanger {
  const base = (config.openApiBase ?? DEFAULT_OPEN_API).replace(/\/+$/, '');
  return async (code: string): Promise<DeckFeishuH5Identity> => {
    if (!config.appId || !config.appSecret) throw new Error('h5_not_configured');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS);
    timer.unref?.();
    try {
      const appRes = await fetchImpl(`${base}/open-apis/auth/v3/app_access_token/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
        signal: controller.signal,
      });
      const appBody = await appRes.json().catch(() => null) as Record<string, unknown> | null;
      const appToken = appBody?.code === 0 && typeof appBody.app_access_token === 'string'
        ? appBody.app_access_token
        : '';
      if (!appRes.ok || !appToken) throw new Error('provider_rejected');

      const userRes = await fetchImpl(`${base}/open-apis/authen/v1/access_token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: `Bearer ${appToken}`,
        },
        body: JSON.stringify({ grant_type: 'authorization_code', code }),
        signal: controller.signal,
      });
      const userBody = await userRes.json().catch(() => null) as { code?: unknown; data?: Record<string, unknown> } | null;
      if (!userRes.ok || userBody?.code !== 0 || !userBody.data) throw new Error('provider_rejected');
      const directOpen = typeof userBody.data.open_id === 'string' ? userBody.data.open_id : '';
      const directUnion = typeof userBody.data.union_id === 'string' ? userBody.data.union_id : '';
      if (OPEN_ID_RE.test(directOpen)) {
        return { openId: directOpen, ...(UNION_ID_RE.test(directUnion) ? { unionId: directUnion } : {}) };
      }

      const userToken = typeof userBody.data.access_token === 'string' ? userBody.data.access_token : '';
      if (!userToken) throw new Error('identity_missing');
      const infoRes = await fetchImpl(`${base}/open-apis/authen/v1/user_info`, {
        headers: {
          authorization: `Bearer ${userToken}`,
          'content-type': 'application/json; charset=utf-8',
        },
        signal: controller.signal,
      });
      const infoBody = await infoRes.json().catch(() => null) as { code?: unknown; data?: Record<string, unknown> } | null;
      const openId = typeof infoBody?.data?.open_id === 'string' ? infoBody.data.open_id : '';
      const unionId = typeof infoBody?.data?.union_id === 'string' ? infoBody.data.union_id : '';
      if (!infoRes.ok || infoBody?.code !== 0 || !OPEN_ID_RE.test(openId)) throw new Error('identity_missing');
      return { openId, ...(UNION_ID_RE.test(unionId) ? { unionId } : {}) };
    } finally {
      clearTimeout(timer);
    }
  };
}

export function isDeckFeishuIdentityAllowed(config: DeckFeishuH5Config, identity: DeckFeishuH5Identity): boolean {
  if (config.allowedOpenIds.includes(identity.openId)) return true;
  if (identity.unionId && config.allowedUnionIds.includes(identity.unionId)) return true;
  return false;
}

function deckFeishuH5EntryHtml(appId: string, exchangePath: string, returnTo: string, nonce: string): string {
  const safeAppId = JSON.stringify(appId).replace(/</g, '\\u003c');
  const safeEndpoint = JSON.stringify(exchangePath).replace(/</g, '\\u003c');
  const safeReturnTo = JSON.stringify(returnTo).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>Super Agent 总控台 · 飞书免登</title>
<style>
  :root{--bg:#f2f2f7;--cell:#ffffff;--label:#000000;--label-2:rgba(60,60,67,0.73);--sep:rgba(60,60,67,0.22);--fill:rgba(120,120,128,0.12);--accent:#0071ec;--bad:#c41e14}
  @media (prefers-color-scheme:dark){:root{--bg:#000000;--cell:#1c1c1e;--label:#ffffff;--label-2:rgba(235,235,245,0.62);--sep:rgba(84,84,88,0.55);--fill:rgba(120,120,128,0.24);--accent:#0974df;--bad:#ff6961}}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;background:var(--bg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;color:var(--label);-webkit-font-smoothing:antialiased}
  .card{width:min(400px,calc(100vw - 32px));padding:28px 24px;border:0.5px solid var(--sep);border-radius:22px;background:var(--cell)}
  .badge{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:12px;background:var(--accent);color:#ffffff;margin-bottom:14px}
  h1{margin:0 0 6px;font-size:20px;font-weight:600;letter-spacing:-0.015em}
  p{margin:0 0 10px;color:var(--label-2)}
  #err{color:var(--bad);font-size:13.5px}
  .actions{display:flex;gap:10px;margin-top:16px;flex-wrap:wrap}
  button{min-height:44px;min-width:44px;border:0;border-radius:14px;padding:0 20px;background:var(--accent);color:#ffffff;font:600 15px/1 inherit;cursor:pointer;transition:transform .15s ease-out,opacity .15s ease-out}
  button:active{transform:scale(0.98);opacity:0.88}
  button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
  code{background:var(--fill);padding:2px 7px;border-radius:6px;font:12.5px ui-monospace,"SF Mono",Menlo,monospace;color:var(--label)}
  @media (prefers-reduced-motion:reduce){*{transition:none!important}}
</style>
</head>
<body>
<main class="card">
  <div class="badge" aria-hidden="true">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
  </div>
  <h1>Super Agent 总控台</h1>
  <p id="status">正在通过飞书验证身份…</p>
  <p id="err" role="alert"></p>
  <div class="actions"><button id="retry" hidden>重试免登</button></div>
</main>
<script nonce="${nonce}">(function(){
var appId=${safeAppId},endpoint=${safeEndpoint},returnTo=${safeReturnTo};
var status=document.getElementById('status'),err=document.getElementById('err'),retry=document.getElementById('retry');
var attempt=0,timer=0,sdkScript=null,controller=null,scriptNonce=document.currentScript.nonce;
var sdkUrl='https://lf-scm-cn.feishucdn.com/lark/op/h5-js-sdk-1.5.44.js';
function fail(id,msg){
  if(id!==undefined&&id!==attempt)return;
  if(sdkScript){sdkScript.onload=sdkScript.onerror=null;sdkScript.remove();sdkScript=null;}
  clearTimeout(timer);timer=0;attempt++;
  status.textContent='未能完成飞书免登。';
  if(controller){controller.abort();controller=null;}
  err.textContent=msg;
  retry.hidden=false;
}
function exchange(code,id){
  if(id!==attempt||controller)return;
  if(!code){fail(id,'飞书未返回授权码，请检查应用「网页应用」与「安全设置」配置。');return;}
  clearTimeout(timer);
  timer=setTimeout(function(){fail(id,'身份校验超时，请重试。');},12000);
  controller=new AbortController();
  fetch(endpoint,{method:'POST',credentials:'same-origin',redirect:'error',signal:controller.signal,
    headers:{'content-type':'application/json','x-deck-csrf':'1'},body:JSON.stringify({code:code})})
    .then(function(r){
      if(!r.ok){fail(id,r.status===403?'账号不在应用白名单内。':'身份校验失败（HTTP '+r.status+'），请重试。');return;}
      return r.json().then(function(b){
        if(id!==attempt)return;
        if(!b||b.ok!==true){fail(id,'身份校验响应无效。');return;}
        clearTimeout(timer);controller=null;location.replace(returnTo);
      });
    }).catch(function(){fail(id,'身份校验请求失败，请重试。');});
}
function errDetail(e){
  return e&&Number.isInteger(Number(e.errno))?'（errno='+Number(e.errno)+'）':'';
}
function hasAuth(){
  return window.tt&&(typeof window.tt.requestAccess==='function'||typeof window.tt.requestAuthCode==='function');
}
function auth(id){
  if(id!==attempt)return;
  if(!hasAuth()){fail(id,'未检测到飞书授权接口。请从飞书工作台打开已发布的网页应用。');return;}
  var fallback=function(){
    if(id!==attempt)return;
    if(typeof window.tt.requestAuthCode!=='function'){fail(id,'客户端不支持授权接口，请更新飞书。');return;}
    try{window.tt.requestAuthCode({appId:appId,success:function(r){exchange(r&&r.code,id);},fail:function(e){fail(id,'飞书授权码获取失败'+errDetail(e)+'。请确认已在开放平台配置网页应用主页与重定向 URL 并发布版本。');}});}catch(e){fail(id,'调用 requestAuthCode 异常'+errDetail(e));}
  };
  try{
    if(typeof window.tt.requestAccess==='function'){
      window.tt.requestAccess({appID:appId,scopeList:[],success:function(r){exchange(r&&r.code,id);},fail:function(e){if(e&&Number(e.errno)===103)fallback();else fail(id,'飞书免登授权失败'+errDetail(e)+'。请确认已在开放平台开启「网页应用」、配置重定向 URL 并发布版本。');}});
    }else fallback();
  }catch(e){fail(id,'调用 requestAccess 异常'+errDetail(e));}
}
function ready(id){
  if(id!==attempt)return;
  try{if(window.h5sdk&&window.h5sdk.ready)window.h5sdk.ready(function(){auth(id);});else auth(id);}catch(e){fail(id,'飞书 SDK 初始化失败'+errDetail(e));}
}
function begin(){
  var id=++attempt;
  if(sdkScript){sdkScript.onload=sdkScript.onerror=null;sdkScript.remove();sdkScript=null;}
  clearTimeout(timer);err.textContent='';retry.hidden=true;status.textContent='正在通过飞书验证身份…';
  timer=setTimeout(function(){fail(id,'飞书客户端未响应，请从工作台重新打开网页应用。');},8000);
  if(hasAuth()){ready(id);return;}
  sdkScript=document.createElement('script');sdkScript.src=sdkUrl;sdkScript.async=true;sdkScript.referrerPolicy='no-referrer';
  sdkScript.nonce=scriptNonce;
  sdkScript.crossOrigin='anonymous';
  sdkScript.integrity='sha256-zrxEsIXzTuadGIYPi4JaGBU03a4KeL3+xh/EFXunr2Q=';
  sdkScript.onload=function(){sdkScript=null;ready(id);};
  sdkScript.onerror=function(){sdkScript=null;fail(id,'飞书 H5 SDK 脚本加载失败，请检查网络或代理设置。');};
  document.head.appendChild(sdkScript);
}
retry.addEventListener('click',begin);
begin();
})();</script>
</body>
</html>`;
}

// SDK 1.5.44 evaluates new Function("return this;") before registering window.tt.
// Restrict eval to this page, nonce both scripts and pin the CDN bytes with SRI.
export function sendFeishuH5Entry(
  res: ServerResponse, appId: string, exchangePath: string, returnTo: string, head = false,
): void {
  const nonce = randomBytes(18).toString('base64');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://*.feishu.cn https://*.larksuite.com`,
  });
  res.end(head ? undefined : deckFeishuH5EntryHtml(appId, exchangePath, returnTo, nonce));
}

export async function handleDeckFeishuH5Request(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  config: DeckFeishuH5Config;
  webToken: string;
  exchanger: DeckFeishuH5Exchanger;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
}): Promise<boolean> {
  const { req, res, url, config, webToken, exchanger, readJsonBody } = opts;
  const method = req.method ?? 'GET';
  if (url.pathname !== '/auth/feishu' && url.pathname !== '/auth/feishu/exchange') return false;

  if (!config.enabled) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'h5_auth_disabled', message: '飞书免登未配置' }));
    return true;
  }

  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/auth/feishu') {
    const returnTo = safeDeckReturnTo(url.searchParams.get('returnTo') ?? url.searchParams.get('next'));
    sendFeishuH5Entry(res, config.appId, '/auth/feishu/exchange', returnTo, method === 'HEAD');
    return true;
  }

  if (method === 'POST' && url.pathname === '/auth/feishu/exchange') {
    const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') {
      res.writeHead(415, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unsupported_media_type' }));
      return true;
    }
    const body = await readJsonBody(req);
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (code.length < 4 || code.length > 2048 || /[\s\0]/.test(code)) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_code' }));
      return true;
    }
    let identity: DeckFeishuH5Identity;
    try {
      identity = await exchanger(code);
    } catch {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'feishu_exchange_failed', message: '飞书身份换取失败' }));
      return true;
    }
    if (!isDeckFeishuIdentityAllowed(config, identity)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden', message: '账号不在白名单内' }));
      return true;
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': `deck_token=${webToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`,
    });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
  return true;
}
