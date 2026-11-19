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
import { CHUNK_SIZE, ChunkData, WorldEntity, chunkKey } from "../../shared/world/types";
import { isTilePassableInChunk } from "../../shared/world/validator";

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

  /** 已完成的交互状态标记（由 Agent 定义的实体使用） */
  public flags: Record<string, boolean> = {};
  public nearbyEntity: { entity: WorldEntity; chunk: ChunkData; distTiles: number } | null = null;
  private pendingInteractEntity: { entity: WorldEntity; chunk: ChunkData } | null = null;

  private rafId = 0;
  private lastTs = performance.now();

  constructor(private canvas: HTMLCanvasElement) {
    void this.loadAssets();
    this.bindInput();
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

  public clearFailedChunks(): void {
    this.failedChunks.clear();
  }

  public replaceAllChunks(chunksMap: Record<string, ChunkData>): void {
    const prevKeys = new Set(this.chunks.keys());
    this.chunks.clear();
    this.failedChunks.clear();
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
    return isTilePassableInChunk(chunk, lx, ly);
  }

  private bindInput(): void {
    window.addEventListener("keydown", (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
        return;
      }
      const k = e.key.toLowerCase();
      if ((k === "e" || k === " " || k === "enter") && this.nearbyEntity) {
        e.preventDefault();
        this.onInteractEntity?.(this.nearbyEntity.entity, this.nearbyEntity.chunk);
        return;
      }
      this.keys.add(k);
      this.walkTarget = null;
      this.pendingInteractEntity = null;
    });
    window.addEventListener("keyup", (e) => {
      this.keys.delete(e.key.toLowerCase());
    });
    window.addEventListener("blur", () => this.keys.clear());

    this.canvas.addEventListener("mousedown", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const worldX = this.camX + (sx - this.canvas.width / 2) / this.zoom;
      const worldY = this.camY + (sy - this.canvas.height / 2) / this.zoom;

      // 检查是否点击了某个实体（半径 18px 内）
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

      if (e.button === 0 && !e.shiftKey) {
        this.walkTarget = { wx: worldX, wy: worldY };
        this.pendingInteractEntity = null;
      }
      const info = this.inspectAtWorldPx(worldX, worldY);
      this.onInspectTile?.(info);
    });
  }

  public findEntityNearWorldPx(worldX: number, worldY: number, maxRadiusPx = 38): { entity: WorldEntity; chunk: ChunkData; distPx: number } | null {
    let best: { entity: WorldEntity; chunk: ChunkData; distPx: number } | null = null;
    for (const chunk of this.chunks.values()) {
      for (const ent of chunk.entities ?? []) {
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
      if (p && lx >= s.x && lx < s.x + p.w && ly >= s.y && ly < s.y + p.h) {
        structureId = s.prefab;
      }
    }
    return {
      wx: gx, wy: gy, cx, cy, lx, ly, chunk,
      groundId: chunk.ground[idx],
      overlayId: chunk.overlay[idx],
      structureId,
      passable: isTilePassableInChunk(chunk, lx, ly),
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
    cancelAnimationFrame(this.rafId);
  }

  private update(dt: number, now: number): void {
    let dx = 0, dy = 0;
    if (this.keys.has("w") || this.keys.has("arrowup")) dy -= 1;
    if (this.keys.has("s") || this.keys.has("arrowdown")) dy += 1;
    if (this.keys.has("a") || this.keys.has("arrowleft")) dx -= 1;
    if (this.keys.has("d") || this.keys.has("arrowright")) dx += 1;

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

      const speed = this.keys.has("shift") ? 96 : 64; // px/s
      const nx = this.wx + dx * speed * dt;
      const ny = this.wy + dy * speed * dt;

      // 带半径 4px 的滑动碰撞盒
      const canStay = (px: number, py: number) =>
        this.isWorldPassable(px - 4, py - 2) &&
        this.isWorldPassable(px + 4, py - 2) &&
        this.isWorldPassable(px - 4, py + 2) &&
        this.isWorldPassable(px + 4, py + 2);

      let moved = false;
      if (canStay(nx, this.wy)) { this.wx = nx; moved = true; }
      if (canStay(this.wx, ny)) { this.wy = ny; moved = true; }
      if (!moved && this.walkTarget) this.walkTarget = null;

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
    void now;
  }

  /** 当玩家走进一个区块或靠近边界（距离 ≤ 6 格）时，自动请求前方与四周区块 */
  public checkFrontierPrefetch(): void {
    const gx = this.wx / 16;
    const gy = this.wy / 16;
    const cx = Math.floor(gx / CHUNK_SIZE);
    const cy = Math.floor(gy / CHUNK_SIZE);
    const lx = gx - cx * CHUNK_SIZE;
    const ly = gy - cy * CHUNK_SIZE;

    const candidates: [number, number, number][] = [
      [cx, cy, 0],
      [cx, cy - 1, ly],
      [cx, cy + 1, CHUNK_SIZE - ly],
      [cx - 1, cy, lx],
      [cx + 1, cy, CHUNK_SIZE - lx],
    ];
    // 对角线在靠近转角时也预取
    if (lx < 6 && ly < 6) candidates.push([cx - 1, cy - 1, lx + ly]);
    if (lx > 10 && ly < 6) candidates.push([cx + 1, cy - 1, 16 - lx + ly]);
    if (lx < 6 && ly > 10) candidates.push([cx - 1, cy + 1, lx + 16 - ly]);
    if (lx > 10 && ly > 10) candidates.push([cx + 1, cy + 1, 32 - lx - ly]);

    candidates.sort((a, b) => a[2] - b[2]);
    for (const [tx, ty, dist] of candidates) {
      if (dist > 7.5) continue;
      if (Math.abs(tx) > 5 || Math.abs(ty) > 5) continue;
      const k = chunkKey(tx, ty);
      if (!this.chunks.has(k) && !this.generatingChunks.has(k) && !this.failedChunks.has(k)) {
        this.generatingChunks.add(k);
        this.onNeedChunk?.(tx, ty);
      }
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

        // 建筑预制件加入 Y-sort
        for (const s of chunk.structures) {
          const p = PREFAB_BY_ID[s.prefab];
          if (!p) continue;
          const centerIdx = Math.min(255, (s.y + Math.floor(p.h / 2)) * CHUNK_SIZE + (s.x + Math.floor(p.w / 2)));
          const unlock = rev ? rev.unlockAt[centerIdx] : 0;
          if (now < unlock) continue;
          const age = now - unlock;
          const growProgress = Math.min(1, age / 320);
          const yOffset = growProgress < 1 ? Math.round((1 - growProgress) * 6) : 0;
          const wx = (cx * CHUNK_SIZE + s.x) * 16;
          const wy = (cy * CHUNK_SIZE + s.y) * 16 + yOffset;
          ySortedDrawables.push({
            sortY: (cy * CHUNK_SIZE + s.y + p.h) * 16 - 1,
            draw: () => this.drawPrefab(ctx, s.prefab, wx, wy, p.w, p.h, p.overhang),
          });
        }

        // 可交互实体（NPC / Boss / 异变线索 / 宝箱 / 奉纳点）加入 Y-sort
        for (const ent of chunk.entities ?? []) {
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

    // 2) 玩家加入 Y-sort
    ySortedDrawables.push({
      sortY: this.wy,
      draw: () => {
        this.drawPlayer(ctx);
      },
    });

    ySortedDrawables.sort((a, b) => a.sortY - b.sortY);
    for (const item of ySortedDrawables) item.draw();

    // 3) 当前所在群系的环境氛围色调
    const curChunk = this.chunks.get(chunkKey(Math.floor(this.wx / 256), Math.floor(this.wy / 256)));
    if (curChunk) {
      const biome = BIOME_BY_ID[curChunk.biome];
      if (biome?.tint) {
        ctx.fillStyle = biome.tint;
        ctx.fillRect(Math.floor(viewLeft), Math.floor(viewTop), Math.ceil(W / z) + 2, Math.ceil(H / z) + 2);
      }
    }

    ctx.restore();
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

  private drawPlayer(ctx: CanvasRenderingContext2D): void {
    const sp = this.manifest?.sprites[this.character];
    const img = this.spriteImgs.get(this.character);
    const dirIdx = ["down", "left", "right", "up"].indexOf(this.dir);
    const frameIdx = this.moving ? (Math.floor(this.walkTime) % 4) : 0;

    if (sp && img) {
      const sx = frameIdx * sp.frameW;
      const sy = Math.max(0, dirIdx) * sp.frameH;
      ctx.drawImage(img, sx, sy, sp.frameW, sp.frameH, Math.round(this.wx - sp.frameW / 2), Math.round(this.wy - sp.frameH + 2), sp.frameW, sp.frameH);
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
  }

  /** 绘制由 Agent 生成的可交互实体 */
  private drawWorldEntity(
    ctx: CanvasRenderingContext2D,
    ent: WorldEntity,
    ewx: number,
    ewy: number,
    now: number,
  ): void {
    const completed = Boolean(ent.completedIfFlag && this.flags[ent.completedIfFlag]);
    const isNear = this.nearbyEntity?.entity.id === ent.id;
    const bob = Math.round(Math.sin(now / 220 + ewx * 0.1) * 1.6);
    const x = Math.round(ewx - 8);
    const y = Math.round(ewy - 20);

    // 1) 脚下光环（未完成时闪烁，靠近时高亮）
    ctx.save();
    ctx.fillStyle = completed
      ? "rgba(90, 181, 122, 0.28)"
      : ent.kind === "boss"
        ? "rgba(227, 76, 80, 0.38)"
        : isNear
          ? "rgba(255, 220, 110, 0.48)"
          : "rgba(228, 182, 92, 0.28)";
    ctx.beginPath();
    ctx.ellipse(Math.round(ewx), Math.round(ewy), isNear ? 10 : 8, isNear ? 5 : 4, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 2) 实体本体绘制
    if (ent.appearance.sprite && this.manifest?.sprites[ent.appearance.sprite] && this.spriteImgs.get(ent.appearance.sprite)) {
      const sp = this.manifest.sprites[ent.appearance.sprite];
      const img = this.spriteImgs.get(ent.appearance.sprite)!;
      ctx.drawImage(img, 0, 0, sp.frameW, sp.frameH, Math.round(ewx - sp.frameW / 2), Math.round(ewy - sp.frameH + 2), sp.frameW, sp.frameH);
    } else if (ent.kind === "clue" || ent.kind === "shrine_spot") {
      // 悬浮闪烁的异变灵气结晶 / 灵水坛
      const cy = y + 6 + bob;
      ctx.fillStyle = "#1c1624";
      ctx.fillRect(x + 4, cy, 8, 12);
      ctx.fillStyle = ent.appearance.hair;
      ctx.fillRect(x + 5, cy + 1, 6, 10);
      ctx.fillStyle = ent.appearance.accent;
      ctx.fillRect(x + 6, cy + 3, 2, 4);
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
      // 衣服裙摆
      ctx.fillStyle = ent.appearance.outfit;
      ctx.fillRect(x + 4, y + 10, 8, 9);
      ctx.fillStyle = ent.appearance.accent;
      ctx.fillRect(x + 6, y + 11, 4, 6);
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

    // 3) 头顶浮动标记牌（! / ? / ⚔ / ✦ / ✔）
    const badgeY = y - 8 + bob;
    const badgeBg = completed
      ? "#2d6e46"
      : ent.marker === "⚔"
        ? "#b8252b"
        : ent.marker === "?"
          ? "#25689e"
          : "#c98a1e";
    ctx.fillStyle = "#140d1d";
    ctx.fillRect(Math.round(ewx - 5), badgeY - 1, 10, 9);
    ctx.fillStyle = badgeBg;
    ctx.fillRect(Math.round(ewx - 4), badgeY, 8, 7);
    ctx.fillStyle = "#fff8e7";
    ctx.font = "bold 7px monospace";
    ctx.textAlign = "center";
    ctx.fillText(completed ? "✓" : ent.marker, Math.round(ewx), badgeY + 6);

    // 4) 当玩家靠近时，直接在头顶画出清晰的名字与【按 E / 空格 / 点击 交互】提示条
    if (isNear) {
      const label = `[E/点击] ${ent.name}`;
      ctx.font = "6px sans-serif";
      const tw = Math.max(44, ctx.measureText(label).width + 8);
      ctx.fillStyle = "rgba(18, 12, 26, 0.92)";
      ctx.fillRect(Math.round(ewx - tw / 2), badgeY - 11, Math.round(tw), 9);
      ctx.strokeStyle = "#e4b65c";
      ctx.lineWidth = 0.6;
      ctx.strokeRect(Math.round(ewx - tw / 2), badgeY - 11, Math.round(tw), 9);
      ctx.fillStyle = "#ffe394";
      ctx.fillText(label, Math.round(ewx), badgeY - 4.5);
    }
    ctx.textAlign = "start";
  }
}
