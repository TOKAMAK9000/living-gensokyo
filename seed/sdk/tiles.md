# @gensokyo/sdk 速查表（由 tools/gen-sdk-docs.ts 自动生成）

## 1. 地面层（ground，每格必选，16×16 字符串）
| 默认字符 | id | 名称 | 通行 | 标签 |
|---|---|---|---|---|
| `,` | `grass` | 草地 | 可通行 | natural |
| `;` | `grass_lush` | 深色草丛地 | 可通行 | natural, forest |
| `d` | `meadow` | 野花草甸 | 可通行 | natural |
| `k` | `grass_sakura` | 落樱草地 | 可通行 | natural, netherworld, spring |
| `m` | `moss` | 苔藓地 | 可通行 | natural, magic_forest |
| `:` | `dirt` | 土路 | 可通行 | path |
| `g` | `gravel` | 白砂利（神社碎石） | 可通行 | path, shrine |
| `=` | `path_stone` | 石板路 | 可通行 | path |
| `_` | `stone_floor` | 石砖广场 | 可通行 | path, urban |
| `b` | `brick_floor` | 红砖铺地 | 可通行 | path, mansion |
| `w` | `wood_floor` | 木地板/木平台 | 可通行 | built |
| `f` | `field` | 农田 | 可通行 | village |
| `s` | `sand` | 沙地 | 可通行 | natural, shore |
| `%` | `mud` | 泥沼 | 可通行 | natural, swamp |
| `*` | `snow` | 雪地 | 可通行 | natural, winter |
| `i` | `ice` | 冰面 | 可通行 | natural, winter |
| `c` | `cave_floor` | 洞窟地面 | 可通行 | underground |
| `~` | `water_shallow` | 浅水（可涉水） | 可通行 | water |
| `W` | `water_deep` | 深水 | **阻挡** | water |
| `L` | `lava` | 熔岩 | **阻挡** | underground, hazard |
| `H` | `bridge_wood` | 木桥 | 可通行 | built, bridge |
| `^` | `cliff` | 岩壁 | **阻挡** | natural, mountain |
| `#` | `wall_stone` | 石墙 | **阻挡** | built |
| `R` | `wall_brick_red` | 红砖墙（红魔馆） | **阻挡** | built, mansion |
| `|` | `wall_wood` | 木墙/板壁 | **阻挡** | built, village |

## 2. 装饰层（overlay，`. ` 表示空，16×16 字符串）
| 默认字符 | id | 名称 | 通行 | 尺寸 |
|---|---|---|---|---|
| `r` | `flowers_red` | 红花丛 | 可踩 | 16×16 |
| `y` | `flowers_yellow` | 黄花丛 | 可踩 | 16×16 |
| `e` | `flowers_white` | 白花丛 | 可踩 | 16×16 |
| `u` | `flowers_blue` | 蓝花丛 | 可踩 | 16×16 |
| `v` | `tall_grass` | 高草 | 可踩 | 16×16 |
| `j` | `reeds` | 芦苇 | 可踩 | 16×16 |
| `l` | `lily_pad` | 睡莲叶（放在水上） | 可踩 | 16×16 |
| `p` | `pebbles` | 碎石子 | 可踩 | 16×16 |
| `M` | `mushroom_red` | 红蘑菇 | 可踩 | 16×16 |
| `G` | `mushroom_glow` | 发光蘑菇 | 可踩 | 16×16 |
| `B` | `bush` | 灌木 | **阻挡** | 16×16 |
| `O` | `rock` | 岩石 | **阻挡** | 16×16 |
| `t` | `stump` | 树桩 | **阻挡** | 16×16 |
| `n` | `log` | 倒木 | **阻挡** | 16×16 |
| `x` | `fence_wood` | 木栅栏 | **阻挡** | 16×16 |
| `S` | `sign` | 告示牌 | **阻挡** | 16×16 |
| `C` | `crate` | 木箱 | **阻挡** | 16×16 |
| `D` | `barrel` | 木桶 | **阻挡** | 16×16 |
| `+` | `grave` | 墓碑 | **阻挡** | 16×16 |
| `J` | `jizo` | 地藏像 | **阻挡** | 16×16 |
| `A` | `stone_lantern` | 石灯笼 | **阻挡** | 高(16×32) |
| `T` | `tree_oak` | 阔叶树 | **阻挡** | 高(16×32) |
| `P` | `tree_pine` | 松树 | **阻挡** | 高(16×32) |
| `K` | `tree_sakura` | 樱树 | **阻挡** | 高(16×32) |
| `Y` | `tree_maple` | 红枫 | **阻挡** | 高(16×32) |
| `X` | `tree_dead` | 枯树 | **阻挡** | 高(16×32) |
| `Z` | `bamboo` | 竹子 | **阻挡** | 高(16×32) |
| `F` | `sunflower` | 向日葵 | **阻挡** | 高(16×32) |
| `I` | `ice_crystal` | 冰晶 | **阻挡** | 高(16×32) |
| `Q` | `crystal` | 紫水晶 | **阻挡** | 高(16×32) |

## 3. 建筑与地标预制件（structures）
`{ prefab: "<id>", at: [x, y] }`，其中 `[x, y]` 是占地左上角（0..15），碰撞里的 `.` 代表可通行入口。
| id | 名称 | 占地(宽×高) | 碰撞掩码 | 放置建议 |
|---|---|---|---|---|
| `torii` | 鸟居 | 3×1 | `X.X` | 参道入口。中间一格可通行，两侧是柱子。前后最好是石板路或碎石。 |
| `shrine_hall` | 神社拜殿 | 5×3 | `XXXXX / XXXXX / XX.XX` | 神社主殿。底边中间是台阶入口（可走到门前），前方 2~3 格请留出碎石/石板空地，赛钱箱放在门前。 |
| `offering_box` | 赛钱箱 | 2×1 | `XX` | 放在拜殿正前方。 |
| `house_village` | 人里民居（大） | 4×3 | `XXXX / XXXX / X.XX` | 瓦顶木造民居，门在底边左数第二格。适合沿街排列，门前留路。 |
| `house_small` | 小屋 | 3×2 | `XXX / X.X` | 茅草/木板小屋，门在底边中间。可作为森林里的魔法使之家、村边小屋。 |
| `market_stall` | 摊位 | 2×1 | `XX` | 带布棚的小摊，放在街道两侧或广场。 |
| `well` | 水井 | 1×1 | `X` | 村落或神社的井。 |
| `big_tree` | 神木（大树） | 2×2 | `.. / XX` | 系着注连绳的巨树，是很好的地标。上排树冠可以从下面走过。 |
| `boulder` | 巨岩 | 2×2 | `XX / XX` | 大块岩石，用于山地、河边，打破平坦感。 |
| `mansion_gate` | 洋馆大门 | 4×1 | `X..X` | 红魔馆式铁艺大门，中间两格可通行。两侧接红砖墙(R)。 |
| `stone_stairs` | 石阶 | 3×2 | `... / ...` | 可通行的石阶，用来穿越岩壁(^)形成的高差。两侧通常是岩壁。 |
| `pagoda_lantern` | 灯笼架 | 1×1 | `X` | 挂着红灯笼的木架，烘托祭典/夜市气氛。 |

## 4. 生态群系（biome）
| id | 名称 | 描述 | 推荐搭配 |
|---|---|---|---|
| `plains` | 原野 | 开阔的丘陵草原，小路蜿蜒，零星树木与野花。 | 主地面: grass/meadow, 道路: `dirt` |
| `shrine_grounds` | 神社境内 | 碎石铺地的境内，石板参道、石灯笼、鸟居与古树，四周是树林。 | 主地面: gravel/grass, 道路: `path_stone` |
| `forest` | 森林 | 茂密阔叶林，林间小径与倒木、蘑菇、灌木。 | 主地面: grass_lush/grass, 道路: `dirt` |
| `magic_forest` | 魔法森林 | 瘴气弥漫的阴暗森林，苔藓、怪异蘑菇与发光真菌，魔法使隐居其中。 | 主地面: moss/grass_lush, 道路: `dirt` |
| `bamboo_forest` | 迷途竹林 | 高耸竹林组成的迷宫，竹间小路曲折，偶有竹笋与月光。 | 主地面: grass_lush/dirt, 道路: `dirt` |
| `lake` | 湖畔 | 雾气缭绕的大湖，沙岸、芦苇、浅滩与木桥，湖中有小岛。 | 主地面: grass/sand, 道路: `dirt` |
| `village` | 人间之里 | 木造民居、瓦顶、街道与摊位、水井与农田，人类聚居的村落。 | 主地面: dirt/grass, 道路: `stone_floor` |
| `mansion_grounds` | 洋馆庭园 | 红砖围墙环绕的西洋庭园，红砖路、花圃、修剪的灌木与喷泉般的水池。 | 主地面: grass/brick_floor, 道路: `brick_floor` |
| `mountain` | 妖怪之山 | 陡峭山地，岩壁、松林、红叶、溪流与石阶，天狗与河童出没。 | 主地面: grass/dirt, 道路: `dirt` |
| `flower_field` | 太阳花田 | 一望无际的向日葵与花海，夏日阳光强烈。 | 主地面: meadow/grass, 道路: `dirt` |
| `netherworld` | 冥界·白玉楼 | 幽玄的冥界庭园，满开樱花、石板长阶、墓碑与幽魂的冷光。 | 主地面: grass_sakura/gravel, 道路: `path_stone` |
| `snowfield` | 雪原 | 漫长冬季覆盖的银白大地，冰面、枯树与冰晶。 | 主地面: snow, 道路: `dirt` |
| `underground` | 旧地狱·地底 | 幽暗洞窟，岩壁、熔岩河、水晶与发光蘑菇，远处是鬼的都市灯火。 | 主地面: cave_floor, 道路: `stone_floor` |

## 5. 反“超平坦”硬性校验规则（`gsk check` 强制执行）
1. **地面丰富度**：一个 16×16 区块至少使用 **2 种以上**地面，且单一地面占比不得超过 235/256（建议用蜿蜒小路 + 草丛斑块 + 水岸打破单调）。
2. **装饰层次**：`overlay` 非空装饰 + `structures` 折算值 ≥ 8（建议 18~45 个装饰格 + 1~2 座预制件建筑或地标）。
3. **接缝对齐**：与已生成的相邻区块在接触边上必须有 **≥2 格对齐的可通行口**（优先把道路对齐）。
4. **世界生长活性**：四条边中至少 **2 条边**留有 ≥2 格出口，且内部道路连通、不被河流或树墙彻底截断（跨河请铺木桥 `H`）。
