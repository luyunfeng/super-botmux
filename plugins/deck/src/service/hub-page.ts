// Unified Super Agent Portal (/hub) — Apple HIG two-layer adaptive layout (Liquid Glass navigation + grouped content layer).
// Icons: custom minimal 1.75px-stroke inline vector SVGs aligned with system text weight (no external assets).

import { DEFAULT_BASE_OVERVIEW } from '../core/config.js';

export const DECK_FAVICON_DATA_URI =
  'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    + '<rect width="64" height="64" rx="16" fill="#0071e3"/>'
    + '<rect x="14" y="14" width="16" height="16" rx="4.5" fill="#ffffff"/>'
    + '<rect x="34" y="14" width="16" height="16" rx="4.5" fill="#ffffff" fill-opacity="0.72"/>'
    + '<rect x="14" y="34" width="16" height="16" rx="4.5" fill="#ffffff" fill-opacity="0.72"/>'
    + '<rect x="34" y="34" width="16" height="16" rx="4.5" fill="#ffffff"/>'
    + '</svg>',
  );

export function renderHubPageHtml(overview = DEFAULT_BASE_OVERVIEW): string {
  const focus = overview.enabled && overview.focusViewUrl.startsWith('https://')
    ? overview.focusViewUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;') : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Super Agent 总控台</title>
<link rel="icon" type="image/svg+xml" href="${DECK_FAVICON_DATA_URI}">
<style>
/* ---------- Apple semantic tokens: light mode (default) ---------- */
:root {
  color-scheme: light dark;

  --bg: #ffffff;
  --bg-2: #f5f5f7;
  --bg-grouped: #f5f5f7;
  --bg-cell: #ffffff;
  --bg-elevated: #f5f5f7;

  --label: #1d1d1f;
  --label-2: #6e6e73;
  --label-3: rgba(60, 60, 67, 0.3);
  --label-4: rgba(60, 60, 67, 0.18);
  --placeholder: rgba(60, 60, 67, 0.76);
  --separator: rgba(0,0,0,.08);

  --fill: rgba(120, 120, 128, 0.2);
  --fill-2: rgba(120, 120, 128, 0.12);
  --switch-off: #e9e9eb;
  --segment-selected: #ffffff;
  --segment-track: rgba(118, 118, 128, 0.12);

  --accent: #007aff;
  --accent-fill: #0071e3;
  --accent-text: #0062ce;
  --red: #ff3b30;
  --green: #28cd41;
  --orange: #ff9f0a;
  --gray: #8e8e93;

  /* Status text tokens verified >= 4.5:1 on both --bg-cell and --bg-grouped */
  --status-ok: #1d8348;
  --status-ok-bg: rgba(40,205,65,.05);
  --status-warn: #b25000;
  --status-warn-bg: rgba(255,159,10,.08);
  --status-bad: #d70015;
  --status-bad-bg: rgba(255,59,48,.06);

  /* Liquid Glass — functional layer only (sidebar, toolbar, tabbar) */
  --glass-bg: rgba(255,255,255,.78);
  --glass-border: rgba(255, 255, 255, 0.72);
  --glass-highlight: rgba(255, 255, 255, 0.8);

  /* Concentric radii & spacing scale */
  --radius-sm: 10px;
  --radius-md: 14px;
  --radius-lg: 20px;
  --radius-pill: 999px;
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;

  /* System font stack (no embedded font files) */
  --font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
  --font-display: var(--font);
  --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;

  --text-large-title: 2.125rem;
  --text-title-2: 1.375rem;
  --text-title-3: 1.25rem;
  --text-headline: 1.0625rem;
  --text-body: 1rem;
  --text-subhead: 0.9375rem;
  --text-footnote: 0.8125rem;
  --text-caption-1: 0.75rem;
  --text-caption-2: 0.6875rem;

  --ease-sheet: cubic-bezier(0.25, 0.1, 0.25, 1);
  --dur-base: 240ms;
  --dur-fast: 180ms;
}

/* ---------- Automatic Dark Mode (respects OS / Feishu appearance) ---------- */
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #000000;
    --bg-2: #1c1c1e;
    --bg-grouped: #000000;
    --bg-cell: #1c1c1e;
    --bg-elevated: #1c1c1e;

    --label: #ffffff;
    --label-2: rgba(235, 235, 245, 0.6);
    --label-3: rgba(235, 235, 245, 0.3);
    --label-4: rgba(235, 235, 245, 0.16);
    --placeholder: rgba(235, 235, 245, 0.6);
    --separator: rgba(84, 84, 88, 0.6);

    --fill: rgba(120, 120, 128, 0.36);
    --fill-2: rgba(120, 120, 128, 0.24);
    --switch-off: #39393d;
    --segment-selected: #636366;
    --segment-track: rgba(118, 118, 128, 0.24);

    --accent: #0a84ff;
    --accent-fill: #0974df;
    --accent-text: #3f9eff;
    --red: #ff453a;
    --green: #30d158;
    --orange: #ff9f0a;
    --gray: #8e8e93;

    --status-ok: #30d158;
    --status-ok-bg: rgba(48, 209, 88, 0.18);
    --status-warn: #ffd60a;
    --status-warn-bg: rgba(255, 214, 10, 0.16);
    --status-bad: #ff6961;
    --status-bad-bg: rgba(255, 69, 58, 0.18);

    --glass-bg: rgba(28, 28, 30, 0.72);
    --glass-border: rgba(255, 255, 255, 0.12);
    --glass-highlight: rgba(255, 255, 255, 0.1);
  }
}

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; font-size: 100%; }
body {
  margin: 0;
  font-family: var(--font);
  font-size: var(--text-body);
  line-height: 1.45;
  color: var(--label);
  background: var(--bg-grouped);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

/* ---------- Liquid Glass (navigation & controls layer only) ---------- */
.glass {
  background: var(--glass-bg);
  -webkit-backdrop-filter: saturate(180%) blur(20px);
  backdrop-filter: saturate(180%) blur(20px);
  border-color: var(--glass-border);
  box-shadow: inset 0 1px 0 var(--glass-highlight);
}

/* ---------- Adaptive Split View (narrow iOS-like / >=900px macOS-like) ---------- */
.shell {
  min-height: 100vh;
  min-height: 100dvh;
}
.sidebar {
  display: none;
}
.main-col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  min-height: 100dvh;
}

/* Top translucent toolbar */
.toolbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 52px;
  padding: env(safe-area-inset-top) var(--space-4) 0;
  border-bottom: 0.5px solid var(--separator);
}
.toolbar-left, .toolbar-right {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 52px;
}
.toolbar-title {
  font-size: var(--text-subhead);
  font-weight: 600;
  color: var(--label);
  white-space: nowrap;
}
.toolbar-meta {
  font-size: var(--text-footnote);
  color: var(--label-2);
  font-variant-numeric: tabular-nums;
}

/* Content canvas (opaque content layer, never glass) */
.content {
  width: 100%;
  max-width: 996px;
  margin: 0 auto;
  padding: clamp(20px, 3vw, 34px) max(16px,env(safe-area-inset-left),env(safe-area-inset-right)) calc(env(safe-area-inset-bottom) + 96px);
}

.page-header {
  margin-bottom: var(--space-6);
}
.page-header h1 {
  margin: 0 0 12px;
  font-family: var(--font-display);
  font-size: clamp(1.75rem,4.5vw,2.875rem);
  line-height: 1.2;
  font-weight: 700;
  letter-spacing: -0.025em;
  color: var(--label);
}
.page-sub {
  margin: 0;
  font-size: var(--text-subhead);
  color: var(--label-2);
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

/* Section headers matching iOS / macOS grouped lists */
.section-label {
  margin: 0 0 var(--space-2);
  padding: 0 4px 6px;
  color: var(--label);
  font-size: var(--text-title-3);
  font-weight: 600;
  letter-spacing: -.025em;
}

/* A single destination, with live counts grouped below its controls. */
.spotlight,.list {
  background:var(--bg-cell); border-radius:var(--radius-lg);
  border:1px solid var(--separator); box-shadow:0 1px 2px #00000004,0 6px 24px #1d1d1f05;
}
.spotlight {
  display:grid; grid-template-columns:minmax(0,1fr) 28%; align-items:center;
  padding:24px 36px; margin-bottom:28px; gap:16px;
}
.deck-mark { width:100%; max-width:225px; display:block; justify-self:center; grid-area:1/2/3/3 }
.spot-head { align-self:end }
.spot-head h2 { font-size:clamp(1.25rem,2.25vw,1.875rem); letter-spacing:-.025em; line-height:1.25; margin:10px 0 6px }
.spot-head p { margin:0; font-size:var(--text-subhead); color:var(--label-2); text-wrap:pretty }
.spot-actions { display:flex; flex-wrap:wrap; gap:10px; align-self:start; grid-area:2/1 }
.metrics {
  grid-column:1/-1; display:grid; grid-template-columns:repeat(4,minmax(0,1fr));
  border-top:1px solid var(--separator); padding-top:22px; margin-top:8px;
}
.metric { padding:0 20px; text-align:center }
.metric + .metric { border-left:1px solid var(--separator) }
.metric-val { display:block; font:600 2.25rem/1.2 var(--font-display); letter-spacing:-.025em }
.metric-key { display:block; margin-top:5px; font-size:var(--text-footnote); color:var(--label-2) }
#k-needs[data-pending] { color:var(--status-warn) }
@media(max-width:690px) {
  .spotlight { padding:16px; grid-template-columns:1fr auto; gap:16px 6px; margin-bottom:24px }
  .deck-mark { grid-area:1/2; width:84px }
  .spot-head h2 { font-size:1.125rem }
  .spot-head p { font-size:var(--text-footnote) }
  .spot-actions { grid-column:1/-1 }
  .spot-actions .btn { flex:1 1 auto; padding:8px }
  .metrics { margin-top:0; padding-top:16px }
  .metric { padding:0 2px }
  .metric-val { font-size:1.625rem }
  .metric-key { font-size:.75rem }
}
@media(max-width:360px) {
  .deck-mark { width:62px }
  .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px 0 }
  .metric:nth-child(3) { border:none }
}

/* Status chip — never color alone, always icon + text */
.status-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--radius-pill);
  font-size: var(--text-caption-1);
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  background: var(--fill-2);
  color: var(--label-2);
}
.status-chip--ok { background: var(--status-ok-bg); color: var(--status-ok); }
.status-chip--warn { background: var(--status-warn-bg); color: var(--status-warn); }
.status-chip--bad { background: var(--status-bad-bg); color: var(--status-bad); }

/* Grouped inset list */
.list {
  overflow: hidden;
  margin: 0 0 var(--space-6);
}
.list-row {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 56px;
  padding: 14px 24px;
  color: var(--label);
  text-decoration: none;
  background: transparent;
  border: 0;
  width: 100%;
  text-align: left;
  font: inherit;
  transition: background var(--dur-fast) var(--ease-sheet);
}
a.list-row, button.list-row { cursor: pointer; }
a.list-row:hover, button.list-row:hover { background: var(--fill-2); }
a.list-row:active, button.list-row:active { background: var(--fill); }
.list-row + .list-row::before {
  content: "";
  position: absolute;
  top: 0;
  left: 72px;
  right: 0;
  height: 0.5px;
  background: var(--separator);
}
.list-row--plain + .list-row--plain::before {
  left: var(--space-4);
}
.row-lead {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
  flex: 1;
}
.row-icon {
  width: 36px;
  height: 36px;
  border-radius: var(--radius-sm);
  background: var(--fill-2);
  color: var(--accent-text);
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.row-text { min-width: 0; flex: 1; }
.row-title {
  display: block;
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--label);
  line-height: 1.3;
}
.row-desc {
  display: block;
  font-size: var(--text-footnote);
  color: var(--label-2);
  margin-top: 2px;
  overflow-wrap: anywhere;
}
@media (max-width: 560px) {
  .row-desc { text-wrap:pretty; }
}
.row-trail {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-shrink: 0;
}
.row-meta {
  font-size: var(--text-footnote);
  color: var(--label-2);
  white-space: nowrap;
}
.chevron {
  color: var(--label-2);
  display: inline-flex;
  align-items: center;
}
.mono-val {
  font-family: var(--font-mono);
  font-size: var(--text-caption-1);
  color: var(--label-2);
  overflow-wrap: anywhere;
  max-width: 100%;
}

/* Buttons — Apple hierarchy: 1 prominent per view, equal-height tinted/plain controls */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  min-width: 44px;
  padding: 0 var(--space-5);
  border: 0;
  border-radius: var(--radius-pill);
  font: 600 var(--text-subhead) / 1 var(--font);
  text-decoration: none;
  cursor: pointer;
  transition: transform var(--dur-fast) var(--ease-sheet), opacity var(--dur-fast) var(--ease-sheet), background var(--dur-fast) var(--ease-sheet);
}
.btn:active { transform: scale(0.98); opacity: 0.88; }
.btn--prominent { background: var(--accent-fill); color: #ffffff; }
.btn--prominent:hover { background:#0077ed; box-shadow:inset 0 0 0 30px #00000008 }
.btn--tinted { background:var(--bg-2); color:var(--label); border:1px solid var(--separator) }
.btn--tinted:hover { background: var(--fill); }
.btn--plain { background: transparent; color: var(--accent-text); font-weight: 500; padding: 0 var(--space-3); }
.btn--plain:hover { background: var(--fill-2); }
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--label);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-sheet);
}
.icon-btn:hover { background: var(--fill-2); }
.icon-btn:active { background: var(--fill); }

/* Keyboard focus visibility */
:focus-visible {
  outline: 3px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

/* Narrow floating Liquid Glass Tab Bar (<900px) */
.tabbar {
  position: fixed;
  left: 50%;
  bottom: calc(env(safe-area-inset-bottom) + var(--space-2));
  transform: translateX(-50%);
  z-index: 30;
  display: flex;
  gap: var(--space-1);
  padding: var(--space-1);
  border-radius: 28px;
  border: 0.5px solid var(--glass-border);
  width: min(92vw, 340px);
  justify-content: space-around;
  box-shadow: inset 0 1px 0 var(--glass-highlight), 0 8px 24px rgba(0, 0, 0, 0.12);
}
.tab {
  flex: 1;
  min-height: 44px;
  min-width: 44px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  border-radius: var(--radius-md);
  color: var(--label-2);
  text-decoration: none;
  font: 500 var(--text-caption-2) / 1 var(--font);
  transition: background var(--dur-fast) var(--ease-sheet), color var(--dur-fast) var(--ease-sheet);
}
.tab[aria-current="page"] {
  background:rgba(0,113,227,.08);
  color: var(--accent-text);
  font-weight: 600;
}

/* Wide desktop macOS-like Split View (>=900px) */
.sidebar-toggle { display: none; }
@media (min-width: 900px) {
  .tabbar { display: none; }
  .sidebar-toggle { display: inline-flex; }
  .shell {
    display: grid;
    grid-template-columns: 248px minmax(0, 1fr);
    transition: grid-template-columns var(--dur-base) var(--ease-sheet);
  }
  .shell.sidebar-collapsed {
    grid-template-columns: 0px minmax(0, 1fr);
  }
  .sidebar {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-4) var(--space-3);
    position: sticky;
    top: 0;
    height: 100vh;
    overflow-y: auto;
    overflow-x: hidden;
    border-right: 0.5px solid var(--separator);
  }
  .shell.sidebar-collapsed .sidebar > * { visibility:hidden; min-width:0; padding:0 }
  .shell.sidebar-collapsed .sidebar { padding:0; border:0; visibility:hidden }
  .content { padding-bottom: var(--space-8); }
}

.sidebar-brand {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-2) var(--space-4);
}
.sidebar-mark {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: var(--accent-fill);
  color: #ffffff;
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.sidebar-brand strong {
  font-size: var(--text-subhead);
  font-weight: 600;
  color: var(--label);
  white-space: nowrap;
}
.sidebar-section {
  padding: var(--space-3) var(--space-3) var(--space-1);
  font-size: var(--text-caption-1);
  font-weight: 600;
  color: var(--label-2);
}
.sidebar-item {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 44px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-sm);
  color: var(--label);
  text-decoration: none;
  font-size: var(--text-subhead);
  font-weight: 500;
  white-space: nowrap;
  transition: background var(--dur-fast) var(--ease-sheet);
}
.sidebar-item svg { color: var(--accent-text); flex-shrink: 0; }
.sidebar-item:hover { background: var(--fill-2); }
.sidebar-item[aria-current="page"] {
  background:rgba(0,113,227,.08);
  color: var(--accent-text);
  font-weight: 600;
}

.list-row:focus-visible { outline-offset:-4px }

.row-icon { background:rgba(0,113,227,.07) }
#overall-health.status-chip--ok { background:var(--bg-cell) }
#copy-state { color:var(--accent-text); flex:none }
#entry-url-preview { display:block; margin-top:4px }
@media(max-width:690px){
  .list-row { padding:10px 14px; gap:8px }
  .list-row + .list-row::before { left:60px }
  .row-trail { flex-wrap:wrap; max-width:96px; justify-content:flex-end; gap:4px }
  .row-trail .row-meta { width:100%; text-align:right; padding-right:20px; font-size:.75rem }
  .row-meta { white-space:normal }
  .row-lead { gap:10px }
  .row-title { font-size:.9375rem }
  .list-row--plain .row-title { flex:none }
  .list-row--plain { flex-wrap:wrap }
  .page-header { margin-bottom:18px }
  .page-sub { font-size:.8125rem }
  .section-label { font-size:1.125rem }
  html { scroll-padding:60px 0 84px }
}
/* ---------- Accessibility adaptations ---------- */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
@media (prefers-reduced-transparency: reduce) {
  .glass, .toolbar, .tabbar, .sidebar {
    background: var(--bg-elevated);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}
@media (prefers-contrast: more) {
  :root {
    --label-2: rgba(60, 60, 67, 0.85);
    --separator: rgba(60, 60, 67, 0.7);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --label-2: rgba(235, 235, 245, 0.85);
      --separator: rgba(235, 235, 245, 0.5);
    }
  }
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  border: 0;
}
</style>
</head>
<body>
<div class="shell" id="shell">
  <!-- Leading Liquid Glass Sidebar (>=900px) -->
  <aside class="sidebar glass" aria-label="系统导航">
    <div class="sidebar-brand">
      <span class="sidebar-mark" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
      </span>
      <strong>Super Agent</strong>
    </div>

    <div class="sidebar-section">总控台</div>
    <a class="sidebar-item" href="/hub" aria-current="page">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
      <span>总览</span>
    </a>

    <div class="sidebar-section">工作系统</div>
    <a class="sidebar-item" id="nav-deck" href="/">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
      <span>Super Agent 指挥台</span>
    </a>
    <a class="sidebar-item" id="nav-dash" href="/hub/go/dashboard">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 20h8"/><path d="M12 18v2"/></svg>
      <span>Botmux 管理面板</span>
    </a>
    <a class="sidebar-item" id="nav-wb" href="/hub/go/workbench">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
      <span>Botmux 工作台</span>
    </a>
  </aside>

  <div class="main-col">
    <!-- Sticky Liquid Glass Toolbar -->
    <header class="toolbar glass">
      <div class="toolbar-left">
        <button class="icon-btn sidebar-toggle" id="btn-sidebar" type="button" aria-label="显示或隐藏侧边栏" aria-expanded="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/></svg>
        </button>
        <span class="toolbar-title">总览</span>
      </div>
      <div class="toolbar-right">
        <span class="toolbar-meta" id="sync-at" aria-live="polite">正在同步状态…</span>
        <button class="btn btn--plain" id="btn-refresh" type="button">刷新</button>
      </div>
    </header>

    <!-- Content Layer -->
    <main class="content">
      <div class="page-header">
        <h1>Super Agent 总控台</h1>
        <p class="page-sub">
          <span id="overall-health" class="status-chip">检查服务中</span>
          <span id="env-note">正在识别打开环境</span>
        </p>
      </div>

      <!-- Signature Spotlight: primary daily destination with the single prominent button -->
      <section class="spotlight" aria-labelledby="spot-heading">
        <svg class="deck-mark" viewBox="0 0 240 192" aria-hidden="true">
          <defs>
            <linearGradient id="edge">
              <stop stop-color="#63bcff"/><stop offset=".46" stop-color="#006ae8"/><stop offset=".54" stop-color="#0352bc"/><stop offset="1" stop-color="#009dff"/>
            </linearGradient>
            <linearGradient id="facet" x1=".1" y1="0" x2=".82" y2="1">
              <stop stop-color="#a2eaff"/><stop offset=".45" stop-color="#269fff"/><stop offset="1" stop-color="#0050ce"/>
            </linearGradient>
            <radialGradient id="shade"><stop stop-color="#0062de" stop-opacity=".36"/><stop offset="1" stop-color="#0071e3" stop-opacity="0"/></radialGradient>
            <g id="slab">
              <path fill="url(#edge)" d="M13 55h214v7q0 5-11 10l-79 37q-17 8-34 0L24 72q-11-5-11-10Z"/>
              <path fill="url(#facet)" stroke="#fff" stroke-width="1.2" stroke-opacity=".55" d="M24 46l79-37q17-8 34 0l79 37q22 10 0 20l-79 37q-17 8-34 0L24 66Q2 56 24 46Z"/>
            </g>
          </defs>
          <ellipse cx="120" cy="160" rx="112" ry="32" fill="url(#shade)"/>
          <use href="#slab" y="60"/>
          <use href="#slab" y="30"/>
          <use href="#slab"/>
          <g transform="matrix(1 .48 -1 .48 120 25)" fill="white">
            <rect width="28" height="28" rx="7"/><rect x="36" width="28" height="28" rx="7" opacity=".7"/>
            <rect y="36" width="28" height="28" rx="7" opacity=".7"/><rect x="36" y="36" width="28" height="28" rx="7"/>
          </g>
        </svg>
        <div class="spot-head">
          <span id="st-deck" class="status-chip status-chip--ok">在线</span>
          <h2 id="spot-heading">Super Agent 指挥台</h2>
          <p>处理待办，查看 Agent 现场、飞书故事线和分支状态。</p>
        </div>

        <div class="metrics" aria-label="指挥台实时计数">
          <div class="metric"><span class="metric-val" id="k-agents">-</span><span class="metric-key">现场 Agent</span></div>
          <div class="metric"><span class="metric-val" id="k-needs">-</span><span class="metric-key">待你处理</span></div>
          <div class="metric"><span class="metric-val" id="k-stories">-</span><span class="metric-key">上班故事线</span></div>
          <div class="metric"><span class="metric-val" id="k-branches">-</span><span class="metric-key">待关注分支</span></div>
        </div>

        <div class="spot-actions">
          <a id="go-deck" class="btn btn--prominent" href="/">打开指挥台</a>
          ${focus ? `<a id="go-base" class="btn btn--tinted" href="${focus}" target="_blank" rel="noopener noreferrer">多维表格总览</a>` : ''}
          <a id="go-deck-blank" class="btn btn--tinted" href="/" target="_blank" rel="noopener">新窗口打开</a>
        </div>
      </section>

      <!-- Grouped Inset List: all three systems with direct jump links -->
      <h2 class="section-label">全部系统入口</h2>
      <div class="list" role="navigation" aria-label="全部系统入口">
        <a class="list-row" id="row-deck" href="/">
          <div class="row-lead">
            <span class="row-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
            </span>
            <div class="row-text">
              <span class="row-title">Super Agent 指挥台</span>
              <span class="row-desc" id="u-deck">看板、故事线与机器人分工</span>
            </div>
          </div>
          <div class="row-trail">
            <span class="status-chip status-chip--ok">在线</span>
            <span class="chevron" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></span>
          </div>
        </a>

        <a class="list-row" href="/architecture">
          <div class="row-lead">
            <span class="row-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"><rect x="9" y="2" width="6" height="6" rx="1.5"/><rect x="2" y="16" width="6" height="6" rx="1.5"/><rect x="16" y="16" width="6" height="6" rx="1.5"/><path d="M12 8v4M5 16v-4h14v4"/></svg>
            </span>
            <div class="row-text"><span class="row-title">架构演进</span>
              <span class="row-desc">查看入口、工作区边界与适配器运行状态</span></div>
          </div>
          <span class="chevron" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></span>
        </a>
        <a class="list-row" id="go-dash" href="/hub/go/dashboard">
          <div class="row-lead">
            <span class="row-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 20h8"/><path d="M12 18v2"/></svg>
            </span>
            <div class="row-text">
              <span class="row-title">Botmux 管理面板</span>
              <span class="row-desc" id="u-dash">管理机器人和定时任务</span>
            </div>
          </div>
          <div class="row-trail">
            <span class="row-meta" id="k-dash-mode">探测中</span>
            <span id="st-dash" class="status-chip">探测中</span>
            <span class="chevron" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></span>
          </div>
        </a>

        <a class="list-row" id="go-wb" href="/hub/go/workbench">
          <div class="row-lead">
            <span class="row-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
            </span>
            <div class="row-text">
              <span class="row-title">Botmux 工作台</span>
              <span class="row-desc" id="u-wb">接管会话与飞书话题</span>
            </div>
          </div>
          <div class="row-trail">
            <span class="row-meta" id="k-wb-mode">探测中</span>
            <span id="st-wb" class="status-chip">探测中</span>
            <span class="chevron" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></span>
          </div>
        </a>
      </div>

      <!-- Grouped Inset List: connection & runtime details -->
      <h2 class="section-label">连接与环境</h2>
      <div class="list">
        <div class="list-row list-row--plain">
          <span class="row-title">认证方式</span>
          <span class="row-meta" id="env-detail">自动识别中</span>
        </div>
        <div class="list-row list-row--plain">
          <span class="row-title">服务端口</span>
          <span class="mono-val" id="ports-detail">指挥台 :9388 · Botmux :7891</span>
        </div>
        <button class="list-row list-row--plain" id="btn-copy-entry" type="button">
          <div class="row-text">
            <span class="row-title">复制飞书网页应用入口地址</span>
            <span class="mono-val" id="entry-url-preview">-</span>
          </div>
          <span class="row-meta" id="copy-state">复制</span>
        </button>
      </div>
    </main>
  </div>
</div>

<!-- Narrow floating Liquid Glass Tab Bar (<900px) -->
<nav class="tabbar glass" aria-label="快捷导航">
  <a class="tab" href="/hub" aria-current="page">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
    <span>总览</span>
  </a>
  <a class="tab" id="tab-deck" href="/">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
    <span>指挥台</span>
  </a>
  <a class="tab" id="tab-wb" href="/hub/go/workbench">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
    <span>工作台</span>
  </a>
</nav>

<script>
(function(){
  var isFeishu = /Lark|Feishu/i.test(navigator.userAgent || '') || Boolean(window.tt || window.h5sdk);
  var shell = document.getElementById('shell');
  var btnSidebar = document.getElementById('btn-sidebar');

  btnSidebar.addEventListener('click', function(){
    var collapsed = shell.classList.toggle('sidebar-collapsed');
    btnSidebar.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  });

  document.getElementById('env-note').textContent = isFeishu
    ? '飞书客户端'
    : '浏览器会话';
  document.getElementById('env-detail').textContent = isFeishu ? '飞书 H5 自动免登' : '桌面浏览器 Cookie 会话';

  var entryUrl = location.origin + '/hub';
  document.getElementById('entry-url-preview').textContent = entryUrl;

  document.getElementById('btn-copy-entry').addEventListener('click', function(){
    var state = document.getElementById('copy-state');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(entryUrl).then(function(){
        state.textContent = '已复制';
        setTimeout(function(){ state.textContent = '复制'; }, 1800);
      }).catch(function(){ state.textContent = '请手动复制'; });
    } else {
      state.textContent = '请手动复制';
    }
  });

  function setChip(id, tone, label){
    var el = document.getElementById(id);
    if (!el) return;
    el.className = 'status-chip' + (tone ? ' status-chip--' + tone : '');
    el.textContent = label;
  }

  function load(){
    document.getElementById('sync-at').textContent = '同步中…';
    fetch('/api/hub/status', { credentials: 'same-origin' })
      .then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function(d){
        document.getElementById('sync-at').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
        var deck = d.deck || {};
        var bm = d.botmux || {};

        document.getElementById('k-agents').textContent = String(deck.agents ?? 0);
        document.getElementById('k-needs').textContent = String(deck.needsYou ?? 0);
        document.getElementById('k-stories').textContent = String(deck.stories ?? 0);
        document.getElementById('k-branches').textContent = String(deck.branches ?? 0);

        document.getElementById('k-needs').toggleAttribute('data-pending', deck.needsYou > 0);
        var bmOk = Boolean(bm.online);
        setChip('st-deck', 'ok', '在线');
        setChip('st-dash', bmOk ? 'ok' : 'bad', bmOk ? '在线' : '未响应');
        setChip('st-wb', bmOk ? 'ok' : 'bad', bmOk ? '在线' : '未响应');

        var useH5 = isFeishu && bm.h5Enabled;
        // Some WebViews expose the bridge without a Feishu UA. This hint
        // selects Deck's H5 UI only and never grants access.
        function hubLink(direct, h5) {
          if (!useH5) return direct;
          return h5.startsWith('/hub/go/') ? h5 + '?client=feishu' : h5;
        }
        var dashUrl = hubLink(bm.dashboardUrl, bm.dashboardH5Url);
        var wbUrl = hubLink(bm.workbenchUrl, bm.workbenchH5Url);

        document.getElementById('go-dash').href = dashUrl;
        document.getElementById('nav-dash').href = dashUrl;
        document.getElementById('go-wb').href = wbUrl;
        document.getElementById('nav-wb').href = wbUrl;
        document.getElementById('tab-wb').href = wbUrl;

        var modeText = bm.h5Enabled ? '飞书免登' : '令牌登录';
        document.getElementById('k-dash-mode').textContent = modeText;
        document.getElementById('k-wb-mode').textContent = modeText;
        document.getElementById('ports-detail').textContent = '指挥台 :9388 · Botmux :' + String(bm.port || 7891);

        setChip('overall-health', bmOk ? 'ok' : 'warn', bmOk ? '全部 3 个系统在线' : '指挥台在线 · Botmux 未响应');
      })
      .catch(function(){
        document.getElementById('sync-at').textContent = '状态读取失败';
        setChip('overall-health', 'bad', '状态读取失败，请点刷新重试');
      });
  }

  document.getElementById('btn-refresh').addEventListener('click', load);
  load();
})();
</script>
</body>
</html>`;
}
