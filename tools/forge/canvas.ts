/**
 * RGBA 像素画布原语与确定性随机数工具
 *
 * 完全自包含、零外部字体/网络依赖，使用固定种子保证每次运行输出字节级一致。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PNG } from "pngjs";
import { PAL, type RGBA } from "./palette";

/** 确定性字符串哈希 -> 32位无符号整数 */
export function hashSeed(str: string, salt = 0): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** 确定性坐标哈希（0..1 浮点数） */
export function hash2d(x: number, y: number, seed = 1337): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h >>> 0) / 4294967296;
}

/** Mulberry32 确定性随机数生成器 */
export class Rng {
  private state: number;
  constructor(seed: number | string) {
    this.state = typeof seed === "string" ? hashSeed(seed) : seed >>> 0;
    if (this.state === 0) this.state = 0x6d2b79f5;
  }

  /** 返回 [0, 1) 之间浮点数 */
  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** 返回 [min, max] 闭区间整数 */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** 按概率 p 返回 true */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /** 从数组中随机选一项 */
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)];
  }
}

export class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 4);
  }

  inBounds(x: number, y: number): boolean {
    return x >= 0 && x < this.width && y >= 0 && y < this.height;
  }

  /** 直接设置像素（若 alpha < 255 则进行 alpha 混合） */
  set(x: number, y: number, c: RGBA, overwrite = false): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (!this.inBounds(ix, iy)) return;
    const idx = (iy * this.width + ix) * 4;
    if (overwrite || c[3] === 255 || this.data[idx + 3] === 0) {
      this.data[idx] = c[0];
      this.data[idx + 1] = c[1];
      this.data[idx + 2] = c[2];
      this.data[idx + 3] = c[3];
      return;
    }
    if (c[3] === 0) return;
    // Porter-Duff source over
    const sa = c[3] / 255;
    const da = this.data[idx + 3] / 255;
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return;
    this.data[idx] = Math.round((c[0] * sa + this.data[idx] * da * (1 - sa)) / outA);
    this.data[idx + 1] = Math.round((c[1] * sa + this.data[idx + 1] * da * (1 - sa)) / outA);
    this.data[idx + 2] = Math.round((c[2] * sa + this.data[idx + 2] * da * (1 - sa)) / outA);
    this.data[idx + 3] = Math.round(outA * 255);
  }

  /** 四方连续回绕写像素（用于无缝地面地块） */
  setWrap(x: number, y: number, c: RGBA): void {
    const wx = ((Math.floor(x) % this.width) + this.width) % this.width;
    const wy = ((Math.floor(y) % this.height) + this.height) % this.height;
    this.set(wx, wy, c);
  }

  get(x: number, y: number): RGBA {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (!this.inBounds(ix, iy)) return PAL.transparent;
    const idx = (iy * this.width + ix) * 4;
    return [this.data[idx], this.data[idx + 1], this.data[idx + 2], this.data[idx + 3]];
  }

  isOpaque(x: number, y: number, threshold = 200): boolean {
    if (!this.inBounds(x, y)) return false;
    return this.data[(y * this.width + x) * 4 + 3] >= threshold;
  }

  fill(c: RGBA): void {
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        this.set(x, y, c, true);
      }
    }
  }

  fillRect(x: number, y: number, w: number, h: number, c: RGBA, overwrite = false): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        this.set(px, py, c, overwrite);
      }
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, c: RGBA): void {
    this.fillRect(x, y, w, 1, c);
    this.fillRect(x, y + h - 1, w, 1, c);
    this.fillRect(x, y, 1, h, c);
    this.fillRect(x + w - 1, y, 1, h, c);
  }

  /** Bresenham 线段 */
  line(x0: number, y0: number, x1: number, y1: number, c: RGBA): void {
    let ix0 = Math.floor(x0);
    let iy0 = Math.floor(y0);
    const ix1 = Math.floor(x1);
    const iy1 = Math.floor(y1);
    const dx = Math.abs(ix1 - ix0);
    const dy = -Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1;
    const sy = iy0 < iy1 ? 1 : -1;
    let err = dx + dy;
    while (true) {
      this.set(ix0, iy0, c);
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        ix0 += sx;
      }
      if (e2 <= dx) {
        err += dx;
        iy0 += sy;
      }
    }
  }

  /** 实心椭圆 */
  fillEllipse(cx: number, cy: number, rx: number, ry: number, c: RGBA): void {
    const x0 = Math.floor(cx - rx - 1);
    const x1 = Math.ceil(cx + rx + 1);
    const y0 = Math.floor(cy - ry - 1);
    const y1 = Math.ceil(cy + ry + 1);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const nx = (x - cx) / (rx + 0.35);
        const ny = (y - cy) / (ry + 0.35);
        if (nx * nx + ny * ny <= 1) {
          this.set(x, y, c);
        }
      }
    }
  }

  /** 实心圆 */
  fillCircle(cx: number, cy: number, r: number, c: RGBA): void {
    this.fillEllipse(cx, cy, r, r, c);
  }

  /** 半透明接地阴影椭圆 */
  groundShadow(cx: number, cy: number, rx: number, ry: number, c: RGBA = PAL.shadow): void {
    this.fillEllipse(cx, cy, rx, ry, c);
  }

  /**
   * 为画布上所有不透明区域自动添加 1px 外部深色描边（跳过半透明阴影像素）
   */
  applyOutline(color: RGBA = PAL.outline, includeBottom = true, minY = 0, maxY = this.height - 1): void {
    const snap = new Uint8Array(this.data);
    const isSolid = (x: number, y: number): boolean => {
      if (!this.inBounds(x, y)) return false;
      return snap[(y * this.width + x) * 4 + 3] >= 220;
    };
    for (let y = minY; y <= maxY; y++) {
      for (let x = 0; x < this.width; x++) {
        if (isSolid(x, y)) continue;
        const up = isSolid(x, y - 1);
        const down = isSolid(x, y + 1);
        const left = isSolid(x - 1, y);
        const right = isSolid(x + 1, y);
        if (left || right || down || (includeBottom && up)) {
          this.set(x, y, color, true);
        }
      }
    }
  }

  /** 将另一个画布绘制到当前画布上 */
  blit(src: PixelCanvas, dx: number, dy: number, overwrite = false): void {
    for (let sy = 0; sy < src.height; sy++) {
      for (let sx = 0; sx < src.width; sx++) {
        const c = src.get(sx, sy);
        if (c[3] === 0 && !overwrite) continue;
        this.set(dx + sx, dy + sy, c, overwrite);
      }
    }
  }

  /** 整数倍放大绘制（用于生成 3x 预览图） */
  blitScaled(src: PixelCanvas, dx: number, dy: number, scale: number, overwrite = false): void {
    for (let sy = 0; sy < src.height; sy++) {
      for (let sx = 0; sx < src.width; sx++) {
        const c = src.get(sx, sy);
        if (c[3] === 0 && !overwrite) continue;
        this.fillRect(dx + sx * scale, dy + sy * scale, scale, scale, c, overwrite);
      }
    }
  }

  /** 裁切子画布 */
  crop(x: number, y: number, w: number, h: number): PixelCanvas {
    const out = new PixelCanvas(w, h);
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        out.set(px, py, this.get(x + px, y + py), true);
      }
    }
    return out;
  }

  /** 内置迷你 3x5 大写/数字/符号位图字体（仅用于 preview 标注，无系统字体依赖） */
  drawMiniText(x: number, y: number, text: string, color: RGBA = PAL.pureWhite, scale = 1): void {
    let cx = x;
    const upper = text.toUpperCase();
    for (let i = 0; i < upper.length; i++) {
      const ch = upper[i];
      const glyph = MINI_FONT[ch] ?? MINI_FONT["?"];
      if (glyph) {
        for (let gy = 0; gy < 5; gy++) {
          const row = glyph[gy];
          for (let gx = 0; gx < row.length; gx++) {
            if (row[gx] === "#") {
              this.fillRect(cx + gx * scale, y + gy * scale, scale, scale, color);
            }
          }
        }
        cx += (glyph[0].length + 1) * scale;
      } else {
        cx += 3 * scale;
      }
    }
  }

  toPNG(): Buffer {
    const png = new PNG({ width: this.width, height: this.height });
    png.data.set(this.data);
    return PNG.sync.write(png);
  }

  savePNG(filePath: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, this.toPNG());
  }
}

const MINI_FONT: Record<string, readonly string[]> = {
  " ": ["  ", "  ", "  ", "  ", "  "],
  "_": ["   ", "   ", "   ", "   ", "###"],
  "-": ["   ", "   ", "###", "   ", "   "],
  ":": [" ", "#", " ", "#", " "],
  ".": [" ", " ", " ", " ", "#"],
  "/": ["  #", "  #", " # ", "#  ", "#  "],
  "(": [" #", "# ", "# ", "# ", " #"],
  ")": ["# ", " #", " #", " #", "# "],
  "0": ["###", "# #", "# #", "# #", "###"],
  "1": [" # ", "## ", " # ", " # ", "###"],
  "2": ["###", "  #", "###", "#  ", "###"],
  "3": ["###", "  #", "###", "  #", "###"],
  "4": ["# #", "# #", "###", "  #", "  #"],
  "5": ["###", "#  ", "###", "  #", "###"],
  "6": ["###", "#  ", "###", "# #", "###"],
  "7": ["###", "  #", " # ", " # ", " # "],
  "8": ["###", "# #", "###", "# #", "###"],
  "9": ["###", "# #", "###", "  #", "###"],
  A: [" # ", "# #", "###", "# #", "# #"],
  B: ["## ", "# #", "## ", "# #", "## "],
  C: [" ##", "#  ", "#  ", "#  ", " ##"],
  D: ["## ", "# #", "# #", "# #", "## "],
  E: ["###", "#  ", "## ", "#  ", "###"],
  F: ["###", "#  ", "## ", "#  ", "#  "],
  G: [" ##", "#  ", "# #", "# #", " ##"],
  H: ["# #", "# #", "###", "# #", "# #"],
  I: ["###", " # ", " # ", " # ", "###"],
  J: ["  #", "  #", "  #", "# #", " # "],
  K: ["# #", "# #", "## ", "# #", "# #"],
  L: ["#  ", "#  ", "#  ", "#  ", "###"],
  M: ["#   #", "## ##", "# # #", "#   #", "#   #"],
  N: ["#  #", "## #", "# ##", "#  #", "#  #"],
  O: [" # ", "# #", "# #", "# #", " # "],
  P: ["## ", "# #", "## ", "#  ", "#  "],
  Q: [" # ", "# #", "# #", " ##", "  #"],
  R: ["## ", "# #", "## ", "# #", "# #"],
  S: [" ##", "#  ", " # ", "  #", "## "],
  T: ["###", " # ", " # ", " # ", " # "],
  U: ["# #", "# #", "# #", "# #", "###"],
  V: ["# #", "# #", "# #", "# #", " # "],
  W: ["#   #", "#   #", "# # #", "## ##", "#   #"],
  X: ["# #", "# #", " # ", "# #", "# #"],
  Y: ["# #", "# #", " # ", " # ", " # "],
  Z: ["###", "  #", " # ", "#  ", "###"],
  "?": ["## ", "  #", " # ", "   ", " # "],
};
