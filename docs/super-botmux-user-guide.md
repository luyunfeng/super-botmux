# super-botmux 新功能使用教程

super-botmux 在 botmux 上游能力基础上，面向「一个人同时指挥多个 AI Agent」的工作场景，新增了四项自有能力：指挥台插件（`deck`）、两人小队一键建队、个人飞书管家与漏单巡检，以及 Dashboard 群角色快捷配置。本文介绍这些新功能的安装、日常用法，以及以源码方式运行后的上游更新流程。

| 功能 | 解决什么问题 | 主要入口 |
| --- | --- | --- |
| **指挥台（deck）** | 自动记录 AI 干过的活、管理看板、体检分支，在飞书查看并遥控电脑上的 Agent | 网页 `deck open`、飞书 `/deck`、终端 `deck`、MCP 工具 |
| **两人小队建队** | 一键配好「接单人 + 管家」双角色机器人，共用目录与 Herdr 后端 | `botmux setup squad` |
| **个人飞书管家** | 汇总个人日程、待办、审批、私聊与跨群提及，并按窗口提醒、巡检小队漏单 | `botmux personal brief / watch` |
| **群角色快捷配置** | 在 Dashboard 点选职责与协作协议段落，快速拼出群级角色设定 | Dashboard「角色管理 → 按群组」 |

---

## 一、指挥台（deck）：记住 AI 干过的每件事

同时指挥多个 AI 时，痛点通常不在执行，而在记不住谁改了什么、哪个分支干嘛用、以及离开电脑时不知道哪个 Agent 卡住等人。指挥台以 botmux 插件形式交付（位于仓库 [plugins/deck/](../plugins/deck/README.md)），自动扫描 Herdr、git 和 botmux，把每次进展和提交记进本地 `~/deck` 目录（可通过 `DECK_HOME` 修改）。

账本完全基于纯文本文件，可直接用编辑器打开或放进独立 git 仓库保管：`BOARD.md` 是自动生成的看板快照，`cards/T-0001.md` 保存每张任务卡片的元信息与笔记，`journal/日期.jsonl` 按行记录流水事件。

### 安装与启用

在仓库根目录依次构建插件、软链安装、绑定到个人机器人并启动后台服务。插件只需对一个机器人启用即可使用 `/deck`；如果你同时开启了私聊提醒，请确保提醒使用的 `lark-cli` profile 与启用插件的机器人一致，否则卡片按钮回调无法命中。

```bash
node plugins/deck/scripts/build.mjs
botmux plugin install "$PWD/plugins/deck" --link
botmux plugin enable deck --bot <你的机器人名>
botmux plugin service start deck
node plugins/deck/dist/bin/deck.js install --shim --claude-skill
deck open
```

服务默认监听本机 `127.0.0.1:9388`，健康检查地址为 `/health`。在远端开发机上使用 Herdr UI 打开 `deck open` 给出的地址时，端口会自动转发；修改 `plugins/deck/` 源码后重新执行构建即可更新产物。

### 飞书端用法

离开电脑时，可以直接在飞书里向启用了 `deck` 插件的机器人发送斜杠命令查看全局进度、记事或遥控现场 Agent。当电脑上的 Agent 卡住超过 90 秒时，指挥台还会通过私聊提醒你处理。

| 飞书命令 / 操作 | 用途 |
| --- | --- |
| `/deck` | 查看当前看板（收集箱、待办、进行中、等我验收、已完成） |
| `/deck agents` | 列出电脑上运行中的 Herdr Agent，卡片支持「看屏幕」、直接回复、发送按键（回车/数字键） |
| `/deck add <标题>` | 快速记一张任务卡进入看板 |
| `/deck done <卡片号> [结果]` | 验收并将卡片标记为已完成 |
| `/deck recap [today\|yesterday\|7d]` | 查看今天、昨天或近 7 天的 AI 工作战报 |
| `/deck branches` | 扫描各仓库分支状态，发现未合并、游离或长时间滞留的分支 |
| 卡片「接管说明」按钮 | 展示 `@对应CLI机器人 /adopt <窗格>` 接管提示，可与原生话题双向同步，`/detach` 随时断开 |

### 终端命令与 AI 记账协作

除了网页和飞书，你和 AI 都可以直接通过 `deck` 命令行或 botmux 会话内的 MCP 工具读写账本。核心约定很简单：AI 负责开工查上下文、过程记流水、遇事请拍板、做完移到 `review`；最终是否标为 `done` 始终由人验收决定（在 Agent 侧调用 `deck done` 也会自动收敛为移入 `review`）。

```bash
# 开工与记账
deck context                                       # 查看当前目录关联卡片与最近流水
deck add "修复某边界条件" --kind fix --here          # 新建卡片并关联当前目录
deck log "补齐重试去重逻辑并验证通过" --tag fix      # 记一条进展流水
deck ask "采用方案 A 还是方案 B？"                   # 发出拍板请求

# 查卡、分支与收尾
deck ls --status doing,review                      # 按状态列卡片
deck show T-42                                     # 查看卡片详情与时间线
deck note T-42 "补充说明"                           # 给卡片加备注
deck link T-42 --here                              # 把当前分支关联到卡片
deck move T-42 review --outcome "单测全绿，待验收"  # 移入等我验收
deck recap 7d --md                                 # 导出近 7 天 Markdown 战报
deck branches                                      # 查看分支体检结果
```

在没有独立 shell 的 botmux 会话里，AI 可直接调用同名 MCP 工具：`deck_context`、`deck_add`、`deck_log`、`deck_ask`、`deck_move`。建议分支名带上卡片号（如 `fix/T-42-short-slug`）或提交说明带上 `[T-42]`，指挥台会自动把分支与提交归档到对应卡片。

### 常用配置

```bash
deck config set tone plain                           # 关闭调侃语气，切换为平实风格
deck config set notify.larkProfile <profile名称>     # 指定私聊提醒使用的 lark-cli profile
deck config set notify.enabled true                  # 开启卡住提醒与推送
deck config set notify.dailyRecapAt 18:30            # 设定每日战报推送时间
deck repo add /path/to/your-repo                     # 手动纳入需要跟踪的仓库
```

---

## 二、两人小队一键建队（setup squad）

在群聊协作里，单机器人往往同时背负「快速查资料」和「写代码交付」两类节奏完全不同的工作。super-botmux 内置了两人小队建队命令，一键配好「小队接单人（`super-lead`，默认 Antigravity）」和「小队管家（`super-steward`，默认 Doubao）」：纯查询由管家直答，混合任务由管家回传带来源的证据、接单人整合交付。

```bash
# 1. 先预览分工与角色设定（不做实际写入）
botmux setup squad me@example.com oc_your_group /path/to/project \
  --lead-cli codex --steward-cli doubao --plan

# 2. 正式创建并配置两位成员
botmux setup squad me@example.com oc_your_group /path/to/project \
  --lead-cli codex --steward-cli doubao
```

- **接单人漫游模式**：如果希望接单人不绑死某个目录、随现场灵活切换，可加 `--roaming-lead` 参数；对已有小队重跑并加该参数会清除接单人的固定目录绑定。
- **安全重跑机制**：重复执行 `setup squad` 时，系统会复用已匹配的本地绑定并保留你手动改过的群角色；省略 `--lead-cli` 或 `--steward-cli` 会沿用既有 CLI 配置，显式指定则通过原生 `setup edit` 更新。完成后把两个机器人拉进目标群，确认 daemon 已启动即可在群里 @ 接单人开工。

---

## 三、个人飞书管家与小队漏单巡检（personal）

个人管家运行在本地终端，用当前已授权的 `lark-cli` 用户身份汇总个人待处理信息，覆盖未来 48 小时日历、未完成待办、待审批任务、标记消息，以及近 48 小时的私聊与跨群提及。结果按时间排序，未标明时间的事项单列在末尾；消息中的请求会标为「待核对」并保留原消息链接，像「明天 10:00 前」这类相对截止时间会按消息发送日期自动换算。

```bash
botmux personal brief                                      # 立即输出一次个人时间线
botmux personal watch                                      # 前台每 5 分钟巡检，提醒输出到终端
botmux personal watch --notify-self                        # 巡检提醒通过机器人私聊发给自己
botmux personal watch --profile <profile名称> --once       # 指定 profile 只执行一轮巡检
```

- **提醒窗口与静默时段**：持续巡检按北京时间 `09:00` 与 `18:00` 触发早晚报，会议提前 15 分钟提醒，任务截止提前 24 小时与 1 小时进入提醒窗口；`12:00–14:00` 与 `22:00–08:00` 自动静默不打扰。已提醒记录按用户、来源与截止时间保存在本地，改期会重新计算，已完成任务自动跳过；因授权或分页造成的覆盖缺口也会在摘要中明示。
- **联动小队管家防漏单**：在与小队管家的私聊里发送 `/secretary on` 绑定主人后，运行 `personal watch` 会同步巡检小队绑定的群：顶层任务超过 5 分钟无人认领即归入「疑似漏单」，话题内一旦出现认领或完成回复则自动排除，同一原消息不会重复提醒。

---

## 四、Dashboard 群角色快捷配置

除了建队命令自动写入角色，你也可以在源码版 Dashboard 的「角色管理 → 按群组」页面里随时为任意群和机器人组装 Super Agent 角色。选中目标群和机器人后，文本框上方提供了两组快捷段落按钮：

- **Super Agent 职责**：默认接单人、主动管家、工程搭档
- **协作与交付**：需要我拍板时、任务交棒

每次点选会把对应规范段落追加到角色草稿中，按钮会自动防重复点击并检查字节上限。你可以在草稿里继续改写、补充数据源或交付约定后点击保存，并在对应飞书群中发送 `/role` 核对实际生效的人设。

---

## 五、源码运行与跟进上游更新（MR 流程）

> **注意：不要开启官方自动更新。** 以当前 fork 源码作为本机唯一 botmux 运行时，请在 `~/.botmux/config.json` 中将 `maintenance.autoUpdate.enabled` 与 `maintenance.autoRestart.enabled` 设为 `false`，防止无人值守升级影响本地定制；同时勿删除当前源码 checkout 目录，因为 daemon、全局 shim 与 `deck` 软链都直接依赖它。

当上游 botmux 发布新版本、需要同步新能力时，统一采用「合入上游 → 提交 MR 审查 → 构建验证 → 本机切换重启」的流程：

1. **拉取上游并开同步分支**：执行 `git fetch upstream --tags`，从当前 `master` 切出同步分支并执行 `git merge upstream/master`。
2. **解决冲突并核对自有能力**：重点确认 `plugins/deck/`、`src/cli/personal-agenda.ts`、`src/setup/super-squad.ts` 以及 `src/dashboard/web/roles-page.tsx` 的自有改动完整保留。
3. **全量构建与定向验证**：运行 `bun run build`、`node plugins/deck/scripts/build.mjs` 及关键单测（`test/deck`、`test/personal-agenda.test.ts`、`test/super-squad.test.ts` 等），确保零报错。
4. **提 MR 合入并上线**：推送分支并在自己的仓库提交 MR，合入 `master` 后在源码目录执行 `bun run switch:here && bun run daemon:restart` 完成本机生效，再通过 `botmux status` 核验所有机器人与 `deck` 服务在线。
