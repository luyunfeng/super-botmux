# super-botmux

super-botmux 内置一支两人小队。你在飞书里把任务交给接单人，管家负责快查和回传证据，两位成员在 Herdr 中运行 Codex。每个新话题都有自己的终端会话，你可以回到电脑继续跟进。

## 接入你的第一支小队

在本机安装并登录 Codex，准备好 Herdr 和一个能添加机器人的飞书群。从本仓库安装依赖后，运行下方命令。把邮箱、群 ID 和目录替换为自己的值。

```bash
bun src/cli.ts setup squad me@example.com oc_your_group /path/to/project --plan
bun src/cli.ts setup squad me@example.com oc_your_group /path/to/project
```

第一条预览分工。第二条通过 botmux 的飞书应用创建流程配置两位成员，按提示完成授权。两者共用项目目录，各自绑定群角色和 Herdr 后端。重跑会复用匹配的本地绑定，并保留已编辑的群角色。

将两个机器人加入目标群。如 daemon 尚未运行，执行 `bun src/cli.ts start`。先发“@小队接单人 请说明这个项目的入口”，再在该话题里追问。默认每个新话题在名为 `botmux` 的 Herdr 会话中新建工作区。[Herdr 放置方式](docs-site/docs/zh/tmux.md)

## 给你的群配一个 Super Agent

打开当前源码版本的 Dashboard，进入「角色管理 → 按群组」，选中群和机器人。在角色编辑器里点选职责和协作要求，每次点选都会把对应段落加入草稿。你可以直接改写、删除或补充，再点「保存」。在该群用 `/role` 查看生效的人设。

| 如果你希望它…… | 可以这样搭配 | 希望收到的交付 |
| --- | --- | --- |
| 群里有一个统一入口 | 默认接单人 + 任务交棒 | 纯查询由搭档直答，混合任务由接单人汇总 |
| 有人持续盯着待处理事项 | 主动管家 + 任务交棒 | 查到的原文、需要采取的动作和交付对象 |
| 把需求做成可运行的改动 | 工程搭档 + 需要我拍板时 | 代码入口、验证结果和待决定的取舍 |

例如，同一个群里有一位接单人和一位管家。你问“上次评审决定了什么”，管家查到原文后直接回复你。你问“根据上次评审更新方案”，管家把原文交回接单人，由接单人修改并交付。配置时把搭档、可查询的数据源和交付位置写进各自的角色草稿。

本版编辑的是群角色指令。实际协作还需要配置能接收消息的机器人和相应的工具权限；主动巡检还需要单独配置定时任务。角色如何进入会话见[角色说明](docs-site/docs/zh/roles.md)。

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
