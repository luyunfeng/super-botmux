// Dashboard page: one entry point that opens the deck web page. No imports on purpose.

interface DashboardApi {
  react: {
    createElement: (...args: any[]) => unknown;
    useState: <T>(init: T) => [T, (v: T) => void];
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => void;
  };
  serviceFetch: (path: string, init?: unknown) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;
  getServiceStatus: () => Promise<any>;
  restartService: () => Promise<any>;
}

function statusText(status: any): string {
  if (!status) return '未知';
  const raw = typeof status === 'string' ? status : status.status ?? status.state ?? (status.running ? 'online' : 'stopped');
  if (raw === 'online' || raw === 'running') return '运行中';
  if (raw === 'stopped' || raw === 'offline') return '已停止';
  return String(raw);
}

export default function PluginDashboard({ api }: { pluginId: string; api: DashboardApi }) {
  const { createElement: h, useState, useEffect } = api.react;
  const [url, setUrl] = useState<string>('');
  const [status, setStatus] = useState<string>('读取中…');
  const [error, setError] = useState<string>('');

  const refresh = (): void => {
    api.getServiceStatus().then(s => setStatus(statusText(s)), () => setStatus('未知'));
    const feishu = typeof navigator !== 'undefined' && /\b(?:Lark|Feishu)\b/i.test(navigator.userAgent);
    api.serviceFetch(feishu ? '/api/link?client=feishu' : '/api/link')
      .then(async r => {
        if (!r.ok) throw new Error(`服务返回 ${r.status}`);
        const body = await r.json();
        setUrl(String(body.url ?? ''));
        setError('');
      })
      .catch(err => setError(`读取指挥台地址失败：${err instanceof Error ? err.message : String(err)}`));
  };

  useEffect(() => { refresh(); }, []);

  const restart = (): void => {
    setStatus('重启中…');
    api.restartService().then(() => setTimeout(refresh, 1500), err => setError(`重启失败：${err instanceof Error ? err.message : String(err)}`));
  };

  const hubUrl = url ? url.replace(/\/(?=\?|$)/, '/hub') : '';
  const cardStyle = {
    padding: 24, maxWidth: 620, background: 'var(--surface, #fff)',
    border: '0.5px solid var(--border, rgba(60, 60, 67, 0.22))',
    borderRadius: 22, margin: 20,
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif',
  };
  const btnPrimary = {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    minHeight: 40, padding: '0 18px', borderRadius: 12, textDecoration: 'none',
    background: '#0071ec', color: '#ffffff', fontWeight: 600, fontSize: 14,
    opacity: hubUrl ? 1 : 0.45, pointerEvents: hubUrl ? 'auto' : 'none',
  };
  const btnTinted = {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    minHeight: 40, padding: '0 16px', borderRadius: 12, textDecoration: 'none', border: 0,
    background: 'rgba(120, 120, 128, 0.12)', color: 'inherit', fontWeight: 500, fontSize: 14, cursor: 'pointer',
  };

  return h('div', { style: cardStyle },
    h('h2', { style: { margin: '0 0 6px', fontSize: 20, fontWeight: 600, letterSpacing: '-0.015em' } }, 'Super Agent 总控台'),
    h('p', { style: { margin: '0 0 12px', opacity: 0.75, fontSize: 14, lineHeight: 1.5 } }, '统一管理飞书故事线、待我处理、现场 Agent 屏幕、看板任务卡与分支体检。'),
    h('p', { style: { margin: '0 0 18px', fontSize: 13, opacity: 0.72 } }, `服务状态：${status}`),
    error ? h('p', { style: { color: '#c41e14', margin: '0 0 12px', fontSize: 13 } }, error) : null,
    h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
      h('a', { href: hubUrl || undefined, target: '_blank', rel: 'noopener', style: btnPrimary }, '打开总控台'),
      h('a', { href: url || undefined, target: '_blank', rel: 'noopener', style: btnTinted }, '直达指挥台'),
      h('a', { href: '/workbench', target: '_blank', rel: 'noopener', style: btnTinted }, '打开工作台'),
      h('button', { type: 'button', onClick: restart, style: btnTinted }, '重启服务')));
}
