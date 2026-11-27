/**
 * 起始片区的「序章 · 巫女的晨课」：一条只引用起始片区通用风物的四步小目标链。
 *
 * - 新游戏开局自动显现第一步，完成一步自动显现下一步（与 Agent 主线共用同一套自动续接规则）；
 * - 不涉及任何原作异变、原作角色或片区外的地点；Agent 的主线一旦出现，追踪卡优先跟随主线；
 * - 序章四步走完正好把玩家带过起始片区的四块地图（境内 → 南参道 → 西翼 → 东翼）。
 */

import { QuestStep } from "./types";

export const SEED_PROLOGUE_GROUP = "序章 · 巫女的晨课";

export const SEED_PROLOGUE_QUESTS: QuestStep[] = [
  {
    id: "seed_prologue_omikuji",
    chapterIndex: 0,
    track: "side",
    group: SEED_PROLOGUE_GROUP,
    title: "晨课一 · 摇一支御神签",
    description: "出门巡视之前，先在拜殿前的赛钱箱摇一支签，看看今天的运势。",
    targetChunk: [0, 0],
    targetEntityId: "seed_offering_box",
    targetName: "博丽赛钱箱",
    completeFlag: "seed_drew_omikuji",
    hint: "拜殿正前方的赛钱箱，靠近后按 E 调查。",
  },
  {
    id: "seed_prologue_south",
    chapterIndex: 0,
    track: "side",
    group: SEED_PROLOGUE_GROUP,
    title: "晨课二 · 清扫南参道",
    description: "签上说南参道有小妖喧闹。穿过鸟居往南，把撒欢的提灯妖精赶走。",
    targetChunk: [0, 1],
    targetEntityId: "seed_fairy_lantern",
    targetName: "恶作剧提灯妖精",
    completeFlag: "seed_defeated_fairy_south",
    hint: "J/左键射击，K/右键近战消弹，Space 闪避。",
  },
  {
    id: "seed_prologue_west",
    chapterIndex: 0,
    track: "side",
    group: SEED_PROLOGUE_GROUP,
    title: "晨课三 · 讨伐毛玉大王",
    description: "西翼的龙神石坛被一只大得离谱的毛玉占了当擂台。去把它请下来。",
    targetChunk: [-1, 0],
    targetEntityId: "seed_kedama_king",
    targetName: "毛玉大王",
    completeFlag: "seed_defeated_kedama_king",
    hint: "它会轮换四种弹幕，血量过半后射得更快。先清掉小弟再专心对付它。",
  },
  {
    id: "seed_prologue_trial",
    chapterIndex: 0,
    track: "side",
    group: SEED_PROLOGUE_GROUP,
    title: "晨课四 · 结界试炼",
    description: "东翼龙神石像前的结界幻影备好了四张符卡。通过试炼，才算做完今天的晨课。",
    targetChunk: [1, 0],
    targetEntityId: "seed_barrier_trial_boss",
    targetName: "博丽结界幻影",
    completeFlag: "seed_trial_cleared",
    hint: "按住 Shift 低速显露判定点，X 放符卡清屏。每收两张符卡奖励一个 Bomb。",
  },
];

export function isSeedPrologueQuestId(id: string): boolean {
  return SEED_PROLOGUE_QUESTS.some((q) => q.id === id);
}
