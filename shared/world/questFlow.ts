/**
 * 任务流（Quest Flow）：保证玩家任何时刻都看得到「下一步该做什么」。
 *
 * 这是底座的通用承接规则，不预设剧情内容：
 * 1. 序章（起始片区的晨课）按顺序自动显现下一步；
 * 2. Agent 写在 story.questChain 里的主线（track: "main"）按顺序推进：
 *    - 下一步主线已有 NPC 会在对话里发放（activate_quest）→ 生成一条「去找 TA」的指引；
 *    - 没有任何在场 NPC 会发放、且上一步已完成（或它是第一步且开场已布置好）→ 直接显现；
 * 3. 主线显现后指引自动消失；完成一步后立即续接下一步，不会出现「主线断档」。
 */

import { ChunkData, QuestStep, StoryData, WorldEntity } from "./types";
import { SEED_PROLOGUE_QUESTS } from "./seedQuests";

export const GUIDE_QUEST_PREFIX = "guide_";

export interface QuestGiverRef {
  questId: string;
  entity: WorldEntity;
  chunk: ChunkData;
}

function entityActivatesQuest(ent: WorldEntity, questId: string): boolean {
  for (const node of ent.dialogue ?? []) {
    for (const ef of node.effects ?? []) {
      if (ef && ef.type === "activate_quest" && (ef.questId === questId || ef.quest?.id === questId)) return true;
    }
    for (const ch of node.choices ?? []) {
      for (const ef of ch.effects ?? []) {
        if (ef && ef.type === "activate_quest" && (ef.questId === questId || ef.quest?.id === questId)) return true;
      }
    }
  }
  return false;
}

/** 已生成区块中、对话里会发放指定任务且当前在场的实体 */
export function findQuestGivers(
  questId: string,
  chunks: Record<string, ChunkData>,
  isEntityVisible: (ent: WorldEntity) => boolean,
): QuestGiverRef[] {
  const out: QuestGiverRef[] = [];
  for (const chunk of Object.values(chunks)) {
    for (const ent of chunk.entities ?? []) {
      if (!isEntityVisible(ent)) continue;
      if (entityActivatesQuest(ent, questId)) out.push({ questId, entity: ent, chunk });
    }
  }
  return out;
}

export interface QuestFlowInput {
  story: StoryData | null;
  flags: Record<string, boolean>;
  discovered: ReadonlySet<string>;
  chunks: Record<string, ChunkData>;
  isEntityVisible: (ent: WorldEntity) => boolean;
  /** Director 是否已在神社布置好开场人物（未布置时不抢先显现第一步主线） */
  openingReady: boolean;
  /** 玩家当前所在区块（用于挑选最近的发放人） */
  playerChunk?: [number, number];
  prologue?: QuestStep[];
}

export interface QuestFlowResult {
  /** 应立即显现的任务 id（序章下一步 / 主线下一步） */
  autoDiscover: string[];
  /** 「去找某人接主线」的指引任务（始终视为已显现） */
  guideSteps: QuestStep[];
  /** 当前主线进度：下一步主线（可能尚未显现）与其所在章节 */
  nextMain: QuestStep | null;
  chapterIndex: number | null;
  mainDone: number;
  mainTotal: number;
}

export function mainQuestSteps(story: StoryData | null): QuestStep[] {
  return (story?.questChain ?? []).filter((q) => (q.track ?? "main") === "main");
}

export function computeQuestFlow(input: QuestFlowInput): QuestFlowResult {
  const { story, flags, discovered, chunks, isEntityVisible, openingReady } = input;
  const autoDiscover: string[] = [];
  const guideSteps: QuestStep[] = [];

  // 1) 序章：按顺序显现第一条未完成的步骤
  const prologue = input.prologue ?? SEED_PROLOGUE_QUESTS;
  for (let i = 0; i < prologue.length; i++) {
    const q = prologue[i];
    if (flags[q.completeFlag]) continue;
    const prevDone = i === 0 || Boolean(flags[prologue[i - 1].completeFlag]);
    if (prevDone && !discovered.has(q.id)) autoDiscover.push(q.id);
    break;
  }

  // 2) Agent 主线
  const mains = mainQuestSteps(story);
  const mainDone = mains.filter((q) => flags[q.completeFlag]).length;
  const idx = mains.findIndex((q) => !flags[q.completeFlag]);
  const nextMain = idx >= 0 ? mains[idx] : null;
  if (nextMain && !discovered.has(nextMain.id)) {
    const prevDone = idx === 0 || Boolean(flags[mains[idx - 1].completeFlag]);
    const givers = findQuestGivers(nextMain.id, chunks, isEntityVisible);
    if (givers.length > 0) {
      const [pcx, pcy] = input.playerChunk ?? [0, 0];
      givers.sort((a, b) =>
        (Math.abs(a.chunk.cx - pcx) + Math.abs(a.chunk.cy - pcy)) - (Math.abs(b.chunk.cx - pcx) + Math.abs(b.chunk.cy - pcy)));
      const g = givers[0];
      guideSteps.push({
        id: `${GUIDE_QUEST_PREFIX}${nextMain.id}`,
        chapterIndex: nextMain.chapterIndex,
        track: "main",
        group: nextMain.group,
        title: `与「${g.entity.name}」交谈`,
        description: `${g.entity.name}似乎知道些什么——主线的下一步就在 TA 那里。`,
        targetChunk: [g.chunk.cx, g.chunk.cy],
        targetEntityId: g.entity.id,
        targetName: g.entity.name,
        completeFlag: `__guide_${nextMain.id}`,
        hint: "靠近后按 E 交谈。",
      });
    } else if (prevDone && (idx > 0 || openingReady)) {
      autoDiscover.push(nextMain.id);
    }
  }

  return {
    autoDiscover,
    guideSteps,
    nextMain,
    chapterIndex: nextMain ? nextMain.chapterIndex : (mains.length > 0 ? mains[mains.length - 1].chapterIndex : null),
    mainDone,
    mainTotal: mains.length,
  };
}
