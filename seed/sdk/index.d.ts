// Auto-generated SDK type declarations for World Repository
export type BiomeId = "plains" | "shrine_grounds" | "forest" | "magic_forest" | "bamboo_forest" | "lake" | "village" | "mansion_grounds" | "mountain" | "flower_field" | "netherworld" | "snowfield" | "underground";
export type PrefabId = "torii" | "shrine_hall" | "offering_box" | "house_village" | "house_small" | "market_stall" | "well" | "big_tree" | "boulder" | "mansion_gate" | "stone_stairs" | "pagoda_lantern";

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
