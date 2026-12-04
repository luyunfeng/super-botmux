// One-line board summary (DESIGN §9). Deterministic: same seed, same sentence.
import type { Tone } from '../types.js';

export interface QuipStats {
  blocked: number;
  longestBlockedMin: number;
  doneUnmerged: number;
  unfiled: number;
  stale: number;
  oldestStaleDays: number;
  orphan: number;
  doneToday: number;
  review: number;
  hour: number;
}

type Variants = Array<(s: QuipStats) => string>;

interface Rule {
  when: (s: QuipStats) => boolean;
  snark: Variants;
  plain: Variants;
}

const RULES: Rule[] = [
  {
    when: s => s.blocked > 0,
    snark: [
      s => `${s.blocked} 个 Agent 卡住等你，最久已经 ${s.longestBlockedMin} 分钟。它们在等，你在刷别的？`,
      s => `有 ${s.blocked} 个 Agent 举着手等你批准，最长干等 ${s.longestBlockedMin} 分钟。老板，该你了。`,
      s => `${s.blocked} 个 Agent 在原地罚站，最久 ${s.longestBlockedMin} 分钟。算力在烧，你在躺？`,
    ],
    plain: [
      s => `${s.blocked} 个 Agent 等待确认，最长 ${s.longestBlockedMin} 分钟。`,
      s => `有 ${s.blocked} 个 Agent 被卡住，需要你处理。`,
    ],
  },
  {
    when: s => s.doneUnmerged > 0,
    snark: [
      s => `${s.doneUnmerged} 张卡片标了完成，分支却没合。说做完了，代码还在外面漂着。`,
      s => `${s.doneUnmerged} 个「已完成」的分支还没合并。这叫完成了一半的完成。`,
    ],
    plain: [
      s => `${s.doneUnmerged} 张已完成卡片的分支尚未合并。`,
      s => `有 ${s.doneUnmerged} 个已完成的分支等待合并。`,
    ],
  },
  {
    when: s => s.unfiled > 0,
    snark: [
      s => `今天 AI 干了 ${s.unfiled} 轮没记在卡片上的活。干得再多，账上也是零。`,
      s => `${s.unfiled} 轮 AI 活动没有卡片认领。野生劳动，建张卡吧。`,
      s => `有 ${s.unfiled} 轮活是黑户。花钱干活，总得有个名分。`,
    ],
    plain: [
      s => `今天有 ${s.unfiled} 轮 Agent 活动没有关联卡片。`,
      s => `${s.unfiled} 轮活动未归档，建议建卡。`,
    ],
  },
  {
    when: s => s.stale > 0,
    snark: [
      s => `又攒了 ${s.stale} 个僵尸分支，最老的 ${s.oldestStaleDays} 天没动。这是在养分支？`,
      s => `${s.stale} 个分支已经凉了，最老的 ${s.oldestStaleDays} 天没人碰。要办葬礼吗？`,
      s => `僵尸分支 ${s.stale} 个，最久 ${s.oldestStaleDays} 天。仓库不是博物馆。`,
    ],
    plain: [
      s => `${s.stale} 个分支已久未更新，最久 ${s.oldestStaleDays} 天。`,
      s => `有 ${s.stale} 个陈旧分支，建议清理。`,
    ],
  },
  {
    when: s => s.orphan > 0,
    snark: [
      s => `${s.orphan} 个分支没有卡片认领，也没合并。没人认的孩子，留着干嘛？`,
      s => `有 ${s.orphan} 个无主分支在仓库里游荡。是谁起的头，自己认一下。`,
    ],
    plain: [
      s => `${s.orphan} 个分支没有关联卡片，且未合并。`,
      s => `有 ${s.orphan} 个无主分支。`,
    ],
  },
  {
    when: s => s.review > 0,
    snark: [
      s => `${s.review} 张卡片在等你验收。AI 交了作业，老师还没批。`,
      s => `验收栏里躺着 ${s.review} 张卡，再不看就要过期了。`,
    ],
    plain: [
      s => `${s.review} 张卡片等待验收。`,
      s => `验收栏有 ${s.review} 张卡片。`,
    ],
  },
  {
    when: s => s.doneToday === 0 && s.hour >= 12,
    snark: [
      () => '今天一张卡都没完成，下午都过半了。AI 很忙，成果呢？',
      () => '今天的完成数是 0。热闹是它们的，成绩是空的。',
    ],
    plain: [() => '今天还没有完成的卡片。', () => '今日完成数为 0。'],
  },
];

const CALM: Pick<Rule, 'snark' | 'plain'> = {
  snark: [
    s => (s.doneToday > 0 ? `今天已完成 ${s.doneToday} 张，一切正常。难得这么安静。` : '一切正常。安静得让人不适应。'),
    s => (s.doneToday > 0 ? `完成 ${s.doneToday} 张，没有要你操心的事。继续保持。` : '没有要你操心的事。享受这短暂的和平。'),
  ],
  plain: [
    s => (s.doneToday > 0 ? `今天已完成 ${s.doneToday} 张卡片，一切正常。` : '一切正常。'),
    () => '暂无需要处理的事项。',
  ],
};

function hash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function pickQuip(stats: QuipStats, tone: Tone, seed: string): string {
  const rule = RULES.find(r => r.when(stats)) ?? CALM;
  const variants = rule[tone];
  return variants[hash(seed) % variants.length](stats);
}
