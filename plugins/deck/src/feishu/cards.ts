// Pure Feishu card builders (schema 2.0). Every callback uses a `deck.` action.
import type { AgentStatus, AgentView, BranchFlag, BranchView, DeckSnapshot, Recap, RecapRangeName } from '../types.js';
import { needsUser } from '../types.js';
import type { PersonalActionItem, PersonalActionSource, PersonalStoryEntry, StoryStatus } from '../core/personal-actions.js';
import type { ArchiveMemoryEntry, ArchiveWeekSummary, HotMemorySnapshot, RepoMemoryHit, RepoMemorySummary } from '../core/personal-memory.js';
import { ago, dayKey, duration } from '../core/time.js';
import { feishuText } from '../core/feishu-text.js';
import type { InboxItem } from '../core/attention-inbox.js';
import { oneLine, truncate } from '../core/text.js';

type El = Record<string, unknown>;
type Template = 'blue' | 'red' | 'orange' | 'green' | 'grey' | 'turquoise' | 'purple';

export interface BoardCardOpts { now: number; tz: string; webUrl?: string; personalActiveCount?: number }

export interface StoryCardInput {
  storyline: PersonalStoryEntry[];
  active: PersonalActionItem[];
  dismissedCount: number;
  memorySuggestions: string[];
  updatedAt: number;
  engine?: string;
}

export interface MemoryCardInput {
  hot: HotMemorySnapshot;
  archives: ArchiveWeekSummary[];
  repoMemories: RepoMemorySummary[];
  query?: string;
  searchHits?: {
    hot: string[];
    archive: ArchiveMemoryEntry[];
    repo: RepoMemoryHit[];
  };
}

export const AGENTS_PER_PAGE = 6;
export const SCREEN_LINES = 25;
export const SCREEN_MAX_CHARS = 2500;

/** Escape text for lark_md. */
export function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

type BtnType = 'default' | 'primary' | 'primary_filled' | 'danger' | 'danger_filled';

interface CardHeaderOpts {
  subtitle?: string;
  icon?: string;
  tags?: Array<{ text: string; color: string }>;
}

const plain = (content: string) => ({ tag: 'plain_text', content });
const md = (content: string, extra: Record<string, unknown> = {}): El => ({ tag: 'markdown', content, ...extra });
const hr = (): El => ({ tag: 'hr', margin: '8px 0px 8px 0px' });

function stdIcon(token: string, color?: string): El {
  return { tag: 'standard_icon', token, ...(color ? { color } : {}) };
}

function iconDiv(token: string, color: string, content: string, lines?: number, margin = '0px'): El {
  return {
    tag: 'div',
    margin,
    icon: stdIcon(token, color),
    text: { tag: 'lark_md', content, ...(lines ? { lines } : {}) },
  };
}

function sectionHeader(token: string, color: string, title: string, note?: string): El {
  const label = note ? `**${title}**  <font color='grey'>${esc(note)}</font>` : `**${title}**`;
  return iconDiv(token, color, label, 1, '4px 0px 8px 0px');
}

function button(
  label: string,
  value: Record<string, unknown>,
  type: BtnType = 'default',
  opts: { icon?: string; width?: 'default' | 'fill'; size?: 'small' | 'medium'; margin?: string } = {},
): El {
  return {
    tag: 'button',
    text: plain(label),
    type,
    ...(opts.size ? { size: opts.size } : {}),
    ...(opts.width ? { width: opts.width } : {}),
    ...(opts.margin ? { margin: opts.margin } : {}),
    ...(opts.icon ? { icon: stdIcon(opts.icon) } : {}),
    behaviors: [{ type: 'callback', value }],
  };
}

function urlButton(
  label: string,
  url: string,
  type: BtnType = 'default',
  opts: { icon?: string; width?: 'default' | 'fill'; size?: 'small' | 'medium' } = {},
): El {
  return {
    tag: 'button',
    text: plain(label),
    type,
    ...(opts.size ? { size: opts.size } : {}),
    ...(opts.width ? { width: opts.width } : {}),
    ...(opts.icon ? { icon: stdIcon(opts.icon) } : {}),
    behaviors: [{ type: 'open_url', default_url: url }],
  };
}

/** A wrapping row of buttons. */
function row(buttons: El[], margin = '0px'): El {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    margin,
    columns: buttons.map(b => ({ tag: 'column', width: 'auto', elements: [b] })),
  };
}

/** Rounded Bento container (works on all Feishu client versions without column.background_style limits). */
function bentoBox(
  elements: El[],
  opts: {
    bg?: string;
    border?: string;
    padding?: string;
    spacing?: string;
    margin?: string;
    url?: string;
  } = {},
): El {
  return {
    tag: 'interactive_container',
    width: 'fill',
    has_border: true,
    border_color: opts.border ?? 'grey-200',
    background_style: opts.bg ?? 'grey-50',
    corner_radius: '8px',
    padding: opts.padding ?? '12px 12px 12px 12px',
    vertical_spacing: opts.spacing ?? '4px',
    margin: opts.margin ?? '0px 0px 8px 0px',
    ...(opts.url ? { behaviors: [{ type: 'open_url', default_url: opts.url }] } : {}),
    elements,
  };
}

/** Horizontal KPI stat strip (P1 focus + P7 responsive weighted columns). */
function kpiStrip(items: Array<{ value: string; label: string; color?: string }>, margin = '0px 0px 12px 0px'): El {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    margin,
    columns: items.map(it => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [
        bentoBox([
          md(`## <font color='${it.color ?? 'blue'}'>${esc(it.value)}</font>`, { text_align: 'center' }),
          md(`<font color='grey'>${esc(it.label)}</font>`, { text_align: 'center', text_size: 'notation' }),
        ], { bg: 'grey-50', border: 'grey-200', padding: '10px 6px 10px 6px', spacing: '2px', margin: '0px' }),
      ],
    })),
  };
}

function card(
  title: string,
  template: Template,
  elements: El[],
  opts: CardHeaderOpts = {},
): Record<string, unknown> {
  const header: Record<string, unknown> = {
    title: plain(truncate(title, 60)),
    template,
    icon: stdIcon(opts.icon ?? 'myai_colorful'),
  };
  if (opts.subtitle) header.subtitle = plain(truncate(opts.subtitle, 80));
  if (opts.tags?.length) {
    header.text_tag_list = opts.tags.slice(0, 3).map(t => ({
      tag: 'text_tag',
      text: plain(t.text),
      color: t.color,
    }));
  }
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header,
    body: {
      padding: '12px 12px 20px 12px',
      vertical_spacing: '0px',
      elements,
    },
  };
}

const STATUS_TEXT: Record<AgentStatus, string> = {
  working: '工作中',
  blocked: '等你',
  needs_you: '需要你处理',
  done: '刚完成一轮',
  idle: '空闲',
  unknown: '状态未知',
  exited: '已退出',
};

const STATUS_ORDER: Record<AgentStatus, number> = { blocked: 0, needs_you: 0, done: 1, working: 2, idle: 3, unknown: 4, exited: 4 };

function statusTemplate(status: AgentStatus): Template {
  if (needsUser(status)) return 'red';
  if (status === 'done') return 'green';
  if (status === 'working') return 'blue';
  return 'grey';
}

function statusPhrase(a: AgentView, now: number): string {
  const base = STATUS_TEXT[a.status];
  if (a.statusSince && (needsUser(a.status) || a.status === 'done')) {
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
  if (!a.adoptHint?.bots.length) return undefined;
  const bot = a.adoptHint.bots[0].replace(/`/g, '');
  return `@${bot} ${a.adoptHint.command}`;
}

function agentBlock(a: AgentView, now: number): El {
  const where = [a.workspace, a.tab].filter(Boolean).join('/');
  const displayName = a.summary?.title || a.name || a.cli;
  const codeTag = a.summary?.title && a.name && a.summary.title !== a.name ? ` (${esc(a.name)})` : '';
  const turns = a.turnsToday ? ` · 今日 ${a.turnsToday} 轮` : '';
  const head = [`**${esc(displayName)}**${codeTag}`, esc(a.sourceLabel || a.source), where ? esc(where) : '', esc(a.branch || ''), statusPhrase(a, now) + turns].filter(Boolean).join(' · ');
  const linked = a.card ? `卡片 ${a.card}` : '未关联卡片';
  const summary = a.summary?.brief || a.lastSaid;
  const brief = summary
    ? `${esc(truncate(oneLine(summary), 100))}\n`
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
  const today = dayKey(now, tz);
  const doneToday = snapshot.cards.filter(c => c.status === 'done' && c.doneAt && dayKey(Date.parse(c.doneAt), tz) === today).length;
  const personalCnt = opts.personalActiveCount ?? 0;
  const els: El[] = [];

  els.push(kpiStrip([
    { value: String(personalCnt), label: '会议与飞书', color: personalCnt > 0 ? 'blue' : 'grey' },
    { value: String(snapshot.counts.doing), label: '进行中', color: 'blue' },
    { value: String(snapshot.counts.review), label: '等我验收', color: snapshot.counts.review > 0 ? 'violet' : 'grey' },
    { value: String(doneToday), label: '今日完成', color: 'turquoise' },
  ]));

  els.push(sectionHeader('bell_outlined', 'blue', '需要你', (snapshot.attentionInbox ?? snapshot.attention).length ? `${(snapshot.attentionInbox ?? snapshot.attention).length} 项` : undefined));
  const attention = (snapshot.attentionInbox ?? snapshot.attention).slice(0, 5);
  if (!attention.length) {
    els.push(bentoBox([md('<font color=\'grey\'>现在没有要你处理的事。</font>')], { bg: 'grey-50', border: 'grey-200' }));
  } else {
    for (const item of attention) {
      const sev = 'priority' in item ? item.priority : item.severity === 'high' ? '高' : item.severity === 'medium' ? '中' : '低';
      const detail = item.detail ? `\n<font color='grey'>${esc(truncate(oneLine(item.detail), 90))}</font>` : '';
      const boxEls: El[] = [
        md(`<text_tag color='${item.severity === 'high' ? 'red' : 'blue'}'>${sev}</text_tag> **${esc(truncate(oneLine(item.title), 80))}**${detail}`),
      ];
      if ('officeId' in item && item.officeId) {
        boxEls.push(row([button('取消关注', { action: 'deck.pa_dismiss', id: item.officeId }, 'default', { size: 'small' })]));
      }
      if (item.agent && snapshot.agents.some(a => a.key === item.agent && (a.capabilities?.readScreen || a.feishuUrl))) {
        boxEls.push(row([button('看屏幕', { action: 'deck.peek', agent: item.agent }, 'primary', { size: 'small' })], '4px 0px 0px 0px'));
      }
      els.push(bentoBox(boxEls, {
        bg: item.severity === 'high' ? 'blue-50' : 'grey-50',
        border: item.severity === 'high' ? 'blue-100' : 'grey-200',
        padding: '10px 12px 10px 12px',
      }));
    }
  }

  for (const source of new Set(snapshot.agents.map(a => a.source))) {
    const agents = snapshot.agents.filter(a => a.source === source);
    if (agents.length) els.push(md(agents.slice(0, 3).map(a =>
      [esc(a.sourceLabel || a.source), esc(a.name || a.cli), esc(a.branch || ''), STATUS_TEXT[a.status]].filter(Boolean).join(' · ')
    ).join('\n')));
  }
  els.push(sectionHeader('time_outlined', 'blue', '进行中'));
  const doing = snapshot.cards.filter(c => c.status === 'doing').slice(0, 6);
  if (!doing.length) {
    els.push(bentoBox([md('<font color=\'grey\'>没有进行中的卡片。</font>')], { bg: 'grey-50', border: 'grey-200' }));
  } else {
    const doingLines = doing.map(c => {
      const live = snapshot.agents.find(a => a.card === c.id);
      const where = [c.repo ? c.repo.split('/').filter(Boolean).pop() : '', c.branch ? `@${c.branch}` : ''].join('');
      const parts = [`**${c.id}** ${esc(truncate(c.title, 46))}`, where ? `<font color='grey'>${esc(where)}</font>` : '', live ? `${esc(live.cli)} ${STATUS_TEXT[live.status]}` : '']
        .filter(Boolean);
      return `- ${parts.join(' · ')}`;
    });
    els.push(bentoBox([md(doingLines.join('\n'))], { bg: 'grey-50', border: 'grey-200', padding: '10px 12px 10px 12px' }));
  }

  els.push(bentoBox([
    md(`<font color='grey'>待办 ${snapshot.counts.todo} · 进行中 ${snapshot.counts.doing} · 等我验收 ${snapshot.counts.review} · 今日完成 ${doneToday}${personalCnt ? ` · 会议/飞书待处理 ${personalCnt}` : ''}</font>`, { text_size: 'notation' }),
  ], { bg: 'grey-50', border: 'grey-200', padding: '8px 12px 8px 12px', margin: '0px 0px 12px 0px' }));

  els.push(button('查看上班故事线与待处理', { action: 'deck.view', view: 'story' }, 'primary_filled', {
    icon: 'chat_outlined',
    width: 'fill',
    margin: '0px 0px 8px 0px',
  }));
  const buttons = [
    button('现场 Agent', { action: 'deck.view', view: 'agents', page: 0 }, 'default', { size: 'small' }),
    button('长期记忆', { action: 'deck.view', view: 'memory' }, 'default', { size: 'small' }),
    button('今日战报', { action: 'deck.view', view: 'recap', range: 'today' }, 'default', { size: 'small' }),
    button('分支体检', { action: 'deck.view', view: 'branches' }, 'default', { size: 'small' }),
    button('刷新', { action: 'deck.view', view: 'board' }, 'default', { size: 'small' }),
  ];
  if (webUrl) buttons.push(urlButton('网页版', webUrl, 'default', { size: 'small' }));
  els.push(row(buttons));

  const tags: Array<{ text: string; color: string }> = [];
  if (personalCnt > 0) tags.push({ text: `待处理 ${personalCnt}`, color: 'blue' });
  if ((snapshot.attentionInbox ?? snapshot.attention).some(a => a.severity === 'high')) tags.push({ text: '需关注', color: 'red' });
  return card('Super Agent 指挥台', (snapshot.attentionInbox ?? snapshot.attention).some(a => a.severity === 'high') ? 'red' : 'blue', els, {
    subtitle: snapshot.quip || '总控中转 · 现场调度',
    icon: 'myai_colorful',
    tags,
  });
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
    const btns: El[] = [];
    if (!a.capabilities || a.capabilities.readScreen || a.feishuUrl) {
      btns.push(button(a.feishuUrl ? '查看话题' : '看屏幕', { action: 'deck.peek', agent: a.key }));
    }
    if (a.adoptHint) btns.push(button('接管说明', { action: 'deck.adopt', agent: a.key }));
    if (!a.card) btns.push(button('建卡', { action: 'deck.mkcard', agent: a.key }));
    if (btns.length) els.push(row(btns));
  }
  const nav: El[] = [];
  if (p > 0) nav.push(button('上一页', { action: 'deck.view', view: 'agents', page: p - 1 }));
  if (p < pages - 1) nav.push(button('下一页', { action: 'deck.view', view: 'agents', page: p + 1 }));
  nav.push(button('刷新', { action: 'deck.view', view: 'agents', page: p }), button('返回看板', { action: 'deck.view', view: 'board' }));
  els.push(hr(), row(nav));
  const title = pages > 1 ? `现场 Agent（${p + 1}/${pages}）` : '现场 Agent';
  return card(title, sorted.some(a => needsUser(a.status)) ? 'red' : 'blue', els);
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
    ...(!agent.capabilities || agent.capabilities.sendReply ? [replyForm(agent.key)] : []),
    ...(!agent.capabilities?.sendKeys ? [] : [row(KEYPAD.map(([label, keys]) => button(label, { action: 'deck.keys', agent: agent.key, keys, since: agent.statusSince ?? 'unknown' })))]),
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
  const showRaw = Boolean(excerpt) && (!summary || needsUser(agent.status));
  if (showRaw && excerpt) {
    els.push(md('```text\n' + screenExcerpt(excerpt).split('\n').slice(-12).join('\n') + '\n```'));
  }
  if (!agent.capabilities || agent.capabilities.sendReply) els.push(replyForm(agent.key));
  const btns: El[] = [];
  if (!agent.capabilities || agent.capabilities.readScreen) btns.push(button('看屏幕', { action: 'deck.peek', agent: agent.key }, 'primary'));
  if (opts.webUrl) btns.push(urlButton('打开网页版', opts.webUrl));
  if (btns.length) els.push(row(btns));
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
  const command = agent.adoptHint?.command ?? '';
  if (agent.adoptHint?.bots.length) {
    const lines = agent.adoptHint.bots.map(b => `- \`@${b.replace(/`/g, '')} ${command}\``);
    els.push(md(`**完整接管**（话题和窗格双向同步）\n在话题里发：\n${lines.join('\n')}`));
  } else {
    const botmuxCli = agent.adoptHint?.cli ?? agent.cli;
    els.push(md(`**完整接管**\n现在没有机器人能接管它。需要一个 CLI 类型为 \`${botmuxCli}\` 的 botmux 机器人，再发 \`@机器人 ${command}\`。\n不接管也能遥控。`));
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

// ─── personal storyline & actions (/deck story) ─────────────────────────────

const STORY_STATUS_META: Record<StoryStatus, { label: string; color: string; icon: string }> = {
  active: { label: '推进中', color: 'blue', icon: 'chat_outlined' },
  waiting: { label: '待确认', color: 'violet', icon: 'time_outlined' },
  done: { label: '已对齐', color: 'turquoise', icon: 'done_outlined' },
};

const PA_SOURCE_META: Record<PersonalActionSource, { label: string; color: string; icon: string }> = {
  'promise-debt': { label: '待兑现', color: 'orange', icon: 'time_outlined' },
  meeting: { label: '会议遗留', color: 'purple', icon: 'calendar_outlined' },
  approval: { label: '待审批', color: 'red', icon: 'approval_outlined' },
  at: { label: '群里 @我', color: 'blue', icon: 'chat_outlined' },
  dm: { label: '私聊找我', color: 'indigo', icon: 'mail_outlined' },
  task: { label: '飞书待办', color: 'turquoise', icon: 'done_outlined' },
};

function storyTile(st: PersonalStoryEntry): El {
  const sm = STORY_STATUS_META[st.status] ?? STORY_STATUS_META.active;
  const tileEls: El[] = [
    iconDiv(sm.icon, sm.color, `**${esc(truncate(oneLine(st.topic), 22))}**`, 1),
    md(`<text_tag color='${sm.color}'>${sm.label}</text_tag>`),
    md(esc(truncate(oneLine(st.summary), 72))),
  ];
  const latest = (st.timeline ?? []).slice(0, 1)[0];
  if (latest) {
    tileEls.push(md(`<font color='grey'>· ${esc(truncate(oneLine(latest), 46))}</font>`, { text_size: 'notation' }));
  }
  if (st.nextStep) {
    tileEls.push(md(`<font color='blue'>**下一步**：${esc(truncate(oneLine(st.nextStep), 40))}</font>`, { text_size: 'notation' }));
  }
  return bentoBox(tileEls, {
    bg: 'grey-50',
    border: 'grey-200',
    padding: '12px 12px 12px 12px',
    spacing: '4px',
    margin: '0px',
    url: st.url,
  });
}

export function storyCard(
  input: StoryCardInput,
  opts: { now?: number; webUrl?: string; assistantName?: string; headline?: string } = {},
): Record<string, unknown> {
  const now = opts.now ?? Date.now();
  const els: El[] = [];
  const stories = input.storyline.slice(0, 4);
  const shown = input.active.slice(0, 5);
  const meetingCount = input.active.filter(x => x.source === 'meeting' || x.source === 'approval').length;

  // 1. Top blue summary banner (like screenshot announcement strip)
  const metaText = `${input.engine || 'doubao · 5 (high)'} · ${input.updatedAt ? `${ago(input.updatedAt, now)}更新` : '待扫描'}`;
  els.push(bentoBox([
    iconDiv('info_outlined', 'blue', `**<font color='blue'>今日工作脉络已更新</font>**`, 1),
    md(`已聚合近期重点标签群、视频会议纪要、跨群 @我、私聊与仓库只读记忆，共串起 **${stories.length} 条故事线**、筛出 **${input.active.length} 项待处理**${meetingCount ? `（含 **${meetingCount} 项**会议/审批重点）` : ''}。`),
  ], { bg: 'blue-50', border: 'blue-100', padding: '10px 12px 10px 12px', spacing: '4px', margin: '0px 0px 12px 0px' }));

  // 2. KPI 3-column Bento strip
  els.push(kpiStrip([
    { value: String(stories.length), label: '上班故事线', color: 'blue' },
    { value: String(input.active.length), label: '待我处理', color: input.active.length > 0 ? 'violet' : 'grey' },
    { value: String(input.dismissedCount), label: '已取消关注', color: 'grey' },
  ]));

  // 3. 2x2 Bento Grid for Work Storylines (screenshot signature layout!)
  els.push(sectionHeader('group_outlined', 'blue', '上班故事线', stories.length ? '点击卡片直达飞书原讨论' : undefined));
  if (!stories.length) {
    els.push(bentoBox([
      md('<font color=\'grey\'>暂无故事线，点下方「立即深度重扫」由豆包 Pro 串联你的会议、标签群与研发进度。</font>'),
    ], { bg: 'grey-50', border: 'grey-200', margin: '0px 0px 12px 0px' }));
  } else {
    for (let i = 0; i < stories.length; i += 2) {
      const pair = stories.slice(i, i + 2);
      if (pair.length === 2) {
        els.push({
          tag: 'column_set',
          flex_mode: 'bisect',
          horizontal_spacing: '8px',
          margin: '0px 0px 8px 0px',
          columns: pair.map(st => ({ tag: 'column', width: 'weighted', weight: 1, elements: [storyTile(st)] })),
        });
      } else {
        els.push(bentoBox([
          iconDiv((STORY_STATUS_META[pair[0].status] ?? STORY_STATUS_META.active).icon, (STORY_STATUS_META[pair[0].status] ?? STORY_STATUS_META.active).color, `**${esc(truncate(oneLine(pair[0].topic), 28))}**`, 1),
          md(`<text_tag color='${(STORY_STATUS_META[pair[0].status] ?? STORY_STATUS_META.active).color}'>${(STORY_STATUS_META[pair[0].status] ?? STORY_STATUS_META.active).label}</text_tag> ${esc(truncate(oneLine(pair[0].summary), 90))}`),
          ...(pair[0].nextStep ? [md(`<font color='blue'>**下一步**：${esc(truncate(oneLine(pair[0].nextStep), 60))}</font>`, { text_size: 'notation' })] : []),
        ], { bg: 'grey-50', border: 'grey-200', padding: '12px 12px 12px 12px', margin: '0px 0px 8px 0px', url: pair[0].url }));
      }
    }
  }

  // 4. Interactive Action Cards (each in its own rounded bordered container)
  els.push(sectionHeader('bell_outlined', 'blue', `需要你处理（${input.active.length} 项）`, input.active.length > shown.length ? `展示前 ${shown.length} 项` : undefined));
  if (!shown.length) {
    els.push(bentoBox([
      md('<font color=\'grey\'>当前没有待处理的会议遗留或飞书找你事项。</font>'),
    ], { bg: 'grey-50', border: 'grey-200', margin: '0px 0px 12px 0px' }));
  } else {
    for (const item of shown) {
      const src = PA_SOURCE_META[item.source] ?? PA_SOURCE_META.at;
      const isHighlight = item.priority === 'high' || item.source === 'meeting' || item.source === 'approval';
      const subParts = [feishuText(item.who), item.due ? `截止 ${item.due}` : ''].filter(Boolean);
      const itemEls: El[] = [
        iconDiv(src.icon, src.color, `<text_tag color='${src.color}'>${src.label}</text_tag> **${esc(truncate(feishuText(item.title), 36))}**`, 2),
      ];
      if (subParts.length || item.detail) {
        const desc = [
          item.detail ? esc(truncate(feishuText(item.detail), 120)) : '',
          subParts.length ? `<font color='grey'>${esc(subParts.join(' · '))}</font>` : '',
        ].filter(Boolean).join('\n');
        itemEls.push(md(desc, { text_size: 'notation' }));
      }
      const btns: El[] = [];
      if (item.url) btns.push(urlButton('去飞书', item.url, 'primary', { size: 'small' }));
      btns.push(button('转任务卡', { action: 'deck.pa_mkcard', id: item.id }, 'default', { size: 'small' }));
      btns.push(button('取消关注', { action: 'deck.pa_dismiss', id: item.id }, 'default', { size: 'small' }));
      itemEls.push(row(btns, '4px 0px 0px 0px'));
      els.push(bentoBox(itemEls, {
        bg: isHighlight ? 'blue-50' : 'grey-50',
        border: isHighlight ? 'blue-100' : 'grey-200',
        padding: '10px 12px 10px 12px',
        spacing: '4px',
        margin: '0px 0px 8px 0px',
      }));
    }
  }

  // 5. Doubao Memory Suggestions (highlighted blue-50 strip)
  const sugs = input.memorySuggestions.slice(0, 2);
  if (sugs.length) {
    els.push(sectionHeader('pin_outlined', 'violet', (opts.assistantName ?? '助手') + '建议记住', '一键存入 4000 字热记忆'));
    sugs.forEach((s, i) => {
      els.push(bentoBox([
        md(esc(truncate(oneLine(s), 100))),
        row([
          button('记住', { action: 'deck.mem_sug_add', i }, 'primary_filled', { size: 'small' }),
          button('忽略', { action: 'deck.mem_sug_drop', i }, 'default', { size: 'small' }),
        ], '4px 0px 0px 0px'),
      ], { bg: 'violet-50', border: 'violet-100', padding: '10px 12px 10px 12px', margin: '0px 0px 8px 0px' }));
    });
  }

  // 6. Full-width primary CTA + secondary navigation row (screenshot bottom bar)
  els.push(button('立即深度重扫（豆包 Pro）', { action: 'deck.story_refresh' }, 'primary_filled', {
    icon: 'time_outlined',
    width: 'fill',
    margin: '4px 0px 8px 0px',
  }));
  const nav: El[] = [
    button('长期记忆', { action: 'deck.view', view: 'memory' }, 'default', { size: 'small' }),
    button('刷新卡片', { action: 'deck.view', view: 'story' }, 'default', { size: 'small' }),
    button('返回看板', { action: 'deck.view', view: 'board' }, 'default', { size: 'small' }),
  ];
  if (opts.webUrl) nav.push(urlButton('打开网页版', opts.webUrl, 'default', { size: 'small' }));
  els.push(row(nav));

  const title = (opts.headline ?? (opts.assistantName ?? '助手') + '故事线与待处理').replace(/^[✨📌✅\s]+/, '');
  const tags: Array<{ text: string; color: string }> = [
    { text: `故事线 ${stories.length}`, color: 'blue' },
    { text: `待处理 ${input.active.length}`, color: input.active.length > 0 ? 'violet' : 'neutral' },
  ];
  return card(title, 'blue', els, {
    subtitle: metaText,
    icon: 'myai_colorful',
    tags,
  });
}

// ─── two-tier long-term memory + read-only repo memory (/deck mem) ──────────

export function memoryCard(
  input: MemoryCardInput,
  opts: { webUrl?: string } = {},
): Record<string, unknown> {
  const els: El[] = [];
  const pct = Math.min(100, Math.round((input.hot.used / (input.hot.limit || 4000)) * 100));
  const repoTotal = input.repoMemories.reduce((n, r) => n + r.totalCount, 0);

  // 1. KPI strip
  els.push(kpiStrip([
    { value: `${input.hot.used}/${input.hot.limit}`, label: `热记忆 (${pct}%)`, color: pct >= 85 ? 'violet' : 'blue' },
    { value: `${input.archives.length} 周`, label: '按周冷归档', color: 'turquoise' },
    { value: String(repoTotal), label: '仓库只读记忆', color: 'indigo' },
  ]));

  // 2. Search form (must be top-level inside body.elements)
  els.push({
    tag: 'form',
    name: 'mem_search',
    elements: [
      { tag: 'input', name: 'query', width: 'fill', max_length: 120, placeholder: plain('输入关键词，跨热记忆、按周归档与跟踪仓库 .memory/ 深度查找…') },
      {
        tag: 'button', name: 'go_search', type: 'primary_filled', text: plain('深度查找'), size: 'small',
        icon: stdIcon('search_outlined'),
        form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'deck.mem_search' } }],
      },
    ],
  });

  if (input.query) {
    const hotHits = input.searchHits?.hot ?? [];
    const archHits = input.searchHits?.archive ?? [];
    const repoHits = input.searchHits?.repo ?? [];
    const total = hotHits.length + archHits.length + repoHits.length;
    els.push(sectionHeader('search_outlined', 'violet', `深度回忆「${truncate(input.query, 24)}」`, `共命中 ${total} 条`));
    if (!total) {
      els.push(bentoBox([
        md('<font color=\'grey\'>没有在热记忆、按周归档或跟踪仓库 `.memory/` 中找到匹配记录。</font>'),
      ], { bg: 'grey-50', border: 'grey-200', margin: '0px 0px 12px 0px' }));
    } else {
      if (hotHits.length) {
        els.push(bentoBox([
          iconDiv('pin_outlined', 'blue', '**热记忆命中**', 1),
          md(hotHits.slice(0, 4).map(x => `- ${esc(truncate(oneLine(x), 100))}`).join('\n')),
        ], { bg: 'blue-50', border: 'blue-100' }));
      }
      if (archHits.length) {
        els.push(bentoBox([
          iconDiv('calendar_outlined', 'turquoise', '**按周冷归档命中**', 1),
          md(archHits.slice(0, 5).map(x => `- <font color='grey'>[${esc(x.week)}${x.date ? ` ${esc(x.date.slice(5))}` : ''}]</font> ${esc(truncate(oneLine(x.text), 90))}`).join('\n')),
        ], { bg: 'grey-50', border: 'grey-200' }));
      }
      if (repoHits.length) {
        els.push(bentoBox([
          iconDiv('attachment_outlined', 'indigo', '**跟踪仓库 `.memory/` 命中（只读）**', 1),
          md(repoHits.slice(0, 5).map(x => `- <font color='grey'>[${esc(x.repoName)}/${esc(x.file)}]</font> ${esc(truncate(oneLine(x.text), 90))}`).join('\n')),
        ], { bg: 'grey-50', border: 'grey-200' }));
      }
    }
  } else {
    // Quick-add hot memory form (top-level)
    els.push({
      tag: 'form',
      name: 'mem_add',
      elements: [
        { tag: 'input', name: 'text', width: 'fill', max_length: 400, placeholder: plain('随手新增一条长期热记忆（核心对接人、敲定口径、长期约束…）') },
        {
          tag: 'button', name: 'go_add', type: 'primary', text: plain('存入热记忆'), size: 'small',
          icon: stdIcon('add_outlined'),
          form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'deck.mem_add' } }],
        },
      ],
    });

    els.push(sectionHeader('pin_outlined', 'blue', `热记忆（${input.hot.entries.length} 条）`, '每次串故事线自动带入'));
    if (!input.hot.entries.length) {
      els.push(bentoBox([
        md('<font color=\'grey\'>热记忆还是空的。在上方直接输入记住，或在 `/deck story` 里一键收录助手建议。</font>'),
      ], { bg: 'grey-50', border: 'grey-200' }));
    } else {
      input.hot.entries.slice(0, 6).forEach((entry, idx) => {
        els.push(bentoBox([
          md(`**${idx + 1}.** ${esc(truncate(oneLine(entry), 120))}`),
          row([button('归档到本周', { action: 'deck.mem_archive', i: idx }, 'default', { size: 'small' })], '4px 0px 0px 0px'),
        ], { bg: 'grey-50', border: 'grey-200', padding: '10px 12px 10px 12px' }));
      });
      if (input.hot.entries.length > 6) {
        els.push(md(`<font color='grey'>另有 ${input.hot.entries.length - 6} 条热记忆，可用上方搜索或在网页版查看。</font>`, { text_size: 'notation', margin: '0px 0px 8px 0px' }));
      }
    }

    if (input.archives.length) {
      const weekStr = input.archives.slice(0, 6).map(w => `\`${w.week}\` (${w.count})`).join(' · ');
      els.push(bentoBox([
        iconDiv('calendar_outlined', 'turquoise', `**按周冷归档（共 ${input.archives.length} 周）**`, 1),
        md(weekStr, { text_size: 'notation' }),
      ], { bg: 'grey-50', border: 'grey-200', padding: '10px 12px 10px 12px' }));
    }

    if (input.repoMemories.length) {
      const lines = input.repoMemories.slice(0, 4).map(r =>
        `- **${esc(r.repoName)}**（${r.totalCount} 条项目索引，只读联动）`,
      );
      els.push(bentoBox([
        iconDiv('attachment_outlined', 'blue', '**关联跟踪仓库记忆（只读，绝不反写仓库）**', 1),
        md(lines.join('\n')),
      ], { bg: 'blue-50', border: 'blue-100', padding: '10px 12px 10px 12px' }));
    }
  }

  els.push(button('返回故事线与待处理', { action: 'deck.view', view: 'story' }, 'primary_filled', {
    icon: 'chat_outlined',
    width: 'fill',
    margin: '4px 0px 8px 0px',
  }));
  const nav: El[] = [
    ...(input.query ? [button('查看全部记忆', { action: 'deck.view', view: 'memory' }, 'default', { size: 'small' })] : [button('刷新', { action: 'deck.view', view: 'memory' }, 'default', { size: 'small' })]),
    button('返回看板', { action: 'deck.view', view: 'board' }, 'default', { size: 'small' }),
  ];
  if (opts.webUrl) nav.push(urlButton('打开网页版', opts.webUrl, 'default', { size: 'small' }));
  els.push(row(nav));

  const title = input.query
    ? `深度回忆 · ${truncate(input.query, 24)}`
    : '长期记忆与深度回忆';
  return card(title, input.query ? 'purple' : 'turquoise', els, {
    subtitle: '4000 字热记忆 · 按周冷归档 · 跟踪仓库只读联动',
    icon: 'todo_colorful',
    tags: [{ text: `${input.hot.used}/${input.hot.limit} 字`, color: 'turquoise' }],
  });
}

function safeLink(url?: string) {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return url;
  } catch { /* malformed source link */ }
}

export function inboxCard(items: InboxItem[], webUrl?: string) {
  const priority = items[0]?.priority ?? 'P1';
  const template = priority === 'P0' ? 'orange' : priority === 'P1' ? 'blue' : 'grey';
  const shown = items.slice(0, 5);
  const els = shown.map(x => {
    const who = feishuText(x.who);
    const title = feishuText(x.title);
    let summary = feishuText(x.detail);
    if (who && (summary === who || summary.startsWith(who + ' · '))) summary = summary.slice(who.length).replace(/^ · /, '');
    if (summary.startsWith(title + '；')) summary = summary.slice(title.length + 1);
    const content = [
      who ? `<font color='grey'>${esc(truncate(who, 48))}</font>` : '',
      '**' + esc(truncate(title, 70)) + '**',
      summary && summary !== title ? esc(truncate(summary, 90)) : '',
    ].filter(Boolean);
    const box = [md(content.join('\n'))];
    if (x.brief) {
      const findings = feishuText([...x.brief.facts, ...x.brief.paths.slice(0, 2)].join(' '));
      box.push(md(`<font color='blue'>预排查</font> ${esc(truncate(findings, 120))}`, { text_size: 'notation' }));
    }
    const buttons: El[] = [];
    const url = safeLink(x.url);
    if (url) buttons.push(urlButton('查看原消息', url, 'primary', { size: 'small' }));
    if (x.officeId) {
      if (x.briefKey) buttons.push(button('让 Agent 预排查', { action: 'deck.pa_prerun', id: x.officeId }, 'default', { size: 'small' }));
      buttons.push(button('忽略 / 已处理', { action: 'deck.pa_dismiss', id: x.officeId }, 'default', { size: 'small' }));
    }
    if (buttons.length) box.push(row(buttons, '4px 0px 0px 0px'));
    return bentoBox(box, { bg: 'grey-50', border: 'grey-200' });
  });
  if (items.length > shown.length) els.push(md(`其余 ${items.length - shown.length} 条请进指挥中心查看`));
  const center = safeLink(webUrl);
  els.push(row([center ? urlButton('打开指挥中心', center, 'primary') :
    button('打开指挥中心', { action: 'deck.view', view: 'board' }, 'primary')], '8px 0px 0px 0px'));
  return card(`${priority} · 待处理 ${items.length} 项`, template, els, { icon: 'todo_colorful' });
}
