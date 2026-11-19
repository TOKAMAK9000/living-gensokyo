/**
 * 自动化不变式、零兜底约束与边界保护测试套件（对齐 seed/SEED_SCOPE.md）：
 * 1. 验证固定起始神社 (0,0) 零预置实体、可通行并通过 QuickJS 沙箱校验。
 * 2. 验证起始神社 (0,0) 地形与建筑保护：禁止改写预设地形/建筑，允许新增 entities。
 * 3. 验证零兜底不变式：无 API Key 时，Director / Builder / Rulesmith / Interface 绝不产生兜底内容。
 * 4. 验证反超平坦规则、QuickJS 沙箱拦截恶意代码以及 WorldRepo 原子提交与回滚。
 */

import { describe, expect, it } from "vitest";
import { BIOMES } from "../shared/catalog/biomes";
import { createFixedShrineOriginChunk } from "../shared/world/shrineOrigin";
import { chunkDataToSourceTS, mechanicToSourceTS, uiPanelToSourceTS } from "../shared/world/serialize";
import { compileAndValidateChunk } from "../shared/world/validator";
import { MechanicDef, RegionsData, UIPanelDef } from "../shared/world/types";
import { evalWorldModule } from "../server/sandbox";
import { WorldRepo } from "../server/repo";
import { checkWorkingTree } from "../server/compiler";
import {
  generateChunkWithBuilder,
  generateGrowthWithRulesmithAndInterface,
  runDirectorCampaignPlan,
} from "../server/agents";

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
  it("Fixed origin shrine chunk (0,0) has zero pre-seeded entities and passes QuickJS sandbox checks", async () => {
    const origin = createFixedShrineOriginChunk();
    expect(origin.origin).toBe("seed");
    expect(origin.entities).toEqual([]);

    const ts = chunkDataToSourceTS(origin);
    const ev = await evalWorldModule("map/chunks/c_0_0.chunk.ts", ts);
    expect(ev.diagnostics).toEqual([]);
    const v = compileAndValidateChunk(0, 0, ev.value, testRegions, {}, "seed");
    expect(v.diagnostics).toEqual([]);
    expect(v.data).not.toBeNull();
    expect(v.data!.entities).toEqual([]);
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

      const dirRes = await runDirectorCampaignPlan(
        {
          id: "th06", number: 6, titleJa: "東方紅魔郷", titleZh: "东方红魔乡",
          year: 2002, tagline: "", incident: "红雾异变", season: "夏",
          protagonists: ["博丽灵梦"], regions: [], file: "th06.md",
        },
        repo, compiled, noop,
      );
      expect(dirRes.ok).toBe(false);
      expect(repo.head).toBe(baseHead);
      expect(repo.readFile("bible/story.ts")).toBeUndefined();
      expect(repo.readFile("map/regions.ts")).toBeUndefined();

      const chunkRes = await generateChunkWithBuilder(1, 0, repo, compiled, noop, "th06", "红雾异变");
      expect(chunkRes.ok).toBe(false);
      expect(chunkRes.chunk).toBeNull();
      expect(repo.head).toBe(baseHead);
      expect(repo.readFile("map/chunks/c_1_0.chunk.ts")).toBeUndefined();

      const growthRes = await generateGrowthWithRulesmithAndInterface({
        mechanicId: "test_mech", panelId: "test_ui", gameId: "th06", incidentName: "红雾异变",
        repo, compiled, sink: noop,
      });
      expect(growthRes.ok).toBe(false);
      expect(repo.head).toBe(baseHead);
      expect(repo.readFile("mechanics/test_mech.ts")).toBeUndefined();
      expect(repo.readFile("ui/test_ui.ui.ts")).toBeUndefined();
    } finally {
      if (prevKey !== undefined) process.env.DEEPSEEK_API_KEY = prevKey;
    }
  });

  it("Rejects flat/monotonous chunk ('superflat')", () => {
    const flatRow = ",".repeat(16);
    const res = compileAndValidateChunk(1, 0, {
      biome: "plains",
      ground: new Array(16).fill(flatRow),
    }, testRegions);
    expect(res.data).toBeNull();
    expect(res.diagnostics.some((d) => d.message.includes("反超平坦规则"))).toBe(true);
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
    wt.write("map/chunks/c_1_0.chunk.ts", makeValidEastChunkSource());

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
    expect(chk.compiled.chunks["1,0"]?.origin).toBe("agent");
    expect(chk.compiled.mechanics?.["mist_purifier"]?.id).toBe("mist_purifier");
    expect(chk.compiled.panels?.["mist_radar"]?.id).toBe("mist_radar");

    const c2 = repo.commitWorkingTree(wt, "agent: add chunk+mech+ui", "builder", "probation");
    expect(repo.head).toBe(c2.id);
    expect(repo.stable).toBe(baseHead);

    repo.rollback(baseHead, "revert agent bundle");
    const chkAfter = await checkWorkingTree(repo.checkoutWorkingTree(repo.head));
    expect(chkAfter.compiled.chunks["1,0"]).toBeUndefined();
    expect(chkAfter.compiled.mechanics?.["mist_purifier"]).toBeUndefined();
    expect(chkAfter.compiled.panels?.["mist_radar"]).toBeUndefined();
    expect(chkAfter.compiled.chunks["0,0"]).toBeDefined();
  });
});
