/**
 * 预置且可覆写的小地图与幻想乡大地图（Minimap & WorldMapModal）。
 *
 * 遵循 seed/SEED_SCOPE.md：
 * - 地图数据完全来自 Agent 已生成的区块、`regions.ts` 与任务目标，不预置神社之外的世界布局。
 * - 支持 Agent 通过 `ui/*.ui.ts` 的 `overrideSlot: "minimap"` 或 `minimapOverlay` 叠加自定义标记、
 *   说明文案与大地图覆写区段。
 */

import { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { PREFAB_BY_ID } from "../../shared/catalog/prefabs";
import { BIOME_BY_ID } from "../../shared/catalog/biomes";
import {
  CHUNK_SIZE, CastRelocation, ChunkData, ClueDef, CustomAssetDef, ItemDef,
  MechanicActionDef, MechanicDef, QuestStep, RegionDef, RegionsData,
  StoryData, UIPanelDef, chunkKey,
} from "../../shared/world/types";
import { ResolvedQuestTarget, isEntityLive, isQuestTargetNavigable, resolveQuestTarget } from "../../shared/world/questLink";
import { formatChunkDirection, formatShortDirection, renderPanelSections } from "./QuestTracker";

const GROUND_COLORS: Record<string, string> = {
  grass: "#4e8c45",
  grass_lush: "#396d38",
  meadow: "#62a350",
  grass_sakura: "#d490b0",
  moss: "#366847",
  dirt: "#9c754d",
  gravel: "#ccc5b9",
  path_stone: "#93908a",
  stone_floor: "#807e87",
  brick_floor: "#9e4842",
  wood_floor: "#8c633a",
  field: "#6f5334",
  sand: "#dbc488",
  mud: "#5a4534",
  snow: "#eaf2f8",
  ice: "#9ad6ec",
  cave_floor: "#423a4a",
  water_shallow: "#4da3d2",
  water_deep: "#225386",
  lava: "#df5427",
  bridge_wood: "#a3703d",
  cliff: "#585058",
  wall_stone: "#65636e",
  wall_brick_red: "#842c2c",
  wall_wood: "#5d422a",
};

const OVERLAY_COLORS: Record<string, string> = {
  tree_sakura: "#f2a4c7",
  tree_maple: "#d45331",
  tree_oak: "#2a572e",
  tree_pine: "#244c2e",
  tree_dead: "#6d5f59",
  bamboo: "#3c7c40",
  sunflower: "#ebc83c",
  ice_crystal: "#c2eeff",
  crystal: "#b66ee8",
  flowers_red: "#de5558",
  flowers_yellow: "#edd04e",
  flowers_white: "#ede9de",
  flowers_blue: "#69a6e8",
};

const BIOME_FOG_COLORS: Record<string, string> = {
  shrine_grounds: "rgba(235, 168, 196, 0.22)",
  lake: "rgba(88, 168, 224, 0.24)",
  mansion_grounds: "rgba(196, 62, 74, 0.24)",
  magic_forest: "rgba(138, 86, 198, 0.24)",
  bamboo_forest: "rgba(74, 156, 98, 0.22)",
  village: "rgba(228, 182, 92, 0.22)",
  mountain: "rgba(218, 138, 76, 0.22)",
  flower_field: "rgba(240, 208, 76, 0.22)",
  netherworld: "rgba(192, 164, 240, 0.24)",
  snowfield: "rgba(204, 232, 250, 0.24)",
  underground: "rgba(156, 64, 118, 0.24)",
  forest: "rgba(72, 136, 78, 0.22)",
  plains: "rgba(116, 174, 96, 0.20)",
};

export interface MinimapProps {
  chunks: Record<string, ChunkData>;
  generatingChunkKeys?: string[];
  regions: RegionsData | null;
  playerCoord: { cx: number; cy: number; tx: number; ty: number };
  activeQuestStep: QuestStep | null;
  activeQuests?: QuestStep[];
  discoveredQuestIds?: string[];
  dynamicQuests?: QuestStep[];
  onPinQuest?: (id: string) => void;
  onUntrackQuest?: () => void;
  compiledPanels: Record<string, UIPanelDef>;
  compiledMechanics: Record<string, MechanicDef>;
  customAssets: Record<string, CustomAssetDef>;
  flags: Record<string, boolean>;
  departedEntityIds?: string[];
  castRelocations?: CastRelocation[];
  inventory: ItemDef[];
  clues: ClueDef[];
  gaugeValues: Record<string, number>;
  story: StoryData | null;
  expanded: boolean;
  hideCorner?: boolean;
  dimCorner?: boolean;
  onToggleExpanded: () => void;
  onCloseExpanded: () => void;
  onOpenSource: (path: string) => void;
  onExecuteMechanicAction: (act: MechanicActionDef) => void;
  /** 可选：Agent 通过 overrideSlot: "minimap" + render() 提供的自定义地图渲染回调 */
  renderMinimapOverride?: (panel: UIPanelDef, opts: { expanded: boolean }) => ComponentChildren;
}

interface MapOverlayMarker {
  cx: number;
  cy: number;
  tile?: [number, number];
  label: string;
  color?: string;
  showEdgeArrow?: boolean;
}

export interface MapLabelInput {
  id: string;
  text: string;
  anchorX: number;
  anchorY: number;
  width: number;
  height: number;
  /** 优先级：当前目标 ★ (30) > 自定义标记 (20) > 区域名 (10) */
  priority: number;
  preferredOffsetY?: number;
  color?: string;
  bgColor?: string;
  /** 可选分类与区块坐标，用于对同位置同名自定义标记与区域标签去重（R2-8） */
  kind?: "quest" | "marker" | "region";
  chunkCoord?: [number, number];
}

export interface PlacedMapLabel extends MapLabelInput {
  x: number;
  y: number;
  centerX: number;
  centerY: number;
  nudged: boolean;
}

function rectsOverlap(
  ax: number, ay: number, aw: number, ah: number,
  bx: number, by: number, bw: number, bh: number,
  margin = 2,
): boolean {
  return !(
    ax + aw + margin <= bx ||
    bx + bw + margin <= ax ||
    ay + ah + margin <= by ||
    by + bh + margin <= ay
  );
}

function rectOverlapArea(
  ax: number, ay: number, aw: number, ah: number,
  bx: number, by: number, bw: number, bh: number,
  margin = 2,
): number {
  const ox = Math.max(0, Math.min(ax + aw + margin, bx + bw + margin) - Math.max(ax, bx));
  const oy = Math.max(0, Math.min(ay + ah + margin, by + bh + margin) - Math.max(ay, by));
  return ox * oy;
}

/**
 * 大地图标签防重叠布局（A-9 / R2-8）：
 * 1) R2-8：当自定义标记（marker）与区域标签（region）同名且相距 <= 1.5 区块时，去重低优先级区域标签，保持锚点干净；
 * 2) A-9：按 priority 降序（当前目标 ★ > 自定义标记 > 区域名称）放置标签，
 *    通过垂直偏移与水平错位避让已有边界框，杜绝标签堆叠成一团。
 */
export function layoutWorldMapLabels(
  inputs: MapLabelInput[],
  bounds: { width: number; height: number; pad?: number; dedupeRadiusPx?: number },
): PlacedMapLabel[] {
  const pad = bounds.pad ?? 4;
  const dedupeRadiusPx = bounds.dedupeRadiusPx ?? 64;

  // R3-5：先对同名自定义标记（marker-marker）在 <= 1.2 区块内去重，再执行 R2-8（region vs marker <= 1.5 区块）去重
  const isMarkerLike = (l: MapLabelInput) => l.kind === "marker" || (!l.kind && l.priority >= 20 && l.priority < 30);
  const isRegionLike = (l: MapLabelInput) => l.kind === "region" || (!l.kind && l.priority <= 10);

  const keptMarkers: MapLabelInput[] = [];
  const afterMarkerDedup: MapLabelInput[] = [];
  for (const item of inputs) {
    if (isMarkerLike(item)) {
      const normText = item.text.trim();
      const dupMarker = normText
        ? keptMarkers.some((prev) => {
            if (prev.text.trim() !== normText) return false;
            if (item.chunkCoord && prev.chunkCoord) {
              return Math.hypot(item.chunkCoord[0] - prev.chunkCoord[0], item.chunkCoord[1] - prev.chunkCoord[1]) <= 1.25;
            }
            return Math.hypot(item.anchorX - prev.anchorX, item.anchorY - prev.anchorY) <= dedupeRadiusPx * 0.8;
          })
        : false;
      if (dupMarker) continue;
      keptMarkers.push(item);
    }
    afterMarkerDedup.push(item);
  }

  const filteredInputs = afterMarkerDedup.filter((item) => {
    if (!isRegionLike(item)) return true;
    const normRegionText = item.text.trim();
    if (!normRegionText) return true;
    for (const mk of keptMarkers) {
      if (mk.text.trim() !== normRegionText) continue;
      if (item.chunkCoord && mk.chunkCoord) {
        const distChunks = Math.hypot(item.chunkCoord[0] - mk.chunkCoord[0], item.chunkCoord[1] - mk.chunkCoord[1]);
        if (distChunks <= 1.55) return false;
      } else {
        const distPx = Math.hypot(item.anchorX - mk.anchorX, item.anchorY - mk.anchorY);
        if (distPx <= dedupeRadiusPx) return false;
      }
    }
    return true;
  });

  const sorted = [...filteredInputs].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.anchorY !== b.anchorY) return a.anchorY - b.anchorY;
    if (a.anchorX !== b.anchorX) return a.anchorX - b.anchorX;
    return a.id.localeCompare(b.id);
  });

  const placed: PlacedMapLabel[] = [];
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

  for (const item of sorted) {
    const baseOy = item.preferredOffsetY ?? 0;
    const stepY = item.height + 3;
    const shiftX = Math.max(item.width * 0.65, 34);
    const maxX = Math.max(pad, bounds.width - pad - item.width);
    const maxY = Math.max(pad, bounds.height - pad - item.height);

    const candidates: [number, number][] = [[0, baseOy]];
    for (let k = 1; k <= 6; k++) {
      candidates.push([0, baseOy - k * stepY]);
      candidates.push([0, baseOy + k * stepY]);
    }
    const xOffsets = [-shiftX, shiftX, -shiftX * 1.65, shiftX * 1.65, -shiftX * 2.3, shiftX * 2.3];
    for (const dx of xOffsets) {
      candidates.push([dx, baseOy]);
      for (let k = 1; k <= 4; k++) {
        candidates.push([dx, baseOy - k * stepY]);
        candidates.push([dx, baseOy + k * stepY]);
      }
    }

    let bestX = clamp(item.anchorX - item.width / 2, pad, maxX);
    let bestY = clamp(item.anchorY + baseOy - item.height / 2, pad, maxY);
    let bestScore = Infinity;

    for (const [dx, dy] of candidates) {
      const cx = clamp(item.anchorX + dx - item.width / 2, pad, maxX);
      const cy = clamp(item.anchorY + dy - item.height / 2, pad, maxY);
      let hasHit = false;
      let overlapSum = 0;
      for (const p of placed) {
        if (rectsOverlap(cx, cy, item.width, item.height, p.x, p.y, p.width, p.height, 2)) {
          hasHit = true;
          overlapSum += rectOverlapArea(cx, cy, item.width, item.height, p.x, p.y, p.width, p.height, 2);
        }
      }
      if (!hasHit) {
        bestX = cx;
        bestY = cy;
        bestScore = 0;
        break;
      }
      const distPenalty = Math.hypot(cx + item.width / 2 - item.anchorX, cy + item.height / 2 - (item.anchorY + baseOy)) * 0.15;
      const score = overlapSum * 10 + distPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestX = cx;
        bestY = cy;
      }
    }

    const centerX = bestX + item.width / 2;
    const centerY = bestY + item.height / 2;
    const nudged = Math.hypot(centerX - item.anchorX, centerY - (item.anchorY + baseOy)) > 4;
    placed.push({
      ...item,
      x: Math.round(bestX),
      y: Math.round(bestY),
      centerX: Math.round(centerX),
      centerY: Math.round(centerY),
      nudged,
    });
  }

  return placed;
}

/** A-4：若某条人物约定已被追踪为当前 activeQuestStep，则从青色菱形标记中去重 */
export function dedupeCastRelocationsForMap(
  relocations: CastRelocation[],
  activeQuestStep: QuestStep | null,
  resolvedTarget: ResolvedQuestTarget | null,
): CastRelocation[] {
  const active = relocations.filter((r) => r.status !== "met");
  if (!activeQuestStep) return active;
  return active.filter((r) => {
    if (activeQuestStep.id === `rendezvous_${r.actorId}`) return false;
    if (resolvedTarget?.entity && r.placedEntityId && resolvedTarget.entity.id === r.placedEntityId) return false;
    const dest = r.placedChunk ?? r.targetChunk;
    if (
      resolvedTarget &&
      resolvedTarget.chunk[0] === dest[0] &&
      resolvedTarget.chunk[1] === dest[1] &&
      (resolvedTarget.displayTargetName === r.name || activeQuestStep.targetName === r.name)
    ) {
      return false;
    }
    return true;
  });
}

interface RenderMapOpts {
  canvas: HTMLCanvasElement;
  chunks: Record<string, ChunkData>;
  generatingChunkKeys: string[];
  regions: RegionsData | null;
  playerCoord: { cx: number; cy: number; tx: number; ty: number };
  activeQuestStep: QuestStep | null;
  resolvedTarget: ResolvedQuestTarget | null;
  customAssets: Record<string, CustomAssetDef>;
  flags: Record<string, boolean>;
  departedEntitySet: Set<string>;
  overlayMarkers: MapOverlayMarker[];
  minChunkX: number;
  maxChunkX: number;
  minChunkY: number;
  maxChunkY: number;
  showGrid: boolean;
  showRegionLabels: boolean;
  showMarkerLabels: boolean;
  pulsePhase: number;
}

function findRegionNameForChunk(cx: number, cy: number, regions: RegionsData | null): string | null {
  if (!regions?.regions?.length) return null;
  let best: RegionDef | null = null;
  let bestScore = Infinity;
  for (const r of regions.regions) {
    const score = Math.hypot(cx - r.center[0], cy - r.center[1]) - r.radius;
    if (score < bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best?.name ?? null;
}

function renderMapToCanvas(opts: RenderMapOpts) {
  const {
    canvas, chunks, generatingChunkKeys, regions, playerCoord, activeQuestStep, resolvedTarget, customAssets,
    flags, departedEntitySet, overlayMarkers, minChunkX, maxChunkX, minChunkY, maxChunkY,
    showGrid, showRegionLabels, showMarkerLabels, pulsePhase,
  } = opts;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.imageSmoothingEnabled = false;

  // 深墨结界底色
  ctx.fillStyle = "#120c1b";
  ctx.fillRect(0, 0, W, H);

  const spanX = Math.max(1, maxChunkX - minChunkX);
  const spanY = Math.max(1, maxChunkY - minChunkY);
  const pxPerChunk = Math.min(W / spanX, H / spanY);
  const pxPerTile = pxPerChunk / CHUNK_SIZE;
  const offsetX = (W - spanX * pxPerChunk) / 2;
  const offsetY = (H - spanY * pxPerChunk) / 2;

  const toCanvasX = (chunkX: number) => offsetX + (chunkX - minChunkX) * pxPerChunk;
  const toCanvasY = (chunkY: number) => offsetY + (chunkY - minChunkY) * pxPerChunk;

  // 1) 未生成/已规划的远方传闻区域（角落缩略图保持极淡迷雾轮廓，展开大地图清晰呈现方位）
  if (regions?.regions?.length) {
    for (const r of regions.regions) {
      const rx = toCanvasX(r.center[0] + 0.5);
      const ry = toCanvasY(r.center[1] + 0.5);
      const rad = Math.max(pxPerChunk * 0.75, (r.radius + 0.35) * pxPerChunk);
      ctx.save();
      ctx.globalAlpha = showGrid ? 0.78 : 0.34;
      ctx.beginPath();
      ctx.arc(rx, ry, rad, 0, Math.PI * 2);
      ctx.fillStyle = BIOME_FOG_COLORS[r.biome] ?? "rgba(155, 118, 210, 0.16)";
      ctx.fill();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = "rgba(228, 182, 92, 0.30)";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }
  }

  // 1.5) 正在由 Agent 实时编织中的区块（柔和脉冲虚线方框）
  if (generatingChunkKeys.length > 0) {
    const pulse = 0.38 + 0.35 * (0.5 + 0.5 * Math.sin(pulsePhase * 1.8));
    ctx.save();
    for (const gk of generatingChunkKeys) {
      if (chunks[gk]) continue;
      const [cxStr, cyStr] = gk.split(",");
      const gcx = Number(cxStr);
      const gcy = Number(cyStr);
      if (!Number.isFinite(gcx) || !Number.isFinite(gcy)) continue;
      const gx = toCanvasX(gcx);
      const gy = toCanvasY(gcy);
      if (gx + pxPerChunk < 0 || gx > W || gy + pxPerChunk < 0 || gy > H) continue;
      ctx.fillStyle = `rgba(146, 98, 224, ${(pulse * 0.32).toFixed(2)})`;
      ctx.fillRect(Math.floor(gx) + 1, Math.floor(gy) + 1, Math.max(1, Math.round(pxPerChunk) - 2), Math.max(1, Math.round(pxPerChunk) - 2));
      ctx.setLineDash([3, 2]);
      ctx.strokeStyle = `rgba(242, 198, 94, ${pulse.toFixed(2)})`;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.floor(gx) + 0.5, Math.floor(gy) + 0.5, Math.round(pxPerChunk) - 1, Math.round(pxPerChunk) - 1);
    }
    ctx.restore();
  }

  // 2) 逐像素绘制所有已挂载区块的地形、建筑地标与实体
  const tileDrawSize = Math.max(1, Math.ceil(pxPerTile));
  for (const chunk of Object.values(chunks)) {
    const baseX = toCanvasX(chunk.cx);
    const baseY = toCanvasY(chunk.cy);
    if (baseX + pxPerChunk < 0 || baseX > W || baseY + pxPerChunk < 0 || baseY > H) continue;

    for (let ly = 0; ly < CHUNK_SIZE; ly++) {
      const py = Math.floor(baseY + ly * pxPerTile);
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const idx = ly * CHUNK_SIZE + lx;
        const ovId = chunk.overlay[idx];
        const color = (ovId && OVERLAY_COLORS[ovId]) || GROUND_COLORS[chunk.ground[idx]] || "#4e8c45";
        ctx.fillStyle = color;
        ctx.fillRect(Math.floor(baseX + lx * pxPerTile), py, tileDrawSize, tileDrawSize);
      }
    }

    // 建筑/地标金色亮点
    for (const s of chunk.structures) {
      const builtin = PREFAB_BY_ID[s.prefab];
      const custom = !builtin ? customAssets[s.prefab] : undefined;
      const sw = builtin ? builtin.w : (custom?.w ?? 1);
      const sh = builtin ? builtin.h : (custom?.h ?? 1);
      ctx.fillStyle = "#f2c65e";
      ctx.fillRect(
        Math.floor(baseX + s.x * pxPerTile),
        Math.floor(baseY + s.y * pxPerTile),
        Math.max(2, Math.round(sw * pxPerTile)),
        Math.max(2, Math.round(sh * pxPerTile)),
      );
    }

    // 区块内实体（仅绘制当前在场实体；NPC/Boss/敌人清晰突出，非任务普通风物物件保持低调点位避免淹没目标）
    for (const ent of chunk.entities ?? []) {
      if (!isEntityLive(ent, flags, departedEntitySet)) continue;
      const ex = baseX + (ent.x + 0.5) * pxPerTile;
      const ey = baseY + (ent.y + 0.5) * pxPerTile;
      const done = Boolean(ent.completedIfFlag && flags[ent.completedIfFlag]);
      if (ent.kind === "boss") {
        ctx.fillStyle = done ? "#5ab57a" : "#ff4554";
        const r = Math.max(2.6, pxPerTile * 1.15);
        ctx.beginPath();
        ctx.arc(ex, ey, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#180d1e";
        ctx.lineWidth = 1;
        ctx.stroke();
      } else if ((ent.kind as string) === "enemy") {
        ctx.fillStyle = done ? "rgba(90, 181, 122, 0.55)" : "#ff8547";
        ctx.fillRect(Math.round(ex - 1.5), Math.round(ey - 1.5), 3, 3);
      } else if (ent.kind === "npc") {
        ctx.fillStyle = done ? "#5ab57a" : "#ffd466";
        ctx.fillRect(Math.round(ex - 1.5), Math.round(ey - 1.5), 3, 3);
      } else {
        ctx.fillStyle = done ? "rgba(90, 181, 122, 0.5)" : "rgba(176, 198, 232, 0.68)";
        ctx.fillRect(Math.round(ex - 1), Math.round(ey - 1), 2, 2);
      }
    }

    // 已挂载区块清晰金边（与未生成迷雾区明确区分）
    ctx.strokeStyle = showGrid ? "rgba(242, 198, 94, 0.55)" : "rgba(242, 198, 94, 0.48)";
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.floor(baseX) + 0.5, Math.floor(baseY) + 0.5, Math.round(pxPerChunk), Math.round(pxPerChunk));
  }

  // 收集大地图文字标签，统一执行边界盒防重叠布局（A-9：★ 当前目标 > 自定义标记 > 区域名称）
  const pendingLabels: MapLabelInput[] = [];

  // 3) 规划区域名称标签（先收集，待与标记/任务标签统一防重叠）
  if (showRegionLabels && regions?.regions?.length) {
    ctx.save();
    ctx.font = showGrid ? "bold 11px sans-serif" : "10px sans-serif";
    for (const r of regions.regions) {
      const rx = toCanvasX(r.center[0] + 0.5);
      const ry = toCanvasY(r.center[1] + 0.5);
      if (rx < -30 || rx > W + 30 || ry < -16 || ry > H + 16) continue;
      const label = r.name.length > 7 && !showGrid ? r.name.slice(0, 6) : r.name;
      const tw = Math.ceil(ctx.measureText(label).width) + 8;
      pendingLabels.push({
        id: `region:${r.id}`,
        text: label,
        anchorX: rx,
        anchorY: ry,
        width: tw,
        height: 15,
        priority: 10,
        preferredOffsetY: 0,
        color: "rgba(244, 235, 217, 0.92)",
        bgColor: "rgba(16, 10, 24, 0.80)",
        kind: "region",
        chunkCoord: [r.center[0], r.center[1]],
      });
    }
    ctx.restore();
  }

  // 4) Agent minimapOverlay 自定义标记 + NPC 约定去向（若人物约定在视野外也画青色边缘方向箭头）
  if (overlayMarkers.length > 0) {
    ctx.save();
    ctx.font = "bold 10px sans-serif";
    ctx.textAlign = "center";
    for (let idx = 0; idx < overlayMarkers.length; idx++) {
      const mk = overlayMarkers[idx];
      const mx = toCanvasX(mk.cx + (mk.tile ? (mk.tile[0] + 0.5) / CHUNK_SIZE : 0.5));
      const my = toCanvasY(mk.cy + (mk.tile ? (mk.tile[1] + 0.5) / CHUNK_SIZE : 0.5));
      const color = mk.color || "#7ee8fa";
      const inView = mx >= 6 && mx <= W - 6 && my >= 6 && my <= H - 6;
      if (!inView) {
        if (mk.showEdgeArrow) {
          const cxMid = W / 2;
          const cyMid = H / 2;
          const angle = Math.atan2(my - cyMid, mx - cxMid);
          const pad = 11;
          const cos = Math.cos(angle);
          const sin = Math.sin(angle);
          const txScale = Math.abs(cos) > 0.001 ? ((W / 2 - pad) / Math.abs(cos)) : Infinity;
          const tyScale = Math.abs(sin) > 0.001 ? ((H / 2 - pad) / Math.abs(sin)) : Infinity;
          const dist = Math.min(txScale, tyScale);
          ctx.save();
          ctx.translate(cxMid + cos * dist, cyMid + sin * dist);
          ctx.rotate(angle);
          ctx.fillStyle = "#140c1d";
          ctx.beginPath();
          ctx.moveTo(6, 0);
          ctx.lineTo(-4.5, -4.5);
          ctx.lineTo(-2, 0);
          ctx.lineTo(-4.5, 4.5);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.moveTo(4.5, 0);
          ctx.lineTo(-3.2, -3.2);
          ctx.lineTo(-1.4, 0);
          ctx.lineTo(-3.2, 3.2);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
        continue;
      }
      ctx.fillStyle = "#160e20";
      ctx.beginPath();
      ctx.moveTo(mx, my - 6);
      ctx.lineTo(mx + 5, my);
      ctx.lineTo(mx, my + 6);
      ctx.lineTo(mx - 5, my);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(mx, my - 4.5);
      ctx.lineTo(mx + 3.5, my);
      ctx.lineTo(mx, my + 4.5);
      ctx.lineTo(mx - 3.5, my);
      ctx.closePath();
      ctx.fill();
      if (showMarkerLabels && mk.label) {
        const text = mk.label.slice(0, 12);
        const tw = Math.ceil(ctx.measureText(text).width) + 8;
        pendingLabels.push({
          id: `marker:${idx}:${mk.cx},${mk.cy}:${text}`,
          text,
          anchorX: mx,
          anchorY: my,
          width: tw,
          height: 14,
          priority: 20,
          preferredOffsetY: -14,
          color,
          bgColor: "rgba(16, 10, 24, 0.88)",
          kind: "marker",
          chunkCoord: [mk.cx, mk.cy],
        });
      }
    }
    ctx.restore();
  }

  // 5) 活跃任务目标（双保险：仅当目标所在区块已实际生成加载时才绘制金色目标与方向箭头，绝不指向未生成黑墙！）
  if (activeQuestStep && resolvedTarget && isQuestTargetNavigable(resolvedTarget)) {
    const qx = toCanvasX(resolvedTarget.chunk[0] + (resolvedTarget.tile[0] + 0.5) / CHUNK_SIZE);
    const qy = toCanvasY(resolvedTarget.chunk[1] + (resolvedTarget.tile[1] + 0.5) / CHUNK_SIZE);
    const inView = qx >= 6 && qx <= W - 6 && qy >= 6 && qy <= H - 6;
    const pulse = 0.5 + 0.5 * Math.sin(pulsePhase * 2);

    ctx.save();
    if (inView) {
      if (resolvedTarget.isRegionOnly) {
        ctx.setLineDash([3, 2]);
        ctx.strokeStyle = `rgba(255, 222, 102, ${(0.5 + pulse * 0.4).toFixed(2)})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(qx, qy, Math.max(8, pxPerChunk * 0.36) + pulse * 3, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.strokeStyle = `rgba(255, 222, 102, ${(0.55 + pulse * 0.45).toFixed(2)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(qx, qy, 4.5 + pulse * 4, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = "#ffdf70";
        ctx.beginPath();
        ctx.arc(qx, qy, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
      if (showMarkerLabels) {
        const lbl = `★ ${resolvedTarget.displayTargetName.slice(0, 10)}`;
        ctx.font = "bold 10px sans-serif";
        const tw = Math.ceil(ctx.measureText(lbl).width) + 8;
        pendingLabels.push({
          id: `quest:${activeQuestStep.id}`,
          text: lbl,
          anchorX: qx,
          anchorY: qy,
          width: tw,
          height: 15,
          priority: 30,
          preferredOffsetY: -16,
          color: "#ffe57f",
          bgColor: "rgba(24, 14, 34, 0.94)",
          kind: "quest",
          chunkCoord: [resolvedTarget.chunk[0], resolvedTarget.chunk[1]],
        });
      }
    } else {
      const cxMid = W / 2;
      const cyMid = H / 2;
      const angle = Math.atan2(qy - cyMid, qx - cxMid);
      const pad = 11;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const txScale = Math.abs(cos) > 0.001 ? ((W / 2 - pad) / Math.abs(cos)) : Infinity;
      const tyScale = Math.abs(sin) > 0.001 ? ((H / 2 - pad) / Math.abs(sin)) : Infinity;
      const dist = Math.min(txScale, tyScale);
      const ex = cxMid + cos * dist;
      const ey = cyMid + sin * dist;

      ctx.translate(ex, ey);
      ctx.rotate(angle);
      ctx.fillStyle = "#180f22";
      ctx.beginPath();
      ctx.moveTo(7, 0);
      ctx.lineTo(-5, -5.5);
      ctx.lineTo(-2.5, 0);
      ctx.lineTo(-5, 5.5);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#ffd95e";
      ctx.beginPath();
      ctx.moveTo(5.5, 0);
      ctx.lineTo(-3.8, -4);
      ctx.lineTo(-1.8, 0);
      ctx.lineTo(-3.8, 4);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // 5.5) 统一绘制防重叠后的标签（按优先级升序绘制，确保高优先级始终位于顶层）
  if (pendingLabels.length > 0) {
    const placed = layoutWorldMapLabels(pendingLabels, { width: W, height: H, pad: 4 });
    const drawOrder = [...placed].sort((a, b) => a.priority - b.priority);
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const lb of drawOrder) {
      if (lb.nudged) {
        ctx.save();
        ctx.strokeStyle = lb.priority >= 30
          ? "rgba(255, 229, 127, 0.55)"
          : lb.priority >= 20
            ? "rgba(126, 232, 250, 0.45)"
            : "rgba(244, 235, 217, 0.30)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(lb.anchorX, lb.anchorY);
        ctx.lineTo(lb.centerX, lb.centerY);
        ctx.stroke();
        ctx.restore();
      }
      ctx.font = lb.priority >= 20 ? "bold 10px sans-serif" : (showGrid ? "bold 11px sans-serif" : "10px sans-serif");
      ctx.fillStyle = lb.bgColor ?? "rgba(16, 10, 24, 0.84)";
      ctx.fillRect(lb.x, lb.y, lb.width, lb.height);
      if (lb.priority >= 30) {
        ctx.strokeStyle = "rgba(255, 229, 127, 0.65)";
        ctx.lineWidth = 1;
        ctx.strokeRect(lb.x + 0.5, lb.y + 0.5, lb.width - 1, lb.height - 1);
      }
      ctx.fillStyle = lb.color ?? "#f4ebd9";
      ctx.fillText(lb.text, lb.centerX, lb.centerY);
    }
    ctx.restore();
  }

  // 6) 玩家当前位置（高亮闪烁点）
  const px = toCanvasX((playerCoord.tx + 0.5) / CHUNK_SIZE);
  const py = toCanvasY((playerCoord.ty + 0.5) / CHUNK_SIZE);
  const pPulse = 0.5 + 0.5 * Math.sin(pulsePhase * 3);
  ctx.save();
  ctx.strokeStyle = `rgba(255, 255, 255, ${(0.45 + pPulse * 0.55).toFixed(2)})`;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(px, py, 3.5 + pPulse * 2.5, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = "#140c1d";
  ctx.beginPath();
  ctx.arc(px, py, 3.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#fff8dc";
  ctx.beginPath();
  ctx.arc(px, py, 2.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function Minimap(props: MinimapProps) {
  const {
    chunks, generatingChunkKeys = [], regions, playerCoord, activeQuestStep, activeQuests = [],
    discoveredQuestIds = [], dynamicQuests = [], onPinQuest, onUntrackQuest,
    compiledPanels, compiledMechanics, customAssets, flags, departedEntityIds = [], castRelocations = [],
    inventory, clues, gaugeValues, story, expanded, hideCorner = false, dimCorner = false,
    onToggleExpanded, onCloseExpanded, onOpenSource, onExecuteMechanicAction, renderMinimapOverride,
  } = props;

  const miniCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fullCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [useDefaultMap, setUseDefaultMap] = useState(false);
  const departedEntitySet = new Set(departedEntityIds);

  const panelsList = Object.values(compiledPanels);
  const minimapOverridePanel = panelsList.find((p) => p.overrideSlot === "minimap") ?? null;
  const hasReplaceMinimapOverride = Boolean(
    minimapOverridePanel?.hasRender &&
      (minimapOverridePanel.overrideMode ?? "replace") === "replace" &&
      renderMinimapOverride,
  );
  const hasAugmentMinimapOverride = Boolean(
    minimapOverridePanel?.hasRender &&
      minimapOverridePanel.overrideMode === "augment" &&
      renderMinimapOverride,
  );
  const useAgentMinimap = hasReplaceMinimapOverride && !useDefaultMap;
  const overlayPanels = panelsList.filter((p) => Boolean(p.minimapOverlay) || p.overrideSlot === "minimap");
  const resolvedTarget = activeQuestStep
    ? resolveQuestTarget(activeQuestStep, chunks, regions, flags, departedEntitySet)
    : null;
  const activeRelocations = castRelocations.filter((r) => r.status !== "met");
  // A-4：若某条人物约定已作为当前 activeQuestStep 追踪，从青色菱形中去重；且仅展示目的地已生成的约定标记，绝不指向未生成黑墙
  const dedupedRelocations = dedupeCastRelocationsForMap(castRelocations, activeQuestStep, resolvedTarget)
    .filter((r) => {
      const dest = r.placedChunk ?? r.targetChunk;
      return Boolean(chunks[chunkKey(dest[0], dest[1])]);
    });
  const castMarkers: MapOverlayMarker[] = dedupedRelocations.map((r) => {
    const dest = r.placedChunk ?? r.targetChunk;
    return {
      cx: dest[0],
      cy: dest[1],
      tile: r.placedTile,
      label: r.status === "placed" ? `${r.name}·已在此等候` : `${r.name}·约定处`,
      color: "#7ee8fa",
      showEdgeArrow: true,
    };
  });
  const overlayMarkers: MapOverlayMarker[] = [
    ...overlayPanels.flatMap((p) => p.minimapOverlay?.markers ?? []),
    ...castMarkers,
  ];
  const overlayNote = minimapOverridePanel?.minimapOverlay?.note
    ?? overlayPanels.find((p) => p.minimapOverlay?.note)?.minimapOverlay?.note
    ?? null;
  const mapTitle = minimapOverridePanel?.minimapOverlay?.title
    ?? minimapOverridePanel?.title
    ?? overlayPanels.find((p) => p.minimapOverlay?.title)?.minimapOverlay?.title
    ?? "幻想乡舆图";

  // 计算大地图涵盖全部已探索区块 + regions + 目标 + 标记的视野边界
  const computeWorldBounds = () => {
    let minX = playerCoord.cx - 2;
    let maxX = playerCoord.cx + 3;
    let minY = playerCoord.cy - 2;
    let maxY = playerCoord.cy + 3;
    for (const c of Object.values(chunks)) {
      minX = Math.min(minX, c.cx);
      maxX = Math.max(maxX, c.cx + 1);
      minY = Math.min(minY, c.cy);
      maxY = Math.max(maxY, c.cy + 1);
    }
    if (regions?.regions?.length) {
      for (const r of regions.regions) {
        minX = Math.min(minX, Math.floor(r.center[0] - r.radius));
        maxX = Math.max(maxX, Math.ceil(r.center[0] + r.radius + 1));
        minY = Math.min(minY, Math.floor(r.center[1] - r.radius));
        maxY = Math.max(maxY, Math.ceil(r.center[1] + r.radius + 1));
      }
    }
    if (resolvedTarget) {
      minX = Math.min(minX, resolvedTarget.chunk[0]);
      maxX = Math.max(maxX, resolvedTarget.chunk[0] + 1);
      minY = Math.min(minY, resolvedTarget.chunk[1]);
      maxY = Math.max(maxY, resolvedTarget.chunk[1] + 1);
    }
    for (const mk of overlayMarkers) {
      minX = Math.min(minX, mk.cx);
      maxX = Math.max(maxX, mk.cx + 1);
      minY = Math.min(minY, mk.cy);
      maxY = Math.max(maxY, mk.cy + 1);
    }
    return { minX: minX - 0.6, maxX: maxX + 0.6, minY: minY - 0.6, maxY: maxY + 0.6 };
  };

  // 轻量周期重绘（~6fps，平滑驱动玩家与任务目标脉冲，不拖慢主渲染循环）
  useEffect(() => {
    let phase = 0;
    const drawAll = () => {
      phase += 0.25;
      const centerChunkX = (playerCoord.tx + 0.5) / CHUNK_SIZE;
      const centerChunkY = (playerCoord.ty + 0.5) / CHUNK_SIZE;
      const miniHalf = 2.0;
      if (miniCanvasRef.current) {
        renderMapToCanvas({
          canvas: miniCanvasRef.current,
          chunks,
          generatingChunkKeys,
          regions,
          playerCoord,
          activeQuestStep,
          resolvedTarget,
          customAssets,
          flags,
          departedEntitySet,
          overlayMarkers,
          minChunkX: centerChunkX - miniHalf,
          maxChunkX: centerChunkX + miniHalf,
          minChunkY: centerChunkY - miniHalf,
          maxChunkY: centerChunkY + miniHalf,
          showGrid: false,
          showRegionLabels: false,
          showMarkerLabels: false,
          pulsePhase: phase,
        });
      }
      if (expanded && fullCanvasRef.current) {
        const b = computeWorldBounds();
        renderMapToCanvas({
          canvas: fullCanvasRef.current,
          chunks,
          generatingChunkKeys,
          regions,
          playerCoord,
          activeQuestStep,
          resolvedTarget,
          customAssets,
          flags,
          departedEntitySet,
          overlayMarkers,
          minChunkX: b.minX,
          maxChunkX: b.maxX,
          minChunkY: b.minY,
          maxChunkY: b.maxY,
          showGrid: true,
          showRegionLabels: true,
          showMarkerLabels: true,
          pulsePhase: phase,
        });
      }
    };
    drawAll();
    const timer = window.setInterval(drawAll, 160);
    return () => window.clearInterval(timer);
  }, [
    chunks,
    generatingChunkKeys,
    regions,
    playerCoord,
    activeQuestStep?.id,
    resolvedTarget?.chunk?.[0],
    resolvedTarget?.chunk?.[1],
    resolvedTarget?.tile?.[0],
    resolvedTarget?.tile?.[1],
    customAssets,
    flags,
    departedEntityIds,
    castRelocations,
    compiledPanels,
    expanded,
    hideCorner,
    useAgentMinimap,
  ]);

  // B-4：仅在存在活跃且目标区块已生成的追踪目标时展示小地图底部目标条；绝不把未生成区块推给玩家导航
  let targetPillLabel: string | null = null;
  if (activeQuestStep && resolvedTarget && isQuestTargetNavigable(resolvedTarget)) {
    const dirText = formatShortDirection(playerCoord.cx, playerCoord.cy, resolvedTarget.chunk);
    const shortName = resolvedTarget.displayTargetName.slice(0, 8);
    targetPillLabel = dirText === "本地"
      ? `★ ${shortName}`
      : `★ ${dirText}·${shortName}`;
  } else if (dedupedRelocations.length > 0 && activeQuests.length > 0) {
    const r0 = dedupedRelocations[0];
    const dest = r0.placedChunk ?? r0.targetChunk;
    const dirText = formatShortDirection(playerCoord.cx, playerCoord.cy, dest);
    targetPillLabel = `◇ ${dirText}·${r0.name}`;
  }

  const exploredCount = Object.keys(chunks).length;

  return (
    <>
      {/* 右上角常驻小地图（0 任务时纯地形+玩家+周边NPC点，无目标条；点击或按 M 展开大地图） */}
      {!hideCorner && (
        <div
          className={`minimap-corner ${dimCorner ? "dimmed" : ""}`}
          data-testid="minimap-corner"
          role="button"
          tabIndex={0}
          title={targetPillLabel ? `${mapTitle} · ${targetPillLabel} [M]` : `${mapTitle} [M]`}
          onClick={onToggleExpanded}
        >
          {useAgentMinimap && minimapOverridePanel ? (
            <div
              className="minimap-agent-corner"
              data-testid="minimap-agent-override"
              style={{ position: "relative", minWidth: 132, maxWidth: 200, padding: 4 }}
              onClick={(e) => e.stopPropagation()}
            >
              {renderMinimapOverride?.(minimapOverridePanel, { expanded: false })}
              <div style={{ display: "flex", justifyContent: "space-between", gap: 4, marginTop: 4 }}>
                <button
                  type="button"
                  className="pixel-btn"
                  style={{ fontSize: 9.5, padding: "1px 5px" }}
                  onClick={() => setUseDefaultMap(true)}
                >
                  默认地图
                </button>
                <button
                  type="button"
                  className="pixel-btn"
                  style={{ fontSize: 9.5, padding: "1px 5px" }}
                  onClick={onToggleExpanded}
                >
                  展开 [M]
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="minimap-canvas-wrap">
                <canvas ref={miniCanvasRef} width={132} height={132} className="minimap-canvas" />
                <span className="minimap-compass-n">北</span>
                <span className="minimap-corner-key">M</span>
                {hasReplaceMinimapOverride && useDefaultMap && (
                  <button
                    type="button"
                    className="pixel-btn"
                    style={{ position: "absolute", left: 3, bottom: 3, fontSize: 9.5, padding: "1px 4px" }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setUseDefaultMap(false);
                    }}
                  >
                    Agent
                  </button>
                )}
              </div>
              {targetPillLabel && (
                <div className="minimap-footer-bar" data-testid="minimap-footer">
                  <span className="minimap-target-text">{targetPillLabel}</span>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* 展开式幻想乡大地图弹窗 */}
      {expanded && (
        <div className="worldmap-backdrop" onClick={onCloseExpanded}>
          <div className="pixel-panel worldmap-modal" onClick={(e) => e.stopPropagation()}>
            <div className="worldmap-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 17, fontWeight: 900, color: "var(--gold)", letterSpacing: 1 }}>
                  {mapTitle}
                </span>
                <span className="tag-pill" style={{ margin: 0 }}>已探索 {exploredCount} 区块</span>
                {minimapOverridePanel && (
                  <span className="tag-pill" style={{ margin: 0 }}>🤖 Agent 覆写</span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {hasReplaceMinimapOverride && minimapOverridePanel && (
                  <>
                    <button
                      type="button"
                      className="pixel-btn"
                      style={{ padding: "3px 8px", fontSize: 11 }}
                      onClick={() => setUseDefaultMap((v) => !v)}
                    >
                      {useDefaultMap ? "Agent 地图" : "默认地图"}
                    </button>
                    <button
                      type="button"
                      className="pixel-btn"
                      style={{ padding: "3px 8px", fontSize: 11 }}
                      onClick={() => {
                        onCloseExpanded();
                        onOpenSource(minimapOverridePanel.sourcePath ?? `ui/${minimapOverridePanel.id}.ui.ts`);
                      }}
                    >
                      源码
                    </button>
                  </>
                )}
                <button className="pixel-btn" style={{ padding: "3px 10px", fontSize: 12 }} onClick={onCloseExpanded}>
                  关闭 [M / Esc]
                </button>
              </div>
            </div>

            {useAgentMinimap && minimapOverridePanel ? (
              <div className="worldmap-body" data-testid="worldmap-agent-override" style={{ display: "block", padding: 12, overflowY: "auto" }}>
                {renderMinimapOverride?.(minimapOverridePanel, { expanded: true })}
              </div>
            ) : (
            <div className="worldmap-body">
              <div className="worldmap-canvas-panel">
                <canvas ref={fullCanvasRef} width={520} height={420} className="worldmap-canvas" />
                <div className="worldmap-legend">
                  <span><i className="legend-dot player" /> 玩家</span>
                  <span><i className="legend-dot quest" /> 当前目标</span>
                  <span><i className="legend-dot boss" /> Boss</span>
                  <span><i className="legend-dot entity" /> 人物/线索</span>
                  <span><i className="legend-dot landmark" /> 建筑地标</span>
                  <span><i className="legend-dot region" /> 规划区域</span>
                  {overlayMarkers.length > 0 && (
                    <span><i className="legend-dot custom" /> 自定义标记</span>
                  )}
                </div>
              </div>

              <div className="worldmap-sidebar">
                {/* 若 Agent 提供了 overrideSlot === "minimap"，优先呈现其自定义覆写信息与查看源码按钮 */}
                {minimapOverridePanel && (
                  <div className="worldmap-override-box">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, marginBottom: 4 }}>
                      <span style={{ fontWeight: 700, color: "var(--gold)", fontSize: 13 }}>
                        🤖 {minimapOverridePanel.title}
                      </span>
                      <button
                        className="pixel-btn"
                        style={{ fontSize: 10.5, padding: "2px 7px" }}
                        onClick={() => {
                          onCloseExpanded();
                          onOpenSource(`ui/${minimapOverridePanel.id}.ui.ts`);
                        }}
                      >
                        查看覆写源码
                      </button>
                    </div>
                    {minimapOverridePanel.subtitle && (
                      <div style={{ fontSize: 11.5, color: "var(--parchment-dim)", marginBottom: 6 }}>
                        {minimapOverridePanel.subtitle}
                      </div>
                    )}
                    {minimapOverridePanel.minimapOverlay?.note && (
                      <div className="trace-item run" style={{ marginBottom: 6 }}>
                        {minimapOverridePanel.minimapOverlay.note}
                      </div>
                    )}
                    {hasAugmentMinimapOverride && (
                      <div style={{ marginBottom: 6 }}>
                        {renderMinimapOverride?.(minimapOverridePanel, { expanded: true })}
                      </div>
                    )}
                    {minimapOverridePanel.sections.length > 0 && renderPanelSections(minimapOverridePanel.sections, {
                      panel: minimapOverridePanel,
                      compiledMechanics,
                      gaugeValues,
                      inventory,
                      clues,
                      story,
                      dynamicQuests,
                      discoveredQuestIds,
                      chunks,
                      regions,
                      departedEntityIds,
                      playerCoord,
                      flags,
                      onExecuteMechanicAction,
                    })}
                  </div>
                )}

                {!minimapOverridePanel && overlayNote && (
                  <div className="trace-item run" style={{ marginBottom: 8 }}>
                    <div style={{ fontWeight: 700, color: "var(--gold)" }}>舆图注记</div>
                    <div style={{ marginTop: 2 }}>{overlayNote}</div>
                  </div>
                )}

                <div className="trace-item" style={{ marginBottom: 8 }}>
                  <div style={{ color: "var(--gold)", fontWeight: 700 }}>当前所在</div>
                  <div style={{ marginTop: 2 }}>
                    区块 ({playerCoord.cx}, {playerCoord.cy}) · 坐标 ({playerCoord.tx}, {playerCoord.ty})
                  </div>
                </div>

                {activeQuestStep && resolvedTarget && (
                  <div className="trace-item run" style={{ marginBottom: 8 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <span style={{ color: "var(--gold)", fontWeight: 700 }}>★ 当前指引：{activeQuestStep.title}</span>
                      {onUntrackQuest && (
                        <button
                          type="button"
                          className="pixel-btn"
                          style={{ padding: "1px 6px", fontSize: 10 }}
                          onClick={onUntrackQuest}
                        >
                          取消追踪
                        </button>
                      )}
                    </div>
                    <div style={{ marginTop: 3, color: "var(--parchment)" }}>
                      目标：<b>{resolvedTarget.displayTargetName}</b>
                      {resolvedTarget.entity ? `（格 ${resolvedTarget.tile[0]},${resolvedTarget.tile[1]}）` : "（区域方位）"}
                    </div>
                    <div style={{ marginTop: 2, color: "var(--parchment)" }}>
                      🧭 {formatChunkDirection(playerCoord.cx, playerCoord.cy, resolvedTarget.chunk)} · 区块 ({resolvedTarget.chunk[0]},{resolvedTarget.chunk[1]})
                    </div>
                    {activeQuestStep.hint && (
                      <div style={{ marginTop: 2, color: "var(--parchment-dim)" }}>{activeQuestStep.hint}</div>
                    )}
                  </div>
                )}

                {activeQuests.length > 0 && onPinQuest && (
                  <div style={{ marginBottom: 8 }}>
                    <div style={{ fontSize: 12, color: "var(--gold)", fontWeight: 700, marginBottom: 4 }}>
                      切换追踪任务（{activeQuests.length}）
                    </div>
                    {activeQuests.map((q) => {
                      const isTracked = activeQuestStep?.id === q.id;
                      const rt = resolveQuestTarget(q, chunks, regions, flags, departedEntitySet);
                      const dirShort = formatShortDirection(playerCoord.cx, playerCoord.cy, rt.chunk);
                      return (
                        <button
                          key={q.id}
                          type="button"
                          className={`worldmap-quest-switch ${isTracked ? "active" : ""}`}
                          onClick={() => {
                            if (isTracked && onUntrackQuest) onUntrackQuest();
                            else onPinQuest(q.id);
                          }}
                        >
                          <span>{isTracked ? "★ " : "· "}{q.title}</span>
                          <span className="worldmap-quest-dir">{dirShort}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {activeRelocations.length > 0 && (
                  <div style={{ marginBottom: 8 }}>
                    <div style={{ fontSize: 12, color: "#7ee8fa", fontWeight: 700, marginBottom: 4 }}>
                      ◇ 人物约定去向（{activeRelocations.length}）
                    </div>
                    {activeRelocations.map((r) => {
                      const dest = r.placedChunk ?? r.targetChunk;
                      const regName = r.targetRegion ? regions?.regions.find((rg) => rg.id === r.targetRegion)?.name : undefined;
                      return (
                        <div key={r.id} className="trace-item" style={{ marginBottom: 4, borderColor: "rgba(126,232,250,0.45)" }}>
                          <div style={{ color: "#7ee8fa", fontWeight: 700 }}>
                            {r.name} · {r.status === "placed" ? "已在此等候" : "前往中"}
                          </div>
                          <div style={{ fontSize: 11.5, color: "var(--parchment)", marginTop: 2 }}>
                            🧭 {formatChunkDirection(playerCoord.cx, playerCoord.cy, dest)} · {regName ?? "远方"} ({dest[0]},{dest[1]})
                          </div>
                          <div style={{ fontSize: 11, color: "var(--parchment-dim)", marginTop: 2 }}>{r.arrivalNote}</div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {regions?.regions && regions.regions.length > 0 && (
                  <div>
                    <div style={{ fontSize: 12, color: "var(--gold)", fontWeight: 700, marginBottom: 4 }}>
                      幻想乡区域规划（{regions.regions.length}）
                    </div>
                    <div className="worldmap-regions-list">
                      {regions.regions.map((r) => {
                        const biomeName = BIOME_BY_ID[r.biome]?.name ?? r.biome;
                        const regionChunks = Object.values(chunks).filter((c) => c.region === r.id).length;
                        return (
                          <div key={r.id} className={`trace-item ${regionChunks > 0 ? "ok" : ""}`} style={{ marginBottom: 5 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
                              <b>{r.name}</b>
                              <span style={{ fontSize: 10.5, color: "var(--parchment-dim)" }}>
                                ({r.center[0]},{r.center[1]}) · {regionChunks > 0 ? `已踏足 ${regionChunks}` : "迷雾中"}
                              </span>
                            </div>
                            <div style={{ fontSize: 11, color: "var(--parchment-dim)", marginTop: 2 }}>
                              {biomeName}{r.description ? ` · ${r.description.slice(0, 44)}` : ""}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
