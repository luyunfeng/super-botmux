// BOARD.md (AI-readable snapshot) and README.md (folder guide), both generated.
import { writeFileSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AgentView, BoardInput, Card } from '../types.js';
import { BOARD_COLUMNS, KIND_LABEL, STATUS_LABEL } from '../types.js';
import { addDays, dayKey, dayStartFromKey, shortStamp } from './time.js';
import { writeFileAtomic } from './paths.js';

const STAMP_LINE = /^更新于 .*$/m;

function cardLine(c: Card): string {
  const where = c.repo ? `${basename(c.repo)}${c.branch ? '@' + c.branch : ''}` : '';
  const parts = [`${c.id} ${c.title}`, KIND_LABEL[c.kind], where, c.agents.join(' ')].filter(Boolean);
  const due = c.due ? ` · 截止 ${c.due}` : '';
  return `- ${parts.join(' · ')}${due}`;
}

function agentLine(a: AgentView): string {
  const label = [a.source, a.cli, a.name ?? a.title, a.branch].filter(Boolean).join(' · ');
  return `- [${a.status}] ${label}${a.card ? ` → ${a.card}` : ''}`;
}

export function renderBoardMarkdown(input: BoardInput): string {
  const out: string[] = [
    '# 指挥台看板',
    '',
    '> 本文件自动生成，不要手改。改卡片请用 `deck` 命令，或直接编辑 `cards/*.md`。',
    '',
    `更新于 ${shortStamp(input.at, input.tz)}`,
  ];
  if (input.quip) out.push('', `> ${input.quip}`);
  if (input.attention?.length) {
    out.push('', '## 需要你', '');
    for (const a of input.attention) out.push(`- [${a.severity}] ${a.title}${a.detail ? `：${a.detail}` : ''}`);
  }
  const doneSince = dayStartFromKey(addDays(dayKey(input.at, input.tz), -6), input.tz);
  for (const status of BOARD_COLUMNS) {
    let cards = input.cards.filter(c => c.status === status);
    if (status === 'done') {
      cards = cards.filter(c => c.outcome && Date.parse(c.doneAt ?? c.updated) >= doneSince);
    }
    const title = status === 'done' ? `${STATUS_LABEL[status]}（近 7 天）` : STATUS_LABEL[status];
    out.push('', `## ${title}（${cards.length}）`, '');
    if (!cards.length) out.push('（空）');
    for (const c of cards) {
      out.push(cardLine(c));
      if (status === 'done' && c.outcome) out.push(`  - 结果：${c.outcome}`);
    }
  }
  if (input.agents?.length) {
    out.push('', '## 现场 Agent', '', ...input.agents.map(agentLine));
  }
  const items = input.items ?? input.orcaItems;
  if (items?.length) {
    out.push('', '## 入口工作项', '', ...items.map(i => `- [${i.status}] ${i.bot} · ${i.title}`));
  }
  const flagged = input.branches?.filter(b => b.flags.length) ?? [];
  if (flagged.length) {
    out.push('', '## 分支问题', '');
    for (const b of flagged) out.push(`- ${b.repoName}@${b.name} · ${b.flags.join(', ')}${b.card ? ` · ${b.card}` : ''}`);
  }
  return out.join('\n') + '\n';
}

export const DECK_README = `# 指挥台数据目录

这个目录是你的 AI 工作账本。人和 AI 都可以直接读。

## 目录

- \`BOARD.md\`：看板快照。自动生成，开工前先读它。
- \`cards/T-0042.md\`：一张卡片。frontmatter 加 Markdown 笔记。
- \`journal/YYYY-MM-DD.jsonl\`：流水。一行一个事件。
- \`recaps/\`：每日战报存档。
- \`config.json\`：配置。
- \`state/\`：服务的扫描状态。不要手改。

## 常用命令

- \`deck context\`：看当前目录对应的卡片和最近流水。
- \`deck add "标题" --here\`：为当前分支建卡。
- \`deck log "修复了…" --tag fix\`：记一件做完的事。
- \`deck ask "…"\`：请人拍板。
- \`deck move T-42 review --outcome "…"\`：做完后移到「等我验收」。

## 约定

- 分支名带卡片号：\`fix/T-42-slug\`。
- 提交标题可带 \`[T-42]\`。
- Agent 只把卡片移到 review，不标 done。由人验收后完成。
`;

function stripStamp(s: string): string {
  return s.replace(STAMP_LINE, '');
}

function readOrEmpty(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Write BOARD.md only when its content changed (ignoring the stamp), README.md when missing or stale. */
export function writeBoardFiles(home: string, input: BoardInput, initializeOnly = false): { board: boolean; readme: boolean } {
  const board = renderBoardMarkdown(input);
  const boardPath = join(home, 'BOARD.md');
  const oldBoard = readOrEmpty(boardPath);
  const boardChanged = oldBoard === undefined || stripStamp(oldBoard) !== stripStamp(board);
  if (initializeOnly) writeFileSync(boardPath, board, { flag: 'wx' });
  else if (boardChanged) writeFileAtomic(boardPath, board);
  const readmePath = join(home, 'README.md');
  const readmeChanged = readOrEmpty(readmePath) !== DECK_README;
  if (readmeChanged) writeFileAtomic(readmePath, DECK_README);
  return { board: boardChanged, readme: readmeChanged };
}
