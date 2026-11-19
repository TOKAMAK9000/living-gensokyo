import { TILES, TILE_BY_ID, DEFAULT_GROUND_LEGEND, DEFAULT_OVERLAY_LEGEND, OVERLAY_EMPTY } from "../catalog/tiles";
import { PREFABS, PREFAB_BY_ID } from "../catalog/prefabs";
import { BIOMES, BIOME_BY_ID } from "../catalog/biomes";
import {
  CHUNK_SIZE, ChunkSource, ChunkData, Placement, Diagnostic,
  RegionsData, StoryData, Dir, DIR_DELTA, DIR_NAME, chunkPath,
  MechanicDef, UIPanelDef, WorldEntity,
} from "./types";
import { diffFixedShrineTerrain } from "./shrineOrigin";

/** 找到离目标 (tx,ty) 最近的可通行格，保证实体不会落入墙/水/树碰撞盒 */
export function findNearestPassableTile(
  chunk: ChunkData,
  tx: number,
  ty: number,
  used: Set<string>,
): [number, number] {
  for (let r = 0; r < 8; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = tx + dx;
        const y = ty + dy;
        if (x < 2 || x >= CHUNK_SIZE - 2 || y < 2 || y >= CHUNK_SIZE - 2) continue;
        const k = `${x},${y}`;
        if (used.has(k)) continue;
        if (isTilePassableInChunk(chunk, x, y)) {
          used.add(k);
          return [x, y];
        }
      }
    }
  }
  return [tx, ty];
}

/** 判断一个已编译区块里的某格（0..15）是否可通行 */
export function isTilePassableInChunk(chunk: ChunkData, lx: number, ly: number): boolean {
  if (lx < 0 || lx >= CHUNK_SIZE || ly < 0 || ly >= CHUNK_SIZE) return false;
  const idx = ly * CHUNK_SIZE + lx;
  const g = TILE_BY_ID[chunk.ground[idx]];
  if (!g || !g.passable) return false;
  const ovId = chunk.overlay[idx];
  if (ovId) {
    const ov = TILE_BY_ID[ovId];
    if (!ov || !ov.passable) return false;
  }
  for (const s of chunk.structures) {
    const p = PREFAB_BY_ID[s.prefab];
    if (!p) continue;
    if (lx >= s.x && lx < s.x + p.w && ly >= s.y && ly < s.y + p.h) {
      const row = p.collision[ly - s.y];
      if (row && row[lx - s.x] === "X") return false;
    }
  }
  return true;
}

/** 找出给定世界坐标所属的 region id */
export function resolveRegionForChunk(cx: number, cy: number, regions: RegionsData | null): { id: string; biome: string } {
  if (!regions || regions.regions.length === 0) return { id: "hakurei_shrine", biome: "shrine_grounds" };
  let best = regions.regions[0];
  let bestScore = Infinity;
  for (const r of regions.regions) {
    const d = Math.hypot(cx - r.center[0], cy - r.center[1]) - r.radius;
    if (d < bestScore) {
      bestScore = d;
      best = r;
    }
  }
  return { id: best.id, biome: best.biome };
}

/**
 * 将 Agent 写的 ChunkSource 转为规范的 ChunkData，并返回全部编译器风格诊断。
 * @param neighbors 已存在的相邻区块，用于接缝检查
 */
export function compileAndValidateChunk(
  cx: number,
  cy: number,
  src: unknown,
  regions: RegionsData | null,
  neighbors: Partial<Record<Dir, ChunkData>> = {},
  origin: "agent" | "seed" = "agent",
): { data: ChunkData | null; diagnostics: Diagnostic[] } {
  const file = chunkPath(cx, cy);
  const diags: Diagnostic[] = [];
  const err = (message: string, line?: number) => diags.push({ severity: "error", file, line, message });
  const warn = (message: string, line?: number) => diags.push({ severity: "warning", file, line, message });

  if (!src || typeof src !== "object") {
    err("export default 必须是 defineChunk({...}) 返回的对象", 1);
    return { data: null, diagnostics: diags };
  }
  const s = src as Partial<ChunkSource>;

  const regionInfo = resolveRegionForChunk(cx, cy, regions);
  const biome = typeof s.biome === "string" ? s.biome : regionInfo.biome;
  if (!BIOME_BY_ID[biome]) {
    err(`未知的 biome "${biome}"。可选值: ${BIOMES.map((b) => b.id).join(", ")}`, 2);
  }

  // legend 合并：自定义字符优先，其余走默认字符表
  const groundLegend: Record<string, string> = { ...DEFAULT_GROUND_LEGEND };
  const overlayLegend: Record<string, string> = { ...DEFAULT_OVERLAY_LEGEND };
  if (s.legend && typeof s.legend === "object") {
    for (const [ch, id] of Object.entries(s.legend)) {
      if (ch.length !== 1) {
        err(`legend 的键 "${ch}" 必须是单个字符`, 3);
        continue;
      }
      const def = TILE_BY_ID[id];
      if (!def) {
        err(`legend["${ch}"] 引用了不存在的地块 id "${id}"`, 3);
        continue;
      }
      if (def.layer === "ground") groundLegend[ch] = id;
      else overlayLegend[ch] = id;
    }
  }

  if (!Array.isArray(s.ground) || s.ground.length !== CHUNK_SIZE) {
    err(`ground 必须是长度为 ${CHUNK_SIZE} 的字符串数组（当前为 ${Array.isArray(s.ground) ? s.ground.length : typeof s.ground}）`, 5);
    return { data: null, diagnostics: diags };
  }

  const ground: string[] = new Array(CHUNK_SIZE * CHUNK_SIZE).fill("grass");
  for (let y = 0; y < CHUNK_SIZE; y++) {
    const row = s.ground[y];
    if (typeof row !== "string" || row.length !== CHUNK_SIZE) {
      err(`ground[${y}] 长度必须为 ${CHUNK_SIZE}（当前为 ${typeof row === "string" ? row.length : typeof row}）`, 6 + y);
      continue;
    }
    for (let x = 0; x < CHUNK_SIZE; x++) {
      const ch = row[x];
      const id = groundLegend[ch];
      if (!id) {
        err(`ground[${y}][${x}] 未知字符 '${ch}'。请在 legend 中声明或使用默认地面字符 (${Object.keys(DEFAULT_GROUND_LEGEND).join("")})`, 6 + y);
      } else {
        ground[y * CHUNK_SIZE + x] = id;
      }
    }
  }

  const overlay: (string | null)[] = new Array(CHUNK_SIZE * CHUNK_SIZE).fill(null);
  if (s.overlay !== undefined) {
    if (!Array.isArray(s.overlay) || s.overlay.length !== CHUNK_SIZE) {
      err(`overlay 若提供，必须是长度为 ${CHUNK_SIZE} 的字符串数组`, 24);
    } else {
      for (let y = 0; y < CHUNK_SIZE; y++) {
        const row = s.overlay[y];
        if (typeof row !== "string" || row.length !== CHUNK_SIZE) {
          err(`overlay[${y}] 长度必须为 ${CHUNK_SIZE}（当前为 ${typeof row === "string" ? row.length : typeof row}）`, 25 + y);
          continue;
        }
        for (let x = 0; x < CHUNK_SIZE; x++) {
          const ch = row[x];
          if (ch === OVERLAY_EMPTY || ch === " ") continue;
          const id = overlayLegend[ch];
          if (!id) {
            err(`overlay[${y}][${x}] 未知字符 '${ch}'（空请用 '.'）`, 25 + y);
          } else {
            overlay[y * CHUNK_SIZE + x] = id;
          }
        }
      }
    }
  }

  // structures
  const structures: Placement[] = [];
  const occupied = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE);
  if (Array.isArray(s.structures)) {
    for (let i = 0; i < s.structures.length; i++) {
      const st: { prefab?: string; at?: [number, number] } = s.structures[i];
      if (!st || typeof st !== "object" || typeof st.prefab !== "string" || !Array.isArray(st.at)) {
        err(`structures[${i}] 格式应为 { prefab: string, at: [x, y] }`);
        continue;
      }
      const p = PREFAB_BY_ID[st.prefab];
      if (!p) {
        err(`structures[${i}] 未知 prefab "${st.prefab}"。可选: ${PREFABS.map((x) => x.id).join(", ")}`);
        continue;
      }
      const [sx, sy]: [number, number] = st.at;
      if (!Number.isInteger(sx) || !Number.isInteger(sy) || sx < 0 || sy < 0 || sx + p.w > CHUNK_SIZE || sy + p.h > CHUNK_SIZE) {
        err(`structures[${i}] (${st.prefab} ${p.w}x${p.h}) 放在 [${sx},${sy}] 越出 0..${CHUNK_SIZE - 1} 区块边界`);
        continue;
      }
      let overlap = false;
      for (let dy = 0; dy < p.h; dy++) {
        for (let dx = 0; dx < p.w; dx++) {
          const idx = (sy + dy) * CHUNK_SIZE + (sx + dx);
          if (occupied[idx]) overlap = true;
          occupied[idx] = 1;
          // 清理建筑占地下的阻挡型 overlay（避免树长在房子里）
          overlay[idx] = null;
          // 建筑不能建在深水/熔岩/墙上
          const g = TILE_BY_ID[ground[idx]];
          if (g && (!g.passable || g.id === "water_shallow") && p.id !== "stone_stairs") {
            err(`structures[${i}] (${st.prefab}) 在 [${sx + dx},${sy + dy}] 位于不可建造地面 "${g.id}" 上`);
          }
        }
      }
      if (overlap) err(`structures[${i}] (${st.prefab}) 与其他建筑占地重叠`);
      structures.push({ prefab: st.prefab, x: sx, y: sy });
    }
  }

  const data: ChunkData = {
    cx, cy, biome, region: regionInfo.id,
    title: typeof s.title === "string" ? s.title : undefined,
    ground, overlay, structures,
    entities: [],
    notes: typeof s.notes === "string" ? s.notes : undefined,
    origin,
  };

  // 归一化并校验 entities：确保所有实体的坐标自动吸附到最近的可通行格（绝不卡在树/水/建筑碰撞盒里）
  const usedEntityCoords = new Set<string>();
  if (cx === 0 && cy === 0) usedEntityCoords.add("7,9");
  if (Array.isArray(s.entities) && s.entities.length > 0) {
    const normalized: WorldEntity[] = [];
    for (let i = 0; i < s.entities.length; i++) {
      const raw = s.entities[i];
      if (!raw || typeof raw !== "object" || !raw.id || !raw.name) {
        err(`entities[${i}] 必须包含 id 与 name`);
        continue;
      }
      const rx = Number.isInteger(raw.x) ? raw.x : 8;
      const ry = Number.isInteger(raw.y) ? raw.y : 8;
      const [sx, sy] = findNearestPassableTile(data, rx, ry, usedEntityCoords);
      normalized.push({
        id: String(raw.id),
        kind: raw.kind ?? "npc",
        name: String(raw.name),
        title: raw.title ? String(raw.title) : undefined,
        x: sx,
        y: sy,
        marker: raw.marker ?? "!",
        appearance: {
          sprite: raw.appearance?.sprite,
          hair: raw.appearance?.hair ?? "#f2d46b",
          outfit: raw.appearance?.outfit ?? "#3a5c8a",
          accent: raw.appearance?.accent ?? "#ffffff",
          hat: raw.appearance?.hat ?? "ribbon",
        },
        completedIfFlag: raw.completedIfFlag,
        blocksPassageUntilFlag: Boolean(raw.blocksPassageUntilFlag),
        afterDialogue: raw.afterDialogue,
        dialogue: Array.isArray(raw.dialogue) && raw.dialogue.length > 0
          ? raw.dialogue
          : [{ speaker: String(raw.name), text: "「……」" }],
      });
    }
    data.entities = normalized;
  } else {
    // 严格遵守 SEED_SCOPE.md：不自动补造或兜底插入实体
    data.entities = [];
  }

  // 严格遵守 SEED_SCOPE.md 第 2 节：固定起始神社 (0,0) 的预设地形、景物与建筑不得被改写
  if (cx === 0 && cy === 0) {
    const terrainDiff = diffFixedShrineTerrain(data);
    if (terrainDiff) {
      err(terrainDiff);
    }
  }

  if (diags.some((d) => d.severity === "error")) {
    return { data: null, diagnostics: diags };
  }

  // ───────── 反“超平坦”多样度检查（核心！） ─────────
  const groundCounts = new Map<string, number>();
  for (const g of ground) groundCounts.set(g, (groundCounts.get(g) ?? 0) + 1);
  const maxGround = Math.max(...groundCounts.values());
  if (groundCounts.size < 2 || maxGround > 235) {
    err(`地图过于单一（反超平坦规则）：ground 只用了 ${groundCounts.size} 种地形且最高占比 ${(maxGround / 256 * 100).toFixed(0)}%。请加入小路、草丛斑块、水岸或碎石等至少 2~3 种地面变化（单一地面不得超过 235/256 格）。`);
  }
  const nonEmptyOverlay = overlay.filter((x) => x !== null).length;
  if (nonEmptyOverlay + structures.length * 4 < 8) {
    err(`地图过于空旷（反超平坦规则）：overlay 装饰物仅 ${nonEmptyOverlay} 格、建筑 ${structures.length} 座。请布置树木、花草、岩石、灯笼或建筑，让画面有层次。`);
  }

  // ───────── 可通行性与连通性检查（防堵路） ─────────
  let passableCount = 0;
  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let x = 0; x < CHUNK_SIZE; x++) {
      if (isTilePassableInChunk(data, x, y)) passableCount++;
    }
  }
  if (passableCount < 64) {
    err(`可通行格数过少（${passableCount}/256 < 64），玩家活动空间不足`);
  }

  // 统计每条边上的可通行格，以及与已存在邻居的接缝开口
  const edgeOpen = (dir: Dir): [number, number][] => {
    const pts: [number, number][] = [];
    for (let i = 0; i < CHUNK_SIZE; i++) {
      const [x, y] = dir === "n" ? [i, 0] : dir === "s" ? [i, CHUNK_SIZE - 1] : dir === "w" ? [0, i] : [CHUNK_SIZE - 1, i];
      if (!isTilePassableInChunk(data, x, y)) continue;
      const nb = neighbors[dir];
      if (nb) {
        const [nx, ny] = dir === "n" ? [i, CHUNK_SIZE - 1] : dir === "s" ? [i, 0] : dir === "w" ? [CHUNK_SIZE - 1, i] : [0, i];
        if (!isTilePassableInChunk(nb, nx, ny)) continue;
      }
      pts.push([x, y]);
    }
    return pts;
  };

  const openByDir: Record<Dir, [number, number][]> = {
    n: edgeOpen("n"), s: edgeOpen("s"), w: edgeOpen("w"), e: edgeOpen("e"),
  };

  // 与已存在的每个邻居（只要邻居那侧不是全封死的悬崖）必须至少有 2 个对齐的可通行口
  for (const dir of ["n", "s", "w", "e"] as Dir[]) {
    const nb = neighbors[dir];
    if (!nb) continue;
    let nbHasOpenEdge = false;
    for (let i = 0; i < CHUNK_SIZE; i++) {
      const [nx, ny] = dir === "n" ? [i, CHUNK_SIZE - 1] : dir === "s" ? [i, 0] : dir === "w" ? [CHUNK_SIZE - 1, i] : [0, i];
      if (isTilePassableInChunk(nb, nx, ny)) { nbHasOpenEdge = true; break; }
    }
    if (nbHasOpenEdge && openByDir[dir].length < 2) {
      err(`${DIR_NAME[dir]}侧边界与已生成的相邻区块 (${nb.cx},${nb.cy}) 没有对齐的通路（当前对齐可通行格=${openByDir[dir].length}，至少需要 2 格）。请检查 ${DIR_NAME[dir]} 边（${dir === "n" ? "y=0" : dir === "s" ? "y=15" : dir === "w" ? "x=0" : "x=15"}）不要被水/墙/树堵死。`);
    }
  }

  // 至少 2 个方向有 >=2 个边界开口，保证世界可以继续向外生长
  const dirsWithExit = (["n", "s", "w", "e"] as Dir[]).filter((d) => openByDir[d].length >= 2);
  if (dirsWithExit.length < 2) {
    err(`四条边中只有 ${dirsWithExit.length} 条边留有出口（至少需要 2 条边各有 ≥2 个可通行格），这会把世界堵成死胡同`);
  }

  // Flood fill：从所有边界开口中最大的连通分量应当覆盖大多数开口，确保能从一边走到另一边
  const allOpen = [...openByDir.n, ...openByDir.s, ...openByDir.w, ...openByDir.e];
  if (allOpen.length > 0) {
    const visited = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE);
    let bestReachOpen = 0;
    for (const [sx, sy] of allOpen) {
      if (visited[sy * CHUNK_SIZE + sx]) continue;
      const q: [number, number][] = [[sx, sy]];
      visited[sy * CHUNK_SIZE + sx] = 1;
      const comp = new Set<number>([sy * CHUNK_SIZE + sx]);
      while (q.length) {
        const [x, y] = q.pop()!;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= CHUNK_SIZE || ny < 0 || ny >= CHUNK_SIZE) continue;
          const idx = ny * CHUNK_SIZE + nx;
          if (visited[idx] || !isTilePassableInChunk(data, nx, ny)) continue;
          visited[idx] = 1;
          comp.add(idx);
          q.push([nx, ny]);
        }
      }
      const reachedDirs = (["n", "s", "w", "e"] as Dir[]).filter((d) =>
        openByDir[d].some(([ox, oy]) => comp.has(oy * CHUNK_SIZE + ox)),
      );
      bestReachOpen = Math.max(bestReachOpen, reachedDirs.length);
    }
    if (bestReachOpen < Math.min(2, dirsWithExit.length)) {
      err(`区块内部道路被河流/墙壁/树林完全隔断，无法从一条边的出口走到另一条边的出口（请架木桥 'H' 或留出林间通道）`);
    }
  }

  // 起点区块额外检查：中心附近必须可落脚
  if (regions && cx === regions.start.chunk[0] && cy === regions.start.chunk[1]) {
    const [tx, ty] = regions.start.tile;
    if (!isTilePassableInChunk(data, tx, ty)) {
      err(`初始落脚点 [${tx},${ty}] 不可通行`);
    }
  }

  return { data: diags.some((d) => d.severity === "error") ? null : data, diagnostics: diags };
}

export function validateRegions(src: unknown): { data: RegionsData | null; diagnostics: Diagnostic[] } {
  const file = "map/regions.ts";
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineRegions({...})");
    return { data: null, diagnostics: diags };
  }
  const r = src as Partial<RegionsData>;
  if (!Array.isArray(r.regions) || r.regions.length < 3) {
    err("regions 至少需要定义 3 个区域");
    return { data: null, diagnostics: diags };
  }
  const ids = new Set<string>();
  for (const reg of r.regions) {
    if (!reg.id || !reg.name || !BIOME_BY_ID[reg.biome]) {
      err(`区域 "${reg?.id}" 的 biome "${reg?.biome}" 无效`);
    }
    if (ids.has(reg.id)) err(`重复的区域 id "${reg.id}"`);
    ids.add(reg.id);
  }
  const data: RegionsData = {
    start: r.start ?? { chunk: [0, 0], tile: [8, 12] },
    regions: r.regions,
    bounds: r.bounds ?? { minX: -6, minY: -6, maxX: 6, maxY: 6 },
  };
  return { data: diags.length ? null : data, diagnostics: diags };
}

export function validateStory(src: unknown, origin: "agent" | "seed" = "agent"): { data: StoryData | null; diagnostics: Diagnostic[] } {
  const file = "bible/story.ts";
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineStory({...})");
    return { data: null, diagnostics: diags };
  }
  const s = src as Partial<StoryData>;
  if (!s.gameId || !s.title || !Array.isArray(s.chapters) || s.chapters.length < 4) {
    err("story 必须包含 gameId、title 以及至少 4 个章节（保证 ≥60 分钟流程）");
    return { data: null, diagnostics: diags };
  }
  const totalMin = s.chapters.reduce((a, c) => a + (c.minutes || 15), 0);
  if (totalMin < 60) {
    err(`各章节预计时长之和为 ${totalMin} 分钟，低于 60 分钟的下限`);
  }
  if (s.questChain !== undefined) {
    if (!Array.isArray(s.questChain) || s.questChain.length < 3) {
      err("questChain 若提供，必须包含至少 3 个具象化引导步骤（含 targetChunk、targetTile、completeFlag）");
    } else {
      for (let i = 0; i < s.questChain.length; i++) {
        const q = s.questChain[i];
        if (!q.id || !q.title || !Array.isArray(q.targetChunk) || q.targetChunk.length !== 2 || !q.completeFlag) {
          err(`questChain[${i}] 必须包含 id、title、targetChunk:[cx,cy] 与 completeFlag`);
        }
      }
    }
  }
  const out: StoryData = {
    ...(s as StoryData),
    origin: s.origin ?? origin,
  };
  return { data: diags.length ? null : out, diagnostics: diags };
}

export function validateMechanic(
  file: string,
  src: unknown,
  origin: "agent" | "seed" = "agent",
): { data: MechanicDef | null; diagnostics: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineMechanic({...}) 返回的对象");
    return { data: null, diagnostics: diags };
  }
  const m = src as Partial<MechanicDef>;
  if (!m.id || typeof m.id !== "string") {
    err("mechanic 必须包含字符串 id");
  }
  if (!m.title || typeof m.title !== "string") {
    err("mechanic 必须包含字符串 title（机制中文名称）");
  }
  if (!Array.isArray(m.actions) || m.actions.length === 0) {
    err("mechanic.actions 必须包含至少 1 个可执行动作或调合配方");
  } else {
    for (let i = 0; i < m.actions.length; i++) {
      const a = m.actions[i];
      if (!a || !a.id || !a.name || !a.logMessage) {
        err(`mechanic.actions[${i}] 必须包含 id、name 与 logMessage`);
      }
    }
  }
  if (diags.length) return { data: null, diagnostics: diags };
  return {
    data: {
      id: m.id!,
      title: m.title!,
      incident: m.incident,
      description: m.description ?? m.title!,
      elementalRule: m.elementalRule,
      gauges: Array.isArray(m.gauges) ? m.gauges : [],
      actions: m.actions!,
      origin: m.origin ?? origin,
    },
    diagnostics: diags,
  };
}

export function validateUIPanel(
  file: string,
  src: unknown,
  origin: "agent" | "seed" = "agent",
): { data: UIPanelDef | null; diagnostics: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineUI({...}) 返回的对象");
    return { data: null, diagnostics: diags };
  }
  const p = src as Partial<UIPanelDef>;
  if (!p.id || typeof p.id !== "string") {
    err("UI 面板必须包含字符串 id");
  }
  if (!p.buttonLabel || typeof p.buttonLabel !== "string") {
    err("UI 面板必须包含字符串 buttonLabel（显示在右上角 HUD 的按钮文字）");
  }
  if (!p.title || typeof p.title !== "string") {
    err("UI 面板必须包含字符串 title");
  }
  if (!Array.isArray(p.sections) || p.sections.length === 0) {
    err("UI 面板 sections 必须包含至少 1 个声明式组件区块（banner / gauges / mechanic_actions / inventory / clues / quest_radar / lore_cards）");
  }
  if (diags.length) return { data: null, diagnostics: diags };
  return {
    data: {
      id: p.id!,
      buttonLabel: p.buttonLabel!,
      shortcutKey: p.shortcutKey,
      title: p.title!,
      subtitle: p.subtitle,
      mechanicId: p.mechanicId,
      sections: p.sections!,
      origin: p.origin ?? origin,
    },
    diagnostics: diags,
  };
}
