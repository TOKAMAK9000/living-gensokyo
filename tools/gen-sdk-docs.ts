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

## 5. 可选地图构图工具（\`createChunkLayout\`）与自绘素材（\`defineAsset\`）
- **地图构图工具（完全可选）**：若不想手敲 16×16 字符串，可从 \`sdk\` 导入 \`createChunkLayout(baseGroundChar)\` 链式构图并调用 \`.build()\` 生成 \`{ ground, overlay }\`：
  - \`fillRect(x, y, w, h, ch, layer?)\` / \`fillCircle(cx, cy, r, ch, layer?)\` / \`set(x, y, ch, layer?)\`
  - \`road(from, to, ch?, width?)\`：支持 \`"n" | "s" | "w" | "e"\` 或 \`[x, y]\`，自动铺路并清理道路上的 \`overlay\`
  - \`shore(side, depth?, deepCh?, shallowCh?, bankCh?)\`：沿指定边画出自然流畅的深水→浅水→岸线
  - \`bridge(x, y, len, dir?, ch?, width?)\`：铺设木桥并清空桥面 \`overlay\`
  - \`clearing(cx, cy, r, ch?)\`：清出一块开阔空地
  - \`cluster(cx, cy, r, ch, count, seed?)\`：在半径内成簇点缀 \`overlay\`（自动避开道路）
- **自绘像素素材（完全可选）**：可在 \`assets/<id>.asset.ts\` 中用 \`defineAsset({...})\` 绘制自定义像素建筑（\`kind: "prefab"\`）、角色/物件贴图（\`kind: "sprite"\`）或地块（\`kind: "tile"\`）。
  - \`prefab\` 可直接在区块 \`structures\` 中按 \`id\` 摆放；\`sprite\` 可在 \`entities[].appearance.customSprite\` 中引用。
  - \`palette\` 为单字符到 \`#RGB / #RRGGBB / #RRGGBBAA\` 的颜色映射，\`.\` 与空格固定表示透明。
`;

fs.writeFileSync(path.join(sdkDir, "tiles.md"), md, "utf8");

const dts = `// Auto-generated SDK type declarations for World Repository
export type BiomeId = ${BIOMES.map((b) => `"${b.id}"`).join(" | ")};
export type PrefabId = ${PREFABS.map((p) => `"${p.id}"`).join(" | ")};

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
  /** 可选：多段弹幕循环（每次开火依次切换，组合出精英怪/中 Boss 的连段） */
  patterns?: OverworldEnemyPattern[];
  /** 可选：体型缩放 1~3（同时放大受击判定与接触判定） */
  scale?: number;
  /** 可选：精英/中 Boss —— 头顶显示名字与加长血条，血量低于一半时射速提升 */
  elite?: boolean;
}

export type BossTier = "minor" | "stage" | "major" | "final";

export type DanmakuPatternType =
  | "ring"
  | "spiral"
  | "aimed"
  | "fan"
  | "laser"
  | "curve_laser"
  | "rain"
  | "burst"
  | "freeze"
  | "flower"
  | "polygon"
  | "cross"
  | "orbit_satellites"
  | "homing_orb";

export type DanmakuBulletShape =
  | "orb"
  | "rice"
  | "needle"
  | "star"
  | "amulet"
  | "crystal"
  | "petal"
  | "kunai"
  | "knife"
  | "butterfly"
  | "ring_orb"
  | "fireball"
  | "laser";

export type DanmakuOriginMode = "boss" | "satellites" | "top_edge" | "side_edges" | "corners" | "random_top";
export type DanmakuAimMode = "fixed" | "aimed" | "snipe_offset" | "sweep" | "random";

export interface DanmakuSplitDef {
  atSec: number;
  count: number;
  speed?: number;
  spreadAngle?: number;
  aimAtPlayer?: boolean;
  color?: string;
  bulletShape?: DanmakuBulletShape;
  bulletRadius?: number;
  angularVelocity?: number;
  accel?: number;
  keepParent?: boolean;
}

export interface DanmakuSpeedChangeDef {
  atSec: number;
  targetSpeed: number;
  durationSec?: number;
}

export interface DanmakuAngleChangeDef {
  atSec: number;
  deltaAngle?: number;
  aimAtPlayer?: boolean;
  jitter?: number;
}

export interface StgSatelliteDef {
  count: number;
  orbitRadius: number;
  orbitSpeed: number;
  color?: string;
  mode?: "orbit_boss" | "wings" | "arena_corners";
}

export interface DanmakuPatternDef {
  type: DanmakuPatternType;
  count?: number;
  intervalMs?: number;
  speed?: number;
  color?: string;
  secondaryColor?: string;
  bulletShape?: DanmakuBulletShape;
  bulletRadius?: number;
  spreadAngle?: number;
  spinSpeed?: number;
  spinAccel?: number;
  layers?: number;
  delayMs?: number;
  origin?: DanmakuOriginMode;
  offsetX?: number;
  offsetY?: number;
  aimMode?: DanmakuAimMode;
  aimAtPlayer?: boolean;
  baseAngle?: number;
  angleOffset?: number;
  alternateDir?: boolean;
  doubleHelix?: boolean;
  sweepAmp?: number;
  sweepFreq?: number;
  petals?: number;
  sides?: number;
  speedGradient?: number;
  burstCount?: number;
  burstGapMs?: number;
  burstSpeedStep?: number;
  burstAngleStep?: number;
  activeAfterSec?: number;
  activeUntilSec?: number;
  cycleOnSec?: number;
  cycleOffSec?: number;
  accel?: number;
  minSpeed?: number;
  maxSpeed?: number;
  gravity?: number;
  angularVelocity?: number;
  angularAccel?: number;
  wobbleAmp?: number;
  wobbleFreq?: number;
  homingTurnRate?: number;
  homingDurationSec?: number;
  bounceCount?: number;
  bounceWalls?: "sides" | "top" | "all";
  postBounceColor?: string;
  split?: DanmakuSplitDef;
  speedChange?: DanmakuSpeedChangeDef;
  angleChange?: DanmakuAngleChangeDef;
  freezeAt?: number;
  unfreezeAt?: number;
  postFreezeSpeed?: number;
  postFreezeAim?: "random" | "aimed" | "radial" | "tangent";
  laserWidth?: number;
  laserLength?: number;
  telegraphSec?: number;
  activeSec?: number;
  laserSweepRate?: number;
  curveLength?: number;
}

export interface SpellCardPhaseDef {
  name?: string;
  isSpellCard: boolean;
  survival?: boolean;
  hp: number;
  durationSec: number;
  patterns: DanmakuPatternDef[];
  satellites?: StgSatelliteDef;
  moveStyle?: "hover" | "patrol" | "figure8" | "orbit" | "teleport" | "chase" | "center" | "dash" | "waypoints";
  waypoints?: [number, number][];
  enrageBelowHpRatio?: number;
  enrageRateMultiplier?: number;
  flavorText?: string;
}

export interface EncounterDef {
  id: string;
  bossName: string;
  bossTitle?: string;
  /** Boss 重要度等级，决定硬校验的最少符卡数量：minor>=4, stage>=5, major>=6, final>=8 */
  bossTier?: BossTier;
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
      bossTier?: BossTier;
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
  choices?: DialogueChoice[];
}

export interface WorldEntity {
  id: string;
  /** 可选：跨区块角色规范标识（如 "marisa"），用于人物迁移追踪 */
  actorId?: string;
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
    /** 引用通过 defineAsset 自绘的角色/物件像素图 id */
    customSprite?: string;
    hair: string;
    outfit: string;
    accent: string;
    hat?: "ribbon" | "witch" | "beret" | "crown" | "maid" | "wings" | "none";
  };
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

export type MechanicHookName = "onEvent" | "onDialogue" | "onChunkEnter" | "onCombatModifier";

export interface CombatRuleModifiers {
  /** 玩家攻击伤害倍率（安全钳制 0.25..4.0） */
  playerDamageMultiplier?: number;
  /** 玩家移动速度倍率（安全钳制 0.4..2.5） */
  playerSpeedMultiplier?: number;
  /** 玩家防御倍率（>1 更耐打/承伤降低，<1 更脆/承伤增加；安全钳制 0.25..3.0） */
  playerDefenseMultiplier?: number;
  /** 灵力回复倍率（安全钳制 0.2..4.0） */
  spiritRegenMultiplier?: number;
  /** 闪避冷却倍率（<1 冷却更短；安全钳制 0.3..3.0） */
  dodgeCooldownMultiplier?: number;
  /** 敌方弹幕速度倍率（安全钳制 0.3..2.5） */
  enemyBulletSpeedMultiplier?: number;
  label?: string;
}

export interface MechanicPatchResult {
  ok?: boolean;
  state?: Record<string, unknown>;
  gaugeDelta?: Record<string, number>;
  gaugeSet?: Record<string, number>;
  flags?: Record<string, boolean>;
  giveItems?: ItemDef[];
  consumeItemIds?: string[];
  addClues?: ClueDef[];
  effects?: WorldEffect[];
  combatModifiers?: CombatRuleModifiers;
  logMessage?: string;
  banner?: string;
  error?: string;
}

export interface AgentRuntimeContext {
  player: {
    character: "reimu" | "marisa";
    cx: number;
    cy: number;
    tx: number;
    ty: number;
    hp?: number;
    maxHp?: number;
    spirit?: number;
    maxSpirit?: number;
    regionId?: string;
    regionName?: string;
    chunkTitle?: string;
  };
  flags: Record<string, boolean>;
  gauges: Record<string, number>;
  inventory: ItemDef[];
  clues: ClueDef[];
  state: Record<string, unknown>;
  allCustomState?: Record<string, Record<string, unknown>>;
  combatModifiers?: CombatRuleModifiers;
  world?: {
    regions?: { id: string; name: string; biome: string; center: [number, number]; radius: number }[];
    chunks?: { cx: number; cy: number; biome: string; region: string; title?: string; entityCount: number; explored?: boolean }[];
    activeQuests?: {
      id: string;
      title: string;
      description: string;
      targetChunk: [number, number];
      targetName: string;
      completeFlag: string;
      hint: string;
      completed?: boolean;
    }[];
    nearbyEntities?: { id: string; name: string; kind: string; x: number; y: number; done?: boolean }[];
    mechanics?: { id: string; title: string; gauges?: MechanicGaugeDef[]; actions?: { id: string; name: string; desc: string }[] }[];
    storyTitle?: string;
    storyPremise?: string;
    dialogue?: { entityId: string; speaker: string; title?: string; text: string; nodeIndex: number } | null;
    combat?: { activeEnemies: number; bossActive: boolean; hp: number; maxHp: number; spirit: number; maxSpirit: number } | null;
  };
  event?: {
    type: string;
    summary?: string;
    cx?: number;
    cy?: number;
    entityId?: string;
    speaker?: string;
    choiceLabel?: string;
    playerText?: string;
    payload?: Record<string, unknown>;
  };
  uiEvent?: {
    action: string;
    payload?: Record<string, unknown>;
  };
  now?: number;
}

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
  logMessage?: string;
  run?: (ctx: AgentRuntimeContext, payload?: Record<string, unknown>) => MechanicPatchResult | void;
}

export interface MechanicHooks {
  onEvent?: (ctx: AgentRuntimeContext) => MechanicPatchResult | void;
  onDialogue?: (ctx: AgentRuntimeContext) => MechanicPatchResult | void;
  onChunkEnter?: (ctx: AgentRuntimeContext) => MechanicPatchResult | void;
  onCombatModifier?: (ctx: AgentRuntimeContext) => CombatRuleModifiers | MechanicPatchResult | void;
}

export interface MechanicDef {
  id: string;
  title: string;
  incident?: string;
  description: string;
  elementalRule?: string;
  gauges?: MechanicGaugeDef[];
  actions?: MechanicActionDef[];
  initialState?: Record<string, unknown>;
  onAction?: (actionId: string, ctx: AgentRuntimeContext, payload?: Record<string, unknown>) => MechanicPatchResult | void;
  hooks?: MechanicHooks;
  origin?: "agent" | "seed";
}

export function defineMechanic(def: MechanicDef): MechanicDef;
export function defineMechanic(
  defOrId: string | MechanicDef,
  impl: Partial<MechanicDef> | ((actionId: string, ctx: AgentRuntimeContext, payload?: Record<string, unknown>) => MechanicPatchResult | void),
): MechanicDef;

export type AgentUIStyle = Record<string, string | number>;

export type AgentCanvasOp =
  | { op: "clear"; color?: string }
  | { op: "rect"; x: number; y: number; w: number; h: number; fill?: string; stroke?: string; lineWidth?: number }
  | { op: "circle"; x: number; y: number; r: number; fill?: string; stroke?: string; lineWidth?: number }
  | { op: "line"; x1: number; y1: number; x2: number; y2: number; stroke: string; lineWidth?: number }
  | { op: "polygon"; points: [number, number][]; fill?: string; stroke?: string; lineWidth?: number }
  | { op: "text"; x: number; y: number; text: string; color?: string; font?: string; align?: "left" | "center" | "right" }
  | { op: "pixelGrid"; x: number; y: number; pixelSize?: number; palette: Record<string, string>; pixels: string[] };

export type AgentUINode =
  | { type: "box"; style?: AgentUIStyle; children?: AgentUINode[] }
  | { type: "row"; gap?: number; align?: "start" | "center" | "end" | "stretch"; justify?: "start" | "center" | "end" | "between"; wrap?: boolean; style?: AgentUIStyle; children?: AgentUINode[] }
  | { type: "col"; gap?: number; align?: "start" | "center" | "end" | "stretch"; style?: AgentUIStyle; children?: AgentUINode[] }
  | { type: "grid"; columns?: number; gap?: number; style?: AgentUIStyle; children?: AgentUINode[] }
  | { type: "text"; text: string; tone?: "default" | "muted" | "accent" | "warn" | "danger" | "ok"; size?: "xs" | "sm" | "md" | "lg"; bold?: boolean; style?: AgentUIStyle }
  | { type: "badge"; label: string; color?: string; bg?: string; style?: AgentUIStyle }
  | { type: "progress"; value: number; max?: number; label?: string; color?: string; showValue?: boolean; style?: AgentUIStyle }
  | { type: "divider"; style?: AgentUIStyle }
  | { type: "section"; section: UIPanelSection }
  | { type: "button"; label: string; action: string; payload?: Record<string, unknown>; disabled?: boolean; variant?: "primary" | "secondary" | "danger" | "ghost"; style?: AgentUIStyle }
  | { type: "input"; id: string; placeholder?: string; value?: string; submitAction: string; submitLabel?: string; style?: AgentUIStyle }
  | { type: "tabs"; activeTab: string; tabs: { id: string; label: string }[]; onChangeAction: string; style?: AgentUIStyle }
  | { type: "canvas"; width: number; height: number; ops: AgentCanvasOp[]; onClickAction?: string; style?: AgentUIStyle };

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
  buttonLabel?: string;
  shortcutKey?: string;
  title: string;
  subtitle?: string;
  mechanicId?: string;
  overrideSlot?: "minimap" | "quests" | "hud" | "combat" | "dialogue";
  overrideMode?: "replace" | "augment";
  minimapOverlay?: {
    title?: string;
    note?: string;
    markers?: { cx: number; cy: number; label: string; color?: string }[];
  };
  sections?: UIPanelSection[];
  render?: (ctx: AgentRuntimeContext) => AgentUINode;
  onEvent?: (ev: { action: string; payload?: Record<string, unknown> }, ctx: AgentRuntimeContext) => MechanicPatchResult | void;
  origin?: "agent" | "seed";
}

export function defineUI(def: UIPanelDef): UIPanelDef;
export function defineUI(
  defOrId: string | UIPanelDef,
  impl: Partial<UIPanelDef> | ((ctx: AgentRuntimeContext) => AgentUINode),
): UIPanelDef;
`;

fs.writeFileSync(path.join(sdkDir, "index.d.ts"), dts, "utf8");
console.log("Generated seed/sdk/tiles.md and seed/sdk/index.d.ts");
