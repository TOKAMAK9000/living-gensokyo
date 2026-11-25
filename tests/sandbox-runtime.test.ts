import { describe, it, expect } from "vitest";
import { WorldRepo, Commit } from "../server/repo";
import {
  evalWorldModuleWithMeta,
  invokeMechanicActionInSandbox,
  invokeMechanicHookInSandbox,
  renderUIInSandbox,
  invokeUIEventInSandbox,
} from "../server/sandbox";
import { checkWorkingTree } from "../server/compiler";
import { createFixedShrineOriginChunk } from "../shared/world/shrineOrigin";
import { chunkDataToSourceTS } from "../shared/world/serialize";
import { AgentRuntimeContext } from "../shared/world/types";
import { clampCombatRuleModifiers, validateAgentUINode } from "../shared/world/validator";

function makeRuntimeCtx(overrides?: Partial<AgentRuntimeContext>): AgentRuntimeContext {
  return {
    player: {
      character: "reimu",
      cx: 1,
      cy: 0,
      tx: 8,
      ty: 8,
      hp: 6,
      maxHp: 6,
      spirit: 80,
      maxSpirit: 100,
      regionId: "misty_lake",
      regionName: "雾之湖",
      chunkTitle: "湖畔栈桥",
    },
    flags: { met_cirno: true },
    gauges: { mist: 45, harmony: 20 },
    inventory: [{ id: "ice_shard", name: "冰晶碎片", kind: "material", desc: "微凉的冰片" }],
    clues: [],
    state: { stacks: 2, mode: "scan" },
    world: {
      regions: [{ id: "misty_lake", name: "雾之湖", biome: "lake", center: [1, 0], radius: 2 }],
      chunks: [{ cx: 0, cy: 0, biome: "shrine_grounds", region: "hakurei_shrine", entityCount: 1, explored: true }],
      activeQuests: [],
      nearbyEntities: [],
      mechanics: [],
    },
    now: 1_700_000_000_000,
    ...overrides,
  };
}

describe("Issue #4: WorldRepo Safe Monotonic Backward Rollback (AC-4.1..4.5)", () => {
  function buildThreeCommitRepo() {
    const repo = new WorldRepo({ "a.txt": "v0" }, "init");
    const c0 = repo.getCommit(repo.head);

    const wt1 = repo.checkoutWorkingTree();
    wt1.write("a.txt", "v1");
    const c1 = repo.commitWorkingTree(wt1, "c1 stable", "builder", "stable");

    const wt2 = repo.checkoutWorkingTree();
    wt2.write("a.txt", "v2-bad");
    const c2 = repo.commitWorkingTree(wt2, "c2 bad", "builder", "probation");

    return { repo, c0, c1, c2 };
  }

  it("AC-4.1 & AC-4.2: consecutive default rollback() walks strictly backward C2 -> C1 -> C0 and never toggles back to C2", () => {
    const { repo, c0, c1, c2 } = buildThreeCommitRepo();

    const r1 = repo.rollback(undefined, "undo c2");
    expect(repo.readFile("a.txt")).toBe("v1");
    expect(r1.revertedTo).toBe(c1.id);
    expect(r1.status).toBe("stable");
    expect(repo.stable).toBe(r1.id);
    expect(repo.getCommit(c2.id).status).toBe("reverted");

    // 2nd rollback must step back to C0, NEVER toggle forward to C2!
    const r2 = repo.rollback(undefined, "undo c1");
    expect(repo.readFile("a.txt")).toBe("v0");
    expect(r2.revertedTo).toBe(c0.id);
    expect(r2.status).toBe("stable");
    expect(repo.stable).toBe(r2.id);
    expect(repo.getCommit(c1.id).status).toBe("reverted");
    expect(repo.getCommit(r1.id).status).toBe("reverted");

    // 3rd rollback at genesis must be an idempotent no-op
    const r3 = repo.rollback(undefined, "undo at root");
    expect(r3.id).toBe(r2.id);
    expect(repo.head).toBe(r2.id);
    expect(repo.readFile("a.txt")).toBe("v0");
    expect(repo.getCommit(c0.id).status).toBe("stable");
  });

  it("AC-4.3: rollback() directly on genesis commit is a safe no-op leaving root stable", () => {
    const repo = new WorldRepo({ "a.txt": "genesis" }, "init");
    const rootId = repo.head;
    const res = repo.rollback(undefined, "try revert root");
    expect(res.id).toBe(rootId);
    expect(repo.head).toBe(rootId);
    expect(repo.stable).toBe(rootId);
    expect(repo.getCommit(rootId).status).toBe("stable");
  });

  it("AC-4.2: rollback after new forward commit on top of revert skips previously reverted commits", () => {
    const { repo, c0, c1 } = buildThreeCommitRepo();
    repo.rollback(undefined, "undo c2"); // now at R1 -> C1
    const wt3 = repo.checkoutWorkingTree();
    wt3.write("a.txt", "v3");
    repo.commitWorkingTree(wt3, "c3", "builder", "probation");

    const r2 = repo.rollback(undefined, "undo c3");
    expect(repo.readFile("a.txt")).toBe("v1");
    expect(r2.revertedTo).toBe(c1.id);

    const r3 = repo.rollback(undefined, "undo c1");
    expect(repo.readFile("a.txt")).toBe("v0");
    expect(r3.revertedTo).toBe(c0.id);
  });

  it("AC-4.4 & AC-4.5: explicit rollback(targetId) to reverted/probation NEVER marks stable; unknown targetId throws", () => {
    const repo = new WorldRepo({ "a.txt": "v0" }, "init");
    const c0 = repo.getCommit(repo.head);

    const wt1 = repo.checkoutWorkingTree();
    wt1.write("a.txt", "v1-probation");
    const c1 = repo.commitWorkingTree(wt1, "c1 probation", "builder", "probation");

    const wt2 = repo.checkoutWorkingTree();
    wt2.write("a.txt", "v2-bad");
    const c2 = repo.commitWorkingTree(wt2, "c2 bad", "builder", "probation");

    // Default rollback from c2 -> c1 (probation): must NOT promote to stable!
    const rProb = repo.rollback(undefined, "back to probation");
    expect(rProb.revertedTo).toBe(c1.id);
    expect(rProb.status).toBe("probation");
    expect(repo.stable).toBe(c0.id);
    expect(repo.getCommit(c2.id).status).toBe("reverted");

    // Explicit rollback to previously reverted commit c2: must stay probation & keep stable at c0!
    const rToReverted = repo.rollback(c2.id, "inspect reverted commit");
    expect(rToReverted.revertedTo).toBe(c2.id);
    expect(rToReverted.status).toBe("probation");
    expect(repo.stable).toBe(c0.id);
    expect(repo.readFile("a.txt")).toBe("v2-bad");

    // Explicit rollback to stable c0: marks intermediate reverted & restores stable
    const rToStable = repo.rollback(c0.id, "back to genesis");
    expect(rToStable.revertedTo).toBe(c0.id);
    expect(rToStable.status).toBe("stable");
    expect(repo.stable).toBe(rToStable.id);
    expect(repo.readFile("a.txt")).toBe("v0");

    // Unknown targetId throws
    expect(() => repo.rollback("c_nonexistent", "bad target")).toThrow(/未知提交/);
  });

  it("AC-4.2 & AC-4.4 regression: explicit rollback(revertedCommitId) never corrupts genesis/ancestor status", () => {
    const repo = new WorldRepo({ "a.txt": "v0" }, "init");
    const c0 = repo.getCommit(repo.head);

    const wt1 = repo.checkoutWorkingTree();
    wt1.write("a.txt", "v1");
    const c1 = repo.commitWorkingTree(wt1, "c1 probation", "builder", "probation");

    // 1) Default rollback: C1 -> C0 (creates R1 with parent=C1, revertedTo=C0)
    const r1 = repo.rollback(undefined, "undo c1");
    expect(r1.revertedTo).toBe(c0.id);
    expect(repo.readFile("a.txt")).toBe("v0");
    expect(repo.getCommit(c1.id).status).toBe("reverted");
    expect(repo.getCommit(c0.id).status).toBe("stable");

    // 2) Explicit rollback back to previously reverted C1: must NOT corrupt C0.status!
    const r2 = repo.rollback(c1.id, "inspect reverted c1");
    expect(r2.revertedTo).toBe(c1.id);
    expect(r2.status).toBe("probation");
    expect(repo.readFile("a.txt")).toBe("v1");
    expect(repo.getCommit(c0.id).status).toBe("stable");

    // 3) Subsequent default rollback from R2 must still cleanly return to genesis C0
    const r3 = repo.rollback(undefined, "back to c0 again");
    expect(r3.revertedTo).toBe(c0.id);
    expect(r3.status).toBe("stable");
    expect(repo.stable).toBe(r3.id);
    expect(repo.readFile("a.txt")).toBe("v0");
    expect(repo.getCommit(c0.id).status).toBe("stable");
  });

  it("AC-4.1: resolveEffectiveCommit handles cycles and snapshot roundtrip preserves revertedTo", () => {
    const { repo, c1 } = buildThreeCommitRepo();
    const r1 = repo.rollback(undefined, "undo c2");
    const snap = repo.snapshot();
    const restored = WorldRepo.fromSnapshot(snap);
    expect(restored.getCommit(r1.id).revertedTo).toBe(c1.id);
    expect(restored.resolveEffectiveCommit(restored.getCommit(r1.id)).id).toBe(c1.id);

    // Simulate corrupt cyclic revertedTo chain to verify cycle guard terminates
    const cA: Commit = { id: "cyc_a", parent: null, revertedTo: "cyc_b", message: "a", author: "t", timestamp: 1, status: "probation", files: {} };
    const cB: Commit = { id: "cyc_b", parent: null, revertedTo: "cyc_a", message: "b", author: "t", timestamp: 2, status: "probation", files: {} };
    const cycRepo = WorldRepo.fromSnapshot({ commits: { cyc_a: cA, cyc_b: cB }, head: "cyc_a", stable: "cyc_a" });
    expect(() => cycRepo.resolveEffectiveCommit(cA)).not.toThrow();
  });
});

describe("Issue #6: QuickJS-WASM Executable Mechanics, Custom UI & Compiler Smoke-Checks (AC-6.1..6.8)", () => {
  const EXEC_MECH_SRC = `
import { defineMechanic } from "../sdk";

export default defineMechanic({
  id: "lunar_resonance",
  title: "月相灵力共鸣",
  description: "根据玩家累计层数与仪表盘计算伤害、移速与特殊效果",
  gauges: [{ id: "mist", label: "红雾浓度", min: 0, max: 100, initial: 40 }],
  initialState: { stacks: 0, empowered: false },
  actions: [
    {
      id: "channel",
      name: "聚灵调谐",
      desc: "消耗红雾提升共鸣层数",
      run(ctx, payload) {
        const power = typeof payload?.power === "number" ? payload.power : 1;
        const prevStacks = typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0;
        const nextStacks = prevStacks + power * 2;
        const delta = -(power * 10);
        const empowered = nextStacks >= 6;
        return {
          state: { stacks: nextStacks, empowered },
          gaugeDelta: { mist: delta },
          flags: empowered ? { lunar_awakened: true } : undefined,
          combatModifiers: {
            playerDamageMultiplier: 1 + nextStacks * 0.15,
            playerSpeedMultiplier: empowered ? 1.35 : 1.1,
            label: empowered ? "满月共鸣" : "弦月共鸣",
          },
          logMessage: "共鸣层数提升至 " + nextStacks,
        };
      },
    },
  ],
  onAction(actionId, ctx, payload) {
    if (actionId === "reset_stacks") {
      return { state: { stacks: 0, empowered: false }, gaugeSet: { mist: 10 }, logMessage: "共鸣已归零" };
    }
    return { ok: false, error: "unknown:" + actionId };
  },
  hooks: {
    onChunkEnter(ctx) {
      const dist = Math.abs(ctx.player.cx) + Math.abs(ctx.player.cy);
      return { state: { lastDist: dist }, gaugeDelta: { mist: dist * 3 } };
    },
    onDialogue(ctx) {
      if (ctx.event?.speaker === "琪露诺") {
        return { flags: { frost_echo: true }, state: { lastSpeaker: ctx.event.speaker } };
      }
      return {};
    },
    onEvent(ctx) {
      if (ctx.event?.type === "combat_enemy_defeated") {
        const stacks = (typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0) + 1;
        return { state: { stacks }, logMessage: "击破增幅" };
      }
      return {};
    },
    onCombatModifier(ctx) {
      const mist = ctx.gauges.mist ?? 0;
      return {
        playerDamageMultiplier: mist > 40 ? 1.6 : 1.0,
        enemyBulletSpeedMultiplier: mist > 40 ? 0.75 : 1.0,
        playerSpeedMultiplier: 1.25,
        label: "红雾折射",
      };
    },
  },
});
`;

  const CUSTOM_UI_SRC = `
import { defineUI } from "../sdk";

export default defineUI({
  id: "lunar_radar",
  buttonLabel: "[L] 月相罗盘",
  shortcutKey: "l",
  title: "月相灵压罗盘",
  overrideSlot: "minimap",
  render(ctx) {
    const mode = typeof ctx.state.mode === "string" ? ctx.state.mode : "scan";
    const stacks = typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0;
    const mist = ctx.gauges.mist ?? 0;
    return {
      type: "col",
      gap: 8,
      children: [
        {
          type: "row",
          justify: "between",
          children: [
            { type: "text", text: "坐标 (" + ctx.player.cx + "," + ctx.player.cy + ") · 层数=" + stacks, bold: true },
            { type: "badge", label: mode === "boost" ? "增幅中" : "扫描中", color: "#ffd866" },
          ],
        },
        { type: "progress", value: mist, max: 100, label: "红雾浓度", showValue: true },
        {
          type: "tabs",
          activeTab: mode,
          tabs: [{ id: "scan", label: "扫描" }, { id: "boost", label: "增幅" }],
          onChangeAction: "switch_mode",
        },
        {
          type: "canvas",
          width: 160,
          height: 120,
          onClickAction: "ping_map",
          ops: [
            { op: "clear", color: "#0b1020" },
            { op: "rect", x: 10, y: 10, w: 140, h: 100, stroke: "#4466aa" },
            { op: "circle", x: 80 + ctx.player.cx * 10, y: 60 + ctx.player.cy * 10, r: 6 + stacks, fill: "#ff5577" },
            { op: "line", x1: 80, y1: 10, x2: 80, y2: 110, stroke: "#335577" },
            { op: "polygon", points: [[20, 20], [35, 25], [25, 40]], fill: "#66ccff" },
            { op: "text", x: 14, y: 24, text: "MIST:" + mist, color: "#ffffff" },
            { op: "pixelGrid", x: 120, y: 20, pixelSize: 2, palette: { R: "#ff0044" }, pixels: ["R.R", ".R.", "R.R"] },
          ],
        },
        { type: "button", label: "注入灵力 (+3)", action: "inject", payload: { amount: 3 }, variant: "primary" },
      ],
    };
  },
  onEvent(ev, ctx) {
    if (ev.action === "inject") {
      const amt = typeof ev.payload?.amount === "number" ? ev.payload.amount : 1;
      const next = (typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0) + amt;
      return {
        state: { stacks: next, mode: "boost" },
        gaugeDelta: { mist: -amt * 5 },
        combatModifiers: { playerDamageMultiplier: 1 + next * 0.1 },
        logMessage: "已注入灵力，当前层数 " + next,
      };
    }
    if (ev.action === "switch_mode") {
      return { state: { mode: String(ev.payload?.tabId ?? "scan") } };
    }
    return { ok: false, error: "unsupported_ui_action" };
  },
});
`;

  it("AC-6.2 & AF-4: evalWorldModuleWithMeta preserves functions across 1-arg and 2-arg defineMechanic/defineUI", async () => {
    const mechEv = await evalWorldModuleWithMeta("mechanics/lunar_resonance.ts", EXEC_MECH_SRC);
    expect(mechEv.diagnostics).toEqual([]);
    expect(mechEv.meta.executableActions).toEqual(["channel"]);
    expect(mechEv.meta.hasOnAction).toBe(true);
    expect(mechEv.meta.hooks).toEqual(["onEvent", "onDialogue", "onChunkEnter", "onCombatModifier"]);

    const uiEv = await evalWorldModuleWithMeta("ui/lunar_radar.ui.ts", CUSTOM_UI_SRC);
    expect(uiEv.diagnostics).toEqual([]);
    expect(uiEv.meta.hasRender).toBe(true);
    expect(uiEv.meta.hasEventHandler).toBe(true);

    // 2-arg defineMechanic(id, impl) and defineUI(def, renderFn) preserve functions too
    const twoArgMech = await evalWorldModuleWithMeta(
      "mechanics/two_arg.ts",
      `export default defineMechanic({ id: "m2", title: "双参机制", description: "d" }, (act, ctx) => ({ logMessage: act }));`,
    );
    expect(twoArgMech.diagnostics).toEqual([]);
    expect(twoArgMech.meta.hasOnAction).toBe(true);

    const twoArgUi = await evalWorldModuleWithMeta(
      "ui/two_arg.ui.ts",
      `export default defineUI({ id: "u2", title: "双参面板", buttonLabel: "U2" }, (ctx) => ({ type: "text", text: "hi" }));`,
    );
    expect(twoArgUi.diagnostics).toEqual([]);
    expect(twoArgUi.meta.hasRender).toBe(true);
  });

  it("AC-6.3 & AF-4: real QuickJS mechanic actions & all 4 hooks compute dynamic patches and clamped CombatRuleModifiers", async () => {
    const ctx = makeRuntimeCtx({ state: { stacks: 2 } });

    // actions[].run with payload arithmetic
    const actRes = await invokeMechanicActionInSandbox("mechanics/lunar_resonance.ts", EXEC_MECH_SRC, "channel", ctx, { power: 3 });
    expect(actRes.ok).toBe(true);
    expect(actRes.executedCode).toBe(true);
    expect(actRes.patch?.state).toEqual({ stacks: 8, empowered: true });
    expect(actRes.patch?.gaugeDelta).toEqual({ mist: -30 });
    expect(actRes.patch?.flags).toEqual({ lunar_awakened: true });
    expect(actRes.patch?.combatModifiers?.playerDamageMultiplier).toBeCloseTo(2.2, 5);
    expect(actRes.patch?.combatModifiers?.playerSpeedMultiplier).toBeCloseTo(1.35, 5);
    expect(actRes.patch?.logMessage).toBe("共鸣层数提升至 8");

    // top-level onAction fallback
    const resetRes = await invokeMechanicActionInSandbox("mechanics/lunar_resonance.ts", EXEC_MECH_SRC, "reset_stacks", ctx);
    expect(resetRes.ok).toBe(true);
    expect(resetRes.patch?.state).toEqual({ stacks: 0, empowered: false });
    expect(resetRes.patch?.gaugeSet).toEqual({ mist: 10 });

    // All 4 hooks execute real JS in QuickJS-WASM
    const chunkHook = await invokeMechanicHookInSandbox("mechanics/lunar_resonance.ts", EXEC_MECH_SRC, "onChunkEnter", makeRuntimeCtx({ player: { character: "reimu", cx: 2, cy: -3, tx: 4, ty: 4 } }));
    expect(chunkHook.ok).toBe(true);
    expect(chunkHook.patch?.state).toEqual({ lastDist: 5 });
    expect(chunkHook.patch?.gaugeDelta).toEqual({ mist: 15 });

    const dlgHook = await invokeMechanicHookInSandbox("mechanics/lunar_resonance.ts", EXEC_MECH_SRC, "onDialogue", makeRuntimeCtx({ event: { type: "dialogue_choice", speaker: "琪露诺" } }));
    expect(dlgHook.ok).toBe(true);
    expect(dlgHook.patch?.flags).toEqual({ frost_echo: true });

    const evHook = await invokeMechanicHookInSandbox("mechanics/lunar_resonance.ts", EXEC_MECH_SRC, "onEvent", makeRuntimeCtx({ state: { stacks: 4 }, event: { type: "combat_enemy_defeated" } }));
    expect(evHook.ok).toBe(true);
    expect(evHook.patch?.state).toEqual({ stacks: 5 });

    const modHook = await invokeMechanicHookInSandbox("mechanics/lunar_resonance.ts", EXEC_MECH_SRC, "onCombatModifier", makeRuntimeCtx({ gauges: { mist: 60 } }));
    expect(modHook.ok).toBe(true);
    expect(modHook.patch?.combatModifiers).toEqual({
      playerDamageMultiplier: 1.6,
      enemyBulletSpeedMultiplier: 0.75,
      playerSpeedMultiplier: 1.25,
      label: "红雾折射",
    });

    // Safe clamping for extreme multipliers
    expect(clampCombatRuleModifiers({ playerDamageMultiplier: 999, playerSpeedMultiplier: -10, enemyBulletSpeedMultiplier: 0.01 })).toEqual({
      playerDamageMultiplier: 4.0,
      playerSpeedMultiplier: 0.4,
      enemyBulletSpeedMultiplier: 0.3,
    });
  });

  it("AC-6.5 & AC-6.6: custom UI render(ctx) + onEvent(ev, ctx) produce validated AgentUINode + 2D Canvas ops and mutate state", async () => {
    const ctx = makeRuntimeCtx({ state: { stacks: 2, mode: "scan" }, gauges: { mist: 45 } });

    const rendered = await renderUIInSandbox("ui/lunar_radar.ui.ts", CUSTOM_UI_SRC, ctx);
    expect(rendered.ok).toBe(true);
    expect(rendered.tree?.type).toBe("col");
    if (rendered.tree?.type === "col") {
      const canvasNode = rendered.tree.children?.find((c) => c.type === "canvas");
      expect(canvasNode?.type).toBe("canvas");
      if (canvasNode?.type === "canvas") {
        expect(canvasNode.width).toBe(160);
        expect(canvasNode.height).toBe(120);
        expect(canvasNode.ops.map((o) => o.op)).toEqual([
          "clear", "rect", "circle", "line", "polygon", "text", "pixelGrid",
        ]);
      }
    }

    // onEvent mutates state & re-renders updated tree in one QuickJS round-trip
    const evRes = await invokeUIEventInSandbox(
      "ui/lunar_radar.ui.ts",
      CUSTOM_UI_SRC,
      { action: "inject", payload: { amount: 3 } },
      ctx,
    );
    expect(evRes.ok).toBe(true);
    expect(evRes.patch?.state).toEqual({ stacks: 5, mode: "boost" });
    expect(evRes.patch?.gaugeDelta).toEqual({ mist: -15 });
    expect(evRes.patch?.combatModifiers?.playerDamageMultiplier).toBeCloseTo(1.5, 5);
    expect(evRes.tree?.type).toBe("col");
    if (evRes.tree?.type === "col") {
      const headerRow = evRes.tree.children?.[0];
      expect(headerRow?.type).toBe("row");
      if (headerRow?.type === "row") {
        const titleText = headerRow.children?.[0];
        const badge = headerRow.children?.[1];
        expect(titleText?.type === "text" && titleText.text).toContain("层数=5");
        expect(badge?.type === "badge" && badge.label).toBe("增幅中");
      }
    }

    // Sanitization: blocks url(), expression(), position: fixed, high zIndex, clamps canvas > 640x480
    const sanitized = validateAgentUINode({
      type: "box",
      style: {
        position: "fixed",
        zIndex: 99999,
        background: "url(javascript:alert(1))",
        color: "#ffffff",
        padding: "8px",
      },
      children: [{ type: "canvas", width: 2000, height: 1500, ops: [] }],
    });
    expect(sanitized.node?.type).toBe("box");
    if (sanitized.node?.type === "box") {
      expect(sanitized.node.style?.position).toBeUndefined();
      expect(sanitized.node.style?.background).toBeUndefined();
      expect(sanitized.node.style?.zIndex).toBe(40);
      expect(sanitized.node.style?.color).toBe("#ffffff");
      const cv = sanitized.node.children?.[0];
      expect(cv?.type === "canvas" && cv.width).toBe(640);
      expect(cv?.type === "canvas" && cv.height).toBe(480);
    }
  });

  it("AC-6.1 & AF-3: QuickJS-WASM cleanly terminates infinite loops and blocks illegal imports in runtime executors", async () => {
    const loopMech = `
export default defineMechanic({
  id: "loop_mech",
  title: "死循环测试",
  description: "d",
  actions: [{ id: "hang", name: "卡死", desc: "d", run() { while (true) {} } }],
  hooks: { onCombatModifier() { while (true) {} } },
});`;
    const actLoop = await invokeMechanicActionInSandbox("mechanics/loop.ts", loopMech, "hang", makeRuntimeCtx());
    expect(actLoop.ok).toBe(false);
    expect(actLoop.error).toMatch(/interrupted|沙箱执行错误/i);

    const hookLoop = await invokeMechanicHookInSandbox("mechanics/loop.ts", loopMech, "onCombatModifier", makeRuntimeCtx());
    expect(hookLoop.ok).toBe(false);
    expect(hookLoop.error).toMatch(/interrupted|沙箱执行错误/i);

    const illegalUi = `import fs from "node:fs"; export default defineUI({ id: "bad", title: "x", render() { return { type: "text", text: String(fs) }; } });`;
    const badRes = await renderUIInSandbox("ui/bad.ui.ts", illegalUi, makeRuntimeCtx());
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toContain("不允许导入");

    const noProcessMech = `
export default defineMechanic({
  id: "probe",
  title: "探测宿主",
  description: "d",
  actions: [{ id: "p", name: "p", desc: "d", run() { return { logMessage: typeof process + ":" + typeof require }; } }],
});`;
    const probeRes = await invokeMechanicActionInSandbox("mechanics/probe.ts", noProcessMech, "p", makeRuntimeCtx());
    expect(probeRes.ok).toBe(true);
    expect(probeRes.patch?.logMessage).toBe("undefined:undefined");
  });

  it("AC-6.2 & AC-6.7: compiler populates metadata, runs QuickJS smoke-checks, catches broken render/hook, and preserves legacy panels", async () => {
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(createFixedShrineOriginChunk()),
    });
    const wt = repo.checkoutWorkingTree();
    wt.write("mechanics/lunar_resonance.ts", EXEC_MECH_SRC);
    wt.write("ui/lunar_radar.ui.ts", CUSTOM_UI_SRC);
    wt.write(
      "ui/legacy_panel.ui.ts",
      `export default defineUI({ id: "legacy_q", buttonLabel: "旧手账", title: "旧版覆写", overrideSlot: "quests", sections: [{ kind: "clues", title: "线索" }] });`,
    );
    wt.write(
      "ui/combat_hud_override.ui.ts",
      `export default defineUI({ id: "custom_combat", title: "定制战斗HUD", overrideSlot: "combat", render(ctx) { return { type: "text", text: "HP:" + (ctx.player.hp ?? 0) }; } });`,
    );

    const okRes = await checkWorkingTree(wt, [
      "mechanics/lunar_resonance.ts",
      "ui/lunar_radar.ui.ts",
      "ui/legacy_panel.ui.ts",
      "ui/combat_hud_override.ui.ts",
    ]);
    expect(okRes.ok).toBe(true);
    expect(okRes.diagnostics).toEqual([]);

    const compiledMech = okRes.compiled.mechanics?.["lunar_resonance"];
    expect(compiledMech?.sourcePath).toBe("mechanics/lunar_resonance.ts");
    expect(compiledMech?.executableActions).toContain("channel");
    expect(compiledMech?.executableActions).toContain("*");
    expect(compiledMech?.hooks).toEqual(["onEvent", "onDialogue", "onChunkEnter", "onCombatModifier"]);
    expect(compiledMech?.initialState).toEqual({ stacks: 0, empowered: false });

    const compiledUi = okRes.compiled.panels?.["lunar_radar"];
    expect(compiledUi?.sourcePath).toBe("ui/lunar_radar.ui.ts");
    expect(compiledUi?.hasRender).toBe(true);
    expect(compiledUi?.hasEventHandler).toBe(true);
    expect(compiledUi?.overrideSlot).toBe("minimap");
    expect(compiledUi?.overrideMode).toBe("replace");

    const legacyUi = okRes.compiled.panels?.["legacy_q"];
    expect(legacyUi?.overrideSlot).toBe("quests");
    expect(legacyUi?.overrideMode).toBe("augment");
    expect(legacyUi?.hasRender).toBeUndefined();
    expect(legacyUi?.sections).toHaveLength(1);

    const combatUi = okRes.compiled.panels?.["custom_combat"];
    expect(combatUi?.overrideSlot).toBe("combat");
    expect(combatUi?.overrideMode).toBe("replace");
    expect(combatUi?.hasRender).toBe(true);

    // Broken render() throwing an error or returning invalid node must fail smoke-check
    const wtBroken = repo.checkoutWorkingTree();
    wtBroken.write(
      "ui/broken_render.ui.ts",
      `export default defineUI({ id: "broken_ui", buttonLabel: "坏面板", title: "坏面板", render() { throw new Error("boom_render"); } });`,
    );
    wtBroken.write(
      "mechanics/broken_mod.ts",
      `export default defineMechanic({ id: "broken_m", title: "坏机制", description: "d", hooks: { onCombatModifier() { throw new Error("boom_mod"); } } });`,
    );
    const failRes = await checkWorkingTree(wtBroken, ["ui/broken_render.ui.ts", "mechanics/broken_mod.ts"]);
    expect(failRes.ok).toBe(false);
    expect(failRes.diagnostics.some((d) => d.file === "ui/broken_render.ui.ts" && d.message.includes("boom_render"))).toBe(true);
    expect(failRes.diagnostics.some((d) => d.file === "mechanics/broken_mod.ts" && d.message.includes("boom_mod"))).toBe(true);
    expect(failRes.compiled.panels?.["broken_ui"]).toBeUndefined();
    expect(failRes.compiled.mechanics?.["broken_m"]).toBeUndefined();
  });
});
