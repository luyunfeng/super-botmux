// Pure Feishu card builders (schema 2.0). Every callback uses a `deck.` action.
import type { AgentStatus, AgentView, BranchFlag, BranchView, DeckSnapshot, Recap, RecapRangeName } from '../types.js';
import { HERDR_KIND_TO_BOTMUX_CLI } from '../types.js';
import { ago, dayKey, duration } from '../core/time.js';
import { oneLine, truncate } from '../core/text.js';

type El = Record<string, unknown>;
type Template = 'blue' | 'red' | 'orange' | 'green' | 'grey' | 'turquoise' | 'purple';

export interface BoardCardOpts { now: number; tz: string; webUrl?: string }

export const AGENTS_PER_PAGE = 6;
export const SCREEN_LINES = 25;
export const SCREEN_MAX_CHARS = 2500;

/** Escape text for lark_md. */
export function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const plain = (content: string) => ({ tag: 'plain_text', content });
const md = (content: string): El => ({ tag: 'markdown', content });
const hr = (): El => ({ tag: 'hr' });

type BtnType = 'default' | 'primary' | 'danger';

function button(label: string, value: Record<string, unknown>, type: BtnType = 'default'): El {
  return { tag: 'button', text: plain(label), type, behaviors: [{ type: 'callback', value }] };
}

function urlButton(label: string, url: string): El {
  return { tag: 'button', text: plain(label), type: 'default', behaviors: [{ type: 'open_url', default_url: url }] };
}

/** A wrapping row of buttons. */
function row(buttons: El[]): El {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    columns: buttons.map(b => ({ tag: 'column', width: 'auto', elements: [b] })),
  };
}

function card(title: string, template: Template, elements: El[]): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: { title: plain(truncate(title, 60)), template },
    body: { elements },
  };
}

const STATUS_TEXT: Record<AgentStatus, string> = {
  working: '工作中',
  blocked: '等你',
  done: '刚完成一轮',
  idle: '空闲',
  unknown: '状态未知',
  exited: '已退出',
};

const STATUS_ORDER: Record<AgentStatus, number> = { blocked: 0, done: 1, working: 2, idle: 3, unknown: 4, exited: 4 };

function statusTemplate(status: AgentStatus): Template {
  if (status === 'blocked') return 'red';
  if (status === 'done') return 'green';
  if (status === 'working') return 'blue';
  return 'grey';
}

function statusPhrase(a: AgentView, now: number): string {
  const base = STATUS_TEXT[a.status];
  if (a.statusSince && (a.status === 'blocked' || a.status === 'done')) {
    return `${base} ${duration(now - a.statusSince)}`;
  }
  return base;
}

/** `人话标题 · 工作区/标签` or `claude · 工作区/标签`. */
export function agentLabel(a: AgentView): string {
  const where = [a.workspace, a.tab].filter(Boolean).join('/');
  const primary = a.summary?.title || a.name || a.cli;
  return [primary, where].filter(Boolean).join(' · ');
}

function agentAdoptCommand(a: AgentView): string | undefined {
  if (a.source !== 'herdr' || !a.adoptHint?.bots.length) return undefined;
  const bot = a.adoptHint.bots[0].replace(/`/g, '');
  return `@${bot} ${a.adoptHint.command}`;
}

function agentBlock(a: AgentView, now: number): El {
  const where = [a.workspace, a.tab].filter(Boolean).join('/');
  const displayName = a.summary?.title || a.name || a.cli;
  const codeTag = a.summary?.title && a.name && a.summary.title !== a.name ? ` (${esc(a.name)})` : '';
  const turns = a.turnsToday ? ` · 今日 ${a.turnsToday} 轮` : '';
  const head = [`**${esc(displayName)}**${codeTag}`, where ? esc(where) : '', statusPhrase(a, now) + turns].filter(Boolean).join(' · ');
  const linked = a.card ? `卡片 ${a.card}` : '未关联卡片';
  const brief = a.summary?.brief
    ? `${esc(truncate(oneLine(a.summary.brief), 100))}\n`
    : (a.title ? `${esc(truncate(oneLine(a.title), 80))} · ` : '');
  const needLine = a.summary?.nextInput && !/不用管|无需/.test(a.summary.nextInput)
    ? `\n👉 **待你输入**：${esc(truncate(oneLine(a.summary.nextInput), 80))}`
    : '';
  const adopt = agentAdoptCommand(a);
  const adoptLine = adopt ? `\n飞书接管：\`${adopt}\`` : '';
  return md(`${head}\n${brief}${linked}${needLine}${adoptLine}`);
}

// ─── board ──────────────────────────────────────────────────────────────────

export function boardCard(snapshot: DeckSnapshot, opts: BoardCardOpts): Record<string, unknown> {
  const { now, tz, webUrl } = opts;
  const els: El[] = [];
  if (snapshot.quip) els.push(md(esc(snapshot.quip)));

  els.push(md('**需要你**'));
  const attention = snapshot.attention.slice(0, 5);
  if (!attention.length) els.push(md('现在没有要你处理的事。'));
  for (const item of attention) {
    const sev = item.severity === 'high' ? '高' : item.severity === 'medium' ? '中' : '低';
    const detail = item.detail ? `\n${esc(truncate(oneLine(item.detail), 100))}` : '';
    els.push(md(`<text_tag color='${item.severity === 'high' ? 'red' : 'neutral'}'>${sev}</text_tag> ${esc(truncate(oneLine(item.title), 100))}${detail}`));
    if (item.agent && snapshot.agents.some(a => a.key === item.agent)) {
      els.push(row([button('看屏幕', { action: 'deck.peek', agent: item.agent })]));
    }
  }

  els.push(hr(), md('**进行中**'));
  const doing = snapshot.cards.filter(c => c.status === 'doing').slice(0, 6);
  if (!doing.length) els.push(md('没有进行中的卡片。'));
  for (const c of doing) {
    const live = snapshot.agents.find(a => a.card === c.id);
    const where = [c.repo ? c.repo.split('/').filter(Boolean).pop() : '', c.branch ? `@${c.branch}` : ''].join('');
    const parts = [`${c.id} ${esc(truncate(c.title, 50))}`, where ? esc(where) : '', live ? `${esc(live.cli)} ${STATUS_TEXT[live.status]}` : '']
      .filter(Boolean);
    els.push(md(parts.join(' · ')));
  }

  const today = dayKey(now, tz);
  const doneToday = snapshot.cards.filter(c => c.status === 'done' && c.doneAt && dayKey(Date.parse(c.doneAt), tz) === today).length;
  els.push(hr(), md(`待办 ${snapshot.counts.todo} · 进行中 ${snapshot.counts.doing} · 等我验收 ${snapshot.counts.review} · 今日完成 ${doneToday}`));

  const buttons = [
    button('现场 Agent', { action: 'deck.view', view: 'agents', page: 0 }, 'primary'),
    button('今日战报', { action: 'deck.view', view: 'recap', range: 'today' }),
    button('分支体检', { action: 'deck.view', view: 'branches' }),
    button('刷新', { action: 'deck.view', view: 'board' }),
  ];
  if (webUrl) buttons.push(urlButton('打开网页版', webUrl));
  els.push(row(buttons));
  return card('指挥台', snapshot.attention.some(a => a.severity === 'high') ? 'red' : 'blue', els);
}

// ─── agents ─────────────────────────────────────────────────────────────────

export function sortAgents(agents: AgentView[]): AgentView[] {
  return agents
    .map((a, i) => ({ a, i }))
    .sort((x, y) =>
      (STATUS_ORDER[x.a.status] - STATUS_ORDER[y.a.status])
      || ((y.a.turnsToday ?? 0) - (x.a.turnsToday ?? 0))
      || ((y.a.lastTurnAt ?? 0) - (x.a.lastTurnAt ?? 0))
      || (x.i - y.i),
    )
    .map(x => x.a);
}

export function agentsCard(snapshot: DeckSnapshot, page: number, now: number): Record<string, unknown> {
  const sorted = sortAgents(snapshot.agents);
  const pages = Math.max(1, Math.ceil(sorted.length / AGENTS_PER_PAGE));
  const p = Math.min(Math.max(0, Math.floor(page) || 0), pages - 1);
  const els: El[] = [];
  if (!sorted.length) els.push(md('现在没有在跑的 Agent。'));
  for (const a of sorted.slice(p * AGENTS_PER_PAGE, (p + 1) * AGENTS_PER_PAGE)) {
    els.push(agentBlock(a, now));
    const btns = [button('看屏幕', { action: 'deck.peek', agent: a.key }), button('接管说明', { action: 'deck.adopt', agent: a.key })];
    if (!a.card) btns.push(button('建卡', { action: 'deck.mkcard', agent: a.key }));
    els.push(row(btns));
  }
  const nav: El[] = [];
  if (p > 0) nav.push(button('上一页', { action: 'deck.view', view: 'agents', page: p - 1 }));
  if (p < pages - 1) nav.push(button('下一页', { action: 'deck.view', view: 'agents', page: p + 1 }));
  nav.push(button('刷新', { action: 'deck.view', view: 'agents', page: p }), button('返回看板', { action: 'deck.view', view: 'board' }));
  els.push(hr(), row(nav));
  const title = pages > 1 ? `现场 Agent（${p + 1}/${pages}）` : '现场 Agent';
  return card(title, sorted.some(a => a.status === 'blocked') ? 'red' : 'blue', els);
}

// ─── single agent ───────────────────────────────────────────────────────────

/** Last `SCREEN_LINES` lines, at most `SCREEN_MAX_CHARS` characters, safe inside a code fence. */
export function screenExcerpt(screen: string): string {
  const lines = screen.replace(/\r/g, '').replace(/\s+$/g, '').split('\n').slice(-SCREEN_LINES);
  let text = lines.join('\n').replace(/```/g, "'''");
  if (text.length > SCREEN_MAX_CHARS) text = '…' + text.slice(-(SCREEN_MAX_CHARS - 1));
  return text;
}

const KEYPAD: Array<[string, string]> = [
  ['回车', 'Enter'], ['1', '1'], ['2', '2'], ['3', '3'], ['Esc', 'Escape'], ['y', 'y'], ['n', 'n'],
];

function replyForm(agentKey: string): El {
  return {
    tag: 'form',
    name: 'reply',
    elements: [
      { tag: 'input', name: 'text', width: 'fill', max_length: 2000, placeholder: plain('回复这个 Agent…') },
      {
        tag: 'button', name: 'send', type: 'primary', text: plain('发送'),
        form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'deck.prompt', agent: agentKey } }],
      },
    ],
  };
}

export function agentScreenCard(agent: AgentView, screen: string, now: number): Record<string, unknown> {
  const els: El[] = [
    md(`${statusPhrase(agent, now)}${agent.title ? ` · ${esc(truncate(oneLine(agent.title), 80))}` : ''}`),
    md('```text\n' + (screenExcerpt(screen) || '（屏幕为空）') + '\n```'),
    replyForm(agent.key),
    row(KEYPAD.map(([label, keys]) => button(label, { action: 'deck.keys', agent: agent.key, keys, since: agent.statusSince ?? 'unknown' }))),
    row([
      button('刷新屏幕', { action: 'deck.peek', agent: agent.key }, 'primary'),
      button('返回现场', { action: 'deck.view', view: 'agents', page: 0 }),
    ]),
  ];
  return card(`${agentLabel(agent)} · ${STATUS_TEXT[agent.status]}`, statusTemplate(agent.status), els);
}

/** Compact card for direct-message reminders. `excerpt` is the screen text when known. */
export function agentAlertCard(
  agent: AgentView,
  excerpt: string | undefined,
  opts: { now: number; headline: string; webUrl?: string; summary?: string; template?: Template },
): Record<string, unknown> {
  const els: El[] = [];
  const summary = opts.summary?.trim();
  if (summary) els.push(md(summary));
  els.push(agentBlock(agent, opts.now));
  const showRaw = Boolean(excerpt) && (!summary || agent.status === 'blocked');
  if (showRaw && excerpt) {
    els.push(md('```text\n' + screenExcerpt(excerpt).split('\n').slice(-12).join('\n') + '\n```'));
  }
  els.push(replyForm(agent.key));
  const btns = [button('看屏幕', { action: 'deck.peek', agent: agent.key }, 'primary')];
  if (opts.webUrl) btns.push(urlButton('打开网页版', opts.webUrl));
  els.push(row(btns));
  return card(opts.headline, opts.template ?? statusTemplate(agent.status), els);
}

// ─── adopt ──────────────────────────────────────────────────────────────────

export function adoptCard(agent: AgentView): Record<string, unknown> {
  const els: El[] = [
    md(`**${esc(agentLabel(agent))}**`),
    md('**遥控**（任何 CLI 都可用，不需要机器人）\n在这里看屏幕、回复一句话、按回车或数字键。'),
    row([button('看屏幕', { action: 'deck.peek', agent: agent.key }, 'primary')]),
    hr(),
  ];
  const pane = agent.paneId ?? agent.key.replace(/^herdr:/, '');
  if (agent.adoptHint?.bots.length) {
    const lines = agent.adoptHint.bots.map(b => `- \`@${b.replace(/`/g, '')} /adopt ${pane}\``);
    els.push(md(`**完整接管**（话题和窗格双向同步）\n在话题里发：\n${lines.join('\n')}`));
  } else {
    const botmuxCli = HERDR_KIND_TO_BOTMUX_CLI[agent.cli] ?? agent.cli;
    els.push(md(`**完整接管**\n现在没有机器人能接管它。需要一个 CLI 类型为 \`${botmuxCli}\` 的 botmux 机器人，再发 \`@机器人 /adopt ${pane}\`。\n不接管也能遥控。`));
  }
  els.push(row([button('返回现场', { action: 'deck.view', view: 'agents', page: 0 })]));
  return card('接管说明', 'purple', els);
}

// ─── recap ──────────────────────────────────────────────────────────────────

function bullets(lines: string[], max: number): string {
  const shown = lines.slice(0, max).map(l => `- ${esc(truncate(oneLine(l), 90))}`);
  if (lines.length > max) shown.push(`- 另有 ${lines.length - max} 条`);
  return shown.join('\n');
}

export function recapCard(recap: Recap): Record<string, unknown> {
  const els: El[] = [];
  const section = (title: string, body: string) => els.push(md(`**${title}**\n${body}`));
  if (recap.doneCards.length) {
    section('完成的卡片', bullets(recap.doneCards.map(c => `${c.id} ${c.title}${c.outcome ? `：${c.outcome}` : ''}`), 8));
  }
  if (recap.fixes.length) section('修复', bullets(recap.fixes, 8));
  if (recap.features.length) section('新功能', bullets(recap.features, 8));
  if (recap.commitsByRepo.length) {
    section('提交', bullets(recap.commitsByRepo.map(r => `${r.name}：${r.count} 个提交，${r.branches.length} 个分支`), 6));
  }
  if (recap.agentTurns.length) {
    section('Agent 干活', bullets(recap.agentTurns.map(t => `${t.label}：${t.turns} 轮${t.lastTitle ? `，最近：${t.lastTitle}` : ''}`), 6));
  }
  if (recap.unfiled.length) {
    section('未归档', bullets(recap.unfiled.map(u => `${u.label ?? u.repo ?? '未知'}：${u.count} 条，${u.sample}`), 4));
  }
  if (recap.branchIssues.length) section('分支问题', `${recap.branchIssues.length} 个分支需要处理，见分支体检。`);
  if (!els.length) els.push(md('这段时间没有记录。'));
  if (recap.quip) els.push(hr(), md(esc(recap.quip)));
  const ranges: Array<[string, RecapRangeName]> = [['今天', 'today'], ['昨天', 'yesterday'], ['近 7 天', '7d']];
  els.push(row([
    ...ranges.map(([label, range]) => button(label, { action: 'deck.view', view: 'recap', range }, range === recap.range.name ? 'primary' : 'default')),
    button('返回看板', { action: 'deck.view', view: 'board' }),
  ]));
  return card(`战报 · ${recap.range.label}`, 'green', els);
}

// ─── branches ───────────────────────────────────────────────────────────────

export const FLAG_LABEL: Record<BranchFlag, string> = {
  stale: '僵尸',
  orphan: '无主',
  merged: '已合并',
  'done-unmerged': '完成未合并',
  dirty: '有改动',
  detached: '游离',
  'gone-upstream': '远端已删',
  prunable: '可清理',
};

const MAX_BRANCH_ROWS = 15;

export function branchesCard(branches: BranchView[], now = Date.now()): Record<string, unknown> {
  const flagged = branches.filter(b => b.flags.length > 0);
  const shown = flagged.slice(0, MAX_BRANCH_ROWS);
  const els: El[] = [];
  if (!flagged.length) els.push(md('所有分支都很干净。'));
  const byRepo = new Map<string, BranchView[]>();
  for (const b of shown) byRepo.set(b.repoName, [...(byRepo.get(b.repoName) ?? []), b]);
  for (const [repo, list] of byRepo) {
    const lines = list.map(b => {
      const flags = b.flags.map(f => FLAG_LABEL[f]).join('、');
      const sug = b.suggestion ? `\n  \`${b.suggestion.replace(/`/g, "'")}\`` : '';
      return `- **${esc(truncate(b.name, 50))}** ${flags} · ${ago(b.lastCommitAt, now)}${sug}`;
    });
    els.push(md(`**${esc(repo)}**\n${lines.join('\n')}`));
  }
  if (flagged.length > shown.length) els.push(md(`另有 ${flagged.length - shown.length} 个分支未列出。`));
  els.push(row([
    button('刷新', { action: 'deck.view', view: 'branches' }, 'primary'),
    button('返回看板', { action: 'deck.view', view: 'board' }),
  ]));
  return card(`分支体检（${flagged.length}）`, flagged.length ? 'orange' : 'green', els);
}
