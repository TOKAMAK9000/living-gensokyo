/**
 * 建筑与大型预制件程序化像素生成器（覆盖 shared/catalog/prefabs.ts 全部 12 种预制件）
 *
 * - 严格按照 w*16 × (h + overhang)*16 绘制
 * - 底边与占地底边对齐，且 collision 中 "." 的可通行格在视觉上清晰对应（参道开口、台阶入口、敞开铁门等）
 */

import { PREFABS, type PrefabDef } from "../../shared/catalog/prefabs";
import { PixelCanvas } from "./canvas";
import { PAL, type RGBA } from "./palette";

export interface GeneratedPrefab {
  def: PrefabDef;
  canvas: PixelCanvas;
}

/** 绘制注连绳与纸垂（shimenawa + shide） */
function drawShimenawa(c: PixelCanvas, x0: number, x1: number, y: number, shidePositions: number[]): void {
  for (let x = x0; x <= x1; x++) {
    const twist = (x % 3 === 0) ? PAL.sandDark : PAL.sandLight;
    c.set(x, y, twist);
    c.set(x, y + 1, PAL.sandMid);
    c.set(x, y + 2, PAL.woodLight);
  }
  for (const sx of shidePositions) {
    // 闪电折纸状白纸垂
    c.fillRect(sx, y + 2, 2, 2, PAL.pureWhite);
    c.fillRect(sx - 1, y + 4, 2, 2, PAL.gravelLight);
    c.fillRect(sx, y + 6, 2, 2, PAL.pureWhite);
  }
}

/** 绘制日式深色瓦顶区块（带瓦垄与檐口高光） */
function drawTiledRoof(c: PixelCanvas, topX: number, topY: number, topW: number, botW: number, h: number): void {
  const cx = topX + topW / 2;
  for (let dy = 0; dy < h; dy++) {
    const t = dy / Math.max(1, h - 1);
    const curW = Math.round(topW + (botW - topW) * Math.pow(t, 0.85));
    const lx = Math.round(cx - curW / 2);
    const rx = lx + curW - 1;
    const py = topY + dy;
    for (let x = lx; x <= rx; x++) {
      let col: RGBA = PAL.slateMid;
      if (dy <= 1) col = PAL.slateLight;
      else if (dy >= h - 2) col = PAL.slateDeep;
      else if ((x - lx) % 4 === 0) col = PAL.slateDark;
      else if ((x - lx) % 4 === 1 && dy % 3 === 0) col = PAL.slateLight;
      // 左右破风白边
      if (x <= lx + 1 || x >= rx - 1) col = PAL.stoneLight;
      c.set(x, py, col);
    }
  }
  // 屋脊高光与金色吻兽装饰
  const ridgeLX = Math.round(cx - topW / 2);
  c.fillRect(ridgeLX, topY - 1, topW, 2, PAL.slateLight);
  c.fillRect(ridgeLX, topY - 2, 2, 2, PAL.goldLight);
  c.fillRect(ridgeLX + topW - 2, topY - 2, 2, 2, PAL.goldLight);
}

function renderPrefab(def: PrefabDef): PixelCanvas {
  const pw = def.w * 16;
  const ph = (def.h + def.overhang) * 16;
  const c = new PixelCanvas(pw, ph);

  switch (def.id) {
    case "torii": {
      // 48×48 (w=3, h=1, overhang=2), collision=["X.X"]
      // 左右柱脚在 col 0 (x=6..12) 和 col 2 (x=35..41)，中间 col 1 (x=16..31) 完全畅通！
      c.groundShadow(9, 44, 5, 2.5);
      c.groundShadow(38, 44, 5, 2.5);

      // 左右朱红圆柱 (y=8..44)
      for (const px of [7, 36]) {
        c.fillRect(px, 8, 5, 36, PAL.vermilionMid);
        c.fillRect(px, 8, 2, 36, PAL.vermilionLight);
        c.fillRect(px + 4, 8, 1, 36, PAL.vermilionDark);
        // 底部黑石龟腹台座 (y=39..45)
        c.fillRect(px - 1, 39, 7, 6, PAL.slateDark);
        c.fillRect(px - 1, 39, 7, 1, PAL.slateLight);
        c.fillRect(px - 2, 44, 9, 2, PAL.slateDeep);
      }

      // 贯（下横梁 y=15..18）
      c.fillRect(3, 15, 42, 4, PAL.vermilionMid);
      c.fillRect(3, 15, 42, 1, PAL.vermilionLight);
      c.fillRect(3, 18, 42, 1, PAL.vermilionDark);

      // 笠木与岛木（上横梁 y=4..10，两端微翘）
      for (let x = 1; x < 47; x++) {
        const curve = (x < 6) ? (6 - x) >> 1 : (x > 41) ? (x - 41) >> 1 : 0;
        const ty = 5 - curve;
        c.fillRect(x, ty, 1, 3, PAL.slateDeep);
        c.set(x, ty, PAL.slateLight);
        c.fillRect(x, ty + 3, 1, 3, PAL.vermilionMid);
        c.set(x, ty + 5, PAL.vermilionDark);
      }

      // 中央额束（神额 y=9..15, x=21..26）
      c.fillRect(21, 9, 6, 7, PAL.slateDeep);
      c.strokeRect(21, 9, 6, 7, PAL.goldLight);
      c.line(23, 11, 24, 14, PAL.goldLight);

      // 梁下悬挂注连绳
      drawShimenawa(c, 12, 35, 19, [16, 23, 31]);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "shrine_hall": {
      // 80×80 (w=5, h=3, overhang=2), collision=["XXXXX","XXXXX","XX.XX"]
      // 博丽神社拜殿：底边中间一格 (x=32..47, y=64..79) 是可通行的木阶入口 "."
      c.groundShadow(40, 74, 37, 5);

      // 1. 大屋顶 (y=4..36)
      drawTiledRoof(c, 10, 5, 60, 76, 30);

      // 正面千鸟破风（三角形中脊屋檐 x=22..58, y=14..34）
      for (let dy = 0; dy < 18; dy++) {
        const hw = dy + 3;
        c.fillRect(40 - hw, 15 + dy, hw * 2, 1, PAL.slateDark);
        c.set(40 - hw, 15 + dy, PAL.pureWhite);
        c.set(40 - hw + 1, 15 + dy, PAL.stoneLight);
        c.set(40 + hw - 1, 15 + dy, PAL.pureWhite);
        c.set(40 + hw - 2, 15 + dy, PAL.stoneLight);
      }

      // 2. 神社殿身白壁与朱红梁柱 (x=6..73, y=34..64)
      c.fillRect(8, 34, 64, 30, PAL.gravelLight);
      // 檐下阴影与横梁
      c.fillRect(6, 34, 68, 4, PAL.vermilionDark);
      c.fillRect(6, 36, 68, 2, PAL.vermilionMid);
      // 左右格子窗
      for (const wx of [13, 55]) {
        c.fillRect(wx, 41, 12, 12, PAL.woodDeep);
        c.strokeRect(wx, 41, 12, 12, PAL.woodLight);
        for (let gx = wx + 3; gx < wx + 12; gx += 3) {
          c.line(gx, 41, gx, 52, PAL.woodMid);
        }
        c.line(wx, 46, wx + 11, 46, PAL.woodMid);
      }
      // 中央拜殿玄关深色拉门 (x=31..48, y=40..62)
      c.fillRect(31, 40, 18, 23, PAL.woodDeep);
      c.strokeRect(31, 40, 18, 23, PAL.woodLight);
      c.fillRect(34, 43, 5, 16, PAL.sandLight);
      c.fillRect(41, 43, 5, 16, PAL.sandLight);
      c.line(39, 40, 39, 62, PAL.woodDark);

      // 4 根朱红立柱
      for (const px of [8, 27, 49, 68]) {
        c.fillRect(px, 34, 4, 30, PAL.vermilionMid);
        c.fillRect(px, 34, 1, 30, PAL.vermilionLight);
        c.fillRect(px + 3, 34, 1, 30, PAL.vermilionDark);
      }

      // 殿前粗大注连绳 + 金色铃铛 + 红白铃绪
      drawShimenawa(c, 26, 53, 36, [30, 36, 44, 50]);
      c.fillCircle(40, 41, 2.5, PAL.goldLight);
      c.set(39, 40, PAL.pureWhite);
      c.set(41, 42, PAL.goldDark);
      for (let sy = 44; sy < 60; sy++) {
        c.fillRect(39, sy, 2, 1, (sy >> 1) % 2 === 0 ? PAL.vermilionLight : PAL.pureWhite);
      }

      // 3. 底部基座与缘侧木回廊 (y=62..78)
      // 左右两侧 (col 0..1: x=6..31, col 3..4: x=48..73) 为阻挡的石基+木栏杆 ("XX.XX")
      for (const [bx, bw] of [[6, 26], [48, 26]] as const) {
        // 石垣基座
        c.fillRect(bx, 68, bw, 9, PAL.stoneMid);
        c.fillRect(bx, 68, bw, 2, PAL.stoneLight);
        c.fillRect(bx, 75, bw, 2, PAL.stoneDark);
        // 木质缘侧与朱红栏杆
        c.fillRect(bx, 61, bw, 7, PAL.woodMid);
        c.fillRect(bx, 61, bw, 2, PAL.vermilionLight);
        c.fillRect(bx, 64, bw, 2, PAL.vermilionMid);
      }

      // 中间一格 (col 2: x=32..47, y=62..79) 为可通行木台阶入口 "."
      c.fillRect(31, 62, 18, 17, PAL.woodDark);
      for (let step = 0; step < 4; step++) {
        const sy = 63 + step * 4;
        c.fillRect(33, sy, 14, 2, PAL.woodHighlight);
        c.fillRect(33, sy + 2, 14, 2, PAL.woodMid);
      }
      // 台阶两侧斜扶手
      c.fillRect(31, 61, 2, 18, PAL.woodLight);
      c.fillRect(47, 61, 2, 18, PAL.woodLight);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "offering_box": {
      // 32×16 (w=2, h=1, overhang=0), collision=["XX"]
      c.groundShadow(16, 14, 14, 2.5);
      // 赛钱箱主体
      c.fillRect(3, 2, 26, 12, PAL.woodMid);
      c.fillRect(3, 2, 26, 4, PAL.woodHighlight);
      c.strokeRect(3, 2, 26, 12, PAL.woodDeep);
      // 顶部投币木格栅
      for (let gx = 5; gx < 27; gx += 3) {
        c.fillRect(gx, 3, 2, 2, PAL.woodDeep);
      }
      // 铁包角与正面“奉纳”白底牌
      c.fillRect(3, 6, 26, 1, PAL.slateDeep);
      c.fillRect(4, 7, 3, 2, PAL.slateDark);
      c.fillRect(25, 7, 3, 2, PAL.slateDark);
      c.fillRect(13, 7, 6, 6, PAL.pureWhite);
      c.line(15, 8, 15, 11, PAL.outline);
      c.line(17, 8, 17, 11, PAL.outline);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "house_village": {
      // 64×64 (w=4, h=3, overhang=1), collision=["XXXX","XXXX","X.XX"]
      // 门在底边左数第二格 (col 1: x=16..31, y=48..63)
      c.groundShadow(32, 60, 29, 4);

      // 1. 瓦顶 (y=3..28)
      drawTiledRoof(c, 8, 4, 48, 60, 24);

      // 2. 白灰与木梁墙体 (x=4..59, y=28..60)
      c.fillRect(4, 28, 56, 32, PAL.gravelLight);
      // 腰线木裙板 (y=46..58)
      c.fillRect(4, 46, 56, 12, PAL.woodMid);
      for (let x = 5; x < 59; x += 3) {
        c.line(x, 46, x, 57, PAL.woodDark);
      }
      // 石础底边
      c.fillRect(4, 58, 56, 3, PAL.stoneMid);
      // 竖向木柱
      for (const px of [4, 15, 31, 45, 58]) {
        c.fillRect(px, 28, 2, 32, PAL.woodDark);
      }
      c.fillRect(4, 28, 56, 2, PAL.woodDeep);
      c.fillRect(4, 45, 56, 2, PAL.woodDark);

      // 3. 左二格 (x=17..30, y=36..60) 纸拉门玄关 + 靛蓝暖帘（对应 "X.XX" 的 "."）
      c.fillRect(17, 36, 14, 24, PAL.woodDeep);
      c.fillRect(18, 38, 5, 20, PAL.sandLight);
      c.fillRect(25, 38, 5, 20, PAL.sandLight);
      // 门框网格
      for (let gy = 42; gy <= 54; gy += 4) {
        c.line(18, gy, 29, gy, PAL.woodMid);
      }
      // 暖帘 (Noren)
      c.fillRect(17, 36, 14, 6, PAL.blueDark);
      c.fillRect(17, 36, 14, 2, PAL.blueMid);
      c.line(21, 38, 21, 41, PAL.pureWhite);
      c.line(26, 38, 26, 41, PAL.pureWhite);
      // 门前踏石
      c.fillRect(18, 59, 12, 3, PAL.stoneLight);

      // 4. 右侧木格窗 (x=35..54, y=34..44)
      c.fillRect(35, 34, 19, 10, PAL.woodDeep);
      c.fillRect(36, 35, 17, 8, PAL.goldLight);
      for (let wx = 38; wx < 52; wx += 3) {
        c.line(wx, 34, wx, 43, PAL.woodDark);
      }
      c.line(35, 39, 53, 39, PAL.woodDark);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "house_small": {
      // 48×48 (w=3, h=2, overhang=1), collision=["XXX","X.X"]
      // 森林/村边木屋，门在底边正中一格 (col 1: x=16..31, y=32..47)
      c.groundShadow(24, 44, 21, 4);

      // 右侧小砖烟囱
      c.fillRect(34, 2, 6, 12, PAL.vermilionDark);
      c.fillRect(33, 2, 8, 2, PAL.stoneLight);

      // 暖色茅草/木瓦斜顶 (y=4..23)
      for (let dy = 0; dy < 19; dy++) {
        const hw = Math.min(22, 10 + Math.floor(dy * 0.75));
        const py = 4 + dy;
        for (let x = 24 - hw; x <= 24 + hw; x++) {
          let col: RGBA = PAL.woodLight;
          if (dy < 3) col = PAL.sandMid;
          else if (dy > 16) col = PAL.woodDark;
          else if ((x + dy) % 5 === 0) col = PAL.sandDark;
          else if ((x - dy) % 4 === 0) col = PAL.woodMid;
          c.set(x, py, col);
        }
      }

      // 木屋墙体 (x=5..42, y=23..44)
      c.fillRect(5, 23, 38, 21, PAL.woodMid);
      for (let y = 25; y < 43; y += 4) {
        c.line(5, y, 42, y, PAL.woodDark);
        c.line(5, y + 1, 42, y + 1, PAL.woodLight);
      }
      c.fillRect(5, 42, 38, 3, PAL.stoneDark);

      // 正中木门 (col 1: x=19..28, y=28..44) 对应 "X.X"
      c.fillRect(19, 28, 10, 16, PAL.woodDark);
      c.strokeRect(19, 28, 10, 16, PAL.woodHighlight);
      c.fillRect(21, 30, 6, 5, PAL.goldLight);
      c.line(24, 30, 24, 34, PAL.woodDark);
      c.set(27, 37, PAL.goldLight);
      c.fillRect(18, 44, 12, 2, PAL.stoneLight);

      // 左右小窗
      for (const wx of [9, 33]) {
        c.fillRect(wx, 29, 6, 6, PAL.goldLight);
        c.strokeRect(wx, 29, 6, 6, PAL.woodDeep);
        c.line(wx + 3, 29, wx + 3, 34, PAL.woodDeep);
      }

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "market_stall": {
      // 32×32 (w=2, h=1, overhang=1), collision=["XX"]
      c.groundShadow(16, 29, 14, 3);

      // 两侧木立柱
      c.fillRect(3, 10, 2, 19, PAL.woodDark);
      c.fillRect(27, 10, 2, 19, PAL.woodDark);

      // 红白相间布棚 (y=3..14)
      for (let y = 3; y <= 13; y++) {
        for (let x = 2; x < 30; x++) {
          const stripe = Math.floor((x - 2) / 4) % 2 === 0;
          if (y === 13 && (x % 4 === 0)) continue; // 波浪垂边
          const col = stripe
            ? (y < 6 ? PAL.vermilionLight : PAL.vermilionMid)
            : (y < 6 ? PAL.pureWhite : PAL.gravelLight);
          c.set(x, y, col);
        }
      }

      // 货台与围布 (y=19..29)
      c.fillRect(3, 19, 26, 3, PAL.woodHighlight);
      c.fillRect(3, 22, 26, 7, PAL.woodMid);
      c.fillRect(5, 23, 22, 5, PAL.blueDark);
      c.fillRect(5, 23, 22, 1, PAL.goldLight);

      // 台面陈列商品（团子串、瓷碗、苹果）
      c.fillCircle(8, 17, 2, PAL.vermilionLight);
      c.fillCircle(14, 17, 2, PAL.grassLight);
      c.fillCircle(19, 17, 2, PAL.goldLight);
      c.fillRect(23, 16, 4, 3, PAL.pureWhite);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "well": {
      // 16×32 (w=1, h=1, overhang=1), collision=["X"]
      c.groundShadow(8, 29, 7, 2.5);

      // 石砌井圈 (y=19..29) + 内部深水
      c.fillEllipse(7.5, 25, 6.2, 4, PAL.stoneDark);
      c.fillEllipse(7.5, 22, 6.2, 4, PAL.stoneMid);
      c.fillEllipse(7.5, 20, 6, 3, PAL.stoneLight);
      c.fillEllipse(7.5, 20, 4.2, 2, PAL.waterDeep);
      c.set(6, 20, PAL.waterFoam);

      // 井架立柱与小瓦顶 (y=3..20)
      c.fillRect(2, 9, 2, 12, PAL.woodDark);
      c.fillRect(12, 9, 2, 12, PAL.woodDark);
      c.line(7, 9, 7, 17, PAL.sandMid);
      // 吊桶
      c.fillRect(6, 15, 4, 4, PAL.woodLight);
      c.fillRect(6, 16, 4, 1, PAL.slateDark);
      // 井亭小顶
      drawTiledRoof(c, 3, 3, 10, 14, 7);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "big_tree": {
      // 32×64 (w=2, h=2, overhang=2), collision=["..","XX"]
      // 占地 y=32..63：上排 y=32..47 是可通行的树冠投影下空间 ("..")，下排 y=48..63 是粗壮神木树干 ("XX")
      c.groundShadow(16, 59, 13, 4);

      // 1. 粗壮树干与盘根 (x=7..24, y=34..60)
      c.fillRect(9, 34, 14, 24, PAL.woodMid);
      c.fillRect(6, 53, 20, 6, PAL.woodDark);
      c.fillRect(9, 34, 4, 23, PAL.woodLight);
      c.fillRect(19, 34, 4, 24, PAL.woodDeep);
      // 树皮纹理
      c.line(14, 36, 14, 56, PAL.woodDark);
      c.line(16, 38, 16, 57, PAL.woodDeep);

      // 2. 神木注连绳与白色纸垂 (y=45..52)
      drawShimenawa(c, 8, 23, 45, [10, 15, 20]);

      // 3. 宏伟多层树冠 (y=2..38)
      const blobs = [
        [16, 26, 14, 10, PAL.grassDeep, PAL.grassDark],
        [10, 20, 9, 8, PAL.grassDark, PAL.grassMid],
        [22, 21, 9, 8, PAL.grassDark, PAL.grassMid],
        [16, 14, 12, 9, PAL.grassMid, PAL.grassLight],
        [12, 10, 8, 6, PAL.grassLight, PAL.grassTip],
        [20, 12, 7, 6, PAL.grassMid, PAL.grassLight],
      ] as const;
      for (const [cx, cy, rx, ry, cDark, cLight] of blobs) {
        c.fillEllipse(cx, cy, rx, ry, cDark);
        c.fillEllipse(cx - 1, cy - 1.5, rx * 0.75, ry * 0.75, cLight);
      }

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "boulder": {
      // 32×32 (w=2, h=2, overhang=0), collision=["XX","XX"]
      c.groundShadow(16, 28, 14, 3.5);

      c.fillEllipse(16, 17, 13, 11, PAL.slateMid);
      c.fillEllipse(13, 14, 10, 8, PAL.stoneMid);
      c.fillEllipse(11, 11, 6, 5, PAL.stoneLight);
      c.fillEllipse(20, 21, 8, 6, PAL.slateDark);
      // 棱面裂纹与高光
      c.line(8, 10, 15, 8, PAL.pureWhite);
      c.line(15, 16, 22, 22, PAL.slateDeep);
      c.line(10, 20, 16, 24, PAL.slateDeep);
      // 顶部青苔
      c.fillEllipse(18, 10, 4, 2, PAL.mossMid);
      c.fillEllipse(17, 9.5, 2.5, 1, PAL.mossLight);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "mansion_gate": {
      // 64×48 (w=4, h=1, overhang=2), collision=["X..X"]
      // 红魔馆式洋馆铁艺大门：两侧 col 0 (x=0..15) 与 col 3 (x=48..63) 为红砖立柱，中间两格 (x=16..47) 铁门向两侧敞开，完全可通行！
      c.groundShadow(8, 45, 7, 2.5);
      c.groundShadow(56, 45, 7, 2.5);

      // 1. 左右红砖门柱 (x=2..14, x=50..62, y=12..45)
      for (const px of [2, 50]) {
        c.fillRect(px, 14, 12, 31, PAL.vermilionMid);
        for (let ry = 16; ry < 44; ry += 4) {
          c.fillRect(px, ry, 12, 1, PAL.vermilionDeep);
          c.fillRect(px, ry + 1, 12, 1, PAL.vermilionLight);
        }
        // 白色石柱帽与底座
        c.fillRect(px - 1, 11, 14, 3, PAL.gravelLight);
        c.fillRect(px - 1, 42, 14, 4, PAL.stoneMid);
        // 柱顶哥特风铁艺灯笼
        c.fillRect(px + 4, 5, 4, 6, PAL.slateDeep);
        c.fillRect(px + 5, 6, 2, 4, PAL.goldLight);
        c.fillRect(px + 3, 4, 6, 1, PAL.slateLight);
      }

      // 2. 顶部跨越中间两格的欧式铁艺拱梁 (x=14..50, y=3..16)
      for (let x = 14; x < 50; x++) {
        const dx = (x - 31.5) / 18;
        const archY = Math.round(5 + dx * dx * 8);
        c.set(x, archY, PAL.slateDeep);
        c.set(x, archY + 1, PAL.slateLight);
        c.set(x, 14, PAL.slateDeep);
        if (x % 3 === 0) {
          c.line(x, archY + 1, x, 14, PAL.slateDark);
          c.set(x, archY - 1, PAL.goldLight); // 铁枪尖
        }
      }
      // 拱顶中央黄金徽章
      c.fillCircle(32, 8, 3, PAL.goldLight);
      c.fillCircle(32, 8, 1.5, PAL.vermilionMid);

      // 3. 向左右柱侧敞开的铁艺门扇 (x=14..20, x=44..50, y=15..43)，留出中央 x=21..43 通行道
      for (const [gx0, gx1] of [[14, 20], [44, 50]] as const) {
        c.strokeRect(gx0, 15, gx1 - gx0, 28, PAL.slateDeep);
        for (let gx = gx0 + 2; gx < gx1; gx += 2) {
          c.line(gx, 15, gx, 42, PAL.slateDark);
          c.set(gx, 14, PAL.goldLight);
        }
        c.line(gx0, 28, gx1 - 1, 28, PAL.goldMid);
      }

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "stone_stairs": {
      // 48×32 (w=3, h=2, overhang=0), collision=["...","..."]
      // 6 级宽阔石阶，两侧带石砌护栏边石
      c.fillRect(0, 0, 48, 32, PAL.stoneMid);
      for (let step = 0; step < 6; step++) {
        const y0 = step * 5;
        c.fillRect(4, y0, 40, 2, PAL.stoneLight);
        c.fillRect(4, y0 + 2, 40, 2, PAL.stoneMid);
        c.fillRect(4, y0 + 4, 40, 1, PAL.slateDeep);
        // 石块纵缝
        const jx = 12 + ((step * 11) % 24);
        c.line(jx, y0, jx, y0 + 3, PAL.stoneDark);
      }
      // 底部最后2px台阶沿
      c.fillRect(4, 30, 40, 1, PAL.stoneLight);
      c.fillRect(4, 31, 40, 1, PAL.slateDeep);

      // 左右两侧石护栏
      for (const sx of [0, 44]) {
        c.fillRect(sx, 0, 4, 32, PAL.stoneDark);
        c.fillRect(sx + 1, 0, 2, 32, PAL.stoneLight);
        for (let ky = 5; ky < 32; ky += 8) {
          c.fillRect(sx, ky, 4, 1, PAL.slateDeep);
        }
      }
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "pagoda_lantern": {
      // 16×32 (w=1, h=1, overhang=1), collision=["X"]
      c.groundShadow(8, 29, 5.5, 2.2);

      // 底部木十字底座与立柱 (y=4..29)
      c.fillRect(3, 27, 9, 2, PAL.woodDark);
      c.fillRect(5, 25, 5, 2, PAL.woodMid);
      c.fillRect(4, 4, 2, 23, PAL.woodMid);
      c.line(4, 4, 4, 26, PAL.woodLight);

      // 顶部横臂与小木檐 (y=3..7)
      c.fillRect(3, 5, 11, 2, PAL.woodHighlight);
      c.fillRect(2, 3, 12, 2, PAL.slateDark);

      // 悬挂的红色祭典提灯 (x=8..14, y=8..18)
      c.line(11, 7, 11, 9, PAL.woodDeep);
      c.fillEllipse(11, 13, 3.2, 4.2, PAL.vermilionMid);
      c.fillEllipse(10.5, 13, 2, 3.2, PAL.vermilionLight);
      c.fillEllipse(11, 13, 1.2, 2, PAL.goldLight);
      // 提灯上下黑箍
      c.fillRect(9, 9, 5, 1, PAL.slateDeep);
      c.fillRect(9, 17, 5, 1, PAL.slateDeep);
      c.set(11, 18, PAL.goldLight);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    default:
      throw new Error(`Unhandled prefab id: ${def.id}`);
  }
}

/** 生成全部预制件并断言与 shared/catalog/prefabs.ts 完全一致 */
export function generateAllPrefabs(): Map<string, GeneratedPrefab> {
  const result = new Map<string, GeneratedPrefab>();

  for (const def of PREFABS) {
    const canvas = renderPrefab(def);
    const expectedW = def.w * 16;
    const expectedH = (def.h + def.overhang) * 16;
    if (canvas.width !== expectedW || canvas.height !== expectedH) {
      throw new Error(
        `Prefab "${def.id}" size mismatch: got ${canvas.width}x${canvas.height}, expected ${expectedW}x${expectedH}`,
      );
    }
    result.set(def.id, { def, canvas });
  }

  for (const def of PREFABS) {
    if (!result.has(def.id)) {
      throw new Error(`Missing generated prefab for id "${def.id}"`);
    }
  }

  return result;
}
