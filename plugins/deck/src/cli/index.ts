// botmux plugin CLI entry: `botmux deck:<sub>` runs the same code as the `deck` command.
import { runCli } from './run.js';

export const CLI_COMMANDS: { name: string; description: string }[] = [
  { name: 'deck:board', description: '看板：各列卡片' },
  { name: 'deck:context', description: '当前目录对应的卡片和最近流水' },
  { name: 'deck:add', description: '新建卡片' },
  { name: 'deck:move', description: '移动卡片到某个状态' },
  { name: 'deck:done', description: '完成卡片（Agent 调用时移到等我验收）' },
  { name: 'deck:log', description: '记一条做完的事' },
  { name: 'deck:ask', description: '向用户提一个需要拍板的问题' },
  { name: 'deck:note', description: '给卡片加备注' },
  { name: 'deck:show', description: '查看卡片详情' },
  { name: 'deck:ls', description: '列出卡片' },
  { name: 'deck:link', description: '把分支或 Agent 关联到卡片' },
  { name: 'deck:recap', description: '战报：今天、昨天或近 7 天' },
  { name: 'deck:branches', description: '分支体检' },
  { name: 'deck:open', description: '打印带 token 的 Web 地址' },
];

interface CommandContext {
  args: string[];
}

function command(name: string, description: string) {
  const sub = name.slice('deck:'.length);
  return {
    description,
    async run(ctx: CommandContext): Promise<string | number> {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([sub, ...(ctx.args ?? [])], { out: s => out.push(s), err: s => err.push(s) });
      if (code !== 0) {
        if (err.length) process.stderr.write(err.join('\n') + '\n');
        return code;
      }
      return out.join('\n');
    },
  };
}

export default Object.fromEntries(CLI_COMMANDS.map(c => [c.name, command(c.name, c.description)]));
