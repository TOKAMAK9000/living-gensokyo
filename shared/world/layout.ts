/**
 * 可选的 16×16 区块地图构图工具（纯同步 JS，零外部依赖）。
 *
 * Agent 可以自由选择直接手写 16×16 字符串数组，或使用 `createChunkLayout()` 链式构图。
 * 沙箱 `server/sandbox.ts` 注入了完全一致的运行时实现。
 */

import type { Dir } from "./types";

const SIZE = 16;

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

function resolveEndpoint(p: Dir | [number, number]): [number, number] {
  if (p === "n") return [7, 0];
  if (p === "s") return [7, SIZE - 1];
  if (p === "w") return [0, 7];
  if (p === "e") return [SIZE - 1, 7];
  return [p[0], p[1]];
}

export function createChunkLayout(baseGroundChar = ","): ChunkLayoutBuilder {
  const base = typeof baseGroundChar === "string" && baseGroundChar.length > 0 ? baseGroundChar[0] : ",";
  const ground: string[][] = Array.from({ length: SIZE }, () => Array.from({ length: SIZE }, () => base));
  const overlay: string[][] = Array.from({ length: SIZE }, () => Array.from({ length: SIZE }, () => "."));

  const put = (x: number, y: number, ch: string, layer: "ground" | "overlay" = "ground") => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= SIZE || iy < 0 || iy >= SIZE) return;
    if (typeof ch !== "string" || ch.length === 0) return;
    if (layer === "overlay") overlay[iy][ix] = ch[0];
    else ground[iy][ix] = ch[0];
  };

  const api: ChunkLayoutBuilder = {
    set(x, y, ch, layer = "ground") {
      put(x, y, ch, layer);
      return api;
    },

    fillRect(x, y, w, h, ch, layer = "ground") {
      const rx = Math.round(x);
      const ry = Math.round(y);
      const rw = Math.round(w);
      const rh = Math.round(h);
      for (let dy = 0; dy < rh; dy++) {
        for (let dx = 0; dx < rw; dx++) {
          put(rx + dx, ry + dy, ch, layer);
        }
      }
      return api;
    },

    fillCircle(cx, cy, r, ch, layer = "ground") {
      const r2 = r * r;
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const dx = x - cx;
          const dy = y - cy;
          if (dx * dx + dy * dy <= r2) {
            put(x, y, ch, layer);
          }
        }
      }
      return api;
    },
    road(from, to, ch = "=", width = 2) {
      const p0 = resolveEndpoint(from);
      const p2 = resolveEndpoint(to);
      const isAdjDir =
        typeof from === "string" &&
        typeof to === "string" &&
        (from === "n" || from === "s") !== (to === "n" || to === "s");
      const p1: [number, number] = isAdjDir
        ? [7, 7]
        : [(p0[0] + p2[0]) / 2, (p0[1] + p2[1]) / 2];

      const w = Math.max(1, Math.round(width));
      const start = -Math.floor((w - 1) / 2);
      const stamp = (gx: number, gy: number) => {
        for (let dy = 0; dy < w; dy++) {
          for (let dx = 0; dx < w; dx++) {
            put(gx + start + dx, gy + start + dy, ch, "ground");
            put(gx + start + dx, gy + start + dy, ".", "overlay");
          }
        }
      };

      const steps = 48;
      let prevX: number | null = null;
      let prevY: number | null = null;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const mt = 1 - t;
        const fx = mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0];
        const fy = mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1];
        const gx = Math.round(fx);
        const gy = Math.round(fy);
        if (prevX !== null && prevY !== null && gx !== prevX && gy !== prevY) {
          stamp(gx, prevY);
        }
        stamp(gx, gy);
        prevX = gx;
        prevY = gy;
      }
      return api;
    },

    shore(side, depth = 5, deepCh = "W", shallowCh = "~", bankCh = "s") {
      const phase = side === "n" ? 0.4 : side === "s" ? 1.7 : side === "w" ? 2.9 : 4.1;
      for (let u = 0; u < SIZE; u++) {
        const wave = Math.round(Math.sin(u * 0.45 + phase) * 1.1);
        const reach = Math.max(1, Math.min(SIZE - 2, Math.round(depth) + wave));
        const deepLim = reach >= 4 ? reach - 3 : reach >= 3 ? reach - 2 : 0;
        const shallowLim = reach === 1 ? 1 : reach - 1;
        for (let d = 0; d < reach; d++) {
          const x = side === "w" ? d : side === "e" ? SIZE - 1 - d : u;
          const y = side === "n" ? d : side === "s" ? SIZE - 1 - d : u;
          if (d < deepLim && deepCh) {
            put(x, y, deepCh, "ground");
            put(x, y, ".", "overlay");
          } else if (d < shallowLim && shallowCh) {
            put(x, y, shallowCh, "ground");
            put(x, y, ".", "overlay");
          } else if (bankCh) {
            put(x, y, bankCh, "ground");
            put(x, y, ".", "overlay");
          }
        }
      }
      return api;
    },

    bridge(x, y, len, dir = "h", ch = "H", width = 2) {
      const nLen = Math.max(0, Math.round(len));
      const nW = Math.max(1, Math.round(width));
      const rx = Math.round(x);
      const ry = Math.round(y);
      for (let i = 0; i < nLen; i++) {
        for (let w = 0; w < nW; w++) {
          const gx = dir === "v" ? rx + w : rx + i;
          const gy = dir === "v" ? ry + i : ry + w;
          put(gx, gy, ch, "ground");
          put(gx, gy, ".", "overlay");
        }
      }
      return api;
    },

    clearing(cx, cy, r, ch) {
      const r2 = r * r;
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const dx = x - cx;
          const dy = y - cy;
          if (dx * dx + dy * dy <= r2) {
            put(x, y, ".", "overlay");
            if (ch) put(x, y, ch, "ground");
          }
        }
      }
      return api;
    },

    cluster(cx, cy, r, ch, count, seed = 1) {
      if (typeof ch !== "string" || ch.length === 0 || count <= 0) return api;
      const c = ch[0];
      const r2 = r * r;
      const blockedGround = "=:Hb_w^#R|";
      const allowWater = c === "l" || c === "j";
      const candidates: [number, number][] = [];
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const dx = x - cx;
          const dy = y - cy;
          if (dx * dx + dy * dy > r2) continue;
          if (overlay[y][x] !== ".") continue;
          const g = ground[y][x];
          if (blockedGround.includes(g)) continue;
          if (!allowWater && (g === "W" || g === "L" || g === "~")) continue;
          candidates.push([x, y]);
        }
      }
      let state = ((Math.round(seed) | 0) ^ 0x9e3779b9) >>> 0;
      const rand = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
      };
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = candidates[i];
        candidates[i] = candidates[j];
        candidates[j] = tmp;
      }
      const limit = Math.min(Math.round(count), candidates.length);
      for (let i = 0; i < limit; i++) {
        const [x, y] = candidates[i];
        overlay[y][x] = c;
      }
      return api;
    },

    build() {
      return {
        ground: ground.map((row) => row.join("")),
        overlay: overlay.map((row) => row.join("")),
      };
    },
  };

  return api;
}
