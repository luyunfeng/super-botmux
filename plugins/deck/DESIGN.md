# 指挥台（deck）设计

指挥台是 botmux 的一个插件。它替你记住所有 AI 干过的活，把活落到看板卡片上，盯住分支，并让你在飞书里遥控电脑上的 Agent。botmux 核心代码不改。

## 1. 要解决的问题

一个人同时指挥多个 AI 时，瓶颈不在“做”，在“记”和“判”。

- 忘记 AI 修了什么 bug、做了什么东西。
- 分支和工作树越攒越多，不知道哪个是干嘛的、合没合。
- 离开电脑后，不知道哪个 Agent 停下来在等自己。
- 信息散在 Herdr 窗格、飞书话题、git 和脑子里，没有一个地方能看全。

## 2. AI 应该是什么样子

1. **自己记账。** 不靠你，也不靠 AI 自觉。指挥台扫描 Orca、Herdr、git 和 botmux，把每一轮 AI 干活、每一次提交、每一次分支变化写进流水。
2. **只在需要你时开口。** Agent 卡住、等你验收、分支做完没合，才进「需要你」。其余的安静地待在看板上。
3. **账本对 AI 也可读。** 数据是一个文件夹里的 Markdown 和 JSONL。任何 Agent 用 `cat`、`grep` 就能读，用 `deck` 命令就能写。
4. **人只做两件事：拍板和验收。** AI 说做完不算。Agent 只能把卡片移到「等我验收」，你点「完成」才算完成。
5. **有点毒舌。** 默认语气会挖苦你攒的僵尸分支和没验收的卡片。可以切成平实语气。

## 3. 核心对象

| 对象 | 含义 | 存在哪 |
|---|---|---|
| 卡片 | 一件事：想做什么、做成什么 | `cards/T-0042.md` |
| 流水 | 发生了什么：一轮 AI 干活、一次提交、一次移动 | `journal/2026-12-03.jsonl` |
| 现场 | 谁在干：Orca 工作区里的 Agent、Herdr 窗格里的 Agent、botmux 话题会话 | 实时扫描，不落盘 |
| 分支 | 在哪干：分支、工作树、合并状态 | 实时扫描 git |

关联规则（按优先级）：

- Agent → 卡片：卡片的 `agents` 里写了它 → 卡片的 `repo`+`branch` 与 Agent 目录的分支一致 → 分支名里带卡片号（`fix/T-42-xxx`）。
- 分支 → 卡片：卡片的 `branch` 一致 → 分支名带卡片号。
- 提交 → 卡片：提交标题带 `T-42` → 所在分支的卡片。
- 默认分支（master/main）是大家共用的，只认显式关联：卡片的 `agents` 里写了它，或提交标题带卡片号。`deck add --here` 会把当前 Agent 写进 `agents`。
- 关联不上的 AI 活动记为「未归档」，在「需要你」里提示建卡。

## 4. 看板

五列：收集箱、待办、进行中、等我验收、已完成（近 7 天）。「已放弃」不显示。

自动规则（只有一条会动卡片）：

- 关联的 Agent 从其他状态变成工作中的那一刻，卡片若仍在收集箱或待办 → 移到进行中。只在状态切换时触发一次，并在写入时再核对一次卡片状态；你把卡片移回待办后，不会被反复弹回。

其余只出提示，不动卡片：

- 关联的 Agent 卡住 → 「需要你」。
- 分支已合并、卡片未完成 → 卡片上提示「已合并，可完成」。
- 卡片已完成、分支未合并 → 「需要你」+ 分支标记 `done-unmerged`。

「需要你」的来源与级别：

| 来源 | 级别 |
|---|---|
| Agent 卡在确认或提问界面（`blocked`） | 高 |
| Agent 用 `deck ask` 提问，你还没回应 | 高 |
| 卡片今天到期或已逾期 | 高 |
| Agent 完成一轮、你还没看（Herdr `done`） | 中 |
| 卡片在「等我验收」 | 中 |
| 卡片已完成、分支未合并 | 中 |
| 今天有 AI 活动但没有卡片 | 低 |

## 5. 数据：`~/deck`

可用环境变量 `DECK_HOME` 改位置。

```
~/deck/
  README.md            给人和 AI 看的目录说明（自动生成）
  BOARD.md             看板快照（自动生成，AI 开工前读它）
  config.json          配置
  cards/T-0042.md      卡片：frontmatter + Markdown 笔记
  journal/2026-12-03.jsonl   流水，一行一个事件，按配置时区分天
  recaps/2026-12-03.md       每日战报存档
  state/               服务的扫描状态，不要手改
```

卡片文件示例：

```markdown
---
id: T-0042
title: 修复接管失败后残留根消息
status: doing
kind: fix
repo: /data00/home/me/code-work/super-botmux
branch: fix/T-42-adopt-orphan
agents: ["herdr:w8:p13"]
links: []
tags: []
created: 2026-12-03T10:21:00.000+08:00
updated: 2026-12-03T11:05:00.000+08:00
---

## 笔记
失败时在话题里补一句说明，不撤回根消息。
```

frontmatter 只用 YAML 的一个子集：`key: 标量` 或 `key: JSON`（数组、对象、带特殊字符的字符串用 JSON 写）。这样既是合法 YAML，又不需要第三方解析库。

并发规则：

- 卡片写入用「临时文件 + rename」，原子替换。
- 新卡片号用 `open(path, 'wx')` 抢占，抢不到就加一，不需要锁。
- 流水用单次 `appendFileSync` 追加一行。

## 6. 架构

```mermaid
flowchart TB
  subgraph A["第一层 · 入口适配器"]
    Orca["Orca 工作区和 Items"] --> Registry["EntryRegistry"]
    Herdr["Herdr 窗格"] --> Registry
    Topics["Botmux 飞书话题"] --> Registry
  end
  subgraph B["第二层 · 研发现场和飞书遥控"]
    Registry --> Engine["reconcile 合并现场与 git 状态"]
    Engine --> Bridge["Web、飞书卡片和提醒"]
    Bridge -->|看屏、回复、派活| Registry
  end
  subgraph C["第三层 · 个人飞书办公"]
    Patrol["独立定时巡检"] --> Office["待办、文档、个人记忆"]
    Office --> Portal["个人面板与故事线"]
  end
  Engine -.最近一次快照.-> Office
```

桌面研发从 Orca 进，手机和飞书群从 Botmux/Deck 进。Herdr 保留看屏、回复、按键、聚焦和派活。三个入口各自维护扫描结果。慢查询在后台完成，其他入口可以先更新。个人待办每 30 分钟巡检一次，文档每 15 分钟同步一次，各自合并重复请求。个人面板需要研发上下文时直接读最近一次快照。

**接入新入口**时，在 `src/adapters/` 新建一个实现 `EntryAdapter` 的文件，然后在 `registry.ts` 登记。用稳定的 `入口 ID:会话 ID` 标识会话。适配器声明支持的能力、扫描周期和退避上限，并将客户端返回值转换成 `AgentView` 或 `EntryItem`。只有拿到可操作地址的会话才开放远程操作。Web 和飞书按同一份注册表选入口。

插件提供：

| 能力 | 入口 | 作用 |
|---|---|---|
| Host Service | `dist/service/index.js` → `service/server.js` | Web 页面、API、扫描循环、飞书回调、私聊提醒 |
| 飞书指令 | `dist/commands/index.json` | `/deck` |
| 卡片按钮 | `dist/card-actions/index.json` | 前缀 `deck.` |
| MCP | `dist/mcp/index.json` | 给 botmux 会话里的 Agent 记账 |
| Skill | `dist/skills/deck/SKILL.md` | 教 Agent 怎么用账本 |
| CLI | `dist/cli/index.js` + `dist/bin/deck.js` | `botmux deck:*` 与独立命令 `deck` |
| Dashboard 页 | `dist/dashboard/index.js` | 在 botmux Dashboard 里给一个「打开指挥台」入口 |

只依赖公开接口：插件约定、`orca` CLI、`herdr` CLI、`botmux observe --active`、`lark-cli`、`git`。只用 Node 内置模块，不加 npm 依赖。服务由 botmux 内嵌的 Bun 运行，测试和独立 CLI 由 Node 运行，两边都要能跑。

## 7. 两个终端

### Web 指挥台（电脑）

- 地址：`http://127.0.0.1:9388/`，首次用 `deck open` 打印的带 token 链接登录。SSH 开发机上用 Herdr UI 打开，端口会自动转发。
- 页面：顶部一句毒舌简报 + 「需要你」；主区看板；侧栏现场 Agent；另有分支、战报、流水三个视图。
- 卡片抽屉：编辑、移动、笔记、时间线、关联 Agent、派 Agent。
- Agent 抽屉：看屏幕（打开时 3 秒刷新）、回复、快捷键、在 Herdr 里聚焦、建卡关联、复制 `/adopt` 指令。

### 飞书（离开电脑时）

两级接管：

1. **遥控**（所有 CLI 都支持，不需要匹配的机器人）：在卡片上看屏幕、回复一句话、按回车或数字键批准。底层是 `herdr agent read / prompt / send-keys`。
2. **完整接管**（botmux 官方能力）：在话题里 `@对应 CLI 的机器人 /adopt w1:p2Z`，之后话题和窗格双向同步。指挥台告诉你该 @ 哪个机器人、发什么。

入口：

- `/deck`：看板卡片（简报、需要你、进行中、今日完成）。
- `/deck agents`：现场 Agent 卡片，按会话能力显示看屏、回复或接管说明。
- `/deck add <标题>`、`/deck done <卡片号> [结果]`、`/deck recap [today|yesterday|7d]`、`/deck branches`、`/deck help`。
- 私聊提醒：Agent 卡住超过 90 秒，用配置的 lark-cli profile（机器人身份）私发一张卡片，带「看屏幕」「回复」按钮。按钮回调经 botmux 路由回插件，所以插件需要对这个 profile 对应的机器人启用。每日战报按 `notify.dailyRecapAt` 发送。午休和夜间静默。

所有飞书入口只认 botmux 宿主算出的 `privileges.canOperate`，没有就拒绝。

Orca 每 20 秒扫描工作区，每分钟读取 Items。查询失败后重试间隔翻倍，最长 5 分钟。Herdr 每 90 秒扫描一次，最长退避 15 分钟。Botmux 每 30 秒读取话题会话。Orca 完成一轮会留下流水，只有真正等待输入或被阻塞才提醒。连续等待期间只发一次。

网页卡片和飞书命令共用同一派活顺序，默认优先用 Orca。可用 `/deck dispatch T-42 codex herdr` 指定入口。同一卡片已有派活请求执行时，第二个请求会返回“正在派活”。Orca 聊天会话显示对话记录，终端会话显示屏幕，两者都可回复。快捷键和窗格聚焦在 Herdr 里操作。

## 8. Agent 接入

- **Skill**：开工先 `deck context`；做完一件事 `deck log "修复了…" --tag fix`；需要人拍板 `deck ask "…"`；做完移到 `review`，不要自己标完成。
- **CLI**：`deck` 命令覆盖看板、卡片、流水、战报、分支（见 §11.1）。
- **MCP**（botmux 会话）：`deck_context`、`deck_log`、`deck_ask`、`deck_add`、`deck_move`。不提供整板导出，减少账本内容外流。
- **约定**：分支名 `fix/T-42-简短英文`；提交标题可带 `[T-42]`。

不需要任何 Agent 配合也能记账：引擎在 Agent 每完成一轮时，记下窗格标题和屏幕最后几行。

## 9. 毒舌模式

`config.tone`：`snark`（默认）或 `plain`。一句话按优先级选：卡住的 Agent > 完成未合并 > 未归档活动 > 僵尸分支 > 无主分支 > 今天没完成任何卡 > 一切正常。同一天同一状态选同一句，不随机抖动。

## 10. 安全边界

- Web：随机 token 存在 `~/.botmux/plugins/deck/private/web-token`（0600）。Cookie `deck_token`（HttpOnly、SameSite 按入口设置）。写请求必须带 `x-deck-csrf: 1`。默认只监听 `127.0.0.1`。显式修改 `web.bind` 或 `DECK_BIND` 后，能连到该地址的设备都能访问登录入口。远程访问应限制网络范围并使用 HTTPS。Deck 的卡片通过 stdin 交给 lark-cli。跳转 Botmux Dashboard 时，由 Dashboard 自己验证身份。
- botmux 回调：校验 `Authorization: Bearer $BOTMUX_PLUGIN_CARD_ACTION_TOKEN`，并且要求 `privileges.canOperate`。
- 快捷键白名单：`Enter Escape Tab Up Down Left Right Space BSpace y n 1-9 C-c`。
- 不把账本整体交给 MCP；agy（个人 Google 账号）不应读取财务明细。
- 不删除分支、不 push、不改远端。分支建议只给可复制的命令。
- 派 Agent 只在你点按钮时发生；默认在现有目录，不切分支。勾选「新工作树」才执行 `git worktree add`。

## 11. 模块与接口

共享类型在 `src/types.ts`。`src/core/time.ts`、`src/core/exec.ts` 是公共工具。

| 模块 | 文件 |
|---|---|
| 账本与 CLI | `src/core/{paths,frontmatter,cards,journal,config,context,board-md}.ts`、`src/cli/{run,index}.ts`、`src/bin/deck.ts`、`src/mcp/server.ts`、`skills/deck/SKILL.md`、`scripts/build.mjs` |
| 扫描与引擎 | `src/scan/{orca,herdr,botmux,git}.ts`、`src/engine/{link,reconcile,recap,quip}.ts` |
| 服务 | `src/service/{index,main,server,dispatch}.ts`、`src/dashboard/index.ts` |
| 飞书 | `src/feishu/{index,cards,notify}.ts` |
| 页面 | `src/web/index.html` |

测试在仓库根的 `test/deck/*.test.ts`，用根 vitest 配置（带 HOME 与 tmux 围栏）。外部命令全部经注入的 `Exec` 假实现；git 只在临时目录里真跑。

### 11.1 CLI（`deck` 与 `botmux deck:<子命令>`）

```
deck [board] [--json]                 看板
deck context [--json]                 当前目录、分支、Agent 和对应卡片 + 最近流水
deck add <标题> [--kind fix] [--status todo] [--repo <dir>] [--branch <b>|--here] [--due YYYY-MM-DD] [--body <文本>]
deck move <卡片> <inbox|todo|doing|review|done|dropped> [--outcome <文本>]
deck done <卡片> [--outcome <文本>]    Agent 调用时改为移到 review
deck log <文本> [--card <卡片>] [--tag fix,feat]
deck ask <问题> [--card <卡片>]
deck note <卡片> <文本>
deck show <卡片> [--json]
deck ls [--status doing,review] [--json]
deck link <卡片> (--branch <b> [--repo <dir>] | --agent <key> | --here)
deck recap [today|yesterday|7d] [--md|--json]
deck branches [--json]                直接扫描已跟踪仓库
deck repo add|rm <dir> / deck repo ls
deck config get [key] / deck config set <key> <value>
deck open                             打印带 token 的 Web 地址
deck install [--shim] [--claude-skill]   安装 ~/.local/bin/deck 与 ~/.claude/skills/deck
```

### 11.2 HTTP API（服务实现，页面消费）

除 `/health` 外都要鉴权。`:key` 是 URL 编码的 Agent key。

```
GET   /health                         {ok, version}
GET   /?t=<token>                     种 cookie 后 302 到 /
GET   /                               页面
GET   /api/snapshot                   DeckSnapshot
GET   /api/events?limit&since&card&kind=a,b&agent&q     {events}
GET   /api/recap?range=today|yesterday|7d               Recap
GET   /api/cards/:id                  {card, events}
POST  /api/cards                      NewCard & {fromAgent?, fromBranch?: {repo, branch}} → {card}
PATCH /api/cards/:id                  CardPatch & {note?} → {card}
POST  /api/cards/:id/note             {text} → {event}
POST  /api/cards/:id/dispatch         {kind, backend?: 注册入口 ID, worktree?, extraPrompt?} → 202 {ok, message}
GET   /api/agents/:key/screen?lines=60   {text, status, at}
POST  /api/agents/:key/prompt         {text} → {ok}
POST  /api/agents/:key/keys           {keys: string[]} → {ok}
POST  /api/agents/:key/focus          {ok}
POST  /api/refresh                    强制扫描（含 git）→ DeckSnapshot
GET   /api/stream                     SSE：event: snapshot / event: events；20 秒心跳
GET   /api/config                     不含密钥的配置
PATCH /api/config                     只允许 tone、staleDays、repos、ignoreRepos、notify.{enabled,onBlocked,onTurnDone,dailyRecapAt,blockedAfterSec}
GET   /api/link                       Bearer 回调 token；给 Dashboard 页面换带 token 的地址
POST  /botmux/commands/v1             Bearer；飞书指令
POST  /botmux/card-actions/v1         Bearer；卡片按钮
```

错误统一 `{ok:false, error:'<code>', message:'<中文说明>'}`。

### 11.3 飞书卡片按钮

卡片用 schema 2.0。按钮 `behaviors: [{type: 'callback', value: {action: 'deck.xxx', ...}}]`。

| action | value | 效果 |
|---|---|---|
| `deck.view` | `{view: 'board'\|'agents'\|'recap'\|'branches', page?, range?}` | 原地换视图 |
| `deck.peek` | `{agent}` | 原地显示屏幕最后 25 行 + 回复框 + 快捷键 |
| `deck.prompt` | `{agent}` + 表单 `text` | 发给 Agent，toast 回执 |
| `deck.keys` | `{agent, keys}` | 发快捷键 |
| `deck.move` | `{card, status}` | 移动卡片 |
| `deck.mkcard` | `{agent}` | 用 Agent 标题建卡并关联 |
| `deck.adopt` | `{agent}` | 显示完整接管说明 |

按钮回调要在 2.5 秒内返回；耗时操作先回 toast。

## 12. 路线图

- 二期：把 `personal brief` 的日历、待办、@我 并进「需要你」和时间线；管家定时归纳飞书群消息。
- 三期：飞书多维表格只读镜像；周报写入开发记录表；Claude Code Stop hook 自动记录每轮改了哪些文件。
