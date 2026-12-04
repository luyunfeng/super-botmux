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

  return h('div', { style: { padding: 24, maxWidth: 560 } },
    h('h2', null, '指挥台'),
    h('p', null, '指挥台记录所有 AI 干过的活，盯住分支，并在飞书里遥控 Agent。看板在独立的网页里。'),
    h('p', null, `服务状态：${status}`),
    error ? h('p', { style: { color: '#c0392b' } }, error) : null,
    h('div', { style: { display: 'flex', gap: 12 } },
      h('a', { href: url || undefined, target: '_blank', rel: 'noopener', style: { opacity: url ? 1 : 0.5, pointerEvents: url ? 'auto' : 'none' } }, '打开指挥台'),
      h('button', { type: 'button', onClick: restart }, '重启服务')));
}
