# Living Gensokyo (東方幻想郷生長譚)

**English** | [简体中文](./README.zh-CN.md)

**A Touhou 2D RPG & bullet-hell game written live in TypeScript by AI agents while you play.**

As you walk, talk, and fight, four coding agents write real `.ts` files in the background — maps, stories, NPCs, pixel art, Boss danmaku scripts, game rules, and custom UI — compile them in QuickJS-WASM, and hot-mount them straight into your browser.

Press **`T`** anytime in-game to watch the agents code live, inspect the `.ts` files, or roll back a commit.

## What AI writes live

- **Maps & regions** (`map/`) — 16×16 chunks, biomes, roads, enemies, landmarks
- **Story & quests** (`bible/`) — multi-chapter plots, branching & free-text NPC dialogue
- **Pixel art** (`assets/`) — hand-drawn sprites, items, and buildings
- **Boss fights** (`encounters/`) — multi-spellcard STG danmaku (14 bullet primitives)
- **Rules & UI** (`mechanics/`, `ui/`) — live QuickJS-WASM gameplay hooks & custom HUD panels

## Quick Start

- **Zero-install desktop bundle**: Download the latest zip from [Releases](https://github.com/TOKAMAK9000/living-gensokyo/releases), extract it, double-click `开始游戏.bat` (Windows) or right-click → Open `开始游戏.command` (Mac), then paste your API key in the browser.
- **From source** (requires **Node.js 22+** and a **DeepSeek** or OpenAI-compatible API key):

```bash
npm install
cp .env.example .env   # set DEEPSEEK_API_KEY (or enter it in-game)
npm run dev            # open http://localhost:5173
```

## Controls

`WASD` Move · `Shift` Sprint / Focus · `E` Interact · `J/K/Space` Shoot / Melee / Dash · `Z/X` STG Shoot / Bomb · `M` Map · `J` Quests · `T` Live AI Code · `Esc` Menu

## Docs

[Architecture](./docs/ARCHITECTURE.md) · [Seed Scope](./seed/SEED_SCOPE.md) · [Agent Charter](./seed/AGENTS.md) · [SDK Reference](./seed/sdk/tiles.md)

Non-commercial *Touhou Project* fan work (original IP by Team Shanghai Alice / ZUN).
