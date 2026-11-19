/**
 * 从 shared/catalog/* 自动生成给 Agent 看的参考文档（seed/sdk/index.d.ts 与 seed/sdk/tiles.md）。
 * 践行“唯一数据源”原则：加新地块/新预制件/新群系后只需运行 `npm run gen:docs`。
 */

import fs from "node:fs";
import path from "node:path";
import { TILES } from "../shared/catalog/tiles";
import { PREFABS } from "../shared/catalog/prefabs";
import { BIOMES } from "../shared/catalog/biomes";

const root = process.cwd();
const sdkDir = path.join(root, "seed", "sdk");
fs.mkdirSync(sdkDir, { recursive: true });

const groundRows = TILES.filter((t) => t.layer === "ground")
  .map((t) => `| \`${t.char}\` | \`${t.id}\` | ${t.name} | ${t.passable ? "可通行" : "**阻挡**"} | ${t.tags.join(", ")} |`)
  .join("\n");

const overlayRows = TILES.filter((t) => t.layer === "overlay")
  .map((t) => `| \`${t.char}\` | \`${t.id}\` | ${t.name} | ${t.passable ? "可踩" : "**阻挡**"} | ${t.tall ? "高(16×32)" : "16×16"} |`)
  .join("\n");

const prefabRows = PREFABS
  .map((p) => `| \`${p.id}\` | ${p.name} | ${p.w}×${p.h} | \`${p.collision.join(" / ")}\` | ${p.hint} |`)
  .join("\n");

const biomeRows = BIOMES
  .map((b) => `| \`${b.id}\` | ${b.name} | ${b.description} | 主地面: ${b.ground.map((g) => g[0]).join("/")}, 道路: \`${b.path}\` |`)
  .join("\n");

const md = `# @gensokyo/sdk 速查表（由 tools/gen-sdk-docs.ts 自动生成）

## 1. 地面层（ground，每格必选，16×16 字符串）
| 默认字符 | id | 名称 | 通行 | 标签 |
|---|---|---|---|---|
${groundRows}

## 2. 装饰层（overlay，\`. \` 表示空，16×16 字符串）
| 默认字符 | id | 名称 | 通行 | 尺寸 |
|---|---|---|---|---|
${overlayRows}

## 3. 建筑与地标预制件（structures）
\`{ prefab: "<id>", at: [x, y] }\`，其中 \`[x, y]\` 是占地左上角（0..15），碰撞里的 \`.\` 代表可通行入口。
| id | 名称 | 占地(宽×高) | 碰撞掩码 | 放置建议 |
|---|---|---|---|---|
${prefabRows}

## 4. 生态群系（biome）
| id | 名称 | 描述 | 推荐搭配 |
|---|---|---|---|
${biomeRows}

## 5. 反“超平坦”硬性校验规则（\`gsk check\` 强制执行）
1. **地面丰富度**：一个 16×16 区块至少使用 **2 种以上**地面，且单一地面占比不得超过 235/256（建议用蜿蜒小路 + 草丛斑块 + 水岸打破单调）。
2. **装饰层次**：\`overlay\` 非空装饰 + \`structures\` 折算值 ≥ 8（建议 18~45 个装饰格 + 1~2 座预制件建筑或地标）。
3. **接缝对齐**：与已生成的相邻区块在接触边上必须有 **≥2 格对齐的可通行口**（优先把道路对齐）。
4. **世界生长活性**：四条边中至少 **2 条边**留有 ≥2 格出口，且内部道路连通、不被河流或树墙彻底截断（跨河请铺木桥 \`H\`）。
`;

fs.writeFileSync(path.join(sdkDir, "tiles.md"), md, "utf8");

const dts = `// Auto-generated SDK type declarations for World Repository
export type BiomeId = ${BIOMES.map((b) => `"${b.id}"`).join(" | ")};
export type PrefabId = ${PREFABS.map((p) => `"${p.id}"`).join(" | ")};

export interface ChunkDefinition {
  biome: BiomeId;
  title?: string;
  /** 可选自定义字符映射；不填则直接使用 sdk/tiles.md 中的默认字符 */
  legend?: Record<string, string>;
  /** 16 行，每行 16 个字符 */
  ground: string[];
  /** 16 行，每行 16 个字符，'.' 表示空 */
  overlay?: string[];
  structures?: { prefab: PrefabId; at: [number, number] }[];
  notes?: string;
}

export function defineChunk(def: ChunkDefinition): ChunkDefinition;

export interface RegionDefinition {
  id: string;
  name: string;
  biome: BiomeId;
  center: [number, number];
  radius: number;
  description: string;
  landmarks?: string[];
  chapter?: number;
}

export interface RegionsConfig {
  start: { chunk: [number, number]; tile: [number, number] };
  regions: RegionDefinition[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export function defineRegions(cfg: RegionsConfig): RegionsConfig;

export interface StoryConfig {
  gameId: string;
  title: string;
  premise: string;
  adaptation: string[];
  chapters: {
    id: string;
    title: string;
    regions: string[];
    summary: string;
    objectives: string[];
    minutes: number;
  }[];
}

export function defineStory(cfg: StoryConfig): StoryConfig;
`;

fs.writeFileSync(path.join(sdkDir, "index.d.ts"), dts, "utf8");
console.log("Generated seed/sdk/tiles.md and seed/sdk/index.d.ts");
