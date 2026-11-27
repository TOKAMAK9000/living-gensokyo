/**
 * 自动化不变式、零兜底约束与边界保护测试套件（对齐 seed/SEED_SCOPE.md）：
 * 1. 验证固定起始神社 (0,0) 零预置实体、可通行并通过 QuickJS 沙箱校验。
 * 2. 验证起始神社 (0,0) 地形与建筑保护：禁止改写预设地形/建筑，允许新增 entities。
 * 3. 验证零兜底不变式：无 API Key 时，Director / Builder / Rulesmith / Interface 绝不产生兜底内容。
 * 4. 验证反超平坦规则、QuickJS 沙箱拦截恶意代码以及 WorldRepo 原子提交与回滚。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BIOMES } from "../shared/catalog/biomes";
import { PREFABS, PREFAB_BY_ID } from "../shared/catalog/prefabs";
import { TILE_BY_ID } from "../shared/catalog/tiles";
import { computeQuestFlow } from "../shared/world/questFlow";
import {
  createFixedShrineOriginChunk,
  createSeedStarterBundle,
  hasAgentOriginEntities,
  isSeedEntityId,
} from "../shared/world/shrineOrigin";
import { chunkDataToSourceTS, customAssetToSourceTS, encounterToSourceTS, mechanicToSourceTS, uiPanelToSourceTS } from "../shared/world/serialize";
import { OverworldCombatEngine } from "../src/engine/overworldCombat";
import { StgEngine } from "../src/engine/stgEngine";
import { compileAndValidateChunk, isTilePassableInChunk, validateCustomAsset, validateEncounter, validateMechanic, validateRegions, validateStory, validateUIPanel } from "../shared/world/validator";
import { createChunkLayout } from "../shared/world/layout";
import { ChunkData, WorldEntity, CustomAssetDef, MechanicDef, QuestStep, RegionsData, StoryData, UIPanelDef } from "../shared/world/types";
import { entityCanFulfillQuest, relocationToQuestStep, resolveDialogueNodeIndex, resolveNextDialogueNodeIndex, resolveQuestTarget } from "../shared/world/questLink";
import { partitionVisibleQuests, pickTrackedQuestStep } from "../src/components/QuestTracker";
import { detectSpeakerRole } from "../src/components/DialogueBox";
import { evalWorldModule } from "../server/sandbox";
import { WorldRepo } from "../server/repo";
import { checkWorkingTree, CompiledWorld, formatDiagnosticsReport, mergeCompiledWorld } from "../server/compiler";
import { canWrite, resolveSafeWorkspacePath } from "../server/tools";
import { isDirectorInitReady, pickBootstrapAdjacentChunk, WorldRuntimeState } from "../server/worldRuntime";
import { wireDialogueForAgent } from "../server/dialogueTool";
import {
  buildRoleSystemPrompt,
  CampaignContext,
  generateChunkWithBuilder,
  generateGrowthWithRulesmithAndInterface,
  runDirectorCampaignPlan,
} from "../server/agents";
import {
  abortActiveAgentRuns,
  buildSanitizedEnv,
  checkBashCommandSafety,
  checkRunExecutionAllowed,
  createRunLoopGuard,
  DEFAULT_BASH_TIMEOUT_SECONDS,
  detectFatalLlmError,
  PI_COMPACTION_POLICY,
  PI_HARNESS_SETTINGS,
  rollbackWorkspaceToRepoHead,
  runPiAgentTask,
  shouldRotateRoleSession,
} from "../server/piRuntime";
import {
  CLIENT_DISCONNECT_ABORT_MS,
  createDisconnectCleanupController,
  resolveDisconnectAbortMs,
} from "../server/disconnectCleanup";

const testRegions: RegionsData = {
  start: { chunk: [0, 0], tile: [7, 9] },
  bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
  regions: BIOMES.slice(0, 4).map((b, i) => ({
    id: `reg_${b.id}`,
    name: b.name,
    biome: b.id,
    center: [i, 0] as [number, number],
    radius: 0.8,
    description: b.description,
  })),
};

function makeValidEastChunkSource() {
  const ground = [
    ",,,;;;,,,,===,,,",
    ",,,;;;,,,,===,,,",
    ",,;;;;,,,,===,,,",
    ",,;;;;,,,,===,,,",
    ",,,;;;,,,,===,,,",
    ",,,,;;,,,,===,,,",
    ",,,,;;,,,,===,,,",
    "================ ",
    "================",
    ",,,;;;,,,,===,,,",
    ",,,;;;,,,,===,,,",
    ",,,~;;,,,,===,,,",
    ",,~~~;,,,,===,,,",
    ",,,~;;,,,,===,,,",
    ",,,;;;,,,,===,,,",
    ",,,;;;,,,,===,,,",
  ].map((r) => r.trim().padEnd(16, ",").slice(0, 16));
  const overlay = [
    "................",
    ".T..T.......r...",
    ".T..........y...",
    "......O.........",
    "................",
    "..T......e......",
    "................",
    "................",
    "................",
    "................",
    "..r........T....",
    "....j......T....",
    "....j...........",
    "......O....T....",
    "..y.............",
    "................",
  ];
  return `import { defineChunk } from "../../sdk";
export default defineChunk({
  biome: "forest",
  title: "东侧林道",
  ground: ${JSON.stringify(ground)},
  overlay: ${JSON.stringify(overlay)},
  structures: [{ prefab: "well", at: [12, 3] }],
  entities: [],
});
`;
}

describe("World Invariants, Seed Scope & Zero-Fallback Gate", () => {
  it("Fixed origin shrine chunk (0,0) keeps safe-zone seed spots (0 enemies) and passes QuickJS sandbox checks", async () => {
    const origin = createFixedShrineOriginChunk();
    expect(origin.origin).toBe("seed");
    expect(origin.entities.length).toBeGreaterThanOrEqual(4);
    expect(origin.entities.every((e) => isSeedEntityId(e.id) && e.kind !== "enemy")).toBe(true);
    expect(hasAgentOriginEntities(origin)).toBe(false);

    const ts = chunkDataToSourceTS(origin);
    const ev = await evalWorldModule("map/chunks/c_0_0.chunk.ts", ts);
    expect(ev.diagnostics).toEqual([]);
    const v = compileAndValidateChunk(0, 0, ev.value, testRegions, {}, "seed");
    expect(v.diagnostics).toEqual([]);
    expect(v.data).not.toBeNull();
    expect(v.data!.entities.length).toBe(origin.entities.length);
  });

  it("Protects fixed shrine (0,0) terrain/structures while allowing Agent-added entities", async () => {
    const origin = createFixedShrineOriginChunk();

    // 1) 改写 (0,0) 地面格必须被拒绝
    const tampered = { ...origin, ground: [...origin.ground] };
    tampered.ground[0] = "sand";
    const evBad = await evalWorldModule("map/chunks/c_0_0.chunk.ts", chunkDataToSourceTS(tampered));
    const resBad = compileAndValidateChunk(0, 0, evBad.value, testRegions, {}, "agent");
    expect(resBad.data).toBeNull();
    expect(resBad.diagnostics.some((d) => d.message.includes("不可改写"))).toBe(true);

    // 2) 仅在 (0,0) 新增实体必须允许通过
    const withEntity = {
      ...origin,
      entities: [
        {
          id: "ent_agent_visitor",
          kind: "npc" as const,
          name: "测试访客",
          x: 8,
          y: 7,
          marker: "!" as const,
          appearance: { hair: "#ffd166", outfit: "#2b2d42", accent: "#ffffff", hat: "ribbon" as const },
          dialogue: [{ speaker: "测试访客", text: "你好" }],
        },
      ],
    };
    const evOk = await evalWorldModule("map/chunks/c_0_0.chunk.ts", chunkDataToSourceTS(withEntity));
    const resOk = compileAndValidateChunk(0, 0, evOk.value, testRegions, {}, "agent");
    expect(resOk.diagnostics).toEqual([]);
    expect(resOk.data?.entities.length).toBe(1);
  });

  it("Produces zero fallback content when API key is absent", async () => {
    const prevKey = process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    try {
      const origin = createFixedShrineOriginChunk();
      const repo = new WorldRepo({
        "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
      });
      const baseHead = repo.head;
      const compiled = { regions: null, story: null, chunks: { "0,0": origin }, mechanics: {}, panels: {} };
      const noop = () => {};

      const testCampaign: CampaignContext = {
        campaignId: "test_no_key",
        character: "marisa",
        game: {
          id: "th06", number: 6, titleJa: "東方紅魔郷", titleZh: "东方红魔乡",
          year: 2002, tagline: "", incident: "红雾异变", season: "夏",
          protagonists: ["博丽灵梦", "雾雨魔理沙"], regions: [], file: "th06.md",
        },
      };
      const dirRes = await runDirectorCampaignPlan(testCampaign, repo, () => compiled, noop);
      expect(dirRes.ok).toBe(false);
      expect(repo.head).toBe(baseHead);
      expect(repo.readFile("bible/story.ts")).toBeUndefined();
      expect(repo.readFile("map/regions.ts")).toBeUndefined();

      const chunkRes = await generateChunkWithBuilder(1, 0, testCampaign, repo, () => compiled, noop);
      expect(chunkRes.ok).toBe(false);
      expect(chunkRes.chunk).toBeNull();
      expect(repo.head).toBe(baseHead);
      expect(repo.readFile("map/chunks/c_1_0.chunk.ts")).toBeUndefined();

      const growthRes = await generateGrowthWithRulesmithAndInterface({
        campaign: testCampaign,
        mechanicId: "test_mech", panelId: "test_ui",
        repo, getCompiled: () => compiled, sink: noop,
      });
      expect(growthRes.ok).toBe(false);
      expect(repo.head).toBe(baseHead);
      expect(repo.readFile("mechanics/test_mech.ts")).toBeUndefined();
      expect(repo.readFile("ui/test_ui.ui.ts")).toBeUndefined();
    } finally {
      if (prevKey !== undefined) process.env.DEEPSEEK_API_KEY = prevKey;
    }
  });

  it("Keeps minimal crash/integrity checks while allowing creative freedom (light gate)", () => {
    // 1) 纯净留白草地区块不再被死板“反超平坦”硬拦截，可以正常通过
    const flatRow = ",".repeat(16);
    const serene = compileAndValidateChunk(0, -1, {
      biome: "plains",
      ground: new Array(16).fill(flatRow),
    }, testRegions);
    expect(serene.data).not.toBeNull();
    expect(serene.diagnostics.some((d) => d.severity === "error")).toBe(false);

    // 2) 允许在浅水（water_shallow）上建造湖畔栈桥亭，不报错
    const shallowGrid = new Array(16).fill("~".repeat(16));
    const lakeside = compileAndValidateChunk(0, -1, {
      biome: "lake",
      ground: shallowGrid,
      structures: [{ prefab: "lake_pavilion", at: [6, 6] }],
    }, testRegions);
    expect(lakeside.data).not.toBeNull();
    expect(lakeside.diagnostics.some((d) => d.severity === "error")).toBe(false);

    // 3) 真正的崩溃/非法数据（全阻挡无落脚点、未知字符、越界建筑）仍必须拦截
    const solidWall = compileAndValidateChunk(2, 0, {
      biome: "underground",
      ground: new Array(16).fill("#".repeat(16)),
    }, testRegions);
    expect(solidWall.data).toBeNull();
    expect(solidWall.diagnostics.some((d) => d.severity === "error")).toBe(true);

    // 4) regions / story / mechanic / UI 去除死板配额门槛
    expect(validateRegions({ regions: [{ id: "r1", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1, description: "起点" }] }).data).not.toBeNull();
    expect(validateStory({
      gameId: "th06",
      title: "短篇异变",
      premise: "测试",
      adaptation: [],
      chapters: [{ id: "c1", title: "序", regions: ["r1"], summary: "s", objectives: [], minutes: 10 }],
    }).data).not.toBeNull();
    expect(validateMechanic("mechanics/passive.ts", { id: "passive", title: "被动法则", description: "无需动作" }).data).not.toBeNull();
    expect(validateUIPanel("ui/map_mod.ui.ts", {
      id: "map_mod",
      buttonLabel: "雾图",
      title: "红雾叠层",
      overrideSlot: "minimap",
      minimapOverlay: { note: "红雾集中于北湖", markers: [{ cx: 0, cy: -2, label: "雾心", color: "#ff4466" }] },
    }).data?.overrideSlot).toBe("minimap");
  });

  it("Supports createChunkLayout (TS & QuickJS parity), multiline sdk imports, and Agent defineAsset custom pixel art", async () => {
    const tsBuilt = createChunkLayout(",")
      .shore("n", 4)
      .road("s", [8, 8], "=", 2)
      .clearing(8, 8, 3, "g")
      .cluster(3, 12, 2, "T", 3, 7)
      .build();
    expect(tsBuilt.ground.length).toBe(16);
    expect(tsBuilt.ground.every((r) => r.length === 16)).toBe(true);
    expect(tsBuilt.overlay.length).toBe(16);
    expect(tsBuilt.overlay.every((r) => r.length === 16)).toBe(true);

    // QuickJS 沙箱支持多行 sdk import + createChunkLayout，且结果逐字符一致
    const evLayout = await evalWorldModule<{ ground: string[]; overlay: string[] }>("map/chunks/c_1_1.chunk.ts", `
      import {
        createChunkLayout,
        defineChunk,
      } from "../../sdk";
      const { ground, overlay } = createChunkLayout(",")
        .shore("n", 4)
        .road("s", [8, 8], "=", 2)
        .clearing(8, 8, 3, "g")
        .cluster(3, 12, 2, "T", 3, 7)
        .build();
      export default defineChunk({ biome: "lake", title: "测试", ground, overlay });
    `);
    expect(evLayout.diagnostics).toEqual([]);
    expect(evLayout.value?.ground).toEqual(tsBuilt.ground);
    expect(evLayout.value?.overlay).toEqual(tsBuilt.overlay);

    // Agent 自绘像素素材 defineAsset 编译、先于区块编译并参与碰撞检测
    const customPrefabSrc = `import { defineAsset } from "../sdk";
export default defineAsset({
  id: "scarlet_obelisk",
  kind: "prefab",
  name: "深红石碑",
  width: 16,
  height: 16,
  w: 1,
  h: 1,
  collision: ["X"],
  palette: { R: "#c9373b", G: "#e4b65c" },
  pixels: Array.from({ length: 16 }, () => "....RRRRRRRR...."),
});`;
    const chunkUsingAssetSrc = `import { createChunkLayout, defineChunk } from "../../sdk";
const { ground, overlay } = createChunkLayout(",").road("w", "e", "=", 2).build();
export default defineChunk({
  biome: "mansion_grounds",
  title: "石碑空地",
  ground,
  overlay,
  structures: [{ prefab: "scarlet_obelisk", at: [5, 5] }],
});`;

    const origin = createFixedShrineOriginChunk();
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
    });
    const wt = repo.checkoutWorkingTree();
    wt.write("assets/scarlet_obelisk.asset.ts", customPrefabSrc);
    wt.write("map/chunks/c_0_-1.chunk.ts", chunkUsingAssetSrc);

    const chk = await checkWorkingTree(wt);
    expect(chk.ok).toBe(true);
    expect(chk.compiled.assets?.["scarlet_obelisk"]?.kind).toBe("prefab");
    expect(chk.compiled.chunks["0,-1"]?.structures[0]?.prefab).toBe("scarlet_obelisk");
    // 自定义 prefab 的碰撞掩码必须生效
    expect(isTilePassableInChunk(chk.compiled.chunks["0,-1"]!, 5, 5, chk.compiled.assets)).toBe(false);
    expect(isTilePassableInChunk(chk.compiled.chunks["0,-1"]!, 6, 5, chk.compiled.assets)).toBe(true);

    // 非法调色板颜色必须被拦截
    const badAsset = validateCustomAsset("assets/bad.asset.ts", {
      id: "bad", kind: "sprite", name: "坏贴图", width: 8, height: 8,
      palette: { R: "not-a-color" },
      pixels: new Array(8).fill("RRRRRRRR"),
    });
    expect(badAsset.data).toBeNull();
    expect(badAsset.diagnostics.length).toBeGreaterThan(0);

    // 校验素材库已扩充到 21 座地标并与 manifest.json 一致
    expect(PREFABS.length).toBeGreaterThanOrEqual(21);
    const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), "public", "assets", "manifest.json"), "utf8")) as {
      prefabs: Record<string, unknown>;
    };
    for (const p of PREFABS) {
      expect(manifest.prefabs[p.id]).toBeDefined();
    }
  });

  it("Blocks infinite loops and unauthorized imports in QuickJS sandbox", async () => {
    const loopRes = await evalWorldModule("map/chunks/c_2_2.chunk.ts", `
      import { defineChunk } from "../../sdk";
      while (true) {}
      export default defineChunk({ biome: "plains", ground: [] });
    `);
    expect(loopRes.value).toBeNull();
    expect(loopRes.diagnostics.length).toBeGreaterThan(0);

    const badImport = await evalWorldModule("map/chunks/c_2_3.chunk.ts", `
      import fs from "node:fs";
      export default {};
    `);
    expect(badImport.value).toBeNull();
    expect(badImport.diagnostics[0].message).toContain("不允许导入");
  });

  it("WorldRepo supports atomic commit and instant rollback for Agent chunks, mechanics & UI", async () => {
    const origin = createFixedShrineOriginChunk();
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
    });
    const baseHead = repo.head;

    const wt = repo.checkoutWorkingTree();
    wt.write("map/chunks/c_0_-1.chunk.ts", makeValidEastChunkSource());

    const customMech: MechanicDef = {
      id: "mist_purifier",
      title: "红雾灵压观测",
      description: "由 Agent 编写的机制",
      gauges: [{ id: "g1", label: "灵压", min: 0, max: 100, initial: 40 }],
      actions: [{ id: "a1", name: "采样", desc: "记录灵压", logMessage: "采样完成" }],
      origin: "agent",
    };
    const customPanel: UIPanelDef = {
      id: "mist_radar",
      buttonLabel: "[G] 灵压仪",
      shortcutKey: "g",
      title: "灵压观测面板",
      mechanicId: "mist_purifier",
      sections: [{ kind: "gauges", title: "监测" }, { kind: "mechanic_actions", title: "动作" }],
      origin: "agent",
    };
    wt.write("mechanics/mist_purifier.ts", mechanicToSourceTS(customMech));
    wt.write("ui/mist_radar.ui.ts", uiPanelToSourceTS(customPanel));

    const chk = await checkWorkingTree(wt);
    expect(chk.diagnostics).toEqual([]);
    expect(chk.ok).toBe(true);
    expect(chk.compiled.chunks["0,-1"]?.origin).toBe("agent");
    expect(chk.compiled.mechanics?.["mist_purifier"]?.id).toBe("mist_purifier");
    expect(chk.compiled.panels?.["mist_radar"]?.id).toBe("mist_radar");

    const c2 = repo.commitWorkingTree(wt, "agent: add chunk+mech+ui", "builder", "probation");
    expect(repo.head).toBe(c2.id);
    expect(repo.stable).toBe(baseHead);

    repo.rollback(baseHead, "revert agent bundle");
    const chkAfter = await checkWorkingTree(repo.checkoutWorkingTree(repo.head));
    expect(chkAfter.compiled.chunks["0,-1"]).toBeUndefined();
    expect(chkAfter.compiled.mechanics?.["mist_purifier"]).toBeUndefined();
    expect(chkAfter.compiled.panels?.["mist_radar"]).toBeUndefined();
    expect(chkAfter.compiled.chunks["0,0"]).toBeDefined();
  });

  it("Enforces workspace path confinement and role-based write protection", () => {
    const root = "/tmp/gensokyo-test-workspace";
    const okRel = resolveSafeWorkspacePath(root, "map/chunks/c_1_0.chunk.ts");
    expect(okRel.ok).toBe(true);
    if (okRel.ok) {
      expect(okRel.relPath).toBe("map/chunks/c_1_0.chunk.ts");
      expect(okRel.absPath).toBe(path.resolve(root, "map/chunks/c_1_0.chunk.ts"));
    }

    const okAbsInside = resolveSafeWorkspacePath(root, path.join(root, "bible/story.ts"));
    expect(okAbsInside.ok).toBe(true);

    expect(resolveSafeWorkspacePath(root, "../.env").ok).toBe(false);
    expect(resolveSafeWorkspacePath(root, "map/../../outside.ts").ok).toBe(false);
    expect(resolveSafeWorkspacePath(root, "/etc/passwd").ok).toBe(false);

    // 只读保护文件对所有角色禁止写入
    for (const role of ["director", "builder", "rulesmith", "interface"] as const) {
      expect(canWrite(role, "SEED_SCOPE.md").ok).toBe(false);
      expect(canWrite(role, "seed/SEED_SCOPE.md").ok).toBe(false);
      expect(canWrite(role, "AGENTS.md").ok).toBe(false);
      expect(canWrite(role, "sdk/index.d.ts").ok).toBe(false);
      expect(canWrite(role, "lore/games/th06.md").ok).toBe(false);
    }

    // 角色只是任务关注点，不是写入白名单：所有世界模块目录对所有角色开放
    for (const role of ["director", "builder", "rulesmith", "interface"] as const) {
      for (const f of ["bible/story.ts", "map/regions.ts", "map/chunks/c_1_0.chunk.ts", "assets/moon_altar.asset.ts", "mechanics/m1.ts", "ui/p1.ui.ts"]) {
        expect(canWrite(role, f).ok).toBe(true);
      }
      expect(canWrite(role, "package.json").ok).toBe(false);
    }
  });

  it("checkWorkingTree checks every listed target file (multi-target gate)", async () => {
    const repo = new WorldRepo({ "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(createFixedShrineOriginChunk()) });
    const wt = repo.checkoutWorkingTree();
    wt.write("mechanics/broken.ts", "export default { id: ");
    wt.write("ui/ok.ui.ts", 'export default { id: "ok", buttonLabel: "OK", title: "OK", sections: [] };');
    const onlyUi = await checkWorkingTree(wt, ["ui/ok.ui.ts"]);
    expect(onlyUi.diagnostics.some((d) => d.file === "mechanics/broken.ts")).toBe(false);
    const both = await checkWorkingTree(wt, ["ui/ok.ui.ts", "mechanics/broken.ts"]);
    expect(both.ok).toBe(false);
    expect(both.diagnostics.some((d) => d.file === "mechanics/broken.ts")).toBe(true);
  });

  it("mergeCompiledWorld preserves concurrent regions, story, chunks, mechanics & panels", () => {
    const originSeed = createFixedShrineOriginChunk();
    const originWithAgent = { ...originSeed, origin: "agent" as const };
    const eastChunk = { ...originSeed, cx: 1, cy: 0, origin: "agent" as const };
    const sampleStory: StoryData = {
      gameId: "th06",
      title: "红雾异变改编",
      premise: "测试剧本",
      adaptation: ["测试"],
      chapters: [{ id: "ch1", title: "一", regions: ["reg_shrine_grounds"], summary: "s", objectives: ["o"], minutes: 60 }],
      origin: "agent",
    };
    const mech: MechanicDef = { id: "m1", title: "机制1", description: "d", origin: "agent" };
    const panel: UIPanelDef = {
      id: "p1", buttonLabel: "P1", title: "面板1", sections: [{ kind: "gauges" }], origin: "agent",
    };

    let state: CompiledWorld = { regions: null, story: null, chunks: { "0,0": originSeed }, mechanics: {}, panels: {} };
    state = mergeCompiledWorld(state, { regions: testRegions, story: sampleStory });
    state = mergeCompiledWorld(state, { chunks: { "0,0": originWithAgent } });
    // 并发 Builder 带着旧的 (0,0) seed 快照回来合并时，不能覆盖已有 regions/story 或把 (0,0) 降级为 seed
    state = mergeCompiledWorld(state, { regions: null, story: null, chunks: { "0,0": originSeed, "1,0": eastChunk } });
    state = mergeCompiledWorld(state, { mechanics: { m1: mech } });
    state = mergeCompiledWorld(state, { panels: { p1: panel } });

    expect(state.regions).toEqual(testRegions);
    expect(state.story).toEqual(sampleStory);
    expect(state.chunks["0,0"]?.origin).toBe("agent");
    expect(state.chunks["1,0"]?.cx).toBe(1);
    expect(state.mechanics?.["m1"]?.id).toBe("m1");
    expect(state.panels?.["p1"]?.id).toBe("p1");
  });

  it("Generated seed/sdk/index.d.ts exports entities, questChain, defineMechanic, and defineUI", () => {
    const dtsPath = path.join(process.cwd(), "seed", "sdk", "index.d.ts");
    const dts = fs.readFileSync(dtsPath, "utf8");
    expect(dts).toContain("entities?: WorldEntity[]");
    expect(dts).toContain("questChain?: QuestStep[]");
    expect(dts).toContain("reply?: string");
    expect(dts).toContain("export function defineMechanic");
    expect(dts).toContain("export function defineUI");
    expect(dts).toContain("export function defineAsset");
    expect(dts).toContain("export function createChunkLayout");
    expect(dts).toContain("overrideSlot?: \"minimap\" | \"quests\"");
  });

  it("Preserves byte-stable KV prefix cache and injects accurate protagonist context for all roles", () => {
    const repo = new WorldRepo({
      "sdk/tiles.md": "# Tiles Doc",
      "lore/games/th06.md": "红魔乡资料摘要",
      "lore/games/th07.md": "妖妖梦资料摘要",
    });
    const baseGame = {
      id: "th06", number: 6, titleJa: "東方紅魔郷", titleZh: "东方红魔乡",
      year: 2002, tagline: "", incident: "红雾异变", season: "夏",
      protagonists: ["博丽灵梦", "雾雨魔理沙"], regions: [], file: "th06.md",
    };
    const campMarisa: CampaignContext = { campaignId: "c1", game: baseGame, character: "marisa" };
    const campReimu: CampaignContext = { campaignId: "c2", game: baseGame, character: "reimu" };

    for (const role of ["director", "builder", "rulesmith", "interface"] as const) {
      const p1 = buildRoleSystemPrompt(role, campMarisa, repo);
      const p2 = buildRoleSystemPrompt(role, campMarisa, repo);
      // 同一战役内 system prompt 100% 字节一致
      expect(p1).toBe(p2);
      // 不含单次任务动态变量
      expect(p1).not.toContain("c_1_0.chunk.ts");
      // 包含坐标系、实体 kind 与主角上下文
      expect(p1).toContain("cy - 1");
      expect(p1).toContain("当前玩家操控的主角**：雾雨魔理沙");
      expect(p1).toContain("绝不要把雾雨魔理沙再次生成为 NPC");
      expect(p1).toContain("博丽灵梦");

      const pReimu = buildRoleSystemPrompt(role, campReimu, repo);
      expect(pReimu).toContain("当前玩家操控的主角**：博丽灵梦");
      expect(pReimu).toContain("绝不要把博丽灵梦再次生成为 NPC");

      // 跨战役/换主角仍共享完整静态前缀（在“当前战役固定设定”之前 100% 字节一致）
      const marker = "## 当前战役固定设定";
      const staticMarisa = p1.slice(0, p1.indexOf(marker));
      const staticReimu = pReimu.slice(0, pReimu.indexOf(marker));
      expect(staticMarisa.length).toBeGreaterThan(500);
      expect(staticMarisa).toBe(staticReimu);
      // Builder 静态示例不能硬编码魔理沙污染先验
      expect(staticMarisa).not.toContain("雾雨魔理沙");
    }
  });

  it("Configures Pi Durable for unattended continuous execution (auto-compact + auto-approve)", () => {
    expect(PI_COMPACTION_POLICY.enabled).toBe(true);
    expect(PI_COMPACTION_POLICY.reserveTokens).toBeGreaterThan(0);
    expect(PI_COMPACTION_POLICY.keepRecentTokens).toBeGreaterThan(0);
    expect(PI_COMPACTION_POLICY.backgroundTokens).toBeGreaterThan(0);
    expect(PI_HARNESS_SETTINGS.afterFailedRun).toBe("continue");
    expect(DEFAULT_BASH_TIMEOUT_SECONDS).toBeGreaterThan(0);

    const prev = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "sk-secret-test";
    try {
      const env = buildSanitizedEnv();
      expect(env.DEEPSEEK_API_KEY).toBeUndefined();
      expect(env.CI).toBe("true");
      expect(env.NONINTERACTIVE).toBe("1");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    } finally {
      if (prev === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prev;
    }
  });

  it("Supports createPixelCanvas, detailed structure overlap diagnostics, and progressive multi-track quests", async () => {
    // 1) QuickJS createPixelCanvas produces exact height x width rows with mirrorX
    const evArt = await evalWorldModule<{ pixels: string[] }>("assets/test_lantern.asset.ts", `
      import { createPixelCanvas, defineAsset } from "../sdk";
      const pixels = createPixelCanvas(16, 24)
        .rect(5, 2, 3, 20, "S")
        .circle(6, 8, 2, "G")
        .mirrorX()
        .build();
      export default defineAsset({
        id: "test_lantern",
        kind: "prefab",
        name: "石灯笼",
        width: 16,
        height: 24,
        palette: { S: "#6c7280", G: "#ffe08a" },
        pixels,
      });
    `);
    expect(evArt.diagnostics).toEqual([]);
    expect(evArt.value?.pixels.length).toBe(24);
    expect(evArt.value?.pixels.every((r) => r.length === 16)).toBe(true);

    // 2) Structure overlap diagnostic names BOTH conflicting structures and coordinate
    const overlapChunk = compileAndValidateChunk(1, 0, {
      biome: "shrine_grounds",
      ground: new Array(16).fill(",,,,,,,,,,,,,,,,") ,
      structures: [
        { prefab: "torii", at: [5, 5] },
        { prefab: "well", at: [6, 5] },
      ],
    }, null, {}, "agent");
    const overlapMsg = overlapChunk.diagnostics.find((d) => d.message.includes("占地重叠"))?.message ?? "";
    expect(overlapMsg).toContain("structures[1] (well");
    expect(overlapMsg).toContain("structures[0] (torii");
    expect(overlapMsg).toContain("[6,5]");

    // 3) Progressive & multi-track quests: hides locked/future sequential main steps while showing parallel side/rumor tracks
    const mk = (overrides: Partial<QuestStep> & Pick<QuestStep, "id" | "title" | "completeFlag">): QuestStep => ({
      chapterIndex: 0,
      description: "",
      targetChunk: [0, 0],
      targetTile: [8, 8],
      targetEntityId: `ent_${overrides.id}`,
      targetName: overrides.title,
      hint: "",
      ...overrides,
    });
    const chain: QuestStep[] = [
      mk({ id: "m1", track: "main", title: "主线一", completeFlag: "f_m1" }),
      mk({ id: "m2", track: "main", title: "主线二", completeFlag: "f_m2" }),
      mk({ id: "m3", track: "main", title: "主线三", completeFlag: "f_m3", unlockIfFlag: "f_m2" }),
      mk({ id: "s1", track: "side", title: "支线一", completeFlag: "f_s1" }),
      mk({ id: "r1", track: "rumor", title: "远方传闻", completeFlag: "f_r1", unlockIfFlag: "f_m1" }),
    ];

    const step0 = partitionVisibleQuests(chain, {});
    expect(step0.active.map((s) => s.id)).toEqual(["m1", "s1"]);
    expect(step0.completed).toEqual([]);
    expect(pickTrackedQuestStep(chain, {}, null)?.id).toBe("m1");
    expect(pickTrackedQuestStep(chain, {}, "s1")?.id).toBe("s1");

    const step1 = partitionVisibleQuests(chain, { f_m1: true });
    expect(step1.completed.map((s) => s.id)).toEqual(["m1"]);
    expect(step1.active.map((s) => s.id)).toEqual(["m2", "s1", "r1"]);
    expect(pickTrackedQuestStep(chain, { f_m1: true }, null)?.id).toBe("m2");
  });

  it("Event Queue, Cast Relocation & Priority Chunk Scheduler prioritize North lake path and track per-agent cursors", () => {
    const rt = new WorldRuntimeState("reimu");
    const regions: RegionsData = {
      start: { chunk: [0, 0], tile: [7, 9] },
      bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
      regions: [
        { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起点" },
        { id: "yoiyami_trail", name: "宵暗林道", biome: "forest", center: [0, -1], radius: 1.0, description: "北行林道" },
        { id: "misty_lake", name: "雾之湖", biome: "lake", center: [-1, -3], radius: 1.8, description: "北方浓雾湖泊" },
      ],
    };
    const origin = createFixedShrineOriginChunk();
    const compiled: CompiledWorld = {
      regions,
      story: null,
      chunks: { "0,0": origin },
      mechanics: {},
      panels: {},
      assets: {},
    };

    rt.updatePlayerSnapshot({
      position: { cx: 0, cy: 0, tx: 8, ty: 9, lx: 8, ly: 9, dir: "up" },
      flags: ["flag_marisa_talked"],
      inventory: [{ id: "scarlet_scale", name: "猩红羽鳞", kind: "key_item" }],
      gauges: { lost: 2 },
    });

    // 模拟魔理沙对话触发 move_npc → 雾之湖 (-1,-3)
    const efRes = rt.applyEffects(
      compiled,
      [
        {
          type: "move_npc",
          actorId: "marisa",
          name: "雾雨魔理沙",
          targetRegion: "misty_lake",
          arrivalNote: "魔理沙在神社说完「先去湖边等你」后飞往雾之湖畔等灵梦。",
        },
      ],
      { entityId: "ent_marisa_shrine", entityName: "雾雨魔理沙", chunk: [0, 0] },
    );

    expect(efRes.overlayChanged).toBe(true);
    expect(rt.departedEntityIds.has("ent_marisa_shrine")).toBe(true);
    expect(rt.castRelocations.length).toBe(1);
    expect(rt.castRelocations[0].targetChunk).toEqual([-1, -3]);

    // 优先调度器必须第一时间选出北侧 (0,-1) 作为通往 (-1,-3) 的第一步踏脚石（而非盲猜南/东/西）
    const nextChunks = rt.pickNextPriorityChunks(compiled, new Set(), 2);
    expect(nextChunks.length).toBeGreaterThan(0);
    expect([nextChunks[0].cx, nextChunks[0].cy]).toEqual([0, -1]);

    // 目标区块 (-1,-3) 生成时，Builder 会自动拿到魔理沙的待抵达档案
    const arrivals = rt.getPendingArrivalsForChunk(-1, -3, "misty_lake");
    expect(arrivals.length).toBe(1);
    expect(arrivals[0].actorId).toBe("marisa");

    // 分角色消费游标互不干扰，且完整快照包含精确坐标与未消费事件
    const dirBrief = rt.formatAgentContextBrief("director-0", compiled);
    expect(dirBrief.text).toContain("区块 (0,0)");
    expect(dirBrief.text).toContain("区块内格 (8,9)");
    expect(dirBrief.text).toContain("面朝：北");
    expect(dirBrief.text).toContain("雾雨魔理沙");
    expect(rt.peekUnread("director-0").length).toBeGreaterThan(0);
    rt.markConsumed("director-0", dirBrief.maxSeqSeen);
    expect(rt.peekUnread("director-0").length).toBe(0);
    expect(rt.peekUnread("builder-0").length).toBeGreaterThan(0);

    // 雾之湖区块编译并放入魔理沙后，去向表自动核销为 placed
    compiled.chunks["-1,-3"] = {
      ...origin,
      cx: -1,
      cy: -3,
      region: "misty_lake",
      entities: [
        {
          id: "ent_marisa_lake",
          actorId: "marisa",
          kind: "npc",
          name: "雾雨魔理沙",
          x: 7,
          y: 7,
          marker: "!",
          appearance: { sprite: "marisa", hair: "#e9d26a", outfit: "#2b2b3a", accent: "#fff", hat: "witch" },
          dialogue: [{ speaker: "雾雨魔理沙", text: "你可算来了，灵梦！" }],
        },
      ],
    };
    rt.reconcileCastWithCompiled(compiled);
    expect(rt.castRelocations[0].status).toBe("placed");
    expect(rt.castRelocations[0].placedInChunk).toBe("-1,-3");
  });

  it("gsk_wire_dialogue & chunk validator catch unreachable dialogue nodes, soft-lock barriers, and auto-wire npcGoesTo + targetRegion", () => {
    const rt = new WorldRuntimeState("reimu");
    const regions: RegionsData = {
      start: { chunk: [0, 0], tile: [7, 9] },
      bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
      regions: [
        { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起点" },
        { id: "misty_lake", name: "雾之湖", biome: "lake", center: [-1, -3], radius: 1.8, description: "湖泊" },
      ],
    };
    const compiled: CompiledWorld = { regions, story: null, chunks: {}, mechanics: {}, panels: {}, assets: {} };

    // 1a) 目标区块尚未生成时，gsk_wire_dialogue 必须硬拦截 npcGoesTo / createLead（禁止把 NPC 约定或任务坐标指向未生成区块），同时仍加入优先预热队列
    const blockedWire = wireDialogueForAgent(
      {
        cx: 0,
        cy: 0,
        entityId: "ent_marisa_shrine",
        entityName: "雾雨魔理沙",
        actorId: "marisa",
        dialogue: [
          {
            speaker: "雾雨魔理沙",
            text: "我先去雾之湖等你！",
            choices: [
              {
                label: "「好，一会儿见。」",
                nextNode: null,
                setFlag: "flag_marisa_talked",
                npcGoesTo: { targetRegion: "misty_lake", targetChunk: [-1, -3], arrivalNote: "在湖畔等灵梦" },
                createLead: {
                  id: "lead_lake_meet",
                  track: "main",
                  title: "前往雾之湖与魔理沙汇合",
                  description: "魔理沙先去了北方的雾之湖。",
                  hint: "向北穿过林道前往雾之湖。",
                  targetRegion: "misty_lake",
                  targetChunk: [-1, -3],
                  targetName: "雾雨魔理沙",
                  completeFlag: "flag_marisa_lake_met",
                },
              },
            ],
          },
        ],
      },
      compiled,
      rt,
    );
    expect(blockedWire.ok).toBe(false);
    expect(blockedWire.errors.some((e) => e.includes("尚未生成的区块 (-1,-3)"))).toBe(true);
    expect(blockedWire.errors.some((e) => e.includes("nextNode=null"))).toBe(false);
    expect(blockedWire.mapChecks.some((m) => m.includes("(-1,-3)"))).toBe(true);
    expect(rt.priorityDestinations.some((d) => d.regionId === "misty_lake")).toBe(true);

    // 1b) 目标区块已生成后，gsk_wire_dialogue 放行、自动解析 targetRegion 并设置 disappearIfFlag（且 choices[].nextNode: null 合法）
    const origin = createFixedShrineOriginChunk();
    const compiledWithLake: CompiledWorld = {
      ...compiled,
      chunks: {
        "0,0": origin,
        "-1,-3": { ...origin, cx: -1, cy: -3, title: "雾之湖·湖畔", region: "misty_lake" },
      },
    };
    const wired = wireDialogueForAgent(
      {
        cx: 0,
        cy: 0,
        entityId: "ent_marisa_shrine",
        entityName: "雾雨魔理沙",
        actorId: "marisa",
        dialogue: [
          {
            speaker: "雾雨魔理沙",
            text: "我先去雾之湖等你！",
            choices: [
              {
                label: "「好，一会儿见。」",
                nextNode: null,
                setFlag: "flag_marisa_talked",
                npcGoesTo: { targetRegion: "misty_lake", targetChunk: [-1, -3], arrivalNote: "在湖畔等灵梦" },
                createLead: {
                  id: "lead_lake_meet",
                  track: "main",
                  title: "前往雾之湖与魔理沙汇合",
                  description: "魔理沙先去了北方的雾之湖。",
                  hint: "向北穿过林道前往雾之湖。",
                  targetRegion: "misty_lake",
                  targetChunk: [-1, -3],
                  targetName: "雾雨魔理沙",
                  completeFlag: "flag_marisa_lake_met",
                },
              },
            ],
          },
        ],
      },
      compiledWithLake,
      rt,
    );
    expect(wired.ok).toBe(true);
    expect(wired.disappearIfFlag).toBe("flag_marisa_talked");
    expect(wired.mapChecks.some((m) => m.includes("(-1,-3)") && m.includes("已生成"))).toBe(true);

    // 2) validator 能精准抓出“露米娅式”的不可达对话节点 + 永久拦路结界软锁，并保留实体生命周期字段
    const softLockChunk = compileAndValidateChunk(
      0,
      -1,
      {
        biome: "forest",
        ground: Array.from({ length: 16 }, () => ",,,,,,,==,,,,,,,"),
        entities: [
          {
            id: "ent_rumia_trail",
            actorId: "rumia",
            kind: "boss",
            name: "露米娅",
            x: 7,
            y: 8,
            marker: "⚔",
            appearance: { hair: "#f2e6a8", outfit: "#2b2537", accent: "#a8202f", hat: "ribbon" },
            completedIfFlag: "flag_rumia_cleared",
            disappearIfFlag: "flag_rumia_cleared",
            blocksPassageUntilFlag: true,
            dialogue: [
              {
                speaker: "露米娅",
                text: "黑暗球！",
                choices: [{ label: "迎战", unlockMechanic: "yoiyami_dark" }],
              },
              {
                speaker: "露米娅",
                text: "这个节点永远到不了",
                choices: [{ label: "通过", setFlag: "flag_rumia_cleared" }],
              },
            ],
          },
        ],
      },
      regions,
      {},
      "agent",
      undefined,
      {
        yoiyami_dark: {
          id: "yoiyami_dark",
          title: "黑暗球",
          description: "未设置解除标记的机制",
          actions: [{ id: "a1", name: "退魔", desc: "拍散黑暗", logMessage: "拍散了" }],
        },
      },
    );
    expect(softLockChunk.data?.entities[0].actorId).toBe("rumia");
    expect(softLockChunk.data?.entities[0].disappearIfFlag).toBe("flag_rumia_cleared");
    expect(softLockChunk.diagnostics.some((d) => d.message.includes("无法通过选项或顺延到达"))).toBe(true);
    expect(softLockChunk.diagnostics.some((d) => d.message.includes("blocksPassageUntilFlag") && d.message.includes("flag_rumia_cleared"))).toBe(true);

    // 3) validateStory 支持只填 targetRegion 自动补全 targetChunk
    const storyCheck = validateStory(
      {
        gameId: "th06",
        title: "测试剧本",
        premise: "红雾",
        adaptation: ["改编"],
        chapters: [{ id: "c1", title: "章一", regions: ["misty_lake"], summary: "开篇", objectives: ["去湖边"], minutes: 5 }],
        questChain: [
          {
            id: "q_lake",
            chapterIndex: 0,
            title: "去雾之湖",
            description: "魔理沙在湖边等你",
            targetRegion: "misty_lake",
            targetName: "雾之湖",
            completeFlag: "flag_lake_reached",
            hint: "向北走",
          },
        ],
      },
      "agent",
      regions,
    );
    expect(storyCheck.data?.questChain?.[0].targetChunk).toEqual([-1, -3]);
  });

  it("Links quests to entities by completeFlag, tracks NPC rendezvous relocations, supports named dialogue branches, and catches already-true disappearIfFlag", () => {
    const regions: RegionsData = {
      start: { chunk: [0, 0], tile: [7, 9] },
      bounds: { minX: -5, minY: -8, maxX: 5, maxY: 5 },
      regions: [
        { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起点" },
        { id: "shrine_path", name: "神社南参道", biome: "plains", center: [0, 1], radius: 1.4, description: "南参道" },
        { id: "long_winter_snowfield", name: "长冬雪原", biome: "snowfield", center: [3, -6], radius: 2.5, description: "雪原" },
      ],
    };

    // 1) resolveQuestTarget 自动通过 completeFlag 吸附到真实在场实体（即使 story.ts 没填 targetEntityId）
    const southChunk = compileAndValidateChunk(
      0,
      2,
      {
        biome: "plains",
        title: "神社南参道外段",
        ground: new Array(16).fill(",,,,,,,,,,,,,,,,") ,
        entities: [
          {
            id: "ent_random_snowman",
            kind: "clue",
            name: "雪人",
            x: 3,
            y: 4,
            marker: "?",
            appearance: { hair: "#fff", outfit: "#fff", accent: "#f00", hat: "none" },
            dialogue: [{ speaker: "雪人", text: "普通雪人" }],
          },
          {
            id: "ent_path_guide",
            kind: "npc",
            name: "参道小妖精",
            x: 11,
            y: 12,
            marker: "!",
            appearance: { hair: "#dff", outfit: "#adf", accent: "#fff", hat: "ribbon" },
            dialogue: [
              {
                id: "start",
                speaker: "参道小妖精",
                text: "樱花瓣往北飘走了！",
                choices: [
                  { label: "追问方向", nextNode: "north_hint", setFlag: "flag_entered_shrine_path" },
                  { label: "道谢", nextNode: "bye", setFlag: "flag_entered_shrine_path" },
                ],
              },
              { id: "north_hint", speaker: "参道小妖精", text: "一路往北偏西！" },
              { id: "bye", speaker: "参道小妖精", text: "一路小心！" },
            ],
          },
        ],
      },
      regions,
      {},
      "agent",
    );
    expect(southChunk.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const questWithoutEntityId: QuestStep = {
      id: "main_2",
      chapterIndex: 0,
      title: "逆风而上的樱花瓣",
      description: "去南参道看看",
      targetRegion: "shrine_path",
      targetChunk: [0, 2],
      targetName: "神社南参道",
      completeFlag: "flag_entered_shrine_path",
      hint: "往南走",
    };
    const resolved = resolveQuestTarget(
      questWithoutEntityId,
      { "0,2": southChunk.data! },
      regions,
      {},
    );
    expect(resolved.resolvedBy).toBe("complete_flag");
    expect(resolved.entity?.id).toBe("ent_path_guide");
    expect(resolved.tile).toEqual([11, 12]);
    expect(resolved.isRegionOnly).toBe(false);

    // 2) 语义化 DialogueNode.id 跳转解析
    const dlg = southChunk.data!.entities[1].dialogue;
    expect(resolveDialogueNodeIndex(dlg, "north_hint")).toBe(1);
    expect(resolveDialogueNodeIndex(dlg, "bye")).toBe(2);
    expect(resolveDialogueNodeIndex(dlg, "nonexistent")).toBe(-1);

    // 3) CastRelocation 落地到区域边缘区块后自动吸附真实坐标，且在碰面后标记 met
    const runtime = new WorldRuntimeState("reimu");
    const compiled: CompiledWorld = {
      regions,
      story: null,
      chunks: { "0,0": createFixedShrineOriginChunk() },
      mechanics: {},
      panels: {},
      assets: {},
    };
    runtime.updatePlayerSnapshot({ flags: ["flag_marisa_gone"] });
    const reloc = runtime.recordRelocation(compiled, {
      actorId: "marisa",
      entityId: "ent_marisa_shrine",
      leaveFlag: "flag_marisa_gone",
      name: "雾雨魔理沙",
      fromChunk: [0, 0],
      targetRegion: "long_winter_snowfield",
      arrivalNote: "魔理沙在雪原边等你",
    });
    expect(reloc).not.toBeNull();
    expect(relocationToQuestStep(reloc!, regions).targetChunk).toEqual([3, -6]);

    // 3a) 若 Builder 在新区块误复用已为 true 的 flag_marisa_gone 作为 disappearIfFlag，gsk_wire_dialogue 必须拦截报错！
    const badWire = wireDialogueForAgent(
      {
        cx: 1,
        cy: -5,
        entityId: "ent_marisa_snowfield",
        entityName: "雾雨魔理沙",
        actorId: "marisa",
        disappearIfFlag: "flag_marisa_gone",
        dialogue: [
          {
            speaker: "雾雨魔理沙",
            text: "哟，等你半天了！",
            choices: [
              { label: "选项A", nextNode: 1 },
              { label: "选项B", nextNode: 1 },
            ],
          },
          { speaker: "雾雨魔理沙", text: "走吧。" },
        ],
      },
      compiled,
      runtime,
    );
    expect(badWire.ok).toBe(false);
    expect(badWire.errors.some((e) => e.includes("flag_marisa_gone") && e.includes("隐身"))).toBe(true);
    expect(badWire.warnings.some((w) => w.includes("缺乏差异化"))).toBe(true);

    // 3b) 魔理沙用新 flag 在边缘区块 (1,-5) 现身后，reconcile 自动把约定坐标更新到 (1,-5) [8,7]，碰面后置为 met
    const snowEdge = compileAndValidateChunk(
      1,
      -5,
      {
        biome: "snowfield",
        title: "长冬雪原·南缘",
        ground: new Array(16).fill("****************"),
        entities: [
          {
            id: "ent_marisa_snowfield",
            actorId: "marisa",
            kind: "npc",
            name: "雾雨魔理沙",
            x: 8,
            y: 7,
            marker: "!",
            appearance: { sprite: "marisa", hair: "#f4dc6a", outfit: "#2a2a35", accent: "#fff", hat: "witch" },
            disappearIfFlag: "flag_marisa_snowfield_left",
            dialogue: [{ speaker: "雾雨魔理沙", text: "终于找到我了！" }],
          },
        ],
      },
      regions,
      {},
      "agent",
    );
    compiled.chunks["1,-5"] = snowEdge.data!;
    runtime.reconcileCastWithCompiled(compiled);
    expect(runtime.castRelocations[0].status).toBe("placed");
    expect(runtime.castRelocations[0].placedChunk).toEqual([1, -5]);
    expect(runtime.castRelocations[0].placedTile).toEqual([8, 7]);
    expect(relocationToQuestStep(runtime.castRelocations[0], regions).targetChunk).toEqual([1, -5]);
    expect(relocationToQuestStep(runtime.castRelocations[0], regions).targetEntityId).toBe("ent_marisa_snowfield");

    expect(runtime.markRelocationMet("ent_marisa_snowfield")).toBe(true);
    expect(runtime.castRelocations[0].status).toBe("met");
  });

  it("Distinguishes player/npc/narration roles, warns on distant ungenerated destinations & repeated reply, and strictly enforces orthogonal frontier connectivity", async () => {
    // 1) RPG 对话角色归属判断
    const marisaEnt = {
      id: "ent_marisa",
      kind: "npc" as const,
      name: "雾雨魔理沙",
      x: 11,
      y: 10,
      marker: "!" as const,
      appearance: { sprite: "marisa" as const, hair: "#f6e07a", outfit: "#2b2b39", accent: "#fff", hat: "witch" as const },
      dialogue: [],
    };
    const boxEnt = {
      id: "ent_box",
      kind: "shrine_spot" as const,
      name: "空荡荡的赛钱箱",
      x: 7,
      y: 6,
      marker: "?" as const,
      appearance: { hair: "#6b4a2f", outfit: "#a83232", accent: "#e8d9a8" },
      dialogue: [],
    };
    expect(detectSpeakerRole("博丽灵梦", marisaEnt, "reimu")).toBe("player");
    expect(detectSpeakerRole("雾雨魔理沙", marisaEnt, "reimu")).toBe("npc");
    expect(detectSpeakerRole("雾雨魔理沙", marisaEnt, "marisa")).toBe("player");
    expect(detectSpeakerRole("旁白", marisaEnt, "reimu")).toBe("narration");
    expect(detectSpeakerRole("空荡荡的赛钱箱", boxEnt, "reimu")).toBe("narration");
    expect(detectSpeakerRole("博丽灵梦", boxEnt, "reimu")).toBe("player");

    // 2) gsk_wire_dialogue 校验远距离未生成目的地 + reply 与下一节点重复台词
    const regions: RegionsData = {
      start: { chunk: [0, 0], tile: [7, 9] },
      bounds: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
      regions: [
        { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起点" },
        { id: "far_pass", name: "残雪山道", biome: "snowfield", center: [-3, 8], radius: 3, description: "远山" },
        { id: "human_village", name: "人间之里", biome: "village", center: [2, 2], radius: 1.5, description: "村落" },
      ],
    };
    const origin = createFixedShrineOriginChunk();
    const compiled: CompiledWorld = {
      regions,
      story: null,
      chunks: { "0,0": origin },
    };
    const runtime = new WorldRuntimeState("reimu");
    const wire = wireDialogueForAgent(
      {
        cx: 0,
        cy: 0,
        entityId: "ent_marisa_sky",
        entityName: "雾雨魔理沙",
        dialogue: [
          {
            id: "start",
            speaker: "雾雨魔理沙",
            text: "南边有发光碎片。",
            choices: [
              {
                label: "你打算先上船？",
                nextNode: "race",
                reply: "「当然！这叫先到先得。」",
                prioritizeDestination: { regionId: "far_pass", reason: "去残雪山道找碎片" },
              },
            ],
          },
          {
            id: "race",
            speaker: "雾雨魔理沙",
            text: "当然！这叫先到先得。不过船飞得太高了。",
          },
        ],
      },
      compiled,
      runtime,
    );
    expect(wire.ok).toBe(true);
    expect(wire.warnings.some((w) => w.includes("尚未生成的地图") && w.includes("残雪山道"))).toBe(true);
    expect(wire.warnings.some((w) => w.includes("开头台词重复"))).toBe(true);

    // 3) 强约束：优先预热只允许挑选与已生成区块四向直接联通的前沿，绝不在远方生成孤岛
    runtime.addPriorityDestination(compiled, {
      regionId: "far_pass",
      chunk: [0, 4],
      reason: "主线：南下残雪山道",
      priority: 96,
      source: "quest",
    });
    runtime.addPriorityDestination(compiled, {
      regionId: "human_village",
      chunk: [2, 2],
      reason: "支线：前往人间之里",
      priority: 80,
      source: "quest",
    });
    const batch = runtime.pickNextPriorityChunks(compiled, new Set(), 4);
    expect(batch.length).toBeGreaterThan(0);
    // 每一块都必须与 (0,0) 四向直接邻接（绝不会跳过空隙出现 (0,2) 或 (2,2)）
    for (const item of batch) {
      expect(Math.abs(item.cx) + Math.abs(item.cy)).toBe(1);
    }
    expect(batch.map((b) => `${b.cx},${b.cy}`)).not.toContain("0,2");
    expect(batch.map((b) => `${b.cx},${b.cy}`)).not.toContain("2,2");

    // 4) 即使已生成 (0,1) 与 (1,1)，通往 (2,2) 也必须先选 (1,2) 或 (2,1)，绝不跳对角线生成孤岛 (2,2)
    const compiledMid: CompiledWorld = {
      ...compiled,
      chunks: {
        "0,0": origin,
        "0,1": { ...origin, cx: 0, cy: 1 },
        "1,1": { ...origin, cx: 1, cy: 1 },
      },
    };
    const rtVillage = new WorldRuntimeState("reimu");
    rtVillage.prioritizeTrackedQuest(compiledMid, {
      questId: "q_side_village",
      title: "人里传来的咳嗽声",
      regionId: "human_village",
      chunk: [2, 2],
    });
    const villageStep = rtVillage.pickNextPriorityChunks(compiledMid, new Set(), 2);
    expect(villageStep.length).toBeGreaterThanOrEqual(1);
    for (const st of villageStep) {
      expect(["1,2", "2,1"]).toContain(`${st.cx},${st.cy}`);
    }
    expect(villageStep.map((s) => `${s.cx},${s.cy}`)).not.toContain("2,2");

    // 5) checkWorkingTree 闸门硬拦截与现有区域不四向联通的孤岛区块，且对方向词相反的 story.ts 发出 warning
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
    });
    const wt = repo.checkoutWorkingTree();
    wt.write("map/chunks/c_2_2.chunk.ts", makeValidEastChunkSource());
    const islandChk = await checkWorkingTree(wt, ["map/chunks/c_2_2.chunk.ts"]);
    expect(islandChk.ok).toBe(false);
    expect(islandChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("四向联通"))).toBe(true);

    const wtStory = repo.checkoutWorkingTree();
    wtStory.write("bible/story.ts", `
      import { defineStory } from "../sdk";
      export default defineStory({
        gameId: "th06",
        title: "方向测试",
        premise: "测试",
        adaptation: ["测试"],
        chapters: [
          { id: "ch0", title: "序", regions: ["human_village"], summary: "s", objectives: ["o"], minutes: 5 },
          { id: "ch1", title: "破", regions: ["human_village"], summary: "s", objectives: ["o"], minutes: 5 },
          { id: "ch2", title: "急", regions: ["human_village"], summary: "s", objectives: ["o"], minutes: 5 },
        ],
        questChain: [
          ...[0, 0, 1, 1, 2, 2].map((ci, i) => ({
            id: "m" + i, chapterIndex: ci, track: "main", title: "主线" + i, description: "d",
            targetRegion: "human_village", targetChunk: [0, -2 - i], targetName: "t", completeFlag: "flag_m" + i,
            autoCompleteOnEnter: true, hint: "向北",
          })),
          {
          id: "q_v",
          chapterIndex: 0,
          track: "side",
          title: "人里传来的咳嗽声",
          description: "去西南方的人里看看。",
          targetChunk: [2, 2],
          targetName: "人间之里",
          completeFlag: "flag_v",
          hint: "人间之里在神社的西南方（西两格、南两格）。",
        }],
        origin: "agent",
      });
    `);
    const storyDirChk = await checkWorkingTree(wtStory, ["bible/story.ts"]);
    expect(storyDirChk.ok).toBe(true);
    expect(storyDirChk.diagnostics.some((d) => d.severity === "warning" && d.message.includes("相反的方位词"))).toBe(true);
  });

  it("Prevents dialogue branch fallthrough, catches lake lava, enforces tile-level walkability from (0,0), and blocks cross-chunk actor clones", async () => {
    // 1) 对话分支防串台：菱形合流（魔理沙三选一 -> 跳过兄弟分支直达 marisa_go）
    const marisaDlg = [
      {
        id: "marisa_choice",
        speaker: "雾雨魔理沙",
        text: "打算从哪儿查起？",
        choices: [
          { label: "顺着雾走", nextNode: "marisa_north" },
          { label: "去人间之里", nextNode: "marisa_village" },
          { label: "惦记书吧", nextNode: "marisa_tease" },
        ],
      },
      { id: "marisa_north", speaker: "雾雨魔理沙", text: "那我先去北边林道等你。" },
      { id: "marisa_village", speaker: "雾雨魔理沙", text: "村里灯笼白天点着都没用。" },
      { id: "marisa_tease", speaker: "雾雨魔理沙", text: "借书不算偷。" },
      {
        id: "marisa_go",
        speaker: "雾雨魔理沙",
        text: "总之先分头行动吧！",
        choices: [{ label: "等我", nextNode: "marisa_after" }],
      },
      { id: "marisa_after", speaker: "雾雨魔理沙", text: "先走一步！" },
    ];
    expect(resolveNextDialogueNodeIndex(marisaDlg, 1)).toBe(4); // marisa_north -> marisa_go（绝不串到 marisa_village）
    expect(resolveNextDialogueNodeIndex(marisaDlg, 2)).toBe(4); // marisa_village -> marisa_go
    expect(resolveNextDialogueNodeIndex(marisaDlg, 3)).toBe(4); // marisa_tease -> marisa_go
    expect(resolveNextDialogueNodeIndex(marisaDlg, 5)).toBe(-1); // marisa_after -> 结束

    // 2) 终结兄弟分支（无后续合流节点）：各自结束后直接返回 -1，绝不穿透进另一分支
    const leafDlg = [
      {
        id: "start",
        speaker: "大妖精",
        text: "要收下残片吗？",
        choices: [
          { label: "收下", nextNode: "explain_shard" },
          { label: "提醒躲避", nextNode: "warn_safety" },
        ],
      },
      { id: "explain_shard", speaker: "大妖精", text: "残片是从湖对岸飘来的。" },
      { id: "warn_safety", speaker: "大妖精", text: "谢谢你关心我！" },
    ];
    expect(resolveNextDialogueNodeIndex(leafDlg, 1)).toBe(-1);
    expect(resolveNextDialogueNodeIndex(leafDlg, 2)).toBe(-1);

    // 3) 显式 DialogueNode.nextNode（跳转或 null/"end" 结束）
    const explicitDlg = [
      { id: "a", speaker: "灵梦", text: "第一句", nextNode: "c" },
      { id: "b", speaker: "灵梦", text: "被跳过", nextNode: null },
      { id: "c", speaker: "灵梦", text: "结束句", nextNode: "end" },
    ];
    expect(resolveNextDialogueNodeIndex(explicitDlg, 0)).toBe(2);
    expect(resolveNextDialogueNodeIndex(explicitDlg, 1)).toBe(-1);
    expect(resolveNextDialogueNodeIndex(explicitDlg, 2)).toBe(-1);

    // 4) 湖泊地貌误用 'L' (lava) 必须被硬拦截
    const origin = createFixedShrineOriginChunk();
    const repo = new WorldRepo({ "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin) });
    const wtLava = repo.checkoutWorkingTree();
    wtLava.write("map/chunks/c_0_-1.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "误用熔岩的湖",
        ground: [
          "~~~~~~~~~~~~LLLL",
          "~~~~~~~~~~~~LLLL",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "~~~~~~~~~~~~~~~~",
          "======~~~~~~~~~~",
        ],
      });
    `);
    const lavaChk = await checkWorkingTree(wtLava);
    expect(lavaChk.ok).toBe(false);
    expect(lavaChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("熔岩 'L'"))).toBe(true);

    // 5) 真实格级可步行连通校验：南邻北缘被深水 W 封死时，北侧区块必须被硬拦截
    const wtBlocked = repo.checkoutWorkingTree();
    wtBlocked.write("map/chunks/c_0_-1.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "北缘封死的湖岸",
        ground: [
          "WWWWWWWWWWWWWWWW",
          "WWWWWWWWWWWWWWWW",
          "~~~~~~~~~~~~~~~~",
          "ssssssssssssssss",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
        ],
      });
    `);
    wtBlocked.write("map/chunks/c_0_-2.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "走不进去的湖心岛",
        ground: Array(16).fill(",,,,,,,,,,,,,,,,") ,
      });
    `);
    const walkChk = await checkWorkingTree(wtBlocked);
    expect(walkChk.ok).toBe(false);
    expect(
      walkChk.diagnostics.some(
        (d) => d.severity === "error" && d.file === "map/chunks/c_0_-2.chunk.ts" && d.message.includes("无法从起始神社 (0,0) 步行抵达"),
      ),
    ).toBe(true);

    // 6) 跨区块人物分身拦截 & getPendingArrivalsForChunk 精确匹配目标区块
    const wtClone = repo.checkoutWorkingTree();
    wtClone.write("map/chunks/c_1_-1.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "forest",
        title: "西林",
        ground: Array(16).fill(",,,,,,,,,,,,,,,="),
        entities: [{
          id: "ent_marisa_1", actorId: "marisa", kind: "npc", name: "雾雨魔理沙",
          x: 8, y: 8, marker: "!", appearIfFlag: "flag_marisa_left_shrine",
          appearance: { sprite: "marisa", hair: "#f4e07a", outfit: "#2b2b3a", accent: "#fff", hat: "witch" },
          dialogue: [{ id: "s", speaker: "雾雨魔理沙", text: "嗨！" }],
        }],
      });
    `);
    wtClone.write("map/chunks/c_0_-1.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "forest",
        title: "北林",
        ground: Array(16).fill(",,,,,,,==,,,,,,,"),
        entities: [{
          id: "ent_marisa_2", actorId: "marisa", kind: "npc", name: "雾雨魔理沙",
          x: 8, y: 8, marker: "!", appearIfFlag: "flag_marisa_left_shrine",
          appearance: { sprite: "marisa", hair: "#f4e07a", outfit: "#2b2b3a", accent: "#fff", hat: "witch" },
          dialogue: [{ id: "s", speaker: "雾雨魔理沙", text: "我也在北林！" }],
        }],
      });
    `);
    const cloneChk = await checkWorkingTree(wtClone);
    expect(cloneChk.ok).toBe(false);
    expect(cloneChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("产生分身"))).toBe(true);

    // 精确匹配目标区块：move_npc 指向 yoake_trail 的 (0,-3) 时，同区域的 (1,-2) 不应收到待抵达提示
    const rtCast = new WorldRuntimeState("reimu");
    const mockCompiled: CompiledWorld = {
      regions: {
        start: { chunk: [0, 0], tile: [7, 9] },
        bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
        regions: [{ id: "yoake_trail", name: "宵暗林道", biome: "forest", center: [0, -3], radius: 2, description: "" }],
      },
      story: null,
      chunks: { "0,0": origin },
    };
    rtCast.recordRelocation(mockCompiled, {
      actorId: "marisa",
      entityId: "ent_marisa_shrine",
      name: "雾雨魔理沙",
      fromChunk: [0, 0],
      targetRegion: "yoake_trail",
      targetChunk: [0, -3],
      arrivalNote: "在岔路口等你",
    });
    expect(rtCast.getPendingArrivalsForChunk(0, -3, "yoake_trail").length).toBe(1);
    expect(rtCast.getPendingArrivalsForChunk(1, -2, "yoake_trail").length).toBe(0);
  });

  it("Hard-blocks dialogue move_npc/activate_quest targeting ungenerated chunks, blocks entities trapped behind deep water, and allows choice nextNode: null", async () => {
    const origin = createFixedShrineOriginChunk();
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
      "map/regions.ts": `
        import { defineRegions } from "../sdk";
        export default defineRegions({
          start: { chunk: [0, 0], tile: [7, 9] },
          bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
          regions: [
            { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起点" },
            { id: "yoiyami_path", name: "宵暗林道", biome: "forest", center: [0, -1], radius: 1.2, description: "北参道" },
            { id: "misty_lake", name: "雾之湖", biome: "lake", center: [0, -2], radius: 1.8, description: "雾之湖" },
          ],
        });
      `,
    });

    // 1) 对话里的 move_npc / activate_quest 指向未生成区块 (0,-2) 时，checkWorkingTree 必须硬拦截
    const wtBadDlg = repo.checkoutWorkingTree();
    const shrineWithUngeneratedDest = {
      ...origin,
      entities: [
        {
          id: "ent_marisa_shrine",
          actorId: "marisa",
          kind: "npc" as const,
          name: "雾雨魔理沙",
          x: 7,
          y: 7,
          marker: "!" as const,
          appearance: { sprite: "marisa" as const, hair: "#f6d36b", outfit: "#2a2a35", accent: "#fff", hat: "witch" as const },
          disappearIfFlag: "marisa_scouted",
          dialogue: [
            {
              id: "start",
              speaker: "雾雨魔理沙",
              text: "我先去雾之湖探路！",
              choices: [
                {
                  label: "走吧",
                  nextNode: null,
                  setFlag: "marisa_scouted",
                  effects: [
                    { type: "move_npc" as const, actorId: "marisa", name: "雾雨魔理沙", targetRegion: "misty_lake", targetChunk: [0, -2] as [number, number], arrivalNote: "在雾之湖等你" },
                    {
                      type: "activate_quest" as const,
                      quest: {
                        id: "q_lake",
                        chapterIndex: 0,
                        title: "前往雾之湖",
                        description: "去湖边找魔理沙",
                        targetRegion: "misty_lake",
                        targetChunk: [0, -2] as [number, number],
                        targetName: "雾雨魔理沙",
                        completeFlag: "flag_met_marisa_lake",
                        hint: "向北走",
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    wtBadDlg.write("map/chunks/c_0_0.chunk.ts", chunkDataToSourceTS(shrineWithUngeneratedDest));
    const badDlgChk = await checkWorkingTree(wtBadDlg);
    expect(badDlgChk.ok).toBe(false);
    expect(badDlgChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("move_npc") && d.message.includes("尚未生成的区块 (0,-2)"))).toBe(true);
    expect(badDlgChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("activate_quest") && d.message.includes("尚未生成的区块 (0,-2)"))).toBe(true);
    expect(badDlgChk.diagnostics.some((d) => d.message.includes("nextNode=null"))).toBe(false);

    // 2) 当连通且可步行的 (0,-1) 与 (0,-2) 已生成后，同一段对话必须顺利通过
    wtBadDlg.write("map/chunks/c_0_-1.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "forest",
        title: "宵暗林道",
        ground: Array(16).fill(",,,,,,,==,,,,,,,"),
      });
    `);
    wtBadDlg.write("map/chunks/c_0_-2.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "雾之湖·南岸",
        ground: Array(16).fill("~~~~~~~==~~~~~~~"),
      });
    `);
    const okDlgChk = await checkWorkingTree(wtBadDlg);
    expect(okDlgChk.ok).toBe(true);

    // 3) 区块中段一整行深水 WWWWWWWWWWWWWWWW 把实体与北缘截断时：
    //    (a) 截断区块本身的不可达实体必须被硬拦截；
    //    (b) 尝试连接其北缘的相邻区块必须拿到“内部被深水/墙截断”的真实接缝诊断！
    const wtSplit = repo.checkoutWorkingTree();
    wtSplit.write("map/chunks/c_0_-1.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "被深水腰斩的湖岸",
        ground: [
          "~~~~~WWWWWW~~~~~",
          "~~~~~WWWWWW~~~~~",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          ",,,,,,,,,,,,,,,,",
          "WWWWWWWWWWWWWWWW",
          "WWWWWWWWWWWWWWWW",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
        ],
        entities: [{
          id: "ent_trapped_marisa",
          actorId: "marisa",
          kind: "npc",
          name: "被隔在深水对岸的魔理沙",
          x: 8,
          y: 6,
          marker: "!",
          appearance: { sprite: "marisa", hair: "#f6d36b", outfit: "#2a2a35", accent: "#fff", hat: "witch" },
          dialogue: [{ id: "s", speaker: "魔理沙", text: "你走不过来！" }],
        }],
      });
    `);
    wtSplit.write("map/chunks/c_0_-2.chunk.ts", `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "北湖心",
        ground: Array(16).fill("~~~~~~~~~~~~~~~~"),
      });
    `);
    const splitChk = await checkWorkingTree(wtSplit);
    expect(splitChk.ok).toBe(false);
    expect(
      splitChk.diagnostics.some(
        (d) => d.severity === "error" && d.file === "map/chunks/c_0_-1.chunk.ts" && d.message.includes("ent_trapped_marisa") && d.message.includes("无法从起始神社 (0,0) 步行抵达"),
      ),
    ).toBe(true);
    expect(
      splitChk.diagnostics.some(
        (d) => d.severity === "error" && d.file === "map/chunks/c_0_-2.chunk.ts" && d.message.includes("内部被整行深水/墙截断"),
      ),
    ).toBe(true);
  });

  it("bash 安全检查放行地图点号字符串且严格拦截父目录穿越，诊断报告将 error 置于末尾显著位置", () => {
    const runDir = "/workspace/run";
    const repoRoot = "/workspace/repo";
    // 放行地图 overlay 点号字面量与合法 sdk import
    expect(checkBashCommandSafety(`node -e "const rows=['..B..', '....']; console.log(rows.length);"`, runDir, repoRoot).ok).toBe(true);
    expect(checkBashCommandSafety(`node -e 'import { defineChunk } from "../../sdk"; console.log("..");'`, runDir, repoRoot).ok).toBe(true);
    // 严格拦截父目录穿越
    expect(checkBashCommandSafety(`cd .. && ls`, runDir, repoRoot).ok).toBe(false);
    expect(checkBashCommandSafety(`ls ../`, runDir, repoRoot).ok).toBe(false);
    expect(checkBashCommandSafety(`node -e "require('../secret')"`, runDir, repoRoot).ok).toBe(false);
    expect(checkBashCommandSafety(`cat foo/..`, runDir, repoRoot).ok).toBe(false);

    // 诊断报告把 error 排在 warning 之后（紧靠汇总行），防止被旧文件 warning 淹没
    const rep = formatDiagnosticsReport([
      { severity: "error", file: "a.ts", message: "关键错误" },
      { severity: "warning", file: "b.ts", message: "一般提醒" },
    ]);
    expect(rep.indexOf("一般提醒")).toBeLessThan(rep.indexOf("关键错误"));
    expect(rep.endsWith("✘ gsk check: 1 error(s), 1 warning(s)")).toBe(true);
  });

  it("A-1: checkWorkingTree with a single target path always unions dirty sibling edits in wt.touched before BFS", async () => {
    const origin = createFixedShrineOriginChunk();
    const blockedMidSrc = `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "被深水阻断的湖岸",
        ground: [
          "WWWWWWWWWWWWWWWW",
          "WWWWWWWWWWWWWWWW",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
          ",,,,,,,==,,,,,,,",
        ],
      });
    `;
    const bridgedMidSrc = `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "已架桥的湖岸",
        ground: Array(16).fill(",,,,,,,HH,,,,,,,"),
      });
    `;
    const northTargetSrc = `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "lake",
        title: "湖心栈桥",
        ground: Array(16).fill("~~~~~~~HH~~~~~~~"),
      });
    `;
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
      "map/chunks/c_0_-1.chunk.ts": blockedMidSrc,
    });
    const initial = await checkWorkingTree(repo.checkoutWorkingTree());
    expect(initial.ok).toBe(true);

    // 模拟 Builder 改好了脏邻块 c_0_-1（架起木桥），然后仅对 c_0_-2 调用 checkWorkingTree
    const wt = repo.checkoutWorkingTree();
    wt.write("map/chunks/c_0_-1.chunk.ts", bridgedMidSrc);
    wt.write("map/chunks/c_0_-2.chunk.ts", northTargetSrc);
    const singleTargetChk = await checkWorkingTree(wt, ["map/chunks/c_0_-2.chunk.ts"], initial.compiled);
    expect(singleTargetChk.ok).toBe(true);
    expect(singleTargetChk.compiled.chunks["0,-2"]).toBeTruthy();
    expect(singleTargetChk.compiled.chunks["0,-1"]?.title).toBe("已架桥的湖岸");
  });

  it("A-2: supports DialogueNode-level setFlag/giveItem/addClue/effects and matches them in entityCanFulfillQuest", () => {
    const origin = createFixedShrineOriginChunk();
    const res = compileAndValidateChunk(
      0,
      -1,
      {
        biome: "forest",
        title: "林间小路",
        ground: Array(16).fill(",,,,,,,==,,,,,,,"),
        entities: [
          {
            id: "ent_node_clue",
            kind: "npc",
            name: "线索妖精",
            x: 7,
            y: 7,
            marker: "!",
            appearance: { hair: "#88c", outfit: "#335", accent: "#fff", hat: "ribbon" },
            completedIfFlag: "flag_node_clue_done",
            blocksPassageUntilFlag: true,
            dialogue: [
              {
                id: "n0",
                speaker: "线索妖精",
                text: "这是林间飘落的红雾结晶！",
                setFlag: "flag_node_clue_done",
                addClue: { id: "c_node", title: "节点级线索", region: "forest", summary: "直接挂在 DialogueNode 上" },
                giveItem: { id: "i_node", name: "雾露", kind: "clue_item", desc: "节点级道具" },
                effects: [{ type: "banner", text: "获得雾露" }],
              },
            ],
          },
        ],
      },
      testRegions,
    );
    expect(res.data).not.toBeNull();
    // 节点级 setFlag 解除 blocksPassageUntilFlag，不应误报永久拦路 warning
    expect(res.diagnostics.some((d) => d.message.includes("永久拦路"))).toBe(false);
    const ent = res.data!.entities[0];
    expect(ent.dialogue[0].addClue?.id).toBe("c_node");
    const q: QuestStep = {
      id: "q_node",
      chapterIndex: 0,
      title: "寻访妖精",
      description: "打听红雾结晶",
      targetChunk: [0, -1],
      targetName: "线索妖精",
      completeFlag: "flag_node_clue_done",
      hint: "向北",
    };
    expect(entityCanFulfillQuest(ent, q)).toBe(true);
    const resolved = resolveQuestTarget(q, { "0,0": origin, "0,-1": res.data! }, testRegions, {});
    expect(resolved.resolvedBy).toBe("complete_flag");
    expect(resolved.entity?.id).toBe("ent_node_clue");
  });

  it("Strictly blocks ALL ungenerated-chunk move_npc/activate_quest (including targetRegion & questId), while prioritizing dialogue directions & bootstrap first-stop", async () => {
    const origin = createFixedShrineOriginChunk();
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
      "map/regions.ts": `
        import { defineRegions } from "../sdk";
        export default defineRegions({
          start: { chunk: [0, 0], tile: [7, 9] },
          bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
          regions: [
            { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起点" },
            { id: "yoake_path", name: "宵暗林道", biome: "forest", center: [0, 1], radius: 1.2, description: "神社南邻林道" },
            { id: "misty_lake", name: "雾之湖", biome: "lake", center: [0, -2], radius: 1.8, description: "雾之湖" },
          ],
        });
      `,
      "bible/story.ts": `
        import { defineStory } from "../sdk";
        export default defineStory({
          gameId: "th06",
          title: "红雾异变",
          premise: "测试",
          adaptation: ["测试"],
          chapters: [{ id: "ch0", title: "序", regions: ["hakurei_shrine", "yoake_path", "misty_lake"], summary: "s", objectives: ["o"], minutes: 5 }],
          questChain: [
            {
              id: "q_south_first",
              chapterIndex: 0,
              track: "main",
              title: "探查宵暗林道",
              description: "去南邻林道查看红雾",
              targetRegion: "yoake_path",
              targetChunk: [0, 1],
              targetName: "宵暗林道",
              completeFlag: "flag_south_checked",
              autoCompleteOnEnter: true,
              hint: "向南穿过鸟居",
            },
            {
              id: "q_lake_hook",
              chapterIndex: 1,
              track: "main",
              title: "探查雾之湖",
              description: "前往北方雾之湖调查红雾源头",
              targetRegion: "misty_lake",
              targetName: "雾之湖畔",
              completeFlag: "flag_lake_checked",
              hint: "向北前往雾之湖",
            },
          ],
          origin: "agent",
        });
      `,
    });

    // 1) 当 (0,-2) 尚未生成时，即使只填 targetRegion 或用 questId 引用 story.questChain，checkWorkingTree 也必须硬拦截！
    const wtRegionBlocked = repo.checkoutWorkingTree();
    wtRegionBlocked.write(
      "map/chunks/c_0_0.chunk.ts",
      chunkDataToSourceTS({
        ...origin,
        entities: [
          {
            id: "ent_marisa_ungen",
            actorId: "marisa",
            kind: "npc",
            name: "雾雨魔理沙",
            x: 7,
            y: 7,
            marker: "!",
            appearance: { sprite: "marisa", hair: "#f6d36b", outfit: "#2a2a35", accent: "#fff", hat: "witch" },
            disappearIfFlag: "flag_marisa_went_lake",
            dialogue: [
              {
                id: "start",
                speaker: "雾雨魔理沙",
                text: "我先飞去雾之湖那边探路，你也跟过来吧！",
                choices: [
                  {
                    label: "湖边见",
                    nextNode: null,
                    setFlag: "flag_marisa_went_lake",
                    effects: [
                      { type: "move_npc", actorId: "marisa", name: "雾雨魔理沙", targetRegion: "misty_lake", arrivalNote: "在雾之湖等你" },
                      { type: "activate_quest", questId: "q_lake_hook" },
                      {
                        type: "activate_quest",
                        quest: {
                          id: "q_inline_region",
                          title: "湖畔异变传闻",
                          description: "打听雾之湖上的冷雾",
                          targetRegion: "misty_lake",
                          targetName: "雾之湖",
                          completeFlag: "flag_inline_done",
                          hint: "向北走",
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const blockedChk = await checkWorkingTree(wtRegionBlocked);
    expect(blockedChk.ok).toBe(false);
    expect(blockedChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("move_npc") && d.message.includes("(0,-2)"))).toBe(true);
    expect(blockedChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("activate_quest") && d.message.includes("探查雾之湖"))).toBe(true);
    expect(blockedChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("activate_quest") && d.message.includes("湖畔异变传闻"))).toBe(true);

    // 2) 当首站邻块 (0,1) 真实存在且可步行抵达后，指向 (0,1) 的 move_npc / questId / inline activate_quest 全部放行！
    const starterBundle = createSeedStarterBundle();
    const wtSouthOk = repo.checkoutWorkingTree();
    wtSouthOk.write("map/chunks/c_0_1.chunk.ts", chunkDataToSourceTS(starterBundle.chunks["0,1"]));
    wtSouthOk.write(
      "map/chunks/c_0_0.chunk.ts",
      chunkDataToSourceTS({
        ...origin,
        entities: [
          {
            id: "ent_marisa_south_ok",
            actorId: "marisa",
            kind: "npc",
            name: "雾雨魔理沙",
            x: 7,
            y: 7,
            marker: "!",
            appearance: { sprite: "marisa", hair: "#f6d36b", outfit: "#2a2a35", accent: "#fff", hat: "witch" },
            dialogue: [
              {
                id: "start",
                speaker: "雾雨魔理沙",
                text: "南边林道就在鸟居外头，一起去看看吧！",
                choices: [
                  {
                    label: "走吧",
                    nextNode: null,
                    effects: [
                      { type: "activate_quest", questId: "q_south_first" },
                      { type: "prioritize_destination", regionId: "misty_lake", reason: "远方雾之湖静默预热" },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const southOkChk = await checkWorkingTree(wtSouthOk, ["map/chunks/c_0_1.chunk.ts", "map/chunks/c_0_0.chunk.ts"]);
    expect(southOkChk.ok).toBe(true);

    // 3) wireDialogueForAgent 同样严禁指向未生成区块的 npcGoesTo（即便只填 targetRegion），但允许 prioritizeDestination 静默预热
    const rt = new WorldRuntimeState("reimu");
    const wireRegionBlocked = wireDialogueForAgent(
      {
        cx: 0,
        cy: 0,
        entityId: "ent_marisa_ungen",
        entityName: "雾雨魔理沙",
        actorId: "marisa",
        dialogue: [
          {
            id: "s",
            speaker: "雾雨魔理沙",
            text: "雾之湖见！",
            choices: [
              {
                label: "好",
                npcGoesTo: { targetRegion: "misty_lake", arrivalNote: "湖边等你" },
              },
            ],
          },
        ],
      },
      southOkChk.compiled,
      rt,
    );
    expect(wireRegionBlocked.ok).toBe(false);
    expect(wireRegionBlocked.errors.some((e) => e.includes("尚未生成的区块 (0,-2)"))).toBe(true);
    expect(rt.priorityDestinations.some((d) => d.regionId === "misty_lake")).toBe(true);

    const wireSilentPrefetch = wireDialogueForAgent(
      {
        cx: 0,
        cy: 0,
        entityId: "ent_marisa_hint",
        entityName: "雾雨魔理沙",
        dialogue: [
          {
            id: "s",
            speaker: "雾雨魔理沙",
            text: "听说北边雾气很重，回头我们再去瞧瞧。",
            choices: [
              {
                label: "知道了",
                prioritizeDestination: { regionId: "misty_lake", reason: "远方传闻静默预热" },
              },
            ],
          },
        ],
      },
      southOkChk.compiled,
      rt,
    );
    expect(wireSilentPrefetch.ok).toBe(true);

    // 4) pickBootstrapAdjacentChunk 在仅有 (0,0) 时精准挑出距 (0,0) 仅 1 格的首站邻块 [0,1]，在 (0,1) 已存在时顺延至未生成前沿 [0,2]！
    const compiledOnlyOrigin: CompiledWorld = {
      ...southOkChk.compiled,
      chunks: { "0,0": southOkChk.compiled.chunks["0,0"] },
    };
    expect(pickBootstrapAdjacentChunk(compiledOnlyOrigin)).toEqual([0, 1]);
    expect(pickBootstrapAdjacentChunk(southOkChk.compiled)).toEqual([0, 2]);

    const rtPrio = new WorldRuntimeState("reimu");
    // 玩家在 (0,0) 仅仅往西转了个身（dir="left"），但 (0,0) 的对话里指向正南 (0,1)
    rtPrio.updatePlayerSnapshot({ position: { cx: 0, cy: 0, tx: 6, ty: 8, lx: 6, ly: 8, dir: "left" } });
    rtPrio.seedPrioritiesFromCompiled(compiledOnlyOrigin);
    const picked = rtPrio.pickNextPriorityChunks(compiledOnlyOrigin, new Set(), 2);
    expect(picked.length).toBeGreaterThan(0);
    // 必须优先推进正南 (0,1)（对话任务方向）或正北 (0,-1)（对话预热方向），绝不能让随机面朝西边 (-1,0) 抢占首槽！
    expect([picked[0].cx, picked[0].cy]).toEqual([0, 1]);
    expect(picked.some((p) => p.cx === -1 && p.cy === 0)).toBe(false);
    expect(rtPrio.hasUrgentUngeneratedDestination(compiledOnlyOrigin, new Set())).toBe(true);

    // 5) 未知/不存在的 targetRegion 必须仍然报错
    const wtBadRegion = repo.checkoutWorkingTree();
    wtBadRegion.write(
      "map/chunks/c_0_0.chunk.ts",
      chunkDataToSourceTS({
        ...origin,
        entities: [
          {
            id: "ent_bad_reg",
            kind: "npc",
            name: "迷路妖精",
            x: 7,
            y: 7,
            marker: "!",
            appearance: { hair: "#88c", outfit: "#335", accent: "#fff", hat: "ribbon" },
            dialogue: [
              {
                id: "s",
                speaker: "迷路妖精",
                text: "去不存在的区域！",
                choices: [
                  {
                    label: "走",
                    effects: [{ type: "move_npc", name: "迷路妖精", targetRegion: "nonexistent_region", arrivalNote: "去那里" }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const badRegChk = await checkWorkingTree(wtBadRegion);
    expect(badRegChk.ok).toBe(false);
    expect(badRegChk.diagnostics.some((d) => d.severity === "error" && d.message.includes("nonexistent_region"))).toBe(true);
  });

  it("A-8: enforces identical-error/nudge/tool-call circuit-breakers, fatal 401/402 detection, builder session rotation, and bounded prefetch proximity", () => {
    // 1) 连续 3 次相同 gsk_check 错误触发熔断（即使行号略有变化）
    const guard = createRunLoopGuard({ maxIdenticalErrors: 3, maxNudges: 4, maxToolCalls: 10 });
    expect(guard.recordCheckError("map/chunks/c_0_-5.chunk.ts:12: error: 无法从起始神社 (0,0) 步行抵达\n✘ gsk check: 1 error(s)").tripped).toBe(false);
    expect(guard.recordCheckError("map/chunks/c_0_-5.chunk.ts:18: error: 无法从起始神社 (0,0) 步行抵达\n✘ gsk check: 1 error(s)").tripped).toBe(false);
    const third = guard.recordCheckError("map/chunks/c_0_-5.chunk.ts:25: error: 无法从起始神社 (0,0) 步行抵达\n✘ gsk check: 1 error(s)");
    expect(third.tripped).toBe(true);
    expect(third.consecutive).toBe(3);

    // 2) 最大 nudge 上限与最大工具调用上限熔断
    const nudgeGuard = createRunLoopGuard({ maxNudges: 4 });
    expect(nudgeGuard.recordNudge().tripped).toBe(false);
    expect(nudgeGuard.recordNudge().tripped).toBe(false);
    expect(nudgeGuard.recordNudge().tripped).toBe(false);
    expect(nudgeGuard.recordNudge().tripped).toBe(false);
    expect(nudgeGuard.recordNudge().tripped).toBe(true);

    const toolGuard = createRunLoopGuard({ maxToolCalls: 2 });
    expect(toolGuard.recordToolCall().tripped).toBe(false);
    expect(toolGuard.recordToolCall().tripped).toBe(false);
    expect(toolGuard.recordToolCall().tripped).toBe(true);

    // 3) 401/402 致命计费与鉴权错误识别
    const err402 = detectFatalLlmError("HTTP 402 Insufficient Balance");
    expect(err402?.fatal).toBe(true);
    expect(err402?.code).toBe(402);
    const err401 = detectFatalLlmError("401 Invalid API key provided");
    expect(err401?.fatal).toBe(true);
    expect(err401?.code).toBe(401);
    expect(detectFatalLlmError("temporary network timeout")).toBeNull();

    // 4) A-8.4 Builder 持久会话轮转策略
    expect(shouldRotateRoleSession("builder", { tasksCompleted: 2, lastInputTokens: 12_000 })).toBe(false);
    expect(shouldRotateRoleSession("builder", { tasksCompleted: 2, lastInputTokens: 35_000 })).toBe(true);
    expect(shouldRotateRoleSession("builder", { tasksCompleted: 5, lastInputTokens: 8_000 })).toBe(true);
    expect(shouldRotateRoleSession("director", { tasksCompleted: 10, lastInputTokens: 50_000 })).toBe(false);

    // 5) A-8.2 有界预热距离上限：玩家在 (0,0) 原地不动且 (0,-1)..(0,-3) 已生成时，绝不无人值守地继续铺出 (0,-4)/(0,-5)
    const origin = createFixedShrineOriginChunk();
    const compiledFar: CompiledWorld = {
      regions: {
        start: { chunk: [0, 0], tile: [7, 9] },
        bounds: { minX: -6, minY: -6, maxX: 6, maxY: 6 },
        regions: [
          { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1, description: "起点" },
          { id: "scarlet_mansion", name: "红魔馆", biome: "mansion_grounds", center: [0, -6], radius: 1.5, description: "远处" },
        ],
      },
      story: null,
      chunks: {
        "0,0": origin,
        "0,1": { ...origin, cx: 0, cy: 1 },
        "1,0": { ...origin, cx: 1, cy: 0 },
        "-1,0": { ...origin, cx: -1, cy: 0 },
        "0,-1": { ...origin, cx: 0, cy: -1 },
        "0,-2": { ...origin, cx: 0, cy: -2 },
        "0,-3": { ...origin, cx: 0, cy: -3 },
      },
    };
    const rt = new WorldRuntimeState("reimu");
    rt.addPriorityDestination(compiledFar, {
      regionId: "scarlet_mansion",
      chunk: [0, -6],
      reason: "远方红魔馆",
      priority: 95,
      source: "quest",
    });
    // 所有紧邻四向 (0,1)/(1,0)/(-1,0)/(0,-1) 均已生成，且朝向 (0,-6) 的下一前沿 (0,-4) 距玩家 4 格 > 上限 3，必须返回空数组
    expect(rt.pickNextPriorityChunks(compiledFar, new Set(), 2)).toEqual([]);

    // 6) A-8.5 暂停开关生效：agentsPaused=true 时绝不挑选预热区块
    rt.agentsPaused = true;
    expect(rt.pickNextPriorityChunks({ ...compiledFar, chunks: { "0,0": origin } }, new Set(), 2)).toEqual([]);
  });

  it("B-1, B-2 & A-5: tracks discoveredQuestIds exclusively via NPC dialogue effects and restores full runtime overlay", () => {
    const origin = createFixedShrineOriginChunk();
    const storyWithLatentHooks: StoryData = {
      gameId: "th06",
      title: "红雾异变",
      premise: "测试",
      adaptation: ["测试"],
      chapters: [{ id: "ch0", title: "序", regions: ["hakurei_shrine", "misty_lake"], summary: "s", objectives: ["o"], minutes: 5 }],
      questChain: [
        {
          id: "q_latent_main",
          chapterIndex: 0,
          track: "main",
          title: "查明红雾",
          description: "去雾之湖看看",
          targetRegion: "misty_lake",
          targetChunk: [0, -2],
          targetName: "雾之湖",
          completeFlag: "flag_lake_done",
          hint: "向北",
        },
      ],
      origin: "agent",
    };
    const compiled: CompiledWorld = {
      regions: {
        start: { chunk: [0, 0], tile: [7, 9] },
        bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
        regions: [
          { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1, description: "起点" },
          { id: "misty_lake", name: "雾之湖", biome: "lake", center: [0, -2], radius: 1.5, description: "湖" },
        ],
      },
      story: storyWithLatentHooks,
      chunks: { "0,0": origin },
    };
    const rt = new WorldRuntimeState("reimu");
    // 开局：即使 story.questChain 已存在，discoveredQuestIds 严格为空且 seedPrioritiesFromCompiled 不主动塞入未发现主线
    rt.seedPrioritiesFromCompiled(compiled);
    expect(rt.discoveredQuestIds.size).toBe(0);
    expect(rt.priorityDestinations.length).toBe(0);

    // 经由 NPC 对话激活 questId 后，才正式写入 discoveredQuestIds 与委托人 provenance
    rt.applyEffects(
      compiled,
      [{ type: "activate_quest", questId: "q_latent_main" }],
      { entityId: "ent_marisa_0", entityName: "雾雨魔理沙", chunk: [0, 0] },
    );
    expect(rt.discoveredQuestIds.has("q_latent_main")).toBe(true);
    const dyn = rt.dynamicQuests.find((q) => q.id === "q_latent_main");
    expect(dyn?.sourceNpcId).toBe("ent_marisa_0");
    expect(dyn?.sourceNpcName).toBe("雾雨魔理沙");
    expect(dyn?.discoveredVia).toBe("npc_dialogue");

    const snapOverlay = rt.getRuntimeOverlay();
    expect(snapOverlay.discoveredQuestIds).toContain("q_latent_main");
    expect(snapOverlay.pinnedQuestId).toBe("q_latent_main");

    // A-5: 存档恢复完整保留 discoveredQuestIds / departedEntityIds / dynamicQuests / pinnedQuestId / gauges
    const rt2 = new WorldRuntimeState("reimu");
    rt2.restoreRuntimeOverlay({
      ...snapOverlay,
      departedEntityIds: ["ent_marisa_0"],
      gauges: { mist: 42 },
    });
    expect(rt2.discoveredQuestIds.has("q_latent_main")).toBe(true);
    expect(rt2.departedEntityIds.has("ent_marisa_0")).toBe(true);
    expect(rt2.pinnedQuestId).toBe("q_latent_main");
    expect(rt2.player.gauges.mist).toBe(42);
  });

  it("C-1: compiles defineEncounter modules in QuickJS sandbox, allows encounters/ writes, and validates overworld enemies + boss start_battle", async () => {
    expect(canWrite("builder", "encounters/rumia_night.encounter.ts").ok).toBe(true);
    expect(canWrite("rulesmith", "encounters/rumia_night.encounter.ts").ok).toBe(true);

    const origin = createFixedShrineOriginChunk();
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
    });
    const wt = repo.checkoutWorkingTree();
    wt.write(
      "encounters/rumia_night.encounter.ts",
      `
      import { defineEncounter } from "../sdk";
      export default defineEncounter({
        id: "rumia_night",
        bossName: "露米娅",
        bossTitle: "宵暗的妖怪",
        bossTier: "minor",
        arenaTheme: "night_forest",
        victoryFlag: "flag_rumia_stg_victory",
        onVictoryBanner: "暗符散去，宵暗的妖怪落败！",
        phases: [
          {
            isSpellCard: false,
            hp: 400,
            durationSec: 25,
            moveStyle: "patrol",
            patterns: [{ type: "aimed", count: 5, intervalMs: 900, speed: 150, color: "#ff5a7a" }],
          },
          {
            name: "月符「月光」",
            isSpellCard: true,
            hp: 560,
            durationSec: 36,
            moveStyle: "figure8",
            patterns: [
              { type: "ring", count: 16, intervalMs: 1100, speed: 120, color: "#a855f7", angularVelocity: 0.35 },
              { type: "aimed", count: 5, intervalMs: 950, speed: 155, color: "#f43f5e", burstCount: 2, burstGapMs: 120 },
            ],
          },
          {
            name: "夜符「夜雀之影」",
            isSpellCard: true,
            hp: 620,
            durationSec: 38,
            moveStyle: "orbit",
            satellites: { count: 4, orbitRadius: 64, orbitSpeed: 1.4, color: "#c084fc" },
            patterns: [
              { type: "orbit_satellites", count: 3, intervalMs: 900, speed: 130, aimAtPlayer: true, color: "#c084fc" },
              { type: "flower", count: 24, petals: 5, intervalMs: 1300, speed: 110, color: "#f472b6" },
            ],
          },
          {
            name: "暗符「境界线」",
            isSpellCard: true,
            hp: 650,
            durationSec: 40,
            moveStyle: "figure8",
            patterns: [
              { type: "curve_laser", count: 2, intervalMs: 1500, speed: 140, angularVelocity: 0.9, doubleHelix: true, color: "#a855f7" },
              { type: "spiral", count: 8, intervalMs: 260, speed: 140, spinSpeed: 1.8, color: "#f43f5e" },
            ],
          },
          {
            name: "宵暗「暗夜吞噬」",
            isSpellCard: true,
            hp: 700,
            durationSec: 45,
            moveStyle: "waypoints",
            waypoints: [[0.25, 0.35], [0.75, 0.35], [0.5, 0.25]],
            enrageBelowHpRatio: 0.4,
            patterns: [
              { type: "polygon", sides: 5, count: 20, intervalMs: 1200, speed: 118, color: "#e879f9" },
              { type: "ring", count: 12, intervalMs: 1400, speed: 130, bounceCount: 1, postBounceColor: "#ffd166", color: "#8b5cf6" },
            ],
          },
        ],
      });
      `,
    );
    wt.write(
      "map/chunks/c_0_-1.chunk.ts",
      `
      import { defineChunk } from "../../sdk";
      export default defineChunk({
        biome: "forest",
        title: "宵暗林道",
        ground: Array(16).fill(",,,,,,,==,,,,,,,"),
        entities: [
          {
            id: "enemy_fairy_01",
            kind: "enemy",
            name: "红雾小妖精",
            x: 5,
            y: 10,
            marker: "⚔",
            appearance: { hair: "#7bd389", outfit: "#e05263", accent: "#fff", hat: "wings" },
            combat: {
              hp: 40,
              speed: 42,
              aggroRadius: 5,
              patrolRadius: 2,
              pattern: "spread",
              fireIntervalMs: 1200,
              bulletSpeed: 105,
              bulletColor: "#ff4d6d",
              damage: 1,
              defeatFlag: "flag_enemy_fairy_01_down",
            },
            dialogue: [{ speaker: "红雾小妖精", text: "别想过去！" }],
          },
          {
            id: "boss_rumia",
            actorId: "rumia",
            kind: "boss",
            name: "露米娅",
            title: "宵暗的妖怪",
            x: 8,
            y: 5,
            marker: "⚔",
            encounterId: "rumia_night",
            completedIfFlag: "flag_rumia_stg_victory",
            blocksPassageUntilFlag: true,
            appearance: { hair: "#f5d76e", outfit: "#1f1d2b", accent: "#e11d48", hat: "ribbon" },
            dialogue: [
              {
                id: "start",
                speaker: "露米娅",
                text: "是人类吗？正好接我一记暗符吧！",
                choices: [
                  {
                    label: "迎战符卡！",
                    nextNode: null,
                    effects: [{ type: "start_battle", encounterId: "rumia_night", victoryFlag: "flag_rumia_stg_victory" }],
                  },
                ],
              },
            ],
          },
        ],
      });
      `,
    );

    const chk = await checkWorkingTree(wt);
    expect(chk.ok).toBe(true);
    expect(chk.compiled.encounters?.rumia_night?.bossName).toBe("露米娅");
    expect(chk.compiled.encounters?.rumia_night?.phases.length).toBe(5);
    expect(chk.compiled.encounters?.rumia_night?.bossTier).toBe("minor");
    const ch = chk.compiled.chunks["0,-1"];
    expect(ch?.entities.find((e) => e.id === "enemy_fairy_01")?.combat?.pattern).toBe("spread");
    expect(ch?.entities.find((e) => e.id === "boss_rumia")?.encounterId).toBe("rumia_night");
    // start_battle.victoryFlag 满足 blocksPassageUntilFlag，不误报永久拦路
    expect(chk.diagnostics.some((d) => d.message.includes("永久拦路"))).toBe(false);

    // 缺失 phases 的非法 encounter 必须被拦截
    const badEnc = validateEncounter("encounters/bad.encounter.ts", { id: "bad", bossName: "X", victoryFlag: "f", phases: [] });
    expect(badEnc.data).toBeNull();
    expect(badEnc.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });

  it("enforces BossTier escalating spell card minimums (minor>=4, stage>=5, major>=6, final>=8), duration/HP/complexity hard gates, and inline start_battle validation", () => {
    const makeSpell = (idx: number, type: "ring" | "spiral" | "flower" | "curve_laser" | "polygon" | "aimed" = idx % 2 === 0 ? "flower" : "curve_laser") => ({
      name: `符卡「第${idx + 1}式」`,
      isSpellCard: true,
      hp: 560,
      durationSec: 36,
      patterns: [
        { type, count: 10, intervalMs: 900, speed: 120, color: "#c084fc" },
        { type: "aimed" as const, count: 5, intervalMs: 1100, speed: 145, color: "#ff5c8a" },
      ],
    });
    const makeEnc = (tier: "minor" | "stage" | "major" | "final" | undefined, spellCount: number) => ({
      id: `enc_${tier ?? "default"}_${spellCount}`,
      bossName: "测试头目",
      ...(tier ? { bossTier: tier } : {}),
      victoryFlag: "flag_test_ok",
      phases: Array.from({ length: spellCount }, (_, i) => makeSpell(i)),
    });

    // 1) 各等级硬校验底线：少 1 张必拒，达标必过
    expect(validateEncounter("encounters/t.ts", makeEnc(undefined, 3)).data).toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc(undefined, 4)).data).not.toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("minor", 3)).data).toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("minor", 4)).data).not.toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("stage", 4)).data).toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("stage", 5)).data).not.toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("major", 5)).data).toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("major", 6)).data).not.toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("final", 7)).data).toBeNull();
    expect(validateEncounter("encounters/t.ts", makeEnc("final", 8)).data).not.toBeNull();

    // 2) 拒绝重复符卡名、过短时长、过低血量（但允许耐久符卡 survival: true）
    const dupName = makeEnc("minor", 4);
    dupName.phases[1].name = dupName.phases[0].name;
    expect(validateEncounter("encounters/dup.ts", dupName).data).toBeNull();

    const shortDur = makeEnc("minor", 4);
    shortDur.phases[0].durationSec = 12;
    expect(validateEncounter("encounters/short.ts", shortDur).data).toBeNull();

    const lowHp = makeEnc("minor", 4);
    lowHp.phases[0].hp = 180;
    expect(validateEncounter("encounters/lowhp.ts", lowHp).data).toBeNull();

    const survivalValid = makeEnc("minor", 4);
    (survivalValid.phases[3] as Record<string, unknown>).survival = true;
    survivalValid.phases[3].hp = 100;
    expect(validateEncounter("encounters/surv.ts", survivalValid).data).not.toBeNull();

    // 3) 拒绝全程单一弹幕原语的敷衍编排
    const monotone = {
      id: "enc_mono",
      bossName: "敷衍怪",
      bossTier: "minor" as const,
      victoryFlag: "flag_mono",
      phases: Array.from({ length: 4 }, (_, i) => ({
        name: `单调「${i + 1}」`,
        isSpellCard: true,
        hp: 500,
        durationSec: 35,
        patterns: [{ type: "ring" as const, count: 12, intervalMs: 1000, speed: 110 }],
      })),
    };
    const monoRes = validateEncounter("encounters/mono.ts", monotone);
    expect(monoRes.data).toBeNull();
    expect(monoRes.diagnostics.some((d) => d.message.includes("过于单一") || d.message.includes("复杂度不足"))).toBe(true);
  });

  it("R2-1, R2-3 & R2-4: strips static discoveredVia from story.questChain, enforces Director init gate + agentsPaused abort, and rejects empty encounter patterns", () => {
    // R2-1: validateStory 必须剥离静态 bible/story.ts 里的 discoveredVia / sourceNpcId / sourceNpcName
    const storyRes = validateStory(
      {
        gameId: "th06",
        title: "红雾异变",
        premise: "测试",
        adaptation: ["测试"],
        chapters: [{ id: "ch0", title: "序", regions: ["reg_plains"], summary: "s", objectives: ["o"], minutes: 5 }],
        questChain: [
          {
            id: "q_static_bypass",
            chapterIndex: 0,
            track: "main",
            title: "试图静态绕过的任务",
            description: "描述",
            targetChunk: [1, 0],
            targetName: "某妖怪",
            completeFlag: "flag_q",
            hint: "往东",
            discoveredVia: "npc_dialogue",
            sourceNpcId: "ent_fake",
            sourceNpcName: "直觉",
          },
        ],
      },
      "agent",
      testRegions,
    );
    expect(storyRes.data).not.toBeNull();
    const q0 = storyRes.data!.questChain![0];
    expect(q0.discoveredVia).toBeUndefined();
    expect(q0.sourceNpcId).toBeUndefined();
    expect(q0.sourceNpcName).toBeUndefined();

    // R2-3a: Director init gate — 只有 regions 或只有 regions+story（起始神社尚无实体）时，外围 Builder 绝不可抢跑
    const origin = createFixedShrineOriginChunk();
    expect(isDirectorInitReady({ regions: null, story: null, chunks: { "0,0": origin } })).toBe(false);
    expect(isDirectorInitReady({ regions: testRegions, story: null, chunks: { "0,0": origin } })).toBe(false);
    expect(isDirectorInitReady({ regions: testRegions, story: storyRes.data!, chunks: { "0,0": origin } })).toBe(false);
    const originWithNpc = {
      ...origin,
      entities: [
        {
          id: "ent_marisa_0",
          kind: "npc" as const,
          name: "雾雨魔理沙",
          x: 8,
          y: 8,
          marker: "!" as const,
          appearance: { sprite: "marisa" as const, hair: "#f6d36b", outfit: "#2a2a35", accent: "#fff", hat: "witch" as const },
          dialogue: [{ speaker: "雾雨魔理沙", text: "走吧！" }],
        },
      ],
    };
    expect(isDirectorInitReady({ regions: testRegions, story: storyRes.data!, chunks: { "0,0": originWithNpc } })).toBe(true);
    // R3-5: 即使三件套文件已增量写入，只要 Director 开局任务仍在执行中 (directorInitPending === true)，外围 Builder 仍必须等待收敛
    expect(isDirectorInitReady({ regions: testRegions, story: storyRes.data!, chunks: { "0,0": originWithNpc } }, true)).toBe(false);
    expect(isDirectorInitReady({ regions: testRegions, story: storyRes.data!, chunks: { "0,0": originWithNpc } }, false)).toBe(true);

    // R2-3b: agentsPaused=true 立即中止进行中任务的工具调用与收尾提醒
    const guard = createRunLoopGuard();
    expect(checkRunExecutionAllowed(guard, { agentsPaused: false, recordToolCall: true }).allowed).toBe(true);
    const pausedRes = checkRunExecutionAllowed(guard, { agentsPaused: true, recordToolCall: true });
    expect(pausedRes.allowed).toBe(false);
    if (!pausedRes.allowed) {
      expect(pausedRes.paused).toBe(true);
    }
    expect(guard.tripped).toBe(true);
    expect(checkRunExecutionAllowed(guard, { agentsPaused: false, recordToolCall: false }).allowed).toBe(false);

    // R2-4: validateEncounter 必须拒绝 patterns 为空的阶段（即使传了历史废弃字段 customWaveCode）
    const emptyPatternEnc = validateEncounter("encounters/empty_patterns.encounter.ts", {
      id: "empty_pat",
      bossName: "露米娅",
      victoryFlag: "flag_rumia_ok",
      phases: [
        {
          isSpellCard: false,
          hp: 450,
          durationSec: 30,
          patterns: [],
          customWaveCode: "return [];",
        },
      ],
    });
    expect(emptyPatternEnc.data).toBeNull();
    expect(emptyPatternEnc.diagnostics.some((d) => d.severity === "error" && d.message.includes("非空 patterns"))).toBe(true);
  });

  it("Graceful disconnect: rolls back half-edited & newly drafted workspace files to repo.head while keeping committed files intact", async () => {
    const origin = createFixedShrineOriginChunk();
    const originSrc = chunkDataToSourceTS(origin);
    const eastSrc = makeValidEastChunkSource();
    const repo = new WorldRepo({
      "map/chunks/c_0_0.chunk.ts": originSrc,
    });
    const wt1 = repo.checkoutWorkingTree();
    wt1.write("map/chunks/c_1_0.chunk.ts", eastSrc);
    const committed = repo.commitWorkingTree(wt1, "builder: commit east road", "builder", "stable");
    const committedHead = repo.head;
    expect(committedHead).toBe(committed.id);

    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsk-rollback-test-"));
    try {
      // 初始化干净工作区
      rollbackWorkspaceToRepoHead(repo, workspaceDir);
      expect(fs.readFileSync(path.join(workspaceDir, "map/chunks/c_0_0.chunk.ts"), "utf8")).toBe(originSrc);
      expect(fs.readFileSync(path.join(workspaceDir, "map/chunks/c_1_0.chunk.ts"), "utf8")).toBe(eastSrc);

      // 模拟 Agent 在中途被关闭页面打断：半途改坏已提交文件 + 新建未提交草稿与临时子目录
      fs.writeFileSync(
        path.join(workspaceDir, "map/chunks/c_1_0.chunk.ts"),
        "export default defineChunk({ biome: 'BROKEN_HALF_WRITTEN",
        "utf8",
      );
      fs.writeFileSync(
        path.join(workspaceDir, "map/chunks/c_2_0.chunk.ts"),
        "export default defineChunk({ biome: 'uncommitted_draft' });",
        "utf8",
      );
      fs.mkdirSync(path.join(workspaceDir, "mechanics/drafts"), { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, "mechanics/drafts/half_mech.ts"),
        "// half edited draft",
        "utf8",
      );

      // 执行回滚：已提交文件必须完整还原，未提交草稿与空目录必须彻底清理，且 repo.head 保持原样
      rollbackWorkspaceToRepoHead(repo, workspaceDir);

      expect(repo.head).toBe(committedHead);
      expect(repo.readFile("map/chunks/c_0_0.chunk.ts")).toBe(originSrc);
      expect(repo.readFile("map/chunks/c_1_0.chunk.ts")).toBe(eastSrc);
      expect(repo.readFile("map/chunks/c_2_0.chunk.ts")).toBeUndefined();

      expect(fs.readFileSync(path.join(workspaceDir, "map/chunks/c_0_0.chunk.ts"), "utf8")).toBe(originSrc);
      expect(fs.readFileSync(path.join(workspaceDir, "map/chunks/c_1_0.chunk.ts"), "utf8")).toBe(eastSrc);
      expect(fs.existsSync(path.join(workspaceDir, "map/chunks/c_2_0.chunk.ts"))).toBe(false);
      expect(fs.existsSync(path.join(workspaceDir, "mechanics/drafts/half_mech.ts"))).toBe(false);
      expect(fs.existsSync(path.join(workspaceDir, "mechanics"))).toBe(false);

      // 空闲时调用 abortActiveAgentRuns 幂等安全返回 0
      const idleAbort = await abortActiveAgentRuns("test idle");
      expect(idleAbort).toEqual({ abortedCount: 0, rolledBackDirs: [] });
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("Graceful disconnect controller: cancels cleanup on quick reconnect and triggers abort cleanup after grace window", () => {
    expect(CLIENT_DISCONNECT_ABORT_MS).toBe(3500);
    expect(resolveDisconnectAbortMs(undefined)).toBe(3500);
    expect(resolveDisconnectAbortMs("1200")).toBe(1200);
    expect(resolveDisconnectAbortMs("invalid")).toBe(3500);
    expect(resolveDisconnectAbortMs("-10")).toBe(3500);

    vi.useFakeTimers();
    try {
      let clients = 2;
      let cleanups = 0;
      let armedCount = 0;
      let cancelledCount = 0;

      const controller = createDisconnectCleanupController({
        getClientCount: () => clients,
        graceMs: CLIENT_DISCONNECT_ABORT_MS,
        onCleanup: () => {
          cleanups += 1;
        },
        onArmed: () => {
          armedCount += 1;
        },
        onCancelled: () => {
          cancelledCount += 1;
        },
      });

      // 1) 仍有其他标签页在线时断开一个连接：不启动宽限定时器
      clients = 1;
      controller.onClientDisconnect();
      expect(controller.isPending()).toBe(false);
      expect(armedCount).toBe(0);

      // 2) 最后一个连接断开 -> 宽限期内（模拟 F5 快速刷新）重连 -> 取消清理，不误杀在途任务
      clients = 0;
      controller.onClientDisconnect();
      expect(controller.isPending()).toBe(true);
      expect(armedCount).toBe(1);

      vi.advanceTimersByTime(CLIENT_DISCONNECT_ABORT_MS - 500);
      expect(cleanups).toBe(0);

      clients = 1;
      controller.onClientConnect();
      expect(controller.isPending()).toBe(false);
      expect(cancelledCount).toBe(1);

      vi.advanceTimersByTime(CLIENT_DISCONNECT_ABORT_MS * 2);
      expect(cleanups).toBe(0);

      // 3) 全部连接断开并超过宽限期 -> 触发中止与收尾清理
      clients = 0;
      controller.onClientDisconnect();
      expect(controller.isPending()).toBe(true);
      vi.advanceTimersByTime(CLIENT_DISCONNECT_ABORT_MS - 1);
      expect(cleanups).toBe(0);
      vi.advanceTimersByTime(1);
      expect(cleanups).toBe(1);
      expect(controller.isPending()).toBe(false);

      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Graceful disconnect: stale or abort-epoch-expired queued tasks exit immediately without calling prepare, touching workspace, or starting LLM", async () => {
    const prevKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "sk-test-stale-guard-never-called";
    const campaignId = `stale_guard_${Date.now().toString(36)}`;
    const campaignDir = path.join(process.cwd(), ".cache", "worlds", "campaigns", campaignId);
    try {
      const origin = createFixedShrineOriginChunk();
      const repo = new WorldRepo({
        "map/chunks/c_0_0.chunk.ts": chunkDataToSourceTS(origin),
      });
      const compiled: CompiledWorld = { regions: null, story: null, chunks: { "0,0": origin } };
      let prepareCalls = 0;

      // 1) 调用前已过期 (isStale() === true)：立即退出，不创建工作区也不调用 prepare
      const resAlreadyStale = await runPiAgentTask({
        campaignId,
        role: "builder",
        systemPrompt: "test-stale-prompt",
        repo,
        getCompiled: () => compiled,
        isStale: () => true,
        prepare: () => {
          prepareCalls += 1;
          return { userBrief: "should never run" };
        },
        sink: () => {},
      });
      expect(resAlreadyStale.ok).toBe(false);
      expect(prepareCalls).toBe(0);
      expect(fs.existsSync(campaignDir)).toBe(false);

      // 2) 在 session.queue 排队期间 isStale 变为 true（模拟页面关闭触发 disconnectCleanupSeq++）
      let staleFlag = false;
      const queuedPromise = runPiAgentTask({
        campaignId,
        role: "builder",
        systemPrompt: "test-stale-prompt",
        repo,
        getCompiled: () => compiled,
        isStale: () => staleFlag,
        prepare: () => {
          prepareCalls += 1;
          return { userBrief: "should never run after stale" };
        },
        sink: () => {},
      });
      staleFlag = true;
      const resQueuedStale = await queuedPromise;
      expect(resQueuedStale.ok).toBe(false);
      expect(prepareCalls).toBe(0);
      expect(fs.existsSync(campaignDir)).toBe(false);

      // 3) 排队期间 abortActiveAgentRuns() 被调用（即使未传 isStale，abortEpoch 变化也会拦截后续排队的任务）
      const queuedAbortPromise = runPiAgentTask({
        campaignId,
        role: "director",
        systemPrompt: "test-abort-epoch-prompt",
        repo,
        getCompiled: () => compiled,
        prepare: () => {
          prepareCalls += 1;
          return { userBrief: "should never run after abortActiveAgentRuns" };
        },
        sink: () => {},
      });
      await abortActiveAgentRuns("page closed while queued");
      const resQueuedAborted = await queuedAbortPromise;
      expect(resQueuedAborted.ok).toBe(false);
      expect(prepareCalls).toBe(0);
      expect(fs.existsSync(campaignDir)).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      fs.rmSync(campaignDir, { recursive: true, force: true });
    }
  });

  it("Validates the symmetric T-shaped shrine starter bundle (chunks, sprites, overworld enemies + elite, 4-spell STG trial, healPlayer & director opening compat)", async () => {
    const starter = createSeedStarterBundle();
    expect(Object.keys(starter.chunks).sort()).toEqual(["-1,0", "0,0", "0,1", "1,0"]);
    expect(Object.keys(starter.assets).length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(starter.encounters)).toEqual(["seed_shrine_barrier_trial"]);

    // 1) 全套起始片区序列化为 .ts 后通过 QuickJS 沙箱与 checkWorkingTree 完整校验（0 error）
    const files: Record<string, string> = {};
    for (const ch of Object.values(starter.chunks)) {
      files[`map/chunks/c_${ch.cx}_${ch.cy}.chunk.ts`] = chunkDataToSourceTS(ch);
    }
    for (const asset of Object.values(starter.assets)) {
      files[`assets/${asset.id}.asset.ts`] = customAssetToSourceTS(asset);
    }
    for (const enc of Object.values(starter.encounters)) {
      files[`encounters/${enc.id}.encounter.ts`] = encounterToSourceTS(enc);
    }
    const repo = new WorldRepo(files, "seed starter bundle");
    const chk = await checkWorkingTree(repo.checkoutWorkingTree());
    expect(chk.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(chk.ok).toBe(true);
    expect(Object.keys(chk.compiled.chunks).sort()).toEqual(["-1,0", "0,0", "0,1", "1,0"]);
    expect(chk.compiled.encounters?.["seed_shrine_barrier_trial"]).toBeDefined();

    // 2) (0,0) 为安全区 0 敌对怪；南参道与两翼共 8 只大地图敌人（含 1 只精英毛玉大王），覆盖全部 5 种弹幕习性
    expect(starter.chunks["0,0"].entities.some((e) => e.kind === "enemy")).toBe(false);
    const combat = new OverworldCombatEngine();
    const chunkMap = new Map(Object.entries(starter.chunks));
    combat.syncEnemiesFromChunks(chunkMap, {}, () => true, 1000);
    expect(combat.enemies.size).toBe(8);
    const patterns = new Set([...combat.enemies.values()].map((e) => e.pattern));
    expect(patterns.size).toBe(5);
    const king = combat.enemies.get("seed_kedama_king")!;
    expect(king.elite).toBe(true);
    expect(king.scale).toBe(2);
    expect(king.patterns.length).toBe(4);

    // 3) healPlayer 正确恢复体力与灵力并产生治愈粒子
    combat.hp = 40;
    combat.spirit = 15;
    combat.healPlayer(2000);
    expect(combat.hp).toBe(combat.maxHp);
    expect(combat.spirit).toBeGreaterThanOrEqual(60);
    expect(combat.particles.length).toBeGreaterThan(0);

    // 4) 开场结界试炼 STG 通过硬校验（>= 4 符卡）且可在 StgEngine 中驱动全部 6 阶段
    const trial = starter.encounters["seed_shrine_barrier_trial"];
    const encCheck = validateEncounter("encounters/seed_shrine_barrier_trial.encounter.ts", trial, "seed");
    expect(encCheck.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(trial.phases.filter((p) => p.isSpellCard).length).toBeGreaterThanOrEqual(4);
    const stg = new StgEngine(trial, "reimu");
    for (let p = 0; p < trial.phases.length; p++) {
      for (let f = 0; f < 50; f++) stg.update(0.05);
      expect(stg.bullets.length + stg.lasers.length + stg.curveLasers.length).toBeGreaterThan(0);
      stg.bossHp = 0;
      stg.update(0.05);
    }
    expect(stg.status).toBe("victory");

    // 5) 起始片区 (0,1) 与 (1,0) 地形同样受保护，且开局未落盘 Agent NPC 时 isDirectorInitReady 为 false
    const tamperedEast = { ...starter.chunks["1,0"], ground: [...starter.chunks["1,0"].ground] };
    tamperedEast.ground[0] = "sand";
    const evTampered = await evalWorldModule("map/chunks/c_1_0.chunk.ts", chunkDataToSourceTS(tamperedEast));
    const resTampered = compileAndValidateChunk(1, 0, evTampered.value, testRegions, {}, "agent");
    expect(resTampered.data).toBeNull();
    expect(resTampered.diagnostics.some((d) => d.message.includes("不可改写"))).toBe(true);

    expect(isDirectorInitReady({ regions: testRegions, story: null, chunks: starter.chunks }, false)).toBe(false);
    expect(hasAgentOriginEntities(starter.chunks["0,0"])).toBe(false);
  });
});

describe("Starter symmetry, quest flow & main-line gates", () => {
  it("keeps the starter zone mirror-symmetric (origin & south self-symmetric, west wing mirrors east wing)", () => {
    const b = createSeedStarterBundle();
    const at = (ch: ChunkData, x: number, y: number) => ch.ground[y * 16 + x];
    const ov = (ch: ChunkData, x: number, y: number) => ch.overlay[y * 16 + x];
    const silhouette = (id: string | null) => (id ? (TILE_BY_ID[id]?.tall ? "tall" : id.startsWith("flowers") ? "flowers" : id) : null);
    for (const key of ["0,0", "0,1"]) {
      const ch = b.chunks[key];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 8; x++) {
          expect(at(ch, x, y)).toBe(at(ch, 15 - x, y));
          expect(silhouette(ov(ch, x, y))).toBe(silhouette(ov(ch, 15 - x, y)));
        }
      }
    }
    const east = b.chunks["1,0"];
    const west = b.chunks["-1,0"];
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const e = at(east, x, y);
        const w = at(west, 15 - x, y);
        expect(w === e || (e === "grass_sakura" && w === "meadow")).toBe(true);
        expect(silhouette(ov(east, x, y)) === null).toBe(silhouette(ov(west, 15 - x, y)) === null);
      }
    }
    const footprint = (ch: ChunkData) =>
      ch.structures.map((s) => `${s.x + (PREFAB_BY_ID[s.prefab]?.w ?? 1)}`).sort().join(",");
    expect(west.structures.map((s) => 16 - s.x).sort().join(",")).toBe(footprint(east));
  });

  it("auto-continues the prologue and the Agent main line, and points to quest givers", () => {
    const chunks = createSeedStarterBundle().chunks;
    const story = {
      gameId: "th06", title: "t", premise: "p", adaptation: [],
      chapters: [0, 1, 2].map((i) => ({ id: `c${i}`, title: `章${i}`, regions: [], summary: "", objectives: [], minutes: 5 })),
      questChain: [0, 0, 1, 1, 2, 2].map((ci, i) => ({
        id: `m${i}`, chapterIndex: ci, track: "main" as const, title: `主线${i}`, description: "", targetChunk: [0, -1 - i] as [number, number],
        targetName: "x", completeFlag: `f${i}`, hint: "",
      })),
    };
    const vis = () => true;
    // 开局：序章第一步显现；开场人物未就位时不抢先显现主线
    let flow = computeQuestFlow({ story, flags: {}, discovered: new Set(), chunks, isEntityVisible: vis, openingReady: false });
    expect(flow.autoDiscover).toEqual(["seed_prologue_omikuji"]);
    // 摇签后续接晨课二
    flow = computeQuestFlow({ story, flags: { seed_drew_omikuji: true }, discovered: new Set(["seed_prologue_omikuji"]), chunks, isEntityVisible: vis, openingReady: false });
    expect(flow.autoDiscover).toEqual(["seed_prologue_south"]);
    // 开场就位且无人发放第一步主线 → 直接显现
    flow = computeQuestFlow({ story, flags: {}, discovered: new Set(["seed_prologue_omikuji"]), chunks, isEntityVisible: vis, openingReady: true });
    expect(flow.autoDiscover).toContain("m0");
    // 有 NPC 发放第一步主线 → 生成「与 TA 交谈」指引而不是直接显现
    const giver: WorldEntity = {
      id: "npc_giver", kind: "npc" as const, name: "魔理沙", x: 6, y: 9, marker: "!",
      appearance: { hair: "#fff", outfit: "#000", accent: "#fff", hat: "witch" as const },
      dialogue: [{ speaker: "魔理沙", text: "走吧", effects: [{ type: "activate_quest", questId: "m0" }] }],
    };
    const withGiver: Record<string, ChunkData> = { ...chunks, "0,0": { ...chunks["0,0"], entities: [...chunks["0,0"].entities, giver] } };
    flow = computeQuestFlow({ story, flags: {}, discovered: new Set(), chunks: withGiver, isEntityVisible: vis, openingReady: true });
    expect(flow.autoDiscover).not.toContain("m0");
    expect(flow.guideSteps[0]?.targetEntityId).toBe("npc_giver");
    expect(flow.guideSteps[0]?.track).toBe("main");
    // 主线第 1 步完成后，第 2 步（无人发放）立即续接
    flow = computeQuestFlow({ story, flags: { f0: true }, discovered: new Set(["m0"]), chunks, isEntityVisible: vis, openingReady: true });
    expect(flow.autoDiscover).toContain("m1");
    expect(flow.mainDone).toBe(1);
    expect(flow.chapterIndex).toBe(0);
    flow = computeQuestFlow({ story, flags: { f0: true, f1: true }, discovered: new Set(["m0", "m1"]), chunks, isEntityVisible: vis, openingReady: true });
    expect(flow.chapterIndex).toBe(1);
  });

  it("hard-gates a thin main line and a main-step target chunk that cannot complete the step", async () => {
    const thin = validateStory({
      gameId: "th06", title: "t", premise: "p", adaptation: [],
      chapters: [{ id: "c0", title: "一", regions: [], summary: "", objectives: [], minutes: 5 }],
      questChain: [{ id: "a", chapterIndex: 0, track: "main", title: "a", description: "", targetChunk: [0, -1], targetName: "x", completeFlag: "fa", hint: "" }],
    }, "agent", null);
    expect(thin.diagnostics.some((d) => d.severity === "error" && d.message.includes("至少需要 3 章"))).toBe(true);
    expect(thin.diagnostics.some((d) => d.severity === "error" && d.message.includes("至少 2 步"))).toBe(true);
    expect(thin.data).not.toBeNull();

    const b = createSeedStarterBundle();
    const files: Record<string, string> = {};
    for (const ch of Object.values(b.chunks)) files[`map/chunks/c_${ch.cx}_${ch.cy}.chunk.ts`] = chunkDataToSourceTS(ch);
    files["bible/story.ts"] = `import { defineStory } from "../sdk";
export default defineStory({
  gameId: "th06", title: "t", premise: "p", adaptation: [],
  chapters: [0, 1, 2].map((i) => ({ id: "c" + i, title: "章" + i, regions: [], summary: "", objectives: [], minutes: 5 })),
  questChain: [0, 0, 1, 1, 2, 2].map((ci, i) => ({
    id: "m" + i, chapterIndex: ci, track: "main", title: "主线" + i, description: "", targetChunk: [0, -1 - i],
    targetName: "x", completeFlag: "flag_main_" + i, hint: "",
  })),
});`;
    const repo = new WorldRepo(files, "gate test");
    const wt = repo.checkoutWorkingTree();
    wt.write("map/chunks/c_0_-1.chunk.ts", makeValidEastChunkSource());
    const chk = await checkWorkingTree(wt, ["map/chunks/c_0_-1.chunk.ts"]);
    expect(chk.ok).toBe(false);
    expect(chk.diagnostics.some((d) => d.severity === "error" && d.message.includes("flag_main_0"))).toBe(true);
  });

  it("exempts unpopulated seed starter chunk (0,0) during Phase 1 story check, then enforces Gate 5.8 once c_0_0 is populated", async () => {
    const b = createSeedStarterBundle();
    const files: Record<string, string> = {};
    for (const ch of Object.values(b.chunks)) files[`map/chunks/c_${ch.cx}_${ch.cy}.chunk.ts`] = chunkDataToSourceTS(ch);
    for (const a of Object.values(b.assets)) files[`assets/${a.id}.asset.ts`] = customAssetToSourceTS(a);
    for (const enc of Object.values(b.encounters)) files[`encounters/${enc.id}.encounter.ts`] = encounterToSourceTS(enc);

    const repo = new WorldRepo(files, "init starter");
    const initChk = await checkWorkingTree(repo.checkoutWorkingTree());
    expect(initChk.ok).toBe(true);

    // Phase 1 (plan_world): 仅写 map/regions.ts + bible/story.ts，其中主线第 1 步指向尚未写入开场 NPC 的起始神社 (0,0)
    const wtPhase1 = repo.checkoutWorkingTree();
    wtPhase1.write(
      "map/regions.ts",
      `import { defineRegions } from "../sdk";
export default defineRegions({
  start: { chunk: [0, 0], tile: [7, 9] },
  bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
  regions: [
    { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "起始" },
    { id: "misty_lake", name: "雾之湖", biome: "lake", center: [0, -2], radius: 1.5, description: "北侧湖畔" },
  ],
});`,
    );
    wtPhase1.write(
      "bible/story.ts",
      `import { defineStory } from "../sdk";
export default defineStory({
  gameId: "th06",
  title: "红雾异变",
  premise: "测试",
  adaptation: ["测试"],
  chapters: [0, 1, 2].map((i) => ({ id: "c" + i, title: "章" + i, regions: ["hakurei_shrine", "misty_lake"], summary: "s", objectives: ["o"], minutes: 5 })),
  questChain: [
    { id: "m0", chapterIndex: 0, track: "main", title: "境内听闻异变", description: "与魔理沙交谈", targetRegion: "hakurei_shrine", targetChunk: [0, 0], targetName: "魔理沙", completeFlag: "flag_opening_talk_done", hint: "在境内交谈" },
    { id: "m1", chapterIndex: 0, track: "main", title: "北上调查", description: "前往雾之湖", targetRegion: "misty_lake", targetChunk: [0, -1], targetName: "路口", completeFlag: "flag_north_path", autoCompleteOnEnter: true, hint: "向北" },
    { id: "m2", chapterIndex: 1, track: "main", title: "二章一", description: "d", targetRegion: "misty_lake", targetChunk: [0, -2], targetName: "t", completeFlag: "flag_m2", autoCompleteOnEnter: true, hint: "向北" },
    { id: "m3", chapterIndex: 1, track: "main", title: "二章二", description: "d", targetRegion: "misty_lake", targetChunk: [0, -3], targetName: "t", completeFlag: "flag_m3", autoCompleteOnEnter: true, hint: "向北" },
    { id: "m4", chapterIndex: 2, track: "main", title: "三章一", description: "d", targetRegion: "misty_lake", targetChunk: [0, -4], targetName: "t", completeFlag: "flag_m4", autoCompleteOnEnter: true, hint: "向北" },
    { id: "m5", chapterIndex: 2, track: "main", title: "三章二", description: "d", targetRegion: "misty_lake", targetChunk: [0, -5], targetName: "t", completeFlag: "flag_m5", autoCompleteOnEnter: true, hint: "向北" },
  ],
});`,
    );
    const phase1Chk = await checkWorkingTree(wtPhase1, ["map/regions.ts", "bible/story.ts"], initChk.compiled);
    expect(phase1Chk.ok).toBe(true);

    repo.commitWorkingTree(wtPhase1, "phase1", "director");

    // Phase 3 (populate_origin): 写入 c_0_0.chunk.ts，新增了 Agent NPC 却漏设 flag_opening_talk_done -> 必须被 Gate 5.8 拦截
    const wtPhase3 = repo.checkoutWorkingTree();
    const originWithNpc: ChunkData = {
      ...createFixedShrineOriginChunk(),
      entities: [
        ...createFixedShrineOriginChunk().entities,
        {
          id: "npc_marisa_opening",
          kind: "npc",
          actorId: "marisa",
          name: "雾雨魔理沙",
          x: 6,
          y: 9,
          marker: "!",
          appearance: { hair: "#f6d365", outfit: "#2b2d42", accent: "#ffffff", hat: "witch" },
          dialogue: [{ id: "d0", speaker: "雾雨魔理沙", text: "今天天气真不错。" }],
        },
      ],
    };
    wtPhase3.write("map/chunks/c_0_0.chunk.ts", chunkDataToSourceTS(originWithNpc));
    const phase3Fail = await checkWorkingTree(wtPhase3, ["map/chunks/c_0_0.chunk.ts"], phase1Chk.compiled);
    expect(phase3Fail.ok).toBe(false);
    expect(
      phase3Fail.diagnostics.some(
        (d) => d.severity === "error" && d.file === "map/chunks/c_0_0.chunk.ts" && d.message.includes("flag_opening_talk_done"),
      ),
    ).toBe(true);
  });

  it("targeted checkWorkingTree on a chunk sees newly touched encounters/*.encounter.ts for Gate 5.8", async () => {
    const b = createSeedStarterBundle();
    const files: Record<string, string> = {};
    for (const ch of Object.values(b.chunks)) files[`map/chunks/c_${ch.cx}_${ch.cy}.chunk.ts`] = chunkDataToSourceTS(ch);
    for (const a of Object.values(b.assets)) files[`assets/${a.id}.asset.ts`] = customAssetToSourceTS(a);
    for (const enc of Object.values(b.encounters)) files[`encounters/${enc.id}.encounter.ts`] = encounterToSourceTS(enc);
    files["bible/story.ts"] = `import { defineStory } from "../sdk";
export default defineStory({
  gameId: "th06",
  title: "红雾异变",
  premise: "测试",
  adaptation: ["测试"],
  chapters: [0, 1, 2].map((i) => ({ id: "c" + i, title: "章" + i, regions: [], summary: "s", objectives: ["o"], minutes: 5 })),
  questChain: [
    { id: "m0", chapterIndex: 0, track: "main", title: "击败北路妖精首领", description: "击败妖精首领", targetChunk: [0, -1], targetName: "林间首领", completeFlag: "flag_north_boss_cleared", hint: "向北" },
    ...[1, 2, 3, 4, 5].map((i) => ({
      id: "m" + i, chapterIndex: Math.floor(i / 2), track: "main", title: "主线" + i, description: "d",
      targetChunk: [0, -1 - i], targetName: "t", completeFlag: "flag_m" + i, autoCompleteOnEnter: true, hint: "向北",
    })),
  ],
});`;

    const repo = new WorldRepo(files, "init with story");
    const initChk = await checkWorkingTree(repo.checkoutWorkingTree());
    expect(initChk.ok).toBe(true);

    const wt = repo.checkoutWorkingTree();
    const northBossEnc = {
      ...Object.values(b.encounters)[0],
      id: "enc_north_boss",
      bossName: "露米娅",
      bossTitle: "宵暗的妖怪",
      victoryFlag: "flag_north_boss_cleared",
      origin: "agent" as const,
    };
    wt.write("encounters/north_boss.encounter.ts", encounterToSourceTS(northBossEnc));
    wt.write(
      "map/chunks/c_0_-1.chunk.ts",
      `import { defineChunk } from "../../sdk";
export default defineChunk({
  biome: "forest",
  title: "神社北侧林道",
  ground: Array(16).fill(",,,,,,,==,,,,,,,"),
  entities: [
    {
      id: "boss_rumia_north",
      kind: "boss",
      actorId: "rumia",
      name: "露米娅",
      x: 7,
      y: 7,
      marker: "!",
      appearance: { hair: "#f6d365", outfit: "#1d1e2c", accent: "#e63946", hat: "ribbon" },
      encounterId: "enc_north_boss",
      dialogue: [{ id: "d0", speaker: "露米娅", text: "要过去了哟？", startEncounter: "enc_north_boss" }],
    },
  ],
});`,
    );

    // 仅指定校验 c_0_-1.chunk.ts 时，Step 4.5 也必须编译 wt.touched 里的 encounters/north_boss.encounter.ts，使 Gate 5.8 viaEncounter 通过
    const chk = await checkWorkingTree(wt, ["map/chunks/c_0_-1.chunk.ts"], initChk.compiled);
    expect(chk.ok).toBe(true);
    expect(chk.compiled.encounters?.["enc_north_boss"]?.victoryFlag).toBe("flag_north_boss_cleared");
  });
});
