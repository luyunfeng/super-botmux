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
    api.serviceFetch('/api/link')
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

  const cardStyle = {
    padding: 24, maxWidth: 600, background: 'var(--surface, #fff)', border: '1px solid var(--border, #e3e6ee)',
    borderRadius: 12, margin: 20,
  };
  const btnPrimary = {
    display: 'inline-flex', alignItems: 'center', padding: '7px 14px', borderRadius: 8, textDecoration: 'none',
    background: '#4f56e8', color: '#fff', fontWeight: 600, fontSize: 13.5,
    opacity: url ? 1 : 0.5, pointerEvents: url ? 'auto' : 'none',
  };
  const btnSecondary = {
    display: 'inline-flex', alignItems: 'center', padding: '7px 14px', borderRadius: 8, textDecoration: 'none',
    border: '1px solid var(--border, #c8cedb)', color: 'inherit', fontSize: 13.5, background: 'transparent', cursor: 'pointer',
  };

  return h('div', { style: cardStyle },
    h('h2', { style: { margin: '0 0 8px' } }, 'Super Agent 指挥台'),
    h('p', { style: { margin: '0 0 12px', opacity: 0.8 } }, '统一查看所有 Herdr 窗格与飞书话题、按需生成 10 字人话标题和前几轮总结，并一键复制飞书接管指令。'),
    h('p', { style: { margin: '0 0 16px', fontSize: 13 } }, `服务状态：${status}`),
    error ? h('p', { style: { color: '#c0392b', margin: '0 0 12px' } }, error) : null,
    h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
      h('a', { href: url || undefined, target: '_blank', rel: 'noopener', style: btnPrimary }, '打开 Super Agent 指挥台 ↗'),
      h('a', { href: '/workbench', target: '_blank', rel: 'noopener', style: btnSecondary }, '打开工作台 ↗'),
      h('button', { type: 'button', onClick: restart, style: btnSecondary }, '重启服务')));
}
