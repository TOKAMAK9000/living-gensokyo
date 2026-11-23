// Auto-generated SDK type declarations for World Repository
export type BiomeId = "plains" | "shrine_grounds" | "forest" | "magic_forest" | "bamboo_forest" | "lake" | "village" | "mansion_grounds" | "mountain" | "flower_field" | "netherworld" | "snowfield" | "underground";
export type PrefabId = "torii" | "shrine_hall" | "offering_box" | "house_village" | "house_small" | "market_stall" | "well" | "big_tree" | "boulder" | "mansion_gate" | "stone_stairs" | "pagoda_lantern" | "scarlet_tower" | "garden_fountain" | "lake_pavilion" | "witch_cottage" | "suzunaan_shop" | "dragon_statue" | "torii_corridor" | "bamboo_arch" | "ice_shrine_crystal";

export type ElementType = "灵" | "魔" | "自然" | "冰" | "炎";

export interface ItemDef {
  id: string;
  name: string;
  kind: "clue_item" | "charm" | "material" | "key_item";
  element?: ElementType;
  power?: number;
  desc: string;
}

export interface ClueDef {
  id: string;
  title: string;
  region: string;
  summary: string;
}

export type DynamicPanelId = string;
export type MechanicId = string;

export type OverworldEnemyPattern = "aimed" | "ring" | "spread" | "spiral" | "dash";

export interface OverworldEnemyCombatDef {
  hp: number;
  speed: number;
  aggroRadius: number;
  patrolRadius: number;
  pattern: OverworldEnemyPattern;
  fireIntervalMs: number;
  bulletSpeed: number;
  bulletColor: string;
  damage: number;
  defeatFlag?: string;
  dropItem?: ItemDef;
}

export type DanmakuPatternType = "ring" | "spiral" | "aimed" | "fan" | "laser" | "rain" | "burst" | "freeze";

export interface DanmakuPatternDef {
  type: DanmakuPatternType;
  count?: number;
  intervalMs?: number;
  speed?: number;
  color?: string;
  bulletShape?: "orb" | "rice" | "needle" | "star" | "amulet" | "laser";
  bulletRadius?: number;
  spreadAngle?: number;
  spinSpeed?: number;
  layers?: number;
  delayMs?: number;
}

export interface SpellCardPhaseDef {
  name?: string;
  isSpellCard: boolean;
  hp: number;
  durationSec: number;
  patterns: DanmakuPatternDef[];
  moveStyle?: "hover" | "patrol" | "figure8" | "teleport" | "chase" | "center";
  customWaveCode?: string;
}

export interface EncounterDef {
  id: string;
  bossName: string;
  bossTitle?: string;
  bossAppearance?: WorldEntity["appearance"];
  arenaTheme?: string;
  phases: SpellCardPhaseDef[];
  victoryFlag: string;
  victoryItems?: ItemDef[];
  victoryClues?: ClueDef[];
  onVictoryBanner?: string;
  origin?: "agent" | "seed";
}

export function defineEncounter(def: EncounterDef): EncounterDef;

export type WorldEffect =
  | { type: "set_flag"; flag: string; value?: boolean }
  | { type: "entity_leave"; entityId?: string; message?: string; direction?: Dir }
  | {
      type: "move_npc";
      actorId?: string;
      entityId?: string;
      name: string;
      targetRegion?: string;
      targetChunk?: [number, number];
      arrivalNote: string;
      appearance?: WorldEntity["appearance"];
    }
  | {
      type: "activate_quest";
      questId?: string;
      quest?: Omit<QuestStep, "chapterIndex"> & { chapterIndex?: number };
    }
  | { type: "complete_quest"; questId: string }
  | { type: "prioritize_destination"; regionId?: string; chunk?: [number, number]; reason?: string }
  | { type: "emit_event"; eventType: string; summary: string; data?: Record<string, unknown>; wakeDirector?: boolean }
  | { type: "give_item"; item: ItemDef }
  | { type: "add_clue"; clue: ClueDef }
  | { type: "unlock_mechanic"; mechanicId: string; panelId?: string; hint?: string }
  | { type: "banner"; text: string }
  | {
      type: "start_battle";
      encounterId?: string;
      bossName?: string;
      bossTitle?: string;
      bossAppearance?: WorldEntity["appearance"];
      victoryFlag?: string;
      phases?: SpellCardPhaseDef[];
      onVictoryBanner?: string;
    };

export interface DialogueChoice {
  label: string;
  requireFlag?: string;
  requireItem?: string;
  /** 跳转到目标对话节点（支持数组下标或节点的语义化 id） */
  nextNode?: number | string;
  /** 选中后先展示的即时回应台词（即使同时填了 nextNode 也会先展示再进入下一节点） */
  reply?: string;
  giveItem?: ItemDef;
  addClue?: ClueDef;
  setFlag?: string;
  unlockMechanic?: MechanicId;
  unlockPanel?: DynamicPanelId;
  advanceQuest?: string;
  heal?: boolean;
  /** 世界连锁反应（角色离场/前往他处、即时激活线索任务、优先预热目标区域等） */
  effects?: WorldEffect[];
}

export interface DialogueNode {
  /** 可选语义化节点 id（如 "start" / "ask_petal"），供 choice.nextNode 直接跳转 */
  id?: string;
  speaker: string;
  title?: string;
  text: string;
  /** 可选：进入/推进该节点时自动执行的标记、道具、线索与世界效果 */
  setFlag?: string;
  giveItem?: ItemDef;
  addClue?: ClueDef;
  effects?: WorldEffect[];
  choices?: DialogueChoice[];
  nextNode?: number | string | null;
}

export interface WorldEntity {
  id: string;
  /** 可选：跨区块角色规范标识（如 "marisa"），用于人物迁移追踪 */
  actorId?: string;
  kind: "npc" | "boss" | "enemy" | "clue" | "treasure" | "shrine_spot";
  name: string;
  title?: string;
  /** 区块内格坐标 0..15 */
  x: number;
  y: number;
  /** 头顶醒目标记 */
  marker: "!" | "?" | "✦" | "⚔" | "⛩";
  /** Q版像素小人或物件配色 */
  appearance: {
    sprite?: "reimu" | "marisa";
    /** 引用通过 defineAsset 自绘的角色/物件像素图 id */
    customSprite?: string;
    hair: string;
    outfit: string;
    accent: string;
    hat?: "ribbon" | "witch" | "beret" | "crown" | "maid" | "wings" | "none";
  };
  /** 可选：大地图即时动作战斗敌人的行为与弹幕参数（kind: "enemy"） */
  combat?: OverworldEnemyCombatDef;
  /** 可选：关联的垂直 STG Boss 战剧本 id（对应 encounters/<id>.encounter.ts） */
  encounterId?: string;
  /** 可选：仅当该 flag 为 true 时出现 */
  appearIfFlag?: string;
  /** 可选：当该 flag 达成后离场/消失（人物离开、物品拾走、异象散去） */
  disappearIfFlag?: string;
  completedIfFlag?: string;
  blocksPassageUntilFlag?: boolean;
  dialogue: DialogueNode[];
  afterDialogue?: string;
}

export type Dir = "n" | "s" | "w" | "e";

export interface ChunkLayoutBuilder {
  fillRect(x: number, y: number, w: number, h: number, ch: string, layer?: "ground" | "overlay"): ChunkLayoutBuilder;
  fillCircle(cx: number, cy: number, r: number, ch: string, layer?: "ground" | "overlay"): ChunkLayoutBuilder;
  road(from: Dir | [number, number], to: Dir | [number, number], ch?: string, width?: number): ChunkLayoutBuilder;
  shore(side: Dir, depth?: number, deepCh?: string, shallowCh?: string, bankCh?: string): ChunkLayoutBuilder;
  bridge(x: number, y: number, len: number, dir?: "h" | "v", ch?: string, width?: number): ChunkLayoutBuilder;
  clearing(cx: number, cy: number, r: number, ch?: string): ChunkLayoutBuilder;
  cluster(cx: number, cy: number, r: number, ch: string, count: number, seed?: number): ChunkLayoutBuilder;
  set(x: number, y: number, ch: string, layer?: "ground" | "overlay"): ChunkLayoutBuilder;
  build(): { ground: string[]; overlay: string[] };
}

export function createChunkLayout(baseGroundChar?: string): ChunkLayoutBuilder;

export interface PixelCanvasBuilder {
  fill(ch: string): PixelCanvasBuilder;
  pixel(x: number, y: number, ch: string): PixelCanvasBuilder;
  rect(x: number, y: number, w: number, h: number, ch: string): PixelCanvasBuilder;
  strokeRect(x: number, y: number, w: number, h: number, ch: string): PixelCanvasBuilder;
  circle(cx: number, cy: number, r: number, ch: string): PixelCanvasBuilder;
  line(x0: number, y0: number, x1: number, y1: number, ch: string): PixelCanvasBuilder;
  mirrorX(): PixelCanvasBuilder;
  build(): string[];
}

export function createPixelCanvas(width: number, height: number, fillChar?: string): PixelCanvasBuilder;

export interface CustomAssetDef {
  id: string;
  kind: "prefab" | "sprite" | "tile";
  name: string;
  width: number;
  height: number;
  /** 单字符 -> #RGB/#RRGGBB/#RRGGBBAA 颜色，'.' 与 ' ' 固定透明 */
  palette: Record<string, string>;
  /** 长度为 height 的字符串数组，每行长度为 width */
  pixels: string[];
  /** kind === "prefab" 时的占地格数与碰撞掩码 */
  w?: number;
  h?: number;
  overhang?: number;
  collision?: string[];
  origin?: "agent" | "seed";
}

export function defineAsset(def: CustomAssetDef): CustomAssetDef;

export interface ChunkDefinition {
  biome: BiomeId;
  title?: string;
  /** 可选自定义字符映射；不填则直接使用 sdk/tiles.md 中的默认字符 */
  legend?: Record<string, string>;
  /** 16 行，每行 16 个字符 */
  ground: string[];
  /** 16 行，每行 16 个字符，'.' 表示空 */
  overlay?: string[];
  structures?: { prefab: PrefabId | (string & {}); at: [number, number] }[];
  entities?: WorldEntity[];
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

export interface QuestStep {
  id: string;
  chapterIndex: number;
  title: string;
  description: string;
  /** 任务线类别：main 主线 / side 支线 / rumor 传闻（默认 main） */
  track?: "main" | "side" | "rumor";
  /** 可选：所属剧情线或篇章名（多线并行归类） */
  group?: string;
  /** 可选：渐进解锁条件——达到该 flag 后才对玩家显现 */
  unlockIfFlag?: string;
  /** 可选：满足任一 flag 即对玩家显现 */
  unlockIfAnyFlag?: string[];
  /** 可选：区域级目标 id（参照 map/regions.ts；远方未生成区域可只填 targetRegion） */
  targetRegion?: string;
  targetChunk?: [number, number];
  targetTile?: [number, number];
  targetEntityId?: string;
  targetName: string;
  completeFlag: string;
  /** 可选：设为 true 时，玩家踏入目标区块或目标区域即自动完成该抵达步骤 */
  autoCompleteOnEnter?: boolean;
  sourceNpcId?: string;
  sourceNpcName?: string;
  discoveredVia?: "npc_dialogue" | "rendezvous";
  hint: string;
}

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
  questChain?: QuestStep[];
  origin?: "agent" | "seed";
}

export function defineStory(cfg: StoryConfig): StoryConfig;

export interface MechanicGaugeDef {
  id: string;
  label: string;
  min: number;
  max: number;
  initial: number;
  unit?: string;
  color?: string;
}

export interface MechanicActionDef {
  id: string;
  name: string;
  desc: string;
  costItemKind?: ItemDef["kind"];
  gaugeDelta?: Record<string, number>;
  giveItem?: ItemDef;
  setFlag?: string;
  effects?: WorldEffect[];
  logMessage: string;
}

export interface MechanicDef {
  id: string;
  title: string;
  incident?: string;
  description: string;
  elementalRule?: string;
  gauges?: MechanicGaugeDef[];
  actions?: MechanicActionDef[];
  origin?: "agent" | "seed";
}

export function defineMechanic(def: MechanicDef): MechanicDef;

export type UIPanelSection =
  | { kind: "banner"; title: string; text: string }
  | { kind: "gauges"; title?: string }
  | { kind: "inventory"; title?: string; filterKind?: "all" | "charm" | "material" | "clue_item" | "key_item"; emptyHint?: string }
  | { kind: "clues"; title?: string; emptyHint?: string }
  | { kind: "quest_radar"; title?: string; onlyBosses?: boolean }
  | { kind: "mechanic_actions"; title?: string; mechanicId?: string }
  | { kind: "lore_cards"; title?: string; cards: { heading: string; body: string; badge?: string }[] };

export interface UIPanelDef {
  id: string;
  buttonLabel: string;
  shortcutKey?: string;
  title: string;
  subtitle?: string;
  mechanicId?: string;
  overrideSlot?: "minimap" | "quests";
  minimapOverlay?: {
    title?: string;
    note?: string;
    markers?: { cx: number; cy: number; label: string; color?: string }[];
  };
  sections: UIPanelSection[];
  origin?: "agent" | "seed";
}

export function defineUI(def: UIPanelDef): UIPanelDef;
