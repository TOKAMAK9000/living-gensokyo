/**
 * 任务 / 人物约定 / 地图实体 / 对话节点的统一联动解析器（前后端共用）。
 *
 * 解决的核心问题：
 * 1. Director 编写 `bible/story.ts` 时外围区块尚未生成，往往只填 `targetRegion` 与 `completeFlag` 而没有 `targetEntityId`；
 *    随后 Builder 生成区块并在某个实体的对话中设置了该 `completeFlag`。
 *    本模块自动通过 `targetEntityId` → `completeFlag` → `targetName` 把任务精准吸附到真实实体坐标，
 *    使小地图、大地图、任务追踪卡与主画布高亮标牌永远指向同一个活生生的目标！
 * 2. 将 `CastRelocation`（NPC 约定前往别处）转为一等可追踪目标，NPC 落地后自动吸附到其真实区块与格坐标。
 * 3. 统一解析数字下标或语义化 `node.id` 的对话跳转。
 */

import {
  CastRelocation,
  ChunkData,
  DialogueNode,
  QuestStep,
  RegionsData,
  WorldEntity,
  chunkKey,
} from "./types";

export function isEntityLive(
  ent: WorldEntity,
  flags: Record<string, boolean>,
  departedEntitySet?: Set<string>,
): boolean {
  if (departedEntitySet?.has(ent.id)) return false;
  if (ent.disappearIfFlag && flags[ent.disappearIfFlag]) return false;
  if (ent.appearIfFlag && !flags[ent.appearIfFlag]) return false;
  return true;
}

/** 判断某实体是否能触发指定任务的 completeFlag 或 advanceQuest */
export function entityCanFulfillQuest(ent: WorldEntity, quest: QuestStep): boolean {
  if (quest.targetEntityId && ent.id === quest.targetEntityId) return true;
  if (ent.completedIfFlag && ent.completedIfFlag === quest.completeFlag) return true;
  if (ent.combat?.defeatFlag && ent.combat.defeatFlag === quest.completeFlag) return true;
  const checkEffects = (effects?: import("./types").WorldEffect[]): boolean => {
    for (const ef of effects ?? []) {
      if (ef.type === "set_flag" && ef.flag === quest.completeFlag) return true;
      if (ef.type === "complete_quest" && ef.questId === quest.id) return true;
      if (ef.type === "start_battle" && ef.victoryFlag === quest.completeFlag) return true;
    }
    return false;
  };
  for (const node of ent.dialogue ?? []) {
    if (node.setFlag === quest.completeFlag) return true;
    if (checkEffects(node.effects)) return true;
    for (const ch of node.choices ?? []) {
      if (ch.setFlag === quest.completeFlag) return true;
      if (ch.advanceQuest && ch.advanceQuest === quest.id) return true;
      if (checkEffects(ch.effects)) return true;
    }
  }
  return false;
}

/** 解析对话节点跳转目标（支持数字下标或语义化 node.id；无效或显式结束返回 -1） */
export function resolveDialogueNodeIndex(
  dialogue: DialogueNode[],
  nextNode: number | string | null | undefined,
): number {
  if (nextNode === undefined || nextNode === null) return -1;
  if (typeof nextNode === "number") {
    return Number.isInteger(nextNode) && nextNode >= 0 && nextNode < dialogue.length ? nextNode : -1;
  }
  if (typeof nextNode === "string") {
    const trimmed = nextNode.trim();
    if (!trimmed) return -1;
    const low = trimmed.toLowerCase();
    if (low === "end" || low === "__end__") return -1;
    const byId = dialogue.findIndex((n) => n.id === trimmed);
    if (byId >= 0) return byId;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n >= 0 && n < dialogue.length ? n : -1;
    }
  }
  return -1;
}

/**
 * 解析无选项对话节点（按「继续」时）的下一个节点下标；返回 -1 表示本段对话自然结束。
 *
 * 核心保证：
 * 1. 若当前节点显式声明了 `node.nextNode`：null/"end" 结束，id/下标直接跳转；
 * 2. 若省略 `node.nextNode` 且 `currentIndex + 1` 是前置多分支节点的另一个“同级兄弟分支入口”，
 *    **绝不穿透进入未选中的兄弟分支**！而是跳过整个同级分支组，合流到后续公共节点（若存在）或自然结束。
 */
export function resolveNextDialogueNodeIndex(
  dialogue: DialogueNode[],
  currentIndex: number,
): number {
  if (currentIndex < 0 || currentIndex >= dialogue.length) return -1;
  const cur = dialogue[currentIndex];
  if (!cur) return -1;

  // 1) 显式 node.nextNode 优先
  if (cur.nextNode !== undefined) {
    if (cur.nextNode === null) return -1;
    if (typeof cur.nextNode === "string") {
      const low = cur.nextNode.trim().toLowerCase();
      if (!low || low === "end" || low === "__end__") return -1;
    }
    return resolveDialogueNodeIndex(dialogue, cur.nextNode);
  }

  const nextIdx = currentIndex + 1;
  if (nextIdx >= dialogue.length) return -1;

  // 2) 查找最近的前置多分支父节点，判断 nextIdx 是否为另一个兄弟分支入口
  let matchingGroupTargets: number[] | null = null;
  for (let p = currentIndex - 1; p >= 0; p--) {
    const parent = dialogue[p];
    const chs = parent?.choices;
    if (!chs || chs.length < 2) continue;
    const targetSet = new Set<number>();
    for (const ch of chs) {
      if (ch.nextNode === undefined) continue;
      const t = resolveDialogueNodeIndex(dialogue, ch.nextNode);
      if (t > p) targetSet.add(t);
    }
    if (targetSet.size < 2) continue;
    const sortedTargets = Array.from(targetSet).sort((a, b) => a - b);
    const firstTarget = sortedTargets[0];
    const lastTarget = sortedTargets[sortedTargets.length - 1];
    if (currentIndex >= firstTarget && currentIndex < lastTarget && targetSet.has(nextIdx)) {
      matchingGroupTargets = sortedTargets;
      break;
    }
  }

  if (!matchingGroupTargets) {
    return nextIdx;
  }

  // 3) nextIdx 是兄弟分支入口：禁止穿透！判断整个分支组结束后是合流还是终结
  const lastSiblingIdx = matchingGroupTargets[matchingGroupTargets.length - 1];
  const lastSibling = dialogue[lastSiblingIdx];
  if (lastSibling?.nextNode !== undefined) {
    if (lastSibling.nextNode === null) return -1;
    if (typeof lastSibling.nextNode === "string") {
      const low = lastSibling.nextNode.trim().toLowerCase();
      if (!low || low === "end" || low === "__end__") return -1;
    }
    return resolveDialogueNodeIndex(dialogue, lastSibling.nextNode);
  }
  if (lastSibling?.choices && lastSibling.choices.length > 0) {
    // 若末分支本身就是合流抉择节点（如 rumia_start -> [rumia_waystone, rumia_last_word]），
    // 且当前节点正是其紧邻前置说明，跳往该合流节点
    if (lastSiblingIdx === nextIdx && matchingGroupTargets.length === 2) {
      return lastSiblingIdx;
    }
    const mergeTargets = new Set<number>();
    for (const ch of lastSibling.choices) {
      if (ch.nextNode === undefined) continue;
      const t = resolveDialogueNodeIndex(dialogue, ch.nextNode);
      if (t > lastSiblingIdx) mergeTargets.add(t);
    }
    return mergeTargets.size === 1 ? Array.from(mergeTargets)[0] : -1;
  }

  const afterLast = lastSiblingIdx + 1;
  if (afterLast >= dialogue.length) return -1;

  // 若 afterLast 本身也是更外层多分支的兄弟入口，不穿透过去
  for (let p = matchingGroupTargets[0] - 1; p >= 0; p--) {
    const parent = dialogue[p];
    const chs = parent?.choices;
    if (!chs || chs.length < 2) continue;
    const ts = new Set<number>();
    for (const ch of chs) {
      if (ch.nextNode === undefined) continue;
      const t = resolveDialogueNodeIndex(dialogue, ch.nextNode);
      if (t > p) ts.add(t);
    }
    if (ts.size >= 2 && ts.has(afterLast) && afterLast > Math.min(...ts)) {
      return -1;
    }
  }

  const afterNode = dialogue[afterLast];
  const allSingleNodeSiblings = matchingGroupTargets.every(
    (t, i) => i === 0 || t - matchingGroupTargets[i - 1] === 1,
  );
  const lastId = (lastSibling?.id ?? "").trim();
  const afterId = (afterNode?.id ?? "").trim();
  const looksLikeLastSiblingContinuation =
    Boolean(lastId && afterId) &&
    (afterId === `${lastId}2` || afterId === `${lastId}_2` || afterId.startsWith(`${lastId}_cont`));

  if (afterNode?.choices && afterNode.choices.length > 0) {
    return afterLast;
  }
  if (allSingleNodeSiblings && !looksLikeLastSiblingContinuation) {
    return afterLast;
  }
  return -1;
}

export interface ResolvedQuestTarget {
  chunk: [number, number];
  tile: [number, number];
  entity?: WorldEntity;
  chunkLoaded: boolean;
  resolvedBy: "entity_id" | "complete_flag" | "name" | "region_center" | "chunk_fallback";
  /** true 表示尚未定位到具体在场实体，仅呈现区域级大致方位 */
  isRegionOnly: boolean;
  displayTargetName: string;
}

/** 仅当目标所在区块已实际生成加载时，才允许在 HUD/小地图上作为可前往的导航目标展示 */
export function isQuestTargetNavigable(resolved: ResolvedQuestTarget | null | undefined): boolean {
  return Boolean(resolved && resolved.chunkLoaded);
}

/**
 * 统一解析某条任务/约定步骤的真实空间目标：
 * 1) 优先定位 targetEntityId 对应的在场实体；
 * 2) 其次自动搜索能触发 completeFlag / advanceQuest 的在场实体（跨区块也能精准吸附）；
 * 3) 再次按 targetName 在目标区块/区域内匹配在场实体；
 * 4) 最后回落到 targetChunk 或 targetRegion 中心（标记 isRegionOnly）。
 */
export function resolveQuestTarget(
  quest: QuestStep,
  chunks: Record<string, ChunkData>,
  regions: RegionsData | null,
  flags: Record<string, boolean>,
  departedEntitySet?: Set<string>,
): ResolvedQuestTarget {
  const reg = quest.targetRegion
    ? regions?.regions.find((r) => r.id === quest.targetRegion)
    : undefined;
  const fallbackChunk: [number, number] =
    Array.isArray(quest.targetChunk) && quest.targetChunk.length === 2
      ? quest.targetChunk
      : reg
        ? [Math.round(reg.center[0]), Math.round(reg.center[1])]
        : [0, 0];

  const allChunks = Object.values(chunks);
  const targetChunkObj = chunks[chunkKey(fallbackChunk[0], fallbackChunk[1])];
  const orderedChunks: ChunkData[] = [];
  const seen = new Set<string>();
  const pushChunk = (c?: ChunkData) => {
    if (!c) return;
    const k = chunkKey(c.cx, c.cy);
    if (seen.has(k)) return;
    seen.add(k);
    orderedChunks.push(c);
  };
  pushChunk(targetChunkObj);
  if (quest.targetRegion) {
    for (const c of allChunks) if (c.region === quest.targetRegion) pushChunk(c);
  }
  for (const c of allChunks) pushChunk(c);

  const liveOf = (c: ChunkData) => (c.entities ?? []).filter((e) => isEntityLive(e, flags, departedEntitySet));

  // 1) targetEntityId 精确匹配
  if (quest.targetEntityId) {
    for (const c of orderedChunks) {
      const hit = liveOf(c).find((e) => e.id === quest.targetEntityId);
      if (hit) {
        return {
          chunk: [c.cx, c.cy],
          tile: [hit.x, hit.y],
          entity: hit,
          chunkLoaded: true,
          resolvedBy: "entity_id",
          isRegionOnly: false,
          displayTargetName: hit.name,
        };
      }
    }
  }

  // 2) 通过 completeFlag / advanceQuest 自动联动匹配在场实体
  for (const c of orderedChunks) {
    const hit = liveOf(c).find((e) => entityCanFulfillQuest(e, quest));
    if (hit) {
      return {
        chunk: [c.cx, c.cy],
        tile: [hit.x, hit.y],
        entity: hit,
        chunkLoaded: true,
        resolvedBy: "complete_flag",
        isRegionOnly: false,
        displayTargetName: hit.name,
      };
    }
  }

  // 3) 同区块/同区域内按名称匹配在场实体
  const localAndRegion = orderedChunks.filter(
    (c) => (c.cx === fallbackChunk[0] && c.cy === fallbackChunk[1]) || (quest.targetRegion && c.region === quest.targetRegion),
  );
  for (const c of localAndRegion) {
    const hit = liveOf(c).find((e) => e.name === quest.targetName || (e.actorId && e.actorId === quest.targetName));
    if (hit) {
      return {
        chunk: [c.cx, c.cy],
        tile: [hit.x, hit.y],
        entity: hit,
        chunkLoaded: true,
        resolvedBy: "name",
        isRegionOnly: false,
        displayTargetName: hit.name,
      };
    }
  }

  const chunkLoaded = Boolean(targetChunkObj);
  return {
    chunk: fallbackChunk,
    tile: quest.targetTile ?? [8, 8],
    chunkLoaded,
    resolvedBy: reg ? "region_center" : "chunk_fallback",
    isRegionOnly: !chunkLoaded || !quest.targetTile,
    displayTargetName: quest.targetName || reg?.name || `(${fallbackChunk[0]},${fallbackChunk[1]})`,
  };
}

/** 将尚未碰面的 NPC 迁徙约定转为可追踪的约定步骤（支持小地图、大地图、任务卡与主画布联动） */
export function relocationToQuestStep(
  reloc: CastRelocation,
  regions: RegionsData | null,
): QuestStep {
  const reg = reloc.targetRegion ? regions?.regions.find((r) => r.id === reloc.targetRegion) : undefined;
  const placeName = reg?.name ?? `区块 (${reloc.targetChunk[0]},${reloc.targetChunk[1]})`;
  const targetChunk: [number, number] = reloc.placedChunk ?? reloc.targetChunk;
  const arrived = reloc.status === "placed";
  return {
    id: `rendezvous_${reloc.actorId}`,
    chapterIndex: 0,
    track: "side",
    group: "人物约定",
    title: `赴约：寻找${reloc.name}`,
    description: reloc.arrivalNote || `${reloc.name} 动身前往了「${placeName}」，约定在那里汇合。`,
    targetRegion: reloc.targetRegion,
    targetChunk,
    ...(reloc.placedTile ? { targetTile: reloc.placedTile } : {}),
    ...(reloc.placedEntityId ? { targetEntityId: reloc.placedEntityId } : {}),
    targetName: reloc.name,
    completeFlag: `__reloc_met_${reloc.id}`,
    sourceNpcId: reloc.departedEntityId ?? reloc.actorId,
    sourceNpcName: reloc.name,
    discoveredVia: "rendezvous",
    hint: arrived
      ? `${reloc.name} 已在「${placeName}」(${targetChunk[0]},${targetChunk[1]}) 等候`
      : `${reloc.name} 正前往「${placeName}」(${targetChunk[0]},${targetChunk[1]})`,
  };
}
