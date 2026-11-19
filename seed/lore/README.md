# 幻想乡剧情资料库 (`seed/lore/`)

本目录为东方Project同人 2D RPG 项目的内置「剧情与设定资料库」，供游戏内的 **AI 总导演（Director Agent）** 在开局规划与动态叙事时读取。

## 目录结构

- `README.md`：本说明文件。
- `gensokyo.md`：幻想乡总体地理、大结界与符卡规则、主要地标相对方位及 **2D RPG 地图布局建议**。
- `games/index.json`：Windows 正作第 6 作（《东方红魔乡》`th06`）至第 19 作（《东方兽王园》`th19`）共 14 部作品的结构化索引，包含异变名称、季节、自机列表、1～6 面与 Extra 舞台、推荐地图区域（绑定 `shared/catalog/biomes.ts` 中的合法 `biome` ID）等元数据。
- `games/th06.md` ～ `games/th19.md`：各作详细设定与改编指南（每篇约 1500～2200 字），固定包含：
  1. **异变概要**
  2. **时间与季节 / 舞台**
  3. **主角与动机**（不同自机的立场与出发点差异）
  4. **关卡流程**（1～6 面场景、道中与 Boss 动机、台词氛围）
  5. **Extra / Phantasm**（隐藏关背景与 Boss）
  6. **关键角色卡**（身份、程度的能力、性格、口癖/说话风格、人际关系）
  7. **结局与余波**（异变解决后的世界状态与后续伏笔）
  8. **改编要点**（核心不可动设定 vs 自由发挥空间、支线任务、RPG 探索/解谜/收集机制建议、地标级地图设计）

## AI 总导演使用规范

1. **开局读取**：当玩家在标题画面选择某一作（如 `th06`）时，总导演先读取 `gensokyo.md` 掌握世界观基底，再读取 `games/index.json` 中对应条目与 `games/thXX.md` 全文。
2. **生物群系约束**：生成区域（Region）时，`biome` 字段必须严格使用 `shared/catalog/biomes.ts` 中定义的 13 种群系 ID（`plains`, `shrine_grounds`, `forest`, `magic_forest`, `bamboo_forest`, `lake`, `village`, `mansion_grounds`, `mountain`, `flower_field`, `netherworld`, `snowfield`, `underground`）。
3. **自由改编与时长规划**：资料库提供的是精准原作锚点与扩展积木。总导演应基于「改编要点」将原本 30 分钟的 STG 线性闯关扩展为 **≥1 小时** 的 2D RPG 体验（包含城镇打听、支线委托、区域解谜、关键道具收集与多阶段 Boss 交涉/弹幕战）。
