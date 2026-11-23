/**
 * 固定开场：起始博丽神社 (0,0) 的预设地形与建筑。
 *
 * 严格遵循 seed/SEED_SCOPE.md 第 2 节：
 * - 预设起始神社的地形与建筑固定保留，Agent 不得改写这些预设内容。
 * - 种子不预置引导 NPC、引导对白、教学流程、任务或奖励（entities 恒为空数组 []）；
 *   Agent 可按需在神社内新增 NPC、事件、道具及交互。
 */

import { CHUNK_SIZE, ChunkData, Placement } from "./types";

export const SHRINE_ORIGIN_START_TILE: [number, number] = [7, 9];

/** 构建固定开场的博丽神社 (0,0) 区块（零预置实体、零任务、零引导） */
export function createFixedShrineOriginChunk(): ChunkData {
  const ground: string[] = new Array(CHUNK_SIZE * CHUNK_SIZE).fill("grass");
  const overlay: (string | null)[] = new Array(CHUNK_SIZE * CHUNK_SIZE).fill(null);

  const setG = (x: number, y: number, id: string) => {
    if (x >= 0 && x < CHUNK_SIZE && y >= 0 && y < CHUNK_SIZE) ground[y * CHUNK_SIZE + x] = id;
  };
  const setO = (x: number, y: number, id: string | null) => {
    if (x >= 0 && x < CHUNK_SIZE && y >= 0 && y < CHUNK_SIZE) overlay[y * CHUNK_SIZE + x] = id;
  };

  // 四周深色草丛与草甸斑块
  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let x = 0; x < CHUNK_SIZE; x++) {
      const d = Math.hypot(x - 7.5, y - 7);
      if (d > 6.5) setG(x, y, (x + y) % 3 === 0 ? "meadow" : "grass_lush");
      else if (d > 4.2) setG(x, y, "grass");
      else setG(x, y, "gravel");
    }
  }
  // 神社碎石主庭院 (x:3..12, y:2..11)
  for (let y = 2; y <= 11; y++) {
    for (let x = 3; x <= 12; x++) setG(x, y, "gravel");
  }
  // 南北石板参道 + 东西石板小径
  for (let y = 0; y < CHUNK_SIZE; y++) {
    setG(7, y, "path_stone");
    setG(8, y, "path_stone");
  }
  for (let x = 0; x < CHUNK_SIZE; x++) {
    setG(x, 8, "path_stone");
  }
  // 东侧小池塘
  setG(13, 4, "water_shallow");
  setG(14, 4, "water_shallow");
  setG(13, 5, "water_deep");
  setG(14, 5, "water_shallow");
  setO(13, 4, "lily_pad");

  const structures: Placement[] = [
    { prefab: "shrine_hall", x: 5, y: 2 },
    { prefab: "offering_box", x: 7, y: 5 },
    { prefab: "torii", x: 6, y: 12 },
    { prefab: "well", x: 3, y: 5 },
    { prefab: "big_tree", x: 11, y: 2 },
  ];

  // 石灯笼、告示牌、地藏、樱树/松树、花丛
  setO(5, 7, "stone_lantern");
  setO(10, 7, "stone_lantern");
  setO(5, 10, "stone_lantern");
  setO(10, 10, "stone_lantern");
  setO(5, 14, "stone_lantern");
  setO(10, 14, "stone_lantern");
  setO(9, 9, "sign");
  setO(3, 9, "jizo");
  for (const [tx, ty] of [[1, 1], [2, 3], [14, 1], [1, 12], [2, 14], [13, 12], [14, 14]]) {
    setO(tx, ty, (tx + ty) % 2 === 0 ? "tree_sakura" : "tree_pine");
  }
  for (const [fx, fy] of [[4, 3], [4, 11], [11, 6], [12, 10], [2, 6], [13, 7]]) {
    setO(fx, fy, (fx + fy) % 2 === 0 ? "flowers_white" : "flowers_red");
  }
  setO(12, 4, "reeds");
  setO(1, 5, "rock");

  return {
    cx: 0,
    cy: 0,
    biome: "shrine_grounds",
    region: "hakurei_shrine",
    title: "博丽神社·境内",
    ground,
    overlay,
    structures,
    entities: [],
    notes: "固定开场起始神社。",
    origin: "seed",
  };
}

/** 校验 (0,0) 区块是否保持固定开场神社的预设地形、装饰与建筑未被改写 */
export function diffFixedShrineTerrain(candidate: ChunkData): string | null {
  const fixed = createFixedShrineOriginChunk();
  if (candidate.ground.length !== fixed.ground.length) {
    return "起始神社 (0,0) 的预设地面地形不可改写";
  }
  for (let i = 0; i < fixed.ground.length; i++) {
    if (candidate.ground[i] !== fixed.ground[i]) {
      const x = i % CHUNK_SIZE;
      const y = Math.floor(i / CHUNK_SIZE);
      return `起始神社 (0,0) 预设地面 (${x},${y}) 不可改写（应为 ${fixed.ground[i]}，实际为 ${candidate.ground[i]}）`;
    }
  }
  for (let i = 0; i < fixed.overlay.length; i++) {
    if (candidate.overlay[i] !== fixed.overlay[i]) {
      const x = i % CHUNK_SIZE;
      const y = Math.floor(i / CHUNK_SIZE);
      return `起始神社 (0,0) 预设景物 (${x},${y}) 不可改写（应为 ${fixed.overlay[i] ?? "空"}，实际为 ${candidate.overlay[i] ?? "空"}）`;
    }
  }
  const norm = (list: Placement[]) =>
    list.map((s) => `${s.prefab}@${s.x},${s.y}`).sort().join("|");
  if (norm(candidate.structures) !== norm(fixed.structures)) {
    return "起始神社 (0,0) 的预设建筑布局不可改写（允许新增 entities，不可修改 structures）";
  }
  return null;
}
