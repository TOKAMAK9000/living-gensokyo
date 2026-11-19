/**
 * 幻想乡像素美术统一调色板（约 52 色）
 *
 * 设计原则：
 * - 温暖和风色调，高饱和处克制，暗部偏暖紫/深褐，亮部偏暖黄/米白
 * - 光源统一来自左上方（Top-Left）
 * - 描边禁用纯黑（#000000），统一使用深紫褐 OUTLINE (#231926) 或深色同系色
 */

export type RGBA = readonly [number, number, number, number];

export function hex(h: string, a = 255): RGBA {
  const clean = h.replace(/^#/, "");
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, a] as const;
}

export function rgba(r: number, g: number, b: number, a = 255): RGBA {
  return [
    Math.max(0, Math.min(255, Math.round(r))),
    Math.max(0, Math.min(255, Math.round(g))),
    Math.max(0, Math.min(255, Math.round(b))),
    Math.max(0, Math.min(255, Math.round(a))),
  ] as const;
}

export function mix(c1: RGBA, c2: RGBA, t: number): RGBA {
  const u = 1 - t;
  return rgba(
    c1[0] * u + c2[0] * t,
    c1[1] * u + c2[1] * t,
    c1[2] * u + c2[2] * t,
    c1[3] * u + c2[3] * t,
  );
}

export const PAL = {
  transparent: [0, 0, 0, 0] as RGBA,

  // ─── 描边与阴影（非纯黑） ───
  outline: hex("#231926"),
  outlineSoft: hex("#38293b"),
  shadow: hex("#181020", 105),
  shadowDeep: hex("#181020", 150),

  // ─── 草地与植被绿（4 阶 + 苔藓/竹） ───
  grassDeep: hex("#2d5738"),
  grassDark: hex("#3e7346"),
  grassMid: hex("#569452"),
  grassLight: hex("#7ab861"),
  grassTip: hex("#a3d477"),
  mossDark: hex("#345e52"),
  mossMid: hex("#497d67"),
  mossLight: hex("#6ca17e"),
  pineDark: hex("#1f3d33"),
  pineMid: hex("#2d5945"),
  pineLight: hex("#447858"),

  // ─── 樱花与春色（3 阶） ───
  sakuraDark: hex("#c46487"),
  sakuraMid: hex("#e892ad"),
  sakuraLight: hex("#f7bfd0"),
  sakuraWhite: hex("#fff0f5"),

  // ─── 红叶与暖秋（4 阶） ───
  mapleDeep: hex("#7a222a"),
  mapleDark: hex("#ad342b"),
  mapleMid: hex("#d95832"),
  mapleLight: hex("#f28b3c"),
  goldLight: hex("#f7cf59"),
  goldMid: hex("#d9a334"),
  goldDark: hex("#9e6b20"),

  // ─── 神社朱红与红砖（4 阶） ───
  vermilionDeep: hex("#6e1f28"),
  vermilionDark: hex("#9e2b2b"),
  vermilionMid: hex("#cf4438"),
  vermilionLight: hex("#eb6b56"),

  // ─── 泥土、沙地与木材（6 阶） ───
  dirtDeep: hex("#473025"),
  dirtDark: hex("#634332"),
  dirtMid: hex("#855d44"),
  dirtLight: hex("#a67b5b"),
  sandDark: hex("#bfa06b"),
  sandMid: hex("#dbc088"),
  sandLight: hex("#f0dca8"),
  woodDeep: hex("#3d251e"),
  woodDark: hex("#593728"),
  woodMid: hex("#7d4f38"),
  woodLight: hex("#a36d4d"),
  woodHighlight: hex("#c7926b"),

  // ─── 岩石、石板、白砂利、屋瓦（6 阶） ───
  slateDeep: hex("#2a2936"),
  slateDark: hex("#3e3e4f"),
  slateMid: hex("#585a6e"),
  slateLight: hex("#7a7e94"),
  stoneDark: hex("#6e6d78"),
  stoneMid: hex("#92929e"),
  stoneLight: hex("#b8b8c4"),
  gravelMid: hex("#d5d4de"),
  gravelLight: hex("#ecebf2"),
  pureWhite: hex("#faf8fc"),

  // ─── 水面、冰面与雪（5 阶） ───
  waterAbyss: hex("#1d3159"),
  waterDeep: hex("#28497a"),
  waterMid: hex("#396fa3"),
  waterShallow: hex("#5296c7"),
  waterFoam: hex("#99d4eb"),
  iceDark: hex("#5b94bd"),
  iceMid: hex("#85c1e0"),
  iceLight: hex("#c2ebfa"),
  snowShadow: hex("#c7d4eb"),
  snowLight: hex("#f2f6fc"),

  // ─── 洞窟、紫水晶、蓝花与幻想紫（4 阶） ───
  caveDeep: hex("#282133"),
  caveMid: hex("#3d334d"),
  caveLight: hex("#56496b"),
  crystalDark: hex("#62368c"),
  crystalMid: hex("#8e52bf"),
  crystalLight: hex("#c388eb"),
  blueDark: hex("#325899"),
  blueMid: hex("#4f82cc"),
  blueLight: hex("#85b5f2"),
  glowCyan: hex("#6ef2e6"),

  // ─── 角色肤色与发色 ───
  skinShadow: hex("#d99b7e"),
  skinLight: hex("#fce0c8"),
  hairBlack: hex("#2c222e"),
  hairBlackHi: hex("#4a3a4f"),
} as const;

export const PALETTE_ENTRIES = Object.entries(PAL).filter(
  ([k]) => k !== "transparent" && k !== "shadow" && k !== "shadowDeep",
);
