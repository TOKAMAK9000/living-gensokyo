/**
 * 预览图生成器：
 * 1. public/assets/preview.png —— 3x 放大总览图（Contact Sheet）
 * 2. public/assets/preview_scene.png —— 3x 放大 24×16 格幻想乡神社微缩场景图
 */

import { PREFABS } from "../../shared/catalog/prefabs";
import { TILES } from "../../shared/catalog/tiles";
import { hash2d, PixelCanvas } from "./canvas";
import { PAL } from "./palette";
import type { GeneratedPrefab } from "./prefabs";
import { ICON_NAMES } from "./sprites";
import type { GeneratedTile } from "./tiles";

/** 生成 3 倍放大的全资源总览图 (preview.png) */
export function buildContactSheet(
  tiles: Map<string, GeneratedTile>,
  prefabs: Map<string, GeneratedPrefab>,
  reimuSheet: PixelCanvas,
  marisaSheet: PixelCanvas,
  iconsSheet: PixelCanvas,
): PixelCanvas {
  // 先在 1x 画布上排版，最后整体 3x 无损放大（动态计算高度以容纳全部预制件）
  const W = 360;
  const groundTiles = TILES.filter((t) => t.layer === "ground");
  const overlayTiles = TILES.filter((t) => t.layer === "overlay");

  // 预计算布局高度
  let calcGx = 6;
  let calcGy = 24;
  for (let i = 0; i < groundTiles.length; i++) {
    calcGx += 38;
    if (calcGx + 34 > W) {
      calcGx = 6;
      calcGy += 43;
    }
  }
  let calcOy = calcGy + 48 + 8;
  let calcOx = 6;
  let calcOverlayRowH = 16;
  for (const def of overlayTiles) {
    const h = def.tall ? 32 : 16;
    if (calcOx + 34 > W) {
      calcOx = 6;
      calcOy += calcOverlayRowH + 10;
      calcOverlayRowH = 16;
    }
    if (h > calcOverlayRowH) calcOverlayRowH = h;
    calcOx += 36;
  }
  const calcCharY = calcOy + calcOverlayRowH + 22;
  const charBottomY = calcCharY + reimuSheet.height + 12 + marisaSheet.height + 6;
  let calcPy = calcOy + calcOverlayRowH + 14 + 8;
  let calcPx = 6;
  let calcPRowH = 0;
  for (const def of PREFABS) {
    const gen = prefabs.get(def.id)!;
    const cw = gen.canvas.width;
    const ch = gen.canvas.height;
    const rowLimit = calcPy < charBottomY ? 272 : W - 6;
    if (calcPx + cw + 5 > rowLimit) {
      calcPx = 6;
      calcPy += calcPRowH + 5;
      calcPRowH = 0;
    }
    if (ch > calcPRowH) calcPRowH = ch;
    calcPx += cw + 5;
  }
  const H = Math.max(calcPy + calcPRowH + 10, charBottomY) + 28;
  const base = new PixelCanvas(W, H);
  base.fill(PAL.slateDeep);

  // 顶部标题栏
  base.fillRect(0, 0, W, 12, PAL.caveDeep);
  base.drawMiniText(6, 4, "GENSOKYO FORGE ASSET SHEET (16PX BASE)", PAL.goldLight, 1);

  // ─── 1. GROUND TILES (无缝 2x2 拼贴展示) ───
  base.drawMiniText(6, 16, `GROUND TILES (${groundTiles.length}):`, PAL.sakuraLight, 1);
  let gx = 6;
  let gy = 24;
  for (const def of groundTiles) {
    const gen = tiles.get(def.id)!;
    // 画一个 2x2 拼贴块 (32x32) 检验四方连续无缝效果（同一时刻使用相同动画帧 f=0）
    for (let ty = 0; ty < 2; ty++) {
      for (let tx = 0; tx < 2; tx++) {
        const vIdx = (tx + ty) % gen.variants.length;
        base.blit(gen.variants[vIdx][0], gx + tx * 16, gy + ty * 16);
      }
    }
    base.drawMiniText(gx, gy + 34, def.id.slice(0, 8), PAL.gravelLight, 1);
    gx += 38;
    if (gx + 34 > W) {
      gx = 6;
      gy += 43;
    }
  }

  // ─── 2. OVERLAY TILES ───
  let oy = gy + 48;
  base.drawMiniText(6, oy, `OVERLAY TILES (${overlayTiles.length}):`, PAL.sakuraLight, 1);
  oy += 8;
  let ox = 6;
  let rowMaxH = 16;
  for (const def of overlayTiles) {
    const gen = tiles.get(def.id)!;
    const h = def.tall ? 32 : 16;
    if (ox + 34 > W) {
      ox = 6;
      oy += rowMaxH + 10;
      rowMaxH = 16;
    }
    if (h > rowMaxH) rowMaxH = h;
    // 草地背景衬托 overlay
    const grassBg = tiles.get("grass")!.variants[0][0];
    base.blit(grassBg, ox, oy + (h - 16));
    base.blit(gen.variants[0][0], ox, oy);
    if (gen.variants.length > 1) {
      base.blit(grassBg, ox + 16, oy + (h - 16));
      base.blit(gen.variants[1][0], ox + 16, oy);
    }
    base.drawMiniText(ox, oy + h + 2, def.id.slice(0, 7), PAL.gravelLight, 1);
    ox += 36;
  }

  // ─── 3. PREFABS + CHARACTERS (2) + UI ICONS (11) ───
  let py = oy + rowMaxH + 14;
  base.drawMiniText(6, py, `PREFABS (${PREFABS.length}) / CHARS (REIMU & MARISA) / UI ICONS:`, PAL.sakuraLight, 1);
  py += 8;
  let px = 6;
  let pRowH = 0;
  for (const def of PREFABS) {
    const gen = prefabs.get(def.id)!;
    const cw = gen.canvas.width;
    const ch = gen.canvas.height;
    const rowLimit = py < charBottomY ? 272 : W - 6;
    if (px + cw + 5 > rowLimit) {
      px = 6;
      py += pRowH + 5;
      pRowH = 0;
    }
    base.fillRect(px - 1, py - 1, cw + 2, ch + 2, PAL.grassDark);
    base.blit(gen.canvas, px, py);
    if (ch > pRowH) pRowH = ch;
    px += cw + 5;
  }

  // 右侧展示灵梦与魔理沙 4x4 行走图 + UI 图标
  const charX = 280;
  const charY = oy + rowMaxH + 22;
  base.drawMiniText(charX, charY - 7, "REIMU", PAL.vermilionLight, 1);
  base.fillRect(charX - 1, charY - 1, reimuSheet.width + 2, reimuSheet.height + 2, PAL.caveMid);
  base.blit(reimuSheet, charX, charY);

  const marisaY = charY + reimuSheet.height + 12;
  base.drawMiniText(charX, marisaY - 7, "MARISA", PAL.goldLight, 1);
  base.fillRect(charX - 1, marisaY - 1, marisaSheet.width + 2, marisaSheet.height + 2, PAL.caveMid);
  base.blit(marisaSheet, charX, marisaY);

  // 底部 UI 图标栏
  const iconY = H - 22;
  base.drawMiniText(6, iconY + 5, "ICONS:", PAL.goldLight, 1);
  for (let i = 0; i < ICON_NAMES.length; i++) {
    const ix = 38 + i * 20;
    base.fillRect(ix - 1, iconY - 1, 18, 18, PAL.caveMid);
    const single = iconsSheet.crop(i * 16, 0, 16, 16);
    base.blit(single, ix, iconY);
  }

  // 整体放大 3 倍输出
  const scaled = new PixelCanvas(W * 3, H * 3);
  scaled.blitScaled(base, 0, 0, 3, true);
  return scaled;
}

/**
 * 生成 24×16 格的示例场景 (preview_scene.png)，放大 3 倍 (1152×768)
 *
 * 场景构成：
 * - 上半部：博丽神社高台境内（白砂利、神社拜殿、赛钱箱、石灯笼、神木、樱树、红枫、岩壁高台与石阶）
 * - 中部：参道鸟居、石板路与土路分支、左侧林间魔法使小屋与市集摊位、水井、灯笼架
 * - 右下：清澈小池塘（深水、浅水、木桥、睡莲、芦苇）与竹林花丛
 * - 角色：灵梦在神社赛钱箱旁，魔理沙在参道石阶前
 */
export function buildPreviewScene(
  tiles: Map<string, GeneratedTile>,
  prefabs: Map<string, GeneratedPrefab>,
  reimuSheet: PixelCanvas,
  marisaSheet: PixelCanvas,
): PixelCanvas {
  const MAP_W = 24;
  const MAP_H = 16;
  const scene = new PixelCanvas(MAP_W * 16, MAP_H * 16);

  // 24x16 地面层布局
  const groundGrid: string[][] = Array.from({ length: MAP_H }, () =>
    Array.from({ length: MAP_W }, () => "grass"),
  );

  // 1. 森林深草与落樱草地、野花草甸
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      if (x <= 4 || x >= 20) groundGrid[y][x] = "grass_lush";
      else if (y <= 5 && x >= 5 && x <= 8) groundGrid[y][x] = "grass_sakura";
      else if (y >= 11 && x >= 3 && x <= 8) groundGrid[y][x] = "meadow";
    }
  }

  // 2. 神社境内白砂利广场 (x=8..16, y=1..5)
  for (let y = 1; y <= 5; y++) {
    for (let x = 8; x <= 16; x++) {
      groundGrid[y][x] = "gravel";
    }
  }

  // 3. 横向岩壁高差 (y=6) + 中间 3 格石阶开口 (x=11..13)
  for (let x = 0; x < MAP_W; x++) {
    if (x < 11 || x > 13) {
      groundGrid[6][x] = "cliff";
    } else {
      groundGrid[6][x] = "path_stone";
      groundGrid[7][x] = "path_stone";
    }
  }

  // 4. 参道石板路 (x=11..13, y=5..15) 与横向林间土路 (y=10)
  for (let y = 4; y < MAP_H; y++) {
    groundGrid[y][12] = "path_stone";
    if (y >= 5 && y <= 12) {
      groundGrid[y][11] = "path_stone";
      groundGrid[y][13] = "path_stone";
    }
  }
  for (let x = 4; x <= 19; x++) {
    if (groundGrid[10][x] !== "path_stone") {
      groundGrid[10][x] = "dirt";
    }
  }

  // 5. 右下角小池塘 (x=16..22, y=9..14) + 木桥跨越 (x=18..19, y=10)
  for (let y = 9; y <= 14; y++) {
    for (let x = 16; x <= 22; x++) {
      const dist = Math.hypot(x - 19, (y - 11.5) * 1.2);
      if (dist < 1.8) groundGrid[y][x] = "water_deep";
      else if (dist < 3.2) groundGrid[y][x] = "water_shallow";
      else if (dist < 3.8 && y >= 11) groundGrid[y][x] = "sand";
    }
  }
  groundGrid[10][17] = "bridge_wood";
  groundGrid[10][18] = "bridge_wood";
  groundGrid[10][19] = "bridge_wood";

  // 渲染全部地面格（按坐标哈希挑选变体，同一时刻使用相同动画帧 f=0，模拟引擎真实表现）
  for (let y = 0; y < MAP_H; y++) {
    for (let x = 0; x < MAP_W; x++) {
      const id = groundGrid[y][x];
      const gen = tiles.get(id)!;
      const vIdx = Math.floor(hash2d(x, y, 77) * gen.variants.length);
      scene.blit(gen.variants[vIdx][0], x * 16, y * 16);
    }
  }

  // 收集所有需要按底边 Y 排序绘制的物件（overlay + prefab + 角色）
  interface Drawable {
    sortY: number;
    draw: () => void;
  }
  const drawables: Drawable[] = [];

  const placeOverlay = (id: string, gx: number, gy: number, variant = 0) => {
    const gen = tiles.get(id)!;
    const v = gen.variants[variant % gen.variants.length][0];
    const topY = (gy + 1) * 16 - v.height;
    drawables.push({
      sortY: (gy + 1) * 16,
      draw: () => scene.blit(v, gx * 16, topY),
    });
  };

  const placePrefab = (id: string, gx: number, gy: number) => {
    const gen = prefabs.get(id)!;
    const bottomY = (gy + gen.def.h) * 16;
    const topY = bottomY - gen.canvas.height;
    drawables.push({
      sortY: bottomY,
      draw: () => scene.blit(gen.canvas, gx * 16, topY),
    });
  };

  // 放置预制件（建筑与地标）
  placePrefab("shrine_hall", 9, 1);      // 神社拜殿 (w=6,h=3, x=9..14, y=1..3, 入口在 x=11..12,y=3)
  placePrefab("offering_box", 11, 4);    // 赛钱箱在拜殿正前方 (x=11..12)
  placePrefab("big_tree", 16, 2);        // 神社右侧神木
  placePrefab("stone_stairs", 11, 6);    // 穿越 y=6 岩壁的石阶 (w=3,h=2)
  placePrefab("torii", 10, 9);           // 参道鸟居 (w=4,h=1, 中间 x=11..12 可通行)
  placePrefab("house_small", 4, 7);      // 林间小屋 (w=3,h=2, 门在 x=5,y=8)
  placePrefab("well", 8, 8);             // 水井
  placePrefab("market_stall", 7, 11);    // 参道旁茶屋摊位
  placePrefab("pagoda_lantern", 10, 11); // 祭典灯笼架
  placePrefab("boulder", 2, 4);          // 山石巨岩

  // 放置树木、石灯笼、花草与池塘植物
  placeOverlay("stone_lantern", 9, 4, 0);
  placeOverlay("stone_lantern", 15, 4, 1);
  placeOverlay("stone_lantern", 10, 8, 0);
  placeOverlay("stone_lantern", 14, 8, 1);

  // 樱花林与红枫林、松树、阔叶树、竹林
  placeOverlay("tree_sakura", 6, 2, 0);
  placeOverlay("tree_sakura", 7, 4, 1);
  placeOverlay("tree_sakura", 18, 2, 0);
  placeOverlay("tree_maple", 4, 2, 0);
  placeOverlay("tree_maple", 19, 4, 1);
  placeOverlay("tree_pine", 1, 1, 0);
  placeOverlay("tree_pine", 2, 2, 1);
  placeOverlay("tree_pine", 21, 1, 0);
  placeOverlay("tree_pine", 22, 3, 1);
  placeOverlay("tree_oak", 1, 8, 0);
  placeOverlay("tree_oak", 2, 11, 1);
  placeOverlay("tree_oak", 1, 14, 2);
  placeOverlay("bamboo", 21, 7, 0);
  placeOverlay("bamboo", 22, 8, 1);
  placeOverlay("bamboo", 22, 13, 0);

  // 灌木、花丛、蘑菇、荷叶、芦苇、地藏像、告示牌
  placeOverlay("jizo", 9, 9, 0);
  placeOverlay("sign", 14, 11, 0);
  placeOverlay("barrel", 7, 8, 0);
  placeOverlay("crate", 3, 8, 0);
  placeOverlay("bush", 3, 12, 1);
  placeOverlay("bush", 15, 7, 0);
  placeOverlay("flowers_red", 5, 12, 0);
  placeOverlay("flowers_yellow", 6, 13, 1);
  placeOverlay("flowers_white", 8, 5, 0);
  placeOverlay("flowers_blue", 15, 13, 0);
  placeOverlay("mushroom_red", 2, 10, 0);
  placeOverlay("mushroom_glow", 2, 13, 0);
  placeOverlay("lily_pad", 18, 12, 1);
  placeOverlay("lily_pad", 20, 11, 0);
  placeOverlay("reeds", 16, 12, 0);
  placeOverlay("reeds", 21, 13, 1);
  placeOverlay("pebbles", 12, 13, 0);
  placeOverlay("tall_grass", 4, 14, 0);
  placeOverlay("tall_grass", 9, 14, 1);

  // 放置灵梦与魔理沙
  const reimuDown = reimuSheet.crop(0, 0, 16, 24);
  const marisaUp = marisaSheet.crop(16, 24 * 3, 16, 24);
  drawables.push({
    sortY: 5 * 16,
    draw: () => scene.blit(reimuDown, 13 * 16, 5 * 16 - 24),
  });
  drawables.push({
    sortY: 11 * 16,
    draw: () => scene.blit(marisaUp, 12 * 16, 11 * 16 - 24),
  });

  // 按 Y 轴由远及近排序绘制
  drawables.sort((a, b) => a.sortY - b.sortY);
  for (const item of drawables) {
    item.draw();
  }

  // 放大 3 倍输出
  const scaled = new PixelCanvas(scene.width * 3, scene.height * 3);
  scaled.blitScaled(scene, 0, 0, 3, true);
  return scaled;
}
