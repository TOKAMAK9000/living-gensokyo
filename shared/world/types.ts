/** 世界数据的核心类型（前后端共用）。 */

export const CHUNK_SIZE = 16;

export type Dir = "n" | "s" | "w" | "e";
export const DIRS: Dir[] = ["n", "s", "w", "e"];
export const DIR_DELTA: Record<Dir, [number, number]> = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] };
export const DIR_NAME: Record<Dir, string> = { n: "北", s: "南", w: "西", e: "东" };

export type Severity = "error" | "warning";
export interface Diagnostic {
  severity: Severity;
  file: string;
  line?: number;
  message: string;
}

export function formatDiagnostic(d: Diagnostic): string {
  return `${d.file}${d.line ? `:${d.line}` : ""}: ${d.severity === "error" ? "error" : "warning"}: ${d.message}`;
}

/* ───────── 道具、线索、符卡对决与可交互实体（内容 + 规则 + 交互三线合一） ───────── */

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

/**
 * 动态 UI 面板 ID 与规则机制 ID 不再写死为固定枚举，
 * 允许 Agent 根据剧情与异变自由创造任意新机制（如 "mist_purifier", "spring_gather"）与新面板！
 */
export type DynamicPanelId = string;
export type MechanicId = string;

export interface DialogueChoice {
  label: string;
  requireFlag?: string;
  requireItem?: string;
  nextNode?: number;
  giveItem?: ItemDef;
  addClue?: ClueDef;
  setFlag?: string;
  unlockMechanic?: MechanicId;
  unlockPanel?: DynamicPanelId;
  advanceQuest?: string;
  heal?: boolean;
}

export interface DialogueNode {
  speaker: string;
  title?: string;
  text: string;
  choices?: DialogueChoice[];
}

export interface WorldEntity {
  id: string;
  kind: "npc" | "boss" | "clue" | "treasure" | "shrine_spot";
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
    hair: string;
    outfit: string;
    accent: string;
    hat?: "ribbon" | "witch" | "beret" | "crown" | "maid" | "wings" | "none";
  };
  /** 若设置，当该 flag 已达成时显示已完成状态或隐藏阻挡 */
  completedIfFlag?: string;
  /** 若为 true 且 completedIfFlag 未达成，则在周围形成结界阻挡，提示先交互 */
  blocksPassageUntilFlag?: boolean;
  dialogue: DialogueNode[];
  /** 当已完成（completedIfFlag=true）后的简短后续台词 */
  afterDialogue?: string;
}

/* ───────── 规则增长：由 Rulesmith Agent 编写并在 QuickJS 沙箱编译的机制定义 ───────── */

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

/* ───────── 交互增长：由 Interface Agent 编写并在 QuickJS 沙箱编译的声明式 UI 面板定义 ───────── */

export type UIPanelSection =
  | {
      kind: "banner";
      title: string;
      text: string;
    }
  | {
      kind: "gauges";
      title?: string;
    }
  | {
      kind: "inventory";
      title?: string;
      filterKind?: "all" | "charm" | "material" | "clue_item" | "key_item";
      emptyHint?: string;
    }
  | {
      kind: "clues";
      title?: string;
      emptyHint?: string;
    }
  | {
      kind: "quest_radar";
      title?: string;
      onlyBosses?: boolean;
    }
  | {
      kind: "mechanic_actions";
      title?: string;
      mechanicId?: string;
    }
  | {
      kind: "lore_cards";
      title?: string;
      cards: { heading: string; body: string; badge?: string }[];
    };

export interface UIPanelDef {
  id: string;
  buttonLabel: string;
  shortcutKey?: string;
  title: string;
  subtitle?: string;
  mechanicId?: string;
  sections: UIPanelSection[];
  origin?: "agent" | "seed";
}

/* ───────── Agent 编写的“源”形态（defineChunk 的参数） ───────── */

export interface ChunkSource {
  biome: string;
  title?: string;
  legend?: Record<string, string>;
  ground: string[];
  overlay?: string[];
  structures?: { prefab: string; at: [number, number] }[];
  entities?: WorldEntity[];
  notes?: string;
}

/* ───────── 编译后、经过校验的规范形态（引擎只认这个） ───────── */

export interface Placement {
  prefab: string;
  x: number;
  y: number;
}

export interface ChunkData {
  cx: number;
  cy: number;
  biome: string;
  region: string;
  title?: string;
  /** 长度 256，行优先 */
  ground: string[];
  /** 长度 256，null 表示空 */
  overlay: (string | null)[];
  structures: Placement[];
  entities: WorldEntity[];
  notes?: string;
  origin: "agent" | "seed";
}

/* ───────── 区域图 ───────── */

export interface RegionDef {
  id: string;
  name: string;
  biome: string;
  center: [number, number];
  radius: number;
  description: string;
  landmarks?: string[];
  chapter?: number;
}

export interface RegionsData {
  start: { chunk: [number, number]; tile: [number, number] };
  regions: RegionDef[];
  /** 世界边界（区块坐标，含），之外是博丽大结界 */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/* ───────── 具象化可追踪的任务步骤与剧情（由 Director Agent 动态规划与演进） ───────── */

export interface QuestStep {
  id: string;
  chapterIndex: number;
  title: string;
  description: string;
  /** 目标所在的区块坐标 [cx, cy] */
  targetChunk: [number, number];
  /** 目标在区块内的格坐标 [x, y] */
  targetTile: [number, number];
  targetEntityId: string;
  targetName: string;
  /** 完成该步骤所需的 flag */
  completeFlag: string;
  hint: string;
}

export interface ChapterDef {
  id: string;
  title: string;
  regions: string[];
  summary: string;
  objectives: string[];
  minutes: number;
}

export interface StoryData {
  gameId: string;
  title: string;
  premise: string;
  adaptation: string[];
  chapters: ChapterDef[];
  questChain?: QuestStep[];
  origin?: "agent" | "seed";
}

/* ───────── 玩家遥测日志（供分析与总导演动态响应） ───────── */

export interface PlayerTelemetryEvent {
  ts: number;
  type: "enter_chunk" | "interact" | "quest_step" | "duel_result" | "unlock_growth" | "wander_alert" | "forge_item";
  cx: number;
  cy: number;
  detail: string;
}

export function chunkKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

export function chunkPath(cx: number, cy: number): string {
  return `map/chunks/c_${cx}_${cy}.chunk.ts`;
}
