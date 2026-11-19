/**
 * 生态群系（biome）目录。区域（region）挑一个 biome；
 * Agent 生成区块时以它为风格基调，兜底生成器也按这里的参数造图。
 */

export interface BiomeDef {
  id: string;
  name: string;
  description: string;
  /** 主地面及权重（兜底生成器用；也作为 Agent 提示） */
  ground: [string, number][];
  /** 噪声斑块地面（打破单一） */
  patches: string[];
  /** 道路地面 */
  path: string;
  /** 水体：none / pond / river / lake */
  water: "none" | "pond" | "river" | "lake";
  waterTiles?: { shallow: string; deep: string };
  trees: string[];
  treeDensity: number; // 0..1
  decor: [string, number][]; // overlay + 每格概率
  structures: string[]; // 兜底生成器可能放置的 prefab
  /** 环境色调（渲染层叠加），rgba */
  tint: string;
}

export const BIOMES: BiomeDef[] = [
  {
    id: "plains", name: "原野", description: "开阔的丘陵草原，小路蜿蜒，零星树木与野花。",
    ground: [["grass", 6], ["meadow", 2]], patches: ["grass_lush", "dirt"], path: "dirt",
    water: "pond", trees: ["tree_oak"], treeDensity: 0.05,
    decor: [["flowers_yellow", 0.03], ["flowers_white", 0.03], ["tall_grass", 0.06], ["rock", 0.01], ["bush", 0.015]],
    structures: ["boulder"], tint: "rgba(255,240,200,0.04)",
  },
  {
    id: "shrine_grounds", name: "神社境内", description: "碎石铺地的境内，石板参道、石灯笼、鸟居与古树，四周是树林。",
    ground: [["gravel", 5], ["grass", 3]], patches: ["grass_lush", "path_stone"], path: "path_stone",
    water: "none", trees: ["tree_sakura", "tree_pine", "tree_oak"], treeDensity: 0.07,
    decor: [["stone_lantern", 0.01], ["flowers_white", 0.02], ["pebbles", 0.03], ["jizo", 0.004]],
    structures: ["torii", "big_tree", "well"], tint: "rgba(255,230,230,0.04)",
  },
  {
    id: "forest", name: "森林", description: "茂密阔叶林，林间小径与倒木、蘑菇、灌木。",
    ground: [["grass_lush", 5], ["grass", 3]], patches: ["moss", "dirt"], path: "dirt",
    water: "pond", trees: ["tree_oak", "tree_pine"], treeDensity: 0.28,
    decor: [["bush", 0.03], ["stump", 0.01], ["log", 0.008], ["tall_grass", 0.06], ["mushroom_red", 0.01]],
    structures: ["boulder", "big_tree"], tint: "rgba(20,60,30,0.10)",
  },
  {
    id: "magic_forest", name: "魔法森林", description: "瘴气弥漫的阴暗森林，苔藓、怪异蘑菇与发光真菌，魔法使隐居其中。",
    ground: [["moss", 5], ["grass_lush", 3]], patches: ["mud", "dirt"], path: "dirt",
    water: "pond", waterTiles: { shallow: "mud", deep: "water_deep" },
    trees: ["tree_oak", "tree_dead"], treeDensity: 0.3,
    decor: [["mushroom_red", 0.04], ["mushroom_glow", 0.03], ["bush", 0.03], ["log", 0.01]],
    structures: ["house_small", "boulder"], tint: "rgba(60,20,90,0.16)",
  },
  {
    id: "bamboo_forest", name: "迷途竹林", description: "高耸竹林组成的迷宫，竹间小路曲折，偶有竹笋与月光。",
    ground: [["grass_lush", 4], ["dirt", 2]], patches: ["grass"], path: "dirt",
    water: "none", trees: ["bamboo"], treeDensity: 0.36,
    decor: [["tall_grass", 0.05], ["pebbles", 0.02]],
    structures: ["house_small"], tint: "rgba(30,80,50,0.12)",
  },
  {
    id: "lake", name: "湖畔", description: "雾气缭绕的大湖，沙岸、芦苇、浅滩与木桥，湖中有小岛。",
    ground: [["grass", 4], ["sand", 2]], patches: ["meadow"], path: "dirt",
    water: "lake", waterTiles: { shallow: "water_shallow", deep: "water_deep" },
    trees: ["tree_oak"], treeDensity: 0.04,
    decor: [["reeds", 0.05], ["lily_pad", 0.04], ["flowers_blue", 0.02], ["rock", 0.01]],
    structures: ["boulder"], tint: "rgba(200,220,255,0.10)",
  },
  {
    id: "village", name: "人间之里", description: "木造民居、瓦顶、街道与摊位、水井与农田，人类聚居的村落。",
    ground: [["dirt", 4], ["grass", 3]], patches: ["field", "stone_floor"], path: "stone_floor",
    water: "river", trees: ["tree_oak", "tree_sakura"], treeDensity: 0.03,
    decor: [["crate", 0.01], ["barrel", 0.01], ["fence_wood", 0.01], ["flowers_red", 0.02]],
    structures: ["house_village", "house_small", "market_stall", "well", "pagoda_lantern"], tint: "rgba(255,220,170,0.05)",
  },
  {
    id: "mansion_grounds", name: "洋馆庭园", description: "红砖围墙环绕的西洋庭园，红砖路、花圃、修剪的灌木与喷泉般的水池。",
    ground: [["grass", 4], ["brick_floor", 2]], patches: ["meadow"], path: "brick_floor",
    water: "pond", trees: ["tree_oak"], treeDensity: 0.03,
    decor: [["flowers_red", 0.05], ["bush", 0.03], ["flowers_white", 0.02]],
    structures: ["mansion_gate"], tint: "rgba(150,0,30,0.08)",
  },
  {
    id: "mountain", name: "妖怪之山", description: "陡峭山地，岩壁、松林、红叶、溪流与石阶，天狗与河童出没。",
    ground: [["grass", 3], ["dirt", 2]], patches: ["gravel", "grass_lush"], path: "dirt",
    water: "river", trees: ["tree_pine", "tree_maple"], treeDensity: 0.14,
    decor: [["rock", 0.03], ["pebbles", 0.04], ["tall_grass", 0.03]],
    structures: ["boulder", "stone_stairs"], tint: "rgba(255,170,90,0.06)",
  },
  {
    id: "flower_field", name: "太阳花田", description: "一望无际的向日葵与花海，夏日阳光强烈。",
    ground: [["meadow", 5], ["grass", 2]], patches: ["dirt"], path: "dirt",
    water: "none", trees: ["sunflower"], treeDensity: 0.22,
    decor: [["flowers_yellow", 0.08], ["flowers_red", 0.03], ["flowers_white", 0.03]],
    structures: [], tint: "rgba(255,220,80,0.07)",
  },
  {
    id: "netherworld", name: "冥界·白玉楼", description: "幽玄的冥界庭园，满开樱花、石板长阶、墓碑与幽魂的冷光。",
    ground: [["grass_sakura", 5], ["gravel", 2]], patches: ["path_stone"], path: "path_stone",
    water: "pond", trees: ["tree_sakura"], treeDensity: 0.14,
    decor: [["grave", 0.01], ["stone_lantern", 0.01], ["flowers_white", 0.03]],
    structures: ["stone_stairs", "big_tree"], tint: "rgba(180,170,255,0.14)",
  },
  {
    id: "snowfield", name: "雪原", description: "漫长冬季覆盖的银白大地，冰面、枯树与冰晶。",
    ground: [["snow", 6]], patches: ["ice", "dirt"], path: "dirt",
    water: "pond", waterTiles: { shallow: "ice", deep: "water_deep" },
    trees: ["tree_pine", "tree_dead"], treeDensity: 0.08,
    decor: [["ice_crystal", 0.01], ["rock", 0.015], ["pebbles", 0.02]],
    structures: ["boulder"], tint: "rgba(210,230,255,0.12)",
  },
  {
    id: "underground", name: "旧地狱·地底", description: "幽暗洞窟，岩壁、熔岩河、水晶与发光蘑菇，远处是鬼的都市灯火。",
    ground: [["cave_floor", 6]], patches: ["mud", "gravel"], path: "stone_floor",
    water: "river", waterTiles: { shallow: "cave_floor", deep: "lava" },
    trees: ["crystal"], treeDensity: 0.04,
    decor: [["mushroom_glow", 0.04], ["rock", 0.04], ["pebbles", 0.04]],
    structures: ["boulder"], tint: "rgba(40,10,40,0.30)",
  },
];

export const BIOME_BY_ID: Record<string, BiomeDef> = Object.fromEntries(BIOMES.map((b) => [b.id, b]));
