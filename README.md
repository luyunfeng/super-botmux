# super-botmux

super-botmux 内置一支两人小队。你在飞书里把任务交给接单人，管家负责快查和回传证据，两位成员各自在 Herdr 中运行所选 CLI。每个新话题都有自己的终端会话，你可以回到电脑继续跟进。

## 接入你的第一支小队

在本机安装并登录两位成员使用的 CLI（新建默认接单人用 Antigravity、管家用 Doubao），准备好 Herdr 和一个能添加机器人的飞书群。从本仓库安装依赖后，运行下方命令。把邮箱、群 ID 和目录替换为自己的值。

```bash
bun src/cli.ts setup squad me@example.com oc_your_group /path/to/project --lead-cli codex --steward-cli doubao --plan
bun src/cli.ts setup squad me@example.com oc_your_group /path/to/project --lead-cli codex --steward-cli doubao
```

第一条预览分工。第二条通过 botmux 的飞书应用创建流程配置两位成员，按提示完成授权。两者共用项目目录，各自绑定群角色和 Herdr 后端。重跑会复用匹配的本地绑定，并保留已编辑的群角色。

将两个机器人加入目标群。如 daemon 尚未运行，执行 `bun src/cli.ts start`。先发“@小队接单人 请说明这个项目的入口”，再在该话题里追问。默认每个新话题在名为 `botmux` 的 Herdr 会话中新建工作区。[Herdr 放置方式](docs-site/docs/zh/tmux.md)

## 从群置顶接管正在工作的 Agent

建队时加 `--roaming-lead`，接单人就不绑定固定目录。对已有小队使用此参数会清除接单人的默认目录。

在群里发 `@机器人 /adopt board`，将「现场 Agent」设为群置顶（会替换当前群置顶通知）。卡片刚安装时不扫描。点「刷新现场」后，同类 CLI 的 Herdr 会话按状态排列，工作中的排在前面，每行显示任务名、状态和目录。

点某行「接管」，机器人核对原进程，单独开一个工作话题并切到它的目录。这个动作只绑定该话题，适用于没有固定工作目录的机器人。在支持历史回放的 CLI 上，话题会收到上一轮任务和最近回复的简短摘录。可以在这个话题追问，也可以回到置顶卡接另一个 Agent。发送 `/detach` 可结束该话题的桥接。

## 让管家主动发现遗漏

在和小队管家的私聊里发送 `/secretary on` 绑定主人。运行下方个人巡检后，管家会检查小队已绑定的群。顶层任务五分钟无人认领才进入“疑似漏单”；话题中有明确认领或完成回复会排除该项。相同原消息只触发一次漏单提醒。主人私聊绑定和个人身份授权相互独立。[秘书总账](docs/secretary.md)

本地重放模拟飞书群：

```bash
bun run test test/personal-agenda.test.ts -t 模拟飞书群
```

已有小队重跑时，省略角色 CLI 参数会沿用现有绑定；显式指定的 CLI 通过原生 setup edit 更新。

## 个人飞书管家

在个人终端运行，可查看已授权账号的日历、分配给自己的待办、待审批、标记、近 48 小时的私聊和跨群 @ 消息。摘要按时间排列，未给时间的单列在末尾。消息里的请求会标成“待核对”，保留原消息链接；“明天 10:00 前”等带明确日期和时刻的截止时间按消息发送日期计算。

```bash
bun src/cli.ts personal brief          # 查看一次个人时间线
bun src/cli.ts personal watch          # 前台每 5 分钟检查，提醒写到本地终端
bun src/cli.ts personal watch --notify-self  # 同样的巡检，提醒私发给当前授权用户
```

默认使用 `luyunfeng-llm-wiki`；可用 `--profile` 选择自己的飞书身份。本人私聊投递需要该应用能向本人发消息。按北京时间 09:00 和 18:00 起分别生成早晚报，会议提前 15 分钟、任务截止提前 24 小时及 1 小时进入提醒窗口。首次启动在窗口内会补发当前档。12:00–14:00 和 22:00–08:00 静默。前台进程需保持运行，Ctrl-C 停止。已提醒记录按用户、来源和截止时间保存在本地；改期重新计算，快照中已完成的任务跳过。

摘要会标明授权或分页造成的覆盖缺口。个人监控和群秘书分别开启，个人摘要只在个人终端或本人的飞书私聊交付。

## 给你的群配一个 Super Agent

打开当前源码版本的 Dashboard，进入「角色管理 → 按群组」，选中群和机器人。在角色编辑器里点选职责和协作要求，每次点选都会把对应段落加入草稿。你可以直接改写、删除或补充，再点「保存」。在该群用 `/role` 查看生效的人设。

| 如果你希望它…… | 可以这样搭配 | 希望收到的交付 |
| --- | --- | --- |
| 群里有一个统一入口 | 默认接单人 + 任务交棒 | 纯查询由搭档直答，混合任务由接单人汇总 |
| 有人持续盯着待处理事项 | 主动管家 + 任务交棒 | 查到的原文、需要采取的动作和交付对象 |
| 把需求做成可运行的改动 | 工程搭档 + 需要我拍板时 | 代码入口、验证结果和待决定的取舍 |

例如，同一个群里有一位接单人和一位管家。你问“上次评审决定了什么”，管家查到原文后直接回复你。你问“根据上次评审更新方案”，管家把原文交回接单人，由接单人修改并交付。配置时把搭档、可查询的数据源和交付位置写进各自的角色草稿。

本版编辑的是群角色指令。实际协作还需要配置能接收消息的机器人和相应的工具权限；主动发现群消息需运行个人巡检；定点早晚报需另配定时任务。角色如何进入会话见[角色说明](docs-site/docs/zh/roles.md)。

## 从源码开始

使用仓库指定的 Bun 版本（见 [package.json](package.json)），在终端执行：

```bash
git clone https://github.com/luyunfeng/super-botmux.git
cd super-botmux
bun install --frozen-lockfile
bun run build
bun src/cli.ts --help
```

源码中的 CLI 命令名仍为 `botmux`。开发时可用 `bun src/cli.ts` 调用当前检出的代码。

## 开发入口

| 想了解什么 | 从哪里开始 |
| --- | --- |
| 飞书消息如何触发本地任务 | [Daemon 入口](src/index-daemon.ts) |
| 如何增加或调整命令 | [CLI 入口](src/cli.ts) |
| 如何修改机器人管理界面 | [Dashboard 入口](src/index-dashboard.ts) |
| 如何验证改动 | [测试目录](test/) · [仓库开发约定](AGENTS.md) |

## 上游与许可

感谢 botmux 作者和贡献者。本项目沿用 MIT 许可证。飞书接入步骤、配置项和现有功能可查阅上游文档。

[上游源码](https://github.com/deepcoldy/botmux) · [上游使用文档](https://deepcoldy.github.io/botmux/) · [MIT 许可证](LICENSE)
