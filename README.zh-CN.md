# 东方幻想乡生长谭（Living Gensokyo）

[English](./README.md) | **简体中文**

**一款由 AI 在你游玩过程中实时写 TypeScript 代码长出来的东方 2D RPG + 弹幕游戏。**

你边走、边聊、边打，后台四个 AI 编程 Agent 边实时写 `.ts` 文件——地图、剧本、NPC、像素图、Boss 符卡、玩法规则和自定义界面——放进 QuickJS-WASM 沙箱校验通过后，直接热更新到浏览器画面里。

玩的时候随时按 **`T`**，可以直接看 AI 现场写代码、翻看生成的 `.ts` 源码，或者一键回滚。

## AI 实时写出来的部分

- **地图与区域**（`map/`）— 16×16 区块、群系道路、妖怪与地标
- **剧本与任务**（`bible/`）— 多章节异变剧情、分支与自由输入对话
- **像素美术**（`assets/`）— 自绘角色、道具与建筑贴图
- **Boss 弹幕战**（`encounters/`）— 多符卡垂直 STG 弹幕（14 种弹幕原语）
- **规则与界面**（`mechanics/`、`ui/`）— QuickJS-WASM 实时规则钩子与自定义 UI 面板

## 快速开始

- **开箱即玩版（无需安装任何环境）**：前往 [Releases](https://github.com/TOKAMAK9000/living-gensokyo/releases) 下载对应系统压缩包并**完整解压**，Windows 双击 `开始游戏.bat`、Mac 首次右键打开 `开始游戏.command`，浏览器弹出后粘入自己的 API Key 即可开玩。
- **源码运行**（需要 **Node.js 22+** 和 **DeepSeek** 或 OpenAI 兼容 API Key）：

```bash
npm install
cp .env.example .env   # 填入 DEEPSEEK_API_KEY（也可以进页面再填）
npm run dev            # 打开 http://localhost:5173
```

## 操作

`WASD` 移动 · `Shift` 疾跑/低速判定点 · `E` 交互 · `J/K/Space` 射击/近战消弹/闪避 · `Z/X` STG 射击/符卡 · `M` 地图 · `J` 手账 · `T` AI 实时代码 · `Esc` 菜单

## 文档

[架构设计](./docs/ARCHITECTURE.md) · [种子范围](./seed/SEED_SCOPE.md) · [Agent 宪章](./seed/AGENTS.md) · [SDK 速查](./seed/sdk/tiles.md)

基于上海爱丽丝幻乐团（ZUN）《东方Project》的非商业同人作品。
