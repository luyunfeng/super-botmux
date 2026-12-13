// Build the deck plugin into dist/. Run from anywhere: node plugins/deck/scripts/build.mjs [--no-typecheck]
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(pluginDir, '..', '..');
const dist = join(pluginDir, 'dist');
const skipTypecheck = process.argv.includes('--no-typecheck');

function typecheck() {
  const tsc = join(repoRoot, 'node_modules', '.bin', 'tsc');
  const res = spawnSync(tsc, ['-p', join(pluginDir, 'tsconfig.json'), '--noEmit'], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.error('类型检查失败。修复后重试，或加 --no-typecheck 跳过。');
    process.exit(res.status ?? 1);
  }
}

const NODE_ENTRIES = [
  ['src/service/index.ts', 'service/index.js'],
  ['src/service/main.ts', 'service/server.js'],
  ['src/cli/index.ts', 'cli/index.js'],
  ['src/bin/deck.ts', 'bin/deck.js', true],
  ['src/mcp/server.ts', 'mcp/server.js'],
];

async function bundle(esbuild, src, out, opts) {
  await esbuild.build({
    entryPoints: [join(pluginDir, src)],
    outfile: join(dist, out),
    bundle: true,
    format: 'esm',
    logLevel: 'warning',
    ...opts,
  });
}

function writeJson(rel, value) {
  const file = join(dist, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

async function main() {
  if (!skipTypecheck) typecheck();
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  const esbuild = await import('esbuild');
  const built = [];
  const skipped = [];
  for (const [src, out, shebang] of NODE_ENTRIES) {
    if (!existsSync(join(pluginDir, src))) {
      console.warn(`警告：跳过 ${src}（文件还不存在）`);
      skipped.push(src);
      continue;
    }
    await bundle(esbuild, src, out, {
      platform: 'node',
      target: 'node20',
      ...(shebang ? { banner: { js: '#!/usr/bin/env node' } } : {}),
    });
    if (shebang) chmodSync(join(dist, out), 0o755);
    built.push(out);
  }
  const dashboard = 'src/dashboard/index.ts';
  if (existsSync(join(pluginDir, dashboard))) {
    await bundle(esbuild, dashboard, 'dashboard/index.js', { platform: 'neutral', target: 'es2022' });
    built.push('dashboard/index.js');
  } else {
    console.warn(`警告：跳过 ${dashboard}（文件还不存在）`);
    skipped.push(dashboard);
  }

  if (built.includes('cli/index.js')) {
    const mod = await import(pathToFileURL(join(dist, 'cli/index.js')).href);
    writeJson('cli/commands.json', { schemaVersion: 1, commands: mod.CLI_COMMANDS });
  }
  writeJson('mcp/index.json', { transport: 'stdio', command: ['node', './mcp/server.js'], env: {} });
  writeJson('commands/index.json', {
    schemaVersion: 1,
    endpoint: '/botmux/commands/v1',
    commands: [{ name: '/deck', description: '指挥台：看板、现场 Agent、战报、分支体检' }],
  });
  writeJson('card-actions/index.json', { schemaVersion: 1, endpoint: '/botmux/card-actions/v1', actionPrefixes: ['deck.'] });

  mkdirSync(join(dist, 'web'), { recursive: true });
  cpSync(join(pluginDir, 'src/web/index.html'), join(dist, 'web/index.html'));
  // Keep both the directly opened source page and the packaged page usable offline.
  const architecture = join(pluginDir, 'src/web/architecture.html');
  const source = readFileSync(architecture, 'utf8');
  const metadata = JSON.parse(readFileSync(join(pluginDir, 'src/core/architecture-data.json'), 'utf8'));
  const offline = JSON.stringify(metadata).replaceAll('<', '\\u003c');
  const html = source.replace(/(<script type="application\/json" id="baseline">)[\s\S]*?(<\/script>)/,
    (_, start, end) => start + offline + end);
  writeFileSync(join(dist, 'web/architecture.html'), html);
  cpSync(join(pluginDir, 'skills'), join(dist, 'skills'), { recursive: true });

  console.log(`构建完成：${built.length} 个入口${skipped.length ? `，跳过 ${skipped.length} 个` : ''}`);
  for (const f of built) console.log(`  dist/${f}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
