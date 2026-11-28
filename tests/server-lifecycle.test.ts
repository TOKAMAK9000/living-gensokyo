/**
 * Wave 2b 服务端生命周期与 Agent 运行态测试套件（0-API 确定性验证）：
 * - Issue #1 (AC-1.1..1.5): 开局中断检测、前后端就绪口径对齐、阶段幂等恢复与零开销守卫
 * - Issue #3 (AC-3.4): 服务端自由对话中止/跨战役隔离
 * - Issue #4 (AC-4.3, AC-4.5): HTTP 回滚非法 targetId 400、noop 检测与 runtimeOverlay 同步
 * - Issue #6 (AC-6.3, AC-6.5, AC-6.8): WorldRuntimeState customState/combatModifiers 持久化、
 *   QuickJS-WASM 实时源码执行（含回滚后零陈旧缓存证明）、HTTP 端点与 Prompt 契约
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixedShrineOriginChunk } from "../shared/world/shrineOrigin";
import { chunkDataToSourceTS } from "../shared/world/serialize";
import { ChunkData, RegionsData, StoryData } from "../shared/world/types";
import { WorldRepo } from "../server/repo";
import { CompiledWorld, checkWorkingTree } from "../server/compiler";
import {
  WorldRuntimeState,
  isDirectorInitReady,
  resolveOpeningResumeStep,
  runOpeningSequence,
  shouldResumeOpeningOnRestore,
} from "../server/worldRuntime";
import {
  executeMechanicActionLive,
  executeMechanicHooksLive,
  invokeUIEventLive,
  renderUIPanelLive,
  server,
  setOpeningKickoffOverride,
} from "../server/index";
import { buildRoleSystemPrompt, CampaignContext } from "../server/agents";

const SAMPLE_REGIONS: RegionsData = {
  start: { chunk: [0, 0], tile: [7, 9] },
  bounds: { minX: -4, minY: -4, maxX: 4, maxY: 4 },
  regions: [
    { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起点" },
    { id: "misty_lake", name: "雾之湖", biome: "lake", center: [0, -1], radius: 1.5, description: "北侧湖泊" },
  ],
};

const SAMPLE_STORY: StoryData = {
  gameId: "th06",
  title: "红雾异变测试剧目",
  premise: "用于 0-API 生命周期测试",
  adaptation: ["测试"],
  chapters: [{ id: "ch1", title: "第一章", regions: ["hakurei_shrine", "misty_lake"], summary: "s", objectives: ["o"], minutes: 10 }],
  questChain: [
    {
      id: "q_lake",
      chapterIndex: 0,
      track: "main",
      title: "探查北侧湖畔",
      description: "前往雾之湖",
      targetRegion: "misty_lake",
      targetChunk: [0, -1],
      targetName: "雾之湖",
      completeFlag: "flag_lake",
      hint: "向北出发",
    },
  ],
  origin: "agent",
};

function makeOriginWithNpc(): ChunkData {
  const origin = createFixedShrineOriginChunk();
  return {
    ...origin,
    origin: "agent",
    entities: [
      {
        id: "ent_marisa_opening",
        actorId: "marisa",
        kind: "npc",
        name: "雾雨魔理沙",
        x: 8,
        y: 8,
        marker: "!",
        appearance: { sprite: "marisa", hair: "#ffd166", outfit: "#2b2d42", accent: "#fff", hat: "witch" },
        dialogue: [{ speaker: "雾雨魔理沙", text: "走，去北边看看！" }],
      },
    ],
  };
}

function makeNeighborChunk(cx: number, cy: number): ChunkData {
  const origin = createFixedShrineOriginChunk();
  return { ...origin, cx, cy, region: "misty_lake", title: "雾之湖畔", origin: "agent", entities: [] };
}

describe("Issue #1: Opening Resume Detection, Alignment & Phase-Idempotent Runner (AC-1.1..1.5)", () => {
  it("AC-1.1 & AC-1.2: resolveOpeningResumeStep and isDirectorInitReady match across all 4 partial states", () => {
    const emptyOrigin = createFixedShrineOriginChunk();
    const north = makeNeighborChunk(0, -1);
    const populatedOrigin = makeOriginWithNpc();

    const phase0: CompiledWorld = { regions: null, story: null, chunks: { "0,0": emptyOrigin }, mechanics: {}, panels: {} };
    const phase1Done: CompiledWorld = { regions: SAMPLE_REGIONS, story: SAMPLE_STORY, chunks: { "0,0": emptyOrigin }, mechanics: {}, panels: {} };
    const phase12Done: CompiledWorld = {
      regions: SAMPLE_REGIONS,
      story: SAMPLE_STORY,
      chunks: { "0,0": emptyOrigin, "0,-1": north },
      mechanics: {},
      panels: {},
    };
    const ready: CompiledWorld = {
      regions: SAMPLE_REGIONS,
      story: SAMPLE_STORY,
      chunks: { "0,0": populatedOrigin, "0,-1": north },
      mechanics: {},
      panels: {},
    };

    expect(resolveOpeningResumeStep(phase0)).toBe("plan_world");
    expect(resolveOpeningResumeStep(phase1Done)).toBe("bootstrap_first_chunk");
    expect(resolveOpeningResumeStep(phase12Done)).toBe("populate_origin");
    expect(resolveOpeningResumeStep(ready)).toBe("ready");

    // Critical AC-1.2 alignment: Phase 2 done (chunks > 1) but (0,0) still has 0 entities MUST be false!
    expect(isDirectorInitReady(phase0, false)).toBe(false);
    expect(isDirectorInitReady(phase1Done, false)).toBe(false);
    expect(isDirectorInitReady(phase12Done, false)).toBe(false);
    expect(isDirectorInitReady(ready, true)).toBe(false);
    expect(isDirectorInitReady(ready, false)).toBe(true);
  });

  it("AC-1.4: shouldResumeOpeningOnRestore enforces zero-spend guards", () => {
    const emptyOrigin = createFixedShrineOriginChunk();
    const incomplete: CompiledWorld = { regions: SAMPLE_REGIONS, story: SAMPLE_STORY, chunks: { "0,0": emptyOrigin } };
    const ready: CompiledWorld = { regions: SAMPLE_REGIONS, story: SAMPLE_STORY, chunks: { "0,0": makeOriginWithNpc() } };

    expect(shouldResumeOpeningOnRestore(incomplete, { hasApiKey: true, agentsPaused: false, hasFatalLlmError: false })).toBe(true);
    expect(shouldResumeOpeningOnRestore(incomplete, { hasApiKey: false, agentsPaused: false, hasFatalLlmError: false })).toBe(false);
    expect(shouldResumeOpeningOnRestore(incomplete, { hasApiKey: true, agentsPaused: true, hasFatalLlmError: false })).toBe(false);
    expect(shouldResumeOpeningOnRestore(incomplete, { hasApiKey: true, agentsPaused: false, hasFatalLlmError: true })).toBe(false);
    expect(shouldResumeOpeningOnRestore(ready, { hasApiKey: true, agentsPaused: false, hasFatalLlmError: false })).toBe(false);
  });

  it("AC-1.3 & AC-1.5: runOpeningSequence is phase-idempotent across Phase 0, Phase 1 done, Phase 1+2 done, already ready, and paused", async () => {
    const runFrom = async (initial: CompiledWorld, opts?: { paused?: boolean; populateViaFallback?: boolean }) => {
      let state: CompiledWorld = { ...initial, chunks: { ...initial.chunks } };
      const calls: string[] = [];
      const res = await runOpeningSequence({
        getCompiled: () => state,
        isAborted: () => false,
        isPausedOrFatal: () => Boolean(opts?.paused),
        runPlanWorld: async () => {
          calls.push("plan_world");
          state = { ...state, regions: SAMPLE_REGIONS, story: SAMPLE_STORY };
          return { ok: true, touched: ["map/regions.ts", "bible/story.ts"] };
        },
        runBootstrapChunk: async (cx, cy) => {
          calls.push(`bootstrap:${cx},${cy}`);
          state = { ...state, chunks: { ...state.chunks, [`${cx},${cy}`]: makeNeighborChunk(cx, cy) } };
          return { ok: true, touched: [`map/chunks/c_${cx}_${cy}.chunk.ts`] };
        },
        runPopulateOrigin: async () => {
          calls.push("populate_origin");
          if (!opts?.populateViaFallback) {
            state = { ...state, chunks: { ...state.chunks, "0,0": makeOriginWithNpc() } };
          }
          return { ok: true, touched: ["map/chunks/c_0_0.chunk.ts"] };
        },
        runOriginFallbackBuilder: async () => {
          calls.push("origin_fallback");
          state = { ...state, chunks: { ...state.chunks, "0,0": makeOriginWithNpc() } };
          return { ok: true, touched: ["map/chunks/c_0_0.chunk.ts"] };
        },
        applyCommit: async () => {},
      });
      return { res, calls, state };
    };

    const emptyOrigin = createFixedShrineOriginChunk();

    // 1) Phase 0 -> runs 1 -> 2 -> 3
    const r0 = await runFrom({ regions: null, story: null, chunks: { "0,0": emptyOrigin } });
    expect(r0.res.initialStep).toBe("plan_world");
    expect(r0.res.finalStep).toBe("ready");
    expect(r0.calls).toEqual(["plan_world", "bootstrap:0,-1", "populate_origin"]);
    expect(isDirectorInitReady(r0.state, false)).toBe(true);

    // 2) Phase 1 done -> skips Phase 1, runs 2 -> 3
    const r1 = await runFrom({ regions: SAMPLE_REGIONS, story: SAMPLE_STORY, chunks: { "0,0": emptyOrigin } });
    expect(r1.res.initialStep).toBe("bootstrap_first_chunk");
    expect(r1.res.finalStep).toBe("ready");
    expect(r1.calls).toEqual(["bootstrap:0,-1", "populate_origin"]);

    // 3) Phase 1+2 done -> skips 1 & 2, runs ONLY Phase 3
    const r2 = await runFrom({
      regions: SAMPLE_REGIONS,
      story: SAMPLE_STORY,
      chunks: { "0,0": emptyOrigin, "0,-1": makeNeighborChunk(0, -1) },
    });
    expect(r2.res.initialStep).toBe("populate_origin");
    expect(r2.res.finalStep).toBe("ready");
    expect(r2.calls).toEqual(["populate_origin"]);

    // 4) Already ready -> 0 calls
    const r3 = await runFrom({
      regions: SAMPLE_REGIONS,
      story: SAMPLE_STORY,
      chunks: { "0,0": makeOriginWithNpc(), "0,-1": makeNeighborChunk(0, -1) },
    });
    expect(r3.res.initialStep).toBe("ready");
    expect(r3.res.finalStep).toBe("ready");
    expect(r3.calls).toEqual([]);

    // 5) Paused -> 0 calls (zero-spend guard)
    const rPaused = await runFrom({ regions: null, story: null, chunks: { "0,0": emptyOrigin } }, { paused: true });
    expect(rPaused.calls).toEqual([]);
    expect(rPaused.res.finalStep).toBe("plan_world");

    // 6) Fallback builder only triggers if populate_origin left (0,0) empty
    const rFallback = await runFrom(
      { regions: SAMPLE_REGIONS, story: SAMPLE_STORY, chunks: { "0,0": emptyOrigin, "0,-1": makeNeighborChunk(0, -1) } },
      { populateViaFallback: true },
    );
    expect(rFallback.calls).toEqual(["populate_origin", "origin_fallback"]);
    expect(rFallback.res.finalStep).toBe("ready");
  });
});

describe("Issue #6: WorldRuntimeState customState/combatModifiers & Live QuickJS Execution (AC-6.3, AC-6.5, AC-6.8)", () => {
  const MECH_V1 = `
import { defineMechanic } from "../sdk";
export default defineMechanic({
  id: "mist_lens",
  title: "红雾灵镜",
  description: "V1 可执行机制",
  initialState: { stacks: 1 },
  gauges: [{ id: "mist", label: "红雾", min: 0, max: 100, initial: 40 }],
  actions: [
    {
      id: "pulse",
      name: "灵镜脉冲",
      desc: "增幅攻击力",
      run(ctx, payload) {
        const add = typeof payload?.add === "number" ? payload.add : 1;
        const next = (typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0) + add;
        return {
          state: { stacks: next, version: "v1" },
          gaugeDelta: { mist: 10 },
          combatModifiers: { playerDamageMultiplier: 1.2, label: "V1透镜" },
          logMessage: "V1脉冲:" + next,
        };
      },
    },
  ],
  hooks: {
    onChunkEnter(ctx) {
      return { state: { entered: ctx.player.cx + "," + ctx.player.cy }, gaugeDelta: { mist: 5 } };
    },
    onDialogue(ctx) {
      return { flags: { talked_via_hook: true }, state: { lastSpeaker: ctx.event?.speaker ?? "" } };
    },
    onEvent(ctx) {
      if (ctx.event?.type === "combat_enemy_defeated") {
        return { state: { kills: ((ctx.state.kills as number) || 0) + 1 } };
      }
      return {};
    },
    onCombatModifier(ctx) {
      const m = ctx.gauges.mist ?? 0;
      return { playerSpeedMultiplier: m >= 45 ? 1.3 : 1.05, label: "V1雾速" };
    },
  },
});`;

  const MECH_V2 = MECH_V1
    .replace(`version: "v1"`, `version: "v2"`)
    .replace(`playerDamageMultiplier: 1.2, label: "V1透镜"`, `playerDamageMultiplier: 2.5, label: "V2透镜"`)
    .replace(`"V1脉冲:"`, `"V2脉冲:"`);

  const UI_V1 = `
import { defineUI } from "../sdk";
export default defineUI({
  id: "mist_hud",
  buttonLabel: "[L] 灵镜",
  shortcutKey: "l",
  title: "红雾灵镜 HUD",
  mechanicId: "mist_lens",
  overrideSlot: "hud",
  render(ctx) {
    const stacks = typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0;
    return {
      type: "col",
      children: [
        { type: "text", text: "UI-V1 stacks=" + stacks + " mist=" + (ctx.gauges.mist ?? 0) },
        { type: "button", label: "+2", action: "boost", payload: { n: 2 } },
      ],
    };
  },
  onEvent(ev, ctx) {
    if (ev.action === "boost") {
      const n = typeof ev.payload?.n === "number" ? ev.payload.n : 1;
      const next = (typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0) + n;
      return {
        state: { stacks: next },
        gaugeDelta: { mist: 15 },
        combatModifiers: { playerDamageMultiplier: 1.5, label: "UI增幅" },
        logMessage: "UI提升层数至" + next,
      };
    }
    return { ok: false, error: "unknown_action" };
  },
});`;

  const UI_V2 = UI_V1.replace(`"UI-V1 stacks="`, `"UI-V2 stacks="`);

  it("AC-6.3: WorldRuntimeState persists, restores, clamps, and resets customState + combatModifiers via applyMechanicPatch", () => {
    const origin = createFixedShrineOriginChunk();
    const compiled: CompiledWorld = {
      regions: SAMPLE_REGIONS,
      story: SAMPLE_STORY,
      chunks: { "0,0": origin },
      mechanics: {
        mist_lens: {
          id: "mist_lens",
          title: "红雾灵镜",
          description: "d",
          initialState: { stacks: 1 },
          gauges: [{ id: "mist", label: "红雾", min: 0, max: 100, initial: 40 }],
          origin: "agent",
        },
      },
      panels: {},
    };

    const rt = new WorldRuntimeState("reimu");
    const res = rt.applyMechanicPatch(compiled, "mist_lens", {
      state: { stacks: 4, active: true },
      gaugeDelta: { mist: 90 }, // 40 + 90 -> clamped to 100
      flags: { f_alpha: true, f_beta: true },
      giveItems: [{ id: "it_1", name: "符咒", kind: "charm", desc: "d" }],
      addClues: [{ id: "cl_1", title: "雾痕", region: "misty_lake", summary: "s" }],
      combatModifiers: { playerDamageMultiplier: 9.9, playerSpeedMultiplier: 1.4, label: "超载" },
      effects: [{ type: "prioritize_destination", regionId: "misty_lake", reason: "灵镜锁定" }],
      logMessage: "超载完成",
    });

    expect(res.overlayChanged).toBe(true);
    expect(rt.customState.mist_lens).toEqual({ stacks: 4, active: true });
    expect(rt.player.gauges.mist).toBe(100);
    expect(rt.player.flags).toContain("f_alpha");
    expect(rt.player.inventory.some((i) => i.id === "it_1")).toBe(true);
    expect(rt.player.clues.some((c) => c.id === "cl_1")).toBe(true);
    expect(rt.combatModifiers?.playerDamageMultiplier).toBe(4.0);
    expect(rt.combatModifiers?.playerSpeedMultiplier).toBe(1.4);
    expect(rt.priorityDestinations.some((d) => d.regionId === "misty_lake")).toBe(true);

    // Overlay round-trip into a fresh WorldRuntimeState
    const overlay = rt.getRuntimeOverlay();
    expect(overlay.customState?.mist_lens).toEqual({ stacks: 4, active: true });
    expect(overlay.combatModifiers?.playerDamageMultiplier).toBe(4.0);

    const rt2 = new WorldRuntimeState("reimu");
    rt2.restoreRuntimeOverlay(overlay);
    expect(rt2.customState.mist_lens).toEqual({ stacks: 4, active: true });
    expect(rt2.combatModifiers?.playerSpeedMultiplier).toBe(1.4);

    // Consume item & unset flag
    rt.applyMechanicPatch(compiled, "mist_lens", {
      flags: { f_alpha: false },
      consumeItemIds: ["it_1"],
      gaugeSet: { mist: -50 }, // clamped to 0
    });
    expect(rt.player.flags).not.toContain("f_alpha");
    expect(rt.player.inventory.some((i) => i.id === "it_1")).toBe(false);
    expect(rt.player.gauges.mist).toBe(0);

    // Reset clears customState and combatModifiers
    rt.reset("marisa");
    expect(rt.customState).toEqual({});
    expect(rt.combatModifiers).toBeNull();
  });

  it("AC-6.3 & AC-6.5: live QuickJS execution reads repo.readFile directly and immediately reverts after repo.rollback()", async () => {
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(createFixedShrineOriginChunk()),
    });
    const wt1 = repo.checkoutWorkingTree();
    wt1.write("mechanics/mist_lens.ts", MECH_V1);
    wt1.write("ui/mist_hud.ui.ts", UI_V1);
    const chk1 = await checkWorkingTree(wt1);
    expect(chk1.ok).toBe(true);
    repo.commitWorkingTree(wt1, "v1 mech+ui", "rulesmith", "stable");

    // Commit V2 on top of V1
    const wt2 = repo.checkoutWorkingTree();
    wt2.write("mechanics/mist_lens.ts", MECH_V2);
    wt2.write("ui/mist_hud.ui.ts", UI_V2);
    const chk2 = await checkWorkingTree(wt2);
    expect(chk2.ok).toBe(true);
    repo.commitWorkingTree(wt2, "v2 mech+ui", "rulesmith", "probation");

    const rt = new WorldRuntimeState("reimu");

    // Execute V2 live
    const actV2 = await executeMechanicActionLive(repo, chk2.compiled, rt, {
      mechanicId: "mist_lens",
      actionId: "pulse",
      payload: { add: 2 },
    });
    expect(actV2.ok).toBe(true);
    expect(actV2.executedCode).toBe(true);
    expect(actV2.patch?.combatModifiers?.playerDamageMultiplier).toBe(2.5);
    expect(rt.customState.mist_lens?.version).toBe("v2");
    expect(rt.customState.mist_lens?.stacks).toBe(3);

    const uiV2 = await renderUIPanelLive(repo, chk2.compiled, rt, { slot: "hud" });
    expect(uiV2.ok).toBe(true);
    expect(uiV2.tree?.type === "col" && uiV2.tree.children?.[0]?.type === "text" && uiV2.tree.children[0].text).toContain("UI-V2 stacks=3");

    // Hooks execute live (onChunkEnter + onDialogue + onEvent + onCombatModifier)
    const hookChunk = await executeMechanicHooksLive(repo, chk2.compiled, rt, {
      evType: "player_move_chunk",
      cx: 0,
      cy: -1,
    });
    expect(hookChunk.hookPatches.some((h) => h.hook === "onChunkEnter")).toBe(true);
    expect(hookChunk.hookPatches.some((h) => h.hook === "onCombatModifier")).toBe(true);
    expect(rt.combatModifiers?.playerSpeedMultiplier).toBe(1.3);

    const hookDlg = await executeMechanicHooksLive(repo, chk2.compiled, rt, {
      evType: "dialogue_choice",
      cx: 0,
      cy: 0,
      entityName: "琪露诺",
    });
    expect(hookDlg.hookPatches.some((h) => h.hook === "onDialogue")).toBe(true);
    expect(rt.player.flags).toContain("talked_via_hook");

    // UI event mutates state & re-renders
    const uiEv = await invokeUIEventLive(repo, chk2.compiled, rt, {
      panelId: "mist_hud",
      event: { action: "boost", payload: { n: 2 } },
    });
    expect(uiEv.ok).toBe(true);
    expect(rt.customState.mist_lens?.stacks).toBe(5);
    expect(uiEv.tree?.type === "col" && uiEv.tree.children?.[0]?.type === "text" && uiEv.tree.children[0].text).toContain("UI-V2 stacks=5");

    // ROLLBACK to V1 -> must immediately execute V1 source with ZERO stale JS cache!
    repo.rollback(undefined, "revert to v1");
    const chkAfterRb = await checkWorkingTree(repo.checkoutWorkingTree(repo.head));
    const actAfterRb = await executeMechanicActionLive(repo, chkAfterRb.compiled, rt, {
      mechanicId: "mist_lens",
      actionId: "pulse",
      payload: { add: 1 },
    });
    expect(actAfterRb.ok).toBe(true);
    expect(actAfterRb.patch?.combatModifiers?.playerDamageMultiplier).toBe(1.2);
    expect(rt.customState.mist_lens?.version).toBe("v1");

    const uiAfterRb = await renderUIPanelLive(repo, chkAfterRb.compiled, rt, { panelId: "mist_hud" });
    expect(uiAfterRb.ok).toBe(true);
    expect(uiAfterRb.tree?.type === "col" && uiAfterRb.tree.children?.[0]?.type === "text" && uiAfterRb.tree.children[0].text).toContain("UI-V1 stacks=6");
  });
});

describe("HTTP Server Lifecycle & Agent Runtime Endpoints (0-API, AC-1.3, AC-3.4, AC-4.3, AC-4.5, AC-6.3, AC-6.5, AC-6.8)", () => {
  let baseUrl = "";

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("AC-1.3, AC-4.3, AC-4.5, AC-6.3, AC-6.5: restore, rollback (400/noop), mechanics/execute, player/event, ui/render, ui/event", async () => {
    const testRepo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(createFixedShrineOriginChunk()),
    }, "genesis");
    const wt = testRepo.checkoutWorkingTree();
    wt.write(
      "mechanics/http_mech.ts",
      `import { defineMechanic } from "../sdk";
export default defineMechanic({
  id: "http_mech",
  title: "HTTP机制",
  description: "d",
  initialState: { count: 0 },
  gauges: [{ id: "g", label: "G", min: 0, max: 100, initial: 25 }],
  actions: [{
    id: "bump",
    name: "提升",
    desc: "d",
    run(ctx, payload) {
      const inc = typeof payload?.inc === "number" ? payload.inc : 1;
      const count = (typeof ctx.state.count === "number" ? ctx.state.count : 0) + inc;
      return { state: { count }, gaugeDelta: { g: 5 }, combatModifiers: { playerDamageMultiplier: 1.5, label: "HTTP增伤" } };
    },
  }],
  hooks: {
    onEvent(ctx) {
      if (ctx.event?.type === "custom_event") return { state: { seenCustom: true } };
      return {};
    },
  },
});`,
    );
    wt.write(
      "ui/http_ui.ui.ts",
      `import { defineUI } from "../sdk";
export default defineUI({
  id: "http_ui",
  buttonLabel: "HTTP面板",
  title: "HTTP面板",
  mechanicId: "http_mech",
  overrideSlot: "combat",
  render(ctx) {
    return { type: "text", text: "count=" + (ctx.state.count ?? 0) };
  },
  onEvent(ev, ctx) {
    if (ev.action === "inc") {
      return { state: { count: (typeof ctx.state.count === "number" ? ctx.state.count : 0) + 10 } };
    }
    return {};
  },
});`,
    );
    testRepo.commitWorkingTree(wt, "add http mech + ui", "rulesmith", "probation");

    // 1) POST /api/repo/restore with gameId + pauseAgents=true (0 API calls) + customState overlay
    const restoreRes = await fetch(`${baseUrl}/api/repo/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        snapshot: testRepo.snapshot(),
        gameId: "th07",
        character: "marisa",
        pauseAgents: true,
        runtimeOverlay: {
          departedEntityIds: [],
          castRelocations: [],
          dynamicQuests: [],
          priorityTargets: [],
          customState: { http_mech: { count: 2 } },
        },
      }),
    }).then((r) => r.json());
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.gameId).toBe("th07");
    expect(restoreRes.openingResumed).toBe(false);
    expect(restoreRes.openingStage).toBe("plan_world");
    expect(restoreRes.runtimeOverlay?.customState?.http_mech?.count).toBe(2);

    // 2) POST /api/mechanics/execute -> runs real QuickJS code
    const execRes = await fetch(`${baseUrl}/api/mechanics/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mechanicId: "http_mech", actionId: "bump", payload: { inc: 3 } }),
    }).then((r) => r.json());
    expect(execRes.ok).toBe(true);
    expect(execRes.executedCode).toBe(true);
    expect(execRes.customState?.http_mech?.count).toBe(5);
    expect(execRes.combatModifiers?.playerDamageMultiplier).toBe(1.5);

    // 3) POST /api/player/event -> runs matching mechanic hooks
    const evRes = await fetch(`${baseUrl}/api/player/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "custom_event", summary: "ping", cx: 0, cy: 0 }),
    }).then((r) => r.json());
    expect(evRes.ok).toBe(true);
    expect(evRes.customState?.http_mech?.seenCustom).toBe(true);
    expect(Array.isArray(evRes.hookPatches)).toBe(true);
    expect(evRes.hookPatches.length).toBeGreaterThan(0);

    // 4) POST /api/ui/render & POST /api/ui/event
    const renderRes = await fetch(`${baseUrl}/api/ui/render`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slot: "combat" }),
    }).then((r) => r.json());
    expect(renderRes.ok).toBe(true);
    expect(renderRes.tree).toEqual({ type: "text", text: "count=5" });

    const uiEvRes = await fetch(`${baseUrl}/api/ui/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ panelId: "http_ui", event: { action: "inc" } }),
    }).then((r) => r.json());
    expect(uiEvRes.ok).toBe(true);
    expect(uiEvRes.customState?.http_mech?.count).toBe(15);
    expect(uiEvRes.tree).toEqual({ type: "text", text: "count=15" });

    // 5) POST /api/repo/rollback: unknown targetId -> HTTP 400
    const badRb = await fetch(`${baseUrl}/api/repo/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: "nonexistent_commit_id" }),
    });
    expect(badRb.status).toBe(400);
    const badRbJson = await badRb.json();
    expect(badRbJson.ok).toBe(false);

    // 6) Valid rollback -> noop: false, then rollback at genesis -> noop: true
    const rb1 = await fetch(`${baseUrl}/api/repo/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "back to genesis" }),
    }).then((r) => r.json());
    expect(rb1.ok).toBe(true);
    expect(rb1.noop).toBe(false);
    expect(rb1.runtimeOverlay).toBeDefined();
    expect(rb1.compiled.mechanics?.http_mech).toBeUndefined();

    const rb2 = await fetch(`${baseUrl}/api/repo/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "second rollback at genesis" }),
    }).then((r) => r.json());
    expect(rb2.ok).toBe(true);
    expect(rb2.noop).toBe(true);
    expect(rb2.head).toBe(rb1.head);
  });

  it("AC-3.4: /api/dialogue/respond skips ALL worldRuntime mutations on client abort or campaignSeq change (0-API local mock)", async () => {
    // 准备含 1 个 NPC 实体的本地快照
    const originWithNpc = makeOriginWithNpc();
    const snapRepo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(originWithNpc),
    }, "dialogue-test-snap");
    const snapshot = snapRepo.snapshot();

    // 搭一个纯本地延迟响应 mock LLM 端点（零外部网络/零 API 费用）
    const replyHolder: { fn: (() => void) | null } = { fn: null };
    let mockRequestSeen: (() => void) | null = null;
    let mockRequestClosed: (() => void) | null = null;
    const mockLlm = http.createServer((req, res) => {
      mockRequestSeen?.();
      req.on("close", () => mockRequestClosed?.());
      const sendReply = () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "这是迟到的旧会话回复",
                    clue: { id: "stale_clue", title: "过期线索", region: "hakurei_shrine", summary: "不应写入" },
                    wakeDirector: false,
                  }),
                },
              },
            ],
          }),
        );
      };
      replyHolder.fn = sendReply;
    });
    await new Promise<void>((resolve) => mockLlm.listen(0, "127.0.0.1", () => resolve()));
    const mockPort = (mockLlm.address() as AddressInfo).port;

    const prevKey = process.env.DEEPSEEK_API_KEY;
    const prevBase = process.env.DEEPSEEK_BASE_URL;
    process.env.DEEPSEEK_API_KEY = "test-local-mock-only";
    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${mockPort}/v1`;

    try {
      // 恢复快照（暂停后台 Agent）
      await fetch(`${baseUrl}/api/repo/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshot, pauseAgents: true }),
      });

      // Case A: 客户端中途 abort -> 服务端不得向 worldRuntime 写入任何对话事件或效果
      const seenA = new Promise<void>((resolve) => { mockRequestSeen = resolve; });
      const ac = new AbortController();
      const reqA = fetch(`${baseUrl}/api/dialogue/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({ cx: 0, cy: 0, entityId: "ent_marisa_opening", message: "你好" }),
      }).catch(() => null);
      await seenA;
      const closedA = new Promise<void>((resolve) => { mockRequestClosed = resolve; });
      ac.abort();
      await reqA;
      await Promise.race([closedA, new Promise((r) => setTimeout(r, 400))]);
      replyHolder.fn?.();
      await new Promise((r) => setTimeout(r, 50));

      const stateAfterAbort = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      const dlgEventsA = (stateAfterAbort.eventQueue ?? []).filter((e: { type?: string }) => e.type === "dialogue_free_input");
      expect(dlgEventsA).toHaveLength(0);

      // Case B: 对话在途时切换/恢复新战役（campaignSeq 递增）-> 旧回复返回后不得污染新世界运行态
      const seenB = new Promise<void>((resolve) => { mockRequestSeen = resolve; });
      const reqB = fetch(`${baseUrl}/api/dialogue/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cx: 0, cy: 0, entityId: "ent_marisa_opening", message: "跨战役消息" }),
      }).catch(() => null);
      await seenB;

      // 在回复返回之前执行 restore，递增 campaignSeq 并重置 worldRuntime
      await fetch(`${baseUrl}/api/repo/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshot, pauseAgents: true }),
      });

      // 放行旧 mock 回复
      replyHolder.fn?.();
      await Promise.race([reqB, new Promise((r) => setTimeout(r, 120))]);

      const stateAfterSwitch = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      const dlgEventsB = (stateAfterSwitch.eventQueue ?? []).filter((e: { type?: string }) => e.type === "dialogue_free_input");
      expect(dlgEventsB).toHaveLength(0);
    } finally {
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.DEEPSEEK_BASE_URL;
      else process.env.DEEPSEEK_BASE_URL = prevBase;
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    }
  });

  it("AC-6.8: Rulesmith & Interface prompts document real executable mechanics and custom/overridable UI cleanly", () => {
    const repo = new WorldRepo({ "sdk/tiles.md": "# Tiles", "lore/games/th06.md": "红魔乡" });
    const camp: CampaignContext = {
      campaignId: "c_prompt_test",
      character: "reimu",
      game: {
        id: "th06", number: 6, titleJa: "東方紅魔郷", titleZh: "东方红魔乡",
        year: 2002, tagline: "", incident: "红雾异变", season: "夏",
        protagonists: ["博丽灵梦", "雾雨魔理沙"], regions: [], file: "th06.md",
      },
    };
    const rulesPrompt = buildRoleSystemPrompt("rulesmith", camp, repo);
    expect(rulesPrompt).toContain("actions[].run");
    expect(rulesPrompt).toContain("onCombatModifier");
    expect(rulesPrompt).toContain("CombatRuleModifiers");
    expect(rulesPrompt).toContain("onChunkEnter");

    const uiPrompt = buildRoleSystemPrompt("interface", camp, repo);
    expect(uiPrompt).toContain("render(ctx)");
    expect(uiPrompt).toContain("onEvent(ev, ctx)");
    expect(uiPrompt).toContain("AgentUINode");
    expect(uiPrompt).toContain("AgentCanvasOp");
    expect(uiPrompt).toContain("overrideSlot");
    expect(uiPrompt).toContain("overrideMode");

    // Clarifies playerDefenseMultiplier sign (>1 tankier / less damage taken)
    expect(rulesPrompt).toContain("playerDefenseMultiplier");
    expect(rulesPrompt).toContain(">1");
  });

  it("Regression: invokeUIEventLive re-render sees newly given items & updated gauges despite stale clientContext", async () => {
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(createFixedShrineOriginChunk()),
    });
    const wt = repo.checkoutWorkingTree();
    wt.write(
      "mechanics/forge_mech.ts",
      `import { defineMechanic } from "../sdk";
export default defineMechanic({
  id: "forge_mech",
  title: "炼成炉",
  description: "d",
  gauges: [{ id: "heat", label: "炉温", min: 0, max: 100, initial: 20 }],
});`,
    );
    wt.write(
      "ui/forge_panel.ui.ts",
      `import { defineUI } from "../sdk";
export default defineUI({
  id: "forge_panel",
  buttonLabel: "炼成炉",
  title: "炼成炉",
  mechanicId: "forge_mech",
  render(ctx) {
    const ids = ctx.inventory.map((i) => i.id).join(",");
    return { type: "text", text: "hp=" + (ctx.player.hp ?? 0) + "|heat=" + (ctx.gauges.heat ?? 0) + "|items=" + ids };
  },
  onEvent(ev) {
    if (ev.action === "craft") {
      return {
        gaugeDelta: { heat: 30 },
        giveItems: [{ id: "forged_charm", name: "炼成护符", kind: "charm", desc: "刚锻造完成" }],
      };
    }
    return {};
  },
});`,
    );
    const chk = await checkWorkingTree(wt);
    expect(chk.ok).toBe(true);
    repo.commitWorkingTree(wt, "forge panel", "interface", "stable");

    const rt = new WorldRuntimeState("reimu");
    // 模拟前端传来事件前的旧 clientContext（空背包、旧炉温 20，但带非变异提示 hp=5）
    const staleClientContext = {
      player: { hp: 5, maxHp: 6 },
      gauges: { heat: 20 },
      inventory: [],
      flags: {},
    };
    const res = await invokeUIEventLive(repo, chk.compiled, rt, {
      panelId: "forge_panel",
      event: { action: "craft" },
      clientContext: staleClientContext,
    });
    expect(res.ok).toBe(true);
    expect(rt.player.gauges.heat).toBe(50);
    expect(rt.player.inventory.some((i) => i.id === "forged_charm")).toBe(true);
    // 重渲染必须看到更新后的 heat=50 与新道具 forged_charm，同时保留非变异提示 hp=5！
    expect(res.tree).toEqual({ type: "text", text: "hp=5|heat=50|items=forged_charm" });
  });

  it("Regression: repeated identical onCombatModifier produces 0 redundant patches and strips non-modifier side effects", async () => {
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(createFixedShrineOriginChunk()),
    });
    const wt = repo.checkoutWorkingTree();
    wt.write(
      "mechanics/steady_aura.ts",
      `import { defineMechanic } from "../sdk";
export default defineMechanic({
  id: "steady_aura",
  title: "恒定结界",
  description: "d",
  hooks: {
    onCombatModifier() {
      return {
        combatModifiers: { playerDefenseMultiplier: 1.5, label: "坚壁" },
        flags: { rogue_flag: true },
        logMessage: "不应由 onCombatModifier 写入",
      };
    },
  },
});`,
    );
    const chk = await checkWorkingTree(wt);
    expect(chk.ok).toBe(true);
    repo.commitWorkingTree(wt, "steady aura", "rulesmith", "stable");

    const rt = new WorldRuntimeState("reimu");

    // 首次调用：combatModifiers 从 null -> 1.5，产生 1 个补丁且剥离 rogue_flag/logMessage
    const first = await executeMechanicHooksLive(repo, chk.compiled, rt, {
      evType: null,
      cx: 0,
      cy: 0,
    });
    expect(first.overlayChanged).toBe(true);
    expect(first.hookPatches).toHaveLength(1);
    expect(rt.combatModifiers?.playerDefenseMultiplier).toBe(1.5);
    expect(rt.player.flags).not.toContain("rogue_flag");
    expect(rt.getRecentEvents(10)).toHaveLength(0);

    // 二次相同调用：combatModifiers 未变化，产生 0 个冗余补丁与 overlayChanged === false
    const second = await executeMechanicHooksLive(repo, chk.compiled, rt, {
      evType: null,
      cx: 0,
      cy: 0,
    });
    expect(second.overlayChanged).toBe(false);
    expect(second.hookPatches).toHaveLength(0);
  });

  it("Regression: POST /api/repo/restore without snapshot resumes incomplete opening when unpaused and respects pauseAgents", async () => {
    const emptyRepo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(createFixedShrineOriginChunk()),
    }, "incomplete-opening");

    // 先装入一个未完成开局的快照并暂停
    await fetch(`${baseUrl}/api/repo/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot: emptyRepo.snapshot(), gameId: "th06", pauseAgents: true }),
    });

    const prevKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-local-mock-only";
    const kickedCampaigns: string[] = [];
    setOpeningKickoffOverride((camp) => {
      kickedCampaigns.push(`${camp.game.id}:${camp.character}`);
    });

    try {
      // 1) 无 snapshot 且 pauseAgents: true -> 零开销不触发
      const pausedRes = await fetch(`${baseUrl}/api/repo/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gameId: "th08", character: "marisa", pauseAgents: true }),
      }).then((r) => r.json());
      expect(pausedRes.ok).toBe(true);
      expect(pausedRes.gameId).toBe("th08");
      expect(pausedRes.openingStage).toBe("plan_world");
      expect(pausedRes.openingResumed).toBe(false);
      expect(kickedCampaigns).toHaveLength(0);

      // 解除暂停后再次无 snapshot restore -> 必须恢复中断开局
      await fetch(`${baseUrl}/api/admin/agents`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: false }),
      });

      const resumedRes = await fetch(`${baseUrl}/api/repo/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gameId: "th08", character: "marisa" }),
      }).then((r) => r.json());
      expect(resumedRes.ok).toBe(true);
      expect(resumedRes.openingStage).toBe("plan_world");
      expect(resumedRes.openingResumed).toBe(true);
      expect(kickedCampaigns).toEqual(["th08:marisa"]);
    } finally {
      setOpeningKickoffOverride(null);
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  });
});
