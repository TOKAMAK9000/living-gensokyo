/**
 * 建筑/大型物件预制件（prefab）目录 —— 语义层。
 *
 * - footprint：占地 w×h 格；collision 每行一个字符串，"X" 阻挡，"." 可通行。
 * - 美术图像尺寸 = w*16 × (h + overhang)*16，底边与占地底边对齐，
 *   overhang 是向上突出（屋顶、树冠）的格数，参与 Y 排序遮挡玩家。
 * - Agent 在区块里用 structures: [{ prefab, at:[x,y] }] 放置，at 为占地左上角。
 */

export interface PrefabDef {
  id: string;
  name: string;
  w: number;
  h: number;
  overhang: number;
  collision: string[];
  tags: string[];
  /** 放置建议，写进 SDK 文档给 Agent 看 */
  hint: string;
}

export const PREFABS: PrefabDef[] = [
  {
    id: "torii", name: "鸟居", w: 3, h: 1, overhang: 2,
    collision: ["X.X"], tags: ["shrine"],
    hint: "参道入口。中间一格可通行，两侧是柱子。前后最好是石板路或碎石。",
  },
  {
    id: "shrine_hall", name: "神社拜殿", w: 5, h: 3, overhang: 2,
    collision: ["XXXXX", "XXXXX", "XX.XX"], tags: ["shrine"],
    hint: "神社主殿。底边中间是台阶入口（可走到门前），前方 2~3 格请留出碎石/石板空地，赛钱箱放在门前。",
  },
  {
    id: "offering_box", name: "赛钱箱", w: 2, h: 1, overhang: 0,
    collision: ["XX"], tags: ["shrine"],
    hint: "放在拜殿正前方。",
  },
  {
    id: "house_village", name: "人里民居（大）", w: 4, h: 3, overhang: 1,
    collision: ["XXXX", "XXXX", "X.XX"], tags: ["village"],
    hint: "瓦顶木造民居，门在底边左数第二格。适合沿街排列，门前留路。",
  },
  {
    id: "house_small", name: "小屋", w: 3, h: 2, overhang: 1,
    collision: ["XXX", "X.X"], tags: ["village", "forest"],
    hint: "茅草/木板小屋，门在底边中间。可作为森林里的魔法使之家、村边小屋。",
  },
  {
    id: "market_stall", name: "摊位", w: 2, h: 1, overhang: 1,
    collision: ["XX"], tags: ["village"],
    hint: "带布棚的小摊，放在街道两侧或广场。",
  },
  {
    id: "well", name: "水井", w: 1, h: 1, overhang: 1,
    collision: ["X"], tags: ["village", "shrine"],
    hint: "村落或神社的井。",
  },
  {
    id: "big_tree", name: "神木（大树）", w: 2, h: 2, overhang: 2,
    collision: ["..", "XX"], tags: ["natural", "shrine"],
    hint: "系着注连绳的巨树，是很好的地标。上排树冠可以从下面走过。",
  },
  {
    id: "boulder", name: "巨岩", w: 2, h: 2, overhang: 0,
    collision: ["XX", "XX"], tags: ["natural", "mountain"],
    hint: "大块岩石，用于山地、河边，打破平坦感。",
  },
  {
    id: "mansion_gate", name: "洋馆大门", w: 4, h: 1, overhang: 2,
    collision: ["X..X"], tags: ["mansion"],
    hint: "红魔馆式铁艺大门，中间两格可通行。两侧接红砖墙(R)。",
  },
  {
    id: "stone_stairs", name: "石阶", w: 3, h: 2, overhang: 0,
    collision: ["...", "..."], tags: ["shrine", "mountain"],
    hint: "可通行的石阶，用来穿越岩壁(^)形成的高差。两侧通常是岩壁。",
  },
  {
    id: "pagoda_lantern", name: "灯笼架", w: 1, h: 1, overhang: 1,
    collision: ["X"], tags: ["village", "festival"],
    hint: "挂着红灯笼的木架，烘托祭典/夜市气氛。",
  },
];

export const PREFAB_BY_ID: Record<string, PrefabDef> = Object.fromEntries(PREFABS.map((p) => [p.id, p]));
