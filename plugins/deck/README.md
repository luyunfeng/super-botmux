# 指挥台（deck）

指挥台是一个 botmux 插件。它自动记录 AI 干过的活，用看板管理每件事，检查分支是否混乱，并让你在飞书里遥控电脑上的 Agent。设计见 [DESIGN.md](DESIGN.md)。

## 安装

在本仓库根目录执行：

```bash
node plugins/deck/scripts/build.mjs          # 类型检查 + 打包到 plugins/deck/dist
botmux plugin install "$PWD/plugins/deck" --link
botmux plugin enable deck --bot <机器人名>   # 只对你自己的机器人启用
botmux plugin service start deck
node plugins/deck/dist/bin/deck.js install --shim --claude-skill
deck open                                    # 打印带登录 token 的网页地址
```

- `--link` 让插件直接使用 `plugins/deck/dist`。改代码后重新运行 build，服务会自动重启。
- 插件只需对一个机器人启用就能用 `/deck`。私聊提醒用哪个 lark-cli profile 发送，就对那个 profile 对应的机器人启用，否则卡片按钮无法回调。
- 服务默认只监听 `127.0.0.1:9388`。在 SSH 开发机上，用 Herdr UI 打开 `deck open` 给出的地址，端口会自动转发。

## 数据

账本是 `~/deck` 文件夹（可用 `DECK_HOME` 修改）：卡片是 `cards/*.md`，流水是 `journal/*.jsonl`，`BOARD.md` 是给 AI 看的看板快照。可以直接用编辑器修改卡片，也可以把整个文件夹放进 git。

## 日常用法

| 场景 | 做法 |
|---|---|
| 记一件事 | 网页顶部输入一句话回车；或 `deck add "标题" --here`；或飞书 `/deck add 标题` |
| 看全局 | 网页；或飞书 `/deck` |
| 看哪个 Agent 在等你 | 网页「需要你」；飞书 `/deck agents`；Agent 卡住超过 90 秒会私聊提醒 |
| 在飞书回 Agent 一句话 | 卡片上点「看屏幕」，在输入框回复，或按回车、数字键 |
| 在飞书完整接管 | 卡片上点「接管说明」，按提示 `@机器人 /adopt <窗格>` |
| 回忆 AI 做了什么 | 网页「战报」；`deck recap 7d --md`；或直接 `grep` `~/deck/journal` |
| 整理分支 | 网页「分支」；`deck branches` |
| 把卡片交给新 Agent | 卡片抽屉里「派 Agent」，可选新建工作树 |

## 配置

```bash
deck config set tone plain                         # 关闭毒舌语气
deck config set notify.larkProfile <profile>       # 私聊提醒用的 lark-cli profile
deck config set notify.enabled true
deck config set notify.dailyRecapAt 18:30          # 每日战报
deck repo add ~/code-work/some-repo                # 手动跟踪仓库
```

## 卸载

```bash
botmux plugin service stop deck
botmux plugin disable deck --bot <机器人名>
botmux plugin uninstall deck
rm -f ~/.local/bin/deck && rm -rf ~/.claude/skills/deck
```

`~/deck` 里的账本不会被删除。
