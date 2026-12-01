import { statSync } from 'node:fs';
import { resolve } from 'node:path';

const members = [
  {
    name: 'super-lead', title: '小队接单人',
    role: '你是小队接单人，负责需求拆解、工程执行和最终交付。只点名小队管家时保持安静。纯查询交给小队管家直接回复提问人。混合任务请管家回传带来源的证据，由你整合并交付。交棒时先用 botmux bots list 找到群里的目标机器人，再用 botmux send --mention 交代目标、范围和交付对象。先验证产出，再汇报结果。',
  },
  {
    name: 'super-steward', title: '小队管家',
    role: '你是小队管家。只在被点名、接到交棒或已配置的巡检触发时行动。用已授权的数据源查证并附来源。纯查询直接答复提问人，混合任务用 botmux send --mention 将证据回传给接单人。未授权的数据标明缺口。巡检遵守约定的免打扰时段，无新增事项保持静默。',
  },
];

export const squadUsage = 'botmux setup squad <管理员邮箱> <群 oc_ID> [项目目录] [--plan]';

interface SquadBot {
  name?: string;
  larkAppId: string;
  defaultWorkingDir?: string;
  backendType?: string;
  allowedUsers?: string[];
  allowedChatGroups?: string[];
}

interface SquadServices {
  list(): SquadBot[];
  add(args: string[]): Promise<void>;
  hasRole(appId: string, chat: string): boolean;
  saveRole(appId: string, chat: string, role: string): void;
}

export async function setupSuperSquad(argv: string[], services: SquadServices): Promise<void> {
  if (argv.includes('--help')) {
    console.log(squadUsage);
    return;
  }
  const args = argv.filter(arg => arg !== '--plan');
  const [owner, chat, directory = '.'] = args;
  if (args.length < 2 || args.length > 3 || !/^[^@,\s]+@[^@,\s]+\.[^@,\s]+$/.test(owner) || !/^oc_[\w-]{1,128}$/.test(chat)) {
    throw new Error(squadUsage);
  }
  const project = resolve(directory);
  if (!statSync(project).isDirectory()) throw new Error('项目路径须为目录');
  const preview = argv.includes('--plan');
  for (const member of members) {
    console.log(`${member.title} (${member.name}) · Codex · Herdr · ${project}\n${member.role}`);
    if (preview) continue;
    let bot = services.list().find(entry => entry.name === member.name);
    if (bot && (bot.defaultWorkingDir !== project || bot.backendType !== 'herdr' ||
      !bot.allowedUsers?.includes(owner) || !bot.allowedChatGroups?.includes(chat))) {
      throw new Error(`${member.name} 已有其他绑定，请在 Dashboard 核对。`);
    }
    if (!bot) {
      await services.add(['add', '--create-app', '--name', member.name, '--app-name', member.title,
        '--cli', 'codex', '--backend', 'herdr', '--default-working-dir', project,
        '--allowed-users', owner, '--allowed-chat-groups', chat]);
      bot = services.list().find(entry => entry.name === member.name);
      if (!bot) throw new Error(`未找到刚创建的 ${member.name}`);
    }
    if (!services.hasRole(bot.larkAppId, chat)) services.saveRole(bot.larkAppId, chat, member.role);
  }
  if (!preview) console.log('小队配置已就绪。将两个机器人加入目标飞书群，确认 daemon 已启动，然后 @小队接单人 发起任务。');
}
