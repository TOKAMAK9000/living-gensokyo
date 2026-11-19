/**
 * 地块程序化像素生成器（覆盖 shared/catalog/tiles.ts 全部 55 种地块）
 *
 * - 地面块（ground）：16×16 四方连续无缝纹理，多变体微差，wall=true 为 2.5D 顶面+立面
 * - 覆盖物（overlay）：带半透明接地阴影与深色描边，tall=true 为 16×32 高物件
 */

import { TILES, type TileDef } from "../../shared/catalog/tiles";
import { hash2d, PixelCanvas, Rng } from "./canvas";
import { PAL, type RGBA } from "./palette";

export interface GeneratedTile {
  def: TileDef;
  /** variants[v][f] 为第 v 个变体的第 f 帧画布 */
  variants: PixelCanvas[][];
}

/** 周期为 16 的四方连续平滑噪声（0..1） */
function seamlessNoise(x: number, y: number, period = 8, seed = 101): number {
  const gx = ((x % 16) + 16) % 16;
  const gy = ((y % 16) + 16) % 16;
  const cell = 16 / period;
  const ix0 = Math.floor(gx / cell) % period;
  const iy0 = Math.floor(gy / cell) % period;
  const ix1 = (ix0 + 1) % period;
  const iy1 = (iy0 + 1) % period;
  const fx = (gx % cell) / cell;
  const fy = (gy % cell) / cell;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const v00 = hash2d(ix0, iy0, seed);
  const v10 = hash2d(ix1, iy0, seed);
  const v01 = hash2d(ix0, iy1, seed);
  const v11 = hash2d(ix1, iy1, seed);
  return (v00 * (1 - ux) + v10 * ux) * (1 - uy) + (v01 * (1 - ux) + v11 * ux) * uy;
}

/** 在无缝画布上绘制一簇小草叶（3~5 像素，左上受光，右下暗根） */
function drawGrassTuft(c: PixelCanvas, x: number, y: number, hi: RGBA, dark: RGBA, style = 0): void {
  if (style === 0) {
    c.setWrap(x, y + 1, dark);
    c.setWrap(x + 1, y + 1, dark);
    c.setWrap(x, y, hi);
    c.setWrap(x + 2, y, hi);
  } else if (style === 1) {
    c.setWrap(x, y + 1, dark);
    c.setWrap(x + 1, y + 1, dark);
    c.setWrap(x + 1, y, hi);
    c.setWrap(x, y - 1, hi);
  } else {
    c.setWrap(x, y, dark);
    c.setWrap(x + 1, y, hi);
    c.setWrap(x - 1, y - 1, hi);
  }
}

/** 渲染单个地面帧 */
function renderGroundTile(id: string, variant: number, frame: number): PixelCanvas {
  const c = new PixelCanvas(16, 16);
  const rng = new Rng(`ground:${id}:v${variant}:f${frame}`);
  // 边缘保持一致的基础噪声种子，内部变体微调种子
  const baseSeed = 400 + id.charCodeAt(0) * 17;
  const varSeed = baseSeed + variant * 97;

  switch (id) {
    case "grass":
    case "grass_lush":
    case "meadow":
    case "grass_sakura": {
      const isLush = id === "grass_lush";
      const baseCol = isLush ? PAL.grassDark : PAL.grassMid;
      const shadeCol = isLush ? PAL.grassDeep : PAL.grassDark;
      const hiCol = isLush ? PAL.grassMid : PAL.grassLight;
      const tipCol = isLush ? PAL.grassLight : PAL.grassTip;

      // 1. 四方连续有机底纹（无网格感）
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n = seamlessNoise(x, y, 4, baseSeed) * 0.65 + seamlessNoise(x, y, 8, varSeed) * 0.35;
          const dither = (x + y) & 1 ? 0.04 : -0.04;
          if (n + dither < 0.33) c.set(x, y, shadeCol);
          else if (n + dither > 0.68) c.set(x, y, hiCol);
          else c.set(x, y, baseCol);
        }
      }

      // 2. 草簇纹理（2~3 层色阶）
      const tuftCount = isLush ? 10 : 7;
      for (let i = 0; i < tuftCount; i++) {
        const tx = (i * 5 + variant * 3 + rng.int(0, 2)) % 16;
        const ty = (i * 7 + variant * 5 + rng.int(0, 2)) % 16;
        drawGrassTuft(c, tx, ty, i % 3 === 0 ? tipCol : hiCol, shadeCol, i % 3);
      }

      // 3. 野花草甸或落樱点缀
      if (id === "meadow") {
        const flowerColors = [PAL.sakuraLight, PAL.goldLight, PAL.pureWhite, PAL.blueLight];
        for (let i = 0; i < 4; i++) {
          const fx = (3 + i * 4 + variant * 3) % 14 + 1;
          const fy = (2 + i * 5 + variant * 4) % 14 + 1;
          const fc = flowerColors[(i + variant) % flowerColors.length];
          c.setWrap(fx, fy + 1, PAL.grassDeep);
          c.setWrap(fx, fy, fc);
          if (i % 2 === 0) c.setWrap(fx + 1, fy, fc);
        }
      } else if (id === "grass_sakura") {
        for (let i = 0; i < 6; i++) {
          const px = (2 + i * 5 + variant * 3 + rng.int(0, 1)) % 16;
          const py = (3 + i * 3 + variant * 5 + rng.int(0, 1)) % 16;
          c.setWrap(px, py, i % 2 === 0 ? PAL.sakuraLight : PAL.sakuraMid);
          if (i % 3 === 0) c.setWrap(px + 1, py, PAL.sakuraWhite);
        }
      }
      return c;
    }

    case "moss": {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n = seamlessNoise(x, y, 4, baseSeed) * 0.6 + seamlessNoise(x, y, 8, varSeed) * 0.4;
          if (n < 0.35) c.set(x, y, PAL.mossDark);
          else if (n > 0.66) c.set(x, y, PAL.mossLight);
          else c.set(x, y, PAL.mossMid);
        }
      }
      // 绒状软垫斑块
      for (let i = 0; i < 6; i++) {
        const mx = (i * 5 + variant * 3) % 16;
        const my = (i * 7 + variant * 2) % 16;
        c.setWrap(mx, my, PAL.mossLight);
        c.setWrap(mx + 1, my, PAL.grassLight);
        c.setWrap(mx, my + 1, PAL.mossDark);
      }
      return c;
    }

    case "dirt": {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n = seamlessNoise(x, y, 4, baseSeed) * 0.65 + seamlessNoise(x, y, 8, varSeed) * 0.35;
          if (n < 0.3) c.set(x, y, PAL.dirtDark);
          else if (n > 0.72) c.set(x, y, PAL.dirtLight);
          else c.set(x, y, PAL.dirtMid);
        }
      }
      // 细碎石子与土粒
      for (let i = 0; i < 6; i++) {
        const px = (2 + i * 5 + variant * 4) % 16;
        const py = (1 + i * 7 + variant * 3) % 16;
        c.setWrap(px, py, i % 2 === 0 ? PAL.dirtLight : PAL.sandDark);
        c.setWrap(px + 1, py + 1, PAL.dirtDeep);
      }
      return c;
    }

    case "gravel": {
      // 神社白砂利（枯山水细碎白石 + 四方连续砂纹）
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const wave = Math.sin(((x + y) / 16) * Math.PI * 2) * 0.06;
          const n = seamlessNoise(x, y, 4, baseSeed) * 0.65 + seamlessNoise(x, y, 8, varSeed) * 0.35 + wave;
          if (n < 0.34) c.set(x, y, PAL.stoneLight);
          else if (n > 0.68) c.set(x, y, PAL.pureWhite);
          else c.set(x, y, PAL.gravelLight);
        }
      }
      for (let i = 0; i < 10; i++) {
        const gx = (i * 3 + variant * 5) % 16;
        const gy = (i * 7 + variant * 3) % 16;
        c.setWrap(gx, gy, i % 3 === 0 ? PAL.stoneMid : PAL.gravelMid);
        c.setWrap(gx + 1, gy, PAL.pureWhite);
      }
      return c;
    }

    case "path_stone": {
      // 四方连续石板路：泥缝打底 + 4块错落圆角石板（左上高光，右下阴影）
      c.fill(PAL.dirtDark);
      const stones = [
        { x: 1, y: 1, w: 7, h: 6 },
        { x: 9, y: 0, w: 6, h: 7 },
        { x: 0, y: 8, w: 6, h: 7 },
        { x: 7, y: 8, w: 8, h: 7 },
      ];
      for (let sIdx = 0; sIdx < stones.length; sIdx++) {
        const s = stones[sIdx];
        const ox = sIdx === variant ? 1 : 0;
        for (let dy = 0; dy < s.h; dy++) {
          for (let dx = 0; dx < s.w; dx++) {
            const isCorner = (dx === 0 || dx === s.w - 1) && (dy === 0 || dy === s.h - 1);
            if (isCorner) continue;
            let col = PAL.stoneMid;
            if (dy === 0 || dx === 0) col = PAL.stoneLight;
            else if (dy === s.h - 1 || dx === s.w - 1) col = PAL.stoneDark;
            else if ((dx + dy + variant + sIdx) % 7 === 0) col = PAL.stoneLight;
            c.setWrap(s.x + dx + ox, s.y + dy, col);
          }
        }
      }
      // 石缝间一点青苔点缀
      c.setWrap(8, 7, variant === 1 ? PAL.mossMid : PAL.dirtDeep);
      c.setWrap(6, 15, variant === 2 ? PAL.mossMid : PAL.dirtDeep);
      return c;
    }

    case "stone_floor": {
      // 城市/广场规整切石砖（2行错缝，四方连续）
      c.fill(PAL.stoneMid);
      for (let row = 0; row < 2; row++) {
        const y0 = row * 8;
        const offset = row === 0 ? 0 : 8;
        // 水平砖缝与高光
        for (let x = 0; x < 16; x++) {
          c.setWrap(x, y0, PAL.stoneLight);
          c.setWrap(x, y0 + 7, PAL.stoneDark);
        }
        // 垂直砖缝
        for (let y = 0; y < 8; y++) {
          c.setWrap(offset, y0 + y, PAL.stoneDark);
          c.setWrap(offset + 1, y0 + y, PAL.stoneLight);
        }
      }
      // 细微风化斑点
      for (let i = 0; i < 4; i++) {
        const wx = (3 + i * 4 + variant * 5) % 16;
        const wy = (2 + i * 4 + variant * 3) % 16;
        if (wy % 8 !== 0 && wy % 8 !== 7) {
          c.setWrap(wx, wy, i % 2 === 0 ? PAL.stoneLight : PAL.stoneDark);
        }
      }
      return c;
    }

    case "brick_floor": {
      // 红魔馆风错缝红砖铺地（4行，每行高4px）
      c.fill(PAL.vermilionDark);
      for (let row = 0; row < 4; row++) {
        const y0 = row * 4;
        const vox = (row % 2) * 4;
        for (let x = 0; x < 16; x++) {
          c.setWrap(x, y0, PAL.vermilionLight);
          c.setWrap(x, y0 + 1, (x + row + variant) % 5 === 0 ? PAL.vermilionDark : PAL.vermilionMid);
          c.setWrap(x, y0 + 2, PAL.vermilionDark);
          c.setWrap(x, y0 + 3, PAL.vermilionDeep);
        }
        for (let col = 0; col < 2; col++) {
          const sx = (col * 8 + vox) % 16;
          c.setWrap(sx, y0, PAL.vermilionDeep);
          c.setWrap(sx, y0 + 1, PAL.vermilionDeep);
          c.setWrap(sx, y0 + 2, PAL.vermilionDeep);
          c.setWrap(sx + 1, y0 + 1, PAL.vermilionLight);
        }
      }
      return c;
    }

    case "wood_floor": {
      // 和室/走廊木地板（4 条横向木板，每条 4px 高）
      c.fill(PAL.woodLight);
      for (let row = 0; row < 4; row++) {
        const y0 = row * 4;
        for (let x = 0; x < 16; x++) {
          c.setWrap(x, y0, PAL.woodHighlight);
          c.setWrap(x, y0 + 1, (x + row * 3 + variant) % 6 === 0 ? PAL.woodMid : PAL.woodLight);
          c.setWrap(x, y0 + 2, PAL.woodMid);
          c.setWrap(x, y0 + 3, PAL.woodDark);
        }
        const jointX = (row * 6 + variant * 4 + 3) % 16;
        c.setWrap(jointX, y0, PAL.woodDark);
        c.setWrap(jointX, y0 + 1, PAL.woodDark);
        c.setWrap(jointX, y0 + 2, PAL.woodDark);
        c.setWrap(jointX + 1, y0 + 1, PAL.woodDeep);
      }
      return c;
    }

    case "field": {
      // 耕作农田垄沟（2条横向垄，每条高8px）
      for (let row = 0; row < 2; row++) {
        const y0 = row * 8;
        for (let x = 0; x < 16; x++) {
          const wiggle = ((x + variant) % 4 === 0) ? 1 : 0;
          c.setWrap(x, y0, PAL.dirtDeep);
          c.setWrap(x, y0 + 1, PAL.dirtDark);
          c.setWrap(x, y0 + 2, PAL.dirtLight);
          c.setWrap(x, y0 + 3, wiggle ? PAL.dirtMid : PAL.dirtLight);
          c.setWrap(x, y0 + 4, PAL.dirtMid);
          c.setWrap(x, y0 + 5, PAL.dirtDark);
          c.setWrap(x, y0 + 6, PAL.dirtDark);
          c.setWrap(x, y0 + 7, PAL.dirtDeep);
        }
        // 小绿芽点缀
        const sx = (4 + row * 7 + variant * 3) % 14 + 1;
        c.setWrap(sx, y0 + 3, PAL.grassLight);
        c.setWrap(sx + 6, y0 + 3, PAL.grassMid);
      }
      return c;
    }

    case "sand": {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const ripple = Math.sin(((x + y) / 16) * Math.PI * 2) * 0.1;
          const n = seamlessNoise(x, y, 4, baseSeed) * 0.7 + seamlessNoise(x, y, 8, varSeed) * 0.3 + ripple;
          if (n < 0.35) c.set(x, y, PAL.sandDark);
          else if (n > 0.68) c.set(x, y, PAL.sandLight);
          else c.set(x, y, PAL.sandMid);
        }
      }
      for (let i = 0; i < 5; i++) {
        const sx = (i * 5 + variant * 3) % 16;
        const sy = (i * 3 + variant * 5) % 16;
        c.setWrap(sx, sy, PAL.sandLight);
        c.setWrap(sx + 1, sy + 1, PAL.sandDark);
      }
      return c;
    }

    case "mud": {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n = seamlessNoise(x, y, 4, baseSeed) * 0.7 + seamlessNoise(x, y, 8, varSeed) * 0.3;
          if (n < 0.38) c.set(x, y, PAL.dirtDeep);
          else if (n > 0.72) c.set(x, y, PAL.dirtMid);
          else c.set(x, y, PAL.dirtDark);
        }
      }
      // 湿润反光水洼点
      for (let i = 0; i < 3; i++) {
        const px = (3 + i * 5 + variant * 2) % 16;
        const py = (4 + i * 4 + variant * 3) % 16;
        c.setWrap(px, py, PAL.woodDeep);
        c.setWrap(px + 1, py, PAL.stoneMid);
      }
      return c;
    }

    case "snow": {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n = seamlessNoise(x, y, 4, baseSeed);
          if (n < 0.32) c.set(x, y, PAL.snowShadow);
          else if (n > 0.75) c.set(x, y, PAL.pureWhite);
          else c.set(x, y, PAL.snowLight);
        }
      }
      for (let i = 0; i < 4; i++) {
        const sx = (2 + i * 4 + variant * 3) % 16;
        const sy = (1 + i * 5 + variant * 2) % 16;
        c.setWrap(sx, sy, PAL.pureWhite);
        c.setWrap(sx, sy + 1, PAL.snowShadow);
      }
      return c;
    }

    case "ice": {
      c.fill(PAL.iceMid);
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const diag = (x + y + variant * 2) % 16;
          if (diag === 2 || diag === 3 || diag === 10) c.set(x, y, PAL.iceLight);
          else if (diag === 7 || diag === 14) c.set(x, y, PAL.iceDark);
        }
      }
      // 冰裂高光
      c.setWrap(4 + variant * 3, 5, PAL.pureWhite);
      c.setWrap(5 + variant * 3, 4, PAL.pureWhite);
      return c;
    }

    case "cave_floor": {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n = seamlessNoise(x, y, 4, baseSeed) * 0.65 + seamlessNoise(x, y, 8, varSeed) * 0.35;
          if (n < 0.35) c.set(x, y, PAL.caveDeep);
          else if (n > 0.72) c.set(x, y, PAL.caveLight);
          else c.set(x, y, PAL.caveMid);
        }
      }
      for (let i = 0; i < 5; i++) {
        const cx = (i * 5 + variant * 3) % 16;
        const cy = (i * 3 + variant * 5) % 16;
        c.setWrap(cx, cy, PAL.caveLight);
        c.setWrap(cx + 1, cy + 1, PAL.caveDeep);
      }
      return c;
    }

    case "water_shallow":
    case "water_deep": {
      const isDeep = id === "water_deep";
      const base = isDeep ? PAL.waterDeep : PAL.waterShallow;
      const dark = isDeep ? PAL.waterAbyss : PAL.waterMid;
      const crest = isDeep ? PAL.waterShallow : PAL.waterFoam;
      const glint = isDeep ? PAL.waterFoam : PAL.pureWhite;

      const shiftX = frame * 5;
      const shiftY = frame * 2;
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n = seamlessNoise(x + shiftX, y + shiftY, 4, baseSeed);
          if (n < 0.32) c.set(x, y, dark);
          else if (n > 0.72) c.set(x, y, crest);
          else c.set(x, y, base);
        }
      }
      // 波光横纹（随 frame 平移，四方连续）
      const waveShift = frame * 5 + variant * 2;
      for (let i = 0; i < 3; i++) {
        const wx = (2 + i * 5 + waveShift) % 16;
        const wy = (3 + i * 5 + variant * 3) % 16;
        c.setWrap(wx, wy, crest);
        c.setWrap(wx + 1, wy, glint);
        c.setWrap(wx + 2, wy, crest);
        c.setWrap(wx + 1, wy + 1, dark);
      }
      return c;
    }

    case "lava": {
      const phase = (frame / 3) * Math.PI * 2;
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const n =
            seamlessNoise(x + frame * 2, y + frame, 4, baseSeed) +
            Math.sin((x / 16) * Math.PI * 2 + phase) * 0.18;
          if (n < 0.34) c.set(x, y, PAL.mapleDeep);
          else if (n < 0.52) c.set(x, y, PAL.mapleDark);
          else if (n < 0.7) c.set(x, y, PAL.mapleMid);
          else if (n < 0.84) c.set(x, y, PAL.mapleLight);
          else c.set(x, y, PAL.goldLight);
        }
      }
      return c;
    }

    case "bridge_wood": {
      // 木桥：上下护栏横梁 + 竖向木板桥面
      c.fill(PAL.woodMid);
      // 桥面竖向木板（每块宽4px）
      for (let col = 0; col < 4; col++) {
        const x0 = col * 4;
        for (let y = 2; y < 14; y++) {
          c.set(x0, y, PAL.woodHighlight);
          c.set(x0 + 1, y, PAL.woodLight);
          c.set(x0 + 2, y, PAL.woodMid);
          c.set(x0 + 3, y, PAL.woodDark);
        }
      }
      // 上下桥栏与立柱
      c.fillRect(0, 0, 16, 2, PAL.woodHighlight);
      c.fillRect(0, 2, 16, 1, PAL.woodDark);
      c.fillRect(0, 13, 16, 2, PAL.woodLight);
      c.fillRect(0, 15, 16, 1, PAL.woodDeep);
      for (const px of [1, 7, 13]) {
        c.fillRect(px, 0, 2, 3, PAL.woodHighlight);
        c.strokeRect(px, 0, 2, 3, PAL.woodDeep);
        c.fillRect(px, 13, 2, 3, PAL.woodHighlight);
        c.strokeRect(px, 13, 2, 3, PAL.woodDeep);
      }
      return c;
    }

    // ───────── wall=true (2.5D 顶面 0..4 + 立面 5..15) ─────────
    case "cliff": {
      // 顶部草石边缘 (y=0..4)
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 16; x++) {
          c.set(x, y, y === 0 ? PAL.stoneLight : PAL.stoneMid);
        }
      }
      // 棱线高光与暗部交界 (y=4..5)
      for (let x = 0; x < 16; x++) {
        const jag = (x + variant) % 4 === 0 ? 1 : 0;
        c.set(x, 3 + jag, PAL.stoneLight);
        c.set(x, 4 + jag, PAL.slateDeep);
      }
      // 岩壁垂直立面 (y=5..15)
      for (let y = 5; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          let col = PAL.slateMid;
          if (y >= 13) col = PAL.slateDark;
          if (y === 15) col = PAL.slateDeep;
          // 纵向岩层裂隙
          if ((x + variant * 2) % 6 === 0) col = PAL.slateDark;
          else if ((x + variant * 2) % 6 === 1 && y < 13) col = PAL.slateLight;
          c.set(x, y, col);
        }
      }
      return c;
    }

    case "wall_stone": {
      // 顶面石盖 (y=0..4)
      c.fillRect(0, 0, 16, 1, PAL.stoneLight);
      c.fillRect(0, 1, 16, 3, PAL.stoneMid);
      c.fillRect(0, 4, 16, 1, PAL.slateDeep);
      for (const sx of [0, 8]) {
        c.line(sx, 0, sx, 3, PAL.stoneDark);
        c.line(sx + 1, 0, sx + 1, 3, PAL.pureWhite);
      }
      // 立面砌石 (y=5..15)
      c.fillRect(0, 5, 16, 11, PAL.slateMid);
      c.fillRect(0, 5, 16, 1, PAL.slateDark);
      c.fillRect(0, 9, 16, 1, PAL.slateDeep);
      c.fillRect(0, 10, 16, 1, PAL.slateLight);
      c.fillRect(0, 15, 16, 1, PAL.slateDeep);
      const off1 = (4 + variant * 2) % 8;
      const off2 = (8 + variant * 2) % 16;
      c.line(off1, 5, off1, 9, PAL.slateDeep);
      c.line(off1 + 8, 5, off1 + 8, 9, PAL.slateDeep);
      c.line(off2, 10, off2, 15, PAL.slateDeep);
      c.line((off2 + 8) % 16, 10, (off2 + 8) % 16, 15, PAL.slateDeep);
      return c;
    }

    case "wall_brick_red": {
      // 红魔馆红砖墙：白色石材压顶 (y=0..4) + 阴影线 + 三层红砖立面 (y=5..15)
      c.fillRect(0, 0, 16, 1, PAL.gravelLight);
      c.fillRect(0, 1, 16, 2, PAL.stoneLight);
      c.fillRect(0, 3, 16, 1, PAL.stoneMid);
      c.fillRect(0, 4, 16, 1, PAL.vermilionDeep);
      for (let row = 0; row < 3; row++) {
        const y0 = 5 + row * 3;
        c.fillRect(0, y0, 16, 1, row === 0 ? PAL.vermilionDark : PAL.vermilionLight);
        c.fillRect(0, y0 + 1, 16, 1, PAL.vermilionMid);
        c.fillRect(0, y0 + 2, 16, 1, PAL.vermilionDeep);
        const off = (row % 2) * 4 + variant;
        for (let k = 0; k < 2; k++) {
          const bx = (k * 8 + off) % 16;
          c.set(bx, y0, PAL.vermilionDeep);
          c.set(bx, y0 + 1, PAL.vermilionDeep);
        }
      }
      c.fillRect(0, 14, 16, 1, PAL.vermilionDark);
      c.fillRect(0, 15, 16, 1, PAL.outline);
      return c;
    }

    case "wall_wood": {
      // 日式板壁/木墙：深色瓦檐压顶 (y=0..4) + 白灰/竖向木板立面 (y=5..15)
      c.fillRect(0, 0, 16, 1, PAL.woodHighlight);
      c.fillRect(0, 1, 16, 2, PAL.woodLight);
      c.fillRect(0, 3, 16, 1, PAL.woodDark);
      c.fillRect(0, 4, 16, 1, PAL.woodDeep);
      for (let x = 0; x < 16; x++) {
        const col = x % 4 === 0 ? PAL.woodDark : x % 4 === 1 ? PAL.woodLight : PAL.woodMid;
        for (let y = 5; y < 14; y++) {
          c.set(x, y, col);
        }
      }
      // 横向贯木与底部石础
      c.fillRect(0, 9, 16, 1, PAL.woodDeep);
      c.fillRect(0, 10, 16, 1, PAL.woodHighlight);
      c.fillRect(0, 14, 16, 1, PAL.stoneMid);
      c.fillRect(0, 15, 16, 1, PAL.outline);
      return c;
    }

    default:
      throw new Error(`Unhandled ground tile id: ${id}`);
  }
}

/** 渲染一簇带高光和阴影的树冠团块（带叶片簇纹理，非平滑几何圆） */
function drawCanopyCluster(
  c: PixelCanvas,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  deep: RGBA,
  dark: RGBA,
  mid: RGBA,
  light: RGBA,
): void {
  for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y++) {
    for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x++) {
      const nx = (x - cx) / (rx + 0.3);
      const ny = (y - cy) / (ry + 0.3);
      const d2 = nx * nx + ny * ny;
      const edgeBump = ((x * 3 + y * 5) % 4 === 0) ? 0.12 : 0;
      if (d2 > 1 + edgeBump) continue;
      // 左上光源 + 像素叶簇凹凸感
      const leafBump = ((x >> 1) + (y >> 1)) % 2 === 0 ? 0.14 : -0.1;
      const dither = (x + y) & 1 ? 0.06 : -0.06;
      const lit = -nx * 0.55 - ny * 0.65 + leafBump + dither;
      if (lit > 0.35) c.set(x, y, light);
      else if (lit > -0.12) c.set(x, y, mid);
      else if (lit > -0.52) c.set(x, y, dark);
      else c.set(x, y, deep);
    }
  }
}

/** 渲染单个覆盖物帧 */
function renderOverlayTile(def: TileDef, variant: number): PixelCanvas {
  const h = def.tall ? 32 : 16;
  const c = new PixelCanvas(16, h);
  const ox = variant === 1 ? 1 : 0;

  switch (def.id) {
    case "flowers_red":
    case "flowers_yellow":
    case "flowers_white":
    case "flowers_blue": {
      c.groundShadow(8, 12, 5, 2.5);
      // 绿叶底座
      c.fillEllipse(8, 10, 5, 3, PAL.grassDark);
      c.fillEllipse(7, 9, 4, 2, PAL.grassMid);
      let petal = PAL.vermilionLight;
      let shade = PAL.vermilionDark;
      let center = PAL.goldLight;
      if (def.id === "flowers_yellow") {
        petal = PAL.goldLight;
        shade = PAL.goldMid;
        center = PAL.vermilionMid;
      } else if (def.id === "flowers_white") {
        petal = PAL.pureWhite;
        shade = PAL.gravelMid;
        center = PAL.goldLight;
      } else if (def.id === "flowers_blue") {
        petal = PAL.blueLight;
        shade = PAL.blueMid;
        center = PAL.pureWhite;
      }
      const spots = variant === 0
        ? [[5, 7], [10, 6], [8, 10], [4, 11]]
        : [[6, 6], [11, 8], [6, 10], [9, 11]];
      for (const [fx, fy] of spots) {
        c.set(fx - 1, fy, petal);
        c.set(fx + 1, fy, shade);
        c.set(fx, fy - 1, petal);
        c.set(fx, fy + 1, shade);
        c.set(fx, fy, center);
      }
      c.applyOutline(PAL.outline, false, 3, 13);
      return c;
    }

    case "tall_grass": {
      c.groundShadow(8, 13, 5, 2);
      const blades = [3, 5, 7, 9, 11, 12];
      for (let i = 0; i < blades.length; i++) {
        const bx = blades[i];
        const lean = (i % 2 === 0 ? -1 : 1) + (variant === 1 ? 1 : 0);
        const topY = 4 + (i % 3);
        c.line(bx, 13, bx + lean, topY, i % 2 === 0 ? PAL.grassMid : PAL.grassDark);
        c.set(bx + lean, topY, PAL.grassTip);
        c.set(bx + lean, topY + 1, PAL.grassLight);
      }
      c.applyOutline(PAL.outline, false, 2, 14);
      return c;
    }

    case "reeds": {
      c.groundShadow(8, 14, 4, 2);
      const stalks = [5 + ox, 8, 11 - ox];
      for (let i = 0; i < stalks.length; i++) {
        const sx = stalks[i];
        const topY = 2 + i;
        c.line(sx, 14, sx, topY, PAL.grassMid);
        // 蒲棒穗头
        c.fillRect(sx - 1, topY + 1, 2, 4, PAL.woodDark);
        c.set(sx - 1, topY + 1, PAL.woodLight);
        c.set(sx, topY, PAL.sandLight);
      }
      c.applyOutline(PAL.outline, false, 1, 14);
      return c;
    }

    case "lily_pad": {
      c.groundShadow(8, 10, 5.5, 4);
      c.fillEllipse(8, 9, 5, 3.5, PAL.grassDark);
      c.fillEllipse(7.5, 8.5, 4, 2.5, PAL.grassMid);
      c.fillEllipse(6.5, 7.5, 2, 1.5, PAL.grassLight);
      // 莲叶缺口
      const notchX = variant === 0 ? 11 : 4;
      c.line(8, 9, notchX, 6, PAL.transparent);
      c.line(8, 9, notchX + (variant === 0 ? 1 : -1), 7, PAL.transparent);
      if (variant === 1) {
        // 荷花苞
        c.fillCircle(8, 7, 1.6, PAL.sakuraLight);
        c.set(8, 6, PAL.pureWhite);
        c.set(8, 8, PAL.sakuraDark);
      }
      return c;
    }

    case "pebbles": {
      const stones = variant === 0
        ? [[5, 9, 2.2], [10, 11, 1.8], [7, 12, 1.4]]
        : [[6, 11, 2.2], [10, 8, 1.8], [4, 8, 1.4]];
      for (const [sx, sy, r] of stones) {
        c.groundShadow(sx, sy + 1, r + 0.5, r * 0.7);
        c.fillEllipse(sx, sy, r, r * 0.8, PAL.stoneMid);
        c.set(sx - 1, sy - 1, PAL.stoneLight);
        c.set(sx + 1, sy + 1, PAL.stoneDark);
      }
      c.applyOutline(PAL.outline, true, 4, 14);
      return c;
    }

    case "mushroom_red": {
      c.groundShadow(8, 13, 4.5, 2);
      // 主菇
      c.fillRect(6 + ox, 9, 3, 4, PAL.sandLight);
      c.line(8 + ox, 9, 8 + ox, 12, PAL.sandDark);
      c.fillEllipse(7.5 + ox, 7.5, 4.2, 2.6, PAL.vermilionMid);
      c.fillEllipse(6.5 + ox, 6.5, 2.5, 1.5, PAL.vermilionLight);
      // 白点
      c.set(6 + ox, 6, PAL.pureWhite);
      c.set(9 + ox, 7, PAL.pureWhite);
      c.set(5 + ox, 8, PAL.pureWhite);
      // 旁侧小菇
      const sx = variant === 0 ? 11 : 4;
      c.fillRect(sx, 11, 2, 2, PAL.sandLight);
      c.fillEllipse(sx + 0.5, 10, 2, 1.5, PAL.vermilionMid);
      c.set(sx, 9, PAL.pureWhite);
      c.applyOutline(PAL.outline, true, 3, 14);
      return c;
    }

    case "mushroom_glow": {
      // 发光光晕
      c.fillEllipse(8, 9, 6, 5, [110, 242, 230, 55]);
      c.groundShadow(8, 13, 4, 2);
      const stems = variant === 0 ? [[6, 8], [10, 10]] : [[5, 10], [9, 8]];
      for (const [mx, my] of stems) {
        c.fillRect(mx, my + 1, 2, 13 - my, PAL.iceLight);
        c.fillEllipse(mx + 0.5, my, 2.8, 1.8, PAL.blueMid);
        c.fillEllipse(mx, my - 0.5, 1.8, 1, PAL.glowCyan);
        c.set(mx, my - 1, PAL.pureWhite);
      }
      c.applyOutline(PAL.outline, true, 4, 14);
      return c;
    }

    case "bush": {
      c.groundShadow(8, 13, 6.5, 2.5);
      drawCanopyCluster(c, 8, 9, 5.5, 4.2, PAL.grassDeep, PAL.grassDark, PAL.grassMid, PAL.grassLight);
      drawCanopyCluster(c, 6 + ox, 7.5, 3.5, 2.8, PAL.grassDark, PAL.grassMid, PAL.grassLight, PAL.grassTip);
      if (variant === 1) {
        c.set(6, 8, PAL.vermilionLight);
        c.set(10, 9, PAL.vermilionLight);
        c.set(8, 11, PAL.vermilionMid);
      }
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "rock": {
      c.groundShadow(8, 13, 6, 2.5);
      c.fillEllipse(8, 9.5, 5.2, 4, PAL.stoneMid);
      c.fillEllipse(6.5 + ox, 8, 3.5, 2.5, PAL.stoneLight);
      c.fillEllipse(9.5, 11, 3.5, 2, PAL.stoneDark);
      c.set(6, 7, PAL.pureWhite);
      // 少许青苔
      if (variant === 1) {
        c.set(5, 11, PAL.mossMid);
        c.set(6, 11, PAL.mossLight);
      }
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "stump": {
      c.groundShadow(8, 13, 5.5, 2.5);
      // 树根与树皮
      c.fillRect(4, 7, 8, 6, PAL.woodMid);
      c.fillRect(3, 11, 10, 2, PAL.woodDark);
      c.line(5, 7, 5, 12, PAL.woodLight);
      c.line(9, 7, 9, 12, PAL.woodDark);
      // 年轮切面
      c.fillEllipse(7.5, 6.5, 4, 2, PAL.sandMid);
      c.fillEllipse(7.5, 6.5, 2.2, 1, PAL.woodLight);
      c.set(7 + ox, 6, PAL.woodDark);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "log": {
      c.groundShadow(8, 12, 6.5, 2.5);
      c.fillRect(2, 7, 11, 5, PAL.woodMid);
      c.fillRect(2, 7, 11, 2, PAL.woodLight);
      c.fillRect(2, 11, 11, 1, PAL.woodDark);
      // 右侧年轮切面
      c.fillEllipse(13, 9, 1.5, 2.2, PAL.sandMid);
      c.set(13, 9, PAL.woodDark);
      // 苔藓点缀
      c.fillRect(5 + ox * 2, 7, 3, 2, PAL.mossMid);
      c.set(6 + ox * 2, 7, PAL.mossLight);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "fence_wood": {
      c.groundShadow(8, 14, 6.5, 1.8);
      // 两根横栏
      c.fillRect(0, 6, 16, 2, PAL.woodLight);
      c.fillRect(0, 7, 16, 1, PAL.woodMid);
      c.fillRect(0, 10, 16, 2, PAL.woodLight);
      c.fillRect(0, 11, 16, 1, PAL.woodMid);
      // 两根立柱
      for (const px of [2, 11]) {
        c.fillRect(px, 3, 3, 11, PAL.woodMid);
        c.fillRect(px, 3, 1, 11, PAL.woodHighlight);
        c.fillRect(px + 2, 3, 1, 11, PAL.woodDark);
      }
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "sign": {
      c.groundShadow(8, 14, 4, 1.8);
      // 立柱
      c.fillRect(7, 9, 2, 5, PAL.woodDark);
      // 牌面
      c.fillRect(3, 3, 10, 7, PAL.woodLight);
      c.fillRect(3, 3, 10, 1, PAL.woodHighlight);
      c.fillRect(4, 5, 8, 4, PAL.sandLight);
      // 文字线条
      c.line(5, 6, 10, 6, PAL.woodDark);
      c.line(5, 8, 9 - ox, 8, PAL.woodDark);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "crate": {
      c.groundShadow(8, 14, 5.5, 2);
      c.fillRect(3, 3, 10, 11, PAL.woodMid);
      c.fillRect(3, 3, 10, 3, PAL.woodHighlight);
      c.strokeRect(3, 3, 10, 11, PAL.woodDark);
      c.line(4, 6, 11, 12, PAL.woodLight);
      c.line(4, 7, 10, 12, PAL.woodDark);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "barrel": {
      c.groundShadow(8, 14, 5, 2);
      c.fillEllipse(7.5, 8.5, 4.5, 5, PAL.woodMid);
      c.fillEllipse(6.5, 8.5, 2.5, 4.5, PAL.woodLight);
      // 桶顶椭圆与铁箍
      c.fillEllipse(7.5, 4.5, 3.8, 1.6, PAL.woodHighlight);
      c.fillEllipse(7.5, 4.5, 2.5, 0.8, PAL.woodDark);
      c.fillRect(3, 6, 10, 1, PAL.slateDark);
      c.fillRect(3, 11, 10, 1, PAL.slateDark);
      c.set(5, 6, PAL.stoneLight);
      c.set(5, 11, PAL.stoneLight);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "grave": {
      c.groundShadow(8, 14, 5, 2);
      // 台座与碑身
      c.fillRect(4, 11, 8, 3, PAL.stoneDark);
      c.fillRect(4, 11, 8, 1, PAL.stoneLight);
      c.fillRect(5, 3, 6, 8, PAL.stoneMid);
      c.fillRect(6, 2, 4, 1, PAL.stoneLight);
      c.line(5, 3, 5, 10, PAL.stoneLight);
      c.line(7, 4, 7, 9, PAL.slateDark);
      if (variant === 1) {
        c.set(9, 10, PAL.mossMid);
        c.set(10, 11, PAL.mossLight);
      }
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "jizo": {
      c.groundShadow(8, 14, 4.5, 2);
      // 莲台底座
      c.fillRect(4, 12, 8, 2, PAL.stoneDark);
      // 身体与红围嘴
      c.fillEllipse(7.5, 9.5, 3.2, 3, PAL.stoneMid);
      c.fillEllipse(7.5, 7.5, 2.8, 1.5, PAL.vermilionMid);
      c.set(6, 7, PAL.vermilionLight);
      // 圆头与慈祥五官
      c.fillCircle(7.5, 4.5, 2.6, PAL.stoneLight);
      c.set(6, 5, PAL.slateDark);
      c.set(9, 5, PAL.slateDark);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    // ───────── tall=true (16×32 高物件，底部在 y=16..31) ─────────
    case "stone_lantern": {
      c.groundShadow(8, 29, 5.5, 2.5);
      // 基座与竿 (y=19..29)
      c.fillRect(4, 27, 8, 2, PAL.stoneDark);
      c.fillRect(5, 25, 6, 2, PAL.stoneLight);
      c.fillRect(6, 18, 4, 7, PAL.stoneMid);
      c.line(6, 18, 6, 24, PAL.stoneLight);
      // 中台与火袋 (y=11..18)
      c.fillRect(4, 17, 8, 2, PAL.stoneLight);
      c.fillRect(5, 12, 6, 5, PAL.stoneDark);
      // 火袋暖光
      c.fillRect(6, 13, 4, 3, variant === 0 ? PAL.goldLight : PAL.mapleLight);
      c.set(7, 14, PAL.pureWhite);
      // 笠（屋顶）与宝珠 (y=6..12)
      c.fillRect(2, 11, 12, 1, PAL.stoneMid);
      c.fillRect(3, 9, 10, 2, PAL.stoneLight);
      c.fillRect(5, 8, 6, 1, PAL.stoneLight);
      c.fillRect(7, 6, 2, 2, PAL.stoneMid);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "tree_oak":
    case "tree_sakura":
    case "tree_maple": {
      c.groundShadow(8, 29, 6.5, 2.8);
      // 树干与树根 (y=18..29)
      c.fillRect(6, 18, 4, 10, PAL.woodMid);
      c.fillRect(5, 26, 6, 3, PAL.woodDark);
      c.line(6, 19, 6, 27, PAL.woodLight);
      c.line(9, 19, 9, 28, PAL.woodDeep);

      let deep = PAL.grassDeep;
      let dark = PAL.grassDark;
      let mid = PAL.grassMid;
      let light = PAL.grassLight;
      if (def.id === "tree_sakura") {
        deep = PAL.sakuraDark;
        dark = PAL.sakuraMid;
        mid = PAL.sakuraLight;
        light = PAL.sakuraWhite;
      } else if (def.id === "tree_maple") {
        deep = PAL.mapleDeep;
        dark = PAL.mapleDark;
        mid = PAL.mapleMid;
        light = PAL.mapleLight;
      }

      // 饱满树冠（多团块叠加产生丰富体积感）
      drawCanopyCluster(c, 8, 14, 6.8, 6, deep, dark, mid, light);
      drawCanopyCluster(c, 5 + ox, 11, 4.5, 4.5, deep, dark, mid, light);
      drawCanopyCluster(c, 10 - ox, 12, 4.5, 4.5, deep, dark, mid, light);
      drawCanopyCluster(c, 7.5, 7.5, 5, 4.2, dark, mid, light, light);

      // 树根处散落花瓣或红叶
      if (def.id === "tree_sakura") {
        c.set(4, 28, PAL.sakuraLight);
        c.set(11, 29, PAL.sakuraMid);
      } else if (def.id === "tree_maple") {
        c.set(4, 29, PAL.mapleMid);
        c.set(11, 28, PAL.goldLight);
      }

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "tree_pine": {
      c.groundShadow(8, 29, 6, 2.5);
      // 树干
      c.fillRect(6, 22, 4, 7, PAL.woodDark);
      c.line(6, 22, 6, 28, PAL.woodMid);
      // 三层松针宝塔结构
      const tiers = [
        { y: 18, w: 6.5, h: 4.5 },
        { y: 12, w: 5.2, h: 4.2 },
        { y: 6.5, w: 3.6, h: 3.8 },
      ];
      for (const t of tiers) {
        drawCanopyCluster(c, 7.5 + ox * 0.4, t.y, t.w, t.h, PAL.pineDark, PAL.pineMid, PAL.pineLight, PAL.grassLight);
      }
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "tree_dead": {
      c.groundShadow(8, 29, 5.5, 2.2);
      // 枯干与分叉枝干
      c.fillRect(6, 16, 4, 13, PAL.woodDark);
      c.fillRect(5, 26, 6, 3, PAL.woodDeep);
      c.line(7, 16, 7, 27, PAL.woodMid);
      // 左枝与右枝
      c.line(6, 17, 2, 10, PAL.woodDark);
      c.line(6, 16, 3, 10, PAL.woodLight);
      c.line(3, 12, 5, 7, PAL.woodMid);
      c.line(9, 15, 13, 9, PAL.woodDark);
      c.line(9, 14, 12, 9, PAL.woodLight);
      c.line(8, 16, 8, 5, PAL.woodMid);
      c.line(8, 9, 11, 5, PAL.woodLight);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "bamboo": {
      c.groundShadow(8, 29, 5.5, 2.2);
      const stalks = [4, 8, 11];
      for (let i = 0; i < stalks.length; i++) {
        const sx = stalks[i];
        const top = 3 + i * 2;
        c.fillRect(sx, top, 2, 29 - top, i === 1 ? PAL.grassMid : PAL.grassDark);
        c.line(sx, top, sx, 28, i === 1 ? PAL.grassTip : PAL.grassLight);
        // 竹节横纹
        for (let ny = top + 4; ny < 28; ny += 5) {
          c.fillRect(sx, ny, 2, 1, PAL.pineDark);
        }
        // 竹叶簇
        c.line(sx - 2, top + 2, sx + 3, top, PAL.grassLight);
        c.line(sx - 3, top + 6, sx + 2, top + 4, PAL.grassMid);
      }
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "sunflower": {
      c.groundShadow(8, 29, 5, 2);
      // 粗花茎与大叶片
      c.fillRect(7, 13, 2, 16, PAL.grassDark);
      c.line(7, 13, 7, 28, PAL.grassLight);
      c.fillEllipse(4.5, 21, 2.5, 1.5, PAL.grassMid);
      c.fillEllipse(11, 19, 2.5, 1.5, PAL.grassLight);
      // 金色大花盘 (y=5..15)
      c.fillCircle(7.5 + ox * 0.5, 10, 5.2, PAL.goldMid);
      c.fillCircle(7 + ox * 0.5, 9.5, 4.5, PAL.goldLight);
      c.fillCircle(7.5 + ox * 0.5, 10, 2.6, PAL.woodDeep);
      c.set(7, 9, PAL.woodLight);
      c.set(8, 11, PAL.woodLight);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "ice_crystal": {
      c.groundShadow(8, 29, 5.5, 2.2);
      // 中央主冰晶柱 + 左右副晶柱
      for (let y = 5; y <= 28; y++) {
        const hw = Math.min(4, Math.floor((y - 3) * 0.35));
        for (let dx = -hw; dx <= hw; dx++) {
          const col = dx < 0 ? PAL.iceLight : dx === 0 ? PAL.pureWhite : PAL.iceMid;
          c.set(8 + dx, y, col);
        }
      }
      // 侧枝晶簇
      c.line(4, 16, 6, 27, PAL.iceLight);
      c.line(5, 17, 6, 27, PAL.iceDark);
      c.line(12, 15, 10, 27, PAL.iceMid);
      c.line(11, 16, 10, 27, PAL.iceDark);
      c.applyOutline(PAL.blueDark, true);
      return c;
    }

    case "crystal": {
      c.groundShadow(8, 29, 5.5, 2.2);
      for (let y = 6; y <= 28; y++) {
        const hw = Math.min(4, Math.floor((y - 4) * 0.35));
        for (let dx = -hw; dx <= hw; dx++) {
          const col = dx < 0 ? PAL.crystalLight : dx === 0 ? PAL.pureWhite : PAL.crystalMid;
          c.set(8 + dx, y, col);
        }
      }
      c.line(4, 17, 6, 27, PAL.crystalLight);
      c.line(5, 18, 6, 27, PAL.crystalDark);
      c.line(12, 16, 10, 27, PAL.crystalMid);
      c.line(11, 17, 10, 27, PAL.crystalDark);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    default:
      throw new Error(`Unhandled overlay tile id: ${def.id}`);
  }
}

/** 生成全部地块并断言与 shared/catalog/tiles.ts 完全匹配 */
export function generateAllTiles(): Map<string, GeneratedTile> {
  const result = new Map<string, GeneratedTile>();

  for (const def of TILES) {
    const numVariants = def.variants ?? 1;
    const numFrames = def.frames ?? 1;
    const variants: PixelCanvas[][] = [];

    for (let v = 0; v < numVariants; v++) {
      const frames: PixelCanvas[] = [];
      for (let f = 0; f < numFrames; f++) {
        const canvas =
          def.layer === "ground"
            ? renderGroundTile(def.id, v, f)
            : renderOverlayTile(def, v);
        const expectedH = def.tall ? 32 : 16;
        if (canvas.width !== 16 || canvas.height !== expectedH) {
          throw new Error(
            `Tile "${def.id}" dimension mismatch: got ${canvas.width}x${canvas.height}, expected 16x${expectedH}`,
          );
        }
        frames.push(canvas);
      }
      variants.push(frames);
    }

    result.set(def.id, { def, variants });
  }

  // 严格契约断言：确认每个 TILES 定义都已绘制
  for (const def of TILES) {
    const gen = result.get(def.id);
    if (!gen) {
      throw new Error(`Missing generated tile for id "${def.id}"`);
    }
    if (gen.variants.length !== (def.variants ?? 1)) {
      throw new Error(`Variant count mismatch for tile "${def.id}"`);
    }
  }

  return result;
}
