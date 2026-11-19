/**
 * 地块目录 —— 语义层（与美术解耦）。
 *
 * 这里定义的是「游戏认识的地块」：id、图层、能否通行、默认字符等。
 * 美术（public/assets/atlas.png + manifest.json）只是这些 id 的一种“皮肤”，
 * 可以整包替换（16px → 32px、程序化 → 手绘），只要 manifest 覆盖同样的 id。
 *
 * ⚠️ 这个文件是 Agent 生成地图时的“词汇表”，修改后运行 `npm run gen:docs`
 *    以同步 seed/sdk/tiles.md。
 */

export type TileLayer = "ground" | "overlay";

export interface TileDef {
  id: string;
  name: string; // 中文名，给 Agent 和调试看
  layer: TileLayer;
  /** 默认 ASCII 字符（ground 与 overlay 两套字符互不重复） */
  char: string;
  passable: boolean;
  /** overlay 专用：16x32 的高物件（树、石灯笼），向上越过一格绘制并参与 Y 排序 */
  tall?: boolean;
  /** ground 专用：地形融合优先级，高优先级会向低优先级邻格“渗”出抖动边缘 */
  priority?: number;
  /** ground 专用：是否画成带立面的墙/崖（2.5D） */
  wall?: boolean;
  /** 动画帧数（水、熔岩），默认 1 */
  frames?: number;
  /** 视觉变体数，渲染时按坐标哈希挑选，避免重复感 */
  variants?: number;
  tags: string[];
}

const g = (
  id: string, name: string, char: string, passable: boolean, priority: number,
  tags: string[], extra: Partial<TileDef> = {},
): TileDef => ({ id, name, layer: "ground", char, passable, priority, tags, variants: 3, ...extra });

const o = (
  id: string, name: string, char: string, passable: boolean,
  tags: string[], extra: Partial<TileDef> = {},
): TileDef => ({ id, name, layer: "overlay", char, passable, tags, variants: 2, ...extra });

export const TILES: TileDef[] = [
  // ───────── ground ─────────
  g("grass", "草地", ",", true, 30, ["natural"]),
  g("grass_lush", "深色草丛地", ";", true, 31, ["natural", "forest"]),
  g("meadow", "野花草甸", "d", true, 29, ["natural"]),
  g("grass_sakura", "落樱草地", "k", true, 32, ["natural", "netherworld", "spring"]),
  g("moss", "苔藓地", "m", true, 33, ["natural", "magic_forest"]),
  g("dirt", "土路", ":", true, 20, ["path"]),
  g("gravel", "白砂利（神社碎石）", "g", true, 22, ["path", "shrine"]),
  g("path_stone", "石板路", "=", true, 24, ["path"]),
  g("stone_floor", "石砖广场", "_", true, 23, ["path", "urban"]),
  g("brick_floor", "红砖铺地", "b", true, 25, ["path", "mansion"]),
  g("wood_floor", "木地板/木平台", "w", true, 26, ["built"]),
  g("field", "农田", "f", true, 21, ["village"]),
  g("sand", "沙地", "s", true, 15, ["natural", "shore"]),
  g("mud", "泥沼", "%", true, 14, ["natural", "swamp"]),
  g("snow", "雪地", "*", true, 35, ["natural", "winter"]),
  g("ice", "冰面", "i", true, 12, ["natural", "winter"]),
  g("cave_floor", "洞窟地面", "c", true, 18, ["underground"]),
  g("water_shallow", "浅水（可涉水）", "~", true, 10, ["water"], { frames: 3 }),
  g("water_deep", "深水", "W", false, 5, ["water"], { frames: 3 }),
  g("lava", "熔岩", "L", false, 6, ["underground", "hazard"], { frames: 3 }),
  g("bridge_wood", "木桥", "H", true, 40, ["built", "bridge"], { variants: 1 }),
  g("cliff", "岩壁", "^", false, 50, ["natural", "mountain"], { wall: true }),
  g("wall_stone", "石墙", "#", false, 51, ["built"], { wall: true }),
  g("wall_brick_red", "红砖墙（红魔馆）", "R", false, 52, ["built", "mansion"], { wall: true }),
  g("wall_wood", "木墙/板壁", "|", false, 53, ["built", "village"], { wall: true }),

  // ───────── overlay ─────────
  o("flowers_red", "红花丛", "r", true, ["flora"]),
  o("flowers_yellow", "黄花丛", "y", true, ["flora"]),
  o("flowers_white", "白花丛", "e", true, ["flora"]),
  o("flowers_blue", "蓝花丛", "u", true, ["flora"]),
  o("tall_grass", "高草", "v", true, ["flora"]),
  o("reeds", "芦苇", "j", true, ["flora", "shore"]),
  o("lily_pad", "睡莲叶（放在水上）", "l", true, ["flora", "water"]),
  o("pebbles", "碎石子", "p", true, ["rock"]),
  o("mushroom_red", "红蘑菇", "M", true, ["flora", "magic_forest"]),
  o("mushroom_glow", "发光蘑菇", "G", true, ["flora", "magic_forest", "underground"]),
  o("bush", "灌木", "B", false, ["flora"]),
  o("rock", "岩石", "O", false, ["rock"]),
  o("stump", "树桩", "t", false, ["flora"]),
  o("log", "倒木", "n", false, ["flora"]),
  o("fence_wood", "木栅栏", "x", false, ["built"]),
  o("sign", "告示牌", "S", false, ["built"]),
  o("crate", "木箱", "C", false, ["built", "village"]),
  o("barrel", "木桶", "D", false, ["built", "village"]),
  o("grave", "墓碑", "+", false, ["built", "netherworld"]),
  o("jizo", "地藏像", "J", false, ["built", "shrine"]),
  o("stone_lantern", "石灯笼", "A", false, ["built", "shrine"], { tall: true }),
  o("tree_oak", "阔叶树", "T", false, ["tree"], { tall: true, variants: 3 }),
  o("tree_pine", "松树", "P", false, ["tree", "mountain"], { tall: true }),
  o("tree_sakura", "樱树", "K", false, ["tree", "spring"], { tall: true }),
  o("tree_maple", "红枫", "Y", false, ["tree", "autumn"], { tall: true }),
  o("tree_dead", "枯树", "X", false, ["tree", "winter"], { tall: true }),
  o("bamboo", "竹子", "Z", false, ["tree", "bamboo"], { tall: true }),
  o("sunflower", "向日葵", "F", false, ["flora", "summer"], { tall: true }),
  o("ice_crystal", "冰晶", "I", false, ["winter"], { tall: true }),
  o("crystal", "紫水晶", "Q", false, ["underground"], { tall: true }),
];

export const TILE_BY_ID: Record<string, TileDef> = Object.fromEntries(TILES.map((t) => [t.id, t]));

export const DEFAULT_GROUND_LEGEND: Record<string, string> = Object.fromEntries(
  TILES.filter((t) => t.layer === "ground").map((t) => [t.char, t.id]),
);
export const DEFAULT_OVERLAY_LEGEND: Record<string, string> = Object.fromEntries(
  TILES.filter((t) => t.layer === "overlay").map((t) => [t.char, t.id]),
);
/** overlay 层里表示“空”的字符 */
export const OVERLAY_EMPTY = ".";
