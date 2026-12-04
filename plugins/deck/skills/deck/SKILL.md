---
name: deck
description: 指挥台账本。开工前、做完一个修复或功能后、需要用户拍板时使用。读写 ~/deck 里的看板卡片和流水。
---

# deck：指挥台账本

`~/deck`（或 `$DECK_HOME`）是用户的 AI 工作账本。它是一个文件夹：

- `BOARD.md`：看板快照，自动生成。
- `cards/T-0042.md`：一张卡片，frontmatter 加 Markdown 笔记。
- `journal/日期.jsonl`：流水，一行一个事件。

用户只做两件事：拍板和验收。你负责把做过的事记下来。

## 开工

1. 运行 `deck context`。它显示当前目录对应的卡片和最近流水。
2. 也可以直接读 `~/deck/BOARD.md` 了解全局。
3. 没有对应卡片时，运行 `deck add "标题" --kind fix --here`。
4. 不要编造卡片号。只用 `deck context` 或 `deck ls` 里看到的号。

## 做的过程中

- 每完成一个修复或功能，记一条：`deck log "修复了接管失败后残留根消息" --tag fix`。
- 标签常用 `fix`、`feat`、`refactor`、`docs`、`test`、`decision`。
- 一句话写清做了什么。不要贴大段日志。
- 需要用户拍板时：`deck ask "方案 A 还是 B？"`。然后继续做不依赖答案的部分。

## 收尾

- 做完后移到验收：`deck move T-42 review --outcome "一句话写结果"`。
- 永远不要把卡片标成 done。`deck done` 在 Agent 里也只会移到 review。
- 用户验收后才会完成。

## 命名约定

- 分支名带卡片号：`fix/T-42-adopt-orphan`。
- 提交标题可带 `[T-42]`。
- 这样指挥台能自动把分支和提交归到卡片。

## 其他命令

- `deck ls --status doing,review`：列卡片。
- `deck show T-42`：卡片详情和时间线。
- `deck note T-42 "文本"`：给卡片加备注。
- `deck link T-42 --here`：把当前分支关联到卡片。

## 在 botmux 会话里

botmux 会话里没有 shell 也能记账。用 MCP 工具，含义与命令相同：

- `deck_context`：开工前看卡片和流水。
- `deck_log`：记一件做完的事。
- `deck_ask`：请用户拍板。
- `deck_add`：新建卡片。
- `deck_move`：移动卡片。`done` 会被改成 `review`。
