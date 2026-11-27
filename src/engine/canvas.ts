/**
 * 2D 像素渲染与模拟内核（Canvas 2D `imageSmoothingEnabled = false` 整数倍率渲染）。
 *
 * 核心特性：
 * 1. **肉眼可见地逐格生长（BFS Reveal）**：
 *    每个新挂载的区块不直接整块蹦出来，而是从离玩家最近的边界格开始，
 *    按 BFS 波前在约 900ms 内一格一格从博丽大结界紫雾中升起，带金色符文闪光与上浮动画。
 *    即使 (0,0) 初始区块，开局时也只先显现脚下 3×3 格，随后向四周如涟漪般展开。
 * 2. **支持资产包（manifest.json + atlas.png）+ 程序化即时兜底绘制**：
 *    优先使用 `public/assets/manifest.json` 里的像素图集与角色精灵表；
 *    若某张图尚未加载完，自动用内置调色板绘出像素风块，绝不出现黑块或报错。
 * 3. **2.5D Y-Sorting**：
 *    地面 → 水波动画 → 扁平装饰 → 按底边 Y 坐标混排（玩家精灵、高大树木、石灯笼、建筑预制件）→ 群系色调 → 结界迷雾。
 * 4. **试运行监控与卡死守护（Watchdog）**：
 *    若新挂载区块把玩家当前位置变成不可通行，立即触发隙间回退到最近安全点或自动回滚。
 */

import { BIOME_BY_ID } from "../../shared/catalog/biomes";
import { PREFAB_BY_ID } from "../../shared/catalog/prefabs";
import { TILE_BY_ID } from "../../shared/catalog/tiles";
import { hash2 } from "../../shared/rng";
import { CHUNK_SIZE, ChunkData, CombatRuleModifiers, CustomAssetDef, WorldEntity, chunkKey } from "../../shared/world/types";
import { clampCombatRuleModifiers, isTilePassableInChunk } from "../../shared/world/validator";
import {
  OverworldCombatEngine,
  OverworldCombatSnapshot,
  dirToAngle,
  isOverworldCombatEnemy,
} from "./overworldCombat";

export interface CanvasDebugSnapshot {
  player: {
    cx: number;
    cy: number;
    tx: number;
    ty: number;
    wx: number;
    wy: number;
    dir: "down" | "left" | "right" | "up";
    character: "reimu" | "marisa";
    moving: boolean;
  };
  loadedChunks: string[];
  visibleEntityCount: number;
  inputBlocked: boolean;
  paused: boolean;
  showingInteractBadge: boolean;
  blockedFrontier: { cx: number; cy: number; active: boolean } | null;
  overworldCombat: OverworldCombatSnapshot;
}

/** R4-2：输入被阻断或大地图暂停期间隐藏浮动 `[E] <Name>` 交互气泡，避免在弹窗/对话背后残留 */
export function shouldRenderInteractBadge(
  inputBlocked: boolean,
  paused: boolean,
  hasNearby: boolean,
  isTalkingToTarget = false,
): boolean {
  return !inputBlocked && !paused && hasNearby && !isTalkingToTarget;
}

export interface AssetManifest {
  version: number;
  tileSize: number;
  atlas: string;
  tiles: Record<string, { variants: { frames: { x: number; y: number; w: number; h: number }[] }[] }>;
  prefabs: Record<string, { x: number; y: number; w: number; h: number }>;
  sprites: Record<string, { image: string; frameW: number; frameH: number; directions: string[]; framesPerDir: number }>;
}

export interface TileInspectInfo {
  wx: number;
  wy: number;
  cx: number;
  cy: number;
  lx: number;
  ly: number;
  chunk?: ChunkData;
  groundId?: string;
  overlayId?: string | null;
  structureId?: string;
  passable: boolean;
}

interface RevealRecord {
  /** 每格（0..255）解锁显现的时间戳 ms */
  unlockAt: Float64Array;
}

export class GameCanvasEngine {
  public chunks = new Map<string, ChunkData>();
  private reveals = new Map<string, RevealRecord>();
  public generatingChunks = new Set<string>();
  public failedChunks = new Set<string>();
  private failedChunkRetryAt = new Map<string, number>();

  /** 玩家世界像素坐标（1 格 = 16px，脚底中心） */
  public wx = 7.5 * 16;
  public wy = 9.5 * 16;
  public safeWx = 7.5 * 16;
  public safeWy = 9.5 * 16;
  public dir: "down" | "left" | "right" | "up" = "down";
  public character: "reimu" | "marisa" = "reimu";
  public moving = false;
  private walkTime = 0;

  /** 像素整数缩放倍率（2 / 3 / 4） */
  public zoom = 3;
  private camX = this.wx;
  private camY = this.wy;

  private keys = new Set<string>();
  private walkTarget: { wx: number; wy: number } | null = null;
  private inputBlocked = false;
  private paused = false;
  private mouseFireHeld = false;
  private lastMouseWorldX = 0;
  private lastMouseWorldY = 0;
  private lastCombatSig = "";

  /** 大地图《奇奇怪界》式即时战斗运行时（纯引擎底座，仅驱动 Agent 放置的敌机） */
  public readonly combat = new OverworldCombatEngine();
  private ruleModifiers: CombatRuleModifiers = {};

  private manifest: AssetManifest | null = null;
  private atlasImg: HTMLImageElement | null = null;
  private spriteImgs = new Map<string, HTMLImageElement>();

  /** 当玩家接近未生成区块时回调 */
  public onNeedChunk?: (cx: number, cy: number) => void;
  /** 当玩家走进新区块或位置变化时回调 */
  public onPlayerMoved?: (cx: number, cy: number, wx: number, wy: number) => void;
  /** 当点击查看某个格子时回调 */
  public onInspectTile?: (info: TileInspectInfo) => void;
  /** 当与世界中的 NPC / 线索 / 宝箱 / Boss 交互时回调 */
  public onInteractEntity?: (entity: WorldEntity, chunk: ChunkData) => void;
  /** 当附近可交互实体变化时回调 */
  public onNearbyEntityChange?: (near: { entity: WorldEntity; chunk: ChunkData } | null) => void;
  /** 当运行时不变式检测到异常（例如新挂载区块把玩家卡住）时回调 */
  public onWatchdogAnomaly?: (reason: string) => void;
  /** 当大地图即时战斗状态变化时回调（供 CombatHud 渲染） */
  public onCombatChange?: (snapshot: OverworldCombatSnapshot) => void;
  /** 当大地图敌机被玩家击破时回调（写入 defeatFlag / dropItem / 上报 combat_enemy_defeated） */
  public onEnemyDefeated?: (entity: WorldEntity, chunk: ChunkData) => void;
  /** 当大地图玩家体力归零并安全撤回神社/安全点时回调（零损档） */
  public onPlayerDowned?: (info: { restoredToShrine: boolean }) => void;

  private boundKeyDown?: (e: KeyboardEvent) => void;
  private boundKeyUp?: (e: KeyboardEvent) => void;
  private boundBlur?: () => void;
  private boundMouseDown?: (e: MouseEvent) => void;
  private boundMouseMove?: (e: MouseEvent) => void;
  private boundMouseUp?: () => void;
  private boundContextMenu?: (e: MouseEvent) => void;

  /** 已完成的交互状态标记（由 Agent 定义的实体使用） */
  public flags: Record<string, boolean> = {};
  /** 已离场的实体 ID（触发 entity_leave / move_npc 后从地图隐藏） */
  public departedEntityIds = new Set<string>();
  /** 实体离场平滑过渡动画队列（真实迈步/飞掠离场 + 方向告别气泡） */
  private departingAnims: {
    ent: WorldEntity;
    startWx: number;
    startWy: number;
    dir: "n" | "s" | "w" | "e";
    dx: number;
    dy: number;
    partingLabel?: string;
    startAt: number;
    durationMs: number;
  }[] = [];
  /** 当前正在交谈中的实体 ID（对话未结束前绝不让其消失或提前播离场动画） */
  public talkingEntityId: string | null = null;
  /** 玩家主动撞上未生成区块边缘时的短暂边界反馈（仅在确实影响当前行走操作时显示） */
  private blockedFrontier: { cx: number; cy: number; wx: number; wy: number; until: number } | null = null;
  /** 当前小地图/任务卡追踪的真实在场实体 ID 与标签（主画布同步呈现醒目金色指引标牌） */
  public trackedTargetEntityId: string | null = null;
  public trackedTargetLabel: string | null = null;
  /** 当前追踪目标的世界像素坐标：画面外时在屏幕边缘画方向箭头，画面内时在目标头顶画跳动标记 */
  public guideTarget: { wx: number; wy: number; label: string; main: boolean } | null = null;
  /** 是否允许客户端主动预取相邻区块（需等总导演完成世界布局后再开启，避免盲猜错误方向抢占 Builder 槽位） */
  public prefetchEnabled = false;
  /** 由 Agent 通过 defineAsset 自绘的像素素材 */
  public customAssets: Record<string, CustomAssetDef> = {};
  private customAssetCanvases = new Map<string, HTMLCanvasElement>();
  /** 当前活跃主线/任务的目标区块坐标，用于引导区块预取优先级 */
  public priorityTargetChunk: [number, number] | null = null;
  /** 有序的多个高优先级目的地（任务主线 + 约定前往某地的 NPC + 对话指向），优先于朝向盲猜 */
  public priorityTargetChunks: [number, number][] = [];
  /** 预分配的轻量环境粒子种子（零每帧分配） */
  private readonly ambientSeeds: { u: number; v: number; speed: number; drift: number; size: number; phase: number; alt: boolean }[] = [];

  public nearbyEntity: { entity: WorldEntity; chunk: ChunkData; distTiles: number } | null = null;
  private pendingInteractEntity: { entity: WorldEntity; chunk: ChunkData } | null = null;

  private rafId = 0;
  private lastTs = performance.now();

  constructor(private canvas: HTMLCanvasElement) {
    for (let i = 0; i < 24; i++) {
      const h1 = hash2(i * 13 + 7, i * 29 + 3, 911);
      const h2 = hash2(i * 19 + 11, i * 37 + 5, 433);
      const h3 = hash2(i * 23 + 17, i * 41 + 9, 719);
      this.ambientSeeds.push({
        u: (h1 % 1000) / 1000,
        v: (h2 % 1000) / 1000,
        speed: 0.45 + ((h3 % 100) / 100) * 0.85,
        drift: -0.5 + (((h1 >> 4) % 100) / 100),
        size: (h2 % 3 === 0) ? 2 : 1,
        phase: ((h3 >> 3) % 628) / 100,
        alt: (i % 2) === 1,
      });
    }
    void this.loadAssets();
    this.bindInput();
  }

  /** 更新 Agent 自绘像素素材并预光栅化到离屏画布缓存 */
  public setCustomAssets(assets: Record<string, CustomAssetDef>): void {
    this.customAssets = assets ?? {};
    this.customAssetCanvases.clear();
    for (const [id, def] of Object.entries(this.customAssets)) {
      const cvs = this.rasterizeCustomAsset(def);
      if (cvs) this.customAssetCanvases.set(id, cvs);
    }
  }

  private rasterizeCustomAsset(def: CustomAssetDef): HTMLCanvasElement | null {
    if (!def || !Array.isArray(def.pixels) || def.width <= 0 || def.height <= 0) return null;
    const off = document.createElement("canvas");
    off.width = def.width;
    off.height = def.height;
    const octx = off.getContext("2d");
    if (!octx) return null;
    octx.imageSmoothingEnabled = false;
    for (let y = 0; y < def.height; y++) {
      const row = def.pixels[y];
      if (!row) continue;
      for (let x = 0; x < def.width; x++) {
        const ch = row[x];
        if (!ch || ch === "." || ch === " ") continue;
        const color = def.palette?.[ch];
        if (!color) continue;
        octx.fillStyle = color;
        octx.fillRect(x, y, 1, 1);
      }
    }
    return off;
  }

  private getCustomAssetCanvas(id: string): HTMLCanvasElement | null {
    const cached = this.customAssetCanvases.get(id);
    if (cached) return cached;
    const def = this.customAssets[id];
    if (!def) return null;
    const cvs = this.rasterizeCustomAsset(def);
    if (cvs) this.customAssetCanvases.set(id, cvs);
    return cvs;
  }

  private async loadAssets(): Promise<void> {
    try {
      const res = await fetch("/assets/manifest.json", { cache: "no-cache" });
      if (!res.ok) return;
      const m = (await res.json()) as AssetManifest;
      this.manifest = m;
      const atlas = new Image();
      atlas.src = `/assets/${m.atlas}`;
      await atlas.decode().catch(() => {});
      this.atlasImg = atlas;

      for (const [id, sp] of Object.entries(m.sprites ?? {})) {
        const img = new Image();
        img.src = `/assets/${sp.image}`;
        void img.decode().then(() => this.spriteImgs.set(id, img)).catch(() => {});
      }
    } catch {
      // 资源尚未生成时使用内置像素绘制兜底
    }
  }

  /** 热重载美术包（当用户或 forge 更新了贴图时可随时调用） */
  public reloadAssets(): void {
    void this.loadAssets();
  }

  /**
   * 挂载一个区块，并按玩家当前所在方位计算逐格生长（BFS Reveal）波前时间表。
   * @param mode "origin" 开局从脚下 1 格向外生长；"ripple" 从离玩家最近的边向外生长；"instant" 读档瞬间显现
   */
  public mountChunk(chunk: ChunkData, mode: "origin" | "ripple" | "instant" = "ripple"): void {
    const key = chunkKey(chunk.cx, chunk.cy);
    this.chunks.set(key, chunk);
    this.generatingChunks.delete(key);
    this.failedChunks.delete(key);
    this.failedChunkRetryAt.delete(key);

    const now = performance.now();
    const unlockAt = new Float64Array(CHUNK_SIZE * CHUNK_SIZE);
    const pTileX = this.wx / 16 - chunk.cx * CHUNK_SIZE;
    const pTileY = this.wy / 16 - chunk.cy * CHUNK_SIZE;

    for (let y = 0; y < CHUNK_SIZE; y++) {
      for (let x = 0; x < CHUNK_SIZE; x++) {
        if (mode === "instant") {
          unlockAt[y * CHUNK_SIZE + x] = now - 1000;
          continue;
        }
        const dist = Math.hypot(x + 0.5 - pTileX, y + 0.5 - pTileY);
        const jitter = (hash2(x, y, chunk.cx * 31 + chunk.cy) % 100) / 100;
        if (mode === "origin") {
          // 极简开局：脚下 1.5 格立即可见，随后一圈一圈在 1.4 秒内长出整个神社境内
          unlockAt[y * CHUNK_SIZE + x] = dist < 1.6 ? now : now + (dist - 1.2) * 85 + jitter * 45;
        } else {
          // 新区块：从靠近玩家的那一侧一格格往外铺开
          const clampedX = Math.max(0, Math.min(CHUNK_SIZE - 1, pTileX));
          const clampedY = Math.max(0, Math.min(CHUNK_SIZE - 1, pTileY));
          const waveDist = Math.hypot(x - clampedX, y - clampedY);
          unlockAt[y * CHUNK_SIZE + x] = now + waveDist * 42 + jitter * 35;
        }
      }
    }
    this.reveals.set(key, { unlockAt });

    // Watchdog 检查：如果玩家正好在这个区块内且脚下变成了不可通行格，立刻保护性撤回安全点
    const curCx = Math.floor(this.wx / (CHUNK_SIZE * 16));
    const curCy = Math.floor(this.wy / (CHUNK_SIZE * 16));
    if (curCx === chunk.cx && curCy === chunk.cy) {
      if (!this.isWorldPassable(this.wx, this.wy)) {
        this.wx = this.safeWx;
        this.wy = this.safeWy;
        this.onWatchdogAnomaly?.(`区块 (${chunk.cx},${chunk.cy}) 挂载后脚下受阻，已由隙间送回最近安全点`);
      }
    }
  }

  public markChunkFailed(key: string, cooldownMs = 20_000): void {
    this.generatingChunks.delete(key);
    this.failedChunks.add(key);
    this.failedChunkRetryAt.set(key, performance.now() + cooldownMs);
  }

  public clearFailedChunks(): void {
    this.failedChunks.clear();
    this.failedChunkRetryAt.clear();
  }

  public replaceAllChunks(chunksMap: Record<string, ChunkData>): void {
    const prevKeys = new Set(this.chunks.keys());
    this.chunks.clear();
    this.failedChunks.clear();
    this.failedChunkRetryAt.clear();
    this.combat.clearRuntimeEntities();
    for (const [k, c] of Object.entries(chunksMap)) {
      this.chunks.set(k, c);
      if (!prevKeys.has(k)) {
        this.mountChunk(c, "instant");
      }
    }
    for (const k of [...this.reveals.keys()]) {
      if (!this.chunks.has(k)) this.reveals.delete(k);
    }
    if (!this.isWorldPassable(this.wx, this.wy)) {
      this.wx = 7.5 * 16;
      this.wy = 9.5 * 16;
      this.safeWx = this.wx;
      this.safeWy = this.wy;
    }
  }

  /** 判断实体当前是否可见且可交互（考虑 talkingEntityId / appearIfFlag / disappearIfFlag / departedEntityIds） */
  public isEntityVisible(ent: WorldEntity): boolean {
    if (this.talkingEntityId && ent.id === this.talkingEntityId) return true;
    if (this.departedEntityIds.has(ent.id)) return false;
    if (ent.disappearIfFlag && this.flags[ent.disappearIfFlag]) return false;
    if (ent.appearIfFlag && !this.flags[ent.appearIfFlag]) return false;
    return true;
  }

  /** 为未指定方向的离场实体挑选最自然的地面行走方向（优先沿可通行道路远离玩家，避免直愣愣朝墙飘上去） */
  private pickNaturalDepartureDir(ent: WorldEntity, chunk: ChunkData): "n" | "s" | "w" | "e" {
    const startWx = (chunk.cx * CHUNK_SIZE + ent.x + 0.5) * 16;
    const startWy = (chunk.cy * CHUNK_SIZE + ent.y + 0.85) * 16;
    const dirs: { d: "n" | "s" | "w" | "e"; dx: number; dy: number }[] = [
      { d: "s", dx: 0, dy: 1 },
      { d: "w", dx: -1, dy: 0 },
      { d: "e", dx: 1, dy: 0 },
      { d: "n", dx: 0, dy: -1 },
    ];
    let bestDir: "n" | "s" | "w" | "e" = "s";
    let bestScore = -1e9;
    for (const item of dirs) {
      let clearSteps = 0;
      for (let step = 1; step <= 3; step++) {
        const tx = ent.x + item.dx * step;
        const ty = ent.y + item.dy * step;
        if (tx < 0 || tx >= CHUNK_SIZE || ty < 0 || ty >= CHUNK_SIZE) {
          clearSteps += 0.6;
          break;
        }
        if (isTilePassableInChunk(chunk, tx, ty, this.customAssets)) {
          clearSteps += 1;
        } else {
          break;
        }
      }
      // 尽量背离玩家方向走开，看起来像自然告别离去
      const awayDot = (startWx - this.wx) * item.dx + (startWy - this.wy) * item.dy;
      const score = clearSteps * 10 + (awayDot > 0 ? 3 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestDir = item.d;
      }
    }
    return bestDir;
  }

  /** 触发实体离场动画（角色朝指定或自然地面方向迈步走远 + 足下尘埃 + 目的地气泡）并立即将其移出碰撞与交互 */
  public triggerEntityDeparture(
    ent: WorldEntity,
    chunk: ChunkData,
    dir?: "n" | "s" | "w" | "e",
    partingLabel?: string,
  ): void {
    if (this.departedEntityIds.has(ent.id)) return;
    this.departedEntityIds.add(ent.id);
    const resolvedDir = dir ?? this.pickNaturalDepartureDir(ent, chunk);
    const dx = resolvedDir === "w" ? -1 : resolvedDir === "e" ? 1 : 0;
    const dy = resolvedDir === "n" ? -1 : resolvedDir === "s" ? 1 : 0;
    this.departingAnims.push({
      ent,
      startWx: (chunk.cx * CHUNK_SIZE + ent.x + 0.5) * 16,
      startWy: (chunk.cy * CHUNK_SIZE + ent.y + 0.85) * 16,
      dir: resolvedDir,
      dx,
      dy,
      partingLabel,
      startAt: performance.now(),
      durationMs: ent.kind === "npc" || ent.kind === "boss" ? 1150 : 520,
    });
  }

  /** 冻结/恢复玩家键盘与鼠标输入（对话/手账/世界地图/STG 覆盖层打开时调用，立刻清空按键状态防位移泄漏） */
  public setInputBlocked(blocked: boolean): void {
    this.inputBlocked = blocked;
    if (blocked) {
      this.clearPendingInputs();
    }
  }

  /** 暂停/恢复大地图物理与战斗模拟（冻结移动、敌机巡逻、弹幕飞行与碰撞，保障对话与弹窗安全） */
  public setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.clearPendingInputs();
    }
  }

  public isInputBlocked(): boolean {
    return this.inputBlocked;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  /** 应用 Agent 机制动态计算出的战斗与移动规则修正，并实时同步至战斗引擎 */
  public setRuleModifiers(mods?: CombatRuleModifiers | null): void {
    this.ruleModifiers = clampCombatRuleModifiers(mods) ?? {};
    this.combat.setRuleModifiers(this.ruleModifiers);
  }

  public getRuleModifiers(): CombatRuleModifiers {
    return { ...this.ruleModifiers };
  }

  /** 对话中的歇脚/治愈交互：恢复玩家大地图体力与灵力 */
  public healPlayer(): void {
    this.combat.healPlayer(performance.now());
  }

  private clearPendingInputs(): void {
    this.keys.clear();
    this.walkTarget = null;
    this.pendingInteractEntity = null;
    this.mouseFireHeld = false;
    this.moving = false;
  }

  /** 供只读调试快照（window.__GENSOKYO_DEBUG__）采集实时状态，严禁暴露作弊/修改器 */
  public getDebugSnapshot(now = performance.now()): CanvasDebugSnapshot {
    const tx = Math.floor(this.wx / 16);
    const ty = Math.floor(this.wy / 16);
    const cx = Math.floor(tx / CHUNK_SIZE);
    const cy = Math.floor(ty / CHUNK_SIZE);
    let visibleEntityCount = 0;
    for (const chunk of this.chunks.values()) {
      for (const ent of chunk.entities ?? []) {
        if (this.isEntityVisible(ent)) visibleEntityCount += 1;
      }
    }
    return {
      player: {
        cx,
        cy,
        tx,
        ty,
        wx: Math.round(this.wx * 10) / 10,
        wy: Math.round(this.wy * 10) / 10,
        dir: this.dir,
        character: this.character,
        moving: this.moving,
      },
      loadedChunks: Array.from(this.chunks.keys()),
      visibleEntityCount,
      inputBlocked: this.inputBlocked,
      paused: this.paused,
      showingInteractBadge: shouldRenderInteractBadge(
        this.inputBlocked,
        this.paused,
        Boolean(this.nearbyEntity),
        Boolean(this.nearbyEntity && this.talkingEntityId === this.nearbyEntity.entity.id),
      ),
      blockedFrontier: this.blockedFrontier
        ? {
            cx: this.blockedFrontier.cx,
            cy: this.blockedFrontier.cy,
            active:
              now < this.blockedFrontier.until &&
              !this.chunks.has(chunkKey(this.blockedFrontier.cx, this.blockedFrontier.cy)),
          }
        : null,
      overworldCombat: this.combat.getSnapshot(now, { wx: this.wx, wy: this.wy }),
    };
  }

  /** 弹幕/御札可越过水面飞行，但会被墙体、悬崖、树木与实体建筑阻挡 */
  public isProjectilePassable(wx: number, wy: number): boolean {
    const gx = Math.floor(wx / 16);
    const gy = Math.floor(wy / 16);
    const cx = Math.floor(gx / CHUNK_SIZE);
    const cy = Math.floor(gy / CHUNK_SIZE);
    const lx = ((gx % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const ly = ((gy % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const chunk = this.chunks.get(chunkKey(cx, cy));
    if (!chunk) return false;
    const idx = ly * CHUNK_SIZE + lx;
    const gId = chunk.ground[idx];
    if (gId === "water_shallow" || gId === "water_deep" || gId === "lava") {
      return true;
    }
    return isTilePassableInChunk(chunk, lx, ly, this.customAssets);
  }

  public isWorldPassable(wx: number, wy: number): boolean {
    const gx = Math.floor(wx / 16);
    const gy = Math.floor(wy / 16);
    const cx = Math.floor(gx / CHUNK_SIZE);
    const cy = Math.floor(gy / CHUNK_SIZE);
    const lx = ((gx % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const ly = ((gy % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const chunk = this.chunks.get(chunkKey(cx, cy));
    if (!chunk) return false;
    const rev = this.reveals.get(chunkKey(cx, cy));
    if (rev && performance.now() < rev.unlockAt[ly * CHUNK_SIZE + lx]) {
      return false; // 尚未长出来的格子不能提前踩上去
    }
    if (!isTilePassableInChunk(chunk, lx, ly, this.customAssets)) return false;
    // Agent 声明 blocksPassageUntilFlag 的实体：在其周围 3×3 形成结界，直到 completedIfFlag 达成或实体离场
    for (const ent of chunk.entities ?? []) {
      if (!this.isEntityVisible(ent)) continue;
      if (!ent.blocksPassageUntilFlag) continue;
      if (ent.completedIfFlag && this.flags[ent.completedIfFlag]) continue;
      if (Math.abs(ent.x - lx) <= 1 && Math.abs(ent.y - ly) <= 1) return false;
    }
    return true;
  }

  /** 使用与角色移动一致的 4 角碰撞盒（wx±4, wy±2）判断某世界像素位置是否可安全落脚 */
  public isPlayerBoxPassable(wx: number, wy: number): boolean {
    return (
      this.isWorldPassable(wx - 4, wy - 2) &&
      this.isWorldPassable(wx + 4, wy - 2) &&
      this.isWorldPassable(wx - 4, wy + 2) &&
      this.isWorldPassable(wx + 4, wy + 2)
    );
  }

  private screenToWorld(clientX: number, clientY: number): { worldX: number; worldY: number } {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      worldX: this.camX + (sx - this.canvas.width / 2) / this.zoom,
      worldY: this.camY + (sy - this.canvas.height / 2) / this.zoom,
    };
  }

  private computeKeyboardAimAngle(): number {
    const facing = dirToAngle(this.dir);
    const nearest = this.combat.findNearestEnemy(this.wx, this.wy - 4, 150);
    if (nearest) {
      const toEnemy = Math.atan2(nearest.wy - 6 - (this.wy - 4), nearest.wx - this.wx);
      let diff = toEnemy - facing;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      if (Math.abs(diff) <= Math.PI * 0.35) {
        return toEnemy;
      }
    }
    return facing;
  }

  private currentMoveInput(): { dx: number; dy: number } {
    let dx = 0;
    let dy = 0;
    if (this.keys.has("w") || this.keys.has("arrowup")) dy -= 1;
    if (this.keys.has("s") || this.keys.has("arrowdown")) dy += 1;
    if (this.keys.has("a") || this.keys.has("arrowleft")) dx -= 1;
    if (this.keys.has("d") || this.keys.has("arrowright")) dx += 1;
    return { dx, dy };
  }

  private bindInput(): void {
    this.boundKeyDown = (e: KeyboardEvent) => {
      if (this.inputBlocked || this.paused) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
        return;
      }
      const k = e.key.toLowerCase();
      if ((k === "e" || k === "enter" || (k === " " && this.nearbyEntity)) && this.nearbyEntity) {
        e.preventDefault();
        this.onInteractEntity?.(this.nearbyEntity.entity, this.nearbyEntity.chunk);
        return;
      }
      const now = performance.now();
      if (k === "c" || (k === " " && !this.nearbyEntity)) {
        e.preventDefault();
        const { dx, dy } = this.currentMoveInput();
        this.combat.triggerDodge(this.wx, this.wy, dx, dy, this.dir, this.character, now);
        this.walkTarget = null;
        this.pendingInteractEntity = null;
        return;
      }
      if (k === "x") {
        e.preventDefault();
        this.combat.triggerMelee(this.wx, this.wy, this.computeKeyboardAimAngle(), this.character, now, {
          onEnemyDefeated: (ent, ch) => this.onEnemyDefeated?.(ent, ch),
        });
        return;
      }
      if (k === "z") {
        e.preventDefault();
        this.keys.add("z");
        this.combat.firePlayerShot(this.wx, this.wy, this.computeKeyboardAimAngle(), this.character, now);
        return;
      }
      if (
        k === "w" || k === "a" || k === "s" || k === "d" ||
        k === "arrowup" || k === "arrowdown" || k === "arrowleft" || k === "arrowright" ||
        k === "shift"
      ) {
        this.keys.add(k);
        this.walkTarget = null;
        this.pendingInteractEntity = null;
      }
    };

    this.boundKeyUp = (e: KeyboardEvent) => {
      this.keys.delete(e.key.toLowerCase());
    };

    this.boundBlur = () => {
      this.clearPendingInputs();
    };

    this.boundMouseDown = (e: MouseEvent) => {
      if (this.inputBlocked || this.paused) return;
      const { worldX, worldY } = this.screenToWorld(e.clientX, e.clientY);
      this.lastMouseWorldX = worldX;
      this.lastMouseWorldY = worldY;
      const now = performance.now();

      // 右键：拂尘/扫帚消弹近战斩
      if (e.button === 2) {
        e.preventDefault();
        const ang = Math.atan2(worldY - (this.wy - 4), worldX - this.wx);
        this.combat.triggerMelee(this.wx, this.wy, ang, this.character, now, {
          onEnemyDefeated: (ent, ch) => this.onEnemyDefeated?.(ent, ch),
        });
        return;
      }

      if (e.button === 0) {
        // 先检查是否点击了可交互的非敌机实体（NPC / Boss / 线索 / 宝箱 / 奉纳点）
        const hit = this.findEntityNearWorldPx(worldX, worldY, 20);
        if (hit) {
          const entWx = (hit.chunk.cx * CHUNK_SIZE + hit.entity.x + 0.5) * 16;
          const entWy = (hit.chunk.cy * CHUNK_SIZE + hit.entity.y + 0.5) * 16;
          if (Math.hypot(entWx - this.wx, entWy - this.wy) <= 42) {
            this.onInteractEntity?.(hit.entity, hit.chunk);
            return;
          }
          this.walkTarget = { wx: entWx, wy: entWy };
          this.pendingInteractEntity = hit;
          return;
        }

        const info = this.inspectAtWorldPx(worldX, worldY);
        this.onInspectTile?.(info);

        if (e.altKey) {
          this.walkTarget = { wx: worldX, wy: worldY };
          this.pendingInteractEntity = null;
          return;
        }

        // 左键（未点中可交互 NPC 时）：朝点击方向发射灵梦御札 / 魔理沙星弹
        const ang = Math.atan2(worldY - (this.wy - 4), worldX - this.wx);
        this.updateFacingFromAngle(ang);
        this.combat.firePlayerShot(this.wx, this.wy, ang, this.character, now);
        this.mouseFireHeld = true;
      }
    };

    this.boundMouseMove = (e: MouseEvent) => {
      if (!this.mouseFireHeld) return;
      const { worldX, worldY } = this.screenToWorld(e.clientX, e.clientY);
      this.lastMouseWorldX = worldX;
      this.lastMouseWorldY = worldY;
    };

    this.boundMouseUp = () => {
      this.mouseFireHeld = false;
    };

    this.boundContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this.boundKeyDown);
      window.addEventListener("keyup", this.boundKeyUp);
      window.addEventListener("blur", this.boundBlur);
      window.addEventListener("mouseup", this.boundMouseUp);
    }
    this.canvas.addEventListener("mousedown", this.boundMouseDown);
    this.canvas.addEventListener("mousemove", this.boundMouseMove);
    this.canvas.addEventListener("contextmenu", this.boundContextMenu);
  }

  private updateFacingFromAngle(ang: number): void {
    const cx = Math.cos(ang);
    const cy = Math.sin(ang);
    if (Math.abs(cx) > Math.abs(cy)) this.dir = cx < 0 ? "left" : "right";
    else this.dir = cy < 0 ? "up" : "down";
  }

  public findEntityNearWorldPx(worldX: number, worldY: number, maxRadiusPx = 38): { entity: WorldEntity; chunk: ChunkData; distPx: number } | null {
    let best: { entity: WorldEntity; chunk: ChunkData; distPx: number } | null = null;
    for (const chunk of this.chunks.values()) {
      for (const ent of chunk.entities ?? []) {
        if (!this.isEntityVisible(ent)) continue;
        // 纯即时战斗敌机不抢占 [E] 对话或左键交互
        if (isOverworldCombatEnemy(ent) && ent.kind !== "boss") continue;
        const ex = (chunk.cx * CHUNK_SIZE + ent.x + 0.5) * 16;
        const ey = (chunk.cy * CHUNK_SIZE + ent.y + 0.5) * 16;
        const d = Math.hypot(worldX - ex, worldY - ey);
        if (d <= maxRadiusPx && (!best || d < best.distPx)) {
          best = { entity: ent, chunk, distPx: d };
        }
      }
    }
    return best;
  }

  public inspectAtWorldPx(worldX: number, worldY: number): TileInspectInfo {
    const gx = Math.floor(worldX / 16);
    const gy = Math.floor(worldY / 16);
    const cx = Math.floor(gx / CHUNK_SIZE);
    const cy = Math.floor(gy / CHUNK_SIZE);
    const lx = ((gx % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const ly = ((gy % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const chunk = this.chunks.get(chunkKey(cx, cy));
    if (!chunk) return { wx: gx, wy: gy, cx, cy, lx, ly, passable: false };
    const idx = ly * CHUNK_SIZE + lx;
    let structureId: string | undefined;
    for (const s of chunk.structures) {
      const p = PREFAB_BY_ID[s.prefab];
      if (p) {
        if (lx >= s.x && lx < s.x + p.w && ly >= s.y && ly < s.y + p.h) {
          structureId = s.prefab;
        }
        continue;
      }
      const ca = this.customAssets[s.prefab];
      if (ca && ca.kind === "prefab") {
        const cw = ca.w ?? Math.max(1, Math.round(ca.width / 16));
        const ch = ca.h ?? Math.max(1, Math.min(Math.round(ca.height / 16), 3));
        if (lx >= s.x && lx < s.x + cw && ly >= s.y && ly < s.y + ch) {
          structureId = s.prefab;
        }
      }
    }
    return {
      wx: gx, wy: gy, cx, cy, lx, ly, chunk,
      groundId: chunk.ground[idx],
      overlayId: chunk.overlay[idx],
      structureId,
      passable: isTilePassableInChunk(chunk, lx, ly, this.customAssets),
    };
  }

  public start(): void {
    const loop = (ts: number) => {
      const dt = Math.min(0.05, (ts - this.lastTs) / 1000);
      this.lastTs = ts;
      this.update(dt, ts);
      this.render(ts);
      this.rafId = requestAnimationFrame(loop);
    };
    this.lastTs = performance.now();
    this.rafId = requestAnimationFrame(loop);
  }

  public stop(): void {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
    }
    if (typeof window !== "undefined") {
      if (this.boundKeyDown) window.removeEventListener("keydown", this.boundKeyDown);
      if (this.boundKeyUp) window.removeEventListener("keyup", this.boundKeyUp);
      if (this.boundBlur) window.removeEventListener("blur", this.boundBlur);
      if (this.boundMouseUp) window.removeEventListener("mouseup", this.boundMouseUp);
    }
    if (this.boundMouseDown) this.canvas.removeEventListener("mousedown", this.boundMouseDown);
    if (this.boundMouseMove) this.canvas.removeEventListener("mousemove", this.boundMouseMove);
    if (this.boundContextMenu) this.canvas.removeEventListener("contextmenu", this.boundContextMenu);
  }

  /** 无头测试辅助：按指定步长推进单帧模拟 */
  public stepSimulation(dt: number, now = performance.now()): void {
    this.update(dt, now);
  }

  /** 无头测试辅助：设置或释放虚拟按键状态 */
  public setKeyState(key: string, pressed: boolean): void {
    const k = key.toLowerCase();
    if (pressed) {
      if (this.inputBlocked || this.paused) return;
      this.keys.add(k);
      this.walkTarget = null;
      this.pendingInteractEntity = null;
    } else {
      this.keys.delete(k);
    }
  }

  private probeBlockedFrontier(
    dirX: number,
    dirY: number,
    now: number,
    extraProbeWx?: number,
    extraProbeWy?: number,
  ): void {
    let probeWx = this.wx + dirX * 10;
    let probeWy = this.wy + dirY * 10;
    let pcx = Math.floor(probeWx / (CHUNK_SIZE * 16));
    let pcy = Math.floor(probeWy / (CHUNK_SIZE * 16));
    let pk = chunkKey(pcx, pcy);
    if (this.chunks.has(pk) && extraProbeWx !== undefined && extraProbeWy !== undefined) {
      const ecx = Math.floor(extraProbeWx / (CHUNK_SIZE * 16));
      const ecy = Math.floor(extraProbeWy / (CHUNK_SIZE * 16));
      const ek = chunkKey(ecx, ecy);
      if (!this.chunks.has(ek)) {
        probeWx = extraProbeWx;
        probeWy = extraProbeWy;
        pcx = ecx;
        pcy = ecy;
        pk = ek;
      }
    }
    if (!this.chunks.has(pk)) {
      this.blockedFrontier = { cx: pcx, cy: pcy, wx: probeWx, wy: probeWy, until: now + 1800 };
      if (this.prefetchEnabled && !this.generatingChunks.has(pk)) {
        this.generatingChunks.add(pk);
        this.onNeedChunk?.(pcx, pcy);
      }
    }
  }

  private emitCombatSnapshotIfChanged(now: number): void {
    if (!this.onCombatChange) return;
    const snap = this.combat.getSnapshot(now, { wx: this.wx, wy: this.wy });
    const sig = `${Math.ceil(snap.hp)}:${Math.floor(snap.spirit)}:${snap.activeEnemyCount}:${snap.localEnemyCount}:${snap.isDodging ? 1 : 0}:${snap.playerBulletCount > 0 ? 1 : 0}:${snap.enemyBulletCount > 0 ? 1 : 0}:${snap.defeatedCount}:${snap.canceledBulletsCount}`;
    if (sig !== this.lastCombatSig) {
      this.lastCombatSig = sig;
      this.onCombatChange(snap);
    }
  }

  private update(dt: number, now: number): void {
    // PT-3 & PT-4：弹窗/对话/大地图/STG 战斗期间完全冻结大地图模拟与敌弹更新
    if (this.paused) {
      this.moving = false;
      return;
    }

    // 同步当前已加载区块中的 Agent 敌机（绝不自动补怪）
    this.combat.syncEnemiesFromChunks(this.chunks, this.flags, (ent) => this.isEntityVisible(ent), now);

    // 连续按住 Z 或鼠标左键射击
    if (!this.inputBlocked) {
      if (this.keys.has("z")) {
        this.combat.firePlayerShot(this.wx, this.wy, this.computeKeyboardAimAngle(), this.character, now);
      } else if (this.mouseFireHeld) {
        const ang = Math.atan2(this.lastMouseWorldY - (this.wy - 4), this.lastMouseWorldX - this.wx);
        this.updateFacingFromAngle(ang);
        this.combat.firePlayerShot(this.wx, this.wy, ang, this.character, now);
      }
    }

    const curCx = Math.floor(this.wx / (CHUNK_SIZE * 16));
    const curCy = Math.floor(this.wy / (CHUNK_SIZE * 16));
    const combatStep = this.combat.update(
      dt,
      now,
      {
        wx: this.wx,
        wy: this.wy,
        dir: this.dir,
        character: this.character,
        inShrine: curCx === 0 && curCy === 0,
      },
      {
        isWorldPassable: (wx, wy) => this.isWorldPassable(wx, wy),
        isProjectilePassable: (wx, wy) => this.isProjectilePassable(wx, wy),
        isEntityVisible: (ent) => this.isEntityVisible(ent),
        onEnemyDefeated: (entity, chunk) => {
          this.onEnemyDefeated?.(entity, chunk);
        },
        onPlayerDowned: () => {
          const shrineReady = this.chunks.has(chunkKey(0, 0));
          if (shrineReady) {
            this.wx = 7.5 * 16;
            this.wy = 9.5 * 16;
            this.safeWx = this.wx;
            this.safeWy = this.wy;
          } else {
            this.wx = this.safeWx;
            this.wy = this.safeWy;
          }
          const ncx = Math.floor(this.wx / (CHUNK_SIZE * 16));
          const ncy = Math.floor(this.wy / (CHUNK_SIZE * 16));
          this.onPlayerMoved?.(ncx, ncy, this.wx, this.wy);
          this.onPlayerDowned?.({ restoredToShrine: shrineReady });
        },
      },
    );

    // 带半径 4px 的滑动碰撞盒
    const canStay = (px: number, py: number) => this.isPlayerBoxPassable(px, py);

    if (combatStep.playerDeltaX !== 0 || combatStep.playerDeltaY !== 0) {
      const prevWx = this.wx;
      const prevWy = this.wy;
      const stepX = combatStep.playerDeltaX;
      const stepY = combatStep.playerDeltaY;
      if (Math.abs(stepX) > 1e-6) {
        const nx = this.wx + stepX;
        if (canStay(nx, this.wy)) this.wx = nx;
      }
      if (Math.abs(stepY) > 1e-6) {
        const ny = this.wy + stepY;
        if (canStay(this.wx, ny)) this.wy = ny;
      }
      const dodged = Math.abs(this.wx - prevWx) > 1e-6 || Math.abs(this.wy - prevWy) > 1e-6;
      this.moving = dodged;
      if (!dodged) {
        const len = Math.hypot(stepX, stepY);
        if (len > 1e-6) {
          const dirX = stepX / len;
          const dirY = stepY / len;
          const extraProbeWx = this.wx + stepX + Math.sign(stepX) * 4;
          const extraProbeWy = this.wy + stepY + Math.sign(stepY) * 2;
          this.probeBlockedFrontier(dirX, dirY, now, extraProbeWx, extraProbeWy);
        }
      } else {
        this.safeWx = this.wx;
        this.safeWy = this.wy;
        const cx = Math.floor(this.wx / (CHUNK_SIZE * 16));
        const cy = Math.floor(this.wy / (CHUNK_SIZE * 16));
        this.onPlayerMoved?.(cx, cy, this.wx, this.wy);
        this.checkFrontierPrefetch();
      }
    } else if (!this.inputBlocked) {
      let { dx, dy } = this.currentMoveInput();

      if (dx === 0 && dy === 0 && this.walkTarget) {
        const tx = this.walkTarget.wx - this.wx;
        const ty = this.walkTarget.wy - this.wy;
        if (Math.hypot(tx, ty) < 3) {
          this.walkTarget = null;
        } else {
          dx = tx;
          dy = ty;
        }
      }

      const len = Math.hypot(dx, dy);
      if (len > 0.001) {
        dx /= len;
        dy /= len;
        if (Math.abs(dx) > Math.abs(dy)) this.dir = dx < 0 ? "left" : "right";
        else this.dir = dy < 0 ? "up" : "down";

        const baseSpeed = this.keys.has("shift") ? 96 : 64; // px/s
        const speed = baseSpeed * (this.ruleModifiers.playerSpeedMultiplier ?? 1);
        const stepX = dx * speed * dt;
        const stepY = dy * speed * dt;
        const prevWx = this.wx;
        const prevWy = this.wy;

        if (Math.abs(stepX) > 1e-6) {
          const nx = this.wx + stepX;
          if (canStay(nx, this.wy)) this.wx = nx;
        }
        if (Math.abs(stepY) > 1e-6) {
          const ny = this.wy + stepY;
          if (canStay(this.wx, ny)) this.wy = ny;
        }

        const moved = Math.abs(this.wx - prevWx) > 1e-6 || Math.abs(this.wy - prevWy) > 1e-6;
        if (!moved && this.walkTarget) this.walkTarget = null;

        // 若玩家正试图迈入尚未生成的相邻区块，记录短暂边界提示并立刻触发高优先拉取
        if (!moved) {
          this.probeBlockedFrontier(dx, dy, now);
        }

        this.moving = moved;
        if (moved) {
          this.walkTime += dt * 8;
          this.safeWx = this.wx;
          this.safeWy = this.wy;
          const cx = Math.floor(this.wx / (CHUNK_SIZE * 16));
          const cy = Math.floor(this.wy / (CHUNK_SIZE * 16));
          this.onPlayerMoved?.(cx, cy, this.wx, this.wy);
          this.checkFrontierPrefetch();
        }
      } else {
        this.moving = false;
      }
    } else {
      this.moving = false;
    }

    // 相机平滑跟随
    this.camX += (this.wx - this.camX) * Math.min(1, dt * 10);
    this.camY += (this.wy - this.camY) * Math.min(1, dt * 10);

    // 更新附近可交互实体（半径 38px = 2.35 格）
    const near = this.findEntityNearWorldPx(this.wx, this.wy, 38);
    const prevId = this.nearbyEntity?.entity.id;
    this.nearbyEntity = near ? { entity: near.entity, chunk: near.chunk, distTiles: near.distPx / 16 } : null;
    if (this.nearbyEntity?.entity.id !== prevId) {
      this.onNearbyEntityChange?.(this.nearbyEntity ? { entity: this.nearbyEntity.entity, chunk: this.nearbyEntity.chunk } : null);
    }
    if (this.pendingInteractEntity && near && near.entity.id === this.pendingInteractEntity.entity.id && near.distPx <= 38) {
      const target = this.pendingInteractEntity;
      this.pendingInteractEntity = null;
      this.walkTarget = null;
      this.onInteractEntity?.(target.entity, target.chunk);
    }

    this.emitCombatSnapshotIfChanged(now);
  }

  /** 当玩家走进一个区块或靠近边界时，按剧情/NPC约定/任务目标与面朝方向优先级触发区块预取 */
  public checkFrontierPrefetch(): void {
    // 尚未收到总导演的宏观布局前，不盲猜东西南方向抢占 Builder 槽位
    if (!this.prefetchEnabled) return;

    const gx = this.wx / 16;
    const gy = this.wy / 16;
    const cx = Math.floor(gx / CHUNK_SIZE);
    const cy = Math.floor(gy / CHUNK_SIZE);
    const lx = gx - cx * CHUNK_SIZE;
    const ly = gy - cy * CHUNK_SIZE;

    const faceDx = this.dir === "left" ? -1 : this.dir === "right" ? 1 : 0;
    const faceDy = this.dir === "up" ? -1 : this.dir === "down" ? 1 : 0;

    // 挑选最高优先级的“跨区块”目标（即便当前一步在本地 (0,0)，也会立刻识别主线/NPC 约定指向的北方或目标区！）
    const allTargets: [number, number][] = [
      ...(this.priorityTargetChunk ? [this.priorityTargetChunk] : []),
      ...this.priorityTargetChunks,
    ];
    const target = allTargets.find(([tx, ty]) => tx !== cx || ty !== cy) ?? null;
    const curTargetDist = target ? Math.hypot(target[0] - cx, target[1] - cy) : 0;

    // 仅请求与当前已加载区块四向（N/S/W/E）直接邻接的前沿区块，绝不跳过空隙请求远方孤岛或未连通对角线
    // 收紧非任务方向的触发距离（仅当玩家真正走到距边界 <= 2.5 格时才触发），避免在神社院子里闲逛聊个天就浪费 API 预生成东西无关区块
    const rawCandidates: { tx: number; ty: number; edgeDist: number; maxAllowedDist: number }[] = [
      { tx: cx, ty: cy, edgeDist: 0, maxAllowedDist: 16 },
      { tx: cx, ty: cy - 1, edgeDist: ly, maxAllowedDist: 2.0 },
      { tx: cx, ty: cy + 1, edgeDist: CHUNK_SIZE - ly, maxAllowedDist: 2.0 },
      { tx: cx - 1, ty: cy, edgeDist: lx, maxAllowedDist: 2.0 },
      { tx: cx + 1, ty: cy, edgeDist: CHUNK_SIZE - lx, maxAllowedDist: 2.0 },
    ];
    const hasOrthogonalLoadedNeighbor = (tx: number, ty: number) =>
      this.chunks.has(chunkKey(tx, ty - 1)) ||
      this.chunks.has(chunkKey(tx, ty + 1)) ||
      this.chunks.has(chunkKey(tx - 1, ty)) ||
      this.chunks.has(chunkKey(tx + 1, ty));
    // 对角线仅在非常靠近转角且已与某个已生成区块四向直接邻接时才纳入候选
    if (lx < 3.0 && ly < 3.0 && hasOrthogonalLoadedNeighbor(cx - 1, cy - 1)) {
      rawCandidates.push({ tx: cx - 1, ty: cy - 1, edgeDist: lx + ly, maxAllowedDist: 4.0 });
    }
    if (lx > 13.0 && ly < 3.0 && hasOrthogonalLoadedNeighbor(cx + 1, cy - 1)) {
      rawCandidates.push({ tx: cx + 1, ty: cy - 1, edgeDist: 16 - lx + ly, maxAllowedDist: 4.0 });
    }
    if (lx < 3.0 && ly > 13.0 && hasOrthogonalLoadedNeighbor(cx - 1, cy + 1)) {
      rawCandidates.push({ tx: cx - 1, ty: cy + 1, edgeDist: lx + 16 - ly, maxAllowedDist: 4.0 });
    }
    if (lx > 13.0 && ly > 13.0 && hasOrthogonalLoadedNeighbor(cx + 1, cy + 1)) {
      rawCandidates.push({ tx: cx + 1, ty: cy + 1, edgeDist: 32 - lx - ly, maxAllowedDist: 4.0 });
    }

    const scored: { tx: number; ty: number; score: number; isCurrent: boolean }[] = [];
    for (const c of rawCandidates) {
      const isCurrent = c.tx === cx && c.ty === cy;
      const dx = c.tx - cx;
      const dy = c.ty - cy;
      const facingDot = dx * faceDx + dy * faceDy;

      let towardQuest = false;
      let isExactQuest = false;
      let awayFromQuest = false;
      if (target && !isCurrent) {
        const nextDist = Math.hypot(target[0] - c.tx, target[1] - c.ty);
        isExactQuest = c.tx === target[0] && c.ty === target[1];
        towardQuest = nextDist < curTargetDist - 0.15;
        awayFromQuest = nextDist > curTargetDist + 0.15;
      }

      // 朝向任务/NPC约定目标的方向高优先放行；普通无目标方向仅在玩家真正贴近边界（<= 2.5 格）时才预热
      const effectiveMaxDist = isCurrent
        ? 16
        : isExactQuest || towardQuest
          ? 16
          : facingDot > 0
            ? 2.5
            : facingDot < 0
              ? 1.5
              : c.maxAllowedDist;
      if (c.edgeDist > effectiveMaxDist) continue;

      let score = c.edgeDist;
      if (isCurrent) {
        score = -100;
      } else {
        if (towardQuest) score -= 12.0;
        if (isExactQuest) score -= 6.0;
        if (awayFromQuest) score += 2.5;
        if (facingDot > 0) score -= 3.5;
        else if (facingDot < 0 && !towardQuest) score += 4.8;
      }
      scored.push({ tx: c.tx, ty: c.ty, score, isCurrent });
    }

    scored.sort((a, b) => a.score - b.score);

    const now = performance.now();
    for (const [fk, retryAt] of [...this.failedChunkRetryAt.entries()]) {
      if (now >= retryAt) {
        this.failedChunkRetryAt.delete(fk);
        this.failedChunks.delete(fk);
      }
    }

    // 与服务端保守预热并发上限保持一致（BG_PREFETCH_CONCURRENCY = 2）
    const MAX_CONCURRENT_PREFETCH = 2;
    for (const item of scored) {
      const k = chunkKey(item.tx, item.ty);
      if (this.chunks.has(k) || this.generatingChunks.has(k) || this.failedChunks.has(k)) continue;
      if (!item.isCurrent && this.generatingChunks.size >= MAX_CONCURRENT_PREFETCH) break;
      this.generatingChunks.add(k);
      this.onNeedChunk?.(item.tx, item.ty);
    }
  }

  private render(now: number): void {
    const parent = this.canvas.parentElement;
    if (parent && (this.canvas.width !== parent.clientWidth || this.canvas.height !== parent.clientHeight)) {
      this.canvas.width = parent.clientWidth;
      this.canvas.height = parent.clientHeight;
    }

    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;

    const W = this.canvas.width;
    const H = this.canvas.height;

    // 深紫结界背景（未生成之地 = 博丽大结界/隙间）
    ctx.fillStyle = "#110b1a";
    ctx.fillRect(0, 0, W, H);

    const z = this.zoom;
    const viewLeft = this.camX - W / (2 * z);
    const viewTop = this.camY - H / (2 * z);
    const viewRight = this.camX + W / (2 * z);
    const viewBottom = this.camY + H / (2 * z);

    const minCx = Math.floor(viewLeft / 256) - 1;
    const maxCx = Math.floor(viewRight / 256) + 1;
    const minCy = Math.floor(viewTop / 256) - 1;
    const maxCy = Math.floor(viewBottom / 256) + 1;

    ctx.save();
    ctx.scale(z, z);
    ctx.translate(-Math.floor(viewLeft), -Math.floor(viewTop));

    const waterFrame = Math.floor(now / 380) % 3;
    const ySortedDrawables: { sortY: number; draw: () => void }[] = [];

    // 1) 绘制所有可见区块的地面与扁平装饰，收集高物体进 Y-sort 队列
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = chunkKey(cx, cy);
        const chunk = this.chunks.get(key);
        if (!chunk) {
          this.drawBarrierChunk(ctx, cx, cy, now, this.generatingChunks.has(key));
          continue;
        }
        const rev = this.reveals.get(key);

        for (let ly = 0; ly < CHUNK_SIZE; ly++) {
          for (let lx = 0; lx < CHUNK_SIZE; lx++) {
            const idx = ly * CHUNK_SIZE + lx;
            const unlock = rev ? rev.unlockAt[idx] : 0;
            const age = now - unlock;
            if (age < 0) {
              // 尚未长出的单格：画结界微光
              const wx = (cx * CHUNK_SIZE + lx) * 16;
              const wy = (cy * CHUNK_SIZE + ly) * 16;
              if ((lx + ly) % 2 === 0) {
                ctx.fillStyle = "rgba(130, 70, 190, 0.14)";
                ctx.fillRect(wx, wy, 16, 16);
              }
              continue;
            }

            // 刚长出来的 260ms 内有上浮与金白色结界消散闪光
            const growProgress = Math.min(1, age / 260);
            const yOffset = growProgress < 1 ? Math.round((1 - growProgress) * 5) : 0;
            const wx = (cx * CHUNK_SIZE + lx) * 16;
            const wy = (cy * CHUNK_SIZE + ly) * 16 + yOffset;
            const variantSeed = hash2(cx * 16 + lx, cy * 16 + ly, 77);

            const gId = chunk.ground[idx];
            this.drawGroundTile(ctx, gId, wx, wy, variantSeed, waterFrame);

            if (growProgress < 1) {
              ctx.fillStyle = `rgba(255, 235, 175, ${(1 - growProgress) * 0.65})`;
              ctx.fillRect(wx, wy, 16, 16);
            }

            const ovId = chunk.overlay[idx];
            if (ovId) {
              const ovDef = TILE_BY_ID[ovId];
              if (ovDef?.tall) {
                const drawWx = wx, drawWy = wy;
                ySortedDrawables.push({
                  sortY: wy + 15,
                  draw: () => this.drawOverlayTile(ctx, ovId, drawWx, drawWy, variantSeed),
                });
              } else {
                this.drawOverlayTile(ctx, ovId, wx, wy, variantSeed);
              }
            }
          }
        }

        // 建筑预制件（内置 + Agent 自绘 customAssets prefab）加入 Y-sort
        for (const s of chunk.structures) {
          const p = PREFAB_BY_ID[s.prefab];
          const ca = !p ? this.customAssets[s.prefab] : undefined;
          if (!p && (!ca || ca.kind !== "prefab")) continue;
          const pw = p ? p.w : (ca!.w ?? Math.max(1, Math.round(ca!.width / 16)));
          const ph = p ? p.h : (ca!.h ?? Math.max(1, Math.min(Math.round(ca!.height / 16), 3)));
          const overhang = p ? p.overhang : (ca!.overhang ?? Math.max(0, Math.ceil(ca!.height / 16) - ph));
          const centerIdx = Math.min(255, (s.y + Math.floor(ph / 2)) * CHUNK_SIZE + (s.x + Math.floor(pw / 2)));
          const unlock = rev ? rev.unlockAt[centerIdx] : 0;
          if (now < unlock) continue;
          const age = now - unlock;
          const growProgress = Math.min(1, age / 320);
          const yOffset = growProgress < 1 ? Math.round((1 - growProgress) * 6) : 0;
          const wx = (cx * CHUNK_SIZE + s.x) * 16;
          const wy = (cy * CHUNK_SIZE + s.y) * 16 + yOffset;
          ySortedDrawables.push({
            sortY: (cy * CHUNK_SIZE + s.y + ph) * 16 - 1,
            draw: () => {
              if (p) {
                this.drawPrefab(ctx, s.prefab, wx, wy, pw, ph, overhang);
              } else if (ca) {
                this.drawCustomPrefab(ctx, ca, wx, wy, pw, ph, overhang);
              }
            },
          });
        }

        // 可交互实体（NPC / Boss / 异变线索 / 宝箱 / 奉纳点）加入 Y-sort（大地图即时战斗敌机改由 combat 引擎实时绘制）
        for (const ent of chunk.entities ?? []) {
          if (!this.isEntityVisible(ent)) continue;
          if (isOverworldCombatEnemy(ent)) continue;
          const idx = Math.min(255, ent.y * CHUNK_SIZE + ent.x);
          const unlock = rev ? rev.unlockAt[idx] : 0;
          if (now < unlock) continue;
          const ewx = (cx * CHUNK_SIZE + ent.x + 0.5) * 16;
          const ewy = (cy * CHUNK_SIZE + ent.y + 0.85) * 16;
          ySortedDrawables.push({
            sortY: ewy,
            draw: () => this.drawWorldEntity(ctx, ent, ewx, ewy, now),
          });
        }
      }
    }

    // 1.5) 正在离场的实体：角色沿地面实打实迈步走远（前 80% 保持完全不透明，末尾 20% 迅速收尾，绝不像鬼魂半透明飘浮）
    if (this.departingAnims.length > 0) {
      const stillActive: typeof this.departingAnims = [];
      for (const anim of this.departingAnims) {
        const progress = (now - anim.startAt) / anim.durationMs;
        if (progress >= 1) continue;
        stillActive.push(anim);
        const isChar = anim.ent.kind === "npc" || anim.ent.kind === "boss";
        const travelPx = isChar ? 72 : 10;
        const strideBob = isChar ? Math.abs(Math.sin(progress * Math.PI * 8)) * 1.5 : 0;
        const curX = anim.startWx + anim.dx * progress * travelPx;
        const curY = anim.startWy + anim.dy * progress * travelPx - strideBob;
        const alpha = isChar
          ? (progress < 0.8 ? 1 : Math.max(0, 1 - (progress - 0.8) / 0.2))
          : Math.max(0, 1 - progress);
        const walkFrame = Math.floor(progress * 12) % 4;
        ySortedDrawables.push({
          sortY: curY,
          draw: () => {
            ctx.save();
            ctx.globalAlpha = alpha;
            if (isChar) {
              // 脚下轻扬的步伐尘点
              ctx.fillStyle = `rgba(240, 232, 212, ${(alpha * 0.55).toFixed(2)})`;
              for (let i = 0; i < 3; i++) {
                const trail = (i + 1) * 5;
                ctx.fillRect(
                  Math.round(curX - anim.dx * trail + (i - 1) * 2),
                  Math.round(curY - anim.dy * trail),
                  2,
                  2,
                );
              }
            }
            this.drawWorldEntity(ctx, anim.ent, curX, curY, now, isChar ? { dir: anim.dir, frameIdx: walkFrame } : undefined);
            if (anim.partingLabel && alpha > 0.15) {
              const txt = anim.partingLabel.slice(0, 18);
              ctx.font = "6px sans-serif";
              const tw = Math.max(36, ctx.measureText(txt).width + 8);
              const bx = Math.round(curX - tw / 2);
              const by = Math.round(curY - 34);
              ctx.fillStyle = "rgba(18, 12, 26, 0.9)";
              ctx.fillRect(bx, by, Math.round(tw), 10);
              ctx.strokeStyle = "#7ee8fa";
              ctx.lineWidth = 0.6;
              ctx.strokeRect(bx, by, Math.round(tw), 10);
              ctx.fillStyle = "#c4f6ff";
              ctx.textAlign = "center";
              ctx.fillText(txt, Math.round(curX), by + 7);
              ctx.textAlign = "start";
            }
            ctx.restore();
          },
        });
      }
      this.departingAnims = stillActive;
    }

    // 1.6) 大地图实时战斗敌机（含自定义 customSprite 像素图）加入 Y-sort
    for (const enemy of this.combat.enemies.values()) {
      if (enemy.defeated) continue;
      const spriteCanvas = enemy.entity.appearance.customSprite
        ? this.getCustomAssetCanvas(enemy.entity.appearance.customSprite)
        : null;
      ySortedDrawables.push({
        sortY: enemy.wy,
        draw: () => this.combat.renderEnemy(ctx, enemy, now, spriteCanvas),
      });
    }

    // 2) 玩家加入 Y-sort（含闪避残影与受击闪烁）
    this.combat.renderAfterimages(ctx, now);
    ySortedDrawables.push({
      sortY: this.wy,
      draw: () => {
        this.drawPlayer(ctx, now);
      },
    });

    ySortedDrawables.sort((a, b) => a.sortY - b.sortY);
    for (const item of ySortedDrawables) item.draw();

    // 2.5) 大地图战斗投射物、近战消弹弧、灵力珠与火花粒子
    this.combat.renderEffects(ctx, now);

    // 3) 当前所在群系的环境氛围色调与轻量氛围粒子
    const curChunk = this.chunks.get(chunkKey(Math.floor(this.wx / 256), Math.floor(this.wy / 256)));
    if (curChunk) {
      const biome = BIOME_BY_ID[curChunk.biome];
      if (biome?.tint) {
        ctx.fillStyle = biome.tint;
        ctx.fillRect(Math.floor(viewLeft), Math.floor(viewTop), Math.ceil(W / z) + 2, Math.ceil(H / z) + 2);
      }
      this.drawBiomeAmbientParticles(ctx, curChunk.biome, now, viewLeft, viewTop, W / z, H / z);
    }

    // 4) 仅在玩家主动撞上未生成区块边缘时，于该边界就地显示轻微提示（遵守 SEED_SCOPE §6）
    if (this.blockedFrontier) {
      const bf = this.blockedFrontier;
      const bk = chunkKey(bf.cx, bf.cy);
      if (now >= bf.until || this.chunks.has(bk)) {
        this.blockedFrontier = null;
      } else {
        const alpha = Math.min(1, (bf.until - now) / 450);
        const label = `前方境域 (${bf.cx},${bf.cy}) 展开中…`;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.font = "6px sans-serif";
        const tw = Math.max(76, ctx.measureText(label).width + 10);
        const lx = Math.round(this.wx - tw / 2);
        const ly = Math.round(this.wy - 34);
        ctx.fillStyle = "rgba(20, 12, 32, 0.92)";
        ctx.fillRect(lx, ly, Math.round(tw), 11);
        ctx.strokeStyle = "#d9a9ff";
        ctx.lineWidth = 0.7;
        ctx.strokeRect(lx, ly, Math.round(tw), 11);
        ctx.fillStyle = "#f2ddff";
        ctx.textAlign = "center";
        ctx.fillText(label, Math.round(this.wx), ly + 8);
        ctx.textAlign = "start";
        ctx.restore();
      }
    }

    ctx.restore();

    // 5) 屏幕空间：追踪目标指引（画面外 → 边缘箭头 + 距离；画面内 → 头顶跳动菱形）
    if (this.guideTarget && !this.paused) {
      this.drawGuideIndicator(ctx, now, W, H, viewLeft, viewTop, z);
    }
  }

  private drawGuideIndicator(
    ctx: CanvasRenderingContext2D,
    now: number,
    W: number,
    H: number,
    viewLeft: number,
    viewTop: number,
    z: number,
  ): void {
    const gt = this.guideTarget!;
    const sx = (gt.wx - Math.floor(viewLeft)) * z;
    const sy = (gt.wy - Math.floor(viewTop)) * z;
    const color = gt.main ? "#ffd166" : "#7ee8fa";
    const distTiles = Math.round(Math.hypot(gt.wx - this.wx, gt.wy - this.wy) / 16);
    const marginL = 28, marginR = 28, marginT = 172, marginB = 40;
    const onScreen = sx >= marginL && sx <= W - marginR && sy >= 40 && sy <= H - marginB;
    ctx.save();
    if (onScreen) {
      if (distTiles <= 1) {
        ctx.restore();
        return;
      }
      const bob = Math.sin(now / 200) * 4;
      const cy = sy - 34 * Math.min(z, 3) / 3 - 22 + bob;
      ctx.translate(Math.round(sx), Math.round(cy));
      ctx.fillStyle = "rgba(20, 12, 32, 0.75)";
      ctx.beginPath();
      ctx.moveTo(0, 10); ctx.lineTo(-9, -2); ctx.lineTo(0, -12); ctx.lineTo(9, -2); ctx.closePath();
      ctx.fill();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, 7); ctx.lineTo(-6, -2); ctx.lineTo(0, -9); ctx.lineTo(6, -2); ctx.closePath();
      ctx.fill();
      ctx.restore();
      return;
    }
    // 画面外：把箭头钳制在屏幕边缘，指向目标方向
    const cxs = W / 2, cys = H / 2;
    const ang = Math.atan2(sy - cys, sx - cxs);
    const halfW = W / 2 - Math.max(marginL, marginR) - 6;
    const topLimit = cys - marginT;
    const botLimit = H / 2 - marginB - 6;
    const dx = Math.cos(ang), dy = Math.sin(ang);
    const tx = Math.abs(dx) > 1e-6 ? halfW / Math.abs(dx) : Infinity;
    const ty = dy < 0 ? topLimit / Math.max(1e-6, -dy) : botLimit / Math.max(1e-6, dy);
    const t = Math.min(tx, ty);
    const ax = cxs + dx * t;
    const ay = cys + dy * t;
    const pulse = 0.75 + 0.25 * Math.sin(now / 180);
    ctx.translate(Math.round(ax), Math.round(ay));
    ctx.save();
    ctx.rotate(ang);
    ctx.globalAlpha = pulse;
    ctx.fillStyle = "rgba(20, 12, 32, 0.85)";
    ctx.beginPath();
    ctx.moveTo(17, 0); ctx.lineTo(-9, -12); ctx.lineTo(-4, 0); ctx.lineTo(-9, 12); ctx.closePath();
    ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(13, 0); ctx.lineTo(-6, -8); ctx.lineTo(-2, 0); ctx.lineTo(-6, 8); ctx.closePath();
    ctx.fill();
    ctx.restore();
    // 标签：任务名 + 距离（放在箭头内侧，避免出屏）
    const label = `${gt.label.length > 12 ? gt.label.slice(0, 12) + "…" : gt.label} · ${distTiles}格`;
    ctx.font = "12px sans-serif";
    const tw = ctx.measureText(label).width + 12;
    let lx = -dx * 26 - tw / 2;
    const ly = -dy * 26 - 8;
    lx = Math.max(-ax + 6, Math.min(W - ax - tw - 6, lx));
    ctx.fillStyle = "rgba(20, 12, 32, 0.82)";
    ctx.fillRect(Math.round(lx), Math.round(ly), Math.round(tw), 17);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(lx) + 0.5, Math.round(ly) + 0.5, Math.round(tw) - 1, 16);
    ctx.fillStyle = "#fff6dc";
    ctx.fillText(label, Math.round(lx + 6), Math.round(ly + 13));
    ctx.restore();
  }

  /** 轻量群系环境氛围粒子（确定性循环，零每帧分配） */
  private drawBiomeAmbientParticles(
    ctx: CanvasRenderingContext2D,
    biomeId: string,
    now: number,
    viewLeft: number,
    viewTop: number,
    viewW: number,
    viewH: number,
  ): void {
    const isSakura = biomeId === "shrine_grounds" || biomeId === "netherworld";
    const isMist = biomeId === "lake" || biomeId === "mansion_grounds";
    const isSpores = biomeId === "magic_forest";
    const isSnow = biomeId === "snowfield";
    if (!isSakura && !isMist && !isSpores && !isSnow) return;

    const spanW = Math.max(120, Math.ceil(viewW) + 32);
    const spanH = Math.max(100, Math.ceil(viewH) + 32);
    const baseX = Math.floor(viewLeft) - 16;
    const baseY = Math.floor(viewTop) - 16;
    const t = now * 0.001;
    const count = isMist ? 18 : 24;

    for (let i = 0; i < count; i++) {
      const s = this.ambientSeeds[i];
      if (isSakura) {
        const px = baseX + ((((s.u * spanW - t * (10 + s.speed * 7) + Math.sin(t * 1.6 + s.phase) * 9) % spanW) + spanW) % spanW);
        const py = baseY + ((((s.v * spanH + t * (9 + s.speed * 8)) % spanH) + spanH) % spanH);
        ctx.fillStyle = s.alt ? "rgba(255, 206, 226, 0.78)" : "rgba(244, 168, 200, 0.72)";
        ctx.fillRect(Math.round(px), Math.round(py), s.size + 1, 1);
        if (s.size > 1) {
          ctx.fillRect(Math.round(px + 1), Math.round(py + 1), 1, 1);
        }
      } else if (isMist) {
        const px = baseX + ((((s.u * spanW + t * (4 + s.speed * 4) * (s.alt ? 1 : -0.7)) % spanW) + spanW) % spanW);
        const py = baseY + ((((s.v * spanH + Math.sin(t * 0.7 + s.phase) * 6) % spanH) + spanH) % spanH);
        const alpha = 0.11 + 0.08 * (0.5 + 0.5 * Math.sin(t * 1.1 + s.phase));
        ctx.fillStyle = biomeId === "mansion_grounds"
          ? `rgba(225, 102, 118, ${alpha.toFixed(3)})`
          : `rgba(212, 232, 255, ${alpha.toFixed(3)})`;
        const w = 6 + s.size * 4;
        const h = 3 + s.size;
        ctx.fillRect(Math.round(px), Math.round(py), w, h);
      } else if (isSpores) {
        const px = baseX + ((((s.u * spanW + Math.sin(t * 0.9 + s.phase) * 10 + t * s.drift * 4) % spanW) + spanW) % spanW);
        const py = baseY + ((((s.v * spanH - t * (4 + s.speed * 5)) % spanH) + spanH) % spanH);
        const glow = 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(t * 2.4 + s.phase));
        ctx.fillStyle = s.alt
          ? `rgba(116, 240, 212, ${glow.toFixed(3)})`
          : `rgba(248, 218, 120, ${glow.toFixed(3)})`;
        ctx.fillRect(Math.round(px), Math.round(py), s.size, s.size);
      } else if (isSnow) {
        const px = baseX + ((((s.u * spanW + Math.sin(t * 1.2 + s.phase) * 7 - t * 3) % spanW) + spanW) % spanW);
        const py = baseY + ((((s.v * spanH + t * (14 + s.speed * 10)) % spanH) + spanH) % spanH);
        ctx.fillStyle = s.alt ? "rgba(242, 249, 255, 0.85)" : "rgba(214, 234, 252, 0.68)";
        ctx.fillRect(Math.round(px), Math.round(py), s.size, s.size);
      }
    }
  }

  /** 绘制尚未生成的结界边界（安静呈现，不默认展示等待或重试提示） */
  private drawBarrierChunk(ctx: CanvasRenderingContext2D, cx: number, cy: number, now: number, _generating: boolean): void {
    const bx = cx * 256;
    const by = cy * 256;
    const pulse = 0.5 + 0.5 * Math.sin(now / 700 + cx * 1.3 + cy * 0.9);
    ctx.fillStyle = `rgba(85, 45, 130, ${0.06 + pulse * 0.04})`;
    ctx.fillRect(bx + 2, by + 2, 252, 252);

    ctx.strokeStyle = "rgba(140, 90, 195, 0.18)";
    ctx.lineWidth = 1;
    ctx.strokeRect(bx + 0.5, by + 0.5, 255, 255);
  }

  private drawGroundTile(
    ctx: CanvasRenderingContext2D,
    id: string,
    wx: number,
    wy: number,
    variantSeed: number,
    waterFrame: number,
  ): void {
    const entry = this.manifest?.tiles[id];
    if (entry && this.atlasImg && entry.variants.length > 0) {
      const v = entry.variants[variantSeed % entry.variants.length];
      const f = v.frames[waterFrame % v.frames.length];
      ctx.drawImage(this.atlasImg, f.x, f.y, f.w, f.h, wx, wy, 16, 16);
      return;
    }
    // 兜底像素着色
    const colors: Record<string, string> = {
      grass: "#4e8c45", grass_lush: "#3b7339", meadow: "#5fa14d", grass_sakura: "#6b9460",
      moss: "#366844", dirt: "#9c744c", gravel: "#cbc5b9", path_stone: "#8d8a84",
      stone_floor: "#7b7980", brick_floor: "#984b43", wood_floor: "#8c6239", field: "#6e5233",
      sand: "#d6be86", mud: "#594433", snow: "#e6eef5", ice: "#99d1e8", cave_floor: "#3c3542",
      water_shallow: "#4899c4", water_deep: "#2a6294", lava: "#d95326", bridge_wood: "#7d542f",
      cliff: "#544c52", wall_stone: "#5f5d66", wall_brick_red: "#7a2e2e", wall_wood: "#5c4028",
    };
    ctx.fillStyle = colors[id] ?? "#4e8c45";
    ctx.fillRect(wx, wy, 16, 16);
  }

  private drawOverlayTile(
    ctx: CanvasRenderingContext2D,
    id: string,
    wx: number,
    wy: number,
    variantSeed: number,
  ): void {
    const entry = this.manifest?.tiles[id];
    if (entry && this.atlasImg && entry.variants.length > 0) {
      const v = entry.variants[variantSeed % entry.variants.length];
      const f = v.frames[0];
      const drawY = f.h === 32 ? wy - 16 : wy;
      ctx.drawImage(this.atlasImg, f.x, f.y, f.w, f.h, wx, drawY, f.w, f.h);
      return;
    }
    const def = TILE_BY_ID[id];
    if (def?.tall) {
      ctx.fillStyle = "rgba(0,0,0,0.25)";
      ctx.fillRect(wx + 2, wy + 11, 12, 4);
      ctx.fillStyle = id.includes("sakura") ? "#e38fb7" : id.includes("maple") ? "#cc4b2b" : "#2e6332";
      ctx.fillRect(wx + 2, wy - 12, 12, 20);
      ctx.fillStyle = "#5c3c24";
      ctx.fillRect(wx + 6, wy + 6, 4, 8);
    } else {
      ctx.fillStyle = id.includes("flower") ? "#f2d14b" : "#3a6e36";
      ctx.fillRect(wx + 5, wy + 5, 6, 6);
    }
  }

  private drawPrefab(
    ctx: CanvasRenderingContext2D,
    id: string,
    wx: number,
    wy: number,
    w: number,
    h: number,
    overhang: number,
  ): void {
    const p = this.manifest?.prefabs[id];
    if (p && this.atlasImg) {
      ctx.drawImage(this.atlasImg, p.x, p.y, p.w, p.h, wx, wy - overhang * 16, p.w, p.h);
      return;
    }
    ctx.fillStyle = "#8c2d2d";
    ctx.fillRect(wx, wy - overhang * 16, w * 16, (h + overhang) * 16);
  }

  private drawCustomPrefab(
    ctx: CanvasRenderingContext2D,
    asset: CustomAssetDef,
    wx: number,
    wy: number,
    w: number,
    h: number,
    overhang: number,
  ): void {
    const cvs = this.getCustomAssetCanvas(asset.id);
    if (cvs) {
      const dx = Math.round(wx + (w * 16 - cvs.width) / 2);
      const dy = Math.round(wy + h * 16 - cvs.height);
      ctx.drawImage(cvs, dx, dy);
      return;
    }
    ctx.fillStyle = "#8c2d2d";
    ctx.fillRect(wx, wy - overhang * 16, w * 16, (h + overhang) * 16);
  }

  private drawPlayer(ctx: CanvasRenderingContext2D, now = performance.now()): void {
    const sp = this.manifest?.sprites[this.character];
    const img = this.spriteImgs.get(this.character);
    const dirIdx = ["down", "left", "right", "up"].indexOf(this.dir);
    const frameIdx = this.moving ? (Math.floor(this.walkTime) % 4) : 0;
    const invulnBlink =
      this.combat.isInvulnerable(now) &&
      !this.combat.isDodging(now) &&
      Math.floor(now / 70) % 2 === 0;

    ctx.save();
    if (invulnBlink) ctx.globalAlpha = 0.45;
    if (sp && img) {
      const sx = frameIdx * sp.frameW;
      const sy = Math.max(0, dirIdx) * sp.frameH;
      ctx.drawImage(img, sx, sy, sp.frameW, sp.frameH, Math.round(this.wx - sp.frameW / 2), Math.round(this.wy - sp.frameH + 2), sp.frameW, sp.frameH);
      ctx.restore();
      return;
    }
    // 兜底绘制巫女/魔法使小人
    const x = Math.round(this.wx - 8);
    const y = Math.round(this.wy - 22);
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(x + 3, y + 20, 10, 3);
    ctx.fillStyle = this.character === "reimu" ? "#c93038" : "#28242c";
    ctx.fillRect(x + 3, y + 10, 10, 11);
    ctx.fillStyle = "#f5d6b8";
    ctx.fillRect(x + 4, y + 3, 8, 7);
    ctx.restore();
  }

  /** 绘制由 Agent 生成的可交互实体 */
  private drawWorldEntity(
    ctx: CanvasRenderingContext2D,
    ent: WorldEntity,
    ewx: number,
    ewy: number,
    now: number,
    walkOverride?: { dir: "n" | "s" | "w" | "e"; frameIdx: number },
  ): void {
    const completed = Boolean(ent.completedIfFlag && this.flags[ent.completedIfFlag]);
    const isNear = !walkOverride && this.nearbyEntity?.entity.id === ent.id;
    const isTrackedTarget = !walkOverride && this.trackedTargetEntityId === ent.id;
    const isCharacterEntity = ent.kind === "npc" || ent.kind === "boss";
    const distTiles = Math.hypot(ewx - this.wx, ewy - this.wy) / 16;
    const bob = Math.round(Math.sin(now / 220 + ewx * 0.1) * 1.6);
    const x = Math.round(ewx - 8);
    const y = Math.round(ewy - 20);

    // 1) 脚下光环：当前追踪目标拥有醒目脉动金环；非目标普通风物物件保持低调微光，避免满屏喧宾夺主
    ctx.save();
    if (isTrackedTarget) {
      const pulse = 0.5 + 0.5 * Math.sin(now / 240);
      ctx.fillStyle = `rgba(255, 220, 102, ${(0.34 + pulse * 0.24).toFixed(2)})`;
      ctx.beginPath();
      ctx.ellipse(Math.round(ewx), Math.round(ewy), 10 + pulse * 2.5, 5 + pulse * 1.4, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = `rgba(255, 232, 130, ${(0.65 + pulse * 0.35).toFixed(2)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.ellipse(Math.round(ewx), Math.round(ewy), 11 + pulse * 3, 5.5 + pulse * 1.6, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (isCharacterEntity || ent.blocksPassageUntilFlag || isNear) {
      ctx.fillStyle = completed
        ? "rgba(90, 181, 122, 0.24)"
        : ent.kind === "boss"
          ? "rgba(227, 76, 80, 0.38)"
          : isNear
            ? "rgba(255, 220, 110, 0.44)"
            : "rgba(228, 182, 92, 0.22)";
      ctx.beginPath();
      ctx.ellipse(Math.round(ewx), Math.round(ewy), isNear ? 10 : 8, isNear ? 5 : 4, 0, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = completed ? "rgba(90, 181, 122, 0.14)" : "rgba(210, 215, 240, 0.16)";
      ctx.beginPath();
      ctx.ellipse(Math.round(ewx), Math.round(ewy), 6, 3, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // 2) 实体本体绘制（优先支持 Agent 自绘 customSprite，居中底边对齐脚底）
    const customSpriteCanvas = ent.appearance.customSprite
      ? this.getCustomAssetCanvas(ent.appearance.customSprite)
      : null;
    let entityTopY = y;
    if (customSpriteCanvas) {
      const floatY = isCharacterEntity ? 0 : bob;
      const drawX = Math.round(ewx - customSpriteCanvas.width / 2);
      const drawY = Math.round(ewy - customSpriteCanvas.height + 2 + floatY);
      ctx.drawImage(customSpriteCanvas, drawX, drawY);
      entityTopY = Math.min(y, drawY);
    } else if (isCharacterEntity && ent.appearance.sprite && this.manifest?.sprites[ent.appearance.sprite] && this.spriteImgs.get(ent.appearance.sprite)) {
      const sp = this.manifest.sprites[ent.appearance.sprite];
      const img = this.spriteImgs.get(ent.appearance.sprite)!;
      const dirRow = walkOverride
        ? ({ s: 0, w: 1, e: 2, n: 3 }[walkOverride.dir])
        : 0;
      const sx = (walkOverride ? walkOverride.frameIdx : 0) * sp.frameW;
      const sy = dirRow * sp.frameH;
      ctx.drawImage(img, sx, sy, sp.frameW, sp.frameH, Math.round(ewx - sp.frameW / 2), Math.round(ewy - sp.frameH + 2), sp.frameW, sp.frameH);
    } else if (ent.kind === "treasure") {
      // 奉纳百货木匣 / 灵力簇
      ctx.fillStyle = "#1c1624";
      ctx.fillRect(x + 2, y + 9, 12, 10);
      ctx.fillStyle = ent.appearance.outfit;
      ctx.fillRect(x + 3, y + 10, 10, 8);
      ctx.fillStyle = ent.appearance.hair;
      ctx.fillRect(x + 3, y + 13, 10, 2);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x + 7, y + 12, 2, 4);
    } else if (!isCharacterEntity) {
      // 悬浮闪烁的异变灵气结晶 / 灵水坛 / 可交互物件（绝不把非人物物件画成小人）
      const cy = y + 6 + bob;
      ctx.fillStyle = "#1c1624";
      ctx.fillRect(x + 4, cy, 8, 12);
      ctx.fillStyle = ent.appearance.hair;
      ctx.fillRect(x + 5, cy + 1, 6, 10);
      ctx.fillStyle = ent.appearance.accent;
      ctx.fillRect(x + 6, cy + 3, 2, 4);
    } else {
      // Q 版东方角色像素绘制（带发色、服饰、头饰/蝴蝶结/女仆发箍/恶魔翼）
      if (ent.appearance.hat === "wings") {
        ctx.fillStyle = "#2b192e";
        ctx.fillRect(x, y + 9, 3, 6);
        ctx.fillRect(x + 13, y + 9, 3, 6);
      }
      // 描边底
      ctx.fillStyle = "#1c1624";
      ctx.fillRect(x + 3, y + 2, 10, 18);
      // 衣服裙摆 + 迈步双足
      ctx.fillStyle = ent.appearance.outfit;
      ctx.fillRect(x + 4, y + 10, 8, 8);
      ctx.fillStyle = ent.appearance.accent;
      ctx.fillRect(x + 6, y + 11, 4, 6);
      const stepPhase = walkOverride ? (walkOverride.frameIdx % 2 === 0 ? 1 : -1) : 0;
      ctx.fillStyle = "#2b1d2e";
      ctx.fillRect(x + 5, y + 18 + (stepPhase > 0 ? 1 : 0), 2, 2);
      ctx.fillRect(x + 9, y + 18 + (stepPhase < 0 ? 1 : 0), 2, 2);
      // 脸与头发
      ctx.fillStyle = "#f7dcc4";
      ctx.fillRect(x + 5, y + 5, 6, 5);
      ctx.fillStyle = ent.appearance.hair;
      ctx.fillRect(x + 4, y + 3, 8, 3);
      ctx.fillRect(x + 4, y + 5, 1, 4);
      ctx.fillRect(x + 11, y + 5, 1, 4);
      // 眼睛
      ctx.fillStyle = "#1c1624";
      ctx.fillRect(x + 6, y + 7, 1, 2);
      ctx.fillRect(x + 9, y + 7, 1, 2);
      // 头饰
      if (ent.appearance.hat === "ribbon") {
        ctx.fillStyle = "#e34c50";
        ctx.fillRect(x + 3, y + 1, 3, 2);
        ctx.fillRect(x + 10, y + 1, 3, 2);
      } else if (ent.appearance.hat === "witch") {
        ctx.fillStyle = "#231926";
        ctx.fillRect(x + 2, y + 2, 12, 2);
        ctx.fillRect(x + 5, y - 1, 6, 3);
      } else if (ent.appearance.hat === "maid" || ent.appearance.hat === "crown") {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(x + 5, y + 1, 6, 2);
      }
    }

    // 3) 头顶浮动标记牌：追踪目标始终显示金色 ★ 目标标牌；NPC/Boss 常驻清晰标记；普通风物/拾取物靠近时才浮现，避免满屏杂乱
    const badgeY = entityTopY - 8 + bob;
    const showBadge = !walkOverride && (isTrackedTarget || isCharacterEntity || ent.blocksPassageUntilFlag || isNear || distTiles <= 3.6);
    if (showBadge) {
      const badgeBg = isTrackedTarget
        ? "#d99b1c"
        : completed
          ? "#2d6e46"
          : ent.marker === "⚔"
            ? "#b8252b"
            : ent.marker === "?"
              ? "#25689e"
              : "#9a6c1d";
      ctx.fillStyle = isTrackedTarget ? "#fff2a6" : "#140d1d";
      ctx.fillRect(Math.round(ewx - 5), badgeY - 1, 10, 9);
      ctx.fillStyle = badgeBg;
      ctx.fillRect(Math.round(ewx - 4), badgeY, 8, 7);
      ctx.fillStyle = "#fff8e7";
      ctx.font = "bold 7px monospace";
      ctx.textAlign = "center";
      ctx.fillText(isTrackedTarget ? "★" : completed ? "✓" : ent.marker, Math.round(ewx), badgeY + 6);
    }

    // 4) 仅在靠近、未处于对话且未被弹窗/暂停阻断输入时，在角色头顶轻浮简洁的 [E] 名字气泡（R4-2）
    if (shouldRenderInteractBadge(this.inputBlocked, this.paused, isNear, this.talkingEntityId === ent.id)) {
      const label = `[E] ${ent.name}`;
      ctx.font = "6px sans-serif";
      const tw = Math.max(36, ctx.measureText(label).width + 8);
      ctx.fillStyle = "rgba(18, 12, 26, 0.92)";
      ctx.fillRect(Math.round(ewx - tw / 2), badgeY - 11, Math.round(tw), 9);
      ctx.strokeStyle = isTrackedTarget ? "#ffdf70" : "#c49a52";
      ctx.lineWidth = 0.7;
      ctx.strokeRect(Math.round(ewx - tw / 2), badgeY - 11, Math.round(tw), 9);
      ctx.fillStyle = "#fff1c2";
      ctx.textAlign = "center";
      ctx.fillText(label, Math.round(ewx), badgeY - 4.5);
    }
    ctx.textAlign = "start";
  }
}
