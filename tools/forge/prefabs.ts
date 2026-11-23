/**
 * 建筑与大型预制件程序化像素生成器（覆盖 shared/catalog/prefabs.ts 全部预制件）
 *
 * - 严格按照 w*16 × (h + overhang)*16 绘制
 * - 底边与占地底边对齐，且 collision 中 "." 的可通行格在视觉上清晰对应（参道开口、台阶入口、敞开铁门等）
 */

import { PREFABS, type PrefabDef } from "../../shared/catalog/prefabs";
import { PixelCanvas } from "./canvas";
import { PAL, rgba, type RGBA } from "./palette";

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
      // 64×48 (w=4, h=1, overhang=2), collision=["X..X"]
      // 左右柱脚在 col 0 (x=6..13) 和 col 3 (x=50..57)，中间两格 col 1..2 (x=16..47) 完全畅通，精确对齐双格参道！
      c.groundShadow(10, 44, 6, 2.5);
      c.groundShadow(54, 44, 6, 2.5);

      // 左右朱红圆柱 (y=8..44，左右严格镜像对称于 x=31.5)
      for (const px of [7, 51]) {
        c.fillRect(px, 8, 6, 36, PAL.vermilionMid);
        c.fillRect(px, 8, 2, 36, PAL.vermilionLight);
        c.fillRect(px + 5, 8, 1, 36, PAL.vermilionDark);
        // 底部黑石龟腹台座 (y=39..45)
        c.fillRect(px - 1, 39, 8, 6, PAL.slateDark);
        c.fillRect(px - 1, 39, 8, 1, PAL.slateLight);
        c.fillRect(px - 2, 44, 10, 2, PAL.slateDeep);
      }

      // 贯（下横梁 y=15..18）
      c.fillRect(3, 15, 58, 4, PAL.vermilionMid);
      c.fillRect(3, 15, 58, 1, PAL.vermilionLight);
      c.fillRect(3, 18, 58, 1, PAL.vermilionDark);

      // 笠木与岛木（上横梁 y=4..10，两端微翘）
      for (let x = 1; x <= 62; x++) {
        const curve = (x < 7) ? (7 - x) >> 1 : (x > 56) ? (x - 56) >> 1 : 0;
        const ty = 5 - curve;
        c.fillRect(x, ty, 1, 3, PAL.slateDeep);
        c.set(x, ty, PAL.slateLight);
        c.fillRect(x, ty + 3, 1, 3, PAL.vermilionMid);
        c.set(x, ty + 5, PAL.vermilionDark);
      }

      // 中央额束（神额 y=9..15, x=29..34，居中于 64px 宽）
      c.fillRect(29, 9, 6, 7, PAL.slateDeep);
      c.strokeRect(29, 9, 6, 7, PAL.goldLight);
      c.line(31, 11, 32, 14, PAL.goldLight);

      // 梁下悬挂注连绳（4 枚纸垂严格对称）
      drawShimenawa(c, 13, 50, 19, [18, 27, 35, 44]);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "shrine_hall": {
      // 96×80 (w=6, h=3, overhang=2), collision=["XXXXXX","XXXXXX","XX..XX"]
      // 博丽神社拜殿：底边中间两格 (col 2..3: x=32..63, y=64..79) 是可通行的双格木阶入口 ".."，精确对齐双格参道与赛钱箱
      c.groundShadow(48, 74, 44, 5);

      // 1. 大屋顶 (y=4..35)
      drawTiledRoof(c, 12, 5, 72, 92, 30);

      // 正面千鸟破风（三角形中脊屋檐，严格居中于 x=48）
      for (let dy = 0; dy < 18; dy++) {
        const hw = dy + 4;
        c.fillRect(48 - hw, 15 + dy, hw * 2, 1, PAL.slateDark);
        c.set(48 - hw, 15 + dy, PAL.pureWhite);
        c.set(48 - hw + 1, 15 + dy, PAL.stoneLight);
        c.set(48 + hw - 1, 15 + dy, PAL.pureWhite);
        c.set(48 + hw - 2, 15 + dy, PAL.stoneLight);
      }

      // 2. 神社殿身白壁与朱红梁柱 (x=6..89, y=34..64)
      c.fillRect(8, 34, 80, 30, PAL.gravelLight);
      // 檐下阴影与横梁
      c.fillRect(6, 34, 84, 4, PAL.vermilionDark);
      c.fillRect(6, 36, 84, 2, PAL.vermilionMid);
      // 左右格子窗（严格镜像对称：14..27 与 68..81）
      for (const wx of [14, 68]) {
        c.fillRect(wx, 41, 14, 12, PAL.woodDeep);
        c.strokeRect(wx, 41, 14, 12, PAL.woodLight);
        for (let gx = wx + 3; gx < wx + 13; gx += 3) {
          c.line(gx, 41, gx, 52, PAL.woodMid);
        }
        c.line(wx, 46, wx + 13, 46, PAL.woodMid);
      }
      // 中央拜殿玄关双开拉门 (x=36..59, w=24, y=40..62)
      c.fillRect(36, 40, 24, 23, PAL.woodDeep);
      c.strokeRect(36, 40, 24, 23, PAL.woodLight);
      c.fillRect(39, 43, 8, 16, PAL.sandLight);
      c.fillRect(49, 43, 8, 16, PAL.sandLight);
      c.fillRect(47, 40, 2, 23, PAL.woodDark);

      // 4 根朱红立柱（严格对称：8..11, 31..34, 61..64, 84..87）
      for (const px of [8, 31, 61, 84]) {
        c.fillRect(px, 34, 4, 30, PAL.vermilionMid);
        c.fillRect(px, 34, 1, 30, PAL.vermilionLight);
        c.fillRect(px + 3, 34, 1, 30, PAL.vermilionDark);
      }

      // 殿前粗大注连绳 + 金色铃铛 + 红白铃绪（居中于 x=47..48）
      drawShimenawa(c, 31, 64, 36, [35, 43, 51, 59]);
      c.fillCircle(48, 41, 2.5, PAL.goldLight);
      c.set(47, 40, PAL.pureWhite);
      c.set(49, 42, PAL.goldDark);
      for (let sy = 44; sy < 60; sy++) {
        c.fillRect(47, sy, 2, 1, (sy >> 1) % 2 === 0 ? PAL.vermilionLight : PAL.pureWhite);
      }

      // 3. 底部基座与缘侧木回廊 (y=61..78)
      // 左右两侧 (col 0..1: x=6..31, col 4..5: x=64..89) 为阻挡的石基+木栏杆 ("XX..XX")
      for (const [bx, bw] of [[6, 26], [64, 26]] as const) {
        // 石垣基座
        c.fillRect(bx, 68, bw, 9, PAL.stoneMid);
        c.fillRect(bx, 68, bw, 2, PAL.stoneLight);
        c.fillRect(bx, 75, bw, 2, PAL.stoneDark);
        // 木质缘侧与朱红栏杆
        c.fillRect(bx, 61, bw, 7, PAL.woodMid);
        c.fillRect(bx, 61, bw, 2, PAL.vermilionLight);
        c.fillRect(bx, 64, bw, 2, PAL.vermilionMid);
      }

      // 中间两格 (col 2..3: x=32..63, y=62..79) 为可通行宽木台阶入口 ".."
      c.fillRect(31, 62, 34, 17, PAL.woodDark);
      for (let step = 0; step < 4; step++) {
        const sy = 63 + step * 4;
        c.fillRect(33, sy, 30, 2, PAL.woodHighlight);
        c.fillRect(33, sy + 2, 30, 2, PAL.woodMid);
      }
      // 台阶两侧斜扶手
      c.fillRect(31, 61, 2, 18, PAL.woodLight);
      c.fillRect(63, 61, 2, 18, PAL.woodLight);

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

    case "scarlet_tower": {
      // 80×96 (w=5, h=3, overhang=3), collision=["XXXXX","XXXXX","XX.XX"]
      // 红魔馆哥特式红砖钟楼立面：底边中央 col 2 (x=32..47, y=80..95) 为敞开的大红拱门入口 "."
      c.groundShadow(40, 91, 37, 4.5);

      // 1. 左右哥特侧塔尖顶 (x=6..23, x=56..73, y=22..40)
      for (const cx of [15, 65]) {
        c.line(cx, 18, cx, 22, PAL.goldLight);
        c.set(cx - 1, 20, PAL.goldLight);
        c.set(cx + 1, 20, PAL.goldLight);
        for (let dy = 0; dy < 18; dy++) {
          const hw = 1 + Math.floor(dy * 0.5);
          const py = 22 + dy;
          for (let x = cx - hw; x <= cx + hw; x++) {
            let col: RGBA = x < cx ? PAL.slateMid : PAL.slateDark;
            if (x === cx - hw) col = PAL.slateLight;
            else if (x === cx + hw) col = PAL.slateDeep;
            else if (dy % 4 === 0) col = PAL.slateDeep;
            c.set(x, py, col);
          }
        }
        c.fillRect(cx - 9, 39, 19, 2, PAL.gravelMid);
      }

      // 2. 中央高耸哥特尖顶 (x=22..57, y=4..29)
      c.line(40, 1, 40, 6, PAL.goldLight);
      c.line(38, 3, 42, 3, PAL.goldLight);
      for (let dy = 0; dy < 24; dy++) {
        const hw = 1 + Math.floor(Math.pow(dy / 23, 1.05) * 18);
        const py = 6 + dy;
        for (let x = 40 - hw; x <= 40 + hw; x++) {
          let col: RGBA = x < 40 ? PAL.slateMid : PAL.slateDark;
          if (x <= 40 - hw + 1) col = PAL.slateLight;
          else if (x >= 40 + hw - 1) col = PAL.slateDeep;
          else if (dy % 4 === 0) col = PAL.slateDeep;
          else if (Math.abs(x - 40) === Math.floor(hw / 2)) col = PAL.slateLight;
          c.set(x, py, col);
        }
      }
      // 檐口装饰线与黄金饰钉
      c.fillRect(20, 29, 40, 2, PAL.gravelLight);
      c.fillRect(20, 31, 40, 1, PAL.stoneDark);
      for (let gx = 23; gx <= 57; gx += 6) c.set(gx, 29, PAL.goldLight);

      // 3. 中央钟楼上层砖身 (x=23..56, y=32..55) + 左右洋馆立面 (x=7..72, y=41..91)
      const fillBricks = (bx: number, by: number, bw: number, bh: number) => {
        c.fillRect(bx, by, bw, bh, PAL.vermilionDark);
        for (let y = by; y < by + bh; y += 3) {
          c.fillRect(bx, y, bw, 1, PAL.vermilionDeep);
          const off = ((y - by) / 3) % 2 === 0 ? 0 : 3;
          for (let x = bx + off; x < bx + bw; x += 6) {
            c.fillRect(x, y + 1, Math.min(4, bx + bw - x), 2, PAL.vermilionMid);
            if (x < bx + bw - 1) c.set(x, y + 1, PAL.vermilionLight);
          }
        }
      };
      fillBricks(23, 32, 34, 24);
      fillBricks(7, 41, 66, 51);

      // 白色石砌隅石与水平檐线
      for (let y = 41; y < 91; y += 4) {
        c.fillRect(7, y, 3, 2, PAL.gravelMid);
        c.fillRect(70, y, 3, 2, PAL.stoneMid);
      }
      for (let y = 32; y < 55; y += 4) {
        c.fillRect(23, y, 2, 2, PAL.gravelMid);
        c.fillRect(55, y, 2, 2, PAL.stoneMid);
      }
      c.fillRect(6, 54, 68, 3, PAL.gravelLight);
      c.fillRect(6, 56, 68, 1, PAL.stoneDark);
      c.fillRect(6, 72, 68, 2, PAL.stoneLight);
      c.fillRect(6, 74, 68, 1, PAL.stoneDark);

      // 4. 金色大圆钟盘 (中心 40,42，半径 9)
      c.fillCircle(40, 42, 9.5, PAL.goldDark);
      c.fillCircle(39.5, 41.5, 8.8, PAL.goldLight);
      c.fillCircle(40, 42, 7.2, PAL.pureWhite);
      c.fillCircle(40.5, 42.5, 6.2, PAL.gravelLight);
      // 罗马刻度与金色指针
      c.fillRect(40, 36, 1, 2, PAL.slateDeep);
      c.fillRect(40, 47, 1, 2, PAL.slateDeep);
      c.fillRect(34, 42, 2, 1, PAL.slateDeep);
      c.fillRect(45, 42, 2, 1, PAL.slateDeep);
      c.set(36, 38, PAL.slateMid);
      c.set(44, 38, PAL.slateMid);
      c.set(36, 46, PAL.slateMid);
      c.set(44, 46, PAL.slateMid);
      c.line(40, 42, 40, 37, PAL.outline);
      c.line(40, 42, 44, 40, PAL.vermilionDark);
      c.set(40, 42, PAL.goldMid);

      // 5. 哥特彩绘拱窗（左右翼上/下 + 中央二层玫瑰窗）
      const drawGothicWindow = (wx: number, wy: number, ww: number, wh: number) => {
        const cx = wx + Math.floor(ww / 2);
        c.fillRect(wx - 1, wy + 2, ww + 2, wh - 1, PAL.gravelMid);
        c.fillRect(wx, wy + 3, ww, wh - 3, PAL.caveDeep);
        for (let dy = 0; dy < 4; dy++) {
          const hw = Math.min(Math.floor(ww / 2), dy + 1);
          c.fillRect(cx - hw, wy + dy, hw * 2 + 1, 1, PAL.gravelLight);
          if (dy >= 1) c.fillRect(cx - hw + 1, wy + dy, Math.max(1, hw * 2 - 1), 1, PAL.crystalMid);
        }
        // 彩绘玻璃格
        c.fillRect(wx + 1, wy + 4, ww - 2, 3, PAL.vermilionLight);
        c.fillRect(wx + 1, wy + 7, ww - 2, Math.max(2, wh - 8), PAL.goldLight);
        c.line(cx, wy + 2, cx, wy + wh - 1, PAL.slateDeep);
        c.line(wx, wy + 7, wx + ww - 1, wy + 7, PAL.slateDeep);
        c.fillRect(wx - 1, wy + wh, ww + 2, 2, PAL.stoneLight);
      };
      drawGothicWindow(12, 43, 7, 9);
      drawGothicWindow(61, 43, 7, 9);
      drawGothicWindow(12, 59, 8, 12);
      drawGothicWindow(60, 59, 8, 12);
      drawGothicWindow(35, 58, 10, 12);

      // 6. 底部石基座与左右铁艺壁灯 (x=6..30, x=49..73)
      for (const [bx, bw] of [[6, 25], [49, 25]] as const) {
        c.fillRect(bx, 82, bw, 10, PAL.stoneMid);
        c.fillRect(bx, 82, bw, 2, PAL.stoneLight);
        c.fillRect(bx, 90, bw, 2, PAL.stoneDark);
      }
      // 拱门两侧温暖壁灯
      for (const lx of [28, 50]) {
        c.fillRect(lx, 75, 2, 5, PAL.slateDeep);
        c.fillRect(lx, 76, 2, 3, PAL.goldLight);
      }

      // 7. 底边中央敞开大红拱门入口 (col 2: x=31..48, y=73..94) 对应 "XX.XX" 的 "."
      // 石砌拱框
      c.fillRect(30, 77, 20, 16, PAL.gravelLight);
      c.fillEllipse(39.5, 78, 10, 6, PAL.gravelLight);
      c.fillRect(32, 78, 16, 15, PAL.caveDeep);
      c.fillEllipse(39.5, 79, 8, 5, PAL.caveDeep);
      // 拱门内缘猩红帷幕与金饰徽记
      c.fillRect(32, 78, 3, 10, PAL.vermilionDark);
      c.fillRect(45, 78, 3, 10, PAL.vermilionDark);
      c.fillCircle(40, 74, 2, PAL.goldLight);
      c.set(40, 74, PAL.vermilionMid);
      // 敞开可通行石阶 + 红毯步道 (y=83..94)
      for (let step = 0; step < 3; step++) {
        const sy = 84 + step * 3;
        c.fillRect(32, sy, 16, 2, PAL.stoneLight);
        c.fillRect(32, sy + 2, 16, 1, PAL.stoneDark);
      }
      c.fillRect(35, 83, 10, 11, PAL.vermilionMid);
      c.line(36, 83, 36, 93, PAL.goldLight);
      c.line(43, 83, 43, 93, PAL.goldLight);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "garden_fountain": {
      // 48×48 (w=3, h=2, overhang=1), collision=["XXX","XXX"]
      // 西洋庭园石雕喷泉：双层白石水池 + 蓝白水波与喷涌水花 + 红白玫瑰花瓣点缀
      c.groundShadow(24, 40, 22, 6);

      // 1. 下层大白石水池外壁与高光沿 (中心 24,33)
      c.fillEllipse(24, 38, 21, 7.5, PAL.stoneDark);
      c.fillEllipse(24, 35, 21, 7.5, PAL.stoneMid);
      // 外壁竖向石雕凹槽
      for (const sx of [9, 15, 24, 33, 39]) {
        c.line(sx, 36, sx, 43, PAL.stoneDark);
        c.line(sx + 1, 36, sx + 1, 42, PAL.stoneLight);
      }
      c.fillEllipse(24, 32, 21, 7.2, PAL.gravelLight);
      c.fillEllipse(23, 31.2, 19.5, 6.2, PAL.pureWhite);

      // 2. 下层池内清澈水波
      c.fillEllipse(24, 32.5, 17, 5, PAL.waterMid);
      c.fillEllipse(23.5, 32, 13.5, 3.8, PAL.waterShallow);
      // 涟漪与水面漂浮花瓣
      c.fillEllipse(24, 32, 9, 2.2, PAL.waterFoam);
      c.fillEllipse(24, 32, 6.5, 1.4, PAL.waterShallow);
      c.line(12, 33, 16, 33, PAL.waterFoam);
      c.line(32, 31, 36, 31, PAL.waterFoam);
      c.set(14, 31, PAL.sakuraLight);
      c.set(34, 34, PAL.sakuraWhite);
      c.set(18, 35, PAL.sakuraMid);

      // 3. 中央石雕立柱与上层喷泉碗
      c.fillRect(21, 21, 6, 11, PAL.stoneMid);
      c.fillRect(21, 21, 2, 11, PAL.gravelLight);
      c.fillRect(26, 21, 1, 11, PAL.stoneDark);
      c.fillEllipse(24, 31, 5, 2, PAL.stoneLight);
      // 上层石碗 (y=17..23)
      c.fillEllipse(24, 21.5, 9, 3.5, PAL.stoneDark);
      c.fillEllipse(24, 20, 9.2, 3.2, PAL.gravelLight);
      c.fillEllipse(23.5, 19.5, 8.2, 2.6, PAL.pureWhite);
      c.fillEllipse(24, 19.8, 6.8, 2, PAL.waterShallow);
      // 顶部石雕喷口
      c.fillRect(22, 12, 4, 8, PAL.gravelLight);
      c.fillRect(22, 12, 1, 8, PAL.pureWhite);
      c.fillRect(25, 12, 1, 8, PAL.stoneMid);
      c.fillEllipse(24, 12, 3, 1.5, PAL.pureWhite);

      // 4. 喷涌水柱、水花弧线与落水白沫
      c.fillRect(23, 5, 2, 8, PAL.waterFoam);
      c.line(23, 4, 23, 11, PAL.pureWhite);
      // 顶冠水花向两侧抛洒
      for (const dir of [-1, 1]) {
        c.set(24 + dir * 2, 4, PAL.pureWhite);
        c.set(24 + dir * 4, 5, PAL.waterFoam);
        c.set(24 + dir * 5, 7, PAL.pureWhite);
        c.set(24 + dir * 6, 10, PAL.waterFoam);
        c.set(24 + dir * 6, 14, PAL.pureWhite);
        c.set(24 + dir * 5, 18, PAL.waterFoam);
      }
      // 上层石碗溢流至下层水池的水帘
      for (const sx of [16, 19, 29, 32]) {
        c.line(sx, 21, sx, 31, PAL.waterFoam);
        c.set(sx, 23, PAL.pureWhite);
        c.set(sx, 28, PAL.pureWhite);
        c.fillRect(sx - 1, 31, 3, 1, PAL.pureWhite);
      }

      // 5. 池边红白玫瑰与绿叶点缀
      const drawRoseCluster = (rx: number, ry: number) => {
        c.fillEllipse(rx, ry + 1, 4.5, 2.5, PAL.grassDeep);
        c.fillEllipse(rx - 1, ry, 3.2, 1.8, PAL.grassMid);
        c.fillCircle(rx - 2, ry - 1, 1.4, PAL.vermilionMid);
        c.set(rx - 2, ry - 1, PAL.vermilionLight);
        c.fillCircle(rx + 2, ry, 1.3, PAL.sakuraWhite);
        c.set(rx + 2, ry + 1, PAL.sakuraMid);
        c.set(rx, ry - 2, PAL.vermilionLight);
      };
      drawRoseCluster(7, 39);
      drawRoseCluster(41, 39);
      // 池边零星玫瑰花蕾
      c.set(16, 43, PAL.grassMid);
      c.set(17, 42, PAL.vermilionLight);
      c.set(31, 43, PAL.grassMid);
      c.set(30, 42, PAL.sakuraWhite);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "lake_pavilion": {
      // 64×64 (w=4, h=2, overhang=2), collision=["X..X","...."]
      // 湖畔栈桥亭：四角朱木柱位于左右两格 col 0 & col 3 的上排 (y=32..47)，中央两格与整个前排栈桥完全敞开可穿行！
      c.groundShadow(32, 60, 29, 3.5);

      // 1. 栈桥下方木桩 (y=56..62)
      for (const px of [5, 16, 30, 44, 56]) {
        c.fillRect(px, 56, 3, 6, PAL.woodDeep);
        c.line(px, 56, px, 61, PAL.woodDark);
      }

      // 2. 宽敞临水木制栈桥平台 (x=3..60, y=38..58) —— 中央与前排全通透
      c.fillRect(3, 39, 58, 19, PAL.woodMid);
      for (let py = 39; py < 57; py += 3) {
        c.fillRect(3, py, 58, 1, PAL.woodHighlight);
        c.fillRect(3, py + 1, 58, 1, PAL.woodLight);
        c.fillRect(3, py + 2, 58, 1, PAL.woodDark);
        // 错落木板接缝
        const jx = 12 + ((py * 7) % 38);
        c.line(jx, py, jx, py + 2, PAL.woodDeep);
      }
      // 栈桥前缘厚木收边
      c.fillRect(3, 56, 58, 2, PAL.woodDark);
      c.fillRect(3, 57, 58, 1, PAL.woodDeep);

      // 3. 后排两根朱红立柱（透视略靠内，仍落在 col 0 与 col 3 内：x=11..14, x=49..52）
      for (const px of [11, 49]) {
        c.fillRect(px, 23, 3, 18, PAL.vermilionDark);
        c.line(px, 23, px, 40, PAL.vermilionMid);
        c.fillRect(px - 1, 39, 5, 2, PAL.slateDark);
      }
      // 两侧靠边朱红木栏杆（连接前后柱，位于 col 0 与 col 3 内，不挡中央）
      for (const [rx, rw] of [[6, 7], [51, 7]] as const) {
        c.fillRect(rx, 36, rw, 2, PAL.vermilionLight);
        c.fillRect(rx, 40, rw, 2, PAL.vermilionMid);
        c.line(rx + 3, 36, rx + 3, 44, PAL.vermilionDark);
      }
      // 前排左右两根粗壮朱红立柱（位于 col 0 x=5..8 与 col 3 x=55..58, 底端落于 y=45，前排 y=48..63 留白可通行）
      for (const px of [5, 55]) {
        c.fillRect(px, 23, 4, 23, PAL.vermilionMid);
        c.fillRect(px, 23, 1, 23, PAL.vermilionLight);
        c.fillRect(px + 3, 23, 1, 23, PAL.vermilionDark);
        c.fillRect(px - 1, 44, 6, 3, PAL.slateDark);
        c.fillRect(px - 1, 44, 6, 1, PAL.stoneLight);
      }

      // 4. 檐下朱红横梁与斗拱
      c.fillRect(4, 22, 56, 3, PAL.vermilionMid);
      c.fillRect(4, 22, 56, 1, PAL.vermilionLight);
      c.fillRect(4, 24, 56, 1, PAL.vermilionDark);
      for (const bx of [14, 31, 48]) {
        c.fillRect(bx, 24, 3, 2, PAL.goldMid);
      }

      // 5. 飞檐翘角瓦顶 (y=4..23) + 金色宝顶
      c.fillCircle(32, 4, 2, PAL.goldLight);
      c.set(32, 2, PAL.pureWhite);
      c.fillRect(30, 5, 4, 2, PAL.goldDark);
      for (let dy = 0; dy < 18; dy++) {
        const t = dy / 17;
        const hw = Math.round(3 + 28 * Math.pow(t, 0.82));
        const py = 6 + dy;
        for (let x = 32 - hw; x <= 32 + hw; x++) {
          // 两侧翼角上翘
          const distEdge = Math.min(x - (32 - hw), (32 + hw) - x);
          const lift = dy >= 13 && distEdge < 5 ? Math.floor((5 - distEdge) / 2) : 0;
          const ry = py - lift;
          let col: RGBA = PAL.slateMid;
          if (dy <= 1) col = PAL.slateLight;
          else if (dy >= 16) col = PAL.slateDeep;
          else if ((x - 32) % 4 === 0) col = PAL.slateDark;
          else if ((x - 32) % 4 === 1 && dy % 3 === 0) col = PAL.slateLight;
          if (distEdge <= 1) col = PAL.stoneLight;
          c.set(x, ry, col);
        }
      }
      // 翘角金饰滴水
      c.set(1, 20, PAL.goldLight);
      c.set(62, 20, PAL.goldLight);

      // 6. 檐下左右悬挂暖黄纸灯笼（高悬于 y=25..32，通透不遮挡通道）
      for (const lx of [16, 47]) {
        c.line(lx, 24, lx, 26, PAL.woodDeep);
        c.fillEllipse(lx, 29, 2.5, 3.2, PAL.mapleMid);
        c.fillEllipse(lx, 29, 1.8, 2.5, PAL.goldLight);
        c.set(lx, 28, PAL.pureWhite);
        c.fillRect(lx - 1, 26, 3, 1, PAL.slateDeep);
        c.fillRect(lx - 1, 32, 3, 1, PAL.slateDeep);
        c.set(lx, 33, PAL.vermilionLight);
      }

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "witch_cottage": {
      // 64×80 (w=4, h=3, overhang=2), collision=["XXXX","XXXX","X.XX"]
      // 魔法森林里的歪尖顶魔法使木屋：底边左二格 col 1 (x=16..31, y=64..79) 为门 "."
      c.groundShadow(32, 74, 29, 4.5);

      // 1. 右侧倾斜红砖烟囱 (x=47..54, y=13..40)
      c.fillRect(47, 15, 7, 25, PAL.vermilionDark);
      for (let cy = 17; cy < 38; cy += 4) {
        c.fillRect(47, cy, 7, 1, PAL.vermilionDeep);
        c.fillRect(48, cy + 1, 3, 2, PAL.vermilionMid);
      }
      c.fillRect(46, 13, 9, 3, PAL.stoneLight);
      c.fillRect(46, 15, 9, 1, PAL.stoneDark);

      // 2. 偏斜尖巫师帽式瓦顶 (y=3..43)：帽尖向右侧俏皮弯曲
      for (let dy = 0; dy < 40; dy++) {
        const t = dy / 39;
        // 帽尖向右弯曲，中下部回到中心 x=32
        const bend = Math.round(Math.pow(1 - t, 2.2) * 11);
        const cx = 32 + bend;
        const hw = Math.round(1 + Math.pow(t, 1.35) * 28);
        const py = 3 + dy;
        for (let x = cx - hw; x <= cx + hw; x++) {
          let col: RGBA = PAL.caveMid;
          if (x <= cx - hw + 2) col = PAL.caveLight;
          else if (x >= cx + hw - 2) col = PAL.slateDeep;
          else if (dy >= 36) col = PAL.crystalDark; // 帽檐紫色缎带环
          else if ((x + dy) % 5 === 0) col = PAL.slateDeep;
          else if ((x - dy) % 6 === 0) col = PAL.caveLight;
          c.set(x, py, col);
        }
      }
      // 巫师帽檐金带扣 + 屋顶金色星星点缀
      c.fillRect(30, 39, 5, 4, PAL.goldMid);
      c.strokeRect(30, 39, 5, 4, PAL.goldLight);
      const drawStar = (sx: number, sy: number) => {
        c.set(sx, sy, PAL.pureWhite);
        c.set(sx - 1, sy, PAL.goldLight);
        c.set(sx + 1, sy, PAL.goldLight);
        c.set(sx, sy - 1, PAL.goldLight);
        c.set(sx, sy + 1, PAL.goldLight);
      };
      drawStar(36, 14);
      drawStar(24, 29);
      drawStar(43, 28);
      // 阁楼圆窗（发光暖光）
      c.fillCircle(32, 27, 4.5, PAL.woodDark);
      c.fillCircle(32, 27, 3.2, PAL.goldLight);
      c.set(31, 26, PAL.pureWhite);
      c.line(32, 24, 32, 30, PAL.woodDeep);
      c.line(29, 27, 35, 27, PAL.woodDeep);

      // 3. 林间木屋墙体与苔石墙基 (x=6..57, y=43..75)
      c.fillRect(6, 43, 52, 32, PAL.woodMid);
      // 上半暖米白泥灰 + 木梁桁架
      c.fillRect(8, 44, 48, 12, PAL.sandMid);
      c.fillRect(8, 44, 48, 2, PAL.woodDeep);
      for (let ly = 56; ly < 72; ly += 4) {
        c.fillRect(6, ly, 52, 1, PAL.woodDark);
        c.fillRect(6, ly + 1, 52, 1, PAL.woodLight);
      }
      for (const px of [6, 16, 31, 55]) {
        c.fillRect(px, 43, 3, 32, PAL.woodDark);
        c.line(px, 43, px, 74, PAL.woodHighlight);
      }
      // 底部青苔石基 (y=70..75)
      c.fillRect(6, 70, 52, 5, PAL.stoneDark);
      c.fillRect(6, 70, 52, 2, PAL.stoneMid);
      c.fillRect(9, 71, 5, 2, PAL.mossMid);
      c.fillRect(46, 71, 6, 2, PAL.mossLight);

      // 4. 左二格魔法木门入口 (col 1: x=17..30, y=50..78) 对应 "X.XX" 的 "."
      c.fillRect(18, 53, 12, 23, PAL.woodDeep);
      c.fillEllipse(23.5, 54, 6, 4, PAL.woodDeep);
      c.fillRect(19, 54, 10, 21, PAL.woodDark);
      c.fillEllipse(23.5, 55, 5, 3, PAL.woodDark);
      // 门板纹理、铁合页与金门把
      c.line(22, 53, 22, 74, PAL.woodDeep);
      c.line(26, 53, 26, 74, PAL.woodDeep);
      c.fillRect(19, 60, 4, 1, PAL.slateLight);
      c.fillRect(19, 69, 4, 1, PAL.slateLight);
      c.set(27, 65, PAL.goldLight);
      c.set(24, 57, PAL.goldLight); // 门上小星徽
      // 门前宽阔踏石（落在 col 1 底部 y=75..78）
      c.fillRect(17, 75, 14, 3, PAL.stoneLight);
      c.fillRect(17, 77, 14, 1, PAL.stoneMid);

      // 5. 门边魔法蘑菇（红白斑点伞菌 + 发光青菌）
      c.fillRect(12, 73, 2, 3, PAL.gravelLight);
      c.fillEllipse(13, 72, 3, 2, PAL.vermilionMid);
      c.set(12, 71, PAL.pureWhite);
      c.set(14, 72, PAL.pureWhite);
      c.fillRect(33, 73, 2, 3, PAL.iceLight);
      c.fillEllipse(34, 72, 2.5, 1.8, PAL.glowCyan);
      c.set(33, 71, PAL.pureWhite);

      // 6. 右侧发光琥珀色药水橱窗 (x=37..52, y=50..64)
      c.fillRect(36, 49, 17, 16, PAL.woodDeep);
      c.fillRect(37, 50, 15, 14, PAL.mapleLight);
      c.fillRect(38, 51, 13, 11, PAL.goldLight);
      c.fillRect(39, 52, 4, 4, PAL.pureWhite);
      // 窗台上的彩色药水瓶剪影
      c.fillRect(39, 59, 3, 4, PAL.crystalMid);
      c.set(40, 58, PAL.crystalLight);
      c.fillRect(44, 58, 3, 5, PAL.glowCyan);
      c.set(45, 57, PAL.pureWhite);
      c.fillRect(48, 60, 3, 3, PAL.vermilionMid);
      // 木窗格与窗台板
      c.line(44, 50, 44, 63, PAL.woodDeep);
      c.line(37, 56, 51, 56, PAL.woodDeep);
      c.fillRect(35, 64, 19, 2, PAL.woodHighlight);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "suzunaan_shop": {
      // 80×80 (w=5, h=3, overhang=2), collision=["XXXXX","XXXXX","XX.XX"]
      // 铃奈庵贷本屋：大型和风町家木造书店，底边中央 col 2 (x=32..47, y=64..79) 为靛蓝暖帘入口 "."
      c.groundShadow(40, 75, 37, 4.5);

      // 1. 主屋大瓦顶 (y=4..29)
      drawTiledRoof(c, 10, 5, 60, 76, 24);
      // 屋脊中央小金铃徽饰
      c.fillCircle(40, 4, 2, PAL.goldLight);
      c.set(40, 3, PAL.pureWhite);

      // 2. 二层白壁与木格虫笼窗 (x=10..69, y=29..42)
      c.fillRect(10, 29, 60, 14, PAL.gravelLight);
      c.fillRect(10, 29, 60, 2, PAL.woodDeep);
      for (const px of [10, 31, 47, 68]) {
        c.fillRect(px, 29, 2, 14, PAL.woodDark);
      }
      // 左右二层格子窗
      for (const wx of [14, 51]) {
        c.fillRect(wx, 31, 15, 9, PAL.woodDeep);
        c.fillRect(wx + 1, 32, 13, 7, PAL.sandLight);
        for (let gx = wx + 3; gx < wx + 14; gx += 3) {
          c.line(gx, 31, gx, 39, PAL.woodMid);
        }
        c.line(wx, 35, wx + 14, 35, PAL.woodMid);
      }
      // 中央二层悬匾招牌（木框米白底 + “本”字墨迹）
      c.fillRect(34, 30, 12, 11, PAL.woodDark);
      c.strokeRect(34, 30, 12, 11, PAL.goldMid);
      c.fillRect(36, 32, 8, 7, PAL.sandLight);
      // 像素“本”字
      c.line(37, 34, 42, 34, PAL.outline);
      c.line(40, 32, 40, 38, PAL.outline);
      c.line(39, 35, 37, 37, PAL.outline);
      c.line(41, 35, 42, 37, PAL.outline);
      c.line(38, 37, 41, 37, PAL.outline);

      // 3. 一层出挑小瓦庇 (x=4..75, y=42..49)
      for (let dy = 0; dy < 7; dy++) {
        const py = 42 + dy;
        for (let x = 5 - Math.floor(dy / 3); x <= 74 + Math.floor(dy / 3); x++) {
          let col: RGBA = PAL.slateMid;
          if (dy === 0) col = PAL.slateLight;
          else if (dy === 6) col = PAL.slateDeep;
          else if (x % 4 === 0) col = PAL.slateDark;
          c.set(x, py, col);
        }
      }

      // 4. 一层铺面墙体与木格框架 (x=6..73, y=49..76)
      c.fillRect(6, 49, 68, 27, PAL.gravelLight);
      c.fillRect(6, 49, 68, 2, PAL.woodDeep);
      for (const px of [6, 30, 48, 72]) {
        c.fillRect(px, 49, 2, 27, PAL.woodDark);
      }
      // 左右底层木裙板与石础
      for (const [bx, bw] of [[6, 25], [49, 25]] as const) {
        c.fillRect(bx, 68, bw, 6, PAL.woodMid);
        for (let x = bx + 2; x < bx + bw; x += 3) {
          c.line(x, 68, x, 73, PAL.woodDark);
        }
        c.fillRect(bx, 74, bw, 3, PAL.stoneMid);
        c.fillRect(bx, 74, bw, 1, PAL.stoneLight);
      }

      // 5. 左右暖光书店橱窗（陈列彩绘古籍与卷轴）
      for (const wx of [10, 52]) {
        c.fillRect(wx, 52, 18, 15, PAL.woodDeep);
        c.fillRect(wx + 1, 53, 16, 13, PAL.goldLight);
        c.fillRect(wx + 1, 53, 16, 4, PAL.pureWhite);
        // 书架隔板与彩色书脊
        c.fillRect(wx + 1, 59, 16, 1, PAL.woodDark);
        const bookCols: RGBA[] = [PAL.vermilionMid, PAL.blueMid, PAL.grassMid, PAL.crystalMid, PAL.mapleMid];
        for (let bi = 0; bi < 5; bi++) {
          c.fillRect(wx + 2 + bi * 3, 55, 2, 4, bookCols[bi]);
          c.fillRect(wx + 2 + bi * 3, 61, 2, 5, bookCols[(bi + 2) % 5]);
        }
        // 外层细木窗格
        c.line(wx + 6, 52, wx + 6, 66, PAL.woodDark);
        c.line(wx + 12, 52, wx + 12, 66, PAL.woodDark);
        c.line(wx, 59, wx + 17, 59, PAL.woodDark);
      }

      // 门旁垂挂竖向卷轴木招牌 (x=27..30, y=52..65) + 另一侧金色小铃铛灯笼 (x=49..51)
      c.fillRect(26, 52, 4, 13, PAL.sandMid);
      c.strokeRect(26, 52, 4, 13, PAL.woodDeep);
      c.set(28, 54, PAL.outline);
      c.set(28, 56, PAL.outline);
      c.set(28, 58, PAL.outline);
      c.set(28, 61, PAL.vermilionMid);
      c.fillCircle(50, 54, 1.5, PAL.goldLight);
      c.set(50, 56, PAL.vermilionLight);

      // 6. 底边中央敞开入口 (col 2: x=32..47, y=50..78) 对应 "XX.XX" 的 "."
      // 店内暖光木格敞开门洞
      c.fillRect(32, 50, 16, 25, PAL.woodDeep);
      c.fillRect(34, 58, 12, 16, PAL.woodDark);
      c.fillRect(36, 60, 8, 13, PAL.mapleLight);
      c.fillRect(37, 61, 6, 11, PAL.goldLight);
      // 靛蓝三片式暖帘 (Noren, y=50..59)
      for (let i = 0; i < 3; i++) {
        const nx = 32 + i * 5 + (i === 2 ? 1 : 0);
        const nw = 4;
        c.fillRect(nx, 50, nw, 9, PAL.blueDark);
        c.fillRect(nx, 50, nw, 2, PAL.blueMid);
        // 白色小纹章（铃铛/书卷点缀）
        c.fillRect(nx + 1, 54, 2, 2, PAL.pureWhite);
      }
      // 门前宽敞石阶踏板 (y=74..78)
      c.fillRect(31, 74, 18, 4, PAL.stoneLight);
      c.fillRect(31, 77, 18, 1, PAL.stoneDark);
      c.fillRect(33, 74, 14, 1, PAL.pureWhite);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "dragon_statue": {
      // 48×64 (w=3, h=2, overhang=2), collision=["XXX","XXX"]
      // 龙神石像台：三层石阶台座 + 盘旋石柱与青灰雕刻龙身 + 龙目点缀青光 (PAL.glowCyan)
      c.groundShadow(24, 59, 22, 4.5);

      // 1. 三层石阶台座 (y=41..60)
      // 底层宽石阶 (x=3..44, y=54..60)
      c.fillRect(3, 54, 42, 6, PAL.stoneMid);
      c.fillRect(3, 54, 42, 2, PAL.stoneLight);
      c.fillRect(3, 58, 42, 2, PAL.stoneDark);
      for (const jx of [13, 24, 35]) c.line(jx, 55, jx, 59, PAL.stoneDark);
      // 中层石台 (x=7..40, y=48..54)
      c.fillRect(7, 48, 34, 6, PAL.stoneMid);
      c.fillRect(7, 48, 34, 2, PAL.gravelMid);
      c.fillRect(7, 52, 34, 2, PAL.stoneDark);
      // 顶层神座 (x=12..35, y=41..48)
      c.fillRect(12, 41, 24, 7, PAL.slateMid);
      c.fillRect(12, 41, 24, 2, PAL.gravelLight);
      c.fillRect(12, 46, 24, 2, PAL.slateDark);
      // 台座正面青色灵纹徽印与边角青苔
      c.fillRect(21, 43, 6, 3, PAL.slateDeep);
      c.fillRect(22, 44, 4, 1, PAL.glowCyan);
      c.fillRect(5, 53, 4, 2, PAL.mossMid);
      c.fillRect(39, 53, 4, 2, PAL.mossLight);

      // 2. 中央盘龙石柱 (x=19..28, y=14..41)
      c.fillRect(19, 14, 10, 27, PAL.slateMid);
      c.fillRect(19, 14, 3, 27, PAL.stoneLight);
      c.fillRect(26, 14, 3, 27, PAL.slateDark);
      // 柱顶祥云帽
      c.fillEllipse(24, 14, 7, 2.5, PAL.stoneLight);
      c.fillEllipse(24, 15, 6, 2, PAL.slateMid);

      // 3. 青灰雕刻盘旋龙身（由下而上 S 形环绕石柱）
      const drawDragonSeg = (cx: number, cy: number, rx: number, ry: number) => {
        c.fillEllipse(cx, cy, rx, ry, PAL.slateDark);
        c.fillEllipse(cx - 0.8, cy - 0.8, rx * 0.78, ry * 0.78, PAL.slateLight);
        c.fillEllipse(cx - 1.2, cy - 1.2, rx * 0.45, ry * 0.45, PAL.iceDark);
      };
      // 龙尾绕后上攀
      drawDragonSeg(33, 38, 4.2, 2.8);
      drawDragonSeg(35, 34, 3.6, 2.6);
      // 前侧下盘弧
      drawDragonSeg(15, 36, 4.5, 3.0);
      drawDragonSeg(20, 34, 4.8, 3.0);
      drawDragonSeg(27, 32, 5.0, 3.0);
      drawDragonSeg(33, 29, 4.5, 2.8);
      // 中段脊背反绕至左上
      drawDragonSeg(30, 25, 4.2, 2.6);
      drawDragonSeg(22, 23, 4.8, 2.8);
      drawDragonSeg(15, 21, 4.4, 2.8);
      drawDragonSeg(15, 16, 4.0, 2.8);
      // 雕刻背鳍棘刺与石鳞高光
      for (const [fx, fy] of [[12, 34], [24, 30], [36, 27], [11, 20], [12, 14]] as const) {
        c.fillRect(fx, fy, 2, 2, PAL.gravelLight);
      }

      // 4. 昂首龙首、鹿角、龙须与发光青目 (x=17..32, y=5..17)
      // 龙角向左右上扬
      c.line(18, 8, 15, 3, PAL.stoneLight);
      c.line(16, 6, 13, 5, PAL.gravelLight);
      c.line(27, 8, 31, 3, PAL.stoneLight);
      c.line(29, 6, 33, 5, PAL.gravelLight);
      // 龙首颅骨与颌部
      c.fillEllipse(23, 11, 6.2, 4.5, PAL.slateMid);
      c.fillEllipse(22, 9.5, 5, 3.2, PAL.stoneLight);
      c.fillEllipse(26, 13, 4.2, 2.8, PAL.slateLight);
      c.fillRect(23, 14, 6, 2, PAL.slateDeep); // 张开的龙口
      // 龙须垂拂
      c.line(18, 13, 14, 17, PAL.gravelLight);
      c.line(30, 14, 34, 18, PAL.gravelLight);
      // 龙目点缀青光 (PAL.glowCyan) + 颌下灵珠
      c.fillRect(20, 10, 2, 2, PAL.glowCyan);
      c.set(20, 10, PAL.pureWhite);
      c.fillRect(25, 10, 2, 2, PAL.glowCyan);
      c.set(25, 10, PAL.pureWhite);
      c.fillCircle(28, 17, 2, PAL.glowCyan);
      c.set(27, 16, PAL.pureWhite);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "torii_corridor": {
      // 48×80 (w=3, h=3, overhang=2), collision=["X.X","X.X","X.X"]
      // 千本鸟居廊：由远及近 3 座递进透视的朱红鸟居 + 注连绳纸垂，中间整列 (x=16..31) 完全畅通！
      const drawToriiLayer = (
        lx: number,
        rx: number,
        topY: number,
        baseY: number,
        pw: number,
        cMain: RGBA,
        cHi: RGBA,
        cShade: RGBA,
        withShimenawa: boolean,
      ) => {
        // 柱脚阴影与黑石台座
        c.groundShadow(lx + pw / 2, baseY + 1, pw * 0.9, 2);
        c.groundShadow(rx + pw / 2, baseY + 1, pw * 0.9, 2);
        for (const px of [lx, rx]) {
          c.fillRect(px, topY + 4, pw, baseY - topY - 4, cMain);
          c.fillRect(px, topY + 4, Math.max(1, pw - 3), baseY - topY - 4, cHi);
          c.fillRect(px + pw - 1, topY + 4, 1, baseY - topY - 4, cShade);
          // 龟腹石座
          c.fillRect(px - 1, baseY - 5, pw + 2, 5, PAL.slateDark);
          c.fillRect(px - 1, baseY - 5, pw + 2, 1, PAL.slateLight);
          c.fillRect(px - 1, baseY, pw + 2, 2, PAL.slateDeep);
        }
        // 贯（下横梁）
        const nukiY = topY + 10;
        const beamL = Math.max(1, lx - 3);
        const beamR = Math.min(46, rx + pw + 2);
        c.fillRect(beamL, nukiY, beamR - beamL + 1, 3, cMain);
        c.fillRect(beamL, nukiY, beamR - beamL + 1, 1, cHi);
        c.fillRect(beamL, nukiY + 2, beamR - beamL + 1, 1, cShade);

        // 笠木与岛木（上横梁，两端微翘）
        const capL = Math.max(1, lx - 4);
        const capR = Math.min(46, rx + pw + 3);
        for (let x = capL; x <= capR; x++) {
          const edge = Math.min(x - capL, capR - x);
          const lift = edge < 4 ? (4 - edge) >> 1 : 0;
          const ty = topY + 1 - lift;
          c.fillRect(x, ty, 1, 2, PAL.slateDeep);
          c.set(x, ty, PAL.slateLight);
          c.fillRect(x, ty + 2, 1, 3, cMain);
          c.set(x, ty + 4, cShade);
        }

        // 中央神额
        c.fillRect(21, topY + 5, 6, 6, PAL.slateDeep);
        c.strokeRect(21, topY + 5, 6, 6, PAL.goldLight);
        c.line(23, topY + 7, 24, topY + 9, PAL.goldLight);

        if (withShimenawa) {
          drawShimenawa(c, lx + pw, rx - 1, nukiY + 3, [16, 23, 31]);
        }
      };

      // 第 1 座（最远，row 0，y=32..47）
      drawToriiLayer(10, 34, 4, 44, 4, PAL.vermilionDark, PAL.vermilionMid, PAL.vermilionDeep, false);
      // 第 2 座（中段，row 1，y=48..63）
      drawToriiLayer(7, 36, 19, 60, 5, PAL.vermilionMid, PAL.vermilionLight, PAL.vermilionDark, true);
      // 第 3 座（最近，row 2，y=64..79）
      drawToriiLayer(5, 38, 35, 76, 5, PAL.vermilionMid, PAL.vermilionLight, PAL.vermilionDark, true);

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "bamboo_arch": {
      // 64×64 (w=4, h=2, overhang=2), collision=["X..X","X..X"]
      // 竹林灯火牌坊：深绿竹木牌坊 + 顶梁金色满月圆徽 + 两侧垂挂暖黄纸灯笼，中间两格 (x=16..47) 畅通！
      c.groundShadow(8, 59, 6.5, 3);
      c.groundShadow(55, 59, 6.5, 3);

      // 1. 后侧辅助竹柱与侧面竹编格栅（纵深落在 col 0 与 col 3 的上排 y=32..47）
      for (const [bx, fx] of [[4, 9], [57, 51]] as const) {
        // 后立柱
        c.fillRect(bx, 18, 3, 29, PAL.pineDark);
        c.line(bx, 18, bx, 46, PAL.pineMid);
        for (let ny = 24; ny <= 42; ny += 6) {
          c.fillRect(bx, ny, 3, 1, PAL.mossLight);
        }
        c.fillRect(bx - 1, 45, 5, 3, PAL.stoneDark);
        // 侧边竹栏连接前后柱
        const sx = Math.min(bx, fx);
        c.fillRect(sx, 36, 8, 2, PAL.pineMid);
        c.fillRect(sx, 43, 8, 2, PAL.pineMid);
        c.fillRect(sx, 50, 8, 2, PAL.pineDark);
      }

      // 2. 前排左右主竹木牌坊立柱 (x=8..13, x=50..55, y=14..59)
      for (const px of [8, 50]) {
        c.fillRect(px, 14, 6, 45, PAL.pineMid);
        c.fillRect(px, 14, 2, 45, PAL.pineLight);
        c.fillRect(px + 5, 14, 1, 45, PAL.pineDark);
        // 清晰竹节环纹
        for (let ny = 20; ny < 55; ny += 7) {
          c.fillRect(px, ny, 6, 1, PAL.grassLight);
          c.fillRect(px, ny + 1, 6, 1, PAL.pineDark);
        }
        // 金色绑带与青石基座
        c.fillRect(px, 21, 6, 2, PAL.goldMid);
        c.fillRect(px - 1, 55, 8, 5, PAL.stoneMid);
        c.fillRect(px - 1, 55, 8, 1, PAL.stoneLight);
        c.fillRect(px - 2, 59, 10, 2, PAL.stoneDark);
      }

      // 柱旁点缀翠绿竹叶簇
      for (const [lx, dir] of [[4, -1], [59, 1]] as const) {
        c.line(lx, 24, lx + dir * 3, 21, PAL.grassLight);
        c.line(lx, 26, lx + dir * 3, 25, PAL.grassMid);
        c.line(lx, 30, lx + dir * 2, 28, PAL.grassLight);
      }

      // 3. 牌坊横梁与弧形深绿竹瓦飞檐顶 (y=5..22)
      // 下横梁（额枋）
      c.fillRect(3, 18, 58, 4, PAL.pineMid);
      c.fillRect(3, 18, 58, 1, PAL.mossLight);
      c.fillRect(3, 21, 58, 1, PAL.pineDark);
      c.fillRect(14, 19, 36, 2, PAL.woodDark);
      c.fillRect(16, 19, 32, 1, PAL.woodLight);

      // 牌坊上檐竹瓦顶（两端微翘）
      for (let x = 2; x <= 61; x++) {
        const edge = Math.min(x - 2, 61 - x);
        const lift = edge < 7 ? Math.floor((7 - edge) / 2) : 0;
        const ty = 10 - lift;
        c.fillRect(x, ty, 1, 6, PAL.pineDark);
        c.set(x, ty, PAL.mossLight);
        if (x % 3 === 0) c.fillRect(x, ty + 1, 1, 4, PAL.pineMid);
        c.set(x, ty + 5, PAL.woodDeep);
      }
      // 屋脊深绿压条与金饰端头
      c.fillRect(10, 8, 44, 2, PAL.pineLight);
      c.fillRect(2, 7, 2, 2, PAL.goldLight);
      c.fillRect(60, 7, 2, 2, PAL.goldLight);

      // 4. 顶梁中央金色满月圆徽 (中心 32, 10，永远亭月纹意象)
      c.fillCircle(32, 10, 6.2, PAL.slateDeep);
      c.fillCircle(32, 10, 5.2, PAL.goldMid);
      c.fillCircle(31.5, 9.5, 4.4, PAL.goldLight);
      c.fillCircle(30.5, 8.5, 2.0, PAL.pureWhite);
      // 圆徽底部云纹托座
      c.fillRect(24, 15, 16, 2, PAL.goldDark);
      c.fillRect(26, 14, 12, 1, PAL.goldLight);

      // 5. 两侧垂挂暖黄纸灯笼（高悬于通道上方两侧 x=18, x=45, y=22..33，不挡中央行走）
      for (const lx of [18, 45]) {
        c.line(lx, 21, lx, 24, PAL.woodDeep);
        c.fillEllipse(lx, 28, 3.0, 4.0, PAL.mapleMid);
        c.fillEllipse(lx, 28, 2.2, 3.2, PAL.goldLight);
        c.fillEllipse(lx - 0.5, 27.5, 1.2, 1.8, PAL.pureWhite);
        c.fillRect(lx - 2, 24, 5, 1, PAL.slateDeep);
        c.fillRect(lx - 2, 32, 5, 1, PAL.slateDeep);
        c.line(lx, 33, lx, 35, PAL.vermilionLight);
      }

      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "ice_shrine_crystal": {
      // 48×48 (w=3, h=2, overhang=1), collision=["...",".X."]
      // 妖精冰晶阵：正中底座 col 1,row 1 (x=16..31, y=32..47) 为巨大多棱冰晶簇，四周为可通行的半透明冰晶雪阵光纹！
      const frostRing = rgba(PAL.iceLight[0], PAL.iceLight[1], PAL.iceLight[2], 195);
      const frostMid = rgba(PAL.iceMid[0], PAL.iceMid[1], PAL.iceMid[2], 175);
      const frostGlow = rgba(PAL.glowCyan[0], PAL.glowCyan[1], PAL.glowCyan[2], 205);
      const frostWhite = rgba(PAL.pureWhite[0], PAL.pureWhite[1], PAL.pureWhite[2], 205);

      // 1. 地面可通行冰晶雪阵光纹（alpha < 220，不参与硬黑描边，清晰可读为平面法阵）
      const cx = 24;
      const cy = 37;
      for (let a = 0; a < 72; a++) {
        const rad = (a / 72) * Math.PI * 2;
        const ox = Math.round(cx + Math.cos(rad) * 20);
        const oy = Math.round(cy + Math.sin(rad) * 8);
        c.set(ox, oy, a % 2 === 0 ? frostRing : frostMid);
        const ix = Math.round(cx + Math.cos(rad) * 14);
        const iy = Math.round(cy + Math.sin(rad) * 5.5);
        c.set(ix, iy, frostGlow);
      }
      // 六芒雪花阵射线（向四周 6 个方向延伸至外环）
      for (let k = 0; k < 6; k++) {
        const rad = (k / 6) * Math.PI * 2;
        const tx = Math.round(cx + Math.cos(rad) * 20);
        const ty = Math.round(cy + Math.sin(rad) * 8);
        c.line(cx, cy, tx, ty, frostMid);
        c.fillCircle(tx, ty, 1.1, frostGlow);
        c.set(tx, ty, frostWhite);
      }
      // 中央底座接地阴影（严格落在 col 1, row 1）
      c.groundShadow(24, 41, 9, 3.2);

      // 2. 左侧斜向棱面冰晶柱 (x=15..22, y=22..41)
      for (let dy = 0; dy < 19; dy++) {
        const px = 16 + Math.floor(dy * 0.25);
        const py = 22 + dy;
        const w = dy < 4 ? dy + 1 : 5;
        for (let dx = 0; dx < w; dx++) {
          let col: RGBA = PAL.iceMid;
          if (dx === 0) col = PAL.pureWhite;
          else if (dx === 1) col = PAL.iceLight;
          else if (dx >= w - 1) col = PAL.iceDark;
          c.set(px + dx, py, col);
        }
      }

      // 3. 右侧斜向棱面冰晶柱 (x=26..33, y=24..41)
      for (let dy = 0; dy < 17; dy++) {
        const px = 32 - Math.floor(dy * 0.28);
        const py = 24 + dy;
        const w = dy < 4 ? dy + 1 : 5;
        for (let dx = 0; dx < w; dx++) {
          let col: RGBA = PAL.iceMid;
          if (dx === 0) col = PAL.iceLight;
          else if (dx >= w - 2) col = PAL.iceDark;
          c.set(px - dx, py, col);
        }
      }

      // 4. 中央高耸多棱主冰柱 (x=19..28, y=4..42)
      for (let dy = 0; dy < 38; dy++) {
        const py = 4 + dy;
        const hw = dy < 9 ? Math.max(0, Math.floor(dy * 0.58)) : dy > 33 ? Math.max(2, 5 - (dy - 33)) : 5;
        for (let dx = -hw; dx <= hw; dx++) {
          let col: RGBA = PAL.iceMid;
          if (dx <= -hw + 1) col = PAL.pureWhite;
          else if (dx < 0) col = PAL.iceLight;
          else if (dx === 0) col = dy % 5 === 0 ? PAL.pureWhite : PAL.iceLight;
          else if (dx >= hw - 1) col = PAL.iceDark;
          else col = PAL.iceMid;
          c.set(24 + dx, py, col);
        }
      }
      // 主冰柱内部半透明折射斜纹与青光微闪
      c.line(21, 13, 26, 18, PAL.pureWhite);
      c.line(21, 22, 27, 28, PAL.iceLight);
      c.line(20, 31, 25, 36, PAL.glowCyan);
      c.set(23, 9, PAL.pureWhite);
      c.set(24, 5, PAL.pureWhite);

      // 5. 前方低矮冰晶底座碎片（锁死中心 .X. 锚点感）
      c.fillRect(20, 38, 3, 5, PAL.iceLight);
      c.line(20, 38, 20, 42, PAL.pureWhite);
      c.fillRect(25, 39, 3, 4, PAL.iceDark);
      c.line(25, 39, 25, 42, PAL.iceMid);

      // 6. 对实心冰晶主体描边（自动跳过半透明雪阵光纹）
      c.applyOutline(PAL.outline, true);

      // 7. 冰柱周围飘浮的微小冰霜星辉
      for (const [sx, sy] of [[13, 15], [35, 13], [16, 8], [32, 20]] as const) {
        c.set(sx, sy, frostWhite);
        c.set(sx - 1, sy, frostGlow);
        c.set(sx + 1, sy, frostGlow);
        c.set(sx, sy - 1, frostGlow);
        c.set(sx, sy + 1, frostGlow);
      }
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
