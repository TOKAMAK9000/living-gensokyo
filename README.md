# 東方幻想郷生長譚 ～ Living Gensokyo

一个以《东方Project》为背景的 2D 俯视角角色扮演游戏（非商业同人）。核心特点是**“世界从脚下肉眼可见地一格格长出来”**，地图、剧情与后续机制由 Agent 在世界代码仓库中实时生成，并具备确定性闸门（`gsk check`）、沙箱隔离与随时一键安全回滚。

## 快速开始

```bash
# 1.（可选）配置 DeepSeek API Key
cp .env.example .env
# 在 .env 中填入 DEEPSEEK_API_KEY=sk-... （也可直接在游戏标题画面或设置面板中填写）

# 2. 启动游戏（同时启动 Vite 前端与 Agent 世界服务端）
npm run dev
```

打开浏览器访问 `http://localhost:5173`：
1. 在标题画面下拉框中选择想要体验的东方正作（`TH06 东方红魔乡` ～ `TH19 东方兽王园`），查看异变概要与总导演改编准则；
2. 选择操作 **博丽灵梦** 或 **雾雨魔理沙**，点击「踏入博丽神社 · 开始生成世界」；
3. 使用 **WASD / 方向键**（按住 `Shift` 疾跑）或 **鼠标左键点击** 移动；走近结界边缘时，Agent 会自动按区域群系与四邻接缝实时构建新区块，并以波前动画一格格升起；
4. 按 `M` 打开绘卷地图（可直接点击未生成格召唤建造师）、按 `J` 查看总导演规划的 ≥60 分钟多章节剧本、按 `T` 查看实时 Agent 工具调用流与世界 Git 仓库源码、点击 **「↺ 隙间回滚」** 随时撤回最近一次改动。

## 文档导航

- [游戏种子范围约定（用户已确认，Agent 不得自行修改）](./seed/SEED_SCOPE.md)
- [开发 Agent 约定（`AGENTS.md`）](./AGENTS.md)
- [技术方案与架构设计（`docs/ARCHITECTURE.md`）](./docs/ARCHITECTURE.md)
- [开发与演进日志（`docs/DEVLOG.md`）](./docs/DEVLOG.md)
- [像素美术管线与未来升级指南（`docs/ART.md`）](./docs/ART.md)
- [世界仓库 Agent 宪章（`seed/AGENTS.md`）](./seed/AGENTS.md)
- [SDK 地块与预制件速查表（`seed/sdk/tiles.md`）](./seed/sdk/tiles.md)
