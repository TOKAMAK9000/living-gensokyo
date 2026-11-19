# 开发与演进日志（DEVLOG.md）

本文档持续记录《東方幻想郷生長譚 ～ Living Gensokyo》在架构设计、工程落地、测试验证与美术/剧情管线上的每一次改动。

---

## 阶段一（Phase 1）：基础架构、选作开局、动态非平坦世界生长与随时回滚

### 1. 已落地模块与仓库结构

| 目录 / 文件 | 职责与实现说明 |
|---|---|
| [`shared/catalog/tiles.ts`](../shared/catalog/tiles.ts) | 语义地块目录（25 种地面 + 29 种装饰物），区分 `ground` 与 `overlay`、是否可通行、是否 16×32 高物体、动画帧数与视觉变体数。与贴图皮肤彻底解耦。 |
| [`shared/catalog/prefabs.ts`](../shared/catalog/prefabs.ts) | 12 种多格地标预制件（鸟居、神社拜殿、赛钱箱、人里民居、小屋、摊位、水井、神木、巨岩、洋馆大门、石阶、灯笼架），带精确到单格的可通行掩码（`.` 可走、`X` 阻挡）与屋顶 `overhang`。 |
| [`shared/catalog/biomes.ts`](../shared/catalog/biomes.ts) | 13 种东方经典生态群系（神社境内、人间之里、森林、魔法森林、迷途竹林、雾之湖、洋馆庭园、妖怪之山、太阳花田、冥界白玉楼、雪原、旧地狱地底、原野）。 |
| [`shared/world/validator.ts`](../shared/world/validator.ts) | 确定性闸门（`gsk check` 内核）：执行 schema 检查、**反“超平坦”地面丰富度与装饰密度检查**、四邻接缝开口对齐检查、以及 Flood-Fill 连通性检查（防堵路）。 |
| [`shared/world/fallback.ts`](../shared/world/fallback.ts) | 全函数有机确定性地图生成器：使用多层平滑噪声（FBM）+ 蜿蜒道路雕刻 + 跨水自动架设木桥 + 群系地标预制件 + 树丛与装饰群落；并专门提供 (0,0) 博丽神社境内布局。 |
| [`server/repo.ts`](../server/repo.ts) | 内容寻址的世界 Git 仓库（`WorldRepo` + `WorkingTree`）：支持分支检出、Copy-on-Write 文件修改、`HEAD` / `STABLE` 双指针、观察期晋升与一键原子回滚。 |
| [`server/sandbox.ts`](../server/sandbox.ts) | QuickJS-WASM 隔离沙箱 + esbuild 转译器：限制内存（16MB）与执行步数上限（50,000 步），拦截非法 `import` 与死循环，落实不变式 I1'。 |
| [`server/tools.ts`](../server/tools.ts) | 面向 Agent 的标准 SWE 工具集（`read_file`、`write_file`、`edit_file`、虚拟白名单 `bash`、`gsk check`、`gsk neighbors`），按角色隔离目录写权限。 |
| [`server/llm.ts`](../server/llm.ts) | DeepSeek / OpenAI 兼容适配层：同时支持 `/v1/chat/completions` 与 OpenAI `/v1/responses` API。 |
| [`server/agents.ts`](../server/agents.ts) | 主从 Agent 编排器：总导演（Director）读取玩家所选东方正作设定、规划 ≥60 分钟多章节改编流程；建造师（Builder）按区域群系与四邻接缝实时生成 `.chunk.ts`。 |
| [`server/index.ts`](../server/index.ts) | HTTP + SSE 实时流服务：提供选作开局、区块按需生成、仓库文件检视、一键回滚、客户端存档快照恢复等接口。 |
| [`src/engine/canvas.ts`](../src/engine/canvas.ts) | 2D 像素渲染与模拟引擎：整数倍率像素渲染、**BFS 波前逐格生长动画**、水波动画、2.5D Y-Sorting、前沿预取（Frontier Prefetch）与卡死守护进程（Watchdog）。 |
| [`src/persistence.ts`](../src/persistence.ts) | 客户端持久化：IndexedDB 世界快照 + localStorage 同步检查点 + WAL 动作日志 + 启动崩溃循环哨兵（Boot Sentinel）。 |
| [`src/App.tsx`](../src/App.tsx) / [`src/styles.css`](../src/styles.css) | 和风绘卷式像素 UI：标题选作下拉框与改编准则展示、左上地域名牌、绘卷小地图、剧本章节面板、实时 Agent Trace 与世界仓库源码查看器、一键隙间回滚。 |
| [`tools/forge/`](../tools/forge/index.ts) | 程序化像素美术生成器：一键生成 `public/assets/atlas.png`、灵梦/魔理沙四向行走图、UI 图标集、`manifest.json` 与场景预览图。 |
| [`seed/lore/`](../seed/lore/README.md) | 东方正作（th06 红魔乡 ～ th19 兽王园）剧情概要库与幻想乡地理常识，供总导演 Agent 检索与自由改编。 |
| [`tests/invariants.test.ts`](../tests/invariants.test.ts) | 自动化不变式测试：验证 (0,0) 与全部 13 种群系区块 100% 过检、拦截超平坦地图、拦截沙箱死循环与非法导入、验证仓库提交与回滚。 |

### 2. 如何运行与验证

```bash
# 1. 启动前端 + Agent 服务端（默认 http://localhost:5173 ，服务端 http://127.0.0.1:8787）
npm run dev

# 2. 重新生成像素美术资源包
npm run forge

# 3. 同步 SDK 文档与类型声明
npm run gen:docs

# 4. 运行不变式与反超平坦测试
npm test
```

---

## 阶段一·迭代升级：基于真实游玩 Log 的体验诊断与「三维协同可交互循环」落地

### 1. 游玩 Log 诊断（82 秒跨越 17 个区块的轨迹分析）
从服务端状态与提交时间轴（`timestamp: 1794642766486` → `1794642848160`）还原了玩家的实际游玩轨迹：
- **0s**：以 `th06 东方红魔乡` 开局进入 `(0,0)` 博丽神社；
- **8s ~ 27s**：向东走入 `(1,0)`、`(1,-1)`、`(2,0)`（雾之湖区域）；
- **29s ~ 61s**：向东南连续探索 `(1,1)` → `(2,1)` → `(1,2)` → `(2,2)` → `(3,1)` → `(3,0)` → `(3,2)` → `(2,3)` → `(1,3)`（红魔馆外庭与大图书馆区域）；
- **81s**：折返北上至 `(2,-1)`，总计在 82 秒内生成并走过了 **17 个区块**。

**暴露出的核心体验症结**：
1. **“有景无事”**：前 15 秒看到神社与周边区块逐格升起很惊艳，但走入后续 16 个区块时，地图上只有静态地形与建筑，**没有任何可对话的东方角色、可调查的异变线索、或可交锋的关卡 Boss**；
2. **目标抽象且缺乏空间导引**：左上角主线写着“在博丽神社境内四处查看 / 寻找第一条线索”，既没有具体坐标与方向距离，也没有任何交互反馈，导致主线永远停留在第一句；
3. **规则增长与交互界面增长未随探索触发**：开局没有背包/符卡盘，走完 17 个区块依然没有动态长出任何新机制或新 UI。

### 2. 针对性改进与新增模块

| 改进项 | 实现文件 | 具体效果 |
|---|---|---|
| **7 步具象化主线任务链 + 14 作专属角色阵容** | [`shared/world/encounters.ts`](../shared/world/encounters.ts) | 每部作品生成 7 个精确到 `(区块 cx,cy, 格 x,y)` 的步骤：(1) 神社赛钱箱旁采集异变初兆结晶 → (2) 鸟居旁与魔理沙商议对策 → (3) 北郊 `(0,-1)` 迎战 1 面 Boss（如露米娅/蕾蒂/莉格露）→ (4) 西郊 `(-1,0)` 寻访森近霖之助 → (5) 东侧 `(1,0)` 迎战 3 面 Boss（如琪露诺&美铃/爱丽丝）→ (6) 东南 `(1,1)` 突破 5 面守门人（如咲夜/妖梦/铃仙）→ (7) 决战 `(2,2)` 异变黑幕（如蕾米莉亚/幽幽子/辉夜）。且**任意其他区块均保底生成支线奇遇**（迷途妖精、道祖神碑、异变灵力簇、河童百货箱），绝无空跑。 |
| **八咫导引罗盘 + 脚下金色方向光针 + 一键寻路** | [`src/engine/canvas.ts`](../src/engine/canvas.ts)、[`src/App.tsx`](../src/App.tsx) | 玩家脚下实时绘制指向当前主线目标的金色罗盘箭头；左上角实时显示目标方位（如 `↑ 北 · 3格`）与 **「寻路前往」** 按钮；实体头顶带浮动标记（`!` / `?` / `⚔` / `✦`，完成后变为绿色 `✓`），靠近时弹出 `[按 E / 空格 / 点击] 与 XXX 交互`。 |
| **三维协同生长（UI 从 0 按钮按需热插拔 + 写入 Git 仓库）** | [`server/index.ts`](../server/index.ts)、[`src/App.tsx`](../src/App.tsx) | 初始右上角无玩法按钮；采集第一枚结晶后现场生成挂载 **`[B] 行囊与手账`**（并向世界仓库提交 `mechanics/investigation/rules.ts` 与 `ui/codex_bag.tsx`）；与魔理沙对话后现场生成挂载 **`[V] 符卡共鸣盘`**；参拜神社古井或造访香霖堂后现场生成挂载 **`[H] 奉纳调合台`**。 |
| **符卡共鸣对决（Spell Card Duel）与奉纳调合玩法** | [`src/App.tsx`](../src/App.tsx) | 遭遇各面首领时弹出东方符卡对决窗口，支持五行属性相克（`灵克魔`、`炎克冰`、`冰克自然`、`自然克灵/魔`，命中弱点 1.85 倍破界伤害）与擦弹蓄力反击；在奉纳调合台可将沿途素材合成为高阶克敌秘符。 |
| **遥测感知与防迷路提示（`/api/telemetry`）** | [`server/index.ts`](../server/index.ts) | 实时记录玩家跨区块移动、实体交互、任务推进与对决结果；若连续跨越 3 个区块未交互，自动触发罗盘高亮引导。 |

---

## 阶段三：彻底去硬编码化 —— 全要素真 Agent 实时生成、沙箱编译与来源透明化

### 1. 问题复盘
- 在阶段二快速修复“乱逛无目标”时，错误地将 7 步主线、区块实体及 3 个动态面板写成了 TypeScript 预设模板，且在未配置 `DEEPSEEK_API_KEY` 时静默回退到离线兜底生成而未在 HUD 醒目告知玩家。

### 2. 彻底改造（主从四角色 Agent 生成一切 + QuickJS-WASM 编译校验）
| 维度 | 负责 Agent 与源码路径 | 真实生成与热插拔机制 |
|---|---|---|
| **主线步骤与剧本（`bible/story.ts`）** | **Director Agent**（[`server/agents.ts`](../server/agents.ts)） | 总导演读取 `seed/lore/games/thXX.md` 与玩家遥测轨迹，自主创作 `chapters` 与 `questChain`（动态步骤数、目标区块、目标角色与完成标记），不再受限于固定 7 步模板。 |
| **地形 + 东方角色/Boss/台词（`map/chunks/c_x_y.chunk.ts`）** | **Builder & Writer Agent**（[`server/agents.ts`](../server/agents.ts)） | 建造师在编写 16×16 地形与建筑的同时，直接在 `.chunk.ts` 内编写 `entities`（NPC、Boss、线索、多轮东方口癖台词、道具奖励与 `unlockMechanic` / `unlockPanel` 触发器），由 [`shared/world/validator.ts`](../shared/world/validator.ts) 自动吸附到最近可通行格并校验。 |
| **可执行规则增长（`mechanics/*.ts`）** | **Rulesmith Agent**（[`server/agents.ts`](../server/agents.ts)、[`server/compiler.ts`](../server/compiler.ts)） | 规则工匠现场编写 `defineMechanic({...})`（包含自定义状态槽 `gauges` 与可执行调合/推演动作 `actions`），在 QuickJS-WASM 沙箱中求值并由 `gsk check` 校验。 |
| **动态 UI 面板增长（`ui/*.ui.ts`）** | **Interface Agent** + 通用宿主（[`src/App.tsx`](../src/App.tsx)） | 移除前端写死的 3 个面板 JSX，改为通用 `DynamicPanelHost` 渲染器，可渲染 Interface Agent 现场编写的任意 `UIPanelDef`（`banner` / `gauges` / `mechanic_actions` / `lore_cards` / `inventory` / `clues` / `quest_radar`），支持一键回滚卸载。 |
| **来源透明化与「✦ Agent 造物台」** | [`src/App.tsx`](../src/App.tsx)、[`server/index.ts`](../server/index.ts) | 每个区块、任务链与动态面板均显式标注 `🤖 AI实时生成` 或 `⚙️ 离线兜底`；新增「✦ Agent 造物台」抽屉，支持随时指令四角色 Agent 重写主线、重绘当前区块或现场发明全新的机制与 UI 窗口。 |


---

## 阶段四：彻底清除离线/程序化兜底作弊，强制对齐 `seed/SEED_SCOPE.md` 边界

### 1. 整改内容
- **物理删除全部程序化/离线兜底模块**：删除 `shared/world/fallback.ts` 与 `shared/world/encounters.ts`，移除全部预设 7 步任务链、写死角色登场表、写死开局引导实体、程序化补造区块、兜底规则与兜底 UI 面板；`origin` 类型移除 `"fallback"`，仅保留 `"seed" | "agent"`。
- **收敛为纯固定开场起始神社**：新建 [`shared/world/shrineOrigin.ts`](../shared/world/shrineOrigin.ts)，只保留起始博丽神社 `(0,0)` 的预设地形与建筑，且 `entities` 恒为空（零预置 NPC、对话、教学、任务或奖励）；同时在 [`shared/world/validator.ts`](../shared/world/validator.ts) 中加入 `diffFixedShrineTerrain`，阻止 Agent 改写 `(0,0)` 预设地形与建筑，仅允许在其中新增交互实体。
- **服务端零兜底 & 强制新建游戏配置 API Key**：重构 [`server/agents.ts`](../server/agents.ts) 与 [`server/index.ts`](../server/index.ts)。`initWorldForGame` 不再把 `seed/lore` 预先实例化为 `map/regions.ts` 或 `bible/story.ts`；新建游戏接口 `/api/campaign/start` 在未配置 API Key 时直接返回 `400` 拒绝；无 API Key 或 Agent 失败时，区块/剧本/规则/面板生成一律诚实返回失败，不补造任何占位或程序化内容。
- **前端收敛为合规系统外壳 + 纯动态面板宿主**：重构 [`src/App.tsx`](../src/App.tsx) 与 [`src/engine/canvas.ts`](../src/engine/canvas.ts)。标题画面要求新建游戏必须填写可用 API Key（已有存档仍可继续游玩已有内容）；移除固定八咫罗盘、脚下指针、预设任务追踪器、固定地图/剧本抽屉、固定符卡战斗逻辑及默认等待/重试提示；固定外壳仅保留新建/继续游戏、Agent 配置、存档管理、日志与回滚，以及承载 Agent 动态编译产物的通用宿主。
- **测试锁死不变式**：更新 [`tests/invariants.test.ts`](../tests/invariants.test.ts)，新增固定起始神社零预置实体校验、`(0,0)` 地形防改写保护测试以及无 API Key 零兜底不变式测试（6/6 通过）。
