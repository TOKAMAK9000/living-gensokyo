# 幻想乡生长（Gensokyo Growth）—— 美术资源管线与技术规范 (`docs/ART.md`)

本文档说明项目的程序化像素美术生成管线（`tools/forge/`）、调色板与视觉规范、`public/assets/manifest.json` 协议，以及未来从程序化美术平滑演进到手绘美术包、32px 高清规格或多皮肤并存的升级路径。

---

## 1. 资源管线概览（Architecture & Pipeline）

本项目采用**「语义契约与视觉皮肤完全解耦」**的设计：

1. **语义目录（只读契约层）**
   - [`shared/catalog/tiles.ts`](../shared/catalog/tiles.ts)：定义游戏认识的所有地块 ID（25 种 `ground` + 30 种 `overlay`）、通行性、图层、高物件标记（`tall: true` 为 `16×32`）、2.5D 立面墙标记（`wall: true`）、变体数（`variants`）与动画帧数（`frames`）。
   - [`shared/catalog/prefabs.ts`](../shared/catalog/prefabs.ts)：定义所有建筑与大型物件预制件 ID（12 种）、占地网格 `w × h`、向上遮挡格数 `overhang`、以及碰撞矩阵 `collision`（`"X"` 阻挡，`"."` 可通行）。
2. **程序化锻造器（`tools/forge/`）**
   - [`tools/forge/palette.ts`](../tools/forge/palette.ts)：统一的 52 色和风有限调色板与色彩混合工具。
   - [`tools/forge/canvas.ts`](../tools/forge/canvas.ts)：纯内存 RGBA `PixelCanvas` 原语、Mulberry32 确定性随机数生成器、四方连续回绕绘制 `setWrap`、半透明接地阴影、1px 外部深色描边算法及内置微缩位图字体。
   - [`tools/forge/tiles.ts`](../tools/forge/tiles.ts)：生成全部 55 种地块的所有变体与动画帧，并在构建期强制断言 `TILES` 100% 覆盖。
   - [`tools/forge/prefabs.ts`](../tools/forge/prefabs.ts)：生成全部 12 种建筑预制件，尺寸严格为 `w * 16 × (h + overhang) * 16`，底边与占地底边对齐，且视觉入口（如鸟居中央、拜殿木阶、民居拉门、洋馆敞开铁门）与 `collision` 中的 `"."` 格严丝合缝。
   - [`tools/forge/sprites.ts`](../tools/forge/sprites.ts)：生成博丽灵梦（`reimu.png`）、雾雨魔理沙（`marisa.png`）的 `16×24` 四方向四帧行走图，以及 11 个 `16×16` UI 图标（`icons.png`）。
   - [`tools/forge/preview.ts`](../tools/forge/preview.ts)：生成 3 倍放大的全资源总览图 `preview.png` 与 24×16 格神社微缩场景图 `preview_scene.png`。
   - [`tools/forge/index.ts`](../tools/forge/index.ts)：管线入口，执行行打包（Row Packing，宽 512px ≤ 1024px）输出 `atlas.png` 与 `manifest.json`。

### 运行方式
```bash
npm run forge
```
管线完全确定性（固定哈希种子，无网络或系统字体依赖），在约 100ms 内完成全部 PNG 与 `manifest.json` 的重新生成。

---

## 2. 调色板与美术规范（Palette & Visual Style）

### 光源与描边
- **光源方向**：统一为**左上方（Top-Left）**。树冠、岩石、屋檐、石板及角色头部左上侧受光提亮，右下侧收暗，底部带半透明紫褐接地阴影 `rgba(24, 16, 32, 105)`。
- **非纯黑描边**：禁用生硬的纯黑 `#000000`，所有物件、建筑与角色外轮廓统一采用深紫褐色 `PAL.outline (#231926)` 或深石板蓝 `#2a2936`，保证画面温暖柔和。

### 52 色核心色阶表

| 色系分类 | 角色 / 用途 | 色值（暗 → 亮） |
| :--- | :--- | :--- |
| **描边与暗部** | 角色/物件外轮廓、屋檐深影 | `#231926`, `#38293b` |
| **草地与林木绿** | 草地、阔叶树、高草、灌木、竹子 | `#2d5738`, `#3e7346`, `#569452`, `#7ab861`, `#a3d477` |
| **苔藓与苍松** | 苔藓地、松树宝塔树冠、石缝青苔 | `#1f3d33`, `#2d5945`, `#345e52`, `#447858`, `#497d67`, `#6ca17e` |
| **春樱粉** | 樱树、落樱草地、荷花、角色腮红 | `#c46487`, `#e892ad`, `#f7bfd0`, `#fff0f5` |
| **秋枫与熔岩** | 红枫、熔岩、提灯暖火 | `#7a222a`, `#ad342b`, `#d95832`, `#f28b3c` |
| **黄金与暖黄** | 魔理沙金发、向日葵、铜钱、注连绳铃铛 | `#9e6b20`, `#d9a334`, `#f7cf59` |
| **神社朱红** | 灵梦巫女服、鸟居、拜殿立柱、红魔馆砖墙 | `#6e1f28`, `#9e2b2b`, `#cf4438`, `#eb6b56` |
| **泥土、沙与木** | 土路、农田、沙地、木桥、民居木墙、家具 | `#473025`, `#634332`, `#855d44`, `#a67b5b`, `#bfa06b`, `#dbc088`, `#f0dca8`, `#3d251e`, `#593728`, `#7d4f38`, `#a36d4d`, `#c7926b` |
| **石材与屋瓦** | 神社瓦顶、岩壁、石板路、石灯笼、白砂利 | `#2a2936`, `#3e3e4f`, `#585a6e`, `#7a7e94`, `#6e6d78`, `#92929e`, `#b8b8c4`, `#d5d4de`, `#ecebf2`, `#faf8fc` |
| **水、冰与雪** | 深水、浅水、浪花、冰面、冰晶、雪地 | `#1d3159`, `#28497a`, `#396fa3`, `#5296c7`, `#99d4eb`, `#5b94bd`, `#85c1e0`, `#c2ebfa`, `#c7d4eb`, `#f2f6fc` |
| **洞窟与幻想紫** | 洞窟地面、紫水晶、发光蘑菇、蓝花、暖帘 | `#282133`, `#3d334d`, `#56496b`, `#62368c`, `#8e52bf`, `#c388eb`, `#325899`, `#4f82cc`, `#85b5f2`, `#6ef2e6` |
| **角色肤色与黑发** | 灵梦/魔理沙面部肌肤、灵梦黑发与高光 | `#d99b7e`, `#fce0c8`, `#2c222e`, `#4a3a4f` |

---

## 3. `manifest.json` 结构规范

引擎在运行时只读取 `public/assets/manifest.json` 来寻址纹理矩形，不硬编码任何像素坐标：

```json
{
  "version": 1,
  "tileSize": 16,
  "atlas": "atlas.png",
  "tiles": {
    "grass": {
      "variants": [
        { "frames": [{ "x": 0, "y": 0, "w": 16, "h": 16 }] },
        { "frames": [{ "x": 16, "y": 0, "w": 16, "h": 16 }] },
        { "frames": [{ "x": 32, "y": 0, "w": 16, "h": 16 }] }
      ]
    },
    "water_shallow": {
      "variants": [
        {
          "frames": [
            { "x": 16, "y": 16, "w": 16, "h": 16 },
            { "x": 32, "y": 16, "w": 16, "h": 16 },
            { "x": 48, "y": 16, "w": 16, "h": 16 }
          ]
        }
      ]
    },
    "tree_oak": {
      "variants": [
        { "frames": [{ "x": 208, "y": 48, "w": 16, "h": 32 }] }
      ]
    }
  },
  "prefabs": {
    "torii": { "x": 0, "y": 96, "w": 48, "h": 48 },
    "shrine_hall": { "x": 48, "y": 96, "w": 80, "h": 80 }
  },
  "sprites": {
    "reimu": {
      "image": "chars/reimu.png",
      "frameW": 16,
      "frameH": 24,
      "directions": ["down", "left", "right", "up"],
      "framesPerDir": 4
    },
    "marisa": {
      "image": "chars/marisa.png",
      "frameW": 16,
      "frameH": 24,
      "directions": ["down", "left", "right", "up"],
      "framesPerDir": 4
    }
  },
  "icons": {
    "image": "ui/icons.png",
    "size": 16,
    "names": ["heart", "star", "scroll", "bag", "gear", "map", "talisman", "coin", "key", "book", "yin_yang"]
  }
}
```

### 关键对齐约定
- **`tall: true` 高覆盖物**：`w = tileSize (16)`，`h = tileSize * 2 (32)`。绘制时以底边对齐所在格子底边，上半部分 `16×16` 向北越过一格，参与 Y 排序遮挡。
- **`prefabs` 预制件**：`w = def.w * tileSize`，`h = (def.h + def.overhang) * tileSize`。底边对齐 `at: [x, y]` 占地的底边（即 `(y + def.h) * tileSize`），顶部 `overhang * tileSize` 像素作为屋檐/树冠向上延伸。

---

## 4. 未来升级路径（Future Upgrade Paths）

### 4.1 替换为手绘美术包（Hand-Drawn Art Pack）
引擎渲染层只依赖 `public/assets/manifest.json` 及其引用的 PNG 文件，因此替换为 Aseprite / Tiled 导出的手绘像素资源无需修改任何引擎代码：
1. **方式 A（整包直接替换）**：美术师用 Aseprite 绘制 `atlas.png`、`chars/*.png`、`ui/icons.png` 并导出结构相同的 `manifest.json`，覆盖 `public/assets/` 即可。
2. **方式 B（混合渐进替换 —— 推荐）**：在 `tools/forge/` 中支持散文件覆盖目录（例如 `assets-src/tiles/<id>.png`、`assets-src/prefabs/<id>.png`）。当 `forge` 检测到某 ID 存在手绘 PNG 时直接载入并打包进 `atlas.png`；不存在时回退到程序化生成函数。这样可以从主角、神社拜殿开始逐个替换为手绘资产，永不出现缺失贴图。

### 4.2 升级至 32px（或更高分辨率）规格
由于地图逻辑坐标以「格（Grid Cell）」为单位，像素尺寸由 `manifest.json` 的 `tileSize` 驱动：
1. 将 `manifest.json` 中的 `"tileSize"` 从 `16` 改为 `32`。
2. 普通地块帧尺寸变为 `32×32`，`tall` 物件变为 `32×64`。
3. 预制件尺寸按公式自动变为 `w * 32 × (h + overhang) * 32`。
4. 角色行走图单帧尺寸在 `sprites.<id>.frameW / frameH` 中声明为 `32` 与 `48`，UI 图标 `icons.size` 声明为 `32`。
5. 渲染器根据 `manifest.tileSize` 自动缩放世界坐标到屏幕 UV，碰撞、寻路、存档与 Agent SDK 脚本**零改动**。

### 4.3 新增地块 / 新增预制件 / 新增角色的操作清单
- **新增地块（Tile）**：
  1. 在 `shared/catalog/tiles.ts` 的 `TILES` 中注册新 `TileDef`。
  2. 在 `tools/forge/tiles.ts` 的 `renderGroundTile` 或 `renderOverlayTile` 中添加对应 `case "<id>"` 分支（若漏写，`npm run forge` 会立刻抛错提示缺失的 ID）。
  3. 运行 `npm run forge` 与 `npm run gen:docs`。
- **新增预制件（Prefab）**：
  1. 在 `shared/catalog/prefabs.ts` 的 `PREFABS` 中注册 `PrefabDef`（含 `w, h, overhang, collision`）。
  2. 在 `tools/forge/prefabs.ts` 的 `renderPrefab` 中添加对应 `case "<id>"`，确保 `collision` 中 `"."` 格在画面上留出通道。
  3. 运行 `npm run forge` 与 `npm run gen:docs`。
- **新增角色（Character Sprite）**：
  1. 在 `tools/forge/sprites.ts` 中新增角色绘制函数（或放入手绘 `public/assets/chars/<charId>.png`，4 行 `down,left,right,up` × 4 列）。
  2. 在 `tools/forge/index.ts` 的 `manifest.sprites` 中注册 `<charId>` 条目。

### 4.4 `manifest.json` 版本号策略（Versioning Strategy）
- `version` 字段采用**正整数主版本号**（当前为 `version: 1`）：
  - **向后兼容扩展（保持 `version: 1`）**：新增地块 ID、新增预制件 ID、新增角色、调整 `tileSize`、增加 `variants` 或 `frames` 数量、增加可选元数据字段（如 `packName`、`author`）。
  - **破坏性结构变更（升至 `version: 2`）**：如改变 `tiles.<id>.variants` 嵌套结构、引入法线贴图（`normalAtlas`）、或改为九宫格/Autotile 位掩码索引表。引擎加载器通过检查 `manifest.version` 分发到对应解析器，对未知高版本给出清晰降级提示。

### 4.5 多美术包并存与一键回退（Multi-Pack & Fallback）
为支持玩家或开发者在「程序化原版包」「32px 高清手绘包」「季节/复古 GB 风格包」之间动态切换并安全回退：
1. **目录并存约定**：
   ```text
   public/assets/
   ├── manifest.json              # 默认激活包（或指向 packs/procedural-16/manifest.json）
   ├── packs/
   │   ├── procedural-16/         # `npm run forge` 产出的保底完整包（100% 契约覆盖）
   │   │   ├── manifest.json
   │   │   ├── atlas.png
   │   │   └── ...
   │   └── handdrawn-32/          # 第三方或手绘扩展美术包
   │       ├── manifest.json
   │       └── atlas.png
   ```
2. **双层回退机制（Pack Fallback + Tile Fallback）**：
   - **包级回退**：客户端支持通过 URL 参数（如 `?artPack=handdrawn-32`）或设置菜单切换 `manifest.json` 路径；若自定义美术包加载失败，自动回退到内置的 `procedural-16` 基准包。
   - **ID 级回退**：当 Agent 在运行期新增了某个地块 ID，而手绘美术包尚未绘制该 ID 时，渲染器自动从 `procedural-16` 保底图集中读取该缺失 ID 的贴图，确保游戏永远不会因为美术未跟进而崩溃或显示黑块。
