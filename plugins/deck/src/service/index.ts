export default {
  mode: 'auto',
  port: 9388,
  pm2: {
    script: './service/server.js',
    autorestart: true,
    env: {},
  },
  urls({ host, port }: { host: string; port: number }) {
    return { openUrl: `http://${host}:${port}/`, healthUrl: `http://${host}:${port}/health` };
  },
};
