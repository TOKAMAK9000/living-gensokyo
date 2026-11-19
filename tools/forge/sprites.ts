/**
 * 角色行走图（灵梦、魔理沙）与 UI 图标程序化生成器
 *
 * - 角色尺寸：单帧 16×24，4 行方向 (down, left, right, up) × 4 列帧 (站立、迈左脚、站立、迈右脚) = 64×96
 * - UI 图标：16×16 × 11 个 = 176×16
 */

import { PixelCanvas } from "./canvas";
import { PAL } from "./palette";

export const DIRECTIONS = ["down", "left", "right", "up"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const ICON_NAMES = [
  "heart",
  "star",
  "scroll",
  "bag",
  "gear",
  "map",
  "talisman",
  "coin",
  "key",
  "book",
  "yin_yang",
] as const;

/** 绘制博丽灵梦单帧 (16×24) */
function drawReimuFrame(dir: Direction, frameIdx: number): PixelCanvas {
  const c = new PixelCanvas(16, 24);
  // 0: 站立, 1: 迈左脚, 2: 站立, 3: 迈右脚
  const step = frameIdx === 1 ? -1 : frameIdx === 3 ? 1 : 0;
  const bob = step !== 0 ? 1 : 0;

  // 脚下接地半透明阴影
  c.groundShadow(8, 22, 5, 1.8);

  // 1. 背后的大红蝴蝶结耳翼（在头部最上方与两侧露出，极具辨识度）
  const bowY = 2 + bob;
  c.fillRect(2, bowY, 3, 4, PAL.vermilionMid);
  c.fillRect(2, bowY, 2, 2, PAL.vermilionLight);
  c.fillRect(11, bowY, 3, 4, PAL.vermilionMid);
  c.fillRect(11, bowY, 2, 2, PAL.vermilionLight);
  c.fillRect(6, bowY - 1, 4, 2, PAL.vermilionLight);

  // 2. 双腿与鞋袜 (y=19..22)
  const leftLegY = 19 + (step === -1 ? -1 : 0);
  const rightLegY = 19 + (step === 1 ? -1 : 0);
  if (dir === "left" || dir === "right") {
    const fShift = step * 1;
    c.fillRect(6 - fShift, 19, 2, 2, PAL.pureWhite);
    c.fillRect(6 - fShift, 21, 2, 1, PAL.vermilionDark);
    c.fillRect(8 + fShift, 19, 2, 2, PAL.gravelMid);
    c.fillRect(8 + fShift, 21, 2, 1, PAL.woodDeep);
  } else {
    c.fillRect(5, leftLegY, 2, 2, PAL.pureWhite);
    c.fillRect(5, leftLegY + 2, 2, 1, PAL.vermilionDark);
    c.fillRect(9, rightLegY, 2, 2, PAL.pureWhite);
    c.fillRect(9, rightLegY + 2, 2, 1, PAL.vermilionDark);
  }

  // 3. 巫女服上衣与红裙 (y=12..19)
  const bodyY = 12 + bob;
  // 红袴裙摆
  c.fillRect(4, bodyY + 3, 8, 4, PAL.vermilionMid);
  c.fillRect(4, bodyY + 3, 3, 3, PAL.vermilionLight);
  c.fillRect(9, bodyY + 3, 3, 3, PAL.vermilionDark);
  c.fillRect(4, bodyY + 6, 8, 1, PAL.pureWhite); // 裙摆白边
  // 红白上衣与白领、黄领结
  c.fillRect(5, bodyY, 6, 3, PAL.vermilionMid);
  if (dir === "down") {
    c.fillRect(6, bodyY, 4, 2, PAL.pureWhite);
    c.fillRect(7, bodyY + 1, 2, 2, PAL.goldLight);
  } else if (dir === "up") {
    c.fillRect(6, bodyY, 4, 2, PAL.pureWhite);
  } else if (dir === "left") {
    c.fillRect(5, bodyY, 3, 2, PAL.pureWhite);
    c.set(5, bodyY + 1, PAL.goldLight);
  } else {
    c.fillRect(8, bodyY, 3, 2, PAL.pureWhite);
    c.set(10, bodyY + 1, PAL.goldLight);
  }

  // 4. 标志性“分离的白袖”（露肩红束带 + 宽大白袖摆动）
  if (dir === "down" || dir === "up") {
    const lArmY = bodyY + (dir === "down" ? step : -step);
    const rArmY = bodyY + (dir === "down" ? -step : step);
    // 左白袖
    c.fillRect(2, lArmY + 1, 3, 4, PAL.pureWhite);
    c.fillRect(2, lArmY + 1, 3, 1, PAL.vermilionLight);
    c.set(3, lArmY + 5, PAL.skinLight);
    // 右白袖
    c.fillRect(11, rArmY + 1, 3, 4, PAL.gravelLight);
    c.fillRect(11, rArmY + 1, 3, 1, PAL.vermilionMid);
    c.set(12, rArmY + 5, PAL.skinShadow);
  } else {
    // 侧面大白袖前后摆动
    const armX = 6 + step;
    c.fillRect(armX, bodyY + 1, 4, 4, PAL.pureWhite);
    c.fillRect(armX, bodyY + 1, 4, 1, PAL.vermilionLight);
    c.set(armX + (dir === "left" ? 0 : 3), bodyY + 4, PAL.skinLight);
  }

  // 5. 头部、五官与黑发 (y=3..12)
  const headY = 3 + bob;
  c.fillRect(4, headY, 8, 9, PAL.hairBlack);
  c.fillRect(5, headY + 1, 4, 2, PAL.hairBlackHi); // 发顶高光

  if (dir === "down") {
    // 脸部肌肤
    c.fillRect(5, headY + 3, 6, 5, PAL.skinLight);
    c.fillRect(5, headY + 7, 6, 1, PAL.skinShadow);
    // 齐刘海与中分
    c.fillRect(5, headY + 2, 6, 2, PAL.hairBlack);
    c.set(7, headY + 3, PAL.skinLight);
    // 灵梦酒红/深棕大眼睛与腮红
    c.fillRect(5, headY + 5, 1, 2, PAL.vermilionDeep);
    c.fillRect(10, headY + 5, 1, 2, PAL.vermilionDeep);
    c.set(5, headY + 4, PAL.pureWhite);
    c.set(10, headY + 4, PAL.pureWhite);
    c.set(6, headY + 6, PAL.sakuraMid);
    c.set(9, headY + 6, PAL.sakuraMid);
    // 两侧白色发套鬓角（巫女束发）
    c.fillRect(3, headY + 5, 2, 5, PAL.pureWhite);
    c.set(3, headY + 6, PAL.vermilionMid);
    c.fillRect(11, headY + 5, 2, 5, PAL.gravelLight);
    c.set(12, headY + 6, PAL.vermilionMid);
  } else if (dir === "up") {
    // 背面完整黑发 + 超大红蝴蝶结
    c.fillRect(4, headY + 1, 8, 8, PAL.hairBlack);
    c.fillRect(5, headY + 1, 5, 2, PAL.hairBlackHi);
    c.fillRect(2, headY + 1, 12, 4, PAL.vermilionMid);
    c.fillRect(3, headY + 1, 4, 2, PAL.vermilionLight);
    c.fillRect(9, headY + 1, 4, 2, PAL.vermilionLight);
    c.fillRect(7, headY + 2, 2, 3, PAL.vermilionDark);
    c.line(5, headY + 5, 4, headY + 8, PAL.vermilionMid);
    c.line(10, headY + 5, 11, headY + 8, PAL.vermilionMid);
  } else if (dir === "left") {
    c.fillRect(4, headY + 3, 5, 5, PAL.skinLight);
    c.fillRect(4, headY + 7, 5, 1, PAL.skinShadow);
    c.fillRect(4, headY + 2, 6, 2, PAL.hairBlack);
    c.fillRect(8, headY + 2, 4, 7, PAL.hairBlack);
    // 侧脸左眼
    c.fillRect(5, headY + 5, 1, 2, PAL.vermilionDeep);
    c.set(6, headY + 6, PAL.sakuraMid);
    // 侧面发套与后脑蝴蝶结
    c.fillRect(7, headY + 6, 2, 4, PAL.pureWhite);
    c.set(7, headY + 7, PAL.vermilionMid);
    c.fillRect(11, headY + 1, 3, 5, PAL.vermilionMid);
    c.fillRect(11, headY + 1, 2, 2, PAL.vermilionLight);
  } else {
    // right
    c.fillRect(7, headY + 3, 5, 5, PAL.skinLight);
    c.fillRect(7, headY + 7, 5, 1, PAL.skinShadow);
    c.fillRect(6, headY + 2, 6, 2, PAL.hairBlack);
    c.fillRect(4, headY + 2, 4, 7, PAL.hairBlack);
    // 侧脸右眼
    c.fillRect(10, headY + 5, 1, 2, PAL.vermilionDeep);
    c.set(9, headY + 6, PAL.sakuraMid);
    // 侧面发套与后脑蝴蝶结
    c.fillRect(7, headY + 6, 2, 4, PAL.pureWhite);
    c.set(8, headY + 7, PAL.vermilionMid);
    c.fillRect(2, headY + 1, 3, 5, PAL.vermilionMid);
    c.fillRect(3, headY + 1, 2, 2, PAL.vermilionLight);
  }

  c.applyOutline(PAL.outline, true, 0, 22);
  return c;
}

/** 绘制雾雨魔理沙单帧 (16×24) */
function drawMarisaFrame(dir: Direction, frameIdx: number): PixelCanvas {
  const c = new PixelCanvas(16, 24);
  const step = frameIdx === 1 ? -1 : frameIdx === 3 ? 1 : 0;
  const bob = step !== 0 ? 1 : 0;

  c.groundShadow(8, 22, 5, 1.8);

  // 1. 双腿与黑皮鞋 (y=19..22)
  const leftLegY = 19 + (step === -1 ? -1 : 0);
  const rightLegY = 19 + (step === 1 ? -1 : 0);
  if (dir === "left" || dir === "right") {
    const fShift = step * 1;
    c.fillRect(6 - fShift, 19, 2, 2, PAL.pureWhite);
    c.fillRect(6 - fShift, 21, 2, 1, PAL.slateDeep);
    c.fillRect(8 + fShift, 19, 2, 2, PAL.gravelMid);
    c.fillRect(8 + fShift, 21, 2, 1, PAL.slateDeep);
  } else {
    c.fillRect(5, leftLegY, 2, 2, PAL.pureWhite);
    c.fillRect(5, leftLegY + 2, 2, 1, PAL.slateDeep);
    c.fillRect(9, rightLegY, 2, 2, PAL.pureWhite);
    c.fillRect(9, rightLegY + 2, 2, 1, PAL.slateDeep);
  }

  // 2. 黑白围裙裙与白蓬蓬袖 (y=13..19)
  const bodyY = 13 + bob;
  c.fillRect(4, bodyY, 8, 6, PAL.slateDeep);
  c.fillRect(4, bodyY + 5, 8, 1, PAL.pureWhite); // 荷叶白裙边
  if (dir === "down") {
    // 胸前白衬衣 + 金扣 + 正面白围裙
    c.fillRect(6, bodyY, 4, 2, PAL.pureWhite);
    c.set(5, bodyY + 1, PAL.goldLight);
    c.set(10, bodyY + 1, PAL.goldLight);
    c.fillRect(5, bodyY + 2, 6, 4, PAL.pureWhite);
    c.fillRect(9, bodyY + 2, 2, 4, PAL.gravelLight);
  } else if (dir === "up") {
    // 背后白色大围裙蝴蝶结腰带
    c.fillRect(5, bodyY + 2, 6, 2, PAL.pureWhite);
    c.fillRect(7, bodyY + 2, 2, 3, PAL.gravelLight);
  } else if (dir === "left") {
    c.fillRect(4, bodyY + 2, 4, 4, PAL.pureWhite);
  } else {
    c.fillRect(8, bodyY + 2, 4, 4, PAL.pureWhite);
  }

  // 双手白泡泡袖
  if (dir === "down" || dir === "up") {
    const lArmY = bodyY + (dir === "down" ? step : -step);
    const rArmY = bodyY + (dir === "down" ? -step : step);
    c.fillRect(3, lArmY, 2, 3, PAL.pureWhite);
    c.set(3, lArmY + 3, PAL.skinLight);
    c.fillRect(11, rArmY, 2, 3, PAL.gravelLight);
    c.set(12, rArmY + 3, PAL.skinShadow);
  } else {
    const armX = 6 + step;
    c.fillRect(armX, bodyY, 3, 3, PAL.pureWhite);
    c.set(armX + (dir === "left" ? 0 : 2), bodyY + 3, PAL.skinLight);
  }

  // 3. 金发与脸部 (y=6..13)
  const headY = 6 + bob;
  // 金发垂落到肩膀两侧
  c.fillRect(3, headY + 2, 10, 6, PAL.goldMid);
  c.fillRect(4, headY + 2, 8, 5, PAL.goldLight);

  if (dir === "down") {
    c.fillRect(5, headY + 2, 6, 5, PAL.skinLight);
    c.fillRect(5, headY + 6, 6, 1, PAL.skinShadow);
    // 金色刘海与左侧麻花辫
    c.fillRect(4, headY + 2, 8, 1, PAL.goldLight);
    c.fillRect(3, headY + 4, 2, 5, PAL.goldLight);
    c.set(3, headY + 6, PAL.goldMid);
    c.fillRect(11, headY + 4, 2, 4, PAL.goldMid);
    // 魔理沙明亮琥珀金眼
    c.fillRect(5, headY + 4, 1, 2, PAL.woodDark);
    c.set(5, headY + 4, PAL.goldMid);
    c.fillRect(10, headY + 4, 1, 2, PAL.woodDark);
    c.set(10, headY + 4, PAL.goldMid);
    c.set(6, headY + 5, PAL.sakuraMid);
    c.set(9, headY + 5, PAL.sakuraMid);
  } else if (dir === "up") {
    // 背面金发波浪
    c.fillRect(3, headY + 2, 10, 6, PAL.goldLight);
    c.fillRect(4, headY + 6, 8, 2, PAL.goldMid);
    c.line(5, headY + 3, 5, headY + 7, PAL.goldMid);
    c.line(10, headY + 3, 10, headY + 7, PAL.goldMid);
  } else if (dir === "left") {
    c.fillRect(4, headY + 2, 5, 5, PAL.skinLight);
    c.fillRect(8, headY + 2, 5, 6, PAL.goldLight);
    c.fillRect(10, headY + 4, 3, 4, PAL.goldMid);
    c.fillRect(5, headY + 4, 1, 2, PAL.woodDark);
    c.set(6, headY + 5, PAL.sakuraMid);
  } else {
    c.fillRect(7, headY + 2, 5, 5, PAL.skinLight);
    c.fillRect(3, headY + 2, 5, 6, PAL.goldLight);
    c.fillRect(3, headY + 4, 3, 4, PAL.goldMid);
    c.fillRect(10, headY + 4, 1, 2, PAL.woodDark);
    c.set(9, headY + 5, PAL.sakuraMid);
  }

  // 4. 标志性宽檐黑色尖顶魔女帽 + 大白蝴蝶结 (y=1..8)
  const hatY = 1 + bob;
  // 尖顶（略向右折弯）
  c.fillRect(7, hatY, 3, 2, PAL.slateDeep);
  c.fillRect(9, hatY + 1, 2, 2, PAL.slateDeep);
  c.fillRect(5, hatY + 2, 6, 3, PAL.slateDeep);
  c.fillRect(6, hatY + 2, 2, 2, PAL.slateDark); // 帽冠高光
  // 宽大帽檐 (x=1..14)
  c.fillRect(1, hatY + 5, 14, 2, PAL.slateDeep);
  c.fillRect(2, hatY + 4, 12, 1, PAL.slateDark);
  c.fillRect(3, hatY + 4, 6, 1, PAL.slateLight);

  // 帽冠上的大白色蝴蝶结
  if (dir !== "up") {
    const bowX = dir === "left" ? 4 : dir === "right" ? 7 : 5;
    c.fillRect(bowX, hatY + 3, 6, 2, PAL.pureWhite);
    c.fillRect(bowX + 2, hatY + 3, 2, 2, PAL.gravelMid);
  } else {
    c.fillRect(5, hatY + 4, 6, 1, PAL.gravelLight);
  }

  c.applyOutline(PAL.outline, true, 0, 22);
  return c;
}

/** 生成 64×96 的角色行走图 */
export function generateCharacterSheet(charId: "reimu" | "marisa"): PixelCanvas {
  const sheet = new PixelCanvas(16 * 4, 24 * 4);
  for (let row = 0; row < DIRECTIONS.length; row++) {
    const dir = DIRECTIONS[row];
    for (let col = 0; col < 4; col++) {
      const frame = charId === "reimu" ? drawReimuFrame(dir, col) : drawMarisaFrame(dir, col);
      sheet.blit(frame, col * 16, row * 24);
    }
  }
  return sheet;
}

/** 绘制单个 16×16 UI 图标 */
function drawIcon(name: (typeof ICON_NAMES)[number]): PixelCanvas {
  const c = new PixelCanvas(16, 16);

  switch (name) {
    case "heart": {
      c.fillCircle(5.5, 6.5, 3, PAL.vermilionMid);
      c.fillCircle(10.5, 6.5, 3, PAL.vermilionMid);
      for (let y = 7; y <= 13; y++) {
        const hw = Math.max(0, 13 - y);
        c.fillRect(8 - hw, y, hw * 2 + 1, 1, y > 10 ? PAL.vermilionDark : PAL.vermilionMid);
      }
      c.fillRect(4, 5, 2, 2, PAL.vermilionLight);
      c.set(4, 5, PAL.pureWhite);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "star": {
      // 八卦炉风金星
      c.fillRect(7, 2, 2, 12, PAL.goldLight);
      c.fillRect(2, 7, 12, 2, PAL.goldLight);
      c.fillRect(4, 5, 8, 6, PAL.goldLight);
      c.fillRect(5, 4, 6, 8, PAL.goldLight);
      c.fillRect(8, 8, 4, 4, PAL.goldMid);
      c.fillRect(6, 5, 2, 2, PAL.pureWhite);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "scroll": {
      // 和风卷轴
      c.fillRect(4, 3, 8, 10, PAL.sandLight);
      c.fillRect(10, 3, 2, 10, PAL.sandMid);
      // 上下朱红轴头
      c.fillRect(2, 2, 12, 2, PAL.vermilionMid);
      c.fillRect(2, 12, 12, 2, PAL.vermilionMid);
      c.set(2, 2, PAL.goldLight);
      c.set(13, 2, PAL.goldLight);
      c.set(2, 12, PAL.goldLight);
      c.set(13, 12, PAL.goldLight);
      // 墨迹纹理
      c.line(6, 5, 9, 5, PAL.woodDeep);
      c.line(6, 7, 8, 7, PAL.woodDeep);
      c.line(6, 9, 9, 9, PAL.vermilionMid);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "bag": {
      // 行囊布袋
      c.fillEllipse(8, 10, 5, 4, PAL.woodLight);
      c.fillEllipse(6.5, 9, 3, 2.5, PAL.woodHighlight);
      c.fillRect(6, 4, 4, 2, PAL.woodMid);
      c.fillRect(5, 6, 6, 1, PAL.vermilionLight); // 束口红绳
      c.set(8, 7, PAL.goldLight);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "gear": {
      c.fillCircle(7.5, 7.5, 4.5, PAL.stoneMid);
      c.fillRect(6, 1, 4, 14, PAL.stoneMid);
      c.fillRect(1, 6, 14, 4, PAL.stoneMid);
      c.fillCircle(7, 7, 3.5, PAL.stoneLight);
      c.fillCircle(7.5, 7.5, 2, PAL.transparent);
      // 挖空中心孔
      c.fillRect(7, 7, 2, 2, PAL.transparent, true);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "map": {
      // 三折羊皮地图
      c.fillRect(2, 3, 4, 10, PAL.sandLight);
      c.fillRect(6, 4, 4, 10, PAL.sandMid);
      c.fillRect(10, 3, 4, 10, PAL.sandLight);
      // 路径与红叉标记
      c.line(3, 9, 8, 6, PAL.grassDark);
      c.line(8, 6, 12, 8, PAL.vermilionMid);
      c.set(12, 7, PAL.vermilionLight);
      c.set(11, 9, PAL.vermilionLight);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "talisman": {
      // 博丽御札（红白符纸）
      c.fillRect(4, 2, 8, 12, PAL.pureWhite);
      c.fillRect(10, 2, 2, 12, PAL.gravelMid);
      // 朱印符文
      c.fillRect(6, 3, 4, 2, PAL.vermilionMid);
      c.line(7, 6, 8, 11, PAL.vermilionMid);
      c.line(6, 8, 9, 8, PAL.vermilionLight);
      c.line(6, 11, 9, 11, PAL.vermilionDark);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "coin": {
      // 小判金货 / 赛钱铜钱
      c.fillCircle(7.5, 7.5, 5.5, PAL.goldMid);
      c.fillCircle(7, 7, 4.5, PAL.goldLight);
      c.set(5, 4, PAL.pureWhite);
      // 中央方孔
      c.fillRect(6, 6, 4, 4, PAL.goldDark);
      c.fillRect(7, 7, 2, 2, PAL.outline);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "key": {
      // 古铜/黄金钥匙
      c.fillCircle(5.5, 5.5, 3.2, PAL.goldLight);
      c.fillRect(5, 5, 2, 2, PAL.outline);
      c.line(8, 8, 13, 13, PAL.goldLight);
      c.line(7, 8, 12, 13, PAL.goldMid);
      c.line(11, 11, 9, 13, PAL.goldLight);
      c.line(13, 13, 11, 14, PAL.goldLight);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "book": {
      // 魔导书
      c.fillRect(3, 2, 10, 12, PAL.vermilionDark);
      c.fillRect(4, 2, 8, 11, PAL.vermilionMid);
      c.fillRect(3, 2, 2, 12, PAL.woodDeep);
      // 书页白边与封面金星徽章
      c.fillRect(4, 12, 8, 2, PAL.sandLight);
      c.fillRect(7, 5, 3, 3, PAL.goldLight);
      c.set(8, 6, PAL.pureWhite);
      c.applyOutline(PAL.outline, true);
      return c;
    }

    case "yin_yang": {
      // 博丽阴阳玉（红白太极）
      c.fillCircle(7.5, 7.5, 5.8, PAL.pureWhite);
      // 左半与上半朱红弧面
      for (let y = 2; y <= 13; y++) {
        for (let x = 2; x <= 13; x++) {
          const dx = x - 7.5;
          const dy = y - 7.5;
          if (dx * dx + dy * dy > 5.8 * 5.8) continue;
          const inTopSmall = (x - 7.5) ** 2 + (y - 5) ** 2 <= 2.6 ** 2;
          const inBotSmall = (x - 7.5) ** 2 + (y - 10) ** 2 <= 2.6 ** 2;
          let isRed = dx < 0;
          if (inTopSmall) isRed = true;
          if (inBotSmall) isRed = false;
          c.set(x, y, isRed ? PAL.vermilionMid : PAL.pureWhite);
        }
      }
      // 阴阳鱼眼
      c.fillRect(7, 4, 2, 2, PAL.pureWhite);
      c.fillRect(7, 10, 2, 2, PAL.vermilionMid);
      c.applyOutline(PAL.outline, true);
      return c;
    }
  }
}

/** 生成 176×16 的 UI 图标合集图 */
export function generateIconsSheet(): PixelCanvas {
  const sheet = new PixelCanvas(ICON_NAMES.length * 16, 16);
  for (let i = 0; i < ICON_NAMES.length; i++) {
    const icon = drawIcon(ICON_NAMES[i]);
    sheet.blit(icon, i * 16, 0);
  }
  return sheet;
}
