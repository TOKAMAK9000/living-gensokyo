import { describe, expect, it } from "vitest";
import {
  UNTRACKED_QUEST_ID,
  applyQuestProvenance,
  dedupeOverlappingRendezvousQuests,
  formatQuestCategoryLabel,
  isRendezvousQuest,
  mergeQuestSteps,
  partitionVisibleQuests,
  pickTrackedQuestStep,
} from "../src/components/QuestTracker";
import {
  MapLabelInput,
  dedupeCastRelocationsForMap,
  layoutWorldMapLabels,
} from "../src/components/Minimap";
import {
  PlayerCheckpoint,
  checkAndArmBootSentinel,
  loadCheckpointSync,
  markBootCrashed,
  markBootHealthy,
  saveCheckpointSync,
} from "../src/persistence";
import {
  CastRelocation,
  ChunkData,
  QuestStep,
  RegionsData,
} from "../shared/world/types";
import {
  entityCanFulfillQuest,
  relocationToQuestStep,
  resolveQuestTarget,
} from "../shared/world/questLink";

function makeQuest(overrides: Partial<QuestStep> & Pick<QuestStep, "id" | "title" | "completeFlag">): QuestStep {
  return {
    chapterIndex: 0,
    description: `${overrides.title} 描述`,
    targetChunk: [0, -1],
    targetName: overrides.title,
    hint: "沿路探索",
    ...overrides,
  };
}

function makeChunk(cx: number, cy: number, region: string, entities: ChunkData["entities"] = []): ChunkData {
  return {
    cx,
    cy,
    biome: "forest",
    region,
    title: `${region}_${cx}_${cy}`,
    ground: new Array(256).fill("grass"),
    overlay: new Array(256).fill(null),
    structures: [],
    entities,
    origin: "agent",
  };
}

describe("BotW 零开局任务与 NPC 发现机制（B-1 / B-2 / B-4 / B-5）", () => {
  const storyQuestChain: QuestStep[] = [
    makeQuest({ id: "q_main_0", track: "main", title: "探查神社红雾", completeFlag: "flag_main_0" }),
    makeQuest({ id: "q_side_0", track: "side", title: "林道旁的魔法使", completeFlag: "flag_side_0" }),
    makeQuest({ id: "q_rumor_0", track: "rumor", title: "人里的夏咳", completeFlag: "flag_rumor_0" }),
  ];

  it("B-1：开局 discoveredQuestIds 为空时，即使 story.questChain 含无条件主线/支线/传闻，也严格返回 0 条活跃任务", () => {
    const empty = partitionVisibleQuests(storyQuestChain, {}, []);
    expect(empty.active).toEqual([]);
    expect(empty.completed).toEqual([]);
    expect(pickTrackedQuestStep(storyQuestChain, {}, null, [])).toBeNull();

    // 即使玩家踏入其他区块设置了某个 flag，未通过 NPC 发现的任务依然不会自动塞满 HUD
    const afterFlag = partitionVisibleQuests(storyQuestChain, { flag_reached_trail: true }, new Set());
    expect(afterFlag.active).toEqual([]);
    expect(pickTrackedQuestStep(storyQuestChain, { flag_reached_trail: true }, null, new Set())).toBeNull();
  });

  it("R2-1：静态写入 story.questChain 的 discoveredVia: 'npc_dialogue' / 'rendezvous' 在 discoveredQuestIds 为空时绝不能绕过零任务门禁", () => {
    const poisonedStoryQuests: QuestStep[] = [
      makeQuest({
        id: "q_static_npc",
        track: "main",
        title: "静态标记为对话发现的主线",
        completeFlag: "flag_static_npc",
        discoveredVia: "npc_dialogue",
        sourceNpcName: "博丽灵梦",
      }),
      makeQuest({
        id: "q_static_rend",
        track: "side",
        group: "人物约定",
        title: "静态标记为约定的支线",
        completeFlag: "flag_static_rend",
        discoveredVia: "rendezvous",
      }),
    ];
    expect(partitionVisibleQuests(poisonedStoryQuests, {}, []).active).toEqual([]);
    expect(partitionVisibleQuests(poisonedStoryQuests, {}, new Set()).active).toEqual([]);
    expect(pickTrackedQuestStep(poisonedStoryQuests, {}, null, [])).toBeNull();

    // 仅当真正通过运行态加入 discoveredQuestIds 后才显现
    const afterRuntimeDiscover = partitionVisibleQuests(poisonedStoryQuests, {}, ["q_static_npc"]);
    expect(afterRuntimeDiscover.active.map((q) => q.id)).toEqual(["q_static_npc"]);
  });

  it("B-2：仅当 NPC 对话激活 activate_quest 或 move_npc 约定后，对应任务才显现并保留来源 NPC 信息", () => {
    const withProvenance: QuestStep[] = storyQuestChain.map((q) =>
      q.id === "q_main_0"
        ? { ...q, sourceNpcId: "npc_marisa", sourceNpcName: "雾雨魔理沙", discoveredVia: "npc_dialogue" }
        : q,
    );
    const afterTalk = partitionVisibleQuests(withProvenance, {}, ["q_main_0"]);
    expect(afterTalk.active.map((q) => q.id)).toEqual(["q_main_0"]);
    expect(afterTalk.active[0].sourceNpcName).toBe("雾雨魔理沙");
    expect(formatQuestCategoryLabel(afterTalk.active[0])).toBe("主线");

    const tracked = pickTrackedQuestStep(withProvenance, {}, null, ["q_main_0"]);
    expect(tracked?.id).toBe("q_main_0");

    // 完成后归入 completed 分组
    const doneState = partitionVisibleQuests(withProvenance, { flag_main_0: true }, ["q_main_0"]);
    expect(doneState.active).toEqual([]);
    expect(doneState.completed.map((q) => q.id)).toEqual(["q_main_0"]);
  });

  it("B-4 / B-5：支持显式取消追踪（UNTRACKED_QUEST_ID）进入纯自由探索，并正确归类人物约定", () => {
    const reloc: CastRelocation = {
      id: "rel_1",
      actorId: "marisa",
      name: "雾雨魔理沙",
      fromChunk: [0, 0],
      targetRegion: "misty_lake",
      targetChunk: [0, -3],
      arrivalNote: "在雾之湖汇合",
      status: "pending",
      ts: 1,
    };
    const rendStep = relocationToQuestStep(reloc, null);
    expect(isRendezvousQuest(rendStep)).toBe(true);
    expect(formatQuestCategoryLabel(rendStep)).toBe("人物约定");

    const combined = mergeQuestSteps(storyQuestChain, [rendStep]);
    const discovered = ["q_main_0", rendStep.id];

    // 默认优先追踪主线
    expect(pickTrackedQuestStep(combined, {}, null, discovered)?.id).toBe("q_main_0");
    // 手动切换追踪到人物约定
    expect(pickTrackedQuestStep(combined, {}, rendStep.id, discovered)?.id).toBe(rendStep.id);
    // 取消追踪进入纯自由探索
    expect(pickTrackedQuestStep(combined, {}, UNTRACKED_QUEST_ID, discovered)).toBeNull();
  });
});

describe("目标解析一致性、人物约定去重与大地图防重叠（A-2 / A-3 / A-4 / A-9）", () => {
  const regions: RegionsData = {
    start: { chunk: [0, 0], tile: [7, 9] },
    bounds: { minX: -4, minY: -5, maxX: 4, maxY: 4 },
    regions: [
      { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1, description: "起点" },
      { id: "misty_lake", name: "雾之湖", biome: "lake", center: [0, -3], radius: 1.5, description: "北方湖泊" },
    ],
  };

  it("A-2 & A-3：resolveQuestTarget 能够识别 DialogueNode 级 setFlag 并统一吸附到真实实体坐标", () => {
    const cirnoChunk = makeChunk(1, -3, "misty_lake", [
      {
        id: "ent_cirno",
        kind: "npc",
        name: "琪露诺",
        x: 9,
        y: 6,
        marker: "!",
        appearance: { hair: "#66b2ff", outfit: "#2c6ed5", accent: "#ffffff" },
        dialogue: [
          {
            speaker: "琪露诺",
            text: "本小姐是最强的！告诉你红雾是从北边飘来的！",
            setFlag: "flag_cirno_hint",
          },
        ],
      },
    ]);
    const quest = makeQuest({
      id: "q_lake_clue",
      title: "调查雾之湖",
      targetRegion: "misty_lake",
      targetChunk: [0, -3],
      targetName: "雾之湖线索",
      completeFlag: "flag_cirno_hint",
    });

    expect(entityCanFulfillQuest(cirnoChunk.entities[0], quest)).toBe(true);
    const resolved = resolveQuestTarget(quest, { "1,-3": cirnoChunk }, regions, {});
    expect(resolved.chunk).toEqual([1, -3]);
    expect(resolved.tile).toEqual([9, 6]);
    expect(resolved.displayTargetName).toBe("琪露诺");
    expect(resolved.isRegionOnly).toBe(false);
  });

  it("A-4：当某人物约定已作为当前 activeQuestStep 追踪时，dedupeCastRelocationsForMap 会将其去重", () => {
    const relMarisa: CastRelocation = {
      id: "rel_marisa",
      actorId: "marisa",
      name: "雾雨魔理沙",
      fromChunk: [0, 0],
      targetRegion: "misty_lake",
      targetChunk: [0, -3],
      arrivalNote: "湖畔汇合",
      status: "pending",
      ts: 1,
    };
    const relReimuFriend: CastRelocation = {
      id: "rel_sanae",
      actorId: "sanae",
      name: "东风谷早苗",
      fromChunk: [0, 0],
      targetRegion: "hakurei_shrine",
      targetChunk: [2, 0],
      arrivalNote: "东边山路汇合",
      status: "pending",
      ts: 2,
    };
    const trackedRend = relocationToQuestStep(relMarisa, regions);
    const resolved = resolveQuestTarget(trackedRend, {}, regions, {});
    const deduped = dedupeCastRelocationsForMap([relMarisa, relReimuFriend], trackedRend, resolved);
    expect(deduped.map((r) => r.actorId)).toEqual(["sanae"]);
  });

  it("A-9：layoutWorldMapLabels 将垂直堆叠的 10 个标签避让展开，零重叠且严格按优先级保位（★ > 自定义 > 区域）", () => {
    const stacked: MapLabelInput[] = [
      { id: "quest", text: "★ 雾雨魔理沙", anchorX: 260, anchorY: 200, width: 84, height: 15, priority: 30, preferredOffsetY: -16 },
      { id: "mk1", text: "红雾源头", anchorX: 260, anchorY: 200, width: 64, height: 14, priority: 20, preferredOffsetY: -14 },
      { id: "mk2", text: "神社结界", anchorX: 260, anchorY: 202, width: 64, height: 14, priority: 20, preferredOffsetY: -14 },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `reg_${i}`,
        text: `幻想乡区域${i + 1}`,
        anchorX: 260,
        anchorY: 198 + i * 2,
        width: 74,
        height: 15,
        priority: 10,
        preferredOffsetY: 0,
      })),
    ];

    const placed = layoutWorldMapLabels(stacked, { width: 520, height: 420, pad: 4 });
    expect(placed).toHaveLength(10);

    // 最高优先级 ★ 当前目标保持在其首选位置，未被挤走
    const questPlaced = placed.find((p) => p.id === "quest")!;
    expect(questPlaced.nudged).toBe(false);

    // 全部 10 个标签之间两两零重叠，且全部位于画布边界内
    for (let i = 0; i < placed.length; i++) {
      const a = placed[i];
      expect(a.x).toBeGreaterThanOrEqual(4);
      expect(a.y).toBeGreaterThanOrEqual(4);
      expect(a.x + a.width).toBeLessThanOrEqual(516);
      expect(a.y + a.height).toBeLessThanOrEqual(416);
      for (let j = i + 1; j < placed.length; j++) {
        const b = placed[j];
        const overlaps = !(
          a.x + a.width <= b.x ||
          b.x + b.width <= a.x ||
          a.y + a.height <= b.y ||
          b.y + b.height <= a.y
        );
        expect(overlaps, `标签 ${a.id} 与 ${b.id} 不应重叠`).toBe(false);
      }
    }
  });

  it("R2-8：layoutWorldMapLabels 对 ~1.5 区块内同名的自定义标记与区域标签去重，远距同名或不同名标签则保留", () => {
    const labels: MapLabelInput[] = [
      {
        id: "marker:0:0,-2:雾之湖",
        text: "雾之湖",
        anchorX: 260,
        anchorY: 160,
        width: 52,
        height: 14,
        priority: 20,
        preferredOffsetY: -14,
        kind: "marker",
        chunkCoord: [0, -2],
      },
      {
        id: "region:misty_lake",
        text: "雾之湖",
        anchorX: 260,
        anchorY: 175,
        width: 52,
        height: 15,
        priority: 10,
        preferredOffsetY: 0,
        kind: "region",
        chunkCoord: [0, -3], // 距 marker 1.0 区块 <= 1.5 -> 应去重
      },
      {
        id: "region:far_same_name",
        text: "雾之湖",
        anchorX: 120,
        anchorY: 320,
        width: 52,
        height: 15,
        priority: 10,
        preferredOffsetY: 0,
        kind: "region",
        chunkCoord: [-4, 2], // 距 marker > 1.5 区块 -> 保留
      },
      {
        id: "region:shrine",
        text: "博丽神社",
        anchorX: 260,
        anchorY: 260,
        width: 60,
        height: 15,
        priority: 10,
        preferredOffsetY: 0,
        kind: "region",
        chunkCoord: [0, 0], // 不同名 -> 保留
      },
    ];

    const placed = layoutWorldMapLabels(labels, { width: 520, height: 420, pad: 4 });
    const ids = placed.map((p) => p.id);
    expect(ids).toContain("marker:0:0,-2:雾之湖");
    expect(ids).not.toContain("region:misty_lake");
    expect(ids).toContain("region:far_same_name");
    expect(ids).toContain("region:shrine");
    expect(placed.find((p) => p.id === "marker:0:0,-2:雾之湖")?.nudged).toBe(false);
  });

  it("R3-3：dedupeOverlappingRendezvousQuests 抑制与活跃任务重叠的 rendezvous_<actorId>，同时保留独立的人物约定", () => {
    const trailChunk = makeChunk(0, -1, "yoiyami_trail", [
      {
        id: "ent_forest_rumia",
        actorId: "rumia",
        kind: "boss",
        name: "宵暗林道的露米娅",
        x: 7,
        y: 6,
        marker: "⚔",
        appearance: { hair: "#f5d76e", outfit: "#201a28", accent: "#c9373b" },
        completedIfFlag: "flag_rumia_defeated",
        dialogue: [{ speaker: "露米娅", text: "是这样吗—" }],
      },
    ]);
    const mainRumia = makeQuest({
      id: "main_forest_rumia",
      track: "main",
      title: "宵暗林道的露米娅",
      targetRegion: "yoiyami_trail",
      targetChunk: [0, -1],
      targetName: "露米娅",
      completeFlag: "flag_rumia_defeated",
    });
    const rendRumia = relocationToQuestStep(
      {
        id: "rel_rumia",
        actorId: "rumia",
        name: "露米娅",
        fromChunk: [0, 0],
        targetRegion: "yoiyami_trail",
        targetChunk: [0, -1],
        arrivalNote: "在北边林道等你",
        status: "placed",
        placedChunk: [0, -1],
        placedTile: [7, 6],
        placedEntityId: "ent_forest_rumia",
        ts: 1,
      },
      regions,
    );
    const rendMarisa = relocationToQuestStep(
      {
        id: "rel_marisa",
        actorId: "marisa",
        name: "雾雨魔理沙",
        fromChunk: [0, 0],
        targetRegion: "misty_lake",
        targetChunk: [0, -3],
        arrivalNote: "先去雾之湖汇合",
        status: "pending",
        ts: 2,
      },
      regions,
    );

    // 1) 实体已加载：rendezvous_rumia 与 main_forest_rumia 命中同一实体，抑制前者，保留 rendezvous_marisa
    const dedupedLoaded = dedupeOverlappingRendezvousQuests(
      [mainRumia, rendRumia, rendMarisa],
      { "0,-1": trailChunk },
      regions,
      {},
    );
    expect(dedupedLoaded.map((q) => q.id)).toEqual(["main_forest_rumia", "rendezvous_marisa"]);

    // 2) 实体尚未加载（纯区块/区域级）：依然识别同一角色+区块并抑制重复约定
    const dedupedUnloaded = dedupeOverlappingRendezvousQuests(
      [mainRumia, rendRumia, rendMarisa],
      {},
      regions,
      {},
    );
    expect(dedupedUnloaded.map((q) => q.id)).toEqual(["main_forest_rumia", "rendezvous_marisa"]);
  });

  it("R3-5：layoutWorldMapLabels 对 <= 1.2 区块内同名的自定义标记（marker-marker）去重，远距或不同名标记则保留", () => {
    const labels: MapLabelInput[] = [
      {
        id: "marker:0:0,-2:浓雾源头",
        text: "浓雾源头",
        anchorX: 260,
        anchorY: 160,
        width: 58,
        height: 14,
        priority: 20,
        preferredOffsetY: -14,
        kind: "marker",
        chunkCoord: [0, -2],
      },
      {
        id: "marker:1:1,-2:浓雾源头",
        text: " 浓雾源头 ",
        anchorX: 290,
        anchorY: 160,
        width: 58,
        height: 14,
        priority: 20,
        preferredOffsetY: -14,
        kind: "marker",
        chunkCoord: [1, -2], // 距首个 marker 1.0 区块 <= 1.2 -> 去重
      },
      {
        id: "marker:2:-3,-2:浓雾源头",
        text: "浓雾源头",
        anchorX: 120,
        anchorY: 160,
        width: 58,
        height: 14,
        priority: 20,
        preferredOffsetY: -14,
        kind: "marker",
        chunkCoord: [-3, -2], // 距首个 marker 3.0 区块 > 1.2 -> 保留
      },
      {
        id: "marker:3:0,-2:异常结界",
        text: "异常结界",
        anchorX: 260,
        anchorY: 162,
        width: 58,
        height: 14,
        priority: 20,
        preferredOffsetY: -14,
        kind: "marker",
        chunkCoord: [0, -2], // 不同名 -> 保留
      },
    ];

    const placed = layoutWorldMapLabels(labels, { width: 520, height: 420, pad: 4 });
    const ids = placed.map((p) => p.id);
    expect(ids).toContain("marker:0:0,-2:浓雾源头");
    expect(ids).not.toContain("marker:1:1,-2:浓雾源头");
    expect(ids).toContain("marker:2:-3,-2:浓雾源头");
    expect(ids).toContain("marker:3:0,-2:异常结界");
  });
});

describe("启动哨兵防误判回滚（PT-5）", () => {
  it("快速连续刷新（未发生未捕获崩溃）不会误触发回滚，仅真实启动崩溃循环才触发", () => {
    const store = new Map<string, string>();
    const orig = (globalThis as Record<string, unknown>).localStorage;
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      // 模拟连续 3 次在 markBootHealthy 前快速刷新（无崩溃）
      expect(checkAndArmBootSentinel("head1").crashLoopDetected).toBe(false);
      expect(checkAndArmBootSentinel("head1").crashLoopDetected).toBe(false);
      expect(checkAndArmBootSentinel("head1").crashLoopDetected).toBe(false);

      // 模拟一次真实崩溃后重启，再崩溃后重启才触发回滚
      markBootCrashed("head2");
      expect(checkAndArmBootSentinel("head2").crashLoopDetected).toBe(true);

      // 正常健康启动后清除崩溃状态
      markBootHealthy("head2");
      expect(checkAndArmBootSentinel("head2").crashLoopDetected).toBe(false);
    } finally {
      if (orig === undefined) delete (globalThis as Record<string, unknown>).localStorage;
      else (globalThis as Record<string, unknown>).localStorage = orig;
    }
  });
});

describe("R4-3 委托人来源持久化与 A-5 存档完整往返（R4-3 / R4-4 / A-5）", () => {
  it("R4-3：applyQuestProvenance 将 questId 对话发现的委托人 sourceNpcName 正确附着到 story.questChain 步骤并保持不可变", () => {
    const latentStoryChain: QuestStep[] = [
      makeQuest({ id: "q_reimu_mist", track: "main", title: "追查红雾源头", completeFlag: "flag_mist_done" }),
      makeQuest({ id: "q_kasen_herb", track: "side", title: "采集山麓灵草", completeFlag: "flag_herb_done" }),
    ];
    const provenance = {
      q_reimu_mist: { sourceNpcId: "ent_reimu", sourceNpcName: "博丽灵梦", discoveredVia: "npc_dialogue" as const },
    };

    const enriched = applyQuestProvenance(mergeQuestSteps(latentStoryChain, []), provenance);
    const { active } = partitionVisibleQuests(enriched, {}, ["q_reimu_mist"]);
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe("q_reimu_mist");
    expect(active[0].sourceNpcId).toBe("ent_reimu");
    expect(active[0].sourceNpcName).toBe("博丽灵梦");
    expect(active[0].discoveredVia).toBe("npc_dialogue");
    // 原数组对象未被直接修改
    expect(latentStoryChain[0].sourceNpcName).toBeUndefined();
  });

  it("A-5：PlayerCheckpoint 同步保存/读取往返完整保留所有运行态覆盖层与委托人来源", () => {
    const store = new Map<string, string>();
    const orig = (globalThis as Record<string, unknown>).localStorage;
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      const checkpoint: PlayerCheckpoint = {
        gameId: "th06",
        wx: 120,
        wy: 152,
        dir: "up",
        character: "marisa",
        safeWx: 120,
        safeWy: 152,
        headCommit: "abc1234",
        updatedAt: 1700000000000,
        flags: { flag_talked_reimu: true, flag_kedama_defeated: true },
        inventory: [{ id: "item_orb", name: "红雾灵珠", kind: "clue_item", desc: "蕴含红雾魔力的灵珠" }],
        clues: [{ id: "clue_north", title: "北风中的红雾", region: "hakurei_shrine", summary: "雾气自西北湖畔涌来" }],
        unlockedMechanics: ["mist_meter"],
        unlockedPanels: ["mist_panel"],
        dialogueLog: [
          { role: "divider", speaker: "", text: "博丽神社 · 博丽灵梦" },
          { role: "npc", speaker: "博丽灵梦", title: "乐园的巫女", text: "这红雾很不寻常，去北边看看吧。" },
          { role: "player", speaker: "雾雨魔理沙", text: "包在我身上！" },
        ],
        discoveredQuestIds: ["q_reimu_mist", "rendezvous_kasen"],
        questProvenance: {
          q_reimu_mist: { sourceNpcId: "ent_reimu", sourceNpcName: "博丽灵梦", discoveredVia: "npc_dialogue" },
          rendezvous_kasen: { sourceNpcId: "ent_kasen", sourceNpcName: "茨木华扇", discoveredVia: "rendezvous" },
        },
        departedEntityIds: ["ent_kasen"],
        castRelocations: [
          {
            id: "rel_kasen",
            actorId: "kasen",
            name: "茨木华扇",
            fromChunk: [0, 0],
            departedEntityId: "ent_kasen",
            targetRegion: "kourindou",
            targetChunk: [-1, 0],
            arrivalNote: "在西侧小径等候",
            status: "pending",
            ts: 1700000000000,
          },
        ],
        dynamicQuests: [
          makeQuest({
            id: "dyn_kasen_tea",
            track: "side",
            title: "替华扇带一包茶",
            completeFlag: "flag_tea_done",
            sourceNpcId: "ent_kasen",
            sourceNpcName: "茨木华扇",
            discoveredVia: "npc_dialogue",
          }),
        ],
        gaugeValues: { mist_density: 64 },
        pinnedQuestId: "q_reimu_mist",
      };

      saveCheckpointSync(checkpoint);
      const restored = loadCheckpointSync();
      expect(restored).toEqual(checkpoint);
      expect(restored?.discoveredQuestIds).toEqual(["q_reimu_mist", "rendezvous_kasen"]);
      expect(restored?.questProvenance?.q_reimu_mist?.sourceNpcName).toBe("博丽灵梦");
      expect(restored?.departedEntityIds).toEqual(["ent_kasen"]);
      expect(restored?.castRelocations).toHaveLength(1);
      expect(restored?.dynamicQuests).toHaveLength(1);
      expect(restored?.gaugeValues).toEqual({ mist_density: 64 });
      expect(restored?.pinnedQuestId).toBe("q_reimu_mist");
      expect(restored?.dialogueLog).toHaveLength(3);
    } finally {
      if (orig === undefined) delete (globalThis as Record<string, unknown>).localStorage;
      else (globalThis as Record<string, unknown>).localStorage = orig;
    }
  });
});
