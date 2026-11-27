<div align="center">

# 東方幻想郷生長譚 ～ Living Gensokyo

### **一款几乎完全由 AI Agent 在你游玩过程中实时编写 TypeScript 代码长出来的游戏。**

[English](./README.md) | **简体中文**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](#游戏如何在你游玩时自己写出来)
[![QuickJS-WASM](https://img.shields.io/badge/Live%20Sandbox-QuickJS--WASM-2F855A)](#游戏如何在你游玩时自己写出来)
[![Preact + Vite](https://img.shields.io/badge/Engine-Preact%20%2B%202D%20Canvas-673AB8)](#目录结构)

</div>

---

> [!IMPORTANT]
> **没有预制大世界，没有程序化套模板，没有离线兜底。**
>
> 当你下载这个仓库时，里面只有一座小小的起始博丽神社（供开局热身 ~3 分钟）和一套空白运行底座。从你点击**开始游戏**的那一秒起，四位 AI 编程 Agent（**总导演 / 建造师 / 规则师 / 界面师**）就会在后台实时编写真正的 `.ts` 源码——地图、多幕剧本、NPC、自绘像素美术、多符卡 Boss 弹幕、可执行游戏规则与自定义界面——经 **QuickJS-WASM 沙箱**编译校验后，直接热更新挂载到你脚下的游戏画面里。

---

## 预置种子 vs. AI 游玩期实时编写

| 游戏层级 | 仓库预置部分（种子） | 游玩过程中 AI Agent 实时编写的内容 |
|---|---|---|
| **世界与地图** | 对称 T 形 4 区块博丽神社开场（`(0,0)` 及左右南三邻块） | 拜殿北门 `(0,-1)` 之外的整个幻想乡（`map/regions.ts`、`map/chunks/*.chunk.ts`） |
| **剧本与任务** | 约 3 分钟的「序章 · 巫女的晨课」热身流程 | ≥3 章多线改编异变剧本、任务链与分支/自由对话（`bible/story.ts`） |
| **角色与像素美术** | 灵梦 / 魔理沙及少量起始神社风物素材 | 全新登场的角色、地标与 `defineAsset` 手绘像素贴图（`assets/*.asset.ts`） |
| **Boss 与 STG 弹幕** | 1 场通用四符卡结界教学试炼 | 各区域守关与终局 Boss 的全套符卡脚本（`encounters/*.encounter.ts`） |
| **玩法规则与数值** | 基础移动、大地图动作战斗与 STG 引擎底座 | 运行在 QuickJS-WASM 里的自定义规则、计量槽与战斗修正钩子（`mechanics/*.ts`） |
| **游戏内 UI** | 基础 HUD、绘卷地图与任务追踪卡 | 自定义 2D Canvas/组件面板，甚至直接覆写小地图/手账/HUD（`ui/*.ui.ts`） |

---

## 游戏如何在你游玩时自己写出来

每一局游戏，底层本质上都是一场运行在类 Git **世界代码仓库（`WorldRepo`）** 里的实时协同编程：

1. **玩家正常游玩**：探索、按 `E` 对话（支持自由输入文字与 NPC 交谈）、大地图清妖或打 Boss，所有行为会实时进入事件遥测队列。
2. **四位 AI 编程 Agent 响应并编写 TypeScript**：
   - **总导演（Director）**：规划宏观区域（`map/regions.ts`）、编写多章节剧本（`bible/story.ts`），并在神社内布置开场人物。
   - **建造师（Builder & Writer）**：按接缝连通规则构建 16×16 区块、用 `defineAsset` 绘制新像素图，并编写多阶段 Boss STG 弹幕脚本。
   - **规则师（Rulesmith）**：编写可在 QuickJS-WASM 中实时运行的 `mechanics/*.ts`，响应对话、跨区与战斗修正钩子（动态改动攻防、移速、弹速、灵力等）。
   - **界面师（Interface）**：编写 `ui/*.ui.ts` 自定义交互面板，甚至直接增强或替换内置 `minimap`、`quests`、`hud`、`combat`、`dialogue` 槽位。
3. **`gsk_check` + QuickJS-WASM 确定性闸门把关**：每次 Agent 提交都必须在沙箱内实际求值/试运行，并通过全图步行可达性 BFS、四邻接缝对齐、Boss 符卡规模校验及任务可完成性检查。
4. **零重启热挂载 & 随时回滚**：校验通过的提交立刻推送至前端热更新。游戏中随时按 **`T`** 可实时观看 AI 写代码的过程、直接查阅生成的 `.ts` 源码，或点击 **「↺ 隙间回滚」** 撤回到上一个 `STABLE` 提交。

```mermaid
flowchart LR
  Player["玩家游玩（移动 / 对话 / 战斗）"]
  Runtime["WorldRuntime 遥测与事件队列"]
  Agents["四位 AI 编程 Agent（总导演 / 建造师 / 规则师 / 界面师）"]
  Gate["QuickJS-WASM 沙箱 + gsk_check 闸门"]
  Repo["WorldRepo 提交 -> 热挂载进正在运行的画布"]

  Player --> Runtime --> Agents -->|"实时编写 .ts 模块"| Gate -->|"0 Errors"| Repo -->|"SSE 热更新"| Player
```

---

## 交给 AI Agent 挥洒的工具与引擎底座

运行底座为 AI Agent 提供的是高自由度的创作原语，而不是僵硬的关卡模板：

- **仿 LuaSTG 的 14 原语垂直 STG 弹幕引擎**：支持 `ring`、`spiral`、`aimed`、`fan`、`laser`、`curve_laser`（曲线激光）、`rain`、`burst`、`freeze`、`flower`、`polygon`、`cross`、`orbit_satellites`、`homing_orb`，可自由叠加环绕使魔、空中分裂、弹壁反弹、变速变轨、耐久符卡与残血发狂；按 Boss 重要度（`bossTier`: `minor ≥ 4` / `stage ≥ 5` / `major ≥ 6` / `final ≥ 8`）强制校验符卡数量。
- **大地图即时战斗与世界建造 SDK**：大地图支持《奇奇怪界》式射击、近战消弹与闪避冲刺，以及多段循环弹幕 `patterns`、体型缩放 `scale` 和精英 `elite` 敌人；地图提供 `createChunkLayout` 链式构图、21 种东方地标及随时用 `defineAsset` 自绘像素贴图。
- **不断档的任务流与画布内指引**：起始神社「晨课」自动无缝交接至 Agent 创作的主线（`computeQuestFlow`），画布内提供边缘方向箭头与目标菱形（远方未生成区域自动吸附到真实可通行前沿出口），搭配非阻塞章节与跨区域标题卡演出。

---

## 快速开始

### 环境要求

- **Node.js 22+** 与 **npm**
- **DeepSeek** 或 OpenAI 兼容 API Key（填入 `.env` 或在标题画面直接配置；实时世界生长需要真实大模型 API）

```bash
npm install
cp .env.example .env   # 可选：填写 DEEPSEEK_API_KEY=sk-...（也可直接在网页中填写）
npm run dev            # 同时启动 Vite 前端 (:5173) 与 Node Agent 服务端 (:8787)
```

浏览器访问 **`http://localhost:5173`**，选择东方正作（`TH06`～`TH19`）与主角（**博丽灵梦** 或 **雾雨魔理沙**）即可开玩，同时观看 AI 在后台为你一格格编写整个世界。

## 操作指南

| 场景 | 按键 / 操作 | 功能 |
|---|---|---|
| **大地图探索** | `W A S D` / 方向键 / 左键点击 | 移动（按住 `Shift` 疾跑） |
| **大地图交互** | `E` | 与 NPC 对话、摇御神签、调查线索、开宝匣 |
| **大地图战斗** | `J`（左键）/ `K`（右键）/ `Space` | 射击 / 近战消弹斩击 / 无敌帧闪避 |
| **垂直 STG 战** | `W A S D` / 按住 `Shift` / `Z` 或 `J` / `X` | 避弹 / 低速显露判定点 / 射击 / 符卡 Bomb |
| **界面与实时仓库** | `M` / `J` / `H` / **`T`** / `Esc` | 绘卷地图 / 手账 / 对话记录 / **AI 实时日志与源码** / 菜单 |

## 目录结构与开发命令

```text
├── src/                # Preact 界面、2D Canvas 渲染、大地图即时战斗与 14 原语 STG 引擎
├── server/             # WorldRepo 类 Git 仓库、pi-durable 四角色调度、QuickJS-WASM 沙箱与 SSE 服务
├── shared/             # 共享类型、地块/预制件/群系图鉴、gsk_check 校验器与任务流 questFlow
├── seed/               # 冻结种子范围约定、世界仓库 Agent 宪章、自动生成 SDK 与东方资料库
├── tools/              # SDK 文档生成器 (gen-sdk-docs.ts) 与像素素材预览工坊
├── scripts/playtest/   # 零依赖 Headless Chrome CDP 实机试玩辅助脚本
├── docs/               # 技术架构、像素美术管线、开发日志与演进路线
└── tests/              # Vitest 测试套件（不变量、战斗/STG、任务/UI、沙箱运行态、服务端生命周期）
```

| 命令 | 说明 |
|---|---|
| `npm run dev` | 并发启动 Vite 前端 (`:5173`) 与 Node Agent 服务端 (`:8787`) |
| `npm run typecheck` | 执行 TypeScript 类型检查 (`tsc --noEmit`) |
| `npm test` | 运行全部 Vitest 自动化测试 |
| `npm run build` | 类型检查并构建前端生产产物 (`dist/`) |
| `npm run gen:docs` | 重新生成 `seed/sdk/index.d.ts` 与 `seed/sdk/tiles.md` |

## 文档与版权声明

- **延伸阅读**：[`seed/SEED_SCOPE.md`](./seed/SEED_SCOPE.md) · [`AGENTS.md`](./AGENTS.md) · [`seed/AGENTS.md`](./seed/AGENTS.md) · [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) · [`docs/ART.md`](./docs/ART.md) · [`docs/DEVLOG.md`](./docs/DEVLOG.md) · [`seed/sdk/tiles.md`](./seed/sdk/tiles.md)
- **版权声明**：本项目为基于 **上海爱丽丝幻乐团（ZUN）**《东方Project》系列的**非商业二次创作同人游戏**。
