# super-botmux

super-botmux 是我们基于 [botmux](https://github.com/deepcoldy/botmux) 完整源码维护的定制版本。我们用飞书话题跟进开发任务，让 Claude Code、Codex 等编程助手在项目目录里执行，在同一话题里回报进度、接收追问。

## 我们要改什么

以一次代码排查为例：在飞书话题里让 Codex 查看失败的测试，等它回报原因，再在原话题里让它修复并验证。消息怎样进入项目目录、追问怎样回到同一个 CLI 会话、测试结果怎样显示在飞书卡片上，都是我们可以直接在主程序里调整的环节。

当前阶段先建立完整源码基线。飞书接入、CLI 会话和流式卡片沿用上游已有能力。后续专属改动会在这个仓库中实现和验证。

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
