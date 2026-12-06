// Pure Feishu card builders (schema 2.0). Every callback uses a `deck.` action.
import type { AgentStatus, AgentView, BranchFlag, BranchView, DeckSnapshot, Recap, RecapRangeName } from '../types.js';
import { HERDR_KIND_TO_BOTMUX_CLI } from '../types.js';
import type { PersonalActionItem, PersonalActionSource, PersonalStoryEntry, StoryStatus } from '../core/personal-actions.js';
import type { ArchiveMemoryEntry, ArchiveWeekSummary, HotMemorySnapshot, RepoMemoryHit, RepoMemorySummary } from '../core/personal-memory.js';
import { ago, dayKey, duration } from '../core/time.js';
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
  const personalLine = opts.personalActiveCount
    ? ` · 会议/飞书待处理 ${opts.personalActiveCount}`
    : '';
  els.push(hr(), md(`待办 ${snapshot.counts.todo} · 进行中 ${snapshot.counts.doing} · 等我验收 ${snapshot.counts.review} · 今日完成 ${doneToday}${personalLine}`));

  const buttons = [
    button('故事线 & 待办', { action: 'deck.view', view: 'story' }, 'primary'),
    button('现场 Agent', { action: 'deck.view', view: 'agents', page: 0 }),
    button('长期记忆', { action: 'deck.view', view: 'memory' }),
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

// ─── personal storyline & actions (/deck story) ─────────────────────────────

const STORY_STATUS_META: Record<StoryStatus, { label: string; color: string }> = {
  active: { label: '推进中', color: 'blue' },
  waiting: { label: '待确认', color: 'orange' },
  done: { label: '已对齐', color: 'green' },
};

const PA_SOURCE_META: Record<PersonalActionSource, { label: string; color: string }> = {
  meeting: { label: '会议遗留', color: 'red' },
  approval: { label: '待审批', color: 'red' },
  at: { label: '群里 @我', color: 'orange' },
  dm: { label: '私聊找我', color: 'orange' },
  task: { label: '飞书待办', color: 'blue' },
};

export function storyCard(
  input: StoryCardInput,
  opts: { now?: number; webUrl?: string; headline?: string } = {},
): Record<string, unknown> {
  const now = opts.now ?? Date.now();
  const els: El[] = [];
  const metaParts = [
    input.engine || 'doubao · 5 (high)',
    input.updatedAt ? `${ago(input.updatedAt, now)}更新` : '尚未扫描',
    input.dismissedCount ? `已取消关注 ${input.dismissedCount} 项` : '',
  ].filter(Boolean);
  els.push(md(`*${esc(metaParts.join(' · '))}*`));

  // 1. Work storyline
  els.push(hr(), md('**上班故事线**'));
  const stories = input.storyline.slice(0, 4);
  if (!stories.length) {
    els.push(md('暂无故事线，点下方「立即重扫」由豆包 Pro 深度串联会议、标签群与研发进度。'));
  } else {
    for (const st of stories) {
      const sm = STORY_STATUS_META[st.status] ?? STORY_STATUS_META.active;
      const lines = [
        `<text_tag color='${sm.color}'>${sm.label}</text_tag> **${esc(truncate(oneLine(st.topic), 28))}**`,
        esc(truncate(oneLine(st.summary), 100)),
      ];
      for (const t of (st.timeline ?? []).slice(0, 2)) {
        lines.push(`- ${esc(truncate(oneLine(t), 70))}`);
      }
      if (st.nextStep) lines.push(`👉 **下一步**：${esc(truncate(oneLine(st.nextStep), 60))}`);
      els.push(md(lines.join('\n')));
      if (st.url) els.push(row([urlButton('去飞书原讨论 ↗', st.url)]));
    }
  }

  // 2. Action items (interactive: dismiss / mkcard / open in Feishu)
  els.push(hr(), md(`**需要你处理（${input.active.length} 项）**`));
  const shown = input.active.slice(0, 6);
  if (!shown.length) {
    els.push(md('当前没有待处理的会议遗留或飞书找你事项。'));
  } else {
    for (const item of shown) {
      const src = PA_SOURCE_META[item.source] ?? PA_SOURCE_META.at;
      const subParts = [item.who, item.due ? `截止 ${item.due}` : ''].filter(Boolean);
      const lines = [
        `<text_tag color='${src.color}'>${src.label}</text_tag> **${esc(truncate(oneLine(item.title), 36))}**` +
          (subParts.length ? ` · ${esc(subParts.join(' · '))}` : ''),
      ];
      if (item.detail) lines.push(esc(truncate(oneLine(item.detail), 90)));
      els.push(md(lines.join('\n')));
      const btns: El[] = [];
      if (item.url) btns.push(urlButton('去飞书 ↗', item.url));
      btns.push(button('转任务卡', { action: 'deck.pa_mkcard', id: item.id }));
      btns.push(button('取消关注', { action: 'deck.pa_dismiss', id: item.id }));
      els.push(row(btns));
    }
    if (input.active.length > shown.length) {
      els.push(md(`*另有 ${input.active.length - shown.length} 项，可在网页指挥台查看全部。*`));
    }
  }

  // 3. Memory suggestions from Doubao Pro
  const sugs = input.memorySuggestions.slice(0, 2);
  if (sugs.length) {
    els.push(hr(), md('**💡 豆姐建议记住（一键存入长期热记忆）**'));
    sugs.forEach((s, i) => {
      els.push(md(`- ${esc(truncate(oneLine(s), 100))}`));
      els.push(row([
        button('记住', { action: 'deck.mem_sug_add', i }, 'primary'),
        button('忽略', { action: 'deck.mem_sug_drop', i }),
      ]));
    });
  }

  const nav: El[] = [
    button('立即重扫', { action: 'deck.story_refresh' }, 'primary'),
    button('长期记忆', { action: 'deck.view', view: 'memory' }),
    button('刷新卡片', { action: 'deck.view', view: 'story' }),
    button('返回看板', { action: 'deck.view', view: 'board' }),
  ];
  if (opts.webUrl) nav.push(urlButton('打开网页版', opts.webUrl));
  els.push(hr(), row(nav));

  const hasHigh = input.active.some(x => x.priority === 'high' || x.source === 'meeting' || x.source === 'approval');
  const title = opts.headline ?? `豆姐故事线 & 待处理（${input.active.length} 项）`;
  return card(title, hasHigh ? 'red' : 'blue', els);
}

// ─── two-tier long-term memory + read-only repo memory (/deck mem) ──────────

export function memoryCard(
  input: MemoryCardInput,
  opts: { webUrl?: string } = {},
): Record<string, unknown> {
  const els: El[] = [];
  const pct = Math.min(100, Math.round((input.hot.used / (input.hot.limit || 4000)) * 100));

  // Search form right inside the Feishu card
  els.push({
    tag: 'form',
    name: 'mem_search',
    elements: [
      { tag: 'input', name: 'query', width: 'fill', max_length: 120, placeholder: plain('跨热记忆、按周归档与跟踪仓库 .memory/ 深度查找…') },
      {
        tag: 'button', name: 'go_search', type: 'default', text: plain('深度查找'),
        form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'deck.mem_search' } }],
      },
    ],
  });

  if (input.query) {
    const hotHits = input.searchHits?.hot ?? [];
    const archHits = input.searchHits?.archive ?? [];
    const repoHits = input.searchHits?.repo ?? [];
    const total = hotHits.length + archHits.length + repoHits.length;
    els.push(hr(), md(`**深度回忆「${esc(truncate(input.query, 32))}」— 共找到 ${total} 条**`));
    if (!total) {
      els.push(md('没有在热记忆、按周归档或跟踪仓库 `.memory/` 中找到匹配记录。'));
    } else {
      if (hotHits.length) {
        els.push(md('**热记忆命中**\n' + hotHits.slice(0, 4).map(x => `- ${esc(truncate(oneLine(x), 100))}`).join('\n')));
      }
      if (archHits.length) {
        els.push(md('**按周冷归档命中**\n' + archHits.slice(0, 5).map(x => `- [${esc(x.week)}${x.date ? ` ${esc(x.date.slice(5))}` : ''}] ${esc(truncate(oneLine(x.text), 90))}`).join('\n')));
      }
      if (repoHits.length) {
        els.push(md('**跟踪仓库 `.memory/` 命中（只读）**\n' + repoHits.slice(0, 5).map(x => `- [${esc(x.repoName)}/${esc(x.file)}] ${esc(truncate(oneLine(x.text), 90))}`).join('\n')));
      }
    }
  } else {
    // Quick-add hot memory form
    els.push({
      tag: 'form',
      name: 'mem_add',
      elements: [
        { tag: 'input', name: 'text', width: 'fill', max_length: 400, placeholder: plain('新增一条长期热记忆（核心对接人、敲定口径、长期约束…）') },
        {
          tag: 'button', name: 'go_add', type: 'primary', text: plain('记住'),
          form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'deck.mem_add' } }],
        },
      ],
    });

    els.push(hr(), md(`**热记忆（${input.hot.used} / ${input.hot.limit} 字 · ${pct}% · 共 ${input.hot.entries.length} 条）**`));
    if (!input.hot.entries.length) {
      els.push(md('热记忆还是空的。在上方直接输入记住，或在 `/deck story` 里一键收录豆姐建议。'));
    } else {
      input.hot.entries.slice(0, 6).forEach((entry, idx) => {
        els.push(md(`${idx + 1}. ${esc(truncate(oneLine(entry), 120))}`));
        els.push(row([button('归档到本周', { action: 'deck.mem_archive', i: idx })]));
      });
      if (input.hot.entries.length > 6) {
        els.push(md(`*另有 ${input.hot.entries.length - 6} 条热记忆，可在网页版或搜索查看。*`));
      }
    }

    if (input.archives.length) {
      const weekStr = input.archives.slice(0, 6).map(w => `\`${w.week}\`(${w.count})`).join(' · ');
      els.push(hr(), md(`**按周冷归档（共 ${input.archives.length} 周）**\n${weekStr}`));
    }

    if (input.repoMemories.length) {
      const lines = input.repoMemories.slice(0, 4).map(r =>
        `- **${esc(r.repoName)}**（${r.totalCount} 条索引，只读联动）`,
      );
      els.push(hr(), md(`**关联跟踪仓库记忆（只读，不反写仓库）**\n${lines.join('\n')}`));
    }
  }

  const nav: El[] = [
    button('故事线 & 待办', { action: 'deck.view', view: 'story' }, 'primary'),
    ...(input.query ? [button('返回全部记忆', { action: 'deck.view', view: 'memory' })] : [button('刷新', { action: 'deck.view', view: 'memory' })]),
    button('返回看板', { action: 'deck.view', view: 'board' }),
  ];
  if (opts.webUrl) nav.push(urlButton('打开网页版', opts.webUrl));
  els.push(hr(), row(nav));

  const title = input.query
    ? `深度回忆 · ${truncate(input.query, 24)}`
    : `长期记忆（${input.hot.used}/${input.hot.limit} 字）`;
  return card(title, input.query ? 'purple' : 'turquoise', els);
}
