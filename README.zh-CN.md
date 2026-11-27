<div align="center">

# 東方幻想郷生長譚 ～ Living Gensokyo

**由 AI Agent 边玩边在实时世界仓库中“一格格长出世界”的《东方Project》2D 俯视角 RPG + 垂直 STG 弹幕同人游戏（非商业）**

[English](./README.md) | **简体中文**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](#技术栈与架构)
[![Preact + Vite](https://img.shields.io/badge/Preact-10%20%2B%20Vite-673AB8?logo=vite&logoColor=white)](#技术栈与架构)
[![QuickJS-WASM](https://img.shields.io/badge/Sandbox-QuickJS--WASM-2F855A)](#核心特性)
[![Vitest](https://img.shields.io/badge/Tests-Vitest-6E9F18?logo=vitest&logoColor=white)](#常用开发命令)

</div>

---

## 项目简介

**《东方幻想乡生长谭》（Living Gensokyo）** 是一款围绕实时演化的 TypeScript **世界代码仓库（`WorldRepo`）** 构建的非商业《东方Project》同人 2D RPG 游戏。游戏**不提供任何离线或程序化兜底内容**——你在幻想乡走出的每一步、触发的对话与遭遇战都会成为四位协作 AI Agent（**总导演 Director**、**建造师 Builder**、**规则师 Rulesmith**、**界面师 Interface**）的创作输入。Agent 实时编写的地图、剧本、像素素材、Boss 符卡与玩法规则，均需先在 **QuickJS-WASM 沙箱** 中运行并通过确定性闸门（`gsk_check`）校验，再热更新挂载至当前画面。

开局即可置身于左右严密对称的 **博丽神社四区块起始片区** 并畅玩「序章 · 巫女的晨课」（2~4 分钟完整体验）；与此同时，后台 Agent 会结合你选择的东方正作（`TH06`～`TH19`）与主角（博丽灵梦 / 雾雨魔理沙），在拜殿北门 `(0,-1)` 与外缘不断生长出完整的多幕异变世界。

## 核心特性

- **对称 T 形四区块起始博丽神社与序章晨课**
  - 沿南北中轴左右镜像对称的四块起始区块：`(0,0)` 博丽神社·境内（和平安全区）、`(0,1)` 南参道与千本鸟居、`(-1,0)` 西翼红叶擂台（含精英小 Boss「毛玉大王」）、`(1,0)` 东翼灵泉试炼坛（含 4 符卡「博丽结界幻影」STG 试炼）。
  - 内置四步「序章 · 巫女的晨课」，开局零等待即可抽御神签、清扫参道、讨伐毛玉大王并挑战结界试炼；拜殿背后正北 `(0,-1)` 与片区外缘全权留给 Agent 实时创造。
- **四角色 Pi Durable Agent 协同演化（零兜底）**
  - **总导演（Director）**：规划宏观区域布局（`map/regions.ts`）、≥ 3 章 / 每章 ≥ 2 步主线的改编剧本（`bible/story.ts`），并在首发邻块就绪后于神社 `(0,0)` 布置开场人物与真实指引。
  - **建造师（Builder & Writer）**：按四邻接缝与群系规则构建 16×16 区块（支持 `createChunkLayout` 链式构图）、通过 `defineAsset` 绘制自定义像素素材（`assets/*.asset.ts`）、编排有回应感的分支/自由对话以及多阶段 Boss STG 符卡脚本（`encounters/*.encounter.ts`）。
  - **规则师（Rulesmith）**：在 `mechanics/*.ts` 中编写运行于 QuickJS-WASM 的真实规则逻辑（`actions` 动作、`hooks.onEvent / onDialogue / onChunkEnter / onCombatModifier`），动态改变玩家移速、攻防、灵力回复、闪避冷却与弹幕速度。
  - **界面师（Interface）**：在 `ui/*.ui.ts` 中编写自定义组件树与 2D Canvas 图形界面，并可通过 `overrideSlot` 增强或替换内置小地图、任务手账、HUD、战斗与对话界面。
- **双模式战斗：大地图即时动作 + 14 原语垂直 STG 弹幕引擎**
  - **大地图即时战斗**：《奇奇怪界》式射击、近战消弹斩击与无敌帧闪避；支持敌人多段弹幕循环（`patterns`）、体型缩放（`scale`）与精英机制（`elite` 头顶长血条 + 半血狂暴提速）。
  - **垂直 STG 符卡弹幕战**：参考 LuaSTG / Danmakufu 体系实现 **14 种弹幕原语**（`ring`, `spiral`, `aimed`, `fan`, `laser`, `curve_laser`, `rain`, `burst`, `freeze`, `flower`, `polygon`, `cross`, `orbit_satellites`, `homing_orb`），支持环绕使魔、空中分裂、墙壁反弹、变速变轨、双螺旋、耐久符卡与残血发狂；并按 `bossTier` 对符卡数量施加强校验（`minor ≥ 4`、`stage ≥ 5`、`major ≥ 6`、`final ≥ 8`）。
- **不断档的主线任务流与画布内空间引导**
  - `computeQuestFlow` 自动承接「序章 → Agent 主线」：若在场 NPC 会通过 `activate_quest` 发放下一主线步骤，HUD 自动生成「与「NPC」交谈」指引；完成一步后立即续接下一步，不出现 0 任务断档。
  - 编译器硬闸门确保每步非抵达型主/支线任务的 `completeFlag` 均能在目标区块、遭遇战或机制脚本中被真实达成。
  - 画布内提供实时屏幕边缘方向箭头、格距徽章与目标菱形（对于尚未生成的远方目标区块，自动吸附至最近已加载区块面对目标的真实可通行出口格），并搭配非阻塞章节标题卡与跨区域标题卡演出。
- **确定性闸门（`gsk_check`）、沙箱隔离与隙间回滚**
  - 每次 Agent 提交均需通过 QuickJS-WASM 求值/试运行、全图可达性 BFS、接缝对齐与任务可完成性校验；按 `T` 可查看实时 Agent 日志与世界源码，并可随时「↺ 隙间回滚」至最近稳定版本 `STABLE`。

## 技术栈与架构

- **前端引擎**：TypeScript、Preact、Vite、HTML5 2D Canvas（大地图渲染、大地图即时战斗、垂直 STG 弹幕引擎、绘卷世界地图）
- **后端与 Agent 编排**：Node.js 22+、TSX、`@earendil-works/pi-durable`、SSE 实时推送、DeepSeek / OpenAI 兼容接口
- **沙箱与质量保障**：`quickjs-emscripten`（QuickJS-WASM）、`esbuild`、多阶段 `gsk_check` 世界编译器、Vitest

```mermaid
flowchart LR
  Player["浏览器客户端（Preact + 2D Canvas + STG）"]
  Server["Node 世界服务端 + SSE + WorldRuntime"]
  Agents["Pi Durable Agents（总导演 / 建造师 / 规则师 / 界面师）"]
  Gate["gsk_check 确定性闸门（QuickJS-WASM + 可达性 BFS + 可完成性校验）"]
  Repo["版本化世界仓库 WorldRepo（提交历史 + STABLE 回滚）"]

  Player <-- "操作事件 / 实时世界 SSE" --> Server
  Server -- "玩家遥测与事件队列" --> Agents
  Agents -- "写入 TS 世界模块" --> Gate
  Gate -- "0 Errors" --> Repo
  Repo -- "增量重编译热更新" --> Server
```

## 快速开始

### 环境要求

- **Node.js 22+** 与 **npm**
- **DeepSeek** 或 OpenAI 兼容 API Key（可在 `.env` 中配置，也可直接在游戏标题画面或设置面板中填入；本项目不包含离线或程序化世界生成兜底）

### 安装与运行

```bash
# 1. 安装依赖
npm install

# 2. 配置环境变量（可选，也可以进入页面后再填）
cp .env.example .env
# 在 .env 中填入 DEEPSEEK_API_KEY=sk-...（可按需修改 DEEPSEEK_BASE_URL / DEEPSEEK_MODEL / LLM_API）

# 3. 同时启动 Vite 前端与 Agent 世界服务端
npm run dev
```

在浏览器打开 **`http://localhost:5173`**：

1. 选择要体验的东方正作异变背景（`TH06` ～ `TH19`）与主角（**博丽灵梦** 或 **雾雨魔理沙**），点击 **开始游戏**。
2. 开局即可在对称的四区块博丽神社片区内游玩「序章 · 巫女的晨课」，同时后台总导演与建造师会实时铺开第一站外围区块与开场人物。
3. 跟随画布内的方向箭头与右下角任务追踪卡推进，序章与 Agent 创作的多章异变主线会无缝接管。

## 操作说明

| 场景 | 按键 / 操作 | 功能 |
|---|---|---|
| **大地图探索** | `W A S D` / 方向键 / 鼠标左键点击 | 移动 |
| **大地图探索** | 按住 `Shift` | 疾跑 |
| **大地图探索** | `E` | 与 NPC 对话、摇神签、调查线索与开启宝匣 |
| **大地图战斗** | `J` / 鼠标左键 | 发射灵符 / 魔炮 |
| **大地图战斗** | `K` / 鼠标右键 | 近战挥击并消除敌方弹幕 |
| **大地图战斗** | `Space` | 无敌帧闪避冲刺 |
| **垂直 STG 战** | `W A S D` / 方向键 | 走位避弹 |
| **垂直 STG 战** | 按住 `Shift` | 低速聚焦模式（显露真实判定点） |
| **垂直 STG 战** | `Z` / `J` | 自机射击 |
| **垂直 STG 战** | `X` | 释放符卡 Bomb（清屏弹幕） |
| **界面与调试** | `M` / `J` / `H` / `T` / `Esc` | 绘卷地图 / 任务手账 / 对话记录 / Agent 日志与源码 / 菜单 |

## 目录结构

```text
├── src/                    # Preact 界面、2D Canvas 引擎、大地图动作战斗与垂直 STG 弹幕引擎
│   ├── components/         # HUD、QuestTracker、Minimap、DialogueBox、StgBattleOverlay 等组件
│   └── engine/             # canvas.ts 主画布、overworldCombat.ts、stgEngine.ts
├── server/                 # 类 Git 世界仓库 WorldRepo、pi-durable 四角色调度、QuickJS 沙箱与 HTTP/SSE 服务
├── shared/                 # 共享类型定义、地块/预制件/群系图鉴、确定性校验器与任务流 questFlow
├── seed/                   # 冻结种子范围约定、世界仓库 Agent 宪章、自动生成 SDK 文档与东方设定资料库
├── tools/                  # SDK 文档生成器（gen-sdk-docs.ts）与像素素材预览工坊
├── scripts/playtest/       # 零依赖 Headless Chrome CDP 浏览器实机试玩辅助脚本
├── docs/                   # 技术架构、像素管线、开发日志与演进路线文档
└── tests/                  # Vitest 自动化测试（不变量、战斗/STG、任务/UI、沙箱运行态、服务端生命周期）
```

## 常用开发命令

| 命令 | 说明 |
|---|---|
| `npm run dev` | 并发启动 Vite 前端（`:5173`）与 TSX 后端（`:8787`） |
| `npm run typecheck` | 执行 TypeScript 严格类型检查（`tsc --noEmit`） |
| `npm test` | 运行 `tests/` 下的全部 Vitest 测试套件 |
| `npm run build` | 类型检查并构建前端生产产物（`dist/`） |
| `npm run gen:docs` | 根据 `shared/catalog/` 重新生成 `seed/sdk/index.d.ts` 与 `seed/sdk/tiles.md` |
| `npm run forge` | 运行本地像素美术预览工坊工具 |

## 文档导航

- [游戏种子范围约定（`seed/SEED_SCOPE.md`）](./seed/SEED_SCOPE.md) — 固定开场底座与 Agent 自由创作边界
- [仓库开发约定（`AGENTS.md`）](./AGENTS.md) — 项目实践原则与开发规范
- [世界仓库 Agent 宪章（`seed/AGENTS.md`）](./seed/AGENTS.md) — 世界创作 Agent 协作宪章
- [技术方案与架构设计（`docs/ARCHITECTURE.md`）](./docs/ARCHITECTURE.md)
- [像素美术管线与升级指南（`docs/ART.md`）](./docs/ART.md)
- [开发日志（`docs/DEVLOG.md`）](./docs/DEVLOG.md) & [演进路线（`docs/ROADMAP.md`）](./docs/ROADMAP.md)
- [SDK 地块与预制件速查表（`seed/sdk/tiles.md`）](./seed/sdk/tiles.md)

## 版权与声明

本项目为基于 **上海爱丽丝幻乐团（ZUN）**《东方Project》系列的**非商业二次创作同人游戏**，原作角色与世界观设定版权归原作者所有。
