import { describe, expect, it } from "vitest";
import {
  UNTRACKED_QUEST_ID,
  applyQuestProvenance,
  computeFrontierGuidePoint,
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
  reconcileLoadedWorldAndCheckpoint,
  saveCheckpointSync,
  shouldSkipStaleCheckpointAutosave,
} from "../src/persistence";
import { isDialogueSessionCurrent } from "../src/components/DialogueBox";
import { AgentUITreeView, drawAgentCanvasOps } from "../src/components/AgentUIRenderer";
import {
  AgentUINode,
  CastRelocation,
  ChunkData,
  QuestStep,
  RegionsData,
} from "../shared/world/types";
import {
  entityCanFulfillQuest,
  isQuestTargetNavigable,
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
    const unresolved = resolveQuestTarget(quest, {}, regions, {});
    expect(isQuestTargetNavigable(unresolved)).toBe(false);
    const resolved = resolveQuestTarget(quest, { "1,-3": cirnoChunk }, regions, {});
    expect(isQuestTargetNavigable(resolved)).toBe(true);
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

describe("Issue #2：存档快照与 PlayerCheckpoint 对账与位置安全恢复（AC-2.2..2.5）", () => {
  const originChunk = makeChunk(0, 0, "hakurei_shrine");
  const northChunk = makeChunk(0, -1, "yoiyami_trail");

  it("所有 5 种 mismatchKind 精准分类，且 snap===null 但服务端 HEAD 一致时分类为 none", () => {
    const baseCp = {
      wx: 7.5 * 16,
      wy: 9.5 * 16,
      safeWx: 7.5 * 16,
      safeWy: 9.5 * 16,
      headCommit: "commit_latest_99",
    };

    // 1) 正常一致（有快照）
    const okWithSnap = reconcileLoadedWorldAndCheckpoint({
      checkpoint: baseCp,
      snapshotPresent: true,
      activeHead: "commit_latest_99",
      loadedChunks: { "0,0": originChunk },
      isPassable: () => true,
    });
    expect(okWithSnap.mismatchKind).toBe("none");
    expect(okWithSnap.snapshotStale).toBe(false);
    expect(okWithSnap.positionRecovered).toBe(false);
    expect(okWithSnap.preservedCheckpointHead).toBeNull();
    expect(okWithSnap.bannerSeverity).toBe("ok");

    // 2) IDB snap === null，但服务端当前 HEAD 与 checkpoint 一致且坐标有效 -> 分类为 none（#70 细化）
    const okLiveMatch = reconcileLoadedWorldAndCheckpoint({
      checkpoint: baseCp,
      snapshotPresent: false,
      activeHead: "commit_latest_99",
      loadedChunks: { "0,0": originChunk },
      isPassable: () => true,
    });
    expect(okLiveMatch.mismatchKind).toBe("none");
    expect(okLiveMatch.snapshotStale).toBe(false);
    expect(okLiveMatch.bannerSeverity).toBe("ok");

    // 3) IDB snap === null 且服务端 HEAD 不一致 -> snapshot_missing，保留原 headCommit 供防覆写守卫
    const missingSnap = reconcileLoadedWorldAndCheckpoint({
      checkpoint: baseCp,
      snapshotPresent: false,
      activeHead: "commit_init_00",
      loadedChunks: { "0,0": originChunk },
      isPassable: () => true,
    });
    expect(missingSnap.mismatchKind).toBe("snapshot_missing");
    expect(missingSnap.snapshotStale).toBe(true);
    expect(missingSnap.preservedCheckpointHead).toBe("commit_latest_99");
    expect(missingSnap.bannerSeverity).toBe("warn");

    // 4) IDB 有快照但 HEAD 落后 -> snapshot_head_mismatch，保留原 headCommit 供防覆写守卫
    const staleSnap = reconcileLoadedWorldAndCheckpoint({
      checkpoint: { ...baseCp, wx: 8 * 16, wy: -8 * 16 }, // 位于未恢复的 (0,-1) 区块
      snapshotPresent: true,
      activeHead: "commit_older_50",
      loadedChunks: { "0,0": originChunk },
      isPassable: () => true,
    });
    expect(staleSnap.mismatchKind).toBe("snapshot_head_mismatch");
    expect(staleSnap.snapshotStale).toBe(true);
    expect(staleSnap.positionRecovered).toBe(true);
    expect(staleSnap.preservedCheckpointHead).toBe("commit_latest_99");
    expect(staleSnap.finalWx).toBe(baseCp.safeWx);
    expect(staleSnap.finalWy).toBe(baseCp.safeWy);
    expect(staleSnap.bannerSeverity).toBe("warn");

    // 5) HEAD 一致但存档坐标所在区块未加载 -> player_pos_unloaded
    const posUnloaded = reconcileLoadedWorldAndCheckpoint({
      checkpoint: { ...baseCp, wx: 300, wy: 300 }, // 区块 (1,1) 未加载
      snapshotPresent: true,
      activeHead: "commit_latest_99",
      loadedChunks: { "0,0": originChunk },
      isPassable: () => true,
    });
    expect(posUnloaded.mismatchKind).toBe("player_pos_unloaded");
    expect(posUnloaded.positionRecovered).toBe(true);
    expect(posUnloaded.bannerSeverity).toBe("warn");

    // 6) HEAD 一致且区块已加载但坐标不可通行 -> player_pos_impassable
    const posBlocked = reconcileLoadedWorldAndCheckpoint({
      checkpoint: { ...baseCp, wx: 2 * 16, wy: 2 * 16, safeWx: 7.5 * 16, safeWy: 9.5 * 16 },
      snapshotPresent: true,
      activeHead: "commit_latest_99",
      loadedChunks: { "0,0": originChunk },
      isPassable: (wx, wy) => !(wx === 2 * 16 && wy === 2 * 16),
    });
    expect(posBlocked.mismatchKind).toBe("player_pos_impassable");
    expect(posBlocked.positionRecovered).toBe(true);
    expect(posBlocked.finalWx).toBe(7.5 * 16);
    expect(posBlocked.finalWy).toBe(9.5 * 16);
    expect(posBlocked.bannerSeverity).toBe("warn");
  });

  it("安全坐标级联回退：cp.wx/wy -> cp.safeWx/safeWy -> 博丽神社 -> 已加载区块最近可通行格", () => {
    // 1) cp 与 safe 都失效 -> 回退至神社 (7.5*16, 9.5*16)
    const fallbackShrine = reconcileLoadedWorldAndCheckpoint({
      checkpoint: { wx: 500, wy: 500, safeWx: 500, safeWy: 500, headCommit: "h1" },
      snapshotPresent: true,
      activeHead: "h1",
      loadedChunks: { "0,0": originChunk },
      isPassable: () => true,
    });
    expect(fallbackShrine.finalWx).toBe(7.5 * 16);
    expect(fallbackShrine.finalWy).toBe(9.5 * 16);

    // 2) cp、safe 与神社点均不可通行 -> 扫描已加载区块找到最近可通行格
    const onlyOpenWx = (0 * 16 + 10 + 0.5) * 16;
    const onlyOpenWy = (-1 * 16 + 12 + 0.5) * 16;
    const fallbackNearest = reconcileLoadedWorldAndCheckpoint({
      checkpoint: { wx: 7.5 * 16, wy: 9.5 * 16, safeWx: 7.5 * 16, safeWy: 9.5 * 16, headCommit: "h1" },
      snapshotPresent: true,
      activeHead: "h1",
      loadedChunks: { "0,-1": northChunk },
      isPassable: (wx, wy) => Math.abs(wx - onlyOpenWx) < 1 && Math.abs(wy - onlyOpenWy) < 1,
    });
    expect(fallbackNearest.positionRecovered).toBe(true);
    expect(fallbackNearest.finalWx).toBe(onlyOpenWx);
    expect(fallbackNearest.finalWy).toBe(onlyOpenWy);
    expect(fallbackNearest.finalSafeWx).toBe(onlyOpenWx);
    expect(fallbackNearest.finalSafeWy).toBe(onlyOpenWy);
  });

  it("PlayerCheckpoint 往返保留 customState 与 combatModifiers", () => {
    const store = new Map<string, string>();
    const orig = (globalThis as Record<string, unknown>).localStorage;
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      const cp: PlayerCheckpoint = {
        gameId: "th06",
        wx: 120,
        wy: 152,
        dir: "down",
        character: "reimu",
        safeWx: 120,
        safeWy: 152,
        headCommit: "h_custom",
        updatedAt: 1700000000001,
        customState: { mist_purifier: { purity: 88, level: 2 } },
        combatModifiers: { playerDamageMultiplier: 1.5, playerSpeedMultiplier: 1.2, label: "灵力共振" },
      };
      saveCheckpointSync(cp);
      const loaded = loadCheckpointSync();
      expect(loaded?.customState).toEqual({ mist_purifier: { purity: 88, level: 2 } });
      expect(loaded?.combatModifiers).toEqual({
        playerDamageMultiplier: 1.5,
        playerSpeedMultiplier: 1.2,
        label: "灵力共振",
      });
    } finally {
      if (orig === undefined) delete (globalThis as Record<string, unknown>).localStorage;
      else (globalThis as Record<string, unknown>).localStorage = orig;
    }
  });

  it("AC-2.5：shouldSkipStaleCheckpointAutosave 在陈旧快照恢复期间完全阻断自动覆盖，新提交落地后解除守卫", () => {
    // 1) 未激活守卫：正常允许落盘
    expect(shouldSkipStaleCheckpointAutosave(null, "commit_1")).toEqual({ skip: false, shouldDisarm: false });

    // 2) 守卫激活且当前 HEAD 仍停留在 staleRestoredHead（或为空）：跳过落盘，保留原始 wx/wy/safeWx/safeWy/headCommit
    const guard = { preservedHeadCommit: "commit_new_99", staleRestoredHead: "commit_old_50" };
    expect(shouldSkipStaleCheckpointAutosave(guard, "commit_old_50")).toEqual({ skip: true, shouldDisarm: false });
    expect(shouldSkipStaleCheckpointAutosave(guard, "")).toEqual({ skip: true, shouldDisarm: false });
    expect(shouldSkipStaleCheckpointAutosave(guard, null)).toEqual({ skip: true, shouldDisarm: false });

    // 3) 真正的新提交落地（head !== staleRestoredHead）：解除守卫并恢复正常自动落盘
    expect(shouldSkipStaleCheckpointAutosave(guard, "commit_fresh_100")).toEqual({ skip: false, shouldDisarm: true });

    // 4) 当 staleRestoredHead 为 null（如本地无快照且服务端未报 HEAD）时，空 HEAD 跳过、有效 HEAD 解除
    const nullStaleGuard = { preservedHeadCommit: "commit_new_99", staleRestoredHead: null };
    expect(shouldSkipStaleCheckpointAutosave(nullStaleGuard, "")).toEqual({ skip: true, shouldDisarm: false });
    expect(shouldSkipStaleCheckpointAutosave(nullStaleGuard, "commit_fresh_101")).toEqual({ skip: false, shouldDisarm: true });
  });
});

describe("Issue #3：自由对话过期会话守卫 isDialogueSessionCurrent（AC-3.2）", () => {
  it("严格校验 sessionId、entity.id 与 aborted 标志，同 NPC 重开会话时拒绝旧回复", () => {
    const curSession2 = { sessionId: 2, entity: { id: "npc_marisa" } };

    // 当前会话有效且未中止 -> true
    expect(isDialogueSessionCurrent(curSession2, 2, "npc_marisa", false)).toBe(true);

    // 同一 NPC 关闭后重开（sessionId 从 1 递增为 2），旧会话 1 必须返回 false！
    expect(isDialogueSessionCurrent(curSession2, 1, "npc_marisa", false)).toBe(false);

    // 请求已中止 -> false
    expect(isDialogueSessionCurrent(curSession2, 2, "npc_marisa", true)).toBe(false);

    // 对话已关闭 -> false
    expect(isDialogueSessionCurrent(null, 2, "npc_marisa", false)).toBe(false);
    expect(isDialogueSessionCurrent(undefined, 2, "npc_marisa", false)).toBe(false);

    // 切换到其他 NPC -> false
    expect(isDialogueSessionCurrent({ sessionId: 2, entity: { id: "npc_reimu" } }, 2, "npc_marisa", false)).toBe(false);
  });
});

describe("Issue #6：AgentUITreeView 与 Canvas2D 安全渲染（AC-6.5 / AC-6.6）", () => {
  type VNodeLike = {
    type?: unknown;
    props?: Record<string, unknown>;
  };

  function collectVNodes(vnode: unknown, out: VNodeLike[] = []): VNodeLike[] {
    if (!vnode) return out;
    if (Array.isArray(vnode)) {
      for (const item of vnode) collectVNodes(item, out);
      return out;
    }
    if (typeof vnode === "object" && "type" in (vnode as object)) {
      const vn = vnode as VNodeLike;
      out.push(vn);
      if (vn.props && "children" in vn.props) {
        collectVNodes(vn.props.children, out);
      }
    }
    return out;
  }

  it("渲染布局、内容、交互与 canvas 节点，支持按钮/页签动作回调且零 dangerouslySetInnerHTML", () => {
    const actions: { action: string; payload?: Record<string, unknown> }[] = [];
    const tree: AgentUINode = {
      type: "col",
      gap: 8,
      children: [
        {
          type: "row",
          justify: "between",
          children: [
            { type: "text", text: "红雾净化仪", tone: "accent", size: "lg", bold: true },
            { type: "badge", label: "Lv.3", color: "#fff", bg: "#842c2c" },
          ],
        },
        { type: "progress", value: 75, max: 100, label: "灵力槽", showValue: true },
        { type: "divider" },
        {
          type: "tabs",
          activeTab: "radar",
          tabs: [
            { id: "radar", label: "雷达" },
            { id: "log", label: "记录" },
          ],
          onChangeAction: "switch_tab",
        },
        {
          type: "grid",
          columns: 2,
          children: [
            { type: "button", label: "启动净化", action: "purify", payload: { power: 3 }, variant: "primary" },
            { type: "input", id: "spell_name", placeholder: "符卡名", submitAction: "cast_spell" },
          ],
        },
        {
          type: "canvas",
          width: 240,
          height: 160,
          onClickAction: "map_click",
          ops: [
            { op: "clear", color: "#120c1b" },
            { op: "rect", x: 10, y: 10, w: 40, h: 30, fill: "#e4b65c" },
          ],
        },
      ],
    };

    const rendered = AgentUITreeView({
      node: tree,
      onAction: (action, payload) => actions.push({ action, payload }),
    });
    const allNodes = collectVNodes(rendered);
    expect(allNodes.length).toBeGreaterThan(8);

    // 严禁出现 dangerouslySetInnerHTML
    for (const vn of allNodes) {
      expect(vn.props?.dangerouslySetInnerHTML).toBeUndefined();
    }

    // 找到 button 节点并触发 onClick
    const purifyBtn = allNodes.find((vn) => vn.type === "button" && vn.props?.["data-agent-ui-node"] === "button");
    expect(purifyBtn).toBeDefined();
    (purifyBtn!.props!.onClick as () => void)();
    expect(actions[0]).toEqual({ action: "purify", payload: { power: 3 } });

    // 找到 tabs 中的第二个标签并触发切换
    const tabsContainer = allNodes.find((vn) => vn.props?.["data-agent-ui-node"] === "tabs");
    expect(tabsContainer).toBeDefined();
    const tabBtns = collectVNodes(tabsContainer!.props!.children).filter((vn) => vn.type === "button");
    expect(tabBtns).toHaveLength(2);
    (tabBtns[1].props!.onClick as () => void)();
    expect(actions[1]).toEqual({ action: "switch_tab", payload: { tab: "log" } });
  });

  it("严格剥离危险 CSS（position:fixed / url() / expression() / 超限 zIndex）并强制深度/节点/画布尺寸上限", () => {
    const hostileTree = {
      type: "box",
      style: {
        position: "fixed",
        background: "url(javascript:alert(1))",
        width: "expression(alert(1))",
        zIndex: 99999,
        padding: 8,
      },
      children: [
        {
          type: "canvas",
          width: 4096,
          height: 2048,
          ops: [{ op: "clear", color: "#000" }],
        },
      ],
    } as unknown as AgentUINode;

    const rendered = AgentUITreeView({ node: hostileTree, onAction: () => {} });
    const allNodes = collectVNodes(rendered);
    const boxNode = allNodes.find((vn) => vn.props?.["data-agent-ui-node"] === "box");
    expect(boxNode).toBeDefined();
    const st = boxNode!.props!.style as Record<string, unknown>;
    expect(st.position).toBeUndefined();
    expect(st.background).toBeUndefined();
    expect(st.width).toBeUndefined();
    expect(st.zIndex).toBe(40);
    expect(st.padding).toBe(8);

    // Canvas 尺寸钳制在 <= 640 x 480
    const canvasWrapper = allNodes.find((vn) => typeof vn.type === "function" && vn.props?.width === 640 && vn.props?.height === 480);
    expect(canvasWrapper).toBeDefined();

    // 超过深度上限 24 时被拦截截断（绝不崩溃或无限递归）
    let deep: AgentUINode = { type: "text", text: "leaf" };
    for (let i = 0; i < 30; i++) {
      deep = { type: "box", children: [deep] };
    }
    const deepRendered = AgentUITreeView({ node: deep, onAction: () => {} });
    const deepNodes = collectVNodes(deepRendered);
    expect(deepNodes.some((vn) => vn.props?.["data-agent-ui-node"] === "text")).toBe(false);

    // 超过 400 节点上限时严格截断
    const huge: AgentUINode = {
      type: "col",
      children: Array.from({ length: 450 }, (_, i) => ({ type: "text" as const, text: `item-${i}` })),
    };
    const hugeRendered = AgentUITreeView({ node: huge, onAction: () => {} });
    const textNodes = collectVNodes(hugeRendered).filter((vn) => vn.props?.["data-agent-ui-node"] === "text");
    expect(textNodes.length).toBeLessThanOrEqual(399);
  });

  it("drawAgentCanvasOps 正确执行全部 7 种 2D 绘图原语（clear/rect/circle/line/polygon/text/pixelGrid）", () => {
    const calls: string[] = [];
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "left",
      imageSmoothingEnabled: true,
      save: () => calls.push("save"),
      restore: () => calls.push("restore"),
      clearRect: (x: number, y: number, w: number, h: number) => calls.push(`clearRect:${x},${y},${w},${h}`),
      fillRect: (x: number, y: number, w: number, h: number) => calls.push(`fillRect:${x},${y},${w},${h}`),
      strokeRect: (x: number, y: number, w: number, h: number) => calls.push(`strokeRect:${x},${y},${w},${h}`),
      beginPath: () => calls.push("beginPath"),
      closePath: () => calls.push("closePath"),
      arc: () => calls.push("arc"),
      fill: () => calls.push("fill"),
      stroke: () => calls.push("stroke"),
      moveTo: () => calls.push("moveTo"),
      lineTo: () => calls.push("lineTo"),
      fillText: (t: string) => calls.push(`fillText:${t}`),
    } as unknown as CanvasRenderingContext2D;

    drawAgentCanvasOps(
      mockCtx,
      [
        { op: "clear", color: "#111" },
        { op: "rect", x: 1, y: 2, w: 10, h: 12, fill: "#fff", stroke: "#f00" },
        { op: "circle", x: 20, y: 20, r: 5, fill: "#0f0" },
        { op: "line", x1: 0, y1: 0, x2: 10, y2: 10, stroke: "#00f" },
        { op: "polygon", points: [[0, 0], [10, 0], [5, 10]], fill: "#ff0" },
        { op: "text", x: 5, y: 15, text: "博丽神社" },
        { op: "pixelGrid", x: 0, y: 0, pixelSize: 2, palette: { R: "#f00" }, pixels: ["R.", ".R"] },
      ],
      100,
      80,
    );

    expect(calls).toContain("fillRect:0,0,100,80");
    expect(calls).toContain("fillRect:1,2,10,12");
    expect(calls).toContain("strokeRect:1,2,10,12");
    expect(calls).toContain("arc");
    expect(calls).toContain("closePath");
    expect(calls).toContain("fillText:博丽神社");
    expect(calls).toContain("fillRect:0,0,2,2");
    expect(calls).toContain("fillRect:2,2,2,2");
  });
});

describe("前沿未加载区块引导点计算（computeFrontierGuidePoint）", () => {
  it("空区块集合返回 null", () => {
    expect(computeFrontierGuidePoint([0, -1], {})).toBeNull();
  });

  it("指向前沿区块朝向目标侧的真实可通行出口中位数格，而非中心墙体", () => {
    const ch = makeChunk(0, 0, "hakurei_shrine");
    // 北边缘（y=0）全部设为不可通行的石墙，仅 x=2,3,4 留出一条偏西的石板路出口
    for (let x = 0; x < 16; x++) {
      ch.ground[x] = x >= 2 && x <= 4 ? "path_stone" : "wall_stone";
    }
    const pt = computeFrontierGuidePoint([0, -1], { "0,0": ch });
    expect(pt).toEqual({
      wx: (3 + 0.5) * 16,
      wy: 0.5 * 16,
    });
  });

  it("最近区块朝向目标侧完全封死时，跳过它并改选下一个有真实可通行出口的最近区块", () => {
    const blockedCenter = makeChunk(0, 0, "hakurei_shrine");
    for (let x = 0; x < 16; x++) {
      blockedCenter.ground[x] = "cliff";
    }
    const eastWing = makeChunk(1, 0, "hakurei_shrine");
    for (let x = 0; x < 16; x++) {
      eastWing.ground[x] = x >= 10 && x <= 12 ? "dirt" : "cliff";
    }

    const pt = computeFrontierGuidePoint([0, -2], {
      "0,0": blockedCenter,
      "1,0": eastWing,
    });
    expect(pt).toEqual({
      wx: (1 * 16 + 11 + 0.5) * 16,
      wy: 0.5 * 16,
    });
  });

  it("斜向目标优先主位移轴，主轴封死时回退到次轴开放边；全封死时回退最近区块中心", () => {
    const ch = makeChunk(0, 0, "hakurei_shrine");
    // 北边缘封死（主轴 dy=-2），东边缘（x=15）仅 y=11,12,13 可通行（次轴 dx=+1）
    for (let x = 0; x < 16; x++) ch.ground[x] = "wall_stone";
    for (let y = 0; y < 16; y++) {
      ch.ground[y * 16 + 15] = y >= 11 && y <= 13 ? "grass" : "wall_stone";
    }
    const fallbackEdge = computeFrontierGuidePoint([1, -2], { "0,0": ch });
    expect(fallbackEdge).toEqual({
      wx: (15 + 0.5) * 16,
      wy: (12 + 0.5) * 16,
    });

    // 当东边缘也完全封死时，退回到最近已加载区块中心
    for (let y = 0; y < 16; y++) ch.ground[y * 16 + 15] = "wall_stone";
    const fallbackCenter = computeFrontierGuidePoint([1, -2], { "0,0": ch });
    expect(fallbackCenter).toEqual({
      wx: 8 * 16,
      wy: 8 * 16,
    });
  });

  it("识别 customAssets 自定义建筑碰撞盒，跳过被自定义建筑挡住的边缘格", () => {
    const ch = makeChunk(0, 0, "hakurei_shrine");
    for (let x = 0; x < 16; x++) {
      ch.ground[x] = x >= 6 && x <= 8 ? "path_stone" : "wall_stone";
    }
    // 用自定义建筑挡住 (6,0) 和 (7,0)，只剩 (8,0) 可通行
    ch.structures.push({ prefab: "custom_gate", x: 6, y: 0 });
    const pt = computeFrontierGuidePoint([0, -1], { "0,0": ch }, {
      custom_gate: {
        id: "custom_gate",
        name: "自定义结界门",
        kind: "prefab",
        width: 32,
        height: 16,
        w: 2,
        h: 1,
        collision: ["XX"],
        palette: { X: "#000" },
        pixels: ["X".repeat(32)],
      },
    });
    expect(pt).toEqual({
      wx: (8 + 0.5) * 16,
      wy: 0.5 * 16,
    });
  });
});
