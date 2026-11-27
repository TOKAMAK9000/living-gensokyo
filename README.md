<div align="center">

# 東方幻想郷生長譚 ～ Living Gensokyo

### **A game that is almost entirely live-coded in TypeScript by AI Agents *while you play*.**

**English** | [简体中文](./README.zh-CN.md)

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](#how-the-game-writes-itself-while-you-play)
[![QuickJS-WASM](https://img.shields.io/badge/Live%20Sandbox-QuickJS--WASM-2F855A)](#how-the-game-writes-itself-while-you-play)
[![Preact + Vite](https://img.shields.io/badge/Engine-Preact%20%2B%202D%20Canvas-673AB8)](#project-structure)

</div>

> [!IMPORTANT]
> **No pre-built world. No procedural map templates. No offline fallback.**
>
> When you clone this repo, it only ships a small playable starter shrine (~3 min warm-up) and a blank TypeScript runtime engine. The moment you hit **Start**, four AI coding Agents (**Director**, **Builder**, **Rulesmith**, **Interface**) begin writing real `.ts` source files behind the scenes—maps, storylines, NPCs, custom pixel art, multi-phase Boss danmaku scripts, live combat rules, and custom UI—compiling them in **QuickJS-WASM** and hot-mounting them under your feet *as you walk and fight*.

---

## Pre-built Seed vs. AI Live-Coded While You Play

| Game Layer | Pre-built Seed | Live-Coded by AI Agents in Real Time |
|---|---|---|
| **World & Maps** | A 4-chunk symmetric Hakurei Shrine opening (`(0,0)` & neighbors) | Everything beyond the north shrine gate (`map/regions.ts`, `map/chunks/*.chunk.ts`) |
| **Story & Quests** | A 3-minute starter warm-up (*Morning Lessons*) | Multi-chapter adaptive incident plot, quests, and NPC dialogues (`bible/story.ts`) |
| **Characters & Art** | Reimu / Marisa + starter shrine tiles/props | New NPCs, bosses, custom pixel-art sprites & landmarks (`assets/*.asset.ts`) |
| **Bosses & Danmaku** | 1 generic 4-spellcard tutorial encounter | Full multi-stage Boss encounters & custom bullet scripts (`encounters/*.encounter.ts`) |
| **Game Rules & Buffs** | Base movement, overworld action & STG engine | Live QuickJS-WASM hooks modifying speed, damage, defense & danmaku (`mechanics/*.ts`) |
| **In-Game UI** | Minimal HUD, map scroll & quest card | Custom Canvas/component panels & HUD/minimap overrides (`ui/*.ui.ts`) |

---

## How the Game Writes Itself While You Play

Every playthrough is a live collaborative coding session backed by a Git-like **World Repository (`WorldRepo`)**:

1. **You play**: Move, talk (including free-form text chat with NPCs), fight overworld fairies, or challenge spellcard bosses. Every action emits structured telemetry into an event queue.
2. **4 AI Coding Agents react & write TypeScript**:
   - **Director**: Reads player state/telemetry, plans macro regions (`map/regions.ts`), writes ≥3-chapter storylines (`bible/story.ts`), and spawns opening characters in the shrine.
   - **Builder & Writer**: Generates 16×16 chunks stitched along borders, draws bespoke pixel art via `defineAsset`, and scripts multi-spellcard STG Boss encounters.
   - **Rulesmith**: Implements custom mechanics (`mechanics/*.ts`) that execute inside QuickJS-WASM on dialogue, chunk entry, and every combat modifier check.
   - **Interface**: Authors live UI panels (`ui/*.ui.ts`) with `render(ctx)` and `onEvent(ev, ctx)`, optionally augmenting or replacing the built-in `minimap`, `quests`, `hud`, `combat`, or `dialogue` slots.
3. **`gsk_check` + QuickJS-WASM compiles & guards every commit**: Agent code is evaluated inside an isolated QuickJS-WASM sandbox, checked for map walkability (BFS from spawn), neighbor seam alignment, Boss spellcard minimums, and quest solvability before merging.
4. **Hot-mounted live (and reversible)**: Passing commits hot-mount onto your active 2D canvas without restarting. Press **`T`** anytime to watch the Agents think and edit `.ts` files live, inspect any generated module, or hit **Gap Rollback** to revert to `STABLE`.

```mermaid
flowchart LR
  Player["You Play (Move / Talk / Fight)"]
  Runtime["WorldRuntime Telemetry & Event Queue"]
  Agents["4 AI Coding Agents (Director / Builder / Rulesmith / Interface)"]
  Gate["QuickJS-WASM Sandbox + gsk_check Gate"]
  Repo["WorldRepo Commit -> Hot-Mount Live into Canvas"]

  Player --> Runtime --> Agents -->|"Write real .ts files"| Gate -->|"0 Errors"| Repo -->|"SSE Live Patch"| Player
```

---

## What Tools & Engine Primitives the AI Agents Wield

The runtime gives the AI Agents expressive building blocks rather than rigid templates:

- **LuaSTG-Inspired 14-Primitive Vertical STG Engine**: `ring`, `spiral`, `aimed`, `fan`, `laser`, `curve_laser` (bent lasers), `rain`, `burst`, `freeze`, `flower`, `polygon`, `cross`, `orbit_satellites`, `homing_orb` — composable with orbiting satellites, bullet splits, wall bounces, speed/angle shifts, survival cards, and low-HP enrage. Enforced spellcard minimums scale by importance (`bossTier`: `minor ≥ 4`, `stage ≥ 5`, `major ≥ 6`, `final ≥ 8`).
- **Overworld Action Combat & World Building SDK**: *KiKi KaiKai*-style overworld shooting/melee bullet-cancel/dash alongside `patterns`, `scale`, and `elite` mini-bosses; chainable `createChunkLayout` terrain DSL, 21 Eastern landmarks, and live `defineAsset` pixel sprite/prefab creation.
- **Unbreakable Quest Flow & Spatial Guidance**: Starter *Morning Lessons* hand off seamlessly to Agent main quests (`computeQuestFlow`), with screen-edge guide arrows/diamonds snapping ungenerated outer targets to real passable frontier exits (`computeFrontierGuidePoint`) and non-blocking Chapter/Region Title Cards.

---

## Quick Start

### Prerequisites

- **Node.js 22+** and **npm**
- A **DeepSeek** or OpenAI-compatible API key (configured via `.env` or on the in-game Title Screen — live Agents require an API key)

```bash
npm install
cp .env.example .env   # Optional: set DEEPSEEK_API_KEY=sk-... (can also enter in UI)
npm run dev            # Starts Vite (:5173) + Node Agent server (:8787)
```

Open **`http://localhost:5173`**, pick a Touhou incident (`TH06`–`TH19`) and protagonist (**Reimu Hakurei** or **Marisa Kirisame**), and start playing while the Agents write the world in real time.

## Controls

| Mode | Input | Action |
|---|---|---|
| **Overworld** | `W A S D` / Arrows / Click | Move (hold `Shift` to sprint) |
| **Overworld** | `E` | Talk, inspect shrines, draw omikuji, open chests |
| **Overworld Combat** | `J` (Left Click) / `K` (Right Click) / `Space` | Shoot / Melee bullet-cancel / Dodge dash |
| **STG Boss Battle** | `W A S D` / Hold `Shift` / `Z` or `J` / `X` | Move / Focus hitbox / Shoot / Spell Card Bomb |
| **UI & Live Repo** | `M` / `J` / `H` / **`T`** / `Esc` | Scroll Map / Journal / Dialogue Log / **Live Agent Trace & Code** / Menu |

## Project Structure & Commands

```text
├── src/                # Preact UI, 2D Canvas renderer, overworld combat & 14-primitive STG engine
├── server/             # WorldRepo VCS, pi-durable 4-agent orchestrator, QuickJS-WASM sandbox & SSE server
├── shared/             # Shared types, tile/prefab/biome catalogs, gsk_check validators & questFlow
├── seed/               # Frozen starter scope, world-agent charter, auto-generated SDK & Touhou lore
├── tools/              # SDK doc generator (gen-sdk-docs.ts) & pixel art preview forge
├── scripts/playtest/   # Zero-dependency headless Chrome CDP playtest helpers
├── docs/               # Architecture, pixel art pipeline, devlog & roadmap
└── tests/              # Vitest suites (invariants, combat/STG, quests/UI, QuickJS sandbox, server lifecycle)
```

| Command | Description |
|---|---|
| `npm run dev` | Run Vite client (`:5173`) and Node Agent server (`:8787`) |
| `npm run typecheck` | Run TypeScript type check (`tsc --noEmit`) |
| `npm test` | Run all Vitest test suites |
| `npm run build` | Type-check and build production bundle (`dist/`) |
| `npm run gen:docs` | Regenerate `seed/sdk/index.d.ts` and `seed/sdk/tiles.md` |

## Documentation & Disclaimer

- **Docs**: [`seed/SEED_SCOPE.md`](./seed/SEED_SCOPE.md) · [`AGENTS.md`](./AGENTS.md) · [`seed/AGENTS.md`](./seed/AGENTS.md) · [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) · [`docs/ART.md`](./docs/ART.md) · [`docs/DEVLOG.md`](./docs/DEVLOG.md) · [`seed/sdk/tiles.md`](./seed/sdk/tiles.md)
- **Disclaimer**: Non-commercial fan work based on the *Touhou Project* by **Team Shanghai Alice (ZUN)**.
