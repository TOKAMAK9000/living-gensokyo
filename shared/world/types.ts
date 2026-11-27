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

export type PlayerCharacterId = "reimu" | "marisa";

export interface PlayerCharacterProfile {
  id: PlayerCharacterId;
  name: string;
  shortName: string;
  title: string;
  roleSummary: string;
  companionId: PlayerCharacterId;
  companionName: string;
  companionTitle: string;
}

export const PLAYER_CHARACTERS: Record<PlayerCharacterId, PlayerCharacterProfile> = {
  reimu: {
    id: "reimu",
    name: "博丽灵梦",
    shortName: "灵梦",
    title: "博丽神社的巫女",
    roleSummary: "博丽神社的现任巫女，负责维护幻想乡的平衡与解决各类异变，从自家神社出发展开调查。",
    companionId: "marisa",
    companionName: "雾雨魔理沙",
    companionTitle: "普通的魔法使",
  },
  marisa: {
    id: "marisa",
    name: "雾雨魔理沙",
    shortName: "魔理沙",
    title: "普通的魔法使",
    roleSummary: "住在魔法森林的黑白魔法使，因异变气息或对珍奇宝物/魔导书的好奇来到博丽神社，与灵梦碰头或独自抢先出发调查。",
    companionId: "reimu",
    companionName: "博丽灵梦",
    companionTitle: "博丽神社的巫女",
  },
};

export function normalizePlayerCharacter(raw: unknown): PlayerCharacterId {
  return raw === "marisa" ? "marisa" : "reimu";
}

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

/** 按 Boss 重要度递增的最少符卡数量（硬校验底线，最轻量 Boss 也至少 4 张符卡） */
export const MIN_SPELL_CARDS_BY_TIER: Record<BossTier, number> = {
  minor: 4,
  stage: 5,
  major: 6,
  final: 8,
};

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
  /** 子弹飞行多少秒后触发分裂（0.25..4.5） */
  atSec: number;
  /** 分裂产生的子单数（2..16） */
  count: number;
  speed?: number;
  spreadAngle?: number;
  aimAtPlayer?: boolean;
  color?: string;
  bulletShape?: DanmakuBulletShape;
  bulletRadius?: number;
  angularVelocity?: number;
  accel?: number;
  /** 是否保留母弹（默认 false：分裂后母弹消失，仿 BulletML fire+vanish） */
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
  /** 使魔/子机数量（2..6） */
  count: number;
  /** 环绕半径（像素 28..140） */
  orbitRadius: number;
  /** 环绕角速度（rad/s，可为负反转） */
  orbitSpeed: number;
  color?: string;
  /** 排布模式：环绕 Boss、双翼对称或战区四角 */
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
  /** 每次发射递增的旋转加速度（rad/emit²，制造先慢后快或反转螺旋） */
  spinAccel?: number;
  layers?: number;
  delayMs?: number;
  /** 发射源：Boss 本体、环绕使魔、顶边/侧边/四角 */
  origin?: DanmakuOriginMode;
  offsetX?: number;
  offsetY?: number;
  aimMode?: DanmakuAimMode;
  aimAtPlayer?: boolean;
  baseAngle?: number;
  angleOffset?: number;
  /** 每波正反交替旋转/弯曲方向（经典交叉交织弹幕） */
  alternateDir?: boolean;
  /** 双螺旋反向同步发射 */
  doubleHelix?: boolean;
  sweepAmp?: number;
  sweepFreq?: number;
  /** flower 花瓣数（如 5/6/8） */
  petals?: number;
  /** polygon 多边形边数（如 3/4/5/6） */
  sides?: number;
  /** 速差鞭弹梯度（如 0.45 让多层/连发速度拉开形成鞭状） */
  speedGradient?: number;
  /** 节拍连发：每轮快速连射次数与间隔 */
  burstCount?: number;
  burstGapMs?: number;
  burstSpeedStep?: number;
  burstAngleStep?: number;
  /** 时间轴窗口与呼吸节拍 */
  activeAfterSec?: number;
  activeUntilSec?: number;
  cycleOnSec?: number;
  cycleOffSec?: number;
  /** 曲线与变速物理（仿 LuaSTG / Danmakufu ObjMove） */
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
  /** 墙壁弹射（0..3 次） */
  bounceCount?: number;
  bounceWalls?: "sides" | "top" | "all";
  postBounceColor?: string;
  /** 空中分裂与二次变轨 */
  split?: DanmakuSplitDef;
  speedChange?: DanmakuSpeedChangeDef;
  angleChange?: DanmakuAngleChangeDef;
  /** 冻结重射参数（freeze 原语扩展） */
  freezeAt?: number;
  unfreezeAt?: number;
  postFreezeSpeed?: number;
  postFreezeAim?: "random" | "aimed" | "radial" | "tangent";
  /** 直线激光与曲线激光（LuaSTG BentLaser）参数 */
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
  /** 耐久符卡：Boss 免疫常规伤害，撑过 durationSec 即收卡 */
  survival?: boolean;
  hp: number;
  durationSec: number;
  patterns: DanmakuPatternDef[];
  /** 可选：该阶段召唤的环绕使魔/子机，供 origin:"satellites" 或 orbit_satellites 发射 */
  satellites?: StgSatelliteDef;
  moveStyle?: "hover" | "patrol" | "figure8" | "orbit" | "teleport" | "chase" | "center" | "dash" | "waypoints";
  /** moveStyle === "waypoints" 时的巡航路径点（0..1 归一化坐标或像素坐标） */
  waypoints?: [number, number][];
  /** 血量低于该比例（如 0.4）时进入发狂加速 */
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

export type WorldEffect =
  | { type: "set_flag"; flag: string; value?: boolean }
  | { type: "entity_leave"; entityId?: string; message?: string; direction?: Dir }
  | {
      type: "move_npc";
      /** 角色规范标识（如 "marisa"），用于在跨区块迁移时防止重影 */
      actorId?: string;
      /** 离开当前区块的实体 id，省略时默认为当前正在对话的实体 */
      entityId?: string;
      name: string;
      /** 目标区域 id（参照 map/regions.ts，引擎会自动解析坐标并优先预热沿途区块） */
      targetRegion?: string;
      /** 可选明确目标区块坐标 [cx, cy] */
      targetChunk?: [number, number];
      /** 交代给目标区块 Builder/Director 的续接语境（NPC 约定好要去做什么） */
      arrivalNote: string;
      appearance?: WorldEntity["appearance"];
    }
  | {
      type: "activate_quest";
      /** 若引用 story.questChain 中已有步骤，可传其 id */
      questId?: string;
      /** 若要即时激活一条新线索/约定，可直接提供步骤定义（远方未生成区域可仅填 targetRegion 省略 targetChunk） */
      quest?: Omit<QuestStep, "chapterIndex" | "targetChunk"> & { chapterIndex?: number; targetChunk?: [number, number] };
    }
  | { type: "complete_quest"; questId: string }
  | {
      type: "prioritize_destination";
      regionId?: string;
      chunk?: [number, number];
      reason?: string;
    }
  | {
      type: "emit_event";
      eventType: string;
      summary: string;
      data?: Record<string, unknown>;
      wakeDirector?: boolean;
    }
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
  /** 跳转到目标对话节点（支持数组下标或节点的语义化 id；填 null / "end" 或省略表示本段对话结束） */
  nextNode?: number | string | null;
  /** 选中该选项后即时展示的回应台词（即使同时设置了 nextNode，引擎也会先展示这段回应再进入下一节点） */
  reply?: string;
  giveItem?: ItemDef;
  addClue?: ClueDef;
  setFlag?: string;
  unlockMechanic?: MechanicId;
  unlockPanel?: DynamicPanelId;
  advanceQuest?: string;
  heal?: boolean;
  /** 选中该选项后触发的世界连锁反应（角色离场/前往别处、激活任务、优先预热目标区域等） */
  effects?: WorldEffect[];
}

export interface DialogueNode {
  /** 可选语义化节点 id（如 "start" / "ask_petal" / "tease_kotatsu"），供 choice.nextNode 或 node.nextNode 直接跳转 */
  id?: string;
  speaker: string;
  title?: string;
  text: string;
  /** 可选：进入/推进该节点时自动执行的标记、道具、线索与世界效果（每段对话去重执行一次） */
  setFlag?: string;
  giveItem?: ItemDef;
  addClue?: ClueDef;
  effects?: WorldEffect[];
  choices?: DialogueChoice[];
  /** 无选项节点说完后的显式去向：填目标节点下标或语义化 id 跳往合流节点；填 null 或 "end" 直接结束对话。省略时默认顺延下一句并自动跳过同级互斥分支 */
  nextNode?: number | string | null;
}

export interface WorldEntity {
  id: string;
  /** 可选：跨区块唯一角色标识（如 "marisa"、"rumia"），用于追踪人物去向并避免分身 */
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
    /** 引用 Agent 通过 defineAsset 自绘的角色/物件像素图 id */
    customSprite?: string;
    hair: string;
    outfit: string;
    accent: string;
    hat?: "ribbon" | "witch" | "beret" | "crown" | "maid" | "wings" | "none";
  };
  /** 可选：大地图即时动作战斗敌人的行为与弹幕参数（适用于 kind: "enemy" 等由 Agent 编排的敌人） */
  combat?: OverworldEnemyCombatDef;
  /** 可选：关联的垂直 STG Boss 战剧本 id（对应 encounters/<id>.encounter.ts） */
  encounterId?: string;
  /** 可选：仅当该 flag 为 true 时才在地图上出现 */
  appearIfFlag?: string;
  /** 可选：当该 flag 达成后实体从本区块离场/消失（如 NPC 前往别处、拾取物被收走、异象消散） */
  disappearIfFlag?: string;
  /** 若设置，当该 flag 已达成时显示已完成状态或解除结界阻挡 */
  completedIfFlag?: string;
  /** 若为 true 且 completedIfFlag 未达成，则在周围形成结界阻挡，提示先交互 */
  blocksPassageUntilFlag?: boolean;
  dialogue: DialogueNode[];
  /** 当已完成（completedIfFlag=true 且未离场）后的简短后续台词 */
  afterDialogue?: string;
}

/* ───────── 规则增长：由 Rulesmith Agent 编写并在 QuickJS 沙箱编译的机制定义 ───────── */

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
  /** 当前生效规则的简短标签 */
  label?: string;
}

export interface MechanicPatchResult {
  ok?: boolean;
  /** 合并写入机制自定义持久状态 */
  state?: Record<string, unknown>;
  /** 增量修改仪表盘数值 */
  gaugeDelta?: Record<string, number>;
  /** 直接设定仪表盘数值 */
  gaugeSet?: Record<string, number>;
  /** 批量设置/清除世界 flag */
  flags?: Record<string, boolean>;
  /** 发放道具 */
  giveItems?: ItemDef[];
  /** 按 id 消耗背包道具 */
  consumeItemIds?: string[];
  /** 新增线索 */
  addClues?: ClueDef[];
  /** 触发通用世界效果 */
  effects?: WorldEffect[];
  /** 动态覆写战斗与移动规则参数 */
  combatModifiers?: CombatRuleModifiers;
  /** 动作反馈日志 */
  logMessage?: string;
  /** 顶部横幅提示 */
  banner?: string;
  /** 可选错误说明 */
  error?: string;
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
  logMessage: string;
  /** 该动作在源码中是否实现了可执行 run(ctx, payload) 函数（由编译器自动标注） */
  hasRun?: boolean;
}

export interface MechanicDef {
  id: string;
  title: string;
  incident?: string;
  description: string;
  elementalRule?: string;
  gauges?: MechanicGaugeDef[];
  actions?: MechanicActionDef[];
  /** 仓库源码路径（如 "mechanics/mist_purifier.ts"） */
  sourcePath?: string;
  /** 拥有真实 JS 执行函数的动作 id 列表（含 "*" 表示声明了通用 onAction） */
  executableActions?: string[];
  /** 实现的运行期钩子列表 */
  hooks?: MechanicHookName[];
  /** 机制自定义持久状态初始值 */
  initialState?: Record<string, unknown>;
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
  | {
      type: "row";
      gap?: number;
      align?: "start" | "center" | "end" | "stretch";
      justify?: "start" | "center" | "end" | "between";
      wrap?: boolean;
      style?: AgentUIStyle;
      children?: AgentUINode[];
    }
  | {
      type: "col";
      gap?: number;
      align?: "start" | "center" | "end" | "stretch";
      style?: AgentUIStyle;
      children?: AgentUINode[];
    }
  | { type: "grid"; columns?: number; gap?: number; style?: AgentUIStyle; children?: AgentUINode[] }
  | {
      type: "text";
      text: string;
      tone?: "default" | "muted" | "accent" | "warn" | "danger" | "ok";
      size?: "xs" | "sm" | "md" | "lg";
      bold?: boolean;
      style?: AgentUIStyle;
    }
  | { type: "badge"; label: string; color?: string; bg?: string; style?: AgentUIStyle }
  | { type: "progress"; value: number; max?: number; label?: string; color?: string; showValue?: boolean; style?: AgentUIStyle }
  | { type: "divider"; style?: AgentUIStyle }
  | { type: "section"; section: UIPanelSection }
  | {
      type: "button";
      label: string;
      action: string;
      payload?: Record<string, unknown>;
      disabled?: boolean;
      variant?: "primary" | "secondary" | "danger" | "ghost";
      style?: AgentUIStyle;
    }
  | { type: "input"; id: string; placeholder?: string; value?: string; submitAction: string; submitLabel?: string; style?: AgentUIStyle }
  | { type: "tabs"; activeTab: string; tabs: { id: string; label: string }[]; onChangeAction: string; style?: AgentUIStyle }
  | { type: "canvas"; width: number; height: number; ops: AgentCanvasOp[]; onClickAction?: string; style?: AgentUIStyle };

export type UIPanelOverrideSlot = "minimap" | "quests" | "hud" | "combat" | "dialogue";
export type UIPanelOverrideMode = "replace" | "augment";

export interface AgentRuntimeContext {
  player: {
    character: PlayerCharacterId;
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

export interface UIPanelDef {
  id: string;
  buttonLabel: string;
  shortcutKey?: string;
  title: string;
  subtitle?: string;
  mechanicId?: string;
  /** 允许 Agent 通过 ui/*.ui.ts 覆写或增强底座内置界面槽位 */
  overrideSlot?: UIPanelOverrideSlot;
  /** 覆写模式："replace" 替换默认界面，"augment" 叠加增强 */
  overrideMode?: UIPanelOverrideMode;
  /** 为内置小地图叠加自定义标题、说明或地标标记 */
  minimapOverlay?: {
    title?: string;
    note?: string;
    markers?: { cx: number; cy: number; label: string; color?: string }[];
  };
  /** 仓库源码路径（如 "ui/custom_minimap.ui.ts"） */
  sourcePath?: string;
  /** 源码中是否定义了可执行 render(ctx) 函数 */
  hasRender?: boolean;
  /** 源码中是否定义了可执行 onEvent(ev, ctx) 函数 */
  hasEventHandler?: boolean;
  sections: UIPanelSection[];
  origin?: "agent" | "seed";
}

/* ───────── 自绘像素素材（由 Agent 通过 defineAsset 定义并在沙箱编译） ───────── */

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
  /** 任务线类别：main 主线 / side 支线 / rumor 传闻（默认 main） */
  track?: "main" | "side" | "rumor";
  /** 可选：所属剧情线或篇章名（便于多线并行归类） */
  group?: string;
  /** 可选：渐进解锁条件——达到该 flag 后才对玩家显现 */
  unlockIfFlag?: string;
  /** 可选：满足任一 flag 即对玩家显现 */
  unlockIfAnyFlag?: string[];
  /** 可选：区域级目标 id（参照 map/regions.ts；用于远方尚未生成的区域指引，不伪造格坐标） */
  targetRegion?: string;
  /** 目标所在的区块坐标 [cx, cy]（若仅填 targetRegion，编译器会自动按区域中心补全） */
  targetChunk: [number, number];
  /** 可选：目标在区块内的格坐标 [x, y] */
  targetTile?: [number, number];
  targetEntityId?: string;
  targetName: string;
  /** 完成该步骤所需的 flag */
  completeFlag: string;
  /** 可选：设为 true 时，玩家踏入目标区块或目标区域即自动完成该抵达步骤（无需在路中间硬塞一个空壳调查点） */
  autoCompleteOnEnter?: boolean;
  /** 可选：委托/发现来源 NPC id */
  sourceNpcId?: string;
  /** 可选：委托/发现来源 NPC 名称 */
  sourceNpcName?: string;
  /** 可选：发现途径（NPC 对话或人物赴约） */
  discoveredVia?: "npc_dialogue" | "rendezvous";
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

/* ───────── 玩家实时快照、结构化世界事件队列与动态人物去向（前后端共用） ───────── */

export interface PlayerTelemetryEvent {
  ts: number;
  type: "enter_chunk" | "interact" | "choice" | "quest_step" | "duel_result" | "unlock_growth" | "wander_alert" | "forge_item";
  cx: number;
  cy: number;
  detail: string;
}

export interface PlayerSnapshot {
  character: PlayerCharacterId;
  position: {
    cx: number;
    cy: number;
    tx: number;
    ty: number;
    lx: number;
    ly: number;
    dir: "up" | "down" | "left" | "right";
  };
  currentRegionId?: string;
  currentRegionName?: string;
  currentChunkTitle?: string;
  nearbyEntities: { id: string; name: string; kind: string; x: number; y: number; done: boolean }[];
  activeQuestId?: string | null;
  activeQuestTitle?: string | null;
  /** 玩家经由 NPC 对话/人物约定已发现的任务 id 列表 */
  discoveredQuestIds?: string[];
  /** 玩家当前手动置顶追踪的任务 id */
  pinnedQuestId?: string | null;
  flags: string[];
  inventory: { id: string; name: string; kind: string; desc?: string }[];
  clues: { id: string; title: string; region: string; summary?: string }[];
  gauges: Record<string, number>;
  /** Agent 自定义机制持久状态（按 mechanicId / panelId 命名空间隔离） */
  customState?: Record<string, Record<string, unknown>>;
  /** Agent 机制动态计算生效的战斗/移动规则修正 */
  combatModifiers?: CombatRuleModifiers;
  unlockedMechanics: string[];
  unlockedPanels: string[];
  inDialogueWith?: { entityId: string; name: string; nodeIndex: number } | null;
  exploredChunks: string[];
  updatedAt: number;
}

export type WorldEventType =
  | "player_move_chunk"
  | "player_interact"
  | "dialogue_choice"
  | "dialogue_free_input"
  | "npc_departed"
  | "npc_relocated"
  | "quest_activated"
  | "quest_tracked"
  | "quest_completed"
  | "mechanic_action"
  | "destination_promised"
  | "chunk_generated"
  | "combat_enemy_defeated"
  | "boss_battle_started"
  | "boss_battle_victory"
  | "boss_battle_defeat"
  | "custom_event";

export interface WorldEvent {
  seq: number;
  ts: number;
  type: WorldEventType;
  importance: "low" | "normal" | "high";
  cx: number;
  cy: number;
  lx?: number;
  ly?: number;
  summary: string;
  payload?: Record<string, unknown>;
}

export interface CastRelocation {
  id: string;
  actorId: string;
  name: string;
  fromChunk: [number, number];
  departedEntityId?: string;
  /** 角色离开原区块时触发的 flag（提醒建造师在新区块绝不要复用这个已为 true 的 flag 作为 disappearIfFlag） */
  leaveFlag?: string;
  targetRegion?: string;
  targetChunk: [number, number];
  arrivalNote: string;
  appearance?: WorldEntity["appearance"];
  status: "pending" | "placed" | "met";
  placedInChunk?: string;
  placedChunk?: [number, number];
  placedTile?: [number, number];
  placedEntityId?: string;
  ts: number;
}

export interface PriorityDestination {
  id: string;
  targetChunk: [number, number];
  regionId?: string;
  reason: string;
  priority: number;
  source: "quest" | "npc_move" | "dialogue" | "agent_tool" | "player_frontier";
  ts: number;
}

export interface LlmErrorNotice {
  code?: number;
  message: string;
  fatal?: boolean;
}

export interface RuntimeWorldOverlay {
  departedEntityIds: string[];
  castRelocations: CastRelocation[];
  dynamicQuests: QuestStep[];
  priorityTargets: [number, number][];
  /** 已通过 NPC 对话/约定发现的任务 id（BotW 式零开局任务机制核心状态） */
  discoveredQuestIds?: string[];
  /** 当前置顶追踪的任务 id */
  pinnedQuestId?: string | null;
  /** 后台 LLM 遇到 401/402 等致命鉴权/余额错误时的简洁通知 */
  llmError?: LlmErrorNotice | null;
  /** 后台 Agent 生成/预热是否处于暂停状态 */
  agentsPaused?: boolean;
  /** Agent 自定义机制持久状态（按 mechanicId / panelId 命名空间隔离） */
  customState?: Record<string, Record<string, unknown>>;
  /** Agent 机制动态计算生效的战斗/移动规则修正 */
  combatModifiers?: CombatRuleModifiers;
}

export function chunkKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

export function chunkPath(cx: number, cy: number): string {
  return `map/chunks/c_${cx}_${cy}.chunk.ts`;
}
