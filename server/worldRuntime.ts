/**
 * 世界运行态中枢：玩家实时快照 + 有序事件队列（分角色消费游标）+ 人物去向表（Cast Registry）+
 * 动态线索层 + 剧情/方向驱动的区块优先预热调度器。
 */

import { CompiledWorld } from "./compiler";
import { clampCombatRuleModifiers, isTilePassableInChunk } from "../shared/world/validator";
import { hasAgentGeneratedOuterChunk, hasAgentOriginEntities } from "../shared/world/shrineOrigin";
import {
  CHUNK_SIZE,
  CastRelocation,
  ChunkData,
  CombatRuleModifiers,
  Dir,
  LlmErrorNotice,
  MechanicPatchResult,
  PlayerCharacterId,
  PlayerSnapshot,
  PriorityDestination,
  QuestStep,
  RegionsData,
  RuntimeWorldOverlay,
  WorldEffect,
  WorldEvent,
  WorldEventType,
  chunkKey,
} from "../shared/world/types";

const DIR_ZH: Record<"up" | "down" | "left" | "right", string> = {
  up: "北",
  down: "南",
  left: "西",
  right: "东",
};

export function describeOffsetFrom(fromCx: number, fromCy: number, toCx: number, toCy: number): string {
  const dx = toCx - fromCx;
  const dy = toCy - fromCy;
  if (dx === 0 && dy === 0) return "当前区块";
  const parts: string[] = [];
  if (dy < 0) parts.push(`北${-dy}`);
  else if (dy > 0) parts.push(`南${dy}`);
  if (dx < 0) parts.push(`西${-dx}`);
  else if (dx > 0) parts.push(`东${dx}`);
  return parts.join("");
}

/** 根据 regionId 或显式 chunk 解析目标区块坐标 */
export function resolveDestinationChunk(
  regions: RegionsData | null,
  opts: { regionId?: string; chunk?: [number, number] },
): { chunk: [number, number]; regionId?: string; regionName?: string } | null {
  if (Array.isArray(opts.chunk) && opts.chunk.length === 2 && Number.isFinite(opts.chunk[0]) && Number.isFinite(opts.chunk[1])) {
    const cx = Math.round(opts.chunk[0]);
    const cy = Math.round(opts.chunk[1]);
    const reg = opts.regionId
      ? regions?.regions.find((r) => r.id === opts.regionId)
      : regions?.regions.find((r) => Math.hypot(cx - r.center[0], cy - r.center[1]) <= r.radius + 0.5);
    return { chunk: [cx, cy], regionId: opts.regionId ?? reg?.id, regionName: reg?.name };
  }
  if (opts.regionId && regions?.regions?.length) {
    const reg = regions.regions.find((r) => r.id === opts.regionId);
    if (reg) {
      return {
        chunk: [Math.round(reg.center[0]), Math.round(reg.center[1])],
        regionId: reg.id,
        regionName: reg.name,
      };
    }
  }
  return null;
}

export type OpeningResumeStep =
  | "plan_world"
  | "bootstrap_first_chunk"
  | "populate_origin"
  | "ready";

/**
 * 判定当前已编译世界处于开局三段式编排的哪个待续阶段（纯函数，便于恢复中断开局与 0-API 测试）：
 * - 缺 regions 或 story -> "plan_world"（需执行 Phase 1 -> 2 -> 3）
 * - regions+story 已落盘、起始神社 (0,0) 尚无实体、且尚无外围首站邻块 -> "bootstrap_first_chunk"（跳过 Phase 1，执行 Phase 2 -> 3）
 * - regions+story 与首站邻块均已落盘，但起始神社 (0,0) 仍无实体 -> "populate_origin"（跳过 Phase 1&2，仅执行 Phase 3）
 * - 否则 -> "ready"
 */
export function resolveOpeningResumeStep(compiled: CompiledWorld): OpeningResumeStep {
  if (!compiled.regions || !compiled.story) return "plan_world";
  if (hasAgentOriginEntities(compiled.chunks["0,0"])) return "ready";
  if (!hasAgentGeneratedOuterChunk(compiled.chunks)) return "bootstrap_first_chunk";
  return "populate_origin";
}

/**
 * 判断在从本地存档恢复后，是否需要继续完成被中断的开局阶段。
 * 无 API Key、后台 Agent 已暂停（如 ?noPrefetch=1）或存在致命 LLM 错误时严格返回 false（零开销保护）。
 */
export function shouldResumeOpeningOnRestore(
  compiled: CompiledWorld,
  opts: { hasApiKey: boolean; agentsPaused: boolean; hasFatalLlmError: boolean },
): boolean {
  if (!opts.hasApiKey || opts.agentsPaused || opts.hasFatalLlmError) return false;
  return resolveOpeningResumeStep(compiled) !== "ready";
}

/**
 * R2-3 / R3-5: 判断总导演是否已完成开局初始化（开局 directorPromise 已收敛，且 map/regions.ts + bible/story.ts + 起始神社 c_0_0.chunk.ts 的 Agent 开场实体均已就绪）。
 * 与前端 isClientDirectorInitReady 严格对齐：即使首站外围区块已落地，只要起始神社 (0,0) 仍无 Agent 布置的人物/事件（仅含 seed_* 风物），即视为未完成开局。
 */
export function isDirectorInitReady(compiled: CompiledWorld, directorInitPending = false): boolean {
  if (directorInitPending) return false;
  if (!compiled.regions || !compiled.story) return false;
  return hasAgentOriginEntities(compiled.chunks["0,0"]);
}

export interface OpeningSequenceRunnerDeps {
  getCompiled: () => CompiledWorld;
  isAborted: () => boolean;
  isPausedOrFatal: () => boolean;
  runPlanWorld: () => Promise<{ ok: boolean; touched?: string[] }>;
  runBootstrapChunk: (cx: number, cy: number) => Promise<{ ok: boolean; touched?: string[] }>;
  runPopulateOrigin: () => Promise<{ ok: boolean; touched?: string[] }>;
  runOriginFallbackBuilder: () => Promise<{ ok: boolean; touched?: string[] }>;
  applyCommit: (touched: string[] | undefined) => Promise<void>;
  onBootstrapChunkStart?: (cx: number, cy: number) => void;
}

export interface OpeningSequenceResult {
  initialStep: OpeningResumeStep;
  finalStep: OpeningResumeStep;
  ranSteps: ("plan_world" | "bootstrap_first_chunk" | "populate_origin" | "origin_fallback")[];
}

/**
 * 阶段幂等的开局三段式执行器（供服务端 kickOffDirectorAndShrineEntities 与 0-API 单元测试共用）。
 * 根据 resolveOpeningResumeStep 自动跳过已完成阶段，只补跑剩余未完成阶段。
 */
export async function runOpeningSequence(deps: OpeningSequenceRunnerDeps): Promise<OpeningSequenceResult> {
  const ranSteps: OpeningSequenceResult["ranSteps"] = [];
  const initialStep = resolveOpeningResumeStep(deps.getCompiled());
  if (initialStep === "ready") {
    return { initialStep, finalStep: "ready", ranSteps };
  }

  // Phase 1: 宏观区域与剧本
  if (initialStep === "plan_world") {
    if (deps.isAborted() || deps.isPausedOrFatal()) {
      return { initialStep, finalStep: resolveOpeningResumeStep(deps.getCompiled()), ranSteps };
    }
    ranSteps.push("plan_world");
    const planRes = await deps.runPlanWorld();
    if (planRes.ok && !deps.isAborted()) {
      await deps.applyCommit(planRes.touched);
    }
    const afterPlan = deps.getCompiled();
    if (deps.isAborted() || !afterPlan.regions || !afterPlan.story) {
      return { initialStep, finalStep: resolveOpeningResumeStep(afterPlan), ranSteps };
    }
  }

  // Phase 2: 定向快速落地紧邻 (0,0) 的唯一首站邻块
  if (resolveOpeningResumeStep(deps.getCompiled()) === "bootstrap_first_chunk") {
    if (!deps.isAborted() && !deps.isPausedOrFatal()) {
      const [fcx, fcy] = pickBootstrapAdjacentChunk(deps.getCompiled());
      const fKey = chunkKey(fcx, fcy);
      if (!deps.getCompiled().chunks[fKey]) {
        deps.onBootstrapChunkStart?.(fcx, fcy);
        ranSteps.push("bootstrap_first_chunk");
        const firstRes = await deps.runBootstrapChunk(fcx, fcy);
        if (firstRes.ok && !deps.isAborted()) {
          await deps.applyCommit(firstRes.touched);
        }
      }
    }
    if (deps.isAborted()) {
      return { initialStep, finalStep: resolveOpeningResumeStep(deps.getCompiled()), ranSteps };
    }
  }

  // Phase 3: 布置 (0,0) 起始神社开场人物
  if (!hasAgentOriginEntities(deps.getCompiled().chunks["0,0"]) && !deps.isAborted() && !deps.isPausedOrFatal()) {
    ranSteps.push("populate_origin");
    const originRes = await deps.runPopulateOrigin();
    if (originRes.ok && !deps.isAborted()) {
      await deps.applyCommit(originRes.touched);
    }
  }
  if (deps.isAborted()) {
    return { initialStep, finalStep: resolveOpeningResumeStep(deps.getCompiled()), ranSteps };
  }

  // 若 Director 尚未在 (0,0) 放置开场实体，在释放外围 Builder 门禁前先由 (0,0) 补位
  if (!hasAgentOriginEntities(deps.getCompiled().chunks["0,0"]) && !deps.isPausedOrFatal()) {
    for (let attempt = 0; attempt < 2 && !deps.isAborted() && !deps.isPausedOrFatal(); attempt++) {
      ranSteps.push("origin_fallback");
      const r0 = await deps.runOriginFallbackBuilder();
      if (r0.ok && !deps.isAborted()) {
        await deps.applyCommit(r0.touched);
        if (hasAgentOriginEntities(deps.getCompiled().chunks["0,0"])) break;
      }
    }
  }

  return { initialStep, finalStep: resolveOpeningResumeStep(deps.getCompiled()), ranSteps };
}

/**
 * 开局首站邻块选择器：根据导演刚落盘的 `bible/story.ts` 与 `map/regions.ts`，
 * 从当前已生成片区（含起始片区 `(0,0)/(0,1)/(1,0)`）的四向未生成前沿中，
 * 挑出最贴近首幕第一站的唯一 1 块前沿区块进行开局预热，绝不重复选中已有种子块。
 */
export function pickBootstrapAdjacentChunk(compiled: CompiledWorld): [number, number] {
  const existing = compiled.chunks ?? {};
  const frontierMap = new Map<string, [number, number]>();
  const seedKeys = Object.keys(existing).length > 0 ? Object.keys(existing) : ["0,0"];
  const dirs: [number, number][] = [[0, 1], [1, 0], [0, -1], [-1, 0]];
  for (const key of seedKeys) {
    const ch = existing[key];
    const [cx, cy] = ch ? [ch.cx, ch.cy] : key.split(",").map(Number);
    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      const nk = chunkKey(nx, ny);
      if (!existing[nk] && !frontierMap.has(nk)) {
        frontierMap.set(nk, [nx, ny]);
      }
    }
  }
  const frontier = Array.from(frontierMap.values());

  const pickClosestFrontier = (tcx: number, tcy: number): [number, number] | null => {
    if (tcx === 0 && tcy === 0) return null;
    if (frontier.length === 0) {
      if (Math.abs(tcy) >= Math.abs(tcx)) return [0, Math.sign(tcy)];
      return [Math.sign(tcx), 0];
    }
    const sorted = [...frontier].sort((a, b) => {
      const da = Math.abs(a[0] - tcx) + Math.abs(a[1] - tcy);
      const db = Math.abs(b[0] - tcx) + Math.abs(b[1] - tcy);
      if (da !== db) return da - db;
      const oa = Math.abs(a[0]) + Math.abs(a[1]);
      const ob = Math.abs(b[0]) + Math.abs(b[1]);
      if (oa !== ob) return oa - ob;
      // 保持与旧行为一致：同距时优先垂直方向（南/北）
      const aVert = a[0] === 0 ? 0 : 1;
      const bVert = b[0] === 0 ? 0 : 1;
      return aVert - bVert;
    });
    return sorted[0];
  };

  // 1) 优先看首幕（chapterIndex === 0）主线钩子指向的第一个非 (0,0) 目标
  const ch0Main = (compiled.story?.questChain ?? []).filter(
    (q) => (q.chapterIndex ?? 0) === 0 && (q.track ?? "main") === "main",
  );
  for (const q of ch0Main) {
    const step = pickClosestFrontier(q.targetChunk[0], q.targetChunk[1]);
    if (step) return step;
  }

  // 2) 其次看首幕任意非 (0,0) 钩子
  for (const q of compiled.story?.questChain ?? []) {
    const step = pickClosestFrontier(q.targetChunk[0], q.targetChunk[1]);
    if (step) return step;
  }

  // 3) 再次看 map/regions.ts 中距离 (0,0) 最近的非神社区域
  const nonOriginRegions = (compiled.regions?.regions ?? [])
    .filter((r) => Math.round(r.center[0]) !== 0 || Math.round(r.center[1]) !== 0)
    .sort((a, b) => (Math.abs(a.center[0]) + Math.abs(a.center[1])) - (Math.abs(b.center[0]) + Math.abs(b.center[1])));
  if (nonOriginRegions.length > 0) {
    const r0 = nonOriginRegions[0];
    const step = pickClosestFrontier(Math.round(r0.center[0]), Math.round(r0.center[1]));
    if (step) return step;
  }

  // 默认沿博丽神社正南鸟居主参道走出至最近的未生成前沿（若 (0,1) 已存在则为 (0,2)）
  return pickClosestFrontier(0, 2) ?? [0, 1];
}

/** 判断 (cx, cy) 是否与 chunks 中至少一个已生成区块四向（N/S/W/E）直接邻接 */
export function hasGeneratedOrthogonalNeighbor(
  chunks: Record<string, unknown>,
  cx: number,
  cy: number,
): boolean {
  if (cx === 0 && cy === 0) return true;
  return Boolean(
    chunks[chunkKey(cx, cy - 1)] ||
    chunks[chunkKey(cx, cy + 1)] ||
    chunks[chunkKey(cx - 1, cy)] ||
    chunks[chunkKey(cx + 1, cy)],
  );
}

/** 判断某已生成区块朝指定方向的边界是否至少有 1 格可步行出口 */
function chunkHasPassableEdge(chunk: unknown, dir: Dir, assets?: CompiledWorld["assets"]): boolean {
  if (!chunk || typeof chunk !== "object") return true;
  const c = chunk as ChunkData;
  if (!Array.isArray(c.ground) || c.ground.length < CHUNK_SIZE * CHUNK_SIZE) return true;
  for (let i = 0; i < CHUNK_SIZE; i++) {
    const [x, y] = dir === "n" ? [i, 0] : dir === "s" ? [i, CHUNK_SIZE - 1] : dir === "w" ? [0, i] : [CHUNK_SIZE - 1, i];
    if (isTilePassableInChunk(c, x, y, assets)) return true;
  }
  return false;
}

/**
 * 收集所有尚未生成、且与至少一个已生成区块四向直接邻接的“连通前沿”区块，
 * 并选出最贴近目标 (targetCx, targetCy) 的下一块前沿（跳过已在 inFlightKeys 或 skipKeys 中的格子）。
 * 严格保证新生成的区块永远与现有已生成区域直接联通，并优先从实际有可步行开口的边向外生长！
 */
export function findNextConnectedFrontierToward(
  chunks: Record<string, unknown>,
  targetCx: number,
  targetCy: number,
  playerCx: number,
  playerCy: number,
  excludeKeys: Set<string>,
  assets?: CompiledWorld["assets"],
): [number, number] | null {
  const frontier = new Map<string, { coords: [number, number]; hasWalkableNeighborEdge: boolean }>();
  const dirs: [number, number, Dir][] = [
    [0, -1, "n"],
    [0, 1, "s"],
    [-1, 0, "w"],
    [1, 0, "e"],
  ];
  for (const [k, chunkObj] of Object.entries(chunks)) {
    const parts = k.split(",");
    const cx = Number(parts[0]);
    const cy = Number(parts[1]);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    for (const [dx, dy, dir] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      const nk = chunkKey(nx, ny);
      if (chunks[nk] || excludeKeys.has(nk)) continue;
      const edgeOpen = chunkHasPassableEdge(chunkObj, dir, assets);
      const prev = frontier.get(nk);
      if (!prev) {
        frontier.set(nk, { coords: [nx, ny], hasWalkableNeighborEdge: edgeOpen });
      } else if (edgeOpen && !prev.hasWalkableNeighborEdge) {
        prev.hasWalkableNeighborEdge = true;
      }
    }
  }
  if (frontier.size === 0) return null;

  // 沿着从玩家当前位置到目标的曼哈顿踏脚石路径，给刚好落在踏脚石上的前沿额外加分，保持路径笔直自然
  const stones = computeSteppingStones(playerCx, playerCy, targetCx, targetCy, 16);
  const stoneOrder = new Map<string, number>();
  stones.forEach(([sx, sy], idx) => stoneOrder.set(chunkKey(sx, sy), idx));

  let best: [number, number] | null = null;
  let bestScore = Infinity;
  for (const [fk, { coords: [fx, fy], hasWalkableNeighborEdge }] of frontier.entries()) {
    const manhattanToTarget = Math.abs(targetCx - fx) + Math.abs(targetCy - fy);
    const euclidToTarget = Math.hypot(targetCx - fx, targetCy - fy);
    const distToPlayer = Math.abs(playerCx - fx) + Math.abs(playerCy - fy);
    const onStoneIdx = stoneOrder.get(fk);
    // 主排序：优先从实际可步行开口的边向外生长；离目标越近越好；同距离优先踏脚石与更靠近玩家
    const score =
      (hasWalkableNeighborEdge ? 0 : 10000) +
      manhattanToTarget * 100 +
      euclidToTarget * 10 +
      (onStoneIdx !== undefined ? -25 + onStoneIdx : 0) +
      distToPlayer * 0.5;
    if (score < bestScore) {
      bestScore = score;
      best = [fx, fy];
    }
  }
  return best;
}

/**
 * 计算从起点区块 (fromCx, fromCy) 朝向目标区块 (toCx, toCy) 的曼哈顿踏脚石路径（含终点，不含起点）。
 * 用于沿剧情/约定方向由近及远连通生长，避免在迷雾远处生成孤岛而玩家眼前却没路。
 */
export function computeSteppingStones(
  fromCx: number,
  fromCy: number,
  toCx: number,
  toCy: number,
  maxSteps = 10,
): [number, number][] {
  const path: [number, number][] = [];
  let cx = fromCx;
  let cy = fromCy;
  let steps = 0;
  while ((cx !== toCx || cy !== toCy) && steps < maxSteps) {
    const dx = toCx - cx;
    const dy = toCy - cy;
    // 优先沿距离更大的轴推进，使路径自然贴近直线
    if (Math.abs(dy) >= Math.abs(dx) && dy !== 0) {
      cy += Math.sign(dy);
    } else if (dx !== 0) {
      cx += Math.sign(dx);
    }
    path.push([cx, cy]);
    steps++;
  }
  return path;
}

export function createDefaultPlayerSnapshot(character: PlayerCharacterId): PlayerSnapshot {
  return {
    character,
    position: { cx: 0, cy: 0, tx: 7, ty: 9, lx: 7, ly: 9, dir: "down" },
    nearbyEntities: [],
    activeQuestId: null,
    activeQuestTitle: null,
    discoveredQuestIds: [],
    pinnedQuestId: null,
    flags: [],
    inventory: [],
    clues: [],
    gauges: {},
    unlockedMechanics: [],
    unlockedPanels: [],
    inDialogueWith: null,
    exploredChunks: ["0,0"],
    updatedAt: Date.now(),
  };
}

export class WorldRuntimeState {
  public player: PlayerSnapshot;
  private events: WorldEvent[] = [];
  private nextSeq = 1;
  private consumerCursors = new Map<string, number>();

  /** 已从原区块离场的实体 id（避免角色说完“我去湖边等你”还僵立在原地） */
  public departedEntityIds = new Set<string>();
  /** 正在迁移或已抵达新区块的角色档案 */
  public castRelocations: CastRelocation[] = [];
  /** 运行期由对话/工具即时激活的动态任务步骤（免等下一轮全量编译） */
  public dynamicQuests: QuestStep[] = [];
  /** 已通过 NPC 对话/人物约定正式发现的任务 id（BotW 式零开局任务机制核心集合） */
  public discoveredQuestIds = new Set<string>();
  /** 玩家当前手动置顶追踪的任务 id */
  public pinnedQuestId: string | null = null;
  /** 后台 LLM 致命错误通知（如 401/402 余额不足），供前端展示清晰横幅并暂停后台重试 */
  public llmError: LlmErrorNotice | null = null;
  /** 后台 Agent 生成/预热暂停开关（用于零成本回归测试与致命错误保护） */
  public agentsPaused = false;
  /** 高优先级预热目的地（任务目标、NPC 约定地、对话指向地、Agent 显式指定） */
  public priorityDestinations: PriorityDestination[] = [];
  /** Agent 自定义机制/UI 持久状态（按 mechanicId / panelId 命名空间隔离） */
  public customState: Record<string, Record<string, unknown>> = {};
  /** Agent 机制在 QuickJS-WASM 中实时计算的战斗/移动规则修正 */
  public combatModifiers: CombatRuleModifiers | null = null;

  constructor(character: PlayerCharacterId = "reimu") {
    this.player = createDefaultPlayerSnapshot(character);
  }

  public reset(character: PlayerCharacterId): void {
    this.player = createDefaultPlayerSnapshot(character);
    this.events = [];
    this.nextSeq = 1;
    this.consumerCursors.clear();
    this.departedEntityIds.clear();
    this.castRelocations = [];
    this.dynamicQuests = [];
    this.discoveredQuestIds.clear();
    this.pinnedQuestId = null;
    this.llmError = null;
    this.agentsPaused = false;
    this.priorityDestinations = [];
    this.customState = {};
    this.combatModifiers = null;
  }

  public updatePlayerSnapshot(patch: Partial<PlayerSnapshot>): void {
    if (Array.isArray(patch.discoveredQuestIds)) {
      for (const id of patch.discoveredQuestIds) {
        if (typeof id === "string" && id) this.discoveredQuestIds.add(id);
      }
    }
    if (patch.pinnedQuestId !== undefined) {
      this.pinnedQuestId = patch.pinnedQuestId ?? null;
    }
    if (patch.customState && typeof patch.customState === "object") {
      for (const [ns, val] of Object.entries(patch.customState)) {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          this.customState[ns] = { ...(this.customState[ns] ?? {}), ...val };
        }
      }
    }
    if (patch.combatModifiers !== undefined) {
      this.combatModifiers = clampCombatRuleModifiers(patch.combatModifiers) ?? null;
    }
    this.player = {
      ...this.player,
      ...patch,
      discoveredQuestIds: [...this.discoveredQuestIds],
      pinnedQuestId: this.pinnedQuestId,
      customState: this.cloneCustomState(),
      ...(this.combatModifiers ? { combatModifiers: { ...this.combatModifiers } } : { combatModifiers: undefined }),
      position: patch.position ? { ...this.player.position, ...patch.position } : this.player.position,
      updatedAt: Date.now(),
    };
  }

  private cloneCustomState(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(this.customState)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        out[k] = { ...v };
      }
    }
    return out;
  }

  /** 读取某个机制或面板的合并持久状态（自动以 compiled.mechanics[id].initialState 兜底） */
  public getMechanicState(namespaceId: string, compiled?: CompiledWorld): Record<string, unknown> {
    const init = compiled?.mechanics?.[namespaceId]?.initialState;
    return {
      ...(init && typeof init === "object" && !Array.isArray(init) ? init : {}),
      ...(this.customState[namespaceId] ?? {}),
    };
  }

  /** 将 QuickJS-WASM 沙箱返回的 MechanicPatchResult 应用到世界运行态 */
  public applyMechanicPatch(
    compiled: CompiledWorld,
    namespaceId: string,
    patch: MechanicPatchResult,
    context?: { entityId?: string; entityName?: string; chunk?: [number, number] },
  ): { overlayChanged: boolean; wakeDirector: boolean; wakeReason?: string } {
    let overlayChanged = false;
    let wakeDirector = false;
    let wakeReason: string | undefined;
    if (!patch || typeof patch !== "object") {
      return { overlayChanged, wakeDirector };
    }

    if (patch.state && typeof patch.state === "object" && !Array.isArray(patch.state)) {
      const base = this.getMechanicState(namespaceId, compiled);
      this.customState[namespaceId] = { ...base, ...patch.state };
      this.player.customState = this.cloneCustomState();
      overlayChanged = true;
    }

    // 查表获取已知仪表盘的上下限（若有声明）
    const gaugeBounds = new Map<string, { min: number; max: number; initial: number }>();
    for (const m of Object.values(compiled.mechanics ?? {})) {
      for (const g of m.gauges ?? []) {
        gaugeBounds.set(g.id, { min: g.min, max: g.max, initial: g.initial });
      }
    }
    const clampGauge = (id: string, val: number) => {
      const b = gaugeBounds.get(id);
      return b ? Math.max(b.min, Math.min(b.max, val)) : val;
    };

    if (patch.gaugeDelta && typeof patch.gaugeDelta === "object") {
      for (const [k, delta] of Object.entries(patch.gaugeDelta)) {
        if (typeof delta !== "number" || !Number.isFinite(delta)) continue;
        const cur = typeof this.player.gauges[k] === "number"
          ? this.player.gauges[k]
          : (gaugeBounds.get(k)?.initial ?? 0);
        this.player.gauges[k] = clampGauge(k, cur + delta);
        overlayChanged = true;
      }
    }

    if (patch.gaugeSet && typeof patch.gaugeSet === "object") {
      for (const [k, val] of Object.entries(patch.gaugeSet)) {
        if (typeof val !== "number" || !Number.isFinite(val)) continue;
        this.player.gauges[k] = clampGauge(k, val);
        overlayChanged = true;
      }
    }

    if (patch.flags && typeof patch.flags === "object") {
      const flagSet = new Set(this.player.flags);
      for (const [flag, enabled] of Object.entries(patch.flags)) {
        if (!flag) continue;
        if (enabled) flagSet.add(flag);
        else flagSet.delete(flag);
        overlayChanged = true;
      }
      this.player.flags = [...flagSet];
    }

    if (Array.isArray(patch.giveItems) && patch.giveItems.length > 0) {
      for (const item of patch.giveItems) {
        if (!item?.id) continue;
        if (!this.player.inventory.some((i) => i.id === item.id)) {
          this.player.inventory.push({
            id: item.id,
            name: item.name,
            kind: item.kind,
            desc: item.desc,
          });
          overlayChanged = true;
        }
      }
    }

    if (Array.isArray(patch.consumeItemIds) && patch.consumeItemIds.length > 0) {
      for (const cid of patch.consumeItemIds) {
        const idx = this.player.inventory.findIndex((i) => i.id === cid);
        if (idx >= 0) {
          this.player.inventory.splice(idx, 1);
          overlayChanged = true;
        }
      }
    }

    if (Array.isArray(patch.addClues) && patch.addClues.length > 0) {
      for (const clue of patch.addClues) {
        if (!clue?.id) continue;
        if (!this.player.clues.some((c) => c.id === clue.id)) {
          this.player.clues.push({
            id: clue.id,
            title: clue.title,
            region: clue.region,
            summary: clue.summary,
          });
          overlayChanged = true;
        }
      }
    }

    if (patch.combatModifiers && typeof patch.combatModifiers === "object") {
      const clamped = clampCombatRuleModifiers(patch.combatModifiers);
      if (clamped) {
        const nextMods =
          clampCombatRuleModifiers({
            ...(this.combatModifiers ?? {}),
            ...clamped,
          }) ?? clamped;
        const prevMods = this.combatModifiers;
        const changed =
          !prevMods ||
          prevMods.playerDamageMultiplier !== nextMods.playerDamageMultiplier ||
          prevMods.playerSpeedMultiplier !== nextMods.playerSpeedMultiplier ||
          prevMods.playerDefenseMultiplier !== nextMods.playerDefenseMultiplier ||
          prevMods.spiritRegenMultiplier !== nextMods.spiritRegenMultiplier ||
          prevMods.dodgeCooldownMultiplier !== nextMods.dodgeCooldownMultiplier ||
          prevMods.enemyBulletSpeedMultiplier !== nextMods.enemyBulletSpeedMultiplier ||
          prevMods.label !== nextMods.label;
        if (changed) {
          this.combatModifiers = nextMods;
          this.player.combatModifiers = { ...nextMods };
          overlayChanged = true;
        }
      }
    }

    if (Array.isArray(patch.effects) && patch.effects.length > 0) {
      const efRes = this.applyEffects(compiled, patch.effects, {
        entityId: context?.entityId,
        entityName: context?.entityName,
        chunk: context?.chunk ?? [this.player.position.cx, this.player.position.cy],
      });
      if (efRes.overlayChanged) overlayChanged = true;
      if (efRes.wakeDirector) {
        wakeDirector = true;
        wakeReason = efRes.wakeReason;
      }
    }

    if (typeof patch.logMessage === "string" && patch.logMessage.trim()) {
      this.pushEvent({
        type: "mechanic_action",
        importance: "normal",
        summary: `[${namespaceId}] ${patch.logMessage.trim()}`,
        payload: { namespaceId, logMessage: patch.logMessage.trim() },
      });
    }

    this.player.updatedAt = Date.now();
    return { overlayChanged, wakeDirector, wakeReason };
  }

  /** 从本地存档恢复完整的运行态世界覆盖层（A-5） */
  public restoreRuntimeOverlay(
    overlay: (Partial<RuntimeWorldOverlay> & { gauges?: Record<string, number> }) | undefined,
  ): void {
    if (!overlay || typeof overlay !== "object") return;
    if (Array.isArray(overlay.departedEntityIds)) {
      this.departedEntityIds = new Set(overlay.departedEntityIds.filter((x): x is string => typeof x === "string" && x.length > 0));
    }
    if (Array.isArray(overlay.castRelocations)) {
      this.castRelocations = overlay.castRelocations.slice();
    }
    if (Array.isArray(overlay.dynamicQuests)) {
      this.dynamicQuests = overlay.dynamicQuests.slice();
    }
    if (Array.isArray(overlay.discoveredQuestIds)) {
      this.discoveredQuestIds = new Set(overlay.discoveredQuestIds.filter((x): x is string => typeof x === "string" && x.length > 0));
    }
    for (const q of this.dynamicQuests) {
      if (q?.id) this.discoveredQuestIds.add(q.id);
    }
    if (overlay.pinnedQuestId !== undefined) {
      this.pinnedQuestId = overlay.pinnedQuestId ?? null;
    }
    if (overlay.gauges && typeof overlay.gauges === "object") {
      this.player.gauges = { ...overlay.gauges };
    }
    if (overlay.customState && typeof overlay.customState === "object") {
      this.customState = {};
      for (const [ns, val] of Object.entries(overlay.customState)) {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          this.customState[ns] = { ...val };
        }
      }
    }
    if (overlay.combatModifiers !== undefined) {
      this.combatModifiers = clampCombatRuleModifiers(overlay.combatModifiers) ?? null;
    }
    this.player.discoveredQuestIds = [...this.discoveredQuestIds];
    this.player.pinnedQuestId = this.pinnedQuestId;
    this.player.customState = this.cloneCustomState();
    this.player.combatModifiers = this.combatModifiers ? { ...this.combatModifiers } : undefined;
  }

  public pushEvent(input: {
    type: WorldEventType;
    importance?: "low" | "normal" | "high";
    cx?: number;
    cy?: number;
    lx?: number;
    ly?: number;
    summary: string;
    payload?: Record<string, unknown>;
  }): WorldEvent {
    const ev: WorldEvent = {
      seq: this.nextSeq++,
      ts: Date.now(),
      type: input.type,
      importance: input.importance ?? "normal",
      cx: input.cx ?? this.player.position.cx,
      cy: input.cy ?? this.player.position.cy,
      lx: input.lx ?? this.player.position.lx,
      ly: input.ly ?? this.player.position.ly,
      summary: input.summary,
      payload: input.payload,
    };
    this.events.push(ev);
    if (this.events.length > 500) {
      this.events.splice(0, this.events.length - 500);
    }
    return ev;
  }

  public getLatestSeq(): number {
    return this.nextSeq - 1;
  }

  public getCursor(consumerId: string): number {
    return this.consumerCursors.get(consumerId) ?? 0;
  }

  public peekUnread(consumerId: string, limit = 40): WorldEvent[] {
    const cursor = this.getCursor(consumerId);
    const unread = this.events.filter((e) => e.seq > cursor);
    return unread.length > limit ? unread.slice(-limit) : unread;
  }

  public markConsumed(consumerId: string, upToSeq = this.getLatestSeq()): void {
    const prev = this.getCursor(consumerId);
    if (upToSeq > prev) {
      this.consumerCursors.set(consumerId, upToSeq);
    }
  }

  public getRecentEvents(limit = 40): WorldEvent[] {
    return this.events.slice(-limit);
  }

  public recordEntityDeparture(entityId: string, name?: string, fromChunk?: [number, number], message?: string): void {
    if (!entityId) return;
    this.departedEntityIds.add(entityId);
    this.pushEvent({
      type: "npc_departed",
      importance: "normal",
      cx: fromChunk?.[0] ?? this.player.position.cx,
      cy: fromChunk?.[1] ?? this.player.position.cy,
      summary: message || `${name ?? entityId} 离开了当前区块`,
      payload: { entityId, name, fromChunk },
    });
  }

  public recordRelocation(
    compiled: CompiledWorld,
    opts: {
      actorId?: string;
      entityId?: string;
      leaveFlag?: string;
      name: string;
      fromChunk: [number, number];
      targetRegion?: string;
      targetChunk?: [number, number];
      arrivalNote: string;
      appearance?: CastRelocation["appearance"];
    },
  ): CastRelocation | null {
    const resolved = resolveDestinationChunk(compiled.regions, {
      regionId: opts.targetRegion,
      chunk: opts.targetChunk,
    });
    if (opts.entityId) {
      this.departedEntityIds.add(opts.entityId);
    }
    if (!resolved) return null;

    // 推断角色离场时所用的 flag，防止目标区块的 Builder 复用该已为 true 的 flag 导致角色一出场就隐身
    let inferredLeaveFlag = opts.leaveFlag;
    if (!inferredLeaveFlag && opts.entityId) {
      const srcChunk = compiled.chunks[chunkKey(opts.fromChunk[0], opts.fromChunk[1])];
      const srcEnt = srcChunk?.entities?.find((e) => e.id === opts.entityId);
      if (srcEnt?.disappearIfFlag) inferredLeaveFlag = srcEnt.disappearIfFlag;
    }

    const actorId = opts.actorId || opts.entityId || opts.name;
    // 同角色若已有未碰面的迁移计划，更新到最新目的地
    const existingIdx = this.castRelocations.findIndex(
      (r) => r.actorId === actorId && r.status !== "met",
    );
    const entry: CastRelocation = {
      id: `reloc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      actorId,
      name: opts.name,
      fromChunk: opts.fromChunk,
      departedEntityId: opts.entityId,
      ...(inferredLeaveFlag ? { leaveFlag: inferredLeaveFlag } : {}),
      targetRegion: resolved.regionId,
      targetChunk: resolved.chunk,
      arrivalNote: opts.arrivalNote,
      appearance: opts.appearance,
      status: "pending",
      ts: Date.now(),
    };
    if (existingIdx >= 0) {
      this.castRelocations[existingIdx] = entry;
    } else {
      this.castRelocations.push(entry);
    }

    this.addPriorityDestination(compiled, {
      regionId: resolved.regionId,
      chunk: resolved.chunk,
      reason: `${opts.name} 约定前往 ${resolved.regionName ?? `(${resolved.chunk[0]},${resolved.chunk[1]})`}`,
      priority: 95,
      source: "npc_move",
    });

    this.pushEvent({
      type: "npc_relocated",
      importance: "high",
      cx: opts.fromChunk[0],
      cy: opts.fromChunk[1],
      summary: `${opts.name} 离开 (${opts.fromChunk[0]},${opts.fromChunk[1]})，前往 ${resolved.regionName ?? ""} (${resolved.chunk[0]},${resolved.chunk[1]})：${opts.arrivalNote}`,
      payload: {
        actorId,
        departedEntityId: opts.entityId,
        targetRegion: resolved.regionId,
        targetChunk: resolved.chunk,
        arrivalNote: opts.arrivalNote,
        targetAlreadyGenerated: Boolean(compiled.chunks[chunkKey(resolved.chunk[0], resolved.chunk[1])]),
      },
    });
    return entry;
  }

  public activateDynamicQuest(
    compiled: CompiledWorld,
    step: Omit<QuestStep, "chapterIndex" | "targetChunk"> & { chapterIndex?: number; targetChunk?: [number, number] },
    source?: { sourceNpcId?: string; sourceNpcName?: string; discoveredVia?: "npc_dialogue" | "rendezvous" },
  ): QuestStep | null {
    const resolved = resolveDestinationChunk(compiled.regions, {
      regionId: step.targetRegion,
      chunk: step.targetChunk,
    });
    const targetChunk: [number, number] = resolved?.chunk ?? step.targetChunk ?? [this.player.position.cx, this.player.position.cy];
    const normalized: QuestStep = {
      ...step,
      chapterIndex: step.chapterIndex ?? 0,
      targetRegion: resolved?.regionId ?? step.targetRegion,
      targetChunk,
      ...(step.sourceNpcId ?? source?.sourceNpcId ? { sourceNpcId: step.sourceNpcId ?? source?.sourceNpcId } : {}),
      ...(step.sourceNpcName ?? source?.sourceNpcName ? { sourceNpcName: step.sourceNpcName ?? source?.sourceNpcName } : {}),
      discoveredVia: step.discoveredVia ?? source?.discoveredVia ?? "npc_dialogue",
    };
    const idx = this.dynamicQuests.findIndex((q) => q.id === normalized.id);
    if (idx >= 0) this.dynamicQuests[idx] = normalized;
    else this.dynamicQuests.push(normalized);

    this.discoveredQuestIds.add(normalized.id);
    this.player.discoveredQuestIds = [...this.discoveredQuestIds];
    if (!this.pinnedQuestId) {
      this.pinnedQuestId = normalized.id;
      this.player.pinnedQuestId = this.pinnedQuestId;
    }

    this.addPriorityDestination(compiled, {
      regionId: normalized.targetRegion,
      chunk: normalized.targetChunk,
      reason: `任务「${normalized.title}」指向 ${normalized.targetName}`,
      priority: (normalized.track ?? "main") === "main" ? 92 : 72,
      source: "quest",
    });

    this.pushEvent({
      type: "quest_activated",
      importance: "normal",
      summary: `激活新线索「${normalized.title}」→ (${targetChunk[0]},${targetChunk[1]}) ${normalized.targetName}`,
      payload: {
        questId: normalized.id,
        targetChunk,
        targetRegion: normalized.targetRegion,
        sourceNpcId: normalized.sourceNpcId,
        sourceNpcName: normalized.sourceNpcName,
      },
    });
    return normalized;
  }

  public addPriorityDestination(
    compiled: CompiledWorld,
    opts: {
      regionId?: string;
      chunk?: [number, number];
      reason: string;
      priority: number;
      source: PriorityDestination["source"];
    },
  ): PriorityDestination | null {
    const resolved = resolveDestinationChunk(compiled.regions, { regionId: opts.regionId, chunk: opts.chunk });
    if (!resolved) return null;
    const key = `${resolved.chunk[0]},${resolved.chunk[1]}`;
    const existing = this.priorityDestinations.find((d) => `${d.targetChunk[0]},${d.targetChunk[1]}` === key);
    if (existing) {
      existing.priority = Math.max(existing.priority, opts.priority);
      existing.reason = opts.priority >= existing.priority ? opts.reason : existing.reason;
      existing.regionId = resolved.regionId ?? existing.regionId;
      existing.ts = Date.now();
      return existing;
    }
    const item: PriorityDestination = {
      id: `prio_${key}_${Date.now().toString(36)}`,
      targetChunk: resolved.chunk,
      regionId: resolved.regionId,
      reason: opts.reason,
      priority: opts.priority,
      source: opts.source,
      ts: Date.now(),
    };
    this.priorityDestinations.push(item);
    return item;
  }

  /** 执行对话选项或机制动作附带的 WorldEffect[]，返回是否需要提醒 Director */
  public applyEffects(
    compiled: CompiledWorld,
    effects: WorldEffect[],
    context: { entityId?: string; entityName?: string; chunk: [number, number] },
  ): { wakeDirector: boolean; wakeReason?: string; overlayChanged: boolean } {
    let wakeDirector = false;
    let wakeReason: string | undefined;
    let overlayChanged = false;

    for (const ef of effects) {
      if (!ef || typeof ef !== "object") continue;
      if (ef.type === "entity_leave") {
        const eid = ef.entityId ?? context.entityId;
        if (eid) {
          this.recordEntityDeparture(eid, context.entityName, context.chunk, ef.message);
          overlayChanged = true;
        }
      } else if (ef.type === "move_npc") {
        const reloc = this.recordRelocation(compiled, {
          actorId: ef.actorId,
          entityId: ef.entityId ?? context.entityId,
          name: ef.name || context.entityName || "NPC",
          fromChunk: context.chunk,
          targetRegion: ef.targetRegion,
          targetChunk: ef.targetChunk,
          arrivalNote: ef.arrivalNote,
          appearance: ef.appearance,
        });
        if (reloc) {
          this.discoveredQuestIds.add(`rendezvous_${reloc.actorId}`);
          this.player.discoveredQuestIds = [...this.discoveredQuestIds];
          overlayChanged = true;
          const targetKey = chunkKey(reloc.targetChunk[0], reloc.targetChunk[1]);
          if (compiled.chunks[targetKey]) {
            wakeDirector = true;
            wakeReason = `${reloc.name} 按约定前往已生成的区块 (${reloc.targetChunk[0]},${reloc.targetChunk[1]})，请在该区块安排其现身与续接对话`;
          }
        }
      } else if (ef.type === "activate_quest") {
        if (ef.quest) {
          this.activateDynamicQuest(compiled, ef.quest, {
            sourceNpcId: context.entityId,
            sourceNpcName: context.entityName,
            discoveredVia: "npc_dialogue",
          });
          overlayChanged = true;
        } else if (ef.questId) {
          this.discoveredQuestIds.add(ef.questId);
          this.player.discoveredQuestIds = [...this.discoveredQuestIds];
          if (!this.pinnedQuestId) {
            this.pinnedQuestId = ef.questId;
            this.player.pinnedQuestId = this.pinnedQuestId;
          }
          const found = compiled.story?.questChain?.find((q) => q.id === ef.questId);
          if (found) {
            // 将来源 NPC 信息也附到 dynamicQuests 副本中，确保前端 Adventure Log 能展示委托人
            const withSource: QuestStep = {
              ...found,
              ...(context.entityId ? { sourceNpcId: found.sourceNpcId ?? context.entityId } : {}),
              ...(context.entityName ? { sourceNpcName: found.sourceNpcName ?? context.entityName } : {}),
              discoveredVia: found.discoveredVia ?? "npc_dialogue",
            };
            const existingIdx = this.dynamicQuests.findIndex((q) => q.id === withSource.id);
            if (existingIdx >= 0) this.dynamicQuests[existingIdx] = withSource;
            else this.dynamicQuests.push(withSource);
            this.addPriorityDestination(compiled, {
              regionId: found.targetRegion,
              chunk: found.targetChunk,
              reason: `激活任务「${found.title}」`,
              priority: (found.track ?? "main") === "main" ? 90 : 70,
              source: "quest",
            });
            this.pushEvent({
              type: "quest_activated",
              importance: "normal",
              cx: context.chunk[0],
              cy: context.chunk[1],
              summary: `从「${context.entityName ?? "NPC"}」接获线索「${found.title}」→ (${found.targetChunk[0]},${found.targetChunk[1]}) ${found.targetName}`,
              payload: { questId: found.id, sourceNpcId: context.entityId, sourceNpcName: context.entityName },
            });
          }
          overlayChanged = true;
        }
      } else if (ef.type === "prioritize_destination") {
        const added = this.addPriorityDestination(compiled, {
          regionId: ef.regionId,
          chunk: ef.chunk,
          reason: ef.reason || "对话/线索指向此方向",
          priority: 85,
          source: "dialogue",
        });
        if (added) {
          overlayChanged = true;
          this.pushEvent({
            type: "destination_promised",
            importance: "normal",
            cx: context.chunk[0],
            cy: context.chunk[1],
            summary: `对话线索指向目的地 (${added.targetChunk[0]},${added.targetChunk[1]})：${added.reason}`,
            payload: { targetChunk: added.targetChunk, regionId: added.regionId },
          });
        }
      } else if (ef.type === "emit_event") {
        this.pushEvent({
          type: "custom_event",
          importance: ef.wakeDirector ? "high" : "normal",
          cx: context.chunk[0],
          cy: context.chunk[1],
          summary: ef.summary,
          payload: { eventType: ef.eventType, ...(ef.data ?? {}) },
        });
        if (ef.wakeDirector) {
          wakeDirector = true;
          wakeReason = ef.summary;
        }
      }
    }
    return { wakeDirector, wakeReason, overlayChanged };
  }

  /**
   * 从已发现的活跃任务（BotW 原则：绝不把未通过 NPC 对话发现的潜伏 questChain 强行塞入预热）
   * 与当前区块实体的温和指向提取优先预热方向。
   */
  public seedPrioritiesFromCompiled(compiled: CompiledWorld): void {
    const done = new Set(this.player.flags);
    const storyDiscovered = (compiled.story?.questChain ?? []).filter((q) => this.discoveredQuestIds.has(q.id));
    const seenIds = new Set<string>();
    const steps: QuestStep[] = [];
    for (const q of [...this.dynamicQuests, ...storyDiscovered]) {
      if (seenIds.has(q.id)) continue;
      seenIds.add(q.id);
      steps.push(q);
    }
    const pCx = this.player.position.cx;
    const pCy = this.player.position.cy;

    let mainRank = 0;
    for (const q of steps) {
      if (done.has(q.completeFlag)) continue;
      const isMain = (q.track ?? "main") === "main";
      const isLocal = q.targetChunk[0] === pCx && q.targetChunk[1] === pCy;
      if (isLocal) continue;
      if (isMain) {
        const prio = Math.max(70, 96 - mainRank * 8);
        mainRank++;
        this.addPriorityDestination(compiled, {
          regionId: q.targetRegion,
          chunk: q.targetChunk,
          reason: `主线「${q.title}」→ ${q.targetName}`,
          priority: prio,
          source: "quest",
        });
      } else {
        this.addPriorityDestination(compiled, {
          regionId: q.targetRegion,
          chunk: q.targetChunk,
          reason: `${q.track === "rumor" ? "传闻" : "支线"}「${q.title}」`,
          priority: 62,
          source: "quest",
        });
      }
    }

    // 也扫描当前区块实体的 dialogue effects，提前把对话指向的目的地抬到高于“随机面朝方向”(P=86) 的高优先级，防止后台跑偏生无关区块
    const curChunk = compiled.chunks[chunkKey(pCx, pCy)];
    if (curChunk) {
      const scanEffects = (effects: WorldEffect[] | undefined) => {
        for (const ef of effects ?? []) {
          if (ef.type === "move_npc") {
            this.addPriorityDestination(compiled, {
              regionId: ef.targetRegion,
              chunk: ef.targetChunk,
              reason: `对话中「${ef.name}」即将前往此处`,
              priority: 90,
              source: "dialogue",
            });
          } else if (ef.type === "activate_quest") {
            if (ef.quest) {
              this.addPriorityDestination(compiled, {
                regionId: ef.quest.targetRegion,
                chunk: ef.quest.targetChunk,
                reason: `对话线索「${ef.quest.title ?? ef.quest.id}」指向此处`,
                priority: 90,
                source: "dialogue",
              });
            } else if (ef.questId) {
              const foundQ = compiled.story?.questChain?.find((q) => q.id === ef.questId);
              if (foundQ) {
                this.addPriorityDestination(compiled, {
                  regionId: foundQ.targetRegion,
                  chunk: foundQ.targetChunk,
                  reason: `对话线索「${foundQ.title}」指向此处`,
                  priority: 90,
                  source: "dialogue",
                });
              }
            }
          } else if (ef.type === "prioritize_destination") {
            this.addPriorityDestination(compiled, {
              regionId: ef.regionId,
              chunk: ef.chunk,
              reason: ef.reason || "开场对话指向此方向",
              priority: 89,
              source: "dialogue",
            });
          }
        }
      };
      for (const ent of curChunk.entities ?? []) {
        if (this.departedEntityIds.has(ent.id)) continue;
        for (const node of ent.dialogue ?? []) {
          scanEffects(node.effects);
          for (const ch of node.choices ?? []) {
            scanEffects(ch.effects);
          }
        }
      }
    }
  }

  /** 当新区块编译完成后，核对是否有待抵达的迁移角色已经顺利现身，自动标为 placed 并吸附真实坐标 */
  public reconcileCastWithCompiled(compiled: CompiledWorld): void {
    const flagSet = new Set(this.player.flags);
    for (const reloc of this.castRelocations) {
      if (reloc.status !== "pending") continue;
      for (const ch of Object.values(compiled.chunks)) {
        // 跳过出发区块本身
        if (ch.cx === reloc.fromChunk[0] && ch.cy === reloc.fromChunk[1]) continue;
        const matchesRegion = reloc.targetRegion && ch.region === reloc.targetRegion;
        const matchesChunk = ch.cx === reloc.targetChunk[0] && ch.cy === reloc.targetChunk[1];
        if (!matchesRegion && !matchesChunk) continue;
        const found = (ch.entities ?? []).find(
          (e) =>
            !this.departedEntityIds.has(e.id) &&
            !(e.disappearIfFlag && flagSet.has(e.disappearIfFlag)) &&
            ((e.actorId && e.actorId === reloc.actorId) || e.name === reloc.name),
        );
        if (found) {
          const oldTargetKey = chunkKey(reloc.targetChunk[0], reloc.targetChunk[1]);
          reloc.status = "placed";
          reloc.placedInChunk = chunkKey(ch.cx, ch.cy);
          reloc.placedChunk = [ch.cx, ch.cy];
          reloc.placedTile = [found.x, found.y];
          reloc.placedEntityId = found.id;
          reloc.targetChunk = [ch.cx, ch.cy];
          // 若角色已在该区域边缘区块实际现身，清理掉仅针对旧区域中心的 npc_move 预热项，避免无谓继续铺路
          if (oldTargetKey !== reloc.placedInChunk) {
            this.priorityDestinations = this.priorityDestinations.filter(
              (d) => !(d.source === "npc_move" && chunkKey(d.targetChunk[0], d.targetChunk[1]) === oldTargetKey),
            );
          }
          break;
        }
      }
    }
  }

  /** 当玩家在新地点与已落地的迁移角色碰面交互后，将其约定状态标记为 met */
  public markRelocationMet(entityId?: string, actorId?: string): boolean {
    if (!entityId && !actorId) return false;
    let changed = false;
    for (const reloc of this.castRelocations) {
      if (reloc.status !== "placed") continue;
      if (
        (entityId && reloc.placedEntityId === entityId) ||
        (actorId && reloc.actorId === actorId)
      ) {
        reloc.status = "met";
        changed = true;
      }
    }
    return changed;
  }

  /** 查询某个即将由 Builder 生成的区块，有哪些待抵达的迁移角色应当在此现身（精确匹配目标区块，避免同区域多个区块并发克隆分身） */
  public getPendingArrivalsForChunk(cx: number, cy: number, regionId?: string): CastRelocation[] {
    return this.castRelocations.filter((r) => {
      if (r.status !== "pending") return false;
      if (r.fromChunk[0] === cx && r.fromChunk[1] === cy) return false;
      // 只要迁移记录带有明确 targetChunk，就严格只在该精确区块安排现身，绝不向同区域其他区块广播导致分身！
      if (Array.isArray(r.targetChunk) && r.targetChunk.length === 2) {
        return r.targetChunk[0] === cx && r.targetChunk[1] === cy;
      }
      if (regionId && r.targetRegion && r.targetRegion === regionId) return true;
      return false;
    });
  }

  /**
   * 玩家在任务看板或大地图手动切换追踪目标时，立刻将该目标抬升至最高优先预热队列，
   * 让地图沿已连通前沿优先朝玩家选中的任务方向生长。
   */
  public prioritizeTrackedQuest(
    compiled: CompiledWorld,
    opts: { questId?: string; title?: string; regionId?: string; chunk?: [number, number] },
  ): PriorityDestination | null {
    return this.addPriorityDestination(compiled, {
      regionId: opts.regionId,
      chunk: opts.chunk,
      reason: opts.title ? `玩家追踪任务「${opts.title}」` : "玩家切换追踪目标",
      priority: 98,
      source: "quest",
    });
  }

  /**
   * 挑选下一批最应该立即生成的未生成边界区块（严格四向直接联通生长 + 邻近距离上限）。
   * 强约束：
   * 1. 返回的每一块都必须与 `compiled.chunks` 中至少一个已生成区块四向（N/S/W/E）直接邻接，绝不生成远方孤岛；
   * 2. A-8.2 邻近边界上限：后台自动预热严格限制在玩家当前位置的邻近前沿内（常规 <= maxPlayerDist=2 格，
   *    正在追踪/约定的高优方向最多 <= maxPlayerDist+1=3 格），绝不在玩家原地不动时无人值守地一路铺出 5+ 格以外的区块！
   */
  public pickNextPriorityChunks(
    compiled: CompiledWorld,
    inFlightKeys: Set<string>,
    maxCount = 2,
    maxPlayerDist = 2,
  ): { cx: number; cy: number; reason: string; priority: number }[] {
    if (this.agentsPaused || this.llmError?.fatal || maxCount <= 0) return [];
    const pCx = this.player.position.cx;
    const pCy = this.player.position.cy;
    const sortedDests = [...this.priorityDestinations].sort((a, b) => b.priority - a.priority || b.ts - a.ts);
    const chosen: { cx: number; cy: number; reason: string; priority: number }[] = [];
    const excluded = new Set<string>(inFlightKeys);

    const pickForDest = (dest: PriorityDestination, allowBatch: number) => {
      const targetKey = chunkKey(dest.targetChunk[0], dest.targetChunk[1]);
      if (compiled.chunks[targetKey]) return;
      const distLimit = dest.priority >= 90 ? maxPlayerDist + 1 : maxPlayerDist;
      for (let step = 0; step < allowBatch && chosen.length < maxCount; step++) {
        let minFrontierDist = Infinity;
        for (const k of Object.keys(compiled.chunks)) {
          const [cxStr, cyStr] = k.split(",");
          const ecx = Number(cxStr);
          const ecy = Number(cyStr);
          if (!Number.isFinite(ecx) || !Number.isFinite(ecy)) continue;
          const d = Math.abs(dest.targetChunk[0] - ecx) + Math.abs(dest.targetChunk[1] - ecy);
          if (d < minFrontierDist) minFrontierDist = d;
        }

        const nextFrontier = findNextConnectedFrontierToward(
          compiled.chunks,
          dest.targetChunk[0],
          dest.targetChunk[1],
          pCx,
          pCy,
          excluded,
          compiled.assets,
        );
        if (!nextFrontier) break;

        const [fx, fy] = nextFrontier;
        const playerDist = Math.abs(fx - pCx) + Math.abs(fy - pCy);
        if (playerDist > distLimit) break;
        const fDist = Math.abs(dest.targetChunk[0] - fx) + Math.abs(dest.targetChunk[1] - fy);
        // 只挑选真正缩短到目的地距离的直接邻接前沿（绝不绕远路填无关方向）
        if (fDist >= minFrontierDist) break;
        if (!hasGeneratedOrthogonalNeighbor(compiled.chunks, fx, fy)) break;

        const fk = chunkKey(fx, fy);
        excluded.add(fk);
        chosen.push({
          cx: fx,
          cy: fy,
          reason: fx === dest.targetChunk[0] && fy === dest.targetChunk[1]
            ? dest.reason
            : `通往「${dest.reason}」(${dest.targetChunk[0]},${dest.targetChunk[1]}) 的直接连通前沿`,
          priority: dest.priority,
        });
        if (fx === dest.targetChunk[0] && fy === dest.targetChunk[1]) break;
      }
    };

    // 1) 优先推进高优目标（玩家追踪任务 P=98 / 主线 P>=88 / NPC 约定地 P>=90），允许为最高优目标并发铺设最多 2 块同向连通前沿
    for (const dest of sortedDests) {
      if (chosen.length >= maxCount) break;
      if (dest.priority < 88) break;
      pickForDest(dest, dest.priority >= 92 ? 2 : 1);
    }

    // 2) 若当前没有高优剧情/对话方向在推进，仅在玩家面朝方向补 1 块紧邻前沿（不再把全部 4 个方向都塞满浪费 API 预算）
    const hasHighPriorityQueued = chosen.length > 0;
    if (!hasHighPriorityQueued && chosen.length < maxCount && compiled.chunks[chunkKey(pCx, pCy)]) {
      const faceDir = this.player.position.dir;
      const orderedAdj: [number, number, Dir][] = [
        [0, -1, "n"],
        [0, 1, "s"],
        [-1, 0, "w"],
        [1, 0, "e"],
      ];
      const faceMap: Record<"up" | "down" | "left" | "right", Dir> = {
        up: "n",
        down: "s",
        left: "w",
        right: "e",
      };
      const prefDir = faceMap[faceDir];
      orderedAdj.sort((a, b) => (a[2] === prefDir ? -1 : b[2] === prefDir ? 1 : 0));
      const curChunkObj = compiled.chunks[chunkKey(pCx, pCy)];
      for (const [dx, dy, dir] of orderedAdj) {
        if (chosen.length >= maxCount) break;
        if (!chunkHasPassableEdge(curChunkObj, dir, compiled.assets)) continue;
        const nx = pCx + dx;
        const ny = pCy + dy;
        const nk = chunkKey(nx, ny);
        if (compiled.chunks[nk] || excluded.has(nk)) continue;
        excluded.add(nk);
        chosen.push({
          cx: nx,
          cy: ny,
          reason: `玩家当前位置 (${pCx},${pCy}) 紧邻前沿`,
          priority: 86,
        });
        break;
      }
    }

    // 3) 若仍有空闲 Builder 槽位，再推进支线与远方传闻（P < 88）
    for (const dest of sortedDests) {
      if (chosen.length >= maxCount) break;
      if (dest.priority >= 88) continue;
      pickForDest(dest, 1);
    }

    return chosen;
  }

  /** 判断当前是否存在仍未生成且在玩家近距离上限内的高优目标（P >= 90），用于踏脚石落地后精准接力下一块 */
  public hasUrgentUngeneratedDestination(
    compiled: CompiledWorld,
    inFlightKeys: Set<string>,
    maxPlayerDist = 2,
  ): boolean {
    if (this.agentsPaused || this.llmError?.fatal) return false;
    const pCx = this.player.position.cx;
    const pCy = this.player.position.cy;
    for (const dest of this.priorityDestinations) {
      if (dest.priority < 90) continue;
      const tk = chunkKey(dest.targetChunk[0], dest.targetChunk[1]);
      if (compiled.chunks[tk]) continue;
      const next = findNextConnectedFrontierToward(
        compiled.chunks,
        dest.targetChunk[0],
        dest.targetChunk[1],
        pCx,
        pCy,
        inFlightKeys,
        compiled.assets,
      );
      if (!next) continue;
      const distToPlayer = Math.abs(next[0] - pCx) + Math.abs(next[1] - pCy);
      if (distToPlayer <= maxPlayerDist + 1) return true;
    }
    return false;
  }

  public getRuntimeOverlay(): RuntimeWorldOverlay {
    const sortedTargets = [...this.priorityDestinations]
      .sort((a, b) => b.priority - a.priority)
      .slice(0, 6)
      .map((d) => d.targetChunk);
    const customState = this.cloneCustomState();
    return {
      departedEntityIds: [...this.departedEntityIds],
      castRelocations: this.castRelocations.slice(),
      dynamicQuests: this.dynamicQuests.slice(),
      priorityTargets: sortedTargets,
      discoveredQuestIds: [...this.discoveredQuestIds],
      pinnedQuestId: this.pinnedQuestId,
      llmError: this.llmError,
      agentsPaused: this.agentsPaused,
      ...(Object.keys(customState).length > 0 ? { customState } : {}),
      ...(this.combatModifiers ? { combatModifiers: { ...this.combatModifiers } } : {}),
    };
  }

  public inspectDestination(
    compiled: CompiledWorld,
    inFlightKeys: Set<string>,
    opts: { regionId?: string; cx?: number; cy?: number },
  ): string {
    const resolved = resolveDestinationChunk(compiled.regions, {
      regionId: opts.regionId,
      chunk: opts.cx !== undefined && opts.cy !== undefined ? [opts.cx, opts.cy] : undefined,
    });
    if (!resolved) {
      const ids = (compiled.regions?.regions ?? []).map((r) => `${r.id}(${r.name})`).join("、") || "无";
      return `未能解析目的地（regionId=${opts.regionId ?? "无"}）。当前已规划区域：${ids}`;
    }
    const [tcx, tcy] = resolved.chunk;
    const k = chunkKey(tcx, tcy);
    const ch = compiled.chunks[k];
    const rel = describeOffsetFrom(this.player.position.cx, this.player.position.cy, tcx, tcy);
    const stones = computeSteppingStones(this.player.position.cx, this.player.position.cy, tcx, tcy, 8);
    const status = ch
      ? `已生成（标题：「${ch.title ?? ch.region}」，含 ${ch.entities.length} 个实体：${ch.entities.map((e) => `${e.name}(${e.id})`).join("、") || "无"}）`
      : inFlightKeys.has(k)
        ? "正在后台生成中"
        : "尚未生成";
    const pending = this.getPendingArrivalsForChunk(tcx, tcy, resolved.regionId);
    const lines = [
      `目的地查询：${resolved.regionName ? `区域「${resolved.regionName}」(${resolved.regionId}) ` : ""}区块 (${tcx},${tcy})`,
      `- 相对玩家当前位置 (${this.player.position.cx},${this.player.position.cy})：${rel}（沿途路径：${stones.map(([x, y]) => `(${x},${y})`).join(" → ") || "就在本地"}）`,
      `- 地图状态：${status}`,
    ];
    if (pending.length > 0) {
      lines.push(`- 已预约在此等候的角色：${pending.map((p) => `${p.name}（${p.arrivalNote}）`).join("；")}`);
    }
    return lines.join("\n");
  }

  /** 为指定 Agent 构造完整玩家快照 + 待消费的新事件队列 + 人物动向摘要 */
  public formatAgentContextBrief(
    consumerId: string,
    compiled: CompiledWorld,
    inFlightKeys: Set<string> = new Set(),
  ): { text: string; maxSeqSeen: number } {
    const p = this.player;
    const pos = p.position;
    const curChunk = compiled.chunks[chunkKey(pos.cx, pos.cy)];
    const curRegion = compiled.regions?.regions.find((r) => r.id === (p.currentRegionId ?? curChunk?.region));
    const unread = this.peekUnread(consumerId, 30);
    const maxSeqSeen = unread.length > 0 ? unread[unread.length - 1].seq : this.getLatestSeq();

    const snapshotLines = [
      `- 所在位置：区块 (${pos.cx},${pos.cy})「${p.currentChunkTitle ?? curChunk?.title ?? curRegion?.name ?? "未知"}」| 区块内格 (${pos.lx},${pos.ly}) | 世界格 (${pos.tx},${pos.ty}) | 面朝：${DIR_ZH[pos.dir] ?? pos.dir}`,
      `- 当前追踪目标：${p.activeQuestTitle ? `${p.activeQuestTitle} (${p.activeQuestId})` : "无"}`,
      `- 周围可见实体：${p.nearbyEntities.length ? p.nearbyEntities.map((e) => `${e.name}(${e.id},@${e.x},${e.y}${e.done ? ",已完成" : ""})`).join("、") : "无"}`,
      `- 已达成标记 (flags)：${p.flags.length ? p.flags.join(", ") : "无"}`,
      `- 持有道具：${p.inventory.length ? p.inventory.map((i) => `${i.name}(${i.id}/${i.kind})`).join("、") : "无"}`,
      `- 已得线索：${p.clues.length ? p.clues.map((c) => `「${c.title}」(${c.region})`).join("、") : "无"}`,
      `- 机制数值槽：${Object.keys(p.gauges).length ? Object.entries(p.gauges).map(([k, v]) => `${k}=${v}`).join(", ") : "无"}`,
      `- 已解锁机制/面板：机制=[${p.unlockedMechanics.join(",") || "无"}] 面板=[${p.unlockedPanels.join(",") || "无"}]`,
      `- 已探索区块（共 ${p.exploredChunks.length} 块）：${p.exploredChunks.slice(-12).join(" ")}`,
    ];

    const queueLines = unread.length > 0
      ? unread.map((ev) => `- #${ev.seq} [${ev.type}@(${ev.cx},${ev.cy})${ev.importance === "high" ? " ★" : ""}] ${ev.summary}`)
      : ["（自你上次行动以来暂无新增事件）"];

    const activeCast = this.castRelocations.filter((r) => r.status !== "met");
    const castLines: string[] = [];
    if (this.departedEntityIds.size > 0) {
      castLines.push(`- 已离场实体：${[...this.departedEntityIds].join(", ")}`);
    }
    for (const r of activeCast) {
      const targetReady = Boolean(compiled.chunks[chunkKey(r.targetChunk[0], r.targetChunk[1])]);
      const flagGuard = r.leaveFlag ? `（注意：${r.leaveFlag} 已为 true，新实体的 disappearIfFlag 绝不可复用它！）` : "";
      const stateLabel = r.status === "placed"
        ? `已现身于 (${r.placedChunk?.[0] ?? r.targetChunk[0]},${r.placedChunk?.[1] ?? r.targetChunk[1]}) [${r.placedEntityId ?? ""}]，等待玩家汇合`
        : targetReady
          ? "目标区块已生成，待现身"
          : "目标区块尚未生成";
      castLines.push(
        `- 人物去向：${r.name} (actorId="${r.actorId}") 从 (${r.fromChunk[0]},${r.fromChunk[1]}) 前往 ${r.targetRegion ?? ""} (${r.targetChunk[0]},${r.targetChunk[1]}) [${stateLabel}] —— ${r.arrivalNote}${flagGuard}`,
      );
    }

    const prioLines = this.priorityDestinations
      .slice()
      .sort((a, b) => b.priority - a.priority)
      .slice(0, 5)
      .map((d) => {
        const k = chunkKey(d.targetChunk[0], d.targetChunk[1]);
        const st = compiled.chunks[k] ? "已生成" : inFlightKeys.has(k) ? "生成中" : "待优先预热";
        return `- (${d.targetChunk[0]},${d.targetChunk[1]})${d.regionId ? ` [${d.regionId}]` : ""} (${st}, P=${d.priority})：${d.reason}`;
      });

    const sections = [
      `【玩家当前实时快照】\n${snapshotLines.join("\n")}`,
      `【待消费的新事件队列（共 ${unread.length} 条，游标 #${this.getCursor(consumerId)} → #${maxSeqSeen}）】\n${queueLines.join("\n")}`,
    ];
    if (castLines.length > 0) {
      sections.push(`【世界人物动向（Cast Registry）】\n${castLines.join("\n")}`);
    }
    if (prioLines.length > 0) {
      sections.push(`【地图优先预热队列】\n${prioLines.join("\n")}`);
    }
    return { text: sections.join("\n\n"), maxSeqSeen };
  }
}
