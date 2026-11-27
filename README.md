<div align="center">

# 東方幻想郷生長譚 ～ Living Gensokyo

**A Touhou Project fan-made 2D top-down RPG & vertical STG danmaku game where AI Agents build the world tile-by-tile under your feet in real time.**

**English** | [简体中文](./README.zh-CN.md)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](#tech-stack--architecture)
[![Preact + Vite](https://img.shields.io/badge/Preact-10%20%2B%20Vite-673AB8?logo=vite&logoColor=white)](#tech-stack--architecture)
[![QuickJS-WASM](https://img.shields.io/badge/Sandbox-QuickJS--WASM-2F855A)](#key-features)
[![Vitest](https://img.shields.io/badge/Tests-Vitest-6E9F18?logo=vitest&logoColor=white)](#development-commands)

</div>

---

## Overview

**Living Gensokyo** is a non-commercial *Touhou Project* fangame built around a live, agent-authored TypeScript **World Repository (`WorldRepo`)**. Instead of shipping a static pre-built world or falling back to procedural templates, four collaborative AI Agents (**Director**, **Builder**, **Rulesmith**, and **Interface**) continuously plan, draw, script, and expand Gensokyo as you explore—every edit compiled through a **QuickJS-WASM sandbox** and deterministic **`gsk_check`** validation gates before hot-mounting into the running canvas.

You start right inside a handcrafted, mirror-symmetric **Hakurei Shrine** starter zone with an immediate 2–4 minute playable prologue (*Morning Lessons*), while the Agents plan multi-chapter incident storylines (spanning `TH06`–`TH19` settings) and grow connected outer chunks, characters, custom pixel assets, danmaku Bosses, executable rules, and dynamic UI panels live in the background.

## Key Features

- **Symmetric 4-Chunk Starter Zone & Playable Prologue**
  - Mirror-symmetric T-shaped opening anchored at Hakurei Shrine: `(0,0)` Shrine Grounds (safe zone), `(0,1)` South Approach & Senbon Torii, `(-1,0)` West Maple Arena (featuring elite mini-boss *Kedama King*), and `(1,0)` East Spirit Spring (featuring a 4-spellcard *Barrier Trial* STG encounter).
  - Built-in 4-step *Prologue: Shrine Maiden's Morning Lessons* lets you play immediately from second zero while `(0,-1)` behind the shrine hall and the outer frontier remain a blank canvas for the Agents.
- **4-Role Pi Durable Agent Orchestration (Zero Procedural Fallback)**
  - **Director**: Designs macro region layouts (`map/regions.ts`), multi-chapter adaptive incident scripts (`bible/story.ts`, enforced ≥ 3 chapters & ≥ 2 main steps per chapter), and opening shrine encounters (`map/chunks/c_0_0.chunk.ts`).
  - **Builder & Writer**: Generates 16×16 chunks stitched along cardinal seams (`createChunkLayout`), custom pixel art (`assets/*.asset.ts` via `defineAsset`), branched/free-input NPC dialogues, and multi-phase Boss STG scripts (`encounters/*.encounter.ts`).
  - **Rulesmith**: Writes executable TypeScript game mechanics (`mechanics/*.ts`) with stateful gauges, actions, and hooks (`onEvent`, `onDialogue`, `onChunkEnter`, `onCombatModifier`) that dynamically alter movement speed, damage, defense, spirit regen, dash cooldown, and bullet speed.
  - **Interface**: Builds custom interactive Canvas & component UI panels (`ui/*.ui.ts`) and can augment or replace built-in HUD slots (`minimap`, `quests`, `hud`, `combat`, `dialogue`).
- **Dual Combat: Overworld Action + 14-Primitive Vertical STG Engine**
  - **Overworld Action Combat**: *KiKi KaiKai*-inspired real-time shooting, melee bullet-canceling slash, dash i-frames, multi-pattern enemy rotations (`patterns`), scaled hitboxes (`scale`), and enraged `elite` mini-bosses.
  - **Vertical STG Boss Battles**: LuaSTG / Danmakufu-inspired danmaku engine supporting **14 emitter primitives** (`ring`, `spiral`, `aimed`, `fan`, `laser`, `curve_laser`, `rain`, `burst`, `freeze`, `flower`, `polygon`, `cross`, `orbit_satellites`, `homing_orb`), combinators (orbiting satellites, mid-flight bullet splitting, wall bounces, speed/angle shifts, double helices, survival cards, low-HP enrage), and hard spellcard minimums scaling by `bossTier` (`minor ≥ 4`, `stage ≥ 5`, `major ≥ 6`, `final ≥ 8`).
- **Unbreakable Main-Line Quest Flow & On-Canvas Spatial Guidance**
  - `computeQuestFlow` seamlessly hands off from the starter prologue to the Agent-authored main story (`track: "main"`), synthesizing live NPC talk guides when a giver exists and auto-advancing between steps with zero 0-quest gaps.
  - Compiler gates verify that every non-arrival quest step can actually set its `completeFlag` inside its target chunk/encounter/mechanic.
  - Screen-edge directional arrows, distance badges, and overhead target diamonds automatically snap ungenerated outer targets to real passable frontier road exits (`computeFrontierGuidePoint`), paired with non-blocking Chapter & Region Title Cards.
- **Deterministic Validation (`gsk_check`), Sandboxing & Gap Rollback**
  - Every Agent commit runs inside `QuickJS-WASM` and must pass static + structural + BFS walkability + seam alignment + solvability checks before merging into `WorldRepo`.
  - Inspect live Agent traces & repository files in-game (`T`) and trigger **Gap Rollback** at any time to revert cleanly to the last verified `STABLE` commit.

## Tech Stack & Architecture

- **Frontend**: TypeScript, Preact, Vite, HTML5 2D Canvas (Overworld renderer, Action Combat, Vertical STG Danmaku Engine, Interactive Scroll Map, Pixel HUD)
- **Backend & Agent Runtime**: Node.js (22+), TSX, `@earendil-works/pi-durable`, SSE event streaming, DeepSeek / OpenAI-compatible Chat & Responses API
- **Sandbox & Verification**: `quickjs-emscripten` (QuickJS-WASM), `esbuild`, custom `gsk_check` multi-stage world compiler, Vitest

```mermaid
flowchart LR
  Player["Browser Client (Preact + 2D Canvas + STG)"]
  Server["Node World Server + SSE + WorldRuntime"]
  Agents["Pi Durable Agents (Director / Builder / Rulesmith / Interface)"]
  Gate["gsk_check (QuickJS-WASM + BFS + Solvability Gates)"]
  Repo["Versioned WorldRepo (Commits + STABLE Rollback)"]

  Player <-- "Controls / Events / World SSE" --> Server
  Server -- "Telemetry & Queue" --> Agents
  Agents -- "TS Modules (map/bible/assets/mechanics/encounters/ui)" --> Gate
  Gate -- "0 Errors" --> Repo
  Repo -- "Incremental Recompile" --> Server
```

## Quick Start

### Prerequisites

- **Node.js 22+** and **npm**
- A **DeepSeek** or OpenAI-compatible API key (configured via `.env` or in-game on the Title Screen; there is intentionally no offline/procedural fallback)

### Setup & Run

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables (optional — can also be entered in-game)
cp .env.example .env
# Edit .env and set DEEPSEEK_API_KEY=sk-... (optionally DEEPSEEK_BASE_URL / DEEPSEEK_MODEL / LLM_API)

# 3. Start both the Vite client and Node Agent server
npm run dev
```

Open **`http://localhost:5173`** in your browser:

1. Pick an incident work (`TH06` – `TH19`) and protagonist (**Reimu Hakurei** or **Marisa Kirisame**), then click **Start Game**.
2. Begin the built-in *Morning Lessons* prologue immediately inside the 4-chunk Hakurei Shrine zone while the Director and Builders construct the opening outer chunks in the background.
3. Follow the on-canvas directional arrow and HUD tracker as the world seamlessly hands over to your live incident storyline.

## Controls

| Mode | Input | Action |
|---|---|---|
| **Exploration** | `W A S D` / Arrow keys / Left Click | Move |
| **Exploration** | Hold `Shift` (Overworld) | Sprint |
| **Exploration** | `E` | Interact with NPCs, shrines, chests, and clues |
| **Overworld Combat** | `J` / Left Click | Shoot talismans / stars |
| **Overworld Combat** | `K` / Right Click | Melee strike & cancel enemy bullets |
| **Overworld Combat** | `Space` | Dash dodge with brief invulnerability |
| **STG Boss Battle** | `W A S D` / Arrow keys | Move & weave through danmaku |
| **STG Boss Battle** | Hold `Shift` | Focus mode (slower movement + visible hitbox) |
| **STG Boss Battle** | `Z` / `J` / Auto-fire | Fire player shots |
| **STG Boss Battle** | `X` | Trigger Spell Card Bomb (clears screen) |
| **UI & Tools** | `M` / `J` / `H` / `T` / `Esc` | Scroll Map / Journal / Dialogue Log / Agent Trace & Repo / Menu |

## Project Structure

```text
├── src/                    # Preact UI, 2D Canvas engine, overworld combat & STG danmaku engine
│   ├── components/         # HUD, QuestTracker, Minimap, DialogueBox, StgBattleOverlay, AgentUIRenderer
│   └── engine/             # canvas.ts renderer, overworldCombat.ts, stgEngine.ts
├── server/                 # WorldRepo Git-like VCS, pi-durable 4-agent runner, QuickJS sandbox & HTTP/SSE API
├── shared/                 # Shared schemas, catalog (tiles/prefabs/biomes), deterministic validators & questFlow
├── seed/                   # Frozen seed scope, world-agent charter (AGENTS.md), auto-generated SDK & Touhou lore
├── tools/                  # SDK doc generator (gen-sdk-docs.ts) & pixel art preview forge
├── scripts/playtest/       # Zero-dependency headless Chrome CDP browser playtest helpers
├── docs/                   # Architecture, pixel art pipeline, devlog & roadmap docs
└── tests/                  # Vitest suites (invariants, combat/STG, quest/UI, sandbox runtime, server lifecycle)
```

## Development Commands

| Command | Description |
|---|---|
| `npm run dev` | Run Vite frontend (`:5173`) + TSX backend server (`:8787`) concurrently |
| `npm run typecheck` | Run TypeScript strict type checking (`tsc --noEmit`) |
| `npm test` | Run all Vitest suites across `tests/` |
| `npm run build` | Type-check and build production frontend bundle (`dist/`) |
| `npm run gen:docs` | Regenerate `seed/sdk/index.d.ts` and `seed/sdk/tiles.md` from `shared/catalog/` |
| `npm run forge` | Run local pixel-art preview forge tool |

## Documentation

- [Seed Scope Agreement (`seed/SEED_SCOPE.md`)](./seed/SEED_SCOPE.md) — Boundary between fixed starter seed and Agent-owned content
- [Development Charter (`AGENTS.md`)](./AGENTS.md) — Core methodology & repository conventions
- [World Agent Charter (`seed/AGENTS.md`)](./seed/AGENTS.md) — Guidelines seen by world-authoring Agents
- [Architecture Design (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)
- [Pixel Art Pipeline (`docs/ART.md`)](./docs/ART.md)
- [Development Log (`docs/DEVLOG.md`)](./docs/DEVLOG.md) & [Roadmap (`docs/ROADMAP.md`)](./docs/ROADMAP.md)
- [SDK Tile & Prefab Reference (`seed/sdk/tiles.md`)](./seed/sdk/tiles.md)

## Disclaimer

This is a **non-commercial fan work** derivative of the *Touhou Project* created by **Team Shanghai Alice (ZUN)**. All original character concepts and settings belong to their respective creators.
