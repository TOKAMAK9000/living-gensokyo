/**
 * 固定开场：博丽神社起始片区（以神社南北中轴左右对称的 T 形四块）。
 *   (-1,0) 西翼·红叶擂台 ── (0,0) 境内 ── (1,0) 东翼·灵泉试炼坛
 *                            (0,1) 南参道与千本鸟居
 * 北面（拜殿后的裏参道）整片留给 Agent 生长世界。
 * 片区地形、景物与建筑固定保留；Agent 可追加实体，并负责片区之外的世界与异变主线。
 */

import { CHUNK_SIZE, ChunkData, CustomAssetDef, EncounterDef, Placement, chunkKey } from "./types";
import {
  createFixedEastSpringChunk,
  createFixedShrineOriginChunk,
  createFixedShrineOriginEntities,
  createFixedSouthApproachChunk,
  createFixedWestAutumnChunk,
} from "./seedChunks";
import { createSeedStarterAssets } from "./seedAssets";
import { createSeedBarrierTrialEncounter } from "./seedEncounter";

export {
  createFixedShrineOriginChunk, createFixedSouthApproachChunk, createFixedEastSpringChunk, createFixedWestAutumnChunk,
  createFixedShrineOriginEntities,
};
export { createSeedStarterAssets } from "./seedAssets";
export { createSeedBarrierTrialEncounter, SEED_BARRIER_TRIAL_ENCOUNTER_ID } from "./seedEncounter";

export const SHRINE_ORIGIN_START_TILE: [number, number] = [7, 9];

/** 博丽神社固定起始片区的四块 16×16 区块坐标键（T 形：境内 + 南参道 + 东西两翼） */
export const SEED_STARTER_CHUNK_KEYS = new Set<string>(["0,0", "0,1", "1,0", "-1,0"]);

export function isSeedStarterChunk(cx: number, cy: number): boolean {
  return SEED_STARTER_CHUNK_KEYS.has(chunkKey(cx, cy));
}

export function isSeedEntityId(id: string | undefined): boolean {
  return typeof id === "string" && id.startsWith("seed_");
}

/** 判断起始神社 (0,0) 是否已有 Agent 布置的开场人物/事件（排除种子自带的 seed_* 风物） */
export function hasAgentOriginEntities(originChunk: ChunkData | undefined): boolean {
  if (!originChunk || !Array.isArray(originChunk.entities)) return false;
  return originChunk.entities.some((ent) => !isSeedEntityId(ent.id));
}

/** 判断世界是否已有至少一个由 Agent 生成的非 (0,0) 外围区块 */
export function hasAgentGeneratedOuterChunk(chunks: Record<string, ChunkData> | undefined): boolean {
  if (!chunks) return false;
  for (const [k, ch] of Object.entries(chunks)) {
    if (k === "0,0") continue;
    if (ch && ch.origin !== "seed") return true;
  }
  return false;
}

export interface SeedStarterBundle {
  chunks: Record<string, ChunkData>;
  assets: Record<string, CustomAssetDef>;
  encounters: Record<string, EncounterDef>;
}

/** 构建完整的博丽神社起始片区可玩开场包（4 区块 + 像素素材 + 1 场 4 符卡试炼战） */
export function createSeedStarterBundle(): SeedStarterBundle {
  const origin = createFixedShrineOriginChunk();
  const south = createFixedSouthApproachChunk();
  const east = createFixedEastSpringChunk();
  const west = createFixedWestAutumnChunk();
  const assetsList = createSeedStarterAssets();
  const trialEncounter = createSeedBarrierTrialEncounter();

  const assets: Record<string, CustomAssetDef> = {};
  for (const a of assetsList) assets[a.id] = a;

  return {
    chunks: {
      "0,0": origin,
      "0,1": south,
      "1,0": east,
      "-1,0": west,
    },
    assets,
    encounters: {
      [trialEncounter.id]: trialEncounter,
    },
  };
}

/** 按坐标取得固定起始片区基准区块（(0,0) / (0,1) / (1,0) / (-1,0)），其他坐标返回 null */
export function createFixedStarterChunkByCoords(cx: number, cy: number): ChunkData | null {
  if (cx === 0 && cy === 0) return createFixedShrineOriginChunk();
  if (cx === 0 && cy === 1) return createFixedSouthApproachChunk();
  if (cx === 1 && cy === 0) return createFixedEastSpringChunk();
  if (cx === -1 && cy === 0) return createFixedWestAutumnChunk();
  return null;
}

/** 校验起始片区区块是否保持固定预设地形、景物与建筑未被改写 */
export function diffFixedShrineTerrain(candidate: ChunkData): string | null {
  const fixed = createFixedStarterChunkByCoords(candidate.cx, candidate.cy);
  if (!fixed) return null;
  const label = `起始片区 (${candidate.cx},${candidate.cy})`;
  if (candidate.ground.length !== fixed.ground.length) {
    return `${label} 的预设地面地形不可改写`;
  }
  for (let i = 0; i < fixed.ground.length; i++) {
    if (candidate.ground[i] !== fixed.ground[i]) {
      const x = i % CHUNK_SIZE;
      const y = Math.floor(i / CHUNK_SIZE);
      return `${label} 预设地面 (${x},${y}) 不可改写（应为 ${fixed.ground[i]}，实际为 ${candidate.ground[i]}）`;
    }
  }
  for (let i = 0; i < fixed.overlay.length; i++) {
    if (candidate.overlay[i] !== fixed.overlay[i]) {
      const x = i % CHUNK_SIZE;
      const y = Math.floor(i / CHUNK_SIZE);
      return `${label} 预设景物 (${x},${y}) 不可改写（应为 ${fixed.overlay[i] ?? "空"}，实际为 ${candidate.overlay[i] ?? "空"}）`;
    }
  }
  const norm = (list: Placement[]) =>
    list.map((s) => `${s.prefab}@${s.x},${s.y}`).sort().join("|");
  if (norm(candidate.structures) !== norm(fixed.structures)) {
    return `${label} 的预设建筑布局不可改写（允许新增 entities，不可修改 structures）`;
  }
  return null;
}
