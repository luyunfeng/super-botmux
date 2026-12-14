# super-botmux

super-botmux 内置一支两人小队。你在飞书里把任务交给接单人，管家负责快查和回传证据，两位成员各自在 Herdr 中运行所选 CLI。每个新话题都有自己的终端会话，你可以回到电脑继续跟进。

本仓库优先用插件交付新功能。[Deck 指挥台](plugins/deck/README.md) 可以单独安装到官方 botmux。小队和个人巡检命令需要使用本仓库的源码。

## 指挥台：记住 AI 干过的每件事

同时指挥多个 AI 时，容易忘记 AI 修了什么、哪个分支是干嘛的、谁停下来在等你。指挥台插件（`plugins/deck`）自动扫描 Herdr、git 和 botmux，把每轮 AI 干活和每次提交记进 `~/deck` 文件夹，并按看板（收集箱、待办、进行中、等我验收、已完成）管理。

- 电脑上用网页：看板、现场 Agent、分支体检、战报、流水。
- 离开电脑用飞书：`/deck` 看全局；在卡片上看 Agent 屏幕、回复、按键批准；Agent 卡住时私聊提醒。
- AI 也能读写账本：`deck` 命令、MCP 工具和 Skill。

安装和用法见 [plugins/deck/README.md](plugins/deck/README.md)，设计见 [plugins/deck/DESIGN.md](plugins/deck/DESIGN.md)。

<details>
<summary>从源码使用 super-botmux 的小队、个人巡检和群角色</summary>

## 接入你的第一支小队

在本机安装并登录两位成员使用的 CLI（新建默认接单人用 Antigravity、管家用 Doubao），准备好 Herdr 和一个能添加机器人的飞书群。从本仓库安装依赖后，运行下方命令。把邮箱、群 ID 和目录替换为自己的值。

```bash
bun src/cli.ts setup squad me@example.com oc_your_group /path/to/project --lead-cli codex --steward-cli doubao --plan
bun src/cli.ts setup squad me@example.com oc_your_group /path/to/project --lead-cli codex --steward-cli doubao
```

第一条预览分工。第二条通过 botmux 的飞书应用创建流程配置两位成员，按提示完成授权。两者共用项目目录，各自绑定群角色和 Herdr 后端。重跑会复用匹配的本地绑定，并保留已编辑的群角色。

将两个机器人加入目标群。如 daemon 尚未运行，执行 `bun src/cli.ts start`。先发“@小队接单人 请说明这个项目的入口”，再在该话题里追问。默认每个新话题在名为 `botmux` 的 Herdr 会话中新建工作区。[Herdr 放置方式](docs-site/docs/zh/tmux.md)

## 在飞书接管电脑上的 Agent

建队时加 `--roaming-lead`，接单人就不绑定固定目录。对已有小队使用此参数会清除接单人的默认目录。

在飞书发 `/deck agents`，列出电脑上所有 Herdr Agent。点「看屏幕」可以直接回复或按键，任何 CLI 都能用。需要话题与窗格双向同步时，点「接管说明」，按提示 `@对应 CLI 的机器人 /adopt <窗格>`。这是 botmux 官方能力，`/detach` 可断开。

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

</details>

以下是上游 botmux 的安装方法和使用说明。

# botmux

<p align="center">
  <img src="cover.svg" alt="botmux" width="760">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/botmux"><img src="https://img.shields.io/npm/v/botmux.svg" alt="npm"></a>
  <a href="https://www.npmjs.com/package/botmux"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdeepcoldy%2Fbotmux%2Fbadges%2Fnpm-downloads.json" alt="npm downloads (all botmux packages)"></a>
  <a href="https://github.com/deepcoldy/botmux/actions/workflows/ci.yml?query=branch%3Amaster"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdeepcoldy%2Fbotmux%2Fbadges%2Fci.json" alt="CI"></a>
  <a href="https://github.com/deepcoldy/botmux/actions/workflows/midscene-e2e.yml?query=branch%3Amaster"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdeepcoldy%2Fbotmux%2Fbadges%2Fmidscene.json" alt="Midscene E2E"></a>
  <img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-blue.svg" alt="platform: Linux | macOS">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
</p>

<p align="center">
  在飞书里像拉同事一样，把 Claude Code、Codex 等 AI 编程工具拉进群干活。<br>
  让它们写代码、查问题、做评审，或定时汇报进展。<br>
  手机上随时看进度、追问和打断，回到电脑还能接着处理同一个任务。
</p>

<p align="center">
  <a href="https://deepcoldy.github.io/botmux/"><b>📖 文档</b></a> ·
  <a href="#3-步上手"><b>🚀 3 步上手</b></a> ·
  <a href="#日常能怎么用"><b>✨ 日常场景</b></a> ·
  <a href="README.en.md">English</a>
</p>

## 3 步上手

开始前，先确认要用的 AI CLI 已安装、登录，并能在终端里正常对话；其余准备见[前置要求](https://deepcoldy.github.io/botmux/prerequisites)。

### 1. 安装

```bash
curl -fsSL https://raw.githubusercontent.com/deepcoldy/botmux/master/install.sh | sh
```

装完开一个新终端。支持 Linux / macOS（x64 / arm64），运行不需要 Node；Windows 请在 WSL2 中使用。也可以用 `npm install -g botmux` 安装（安装本身需要 Node ≥ 22）。

### 2. 扫码配置第一个机器人

```bash
botmux setup
```

按向导用飞书扫一次码，选择 CLI 和默认工作目录。应用创建、权限配置和发布会自动完成；扫码人自动成为管理员。

### 3. 启动，拉进群开干

```bash
botmux start
```

首次启动若询问存储方式，直接回车使用默认设置。把机器人拉进飞书话题群或普通群，然后发一句：

```text
@机器人 看看这个项目怎么构建，并跑一下测试。
```

机器人会边干活边更新卡片，完成后给出结果。不想建群，直接私聊机器人也可以。

> **Mac 用户**：[GitHub Releases](https://github.com/deepcoldy/botmux/releases) 提供已签名、公证的原生 Swift `Botmux.app`（支持 Apple Silicon `arm64` 与 Intel `x64`，要求 macOS 13.0+）。双击即可直接打开引导控制台扫码/添加机器人，无需先在终端初始化；内置运行时自动植入 `~/.botmux/app-runtime/botmux`，支持跟随配置自动更新/应用内更新，并在缺失或失效时自动写入 `~/.botmux/bin/botmux` CLI shim 供终端与 Agent 会话使用。详见 [macOS 桌面版](https://deepcoldy.github.io/botmux/desktop)。

### 企业微信智能机器人

支持独立企业微信 WebSocket 网关，复用本机 core-only 执行层，提供私聊/群内 @ 文字连续对话，不使用话题。运行 `botmux setup`（已有机器人时先选「添加新机器人」），在「飞书应用来源」末尾的「企业微信」分区选「扫码创建新机器人」，或对已在企业微信里创建好的机器人选「手动输入 BotID/Secret」；也可在 `botmux dashboard` 的「添加机器人」里点「改为添加企业微信机器人」。再用要授权的企业微信账号私聊发送配对码，完成后自动保存配置并上线。配置与当前能力边界见 [企业微信接入](docs/wecom.md)。

## 日常能怎么用

- **写代码、修问题** — 「@机器人 帮我修复这个报错，并补上测试。」进度和结果都在飞书里看，详见[实时卡片](https://deepcoldy.github.io/botmux/cards)。
- **排查故障、值班答疑** — 把机器人拉进值班群，@ 它分析日志、定位问题，详见 [Oncall 模式](https://deepcoldy.github.io/botmux/oncall)。
- **一起做代码评审** — 让不同 AI 机器人分别检查同一个改动、互相补充，详见[多机器人协作](https://deepcoldy.github.io/botmux/multi-bot)。
- **定时汇报** — 「每个工作日早上总结昨天完成的工作和今天的风险。」详见[定时任务](https://deepcoldy.github.io/botmux/schedule)。
- **出门在外继续跟进** — 在手机上追问、打断，或打开浏览器直接操作，详见 [Web 终端](https://deepcoldy.github.io/botmux/web-terminal)。
- **接着处理手边的任务** — 把电脑上跑到一半的会话接进飞书，或搬到另一个群继续，详见[会话接入与接力](https://deepcoldy.github.io/botmux/adopt)。

## 更多能力与文档

- [TMates Managed Agent](docs/tmates.md) 可在飞书话题中启动、续问和停止云端任务。
- **本地 CLI 启动器**：通过 Dashboard 配置兼容启动器的路径与参数，保存到机器人配置并跨升级保留，详见[使用说明](docs/local-cli-launcher.md)。
- **ByteCloud 读写身份分离**：已审计读取默认用机器账号，写入和未登记业务命令默认用当前执行人的个人授权；支持通过配置指定机器身份例外，适用于受支持的 Linux 隔离会话。详见[使用说明](docs/bytedcli-read-write-identity.md)。
- **完整新手路径**：[文档首页](https://deepcoldy.github.io/botmux/) · [快速上手](https://deepcoldy.github.io/botmux/quickstart) · [常见问题](https://deepcoldy.github.io/botmux/faq)
- **更多协作方式**：[多话题并行](https://deepcoldy.github.io/botmux/multi-topic) · [角色与团队](https://deepcoldy.github.io/botmux/roles) · [多人独立会话](https://deepcoldy.github.io/botmux/global-settings#xpi) · [语音总结](https://deepcoldy.github.io/botmux/voice)
- **支持的 AI 工具**：已适配包括本地 NCA、AtomCode、CodeBuddy Code、Qoder CLI 在内的 30+ CLI / Agent。[查看完整列表与配置](https://deepcoldy.github.io/botmux/adapters)。
- **按需进阶**：[命令参考](https://deepcoldy.github.io/botmux/cli-commands) · [bots.json 配置](https://deepcoldy.github.io/botmux/bots-json) · [零注入](https://deepcoldy.github.io/botmux/bots-json#zero-prompt-injection) · [最佳实践](https://deepcoldy.github.io/botmux/best-practices) · [架构原理](https://deepcoldy.github.io/botmux/architecture)
- **多机器与团队协作**：可自托管开源的[中心化平台](https://deepcoldy.github.io/botmux/platform)，单机使用不需要它。
- **多副本集群部署**：支持多副本资源池、排空滚动发布、跨副本 Trigger 转发与 Prometheus 集群观测，详见[多副本集群运维指南](docs/replicas.md)（单机默认模式无需配置）。
- **升级与维护**：[升级指南](https://deepcoldy.github.io/botmux/cli-commands#upgrade) · [全局设置](https://deepcoldy.github.io/botmux/global-settings) · [常见踩坑](https://deepcoldy.github.io/botmux/pitfalls)

## 社区 · 贡献

- 🎬 **视频介绍**：[观看演示](https://deepcoldy.github.io/botmux/img/video-promo.mp4)
- 💬 **交流群**：[关于 & 资源](https://deepcoldy.github.io/botmux/about)页提供内部与外部群扫码入口，内部用户可优先加入内部群。
- 🤝 **参与贡献**：欢迎提交 [Issue](https://github.com/deepcoldy/botmux/issues) / PR；新增适配器见[多 CLI 适配器](https://deepcoldy.github.io/botmux/adapters)。
- 📄 **License**：[MIT](LICENSE)

## 贡献者

感谢所有提交代码、文档，以及提出问题和建议的朋友：

<a href="https://github.com/deepcoldy/botmux/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=deepcoldy/botmux&amp;max=500&amp;columns=16" alt="contributors" />
</a>

## Star 趋势

<a href="https://star-history.com/#deepcoldy/botmux&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=deepcoldy/botmux&amp;type=Date&amp;theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=deepcoldy/botmux&amp;type=Date" />
    <img src="https://api.star-history.com/svg?repos=deepcoldy/botmux&amp;type=Date" alt="botmux Star 趋势" width="720" />
  </picture>
</a>
