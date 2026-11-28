/**
 * 東方幻想郷生長譚 ～ Living Gensokyo 主界面（Preact）。
 *
 * 严格遵守 seed/SEED_SCOPE.md（2026-11-19 修订版）：
 * - 固定开场仅保留起始博丽神社与主角基础移动；系统外壳提供新建/继续、Agent 配置、存档与回滚。
 * - 提供默认可用且允许 Agent 通过 `ui/*.ui.ts` 覆写/增强的小地图与任务手账底座（零预设剧情/任务/NPC）。
 * - 零离线/程序化兜底：神社之外的世界布局、剧情、角色、自绘素材、规则机制与扩展/覆写界面均由 Agent 实时生成。
 */

import { useEffect, useRef, useState } from "preact/hooks";
import { GameCanvasEngine, TileInspectInfo } from "./engine/canvas";
import { OverworldCombatSnapshot } from "./engine/overworldCombat";
import { StgBattleResult, StgSnapshot } from "./engine/stgEngine";
import { CombatHud } from "./components/CombatHud";
import { StgBattleOverlay } from "./components/StgBattleOverlay";
import { Minimap } from "./components/Minimap";
import { DialogueBox, DialogueTurn, detectSpeakerRole, isDialogueSessionCurrent } from "./components/DialogueBox";
import { AgentUIPatchPayload, AgentUIRenderer } from "./components/AgentUIRenderer";
import {
  GensokyoJournalDrawer, JournalTab, QuestStepWithProvenance, QuestTrackerCard,
  UNTRACKED_QUEST_ID, applyQuestProvenance, computeFrontierGuidePoint, dedupeOverlappingRendezvousQuests,
  formatQuestCategoryLabel, isRendezvousQuest, mergeQuestSteps, partitionVisibleQuests, pickHudQuestStep,
  renderPanelSections,
} from "./components/QuestTracker";
import {
  PlayerCheckpoint, QuestProvenanceRecord, appendJournal, checkAndArmBootSentinel,
  clearSavedProgress, loadCheckpointSync, loadRepoSnapshotFromIDB, markBootCrashed,
  markBootHealthy, reconcileLoadedWorldAndCheckpoint, saveCheckpointSync, saveRepoSnapshotToIDB,
  shouldSkipStaleCheckpointAutosave,
} from "./persistence";
import {
  CHUNK_SIZE, CastRelocation, ChunkData, ClueDef, CombatRuleModifiers, CustomAssetDef,
  DialogueChoice, DynamicPanelId, EncounterDef, ItemDef, LlmErrorNotice, MechanicActionDef,
  MechanicDef, MechanicId, MechanicPatchResult, PLAYER_CHARACTERS, PlayerSnapshot, QuestStep,
  RegionsData, RuntimeWorldOverlay, StoryData, UIPanelDef, WorldEffect, WorldEntity,
  WorldEventType, chunkKey,
} from "../shared/world/types";
import {
  isEntityLive, isQuestTargetNavigable, relocationToQuestStep, resolveDialogueNodeIndex,
  resolveNextDialogueNodeIndex, resolveQuestTarget,
} from "../shared/world/questLink";
import { hasAgentOriginEntities } from "../shared/world/shrineOrigin";
import { SEED_PROLOGUE_QUESTS } from "../shared/world/seedQuests";
import { computeQuestFlow } from "../shared/world/questFlow";
import { TILE_BY_ID } from "../shared/catalog/tiles";
import { PREFAB_BY_ID } from "../shared/catalog/prefabs";
import { LLM_PRESETS, detectLLMPresetId } from "./lib/llmPresets";

interface GameEntry {
  id: string;
  number: number;
  titleJa: string;
  titleZh: string;
  year: number;
  tagline: string;
  incident: string;
  season: string;
  protagonists: string[];
  file: string;
}

interface CommitMeta {
  id: string;
  parent: string | null;
  message: string;
  author: string;
  timestamp: number;
  status: "probation" | "stable" | "reverted";
}

interface TraceItem {
  id: string;
  ts: number;
  agent: string;
  action: string;
  detail: string;
  status: "run" | "ok" | "warn" | "err";
}

type DrawerTab = string | null;

interface PendingDeparture {
  entity: WorldEntity;
  chunk: ChunkData;
  dir?: "n" | "s" | "w" | "e";
  partingLabel?: string;
  bannerMessage?: string;
}

interface TitleCardState {
  key: string;
  kind: "chapter" | "region";
  kicker?: string;
  title: string;
  sub?: string;
}

interface QuestDiscoveryToastItem {
  key: string;
  questId: string;
  category: string;
  title: string;
  sourceNpcName?: string;
}

interface ActiveBattleState {
  encounter: EncounterDef;
  sourceEntity?: WorldEntity;
  sourceChunk?: ChunkData;
  postBattleNextNode?: number;
}

/** A-8.5：支持 ?noPrefetch=1 参数跳过后台 /api/chunk/ensure 预取，便于零 API 回归测试 */
function isNoPrefetchEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const p = new URLSearchParams(window.location.search).get("noPrefetch");
    return p === "1" || p === "true";
  } catch {
    return false;
  }
}

function detectFatalLlmNoticeFromText(detail: string): LlmErrorNotice | null {
  const s = detail || "";
  if (/402|insufficient\s*balance|余额不足/i.test(s)) {
    return { code: 402, fatal: true, message: "LLM API 余额不足（HTTP 402），后台生成已暂停。已加载区域仍可自由游玩。" };
  }
  if (/401|unauthorized|invalid[_\s-]?api[_\s-]?key|认证失败|无效.*key/i.test(s)) {
    return { code: 401, fatal: true, message: "LLM API Key 无效或未授权（HTTP 401），请在「Agent 配置」中检查后保存。" };
  }
  return null;
}

function blurActiveElement(): void {
  if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

/** 仅在 Director 完成 regions + story + (0,0) Agent 开场人物落盘后再开放客户端边界预取，防止开局阶段抢跑无关方向 */
function isClientDirectorInitReady(
  regionsData: RegionsData | null,
  storyData: StoryData | null,
  chunksMap: Record<string, ChunkData>,
): boolean {
  if (!regionsData || !storyData) return false;
  return hasAgentOriginEntities(chunksMap["0,0"]);
}

/** 清洗首尾引号与空白，用于识别 choice.reply 与 nextNode.text 重复开头 */
function normalizeSpeechSnippet(s: string): string {
  return s
    .trim()
    .replace(/^[「『"“'（(]+/, "")
    .replace(/[」』"”'）)。！!？?…\s]+$/, "")
    .trim();
}

export function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<GameCanvasEngine | null>(null);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  /** 玩家已触发、但仍在后台生长中的机制 id（world 事件里出现后自动解锁） */
  const pendingMechanicUnlocksRef = useRef<Set<string>>(new Set());

  const [inTitle, setInTitle] = useState(true);
  const [games, setGames] = useState<GameEntry[]>([]);
  const [selectedGameId, setSelectedGameId] = useState("th06");
  const [character, setCharacter] = useState<"reimu" | "marisa">("reimu");
  const [savedCheckpoint, setSavedCheckpoint] = useState<PlayerCheckpoint | null>(() => loadCheckpointSync());

  const [regions, setRegions] = useState<RegionsData | null>(null);
  const [story, setStory] = useState<StoryData | null>(null);
  const [chunks, setChunks] = useState<Record<string, ChunkData>>({});
  const [commits, setCommits] = useState<CommitMeta[]>([]);
  const [head, setHead] = useState("");
  const [stable, setStable] = useState("");
  const [traces, setTraces] = useState<TraceItem[]>([]);
  const [playerCoord, setPlayerCoord] = useState({ cx: 0, cy: 0, tx: 7, ty: 9 });
  const [inspectInfo, setInspectInfo] = useState<TileInspectInfo | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);

  // 通用运行态（供 Agent 生成的实体、机制与动态面板读写）
  const [flags, setFlags] = useState<Record<string, boolean>>({});
  const [inventory, setInventory] = useState<ItemDef[]>([]);
  const [clues, setClues] = useState<ClueDef[]>([]);
  const [unlockedMechanics, setUnlockedMechanics] = useState<MechanicId[]>([]);
  const [unlockedPanels, setUnlockedPanels] = useState<DynamicPanelId[]>([]);
  const [newlyMountedPanel, setNewlyMountedPanel] = useState<DynamicPanelId | null>(null);
  const [compiledMechanics, setCompiledMechanics] = useState<Record<string, MechanicDef>>({});
  const [compiledPanels, setCompiledPanels] = useState<Record<string, UIPanelDef>>({});
  const [compiledEncounters, setCompiledEncounters] = useState<Record<string, EncounterDef>>({});
  const [customAssets, setCustomAssets] = useState<Record<string, CustomAssetDef>>({});
  const [gaugeValues, setGaugeValues] = useState<Record<string, number>>({});
  const [customState, setCustomState] = useState<Record<string, Record<string, unknown>>>({});
  const [combatModifiers, setCombatModifiers] = useState<CombatRuleModifiers | null>(null);
  const [departedEntityIds, setDepartedEntityIds] = useState<string[]>([]);
  const [castRelocations, setCastRelocations] = useState<CastRelocation[]>([]);
  const [dynamicQuests, setDynamicQuests] = useState<QuestStep[]>([]);
  const [discoveredQuestIds, setDiscoveredQuestIds] = useState<string[]>([]);
  const [questProvenance, setQuestProvenance] = useState<Record<string, QuestProvenanceRecord>>({});
  const [questToasts, setQuestToasts] = useState<QuestDiscoveryToastItem[]>([]);
  const [titleCard, setTitleCard] = useState<TitleCardState | null>(null);
  const [serverPriorityTargets, setServerPriorityTargets] = useState<[number, number][]>([]);
  const [customGrowthPrompt, setCustomGrowthPrompt] = useState("");
  const [agentBusy, setAgentBusy] = useState(false);
  const [generatingChunkKeys, setGeneratingChunkKeys] = useState<string[]>([]);
  const [overworldCombatSnap, setOverworldCombatSnap] = useState<OverworldCombatSnapshot | null>(null);
  const [activeBattle, setActiveBattle] = useState<ActiveBattleState | null>(null);
  const [llmError, setLlmError] = useState<LlmErrorNotice | null>(null);
  const [llmErrorDismissed, setLlmErrorDismissed] = useState(false);

  const noPrefetchRef = useRef<boolean>(isNoPrefetchEnabled());
  const discoveredQuestIdsRef = useRef<Set<string>>(new Set());
  const dialogueSessionSeqRef = useRef(0);
  const triggeredDialogueNodesRef = useRef<Set<string>>(new Set());
  const bootHealthyRef = useRef(false);
  const stgDebugSnapshotRef = useRef<Record<string, unknown> | null>(null);
  const latestRepoSnapshotRef = useRef<{ snapshot: unknown; flushed: boolean } | null>(null);
  const staleRestoreGuardRef = useRef<{ preservedHeadCommit: string; staleRestoredHead: string | null } | null>(null);
  const freeDialogueAbortRef = useRef<{ sessionId: number; controller: AbortController } | null>(null);
  const [useDefaultHudOverride, setUseDefaultHudOverride] = useState(false);
  const [useDefaultCombatHud, setUseDefaultCombatHud] = useState(false);
  const [uiRenderTick, setUiRenderTick] = useState(0);

  // 实体交互宿主状态（仅在 Agent 生成实体后触发）
  const [activeDialogue, setActiveDialogue] = useState<{
    sessionId: number;
    entity: WorldEntity;
    chunk: ChunkData;
    nodeIndex: number;
    phase: "speech" | "choices";
    pendingDivider?: string;
    replyText?: string;
    replySpeaker?: string;
    replySpeakerTitle?: string;
    replyRole?: "player" | "npc" | "narration";
    pendingNextNode?: number;
    pendingReturnToChoices?: boolean;
    freeHistory?: { role: "player" | "npc"; text: string }[];
    pendingDepartures?: PendingDeparture[];
  } | null>(null);
  const [dialogueLog, setDialogueLog] = useState<DialogueTurn[]>([]);
  const [showDialogueHistory, setShowDialogueHistory] = useState(false);
  const [freeInputText, setFreeInputText] = useState("");
  const [freeInputBusy, setFreeInputBusy] = useState(false);

  const [drawer, setDrawer] = useState<DrawerTab>(null);
  const [journalTab, setJournalTab] = useState<JournalTab>("story");
  const [pinnedQuestId, setPinnedQuestId] = useState<string | null>(null);
  const [mapExpanded, setMapExpanded] = useState(false);
  const [showDebugHud, setShowDebugHud] = useState(false);
  const [showTitleConfig, setShowTitleConfig] = useState(false);
  const [repoFiles, setRepoFiles] = useState<string[]>([]);
  const [viewingFile, setViewingFile] = useState<{ path: string; content: string } | null>(null);

  const [llmCfg, setLlmCfg] = useState<{ hasKey: boolean; baseUrl: string; model: string; apiMode: "chat" | "responses" | "google" }>({
    hasKey: false, baseUrl: "https://api.deepseek.com", model: "deepseek-chat", apiMode: "chat",
  });
  const [selectedPresetId, setSelectedPresetId] = useState<string>("deepseek");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [showAdvancedLlm, setShowAdvancedLlm] = useState(false);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [showKeyGuide, setShowKeyGuide] = useState(true);
  const [llmTestState, setLlmTestState] = useState<{ status: "idle" | "testing" | "ok" | "err"; message?: string }>({ status: "idle" });
  const [titleError, setTitleError] = useState<string | null>(null);

  const rendezvousQuests: QuestStepWithProvenance[] = castRelocations
    .filter((r) => r.status !== "met")
    .map((r) => ({
      ...relocationToQuestStep(r, regions),
      sourceNpcName: r.name,
      discoveredVia: "rendezvous" as const,
    }));
  const departedEntitySet = new Set(departedEntityIds);
  // 任务流：序章自动续接 + 主线断档时自动显现下一步 / 指向发放人（见 shared/world/questFlow.ts）
  const questFlow = computeQuestFlow({
    story,
    flags,
    discovered: new Set(discoveredQuestIds),
    chunks,
    isEntityVisible: (ent) => isEntityLive(ent, flags, departedEntitySet),
    openingReady: hasAgentOriginEntities(chunks["0,0"]),
    playerChunk: [playerCoord.cx, playerCoord.cy],
  });
  const effectiveDiscoveredQuestIds = questFlow.guideSteps.length > 0
    ? [...discoveredQuestIds, ...questFlow.guideSteps.map((g) => g.id)]
    : discoveredQuestIds;
  const enrichedStoryQuests: QuestStepWithProvenance[] = applyQuestProvenance(story?.questChain ?? [], questProvenance);
  const enrichedDynamicQuests: QuestStepWithProvenance[] = applyQuestProvenance(dynamicQuests, questProvenance);
  const combinedDynamicQuests = mergeQuestSteps(
    questFlow.guideSteps,
    mergeQuestSteps(mergeQuestSteps(enrichedDynamicQuests, rendezvousQuests), SEED_PROLOGUE_QUESTS),
  );
  const allQuestSteps = mergeQuestSteps(enrichedStoryQuests, combinedDynamicQuests);
  const rawActiveVisibleQuests = partitionVisibleQuests(allQuestSteps, flags, effectiveDiscoveredQuestIds).active;
  const activeVisibleQuests = dedupeOverlappingRendezvousQuests(
    rawActiveVisibleQuests,
    chunks,
    regions,
    flags,
    departedEntitySet,
  );
  const navigableActiveQuests = activeVisibleQuests.filter((q) =>
    isQuestTargetNavigable(resolveQuestTarget(q, chunks, regions, flags, departedEntitySet)),
  );
  const pendingMainQuests = activeVisibleQuests.filter((q) =>
    !navigableActiveQuests.includes(q) && (q.track ?? "main") === "main" && !isRendezvousQuest(q),
  );
  const activeQuestStep = pickHudQuestStep(navigableActiveQuests, pendingMainQuests, pinnedQuestId);
  const resolvedActiveTarget = activeQuestStep
    ? resolveQuestTarget(activeQuestStep, chunks, regions, flags, departedEntitySet)
    : null;

  function pushQuestDiscoveryToast(step: QuestStepWithProvenance, sourceNpcName?: string) {
    const item: QuestDiscoveryToastItem = {
      key: `${step.id}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
      questId: step.id,
      category: formatQuestCategoryLabel(step),
      title: step.title,
      sourceNpcName: sourceNpcName ?? step.sourceNpcName,
    };
    setQuestToasts((prev) => [...prev.slice(-2), item]);
    setTimeout(() => {
      setQuestToasts((prev) => prev.filter((t) => t.key !== item.key));
    }, 4800);
  }

  /** B-2 / B-3：记录 NPC 触发的任务发现，首次发现时弹出 BotW 风格横幅并在未追踪任何任务时自动置顶追踪 */
  function registerDiscoveredQuest(
    questId: string,
    opts?: {
      step?: QuestStepWithProvenance;
      sourceNpcId?: string;
      sourceNpcName?: string;
      via?: "npc_dialogue" | "rendezvous";
      silent?: boolean;
    },
  ) {
    if (!questId) return;
    if (opts?.sourceNpcId || opts?.sourceNpcName || opts?.via) {
      setQuestProvenance((prev) => ({
        ...prev,
        [questId]: {
          sourceNpcId: opts.sourceNpcId ?? prev[questId]?.sourceNpcId,
          sourceNpcName: opts.sourceNpcName ?? prev[questId]?.sourceNpcName,
          discoveredVia: opts.via ?? prev[questId]?.discoveredVia ?? "npc_dialogue",
        },
      }));
    }
    const alreadyKnown = discoveredQuestIdsRef.current.has(questId);
    if (!alreadyKnown) {
      discoveredQuestIdsRef.current.add(questId);
      setDiscoveredQuestIds((prev) => (prev.includes(questId) ? prev : [...prev, questId]));
      const stepObj = opts?.step ?? allQuestSteps.find((q) => q.id === questId);
      if (!opts?.silent && stepObj) {
        pushQuestDiscoveryToast(
          { ...stepObj, sourceNpcName: opts?.sourceNpcName ?? stepObj.sourceNpcName, discoveredVia: opts?.via ?? stepObj.discoveredVia },
          opts?.sourceNpcName ?? stepObj.sourceNpcName,
        );
      }
      // 若当前没有活跃追踪的任务，自动追踪这条新发现的任务（B-3）
      const curTracked = snapshotSourceRef.current.activeQuestStep;
      if (!curTracked) {
        setPinnedQuestId(questId);
      }
    }
  }

  function handlePinQuest(questId: string) {
    setPinnedQuestId(questId);
    const step = allQuestSteps.find((q) => q.id === questId);
    if (!step) return;
    const resolved = resolveQuestTarget(step, chunks, regions, flags, new Set(departedEntityIds));
    postPlayerEvent({
      type: "quest_tracked",
      importance: "low",
      summary: `切换追踪任务「${step.title}」→ (${resolved.chunk[0]},${resolved.chunk[1]}) ${resolved.displayTargetName}`,
      payload: {
        questId: step.id,
        title: step.title,
        targetRegion: step.targetRegion,
        targetChunk: resolved.chunk,
      },
    });
  }

  function handleUntrackQuest() {
    setPinnedQuestId(UNTRACKED_QUEST_ID);
  }

  function persistRepoSnapshot(snapshot: unknown) {
    if (!snapshot) return;
    const entry = { snapshot, flushed: false };
    latestRepoSnapshotRef.current = entry;
    void saveRepoSnapshotToIDB(snapshot).then((ok) => {
      if (ok && latestRepoSnapshotRef.current === entry) {
        entry.flushed = true;
      }
    });
  }

  function abortInFlightFreeDialogue() {
    const active = freeDialogueAbortRef.current;
    if (active) {
      freeDialogueAbortRef.current = null;
      active.controller.abort();
    }
    setFreeInputBusy(false);
  }

  function syncHeadAndDisarmStaleGuard(nextHead: string | undefined) {
    if (!nextHead) return;
    if (staleRestoreGuardRef.current && nextHead !== staleRestoreGuardRef.current.staleRestoredHead) {
      staleRestoreGuardRef.current = null;
    }
    setHead(nextHead);
  }

  function syncCustomAssets(nextAssets: Record<string, CustomAssetDef> | undefined, engine: GameCanvasEngine | null = engineRef.current) {
    if (!nextAssets) return;
    setCustomAssets(nextAssets);
    engine?.setCustomAssets(nextAssets);
  }

  function applyRuntimeOverlay(
    overlay: RuntimeWorldOverlay | undefined,
    engine: GameCanvasEngine | null = engineRef.current,
    opts?: { silentToasts?: boolean; fallbackSourceNpc?: { id?: string; name?: string } },
  ) {
    if (!overlay) return;
    const dep = Array.isArray(overlay.departedEntityIds) ? overlay.departedEntityIds : [];
    setDepartedEntityIds((prev) => Array.from(new Set([...prev, ...dep])));
    if (engine) {
      for (const id of dep) engine.departedEntityIds.add(id);
    }
    if (Array.isArray(overlay.castRelocations)) {
      setCastRelocations(overlay.castRelocations);
      for (const r of overlay.castRelocations) {
        if (r.status !== "met") {
          const rStep: QuestStepWithProvenance = {
            ...relocationToQuestStep(r, snapshotSourceRef.current.regions),
            sourceNpcName: r.name,
            discoveredVia: "rendezvous",
          };
          registerDiscoveredQuest(rStep.id, {
            step: rStep,
            sourceNpcName: r.name,
            via: "rendezvous",
            silent: opts?.silentToasts,
          });
        }
      }
    }
    if (Array.isArray(overlay.dynamicQuests)) {
      setDynamicQuests((prev) => mergeQuestSteps(prev, overlay.dynamicQuests));
      for (const dq of overlay.dynamicQuests) {
        registerDiscoveredQuest(dq.id, {
          step: dq,
          sourceNpcId: dq.sourceNpcId ?? opts?.fallbackSourceNpc?.id,
          sourceNpcName: dq.sourceNpcName ?? opts?.fallbackSourceNpc?.name,
          via: dq.discoveredVia ?? "npc_dialogue",
          silent: opts?.silentToasts,
        });
      }
    }
    if (Array.isArray(overlay.discoveredQuestIds)) {
      for (const qid of overlay.discoveredQuestIds) {
        if (!discoveredQuestIdsRef.current.has(qid)) {
          registerDiscoveredQuest(qid, {
            sourceNpcId: opts?.fallbackSourceNpc?.id,
            sourceNpcName: opts?.fallbackSourceNpc?.name,
            via: "npc_dialogue",
            silent: opts?.silentToasts,
          });
        }
      }
    }
    if (overlay.pinnedQuestId !== undefined && overlay.pinnedQuestId !== null && !snapshotSourceRef.current.pinnedQuestId) {
      setPinnedQuestId(overlay.pinnedQuestId);
    }
    if (overlay.llmError !== undefined) {
      setLlmError(overlay.llmError);
      if (overlay.llmError) setLlmErrorDismissed(false);
    }
    if (Array.isArray(overlay.priorityTargets)) setServerPriorityTargets(overlay.priorityTargets);
    if (overlay.customState && typeof overlay.customState === "object") {
      if (JSON.stringify(overlay.customState) !== JSON.stringify(snapshotSourceRef.current.customState)) {
        setCustomState(overlay.customState);
        setUiRenderTick((t) => t + 1);
      }
    }
    if (overlay.combatModifiers !== undefined) {
      const nextMods = overlay.combatModifiers ?? null;
      if (JSON.stringify(nextMods) !== JSON.stringify(snapshotSourceRef.current.combatModifiers)) {
        setCombatModifiers(nextMods);
        engine?.setRuleModifiers(nextMods);
      }
    }
  }

  // 最新玩家完整快照引用（供事件上报、遥测、SSE 回调与页面关闭前同步落盘读取最新值）
  const snapshotSourceRef = useRef({
    inTitle,
    selectedGameId,
    character,
    head,
    playerCoord,
    chunks,
    regions,
    flags,
    inventory,
    clues,
    gaugeValues,
    customState,
    combatModifiers,
    story,
    compiledMechanics,
    compiledPanels,
    overworldCombatSnap,
    unlockedMechanics,
    unlockedPanels,
    dialogueLog,
    discoveredQuestIds,
    questProvenance,
    pinnedQuestId,
    activeVisibleQuests,
    activeQuestStep,
    resolvedActiveTarget,
    activeDialogue,
    departedEntityIds,
    castRelocations,
    dynamicQuests,
    drawer,
    journalTab,
    mapExpanded,
    showDialogueHistory,
    activeBattle,
    llmError,
    compiledEncounters,
  });
  snapshotSourceRef.current = {
    inTitle,
    selectedGameId,
    character,
    head,
    playerCoord,
    chunks,
    regions,
    flags,
    inventory,
    clues,
    gaugeValues,
    customState,
    combatModifiers,
    story,
    compiledMechanics,
    compiledPanels,
    overworldCombatSnap,
    unlockedMechanics,
    unlockedPanels,
    dialogueLog,
    discoveredQuestIds,
    questProvenance,
    pinnedQuestId,
    activeVisibleQuests,
    activeQuestStep,
    resolvedActiveTarget,
    activeDialogue,
    departedEntityIds,
    castRelocations,
    dynamicQuests,
    drawer,
    journalTab,
    mapExpanded,
    showDialogueHistory,
    activeBattle,
    llmError,
    compiledEncounters,
  };

  function buildPlayerSnapshot(overrides?: { cx?: number; cy?: number; tx?: number; ty?: number; extraFlags?: string[] }): PlayerSnapshot {
    const s = snapshotSourceRef.current;
    const eng = engineRef.current;
    const cx = overrides?.cx ?? s.playerCoord.cx;
    const cy = overrides?.cy ?? s.playerCoord.cy;
    const tx = overrides?.tx ?? s.playerCoord.tx;
    const ty = overrides?.ty ?? s.playerCoord.ty;
    const lx = ((tx % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const ly = ((ty % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const ch = s.chunks[chunkKey(cx, cy)];
    const reg = s.regions?.regions.find((r) => r.id === ch?.region);
    const mergedFlags = Array.from(new Set([
      ...Object.keys(s.flags).filter((k) => s.flags[k]),
      ...(overrides?.extraFlags ?? []),
    ]));
    const flagSet = new Set(mergedFlags);
    const depSet = new Set(s.departedEntityIds);
    const nearbyEntities = (ch?.entities ?? [])
      .filter((e) => !depSet.has(e.id) && !(e.disappearIfFlag && flagSet.has(e.disappearIfFlag)) && !(e.appearIfFlag && !flagSet.has(e.appearIfFlag)))
      .map((e) => ({
        id: e.id,
        name: e.name,
        kind: e.kind,
        x: e.x,
        y: e.y,
        done: Boolean(e.completedIfFlag && flagSet.has(e.completedIfFlag)),
      }));
    return {
      character: s.character,
      position: { cx, cy, tx, ty, lx, ly, dir: eng?.dir ?? "down" },
      currentRegionId: ch?.region ?? reg?.id,
      currentRegionName: reg?.name,
      currentChunkTitle: ch?.title,
      nearbyEntities,
      activeQuestId: s.activeQuestStep?.id ?? null,
      activeQuestTitle: s.activeQuestStep?.title ?? null,
      discoveredQuestIds: s.discoveredQuestIds.slice(),
      pinnedQuestId: s.pinnedQuestId === UNTRACKED_QUEST_ID ? null : s.pinnedQuestId,
      flags: mergedFlags,
      inventory: s.inventory.map((it) => ({ id: it.id, name: it.name, kind: it.kind, desc: it.desc })),
      clues: s.clues.map((c) => ({ id: c.id, title: c.title, region: c.region, summary: c.summary })),
      gauges: { ...s.gaugeValues },
      customState: s.customState,
      ...(s.combatModifiers ? { combatModifiers: s.combatModifiers } : {}),
      unlockedMechanics: s.unlockedMechanics.slice(),
      unlockedPanels: s.unlockedPanels.slice(),
      inDialogueWith: s.activeDialogue
        ? { entityId: s.activeDialogue.entity.id, name: s.activeDialogue.entity.name, nodeIndex: s.activeDialogue.nodeIndex }
        : null,
      exploredChunks: Object.keys(s.chunks),
      updatedAt: Date.now(),
    };
  }

  function postPlayerEvent(opts: {
    type?: WorldEventType;
    summary?: string;
    importance?: "low" | "normal" | "high";
    cx?: number;
    cy?: number;
    tx?: number;
    ty?: number;
    entityId?: string;
    entityName?: string;
    effects?: WorldEffect[];
    payload?: Record<string, unknown>;
    extraFlags?: string[];
  }) {
    const snap = buildPlayerSnapshot({
      cx: opts.cx,
      cy: opts.cy,
      tx: opts.tx,
      ty: opts.ty,
      extraFlags: opts.extraFlags,
    });
    void fetch("/api/player/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: opts.type,
        summary: opts.summary,
        importance: opts.importance ?? "normal",
        cx: snap.position.cx,
        cy: snap.position.cy,
        entityId: opts.entityId,
        entityName: opts.entityName,
        effects: opts.effects,
        payload: opts.payload,
        snapshot: snap,
      }),
    })
      .then((r) => r.json())
      .then((res) => {
        if (res?.runtimeOverlay) applyRuntimeOverlay(res.runtimeOverlay);
        if (res?.customState && typeof res.customState === "object") {
          if (JSON.stringify(res.customState) !== JSON.stringify(snapshotSourceRef.current.customState)) {
            setCustomState(res.customState);
            setUiRenderTick((t) => t + 1);
          }
        }
        if (res?.combatModifiers !== undefined) {
          const nextMods = res.combatModifiers ?? null;
          if (JSON.stringify(nextMods) !== JSON.stringify(snapshotSourceRef.current.combatModifiers)) {
            setCombatModifiers(nextMods);
            engineRef.current?.setRuleModifiers(nextMods);
          }
        }
        if (Array.isArray(res?.hookPatches)) {
          for (const hp of res.hookPatches) {
            if (!hp || typeof hp !== "object") continue;
            const patchObj = ("patch" in hp ? (hp as { patch?: MechanicPatchResult }).patch : hp) as MechanicPatchResult | undefined;
            const mechNs = "mechanicId" in hp && typeof (hp as { mechanicId?: unknown }).mechanicId === "string"
              ? (hp as { mechanicId: string }).mechanicId
              : undefined;
            if (patchObj) {
              applyMechanicPatch(patchObj, { namespaceId: mechNs, sourceLabel: `机制钩子 (${mechNs ?? "hook"})` });
            }
          }
        }
      })
      .catch(() => {});
  }

  useEffect(() => {
    engineRef.current?.setRuleModifiers(combatModifiers);
  }, [combatModifiers]);

  function applyMechanicPatch(
    patch: MechanicPatchResult | undefined,
    opts?: {
      namespaceId?: string;
      sourceLabel?: string;
      customState?: Record<string, Record<string, unknown>>;
      combatModifiers?: CombatRuleModifiers | null;
      runtimeOverlay?: RuntimeWorldOverlay;
    },
  ) {
    if (opts?.customState && typeof opts.customState === "object") {
      setCustomState(opts.customState);
    } else if (patch?.state && opts?.namespaceId) {
      const ns = opts.namespaceId;
      const mergedPatchState = patch.state;
      setCustomState((prev) => ({
        ...prev,
        [ns]: { ...(prev[ns] ?? {}), ...mergedPatchState },
      }));
    }
    if (opts?.combatModifiers !== undefined) {
      const nextMods = opts.combatModifiers ?? null;
      setCombatModifiers(nextMods);
      engineRef.current?.setRuleModifiers(nextMods);
    } else if (patch?.combatModifiers !== undefined) {
      const nextMods = patch.combatModifiers ?? null;
      setCombatModifiers(nextMods);
      engineRef.current?.setRuleModifiers(nextMods);
    }
    if (patch?.gaugeDelta || patch?.gaugeSet) {
      const gaugeDefs = new Map<string, { min?: number; max?: number; initial?: number }>();
      for (const m of Object.values(snapshotSourceRef.current.compiledMechanics)) {
        for (const g of m.gauges ?? []) gaugeDefs.set(g.id, g);
      }
      setGaugeValues((prev) => {
        const next = { ...prev };
        if (patch.gaugeDelta) {
          for (const [gid, delta] of Object.entries(patch.gaugeDelta)) {
            if (typeof delta !== "number" || !Number.isFinite(delta)) continue;
            const def = gaugeDefs.get(gid);
            const lo = def?.min ?? Number.NEGATIVE_INFINITY;
            const hi = def?.max ?? Number.POSITIVE_INFINITY;
            const cur = next[gid] ?? def?.initial ?? 0;
            next[gid] = Math.max(lo, Math.min(hi, cur + delta));
          }
        }
        if (patch.gaugeSet) {
          for (const [gid, val] of Object.entries(patch.gaugeSet)) {
            if (typeof val !== "number" || !Number.isFinite(val)) continue;
            const def = gaugeDefs.get(gid);
            const lo = def?.min ?? Number.NEGATIVE_INFINITY;
            const hi = def?.max ?? Number.POSITIVE_INFINITY;
            next[gid] = Math.max(lo, Math.min(hi, val));
          }
        }
        return next;
      });
    }
    if (patch?.giveItems && patch.giveItems.length > 0) {
      const toGive = patch.giveItems;
      setInventory((prev) => {
        const next = [...prev];
        for (const it of toGive) {
          if (!next.some((x) => x.id === it.id)) next.push(it);
        }
        return next;
      });
    }
    if (patch?.consumeItemIds && patch.consumeItemIds.length > 0) {
      const dropSet = new Set(patch.consumeItemIds);
      setInventory((prev) => prev.filter((it) => !dropSet.has(it.id)));
    }
    if (patch?.addClues && patch.addClues.length > 0) {
      const toAdd = patch.addClues;
      setClues((prev) => {
        const next = [...prev];
        for (const cl of toAdd) {
          if (!next.some((x) => x.id === cl.id)) next.push(cl);
        }
        return next;
      });
    }
    const collectedFlags: string[] = [];
    if (patch?.effects && patch.effects.length > 0) {
      executeWorldEffects(patch.effects, { sourceLabel: opts?.sourceLabel ?? "Agent 规则执行" }, collectedFlags);
    }
    if (patch?.flags || collectedFlags.length > 0) {
      setFlags((prev) => {
        const next = { ...prev };
        if (patch?.flags) {
          for (const [k, v] of Object.entries(patch.flags)) {
            if (v) next[k] = true;
            else delete next[k];
          }
        }
        for (const f of collectedFlags) next[f] = true;
        return next;
      });
    }
    if (opts?.runtimeOverlay) {
      applyRuntimeOverlay(opts.runtimeOverlay, engineRef.current);
    }
    if (patch?.banner) showBanner(patch.banner);
    else if (patch?.logMessage) showBanner(patch.logMessage);
    setUiRenderTick((t) => t + 1);
  }

  function buildAgentUIContext(extra?: Record<string, unknown>): Record<string, unknown> {
    const s = snapshotSourceRef.current;
    const snap = buildPlayerSnapshot();
    const curCh = s.chunks[chunkKey(s.playerCoord.cx, s.playerCoord.cy)];
    const curReg = s.regions?.regions.find((r) => r.id === curCh?.region);
    const combat = s.overworldCombatSnap;
    const dlg = s.activeDialogue;
    return {
      player: {
        character: s.character,
        cx: s.playerCoord.cx,
        cy: s.playerCoord.cy,
        tx: s.playerCoord.tx,
        ty: s.playerCoord.ty,
        hp: combat?.hp,
        maxHp: combat?.maxHp,
        spirit: combat?.spirit,
        maxSpirit: combat?.maxSpirit,
        regionId: curCh?.region ?? curReg?.id,
        regionName: curReg?.name,
        chunkTitle: curCh?.title,
      },
      flags: s.flags,
      gauges: s.gaugeValues,
      inventory: s.inventory,
      clues: s.clues,
      allCustomState: s.customState,
      combatModifiers: s.combatModifiers ?? undefined,
      world: {
        regions: s.regions?.regions.map((r) => ({
          id: r.id,
          name: r.name,
          biome: r.biome,
          center: r.center,
          radius: r.radius,
        })),
        chunks: Object.values(s.chunks).map((c) => ({
          cx: c.cx,
          cy: c.cy,
          biome: c.biome,
          region: c.region,
          title: c.title,
          entityCount: c.entities?.length ?? 0,
          explored: true,
        })),
        activeQuests: s.activeVisibleQuests.map((q) => ({
          id: q.id,
          title: q.title,
          description: q.description,
          targetChunk: q.targetChunk,
          targetName: q.targetName,
          completeFlag: q.completeFlag,
          hint: q.hint,
          completed: Boolean(s.flags[q.completeFlag]),
        })),
        nearbyEntities: snap.nearbyEntities,
        mechanics: Object.values(s.compiledMechanics).map((m) => ({
          id: m.id,
          title: m.title,
          gauges: m.gauges,
          actions: (m.actions ?? []).map((a) => ({ id: a.id, name: a.name, desc: a.desc })),
        })),
        storyTitle: s.story?.title,
        storyPremise: s.story?.premise,
        dialogue: dlg
          ? {
              entityId: dlg.entity.id,
              speaker: dlg.replySpeaker ?? dlg.entity.name,
              title: dlg.replySpeakerTitle ?? dlg.entity.title,
              text: dlg.replyText ?? dlg.entity.dialogue[dlg.nodeIndex]?.text ?? "",
              nodeIndex: dlg.nodeIndex,
            }
          : null,
        combat: combat
          ? {
              activeEnemies: combat.activeEnemyCount,
              bossActive: Boolean(s.activeBattle),
              hp: combat.hp,
              maxHp: combat.maxHp,
              spirit: combat.spirit,
              maxSpirit: combat.maxSpirit,
            }
          : null,
      },
      now: Date.now(),
      ...(extra ?? {}),
    };
  }

  function handleAgentUIPatch(res: AgentUIPatchPayload) {
    const panelDef = snapshotSourceRef.current.compiledPanels[res.panelId];
    applyMechanicPatch(res.patch, {
      namespaceId: panelDef?.mechanicId ?? res.panelId,
      sourceLabel: `Agent 界面交互 (${res.panelId})`,
      customState: res.customState,
      combatModifiers: res.combatModifiers,
      runtimeOverlay: res.runtimeOverlay,
    });
  }

  useEffect(() => {
    if (!inTitle) {
      postPlayerEvent({});
    }
  }, [flags, inventory, clues, gaugeValues, unlockedMechanics, unlockedPanels, inTitle]);

  useEffect(() => {
    if (engineRef.current) engineRef.current.flags = flags;
  }, [flags]);

  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    const directorReady = isClientDirectorInitReady(regions, story, chunks);
    eng.prefetchEnabled = directorReady && !noPrefetchRef.current;
    eng.priorityTargetChunk = resolvedActiveTarget?.chunk ?? activeQuestStep?.targetChunk ?? null;
    eng.trackedTargetEntityId = resolvedActiveTarget?.entity?.id ?? null;
    eng.trackedTargetLabel = resolvedActiveTarget?.displayTargetName ?? null;
    if (activeQuestStep && resolvedActiveTarget) {
      if (resolvedActiveTarget.chunkLoaded) {
        eng.guideTarget = {
          wx: (resolvedActiveTarget.chunk[0] * CHUNK_SIZE + resolvedActiveTarget.tile[0] + 0.5) * 16,
          wy: (resolvedActiveTarget.chunk[1] * CHUNK_SIZE + resolvedActiveTarget.tile[1] + 0.5) * 16,
          label: activeQuestStep.title,
          main: (activeQuestStep.track ?? "main") === "main",
        };
      } else {
        // 目标尚未生成：指向离目标最近的已生成区块（前沿）的真实可通行出口边缘，玩家走过去就会触发生成
        const frontierPt = computeFrontierGuidePoint(resolvedActiveTarget.chunk, chunks, customAssets);
        eng.guideTarget = frontierPt
          ? {
              wx: frontierPt.wx,
              wy: frontierPt.wy,
              label: `${activeQuestStep.title}（前方生成中）`,
              main: (activeQuestStep.track ?? "main") === "main",
            }
          : null;
      }
    } else {
      eng.guideTarget = null;
    }

    // 汇总高优先级目标：当前追踪目标 → 已发现的主线目标 → 约定等待中的 NPC 目的地 → 服务端调度目标
    const targets: [number, number][] = [];
    const seen = new Set<string>();
    const pushTarget = (tc?: [number, number]) => {
      if (!tc || tc.length !== 2) return;
      const k = `${tc[0]},${tc[1]}`;
      if (seen.has(k)) return;
      seen.add(k);
      targets.push(tc);
    };
    if (resolvedActiveTarget) pushTarget(resolvedActiveTarget.chunk);
    else if (activeQuestStep) pushTarget(activeQuestStep.targetChunk);
    for (const q of activeVisibleQuests) {
      if (flags[q.completeFlag]) continue;
      if ((q.track ?? "main") === "main") pushTarget(q.targetChunk);
    }
    for (const rel of castRelocations) {
      if (rel.status === "pending") pushTarget(rel.targetChunk);
    }
    for (const st of serverPriorityTargets) pushTarget(st);

    eng.priorityTargetChunks = targets;
    if (!inTitle && directorReady && !noPrefetchRef.current) {
      eng.checkFrontierPrefetch();
    }
  }, [
    regions,
    story,
    chunks,
    activeQuestStep?.id,
    resolvedActiveTarget?.entity?.id,
    resolvedActiveTarget?.chunk?.[0],
    resolvedActiveTarget?.chunk?.[1],
    resolvedActiveTarget?.tile?.[0],
    resolvedActiveTarget?.tile?.[1],
    resolvedActiveTarget?.chunkLoaded,
    customAssets,
    activeVisibleQuests.length,
    castRelocations.length,
    serverPriorityTargets.length,
    flags,
    inTitle,
  ]);

  // 抵达型任务（autoCompleteOnEnter: true）：仅对已发现任务生效，踏入目标区块或目标区域自动达成
  useEffect(() => {
    if (inTitle) return;
    const curChunkObj = chunks[chunkKey(playerCoord.cx, playerCoord.cy)];
    if (!curChunkObj) return;
    const { active } = partitionVisibleQuests(allQuestSteps, flags, discoveredQuestIds);
    const newlyDone: QuestStep[] = [];
    for (const q of active) {
      if (!q.autoCompleteOnEnter || flags[q.completeFlag]) continue;
      const hitChunk = q.targetChunk[0] === playerCoord.cx && q.targetChunk[1] === playerCoord.cy;
      const hitRegion = Boolean(q.targetRegion && curChunkObj.region === q.targetRegion);
      if (hitChunk || hitRegion) newlyDone.push(q);
    }
    if (newlyDone.length === 0) return;
    const addedFlags = newlyDone.map((q) => q.completeFlag);
    setFlags((prev) => {
      const next = { ...prev };
      for (const f of addedFlags) next[f] = true;
      return next;
    });
    for (const q of newlyDone) {
      showBanner(`✦ 已抵达：${q.title}`);
      postPlayerEvent({
        type: "quest_completed",
        importance: "normal",
        cx: playerCoord.cx,
        cy: playerCoord.cy,
        extraFlags: addedFlags,
        summary: `抵达目标区域，自动完成步骤「${q.title}」`,
        payload: { questId: q.id, completeFlag: q.completeFlag },
      });
    }
  }, [playerCoord.cx, playerCoord.cy, chunks, allQuestSteps, flags, discoveredQuestIds, inTitle]);

  // 任务流续接：序章下一步 / 主线下一步（无人发放时）自动显现，玩家永远知道下一步去哪
  const autoDiscoverKey = questFlow.autoDiscover.join("|");
  useEffect(() => {
    if (inTitle || !autoDiscoverKey) return;
    for (const qid of questFlow.autoDiscover) {
      const step = allQuestSteps.find((q) => q.id === qid);
      registerDiscoveredQuest(qid, { step });
      if (step && (step.track ?? "main") === "main") {
        setPinnedQuestId(qid);
        postPlayerEvent({
          type: "quest_tracked",
          importance: "normal",
          summary: `主线自动续接到「${step.title}」→ (${step.targetChunk[0]},${step.targetChunk[1]})`,
          payload: { questId: step.id, title: step.title, targetRegion: step.targetRegion, targetChunk: step.targetChunk },
        });
      }
    }
  }, [autoDiscoverKey, inTitle]);

  // 主线指引首次出现（Director 已布置好会发放主线的人物）：置顶追踪并提示
  const seenGuideIdsRef = useRef<Set<string>>(new Set());
  const guideKey = questFlow.guideSteps.map((g) => g.id).join("|");
  useEffect(() => {
    if (inTitle) return;
    for (const g of questFlow.guideSteps) {
      if (seenGuideIdsRef.current.has(g.id)) continue;
      seenGuideIdsRef.current.add(g.id);
      setPinnedQuestId(g.id);
      pushQuestDiscoveryToast({ ...g }, undefined);
    }
  }, [guideKey, inTitle]);

  // 主线达成横幅
  const mainDoneRef = useRef<{ storyTitle: string; done: number } | null>(null);
  useEffect(() => {
    if (inTitle || !story) return;
    const prev = mainDoneRef.current;
    mainDoneRef.current = { storyTitle: story.title, done: questFlow.mainDone };
    if (!prev || prev.storyTitle !== story.title || questFlow.mainDone <= prev.done) return;
    const mains = (story.questChain ?? []).filter((q) => (q.track ?? "main") === "main");
    const justDone = mains.filter((q) => flags[q.completeFlag]).pop();
    if (justDone) showBanner(`✦ 主线达成：${justDone.title}（${questFlow.mainDone}/${questFlow.mainTotal}）`);
  }, [questFlow.mainDone, story?.title, inTitle]);

  // 章节标题卡 & 区域标题卡
  const lastChapterKeyRef = useRef<string | null>(null);
  const lastRegionKeyRef = useRef<string | null>(null);
  function showTitleCard(card: Omit<TitleCardState, "key">, ms: number) {
    const key = `${card.kind}:${card.title}:${Date.now()}`;
    setTitleCard({ ...card, key });
    setTimeout(() => setTitleCard((cur) => (cur?.key === key ? null : cur)), ms);
  }
  useEffect(() => {
    if (inTitle || !story || questFlow.chapterIndex === null) return;
    const key = `${story.title}#${questFlow.chapterIndex}`;
    if (lastChapterKeyRef.current === key) return;
    lastChapterKeyRef.current = key;
    const ch = story.chapters[questFlow.chapterIndex];
    if (!ch) return;
    showTitleCard({ kind: "chapter", kicker: story.title, title: ch.title, sub: ch.summary }, 6500);
  }, [inTitle, story?.title, questFlow.chapterIndex]);
  const curRegionKey = chunks[chunkKey(playerCoord.cx, playerCoord.cy)]?.region ?? null;
  useEffect(() => {
    if (inTitle || !curRegionKey) return;
    const prev = lastRegionKeyRef.current;
    lastRegionKeyRef.current = curRegionKey;
    if (prev === null || prev === curRegionKey) return;
    if (titleCard?.kind === "chapter") return;
    const reg = regions?.regions.find((r) => r.id === curRegionKey);
    const ch = chunks[chunkKey(playerCoord.cx, playerCoord.cy)];
    showTitleCard({ kind: "region", title: reg?.name ?? ch?.title ?? "", sub: reg?.description }, 3600);
  }, [curRegionKey, inTitle]);

  // PT-2 / PT-4：打开标题页、对话、大地图、抽屉或 Boss STG 时冻结主画布移动与战斗输入
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    const modalOpen = Boolean(inTitle || activeDialogue || mapExpanded || drawer || activeBattle);
    eng.setInputBlocked(modalOpen);
    eng.setPaused(modalOpen);
  }, [inTitle, activeDialogue, mapExpanded, drawer, activeBattle]);

  // PT-1：暴露严格只读的 window.__GENSOKYO_DEBUG__ 检查器（零作弊/传送/修改器）
  useEffect(() => {
    if (typeof window === "undefined") return;
    Object.defineProperty(window, "__GENSOKYO_DEBUG__", {
      configurable: true,
      enumerable: true,
      get: () => {
        const s = snapshotSourceRef.current;
        const eng = engineRef.current;
        const curCh = s.chunks[chunkKey(s.playerCoord.cx, s.playerCoord.cy)];
        const depSet = new Set(s.departedEntityIds);
        const visibleEntities = (curCh?.entities ?? [])
          .filter((e) => isEntityLive(e, s.flags, depSet))
          .map((e) => ({
            id: e.id,
            name: e.name,
            kind: e.kind,
            x: e.x,
            y: e.y,
            done: Boolean(e.completedIfFlag && s.flags[e.completedIfFlag]),
            encounterId: e.encounterId ?? null,
          }));
        const canvasDebug = eng?.getDebugSnapshot(performance.now()) ?? null;
        const overworldCombat = canvasDebug?.overworldCombat ?? null;
        return Object.freeze({
          inTitle: s.inTitle,
          player: Object.freeze({
            cx: s.playerCoord.cx,
            cy: s.playerCoord.cy,
            tx: s.playerCoord.tx,
            ty: s.playerCoord.ty,
            wx: eng?.wx ?? s.playerCoord.tx * 16,
            wy: eng?.wy ?? s.playerCoord.ty * 16,
            dir: eng?.dir ?? "down",
            character: s.character,
          }),
          loadedChunks: Object.freeze(Object.keys(s.chunks)),
          visibleEntities: Object.freeze(visibleEntities),
          discoveredQuestIds: Object.freeze(s.discoveredQuestIds.slice()),
          activeQuests: Object.freeze(
            s.activeVisibleQuests.map((q) => ({
              id: q.id,
              title: q.title,
              track: q.track ?? "main",
              group: q.group ?? null,
              sourceNpcName: q.sourceNpcName ?? null,
              completeFlag: q.completeFlag,
              targetChunk: q.targetChunk,
            })),
          ),
          trackedQuest: s.activeQuestStep
            ? Object.freeze({
                id: s.activeQuestStep.id,
                title: s.activeQuestStep.title,
                sourceNpcName: s.activeQuestStep.sourceNpcName ?? null,
                targetChunk: s.resolvedActiveTarget?.chunk ?? s.activeQuestStep.targetChunk,
                targetName: s.resolvedActiveTarget?.displayTargetName ?? s.activeQuestStep.targetName,
                targetTile: s.resolvedActiveTarget?.tile ?? null,
                targetEntityId: s.resolvedActiveTarget?.entity?.id ?? null,
                targetLoaded: s.resolvedActiveTarget?.chunkLoaded ?? false,
              })
            : null,
          guideTarget: eng?.guideTarget ? Object.freeze({ ...eng.guideTarget }) : null,
          activeDialogue: s.activeDialogue
            ? Object.freeze({
                entityId: s.activeDialogue.entity.id,
                entityName: s.activeDialogue.entity.name,
                nodeIndex: s.activeDialogue.nodeIndex,
                phase: s.activeDialogue.phase,
              })
            : null,
          modalState: Object.freeze({
            drawer: s.drawer,
            journalTab: s.journalTab,
            mapExpanded: s.mapExpanded,
            showDialogueHistory: s.showDialogueHistory,
            inBattle: Boolean(s.activeBattle),
          }),
          overworldCombat,
          stgBattle: s.activeBattle
            ? Object.freeze({
                active: true,
                encounterId: s.activeBattle.encounter.id,
                bossName: s.activeBattle.encounter.bossName,
                ...(stgDebugSnapshotRef.current ?? {}),
              })
            : null,
          llmError: s.llmError ? Object.freeze({ ...s.llmError }) : null,
        });
      },
    });
    return () => {
      try {
        delete (window as unknown as Record<string, unknown>).__GENSOKYO_DEBUG__;
      } catch { /* ignore */ }
    };
  }, []);

  // 初始化画布引擎 + 恢复连接 + SSE
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new GameCanvasEngine(canvas);
    engineRef.current = engine;

    engine.onNeedChunk = (cx, cy) => {
      void requestChunkFromServer(cx, cy);
    };
    engine.onPlayerMoved = (cx, cy, wx, wy) => {
      const tx = Math.floor(wx / 16);
      const ty = Math.floor(wy / 16);
      setPlayerCoord((prev) => {
        if (prev.cx !== cx || prev.cy !== cy) {
          postPlayerEvent({
            type: "player_move_chunk",
            summary: `从 (${prev.cx},${prev.cy}) 走进区块 (${cx},${cy})`,
            cx,
            cy,
            tx,
            ty,
            payload: { fromChunk: [prev.cx, prev.cy], toChunk: [cx, cy] },
          });
        }
        return prev.cx === cx && prev.cy === cy && prev.tx === tx && prev.ty === ty ? prev : { cx, cy, tx, ty };
      });
    };
    engine.onInspectTile = (info) => setInspectInfo(info);
    engine.onInteractEntity = (entity, chunk) => {
      if (snapshotSourceRef.current.activeDialogue || snapshotSourceRef.current.activeBattle) return;
      abortInFlightFreeDialogue();
      postPlayerEvent({
        type: "player_interact",
        summary: `与「${entity.name}」(${entity.id}) 开始交互`,
        cx: chunk.cx,
        cy: chunk.cy,
        entityId: entity.id,
        entityName: entity.name,
        payload: { entityKind: entity.kind },
      });
      const snap = snapshotSourceRef.current;
      const startPhase = initialPhaseForNode(entity, 0, snap.flags, snap.inventory);
      const dividerLabel = `${chunk.title || "幻想乡"} · ${entity.name}`;
      dialogueSessionSeqRef.current += 1;
      triggeredDialogueNodesRef.current.clear();
      setFreeInputText("");
      setShowDialogueHistory(false);
      setActiveDialogue({
        sessionId: dialogueSessionSeqRef.current,
        entity,
        chunk,
        nodeIndex: 0,
        phase: startPhase,
        pendingDivider: dividerLabel,
      });
    };
    engine.onWatchdogAnomaly = (reason) => {
      showBanner(`⚠ 守护进程：${reason}`);
    };
    setOverworldCombatSnap(engine.combat.getSnapshot(performance.now()));
    engine.onCombatChange = (snap) => {
      setOverworldCombatSnap(snap);
    };
    engine.onEnemyDefeated = (entity, chunk) => {
      const defeatFlag = entity.combat?.defeatFlag ?? entity.completedIfFlag;
      const addedFlags: string[] = [];
      if (defeatFlag) {
        addedFlags.push(defeatFlag);
        setFlags((prev) => (prev[defeatFlag] ? prev : { ...prev, [defeatFlag]: true }));
      }
      const dropItem = entity.combat?.dropItem;
      if (dropItem) {
        setInventory((prev) => (prev.some((x) => x.id === dropItem.id) ? prev : [...prev, dropItem]));
        showBanner(`✦ 击退「${entity.name}」，获得「${dropItem.name}」`);
      } else {
        showBanner(`✦ 击退「${entity.name}」`);
      }
      postPlayerEvent({
        type: "combat_enemy_defeated",
        importance: "normal",
        cx: chunk.cx,
        cy: chunk.cy,
        entityId: entity.id,
        entityName: entity.name,
        extraFlags: addedFlags,
        summary: `在区块 (${chunk.cx},${chunk.cy}) 击退「${entity.name}」${dropItem ? `并拾获「${dropItem.name}」` : ""}`,
        payload: {
          defeatFlag: defeatFlag ?? null,
          dropItemId: dropItem?.id ?? null,
          dropItemName: dropItem?.name ?? null,
        },
      });
    };
    engine.onPlayerDowned = (info) => {
      showBanner(
        info.restoredToShrine
          ? "体力耗尽，八云紫的隙间将你安全送回博丽神社整备"
          : "体力耗尽，已退回附近安全点恢复状态",
      );
    };

    engine.start();

    let activeHeadForBoot = "init";
    const onBootError = () => {
      if (!bootHealthyRef.current) {
        markBootCrashed(activeHeadForBoot);
      }
    };
    window.addEventListener("error", onBootError);

    void (async () => {
      const [gRes, sRes] = await Promise.all([
        fetch("/api/games").then((r) => r.json()).catch(() => ({ games: [] })),
        fetch("/api/state").then((r) => r.json()).catch(() => null),
      ]);
      if (Array.isArray(gRes.games) && gRes.games.length) setGames(gRes.games);
      if (sRes) {
        activeHeadForBoot = typeof sRes.head === "string" ? sRes.head : "init";
        applyServerState(sRes, engine, "instant");
        const diskCp = (sRes.savedCheckpoint && typeof sRes.savedCheckpoint === "object")
          ? (sRes.savedCheckpoint as PlayerCheckpoint)
          : null;
        const localCp = loadCheckpointSync();
        if (diskCp && typeof diskCp.gameId === "string" && typeof diskCp.wx === "number" && typeof diskCp.wy === "number") {
          if (!localCp || (typeof diskCp.updatedAt === "number" && diskCp.updatedAt > (localCp.updatedAt ?? 0))) {
            saveCheckpointSync(diskCp);
            setSavedCheckpoint(diskCp);
          }
        } else if (localCp && !diskCp) {
          void fetch("/api/save/checkpoint", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ checkpoint: localCp }),
          }).catch(() => {});
        }
        const boot = checkAndArmBootSentinel(activeHeadForBoot);
        if (boot.crashLoopDetected) {
          showBanner("检测到上次启动异常崩溃，已自动安全回滚至 STABLE");
          void handleRollback(sRes.stable, "启动哨兵检测到连续启动崩溃");
        }
        // PT-5：首次洁净渲染后立即解除启动哨兵，避免正常快速刷新误判回滚
        requestAnimationFrame(() => {
          bootHealthyRef.current = true;
          markBootHealthy(activeHeadForBoot);
        });
      }
    })();

    const es = new EventSource("/api/events");
    es.addEventListener("trace", (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as TraceItem;
      setTraces((prev) => [...prev.slice(-199), ev]);
      if (ev.status === "err") {
        const fatal = detectFatalLlmNoticeFromText(`${ev.action} ${ev.detail}`);
        if (fatal) {
          setLlmError(fatal);
          setLlmErrorDismissed(false);
        }
      }
    });
    es.addEventListener("llm-error", (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as { error?: LlmErrorNotice; code?: number; message?: string; fatal?: boolean };
        const notice: LlmErrorNotice | null = data.error
          ?? (data.message ? { code: data.code, message: data.message, fatal: data.fatal ?? true } : null);
        setLlmError(notice);
        if (notice) setLlmErrorDismissed(false);
      } catch { /* ignore */ }
    });
    // 服务端每次提交后从 HEAD 增量重编译，并推送一份完整的世界：客户端只需与之对齐
    es.addEventListener("world", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as {
        compiled: {
          regions: RegionsData | null;
          story: StoryData | null;
          chunks: Record<string, ChunkData>;
          mechanics?: Record<string, MechanicDef>;
          panels?: Record<string, UIPanelDef>;
          assets?: Record<string, CustomAssetDef>;
          encounters?: Record<string, EncounterDef>;
        };
        runtimeOverlay?: RuntimeWorldOverlay;
        changed?: string[];
        commits?: CommitMeta[];
        head?: string;
        stable?: string;
        files?: string[];
        snapshot?: unknown;
      };
      const comp = data.compiled;
      const changed = new Set(data.changed ?? []);
      if (comp.assets) syncCustomAssets(comp.assets, engine);
      for (const [k, ch] of Object.entries(comp.chunks ?? {})) {
        const changedHere = changed.has(`map/chunks/c_${ch.cx}_${ch.cy}.chunk.ts`);
        if (!engine.chunks.has(k) || changedHere) {
          engine.mountChunk(ch, engine.chunks.has(k) ? "instant" : "ripple");
          void appendJournal("chunk_mount", { cx: ch.cx, cy: ch.cy, commit: data.head });
        }
      }
      setChunks(comp.chunks ?? {});
      setStory(comp.story);
      if (changed.has("map/regions.ts")) engine.clearFailedChunks();
      const directorReady = isClientDirectorInitReady(comp.regions, comp.story, comp.chunks ?? {});
      engine.prefetchEnabled = directorReady && !noPrefetchRef.current;
      setRegions(comp.regions);
      if (data.runtimeOverlay) applyRuntimeOverlay(data.runtimeOverlay, engine);
      setCompiledMechanics(comp.mechanics ?? {});
      setCompiledPanels(comp.panels ?? {});
      if (comp.encounters) setCompiledEncounters(comp.encounters);
      setUnlockedPanels((prev) => Array.from(new Set([...prev, ...Object.keys(comp.panels ?? {})])));
      // 玩家此前触发、正在后台生长的机制：一旦出现就解锁
      const pend = pendingMechanicUnlocksRef.current;
      const ready = [...pend].filter((id) => comp.mechanics?.[id]);
      if (ready.length) {
        ready.forEach((id) => pend.delete(id));
        setUnlockedMechanics((prev) => Array.from(new Set([...prev, ...ready])));
      }
      if (data.commits) setCommits(data.commits);
      if (data.head) syncHeadAndDisarmStaleGuard(data.head);
      if (data.stable) setStable(data.stable);
      if (data.files) setRepoFiles(data.files);
      if (data.snapshot) persistRepoSnapshot(data.snapshot);
      setGeneratingChunkKeys(Array.from(engine.generatingChunks));
      if (directorReady && !noPrefetchRef.current) engine.checkFrontierPrefetch();
    });
    es.addEventListener("runtime-state", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as { overlay?: RuntimeWorldOverlay };
      if (data.overlay) applyRuntimeOverlay(data.overlay, engine);
    });
    es.addEventListener("world-reset", (e) => {
      const data = JSON.parse((e as MessageEvent).data);
      lastChapterKeyRef.current = null;
      lastRegionKeyRef.current = null;
      setTitleCard(null);
      applyServerState(data, engine, "instant");
    });

    return () => {
      abortInFlightFreeDialogue();
      window.removeEventListener("error", onBootError);
      es.close();
      engine.stop();
    };
  }, []);

  // A-2：进入/推进 DialogueNode 时自动执行节点级 setFlag / giveItem / addClue / effects（按对话会话去重，绝不重复触发）
  useEffect(() => {
    if (!activeDialogue || activeDialogue.replyText) return;
    const { sessionId, entity, chunk, nodeIndex } = activeDialogue;
    const snap = snapshotSourceRef.current;
    const isDone = Boolean(entity.completedIfFlag && snap.flags[entity.completedIfFlag]);
    if (isDone && entity.afterDialogue && nodeIndex === 0) return;

    const dedupeKey = `${sessionId}:${nodeIndex}`;
    if (triggeredDialogueNodesRef.current.has(dedupeKey)) return;
    triggeredDialogueNodesRef.current.add(dedupeKey);

    const node = entity.dialogue[nodeIndex];
    if (!node) return;
    const hasSideEffects = Boolean(
      node.setFlag || node.giveItem || node.addClue || (node.effects && node.effects.length > 0),
    );
    if (!hasSideEffects) return;

    if (node.giveItem) {
      const it = node.giveItem;
      setInventory((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]));
    }
    if (node.addClue) {
      const cl = node.addClue;
      setClues((prev) => (prev.some((x) => x.id === cl.id) ? prev : [...prev, cl]));
    }
    const newFlags: string[] = [];
    if (node.setFlag) newFlags.push(node.setFlag);

    const deferred: PendingDeparture[] = [];
    if (node.effects && node.effects.length > 0) {
      const nextAfterNode = resolveNextDialogueNodeIndex(entity.dialogue, nodeIndex);
      executeWorldEffects(
        node.effects,
        {
          entity,
          chunk,
          sourceLabel: `与「${entity.name}」对话节点 #${nodeIndex}`,
          postBattleNextNode: nextAfterNode >= 0 ? nextAfterNode : undefined,
        },
        newFlags,
        deferred,
      );
    }
    if (deferred.length > 0) {
      setActiveDialogue((cur) => {
        if (!cur || cur.sessionId !== sessionId) return cur;
        return { ...cur, pendingDepartures: [...(cur.pendingDepartures ?? []), ...deferred] };
      });
    }
    if (newFlags.length > 0) {
      setFlags((prev) => {
        const next = { ...prev };
        for (const f of newFlags) next[f] = true;
        return next;
      });
    }
    postPlayerEvent({
      type: "player_interact",
      importance: node.effects?.some((ef) => ef.type === "move_npc" || ef.type === "activate_quest" || ef.type === "start_battle") ? "high" : "normal",
      cx: chunk.cx,
      cy: chunk.cy,
      entityId: entity.id,
      entityName: entity.name,
      effects: node.effects,
      extraFlags: newFlags,
      summary: `触发「${entity.name}」对话节点 #${nodeIndex} 效果${newFlags.length ? ` [flags:${newFlags.join(",")}]` : ""}`,
      payload: {
        nodeIndex,
        nodeId: node.id,
        flagsSet: newFlags,
        itemGained: node.giveItem?.name,
        clueGained: node.addClue?.title,
      },
    });
  }, [activeDialogue?.sessionId, activeDialogue?.nodeIndex, Boolean(activeDialogue?.replyText)]);

  // 对话打开期间锁住当前对话实体的可见性，绝不在台词尚未说完时让对方提前消失或飘走
  useEffect(() => {
    if (engineRef.current) {
      engineRef.current.talkingEntityId = activeDialogue?.entity.id ?? null;
    }
  }, [activeDialogue?.entity.id]);

  function choiceMatchesState(
    choice: DialogueChoice,
    flagMap: Record<string, boolean>,
    inv: ItemDef[],
  ): boolean {
    if (choice.requireFlag && !flagMap[choice.requireFlag]) return false;
    if (choice.requireItem && !inv.some((it) => it.id === choice.requireItem)) return false;
    return true;
  }

  function initialPhaseForNode(
    entity: WorldEntity,
    nodeIndex: number,
    flagMap: Record<string, boolean>,
    inv: ItemDef[],
  ): "speech" | "choices" {
    const isDone = Boolean(entity.completedIfFlag && flagMap[entity.completedIfFlag]);
    if (isDone && entity.afterDialogue && nodeIndex === 0) return "speech";
    const node = entity.dialogue[nodeIndex] ?? entity.dialogue[0];
    const hasText = Boolean(node?.text?.trim());
    const hasChoices = (node?.choices ?? []).some((c) => choiceMatchesState(c, flagMap, inv));
    return !hasText && hasChoices ? "choices" : "speech";
  }

  function pushDialogueLog(turns: DialogueTurn[], pendingDivider?: string): void {
    const toAdd: DialogueTurn[] = [];
    if (pendingDivider && turns.length > 0) {
      toAdd.push({ role: "divider", speaker: "", text: pendingDivider });
    }
    toAdd.push(...turns);
    if (toAdd.length === 0) return;
    setDialogueLog((prev) => {
      const merged = [...prev, ...toAdd];
      return merged.length > 240 ? merged.slice(merged.length - 240) : merged;
    });
  }

  /** 统一关闭对话：直到对话彻底结束那一刻，才播放被延迟的离场迈步动画与横幅提示 */
  function closeDialogue(overrideDlg?: typeof activeDialogue, opts?: { skipLogCurrent?: boolean }) {
    abortInFlightFreeDialogue();
    const dlg = overrideDlg ?? snapshotSourceRef.current.activeDialogue;
    if (engineRef.current) {
      engineRef.current.talkingEntityId = null;
    }
    setShowDialogueHistory(false);
    setActiveDialogue(null);
    if (!dlg) return;
    if (!opts?.skipLogCurrent) {
      const snap = snapshotSourceRef.current;
      if (dlg.replyText) {
        const sp = dlg.replySpeaker ?? dlg.entity.name;
        pushDialogueLog(
          [{
            role: dlg.replyRole ?? detectSpeakerRole(sp, dlg.entity, snap.character),
            speaker: sp,
            title: dlg.replySpeakerTitle,
            text: dlg.replyText,
          }],
          dlg.pendingDivider,
        );
      } else if (dlg.phase === "speech") {
        const isDone = Boolean(dlg.entity.completedIfFlag && snap.flags[dlg.entity.completedIfFlag]);
        const node = dlg.entity.dialogue[dlg.nodeIndex] ?? dlg.entity.dialogue[0];
        const text = isDone && dlg.entity.afterDialogue && dlg.nodeIndex === 0
          ? dlg.entity.afterDialogue
          : (node?.text ?? "");
        if (text.trim()) {
          const sp = node?.speaker ?? dlg.entity.name;
          pushDialogueLog(
            [{
              role: detectSpeakerRole(sp, dlg.entity, snap.character),
              speaker: sp,
              title: node?.title ?? dlg.entity.title,
              text,
            }],
            dlg.pendingDivider,
          );
        }
      }
    }
    const eng = engineRef.current;
    const queued = dlg.pendingDepartures ?? [];
    const triggeredIds = new Set<string>();
    for (const dep of queued) {
      triggeredIds.add(dep.entity.id);
      setDepartedEntityIds((prev) => (prev.includes(dep.entity.id) ? prev : [...prev, dep.entity.id]));
      eng?.triggerEntityDeparture(dep.entity, dep.chunk, dep.dir, dep.partingLabel);
      if (dep.bannerMessage) showBanner(dep.bannerMessage);
    }
    // 若对话期间达成了该实体的 disappearIfFlag 且尚未触发离场动画，此时自然迈步离开
    const curFlags = snapshotSourceRef.current.flags;
    if (
      dlg.entity.disappearIfFlag &&
      curFlags[dlg.entity.disappearIfFlag] &&
      !triggeredIds.has(dlg.entity.id)
    ) {
      setDepartedEntityIds((prev) => (prev.includes(dlg.entity.id) ? prev : [...prev, dlg.entity.id]));
      eng?.triggerEntityDeparture(dlg.entity, dlg.chunk);
    }
  }

  // 全局界面快捷键：M 大地图、J 幻想乡手账、H 对话历史、T 日志与回滚、Esc 关闭、以及不冲突的 Agent 面板快捷键
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement || ev.target instanceof HTMLSelectElement) {
        return;
      }
      // Boss STG 弹幕战期间将键盘控制权完全交给 StgBattleOverlay
      if (snapshotSourceRef.current.activeBattle) return;

      const k = ev.key.toLowerCase();
      if (k === "escape") {
        if (snapshotSourceRef.current.activeDialogue) {
          if (showDialogueHistory) {
            setShowDialogueHistory(false);
            blurActiveElement();
            return;
          }
          closeDialogue();
          blurActiveElement();
          return;
        }
        if (mapExpanded) {
          setMapExpanded(false);
          blurActiveElement();
          return;
        }
        if (drawer) {
          setDrawer(null);
          blurActiveElement();
          return;
        }
        if (!inTitle) {
          setDrawer("menu");
        }
        return;
      }
      if (inTitle) return;
      if (k === "h") {
        if (snapshotSourceRef.current.activeDialogue) {
          setShowDialogueHistory((v) => !v);
          return;
        }
        setMapExpanded(false);
        if (drawer === "journal" && journalTab === "dialogue") {
          setDrawer(null);
        } else {
          setJournalTab("dialogue");
          setDrawer("journal");
        }
        return;
      }
      if (k === "m") {
        if (snapshotSourceRef.current.activeDialogue) return;
        setMapExpanded((v) => !v);
        return;
      }
      if (k === "j") {
        if (snapshotSourceRef.current.activeDialogue) return;
        setMapExpanded(false);
        setDrawer((d) => (d === "journal" ? null : "journal"));
        return;
      }
      if (k === "t") {
        if (snapshotSourceRef.current.activeDialogue) return;
        setMapExpanded(false);
        setDrawer((d) => (d === "trace" ? null : "trace"));
        return;
      }
      if (snapshotSourceRef.current.activeDialogue) return;
      for (const pid of unlockedPanels) {
        const p = compiledPanels[pid];
        if (!p?.shortcutKey) continue;
        const sk = p.shortcutKey.toLowerCase();
        if (sk === "m" || sk === "j" || sk === "h" || sk === "t" || sk === "escape") continue;
        if (sk === k) {
          if (p.overrideSlot === "minimap") {
            setMapExpanded((v) => !v);
          } else if (p.overrideSlot === "quests") {
            setMapExpanded(false);
            setJournalTab("override");
            setDrawer((d) => (d === "journal" ? null : "journal"));
          } else {
            setMapExpanded(false);
            setDrawer((d) => (d === pid ? null : pid));
          }
          return;
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inTitle, unlockedPanels, compiledPanels, mapExpanded, drawer, journalTab, showDialogueHistory]);

  function buildCurrentCheckpoint(): PlayerCheckpoint | null {
    const s = snapshotSourceRef.current;
    const engine = engineRef.current;
    if (s.inTitle || !engine) return null;
    const guardCheck = shouldSkipStaleCheckpointAutosave(staleRestoreGuardRef.current, s.head);
    if (guardCheck.skip) return null;
    if (guardCheck.shouldDisarm) {
      staleRestoreGuardRef.current = null;
    }
    return {
      gameId: s.selectedGameId,
      wx: engine.wx,
      wy: engine.wy,
      dir: engine.dir,
      character: s.character,
      safeWx: engine.safeWx,
      safeWy: engine.safeWy,
      headCommit: s.head,
      updatedAt: Date.now(),
      flags: s.flags,
      inventory: s.inventory,
      clues: s.clues,
      unlockedMechanics: s.unlockedMechanics,
      unlockedPanels: s.unlockedPanels,
      dialogueLog: s.dialogueLog,
      discoveredQuestIds: s.discoveredQuestIds,
      questProvenance: s.questProvenance,
      departedEntityIds: s.departedEntityIds,
      castRelocations: s.castRelocations,
      dynamicQuests: s.dynamicQuests,
      gaugeValues: s.gaugeValues,
      pinnedQuestId: s.pinnedQuestId,
      customState: s.customState,
      combatModifiers: s.combatModifiers,
    };
  }

  // 持久化玩家状态（A-5：完整保存运行态覆盖层与 BotW 任务发现记录；同时节流同步至服务端磁盘防端口切换丢档）
  useEffect(() => {
    const cp = buildCurrentCheckpoint();
    if (!cp) return;
    saveCheckpointSync(cp);
    setSavedCheckpoint(cp);
    const timer = window.setTimeout(() => {
      void fetch("/api/save/checkpoint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkpoint: cp }),
      }).catch(() => {});
    }, 500);
    return () => window.clearTimeout(timer);
  }, [
    flags, inventory, clues, unlockedMechanics, unlockedPanels, dialogueLog,
    discoveredQuestIds, questProvenance, departedEntityIds, castRelocations, dynamicQuests, gaugeValues, pinnedQuestId,
    customState, combatModifiers, playerCoord, head, inTitle, character, selectedGameId,
  ]);

  // 页面关闭/切出前同步落盘精确坐标、朝向、安全点与完整运行态快照，并刷新尚未落盘的世界快照到 IDB 与服务端磁盘
  useEffect(() => {
    if (inTitle) return;
    const flushCheckpointOnExit = () => {
      const cp = buildCurrentCheckpoint();
      if (cp) {
        saveCheckpointSync(cp);
        const payload = JSON.stringify({ checkpoint: cp });
        const beaconSent = typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
          ? navigator.sendBeacon("/api/save/checkpoint", new Blob([payload], { type: "application/json" }))
          : false;
        if (!beaconSent) {
          void fetch("/api/save/checkpoint", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: payload,
            keepalive: true,
          }).catch(() => {});
        }
      }
      const pendingSnap = latestRepoSnapshotRef.current;
      if (pendingSnap && !pendingSnap.flushed) {
        void saveRepoSnapshotToIDB(pendingSnap.snapshot).then((ok) => {
          if (ok && latestRepoSnapshotRef.current === pendingSnap) {
            pendingSnap.flushed = true;
          }
        });
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushCheckpointOnExit();
      }
    };
    window.addEventListener("pagehide", flushCheckpointOnExit);
    window.addEventListener("beforeunload", flushCheckpointOnExit);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flushCheckpointOnExit);
      window.removeEventListener("beforeunload", flushCheckpointOnExit);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [inTitle]);

  // 观察期自动转正
  useEffect(() => {
    if (!head || head === stable) return;
    const timer = setTimeout(async () => {
      const res = await fetch("/api/repo/promote", { method: "POST" }).then((r) => r.json()).catch(() => null);
      if (res?.ok) {
        setStable(res.stable);
        setCommits(res.commits);
        if (res.snapshot) persistRepoSnapshot(res.snapshot);
      }
    }, 12_000);
    return () => clearTimeout(timer);
  }, [head, stable]);

  function showBanner(msg: string) {
    setBannerMsg(msg);
    setTimeout(() => setBannerMsg((cur) => (cur === msg ? null : cur)), 5200);
  }

  function applyServerState(s: Record<string, unknown>, engine: GameCanvasEngine, revealMode: "origin" | "instant") {
    const comp = s.compiled as {
      regions: RegionsData | null;
      story: StoryData | null;
      chunks: Record<string, ChunkData>;
      mechanics?: Record<string, MechanicDef>;
      panels?: Record<string, UIPanelDef>;
      assets?: Record<string, CustomAssetDef>;
      encounters?: Record<string, EncounterDef>;
    } | undefined;
    if (comp) {
      engine.prefetchEnabled = isClientDirectorInitReady(comp.regions, comp.story, comp.chunks ?? {}) && !noPrefetchRef.current;
      setRegions(comp.regions);
      setStory(comp.story);
      setChunks(comp.chunks ?? {});
      setCompiledMechanics(comp.mechanics ?? {});
      setCompiledPanels(comp.panels ?? {});
      setCompiledEncounters(comp.encounters ?? {});
      setUnlockedPanels(Object.keys(comp.panels ?? {}));
      syncCustomAssets(comp.assets ?? {}, engine);
      engine.replaceAllChunks(comp.chunks ?? {});
      setGeneratingChunkKeys(Array.from(engine.generatingChunks));
      if (revealMode === "origin" && comp.chunks["0,0"]) {
        engine.mountChunk(comp.chunks["0,0"], "origin");
      }
    }
    if (s.runtimeOverlay && typeof s.runtimeOverlay === "object") {
      applyRuntimeOverlay(s.runtimeOverlay as RuntimeWorldOverlay, engine, { silentToasts: true });
    }
    if (s.llmError && typeof s.llmError === "object") {
      setLlmError(s.llmError as LlmErrorNotice);
      setLlmErrorDismissed(false);
    }
    if (Array.isArray(s.commits)) setCommits(s.commits as CommitMeta[]);
    if (typeof s.head === "string") syncHeadAndDisarmStaleGuard(s.head);
    if (typeof s.stable === "string") setStable(s.stable);
    if (Array.isArray(s.traces)) setTraces(s.traces as TraceItem[]);
    if (Array.isArray(s.files)) setRepoFiles(s.files as string[]);
    if (s.llm) {
      const nextCfg = s.llm as typeof llmCfg;
      setLlmCfg(nextCfg);
      const detected = detectLLMPresetId(nextCfg.baseUrl, nextCfg.apiMode);
      setSelectedPresetId(detected);
      if (detected === "custom") setShowAdvancedLlm(true);
      if (nextCfg.hasKey) setShowKeyGuide(false);
    }
    if (s.snapshot) persistRepoSnapshot(s.snapshot);
  }

  async function requestChunkFromServer(cx: number, cy: number) {
    // A-8.5：?noPrefetch=1 时跳过后台 /api/chunk/ensure 预取
    if (noPrefetchRef.current) return;
    const k = chunkKey(cx, cy);
    if (engineRef.current) {
      setGeneratingChunkKeys(Array.from(engineRef.current.generatingChunks));
    }
    try {
      const res = await fetch("/api/chunk/ensure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cx, cy }),
      }).then((r) => r.json());
      if (res.ok && res.chunk && engineRef.current) {
        if (res.assets) syncCustomAssets(res.assets, engineRef.current);
        engineRef.current.mountChunk(res.chunk, "ripple");
        setChunks((prev) => ({ ...prev, [k]: res.chunk }));
        if (res.commits) setCommits(res.commits);
        if (res.head) syncHeadAndDisarmStaleGuard(res.head);
        if (res.files) setRepoFiles(res.files);
        if (res.snapshot) persistRepoSnapshot(res.snapshot);
        setGeneratingChunkKeys(Array.from(engineRef.current.generatingChunks));
        engineRef.current.checkFrontierPrefetch();
      } else if (engineRef.current) {
        engineRef.current.markChunkFailed(k);
        setGeneratingChunkKeys(Array.from(engineRef.current.generatingChunks));
        engineRef.current.checkFrontierPrefetch();
      }
    } catch {
      if (engineRef.current) {
        engineRef.current.markChunkFailed(k);
        setGeneratingChunkKeys(Array.from(engineRef.current.generatingChunks));
        engineRef.current.checkFrontierPrefetch();
      }
    }
  }

  function handleSelectLLMPreset(presetId: string) {
    setSelectedPresetId(presetId);
    setCustomModelMode(false);
    setLlmTestState({ status: "idle" });
    setTitleError(null);
    const preset = LLM_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    if (preset.id === "custom") {
      setShowAdvancedLlm(true);
      return;
    }
    setLlmCfg((prev) => ({
      ...prev,
      baseUrl: preset.baseUrl,
      model: preset.model,
      apiMode: preset.apiMode,
    }));
  }

  async function handleTestLLMConnection() {
    const candidateKey = apiKeyInput.trim();
    if (!candidateKey && !llmCfg.hasKey) {
      setLlmTestState({ status: "err", message: "请先在上方粘贴你的 API Key。" });
      apiKeyInputRef.current?.focus();
      return;
    }
    setLlmTestState({ status: "testing", message: "正在尝试连接模型接口，请稍候…" });
    const res = await fetch("/api/settings/llm/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiKey: candidateKey || undefined,
        baseUrl: llmCfg.baseUrl,
        model: llmCfg.model,
        apiMode: llmCfg.apiMode,
      }),
    }).then((r) => r.json()).catch(() => null);
    if (res?.ok) {
      setLlmTestState({ status: "ok", message: res.message ?? "连接成功！可以开始游玩。" });
      setTitleError(null);
    } else {
      setLlmTestState({ status: "err", message: res?.error ?? "连接测试失败，请检查网络与 API Key。" });
    }
  }

  async function handleSaveLLMSettings(silent = false): Promise<boolean> {
    const res = await fetch("/api/settings/llm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiKey: apiKeyInput.trim() || undefined,
        baseUrl: llmCfg.baseUrl,
        model: llmCfg.model,
        apiMode: llmCfg.apiMode,
      }),
    }).then((r) => r.json()).catch(() => null);
    if (res?.llm) {
      setLlmCfg(res.llm);
      setSelectedPresetId(detectLLMPresetId(res.llm.baseUrl, res.llm.apiMode));
      setApiKeyInput("");
      setTitleError(null);
      setLlmError(null);
      setLlmErrorDismissed(false);
      if (res.llm.hasKey) {
        setShowKeyGuide(false);
        engineRef.current?.clearFailedChunks();
        if (!noPrefetchRef.current) engineRef.current?.checkFrontierPrefetch();
      }
      if (!silent) showBanner("✔ 已保存 Agent 模型配置");
      return Boolean(res.llm.hasKey);
    }
    return false;
  }

  async function handleStartNewCampaign() {
    const engine = engineRef.current;
    if (!engine) return;
    setTitleError(null);

    let keyReady = llmCfg.hasKey;
    if (!keyReady && apiKeyInput.trim()) {
      keyReady = await handleSaveLLMSettings(true);
    }
    if (!keyReady) {
      setTitleError("请先填写可用的 API Key（DeepSeek / OpenAI 兼容）。本游戏不提供任何离线或程序化兜底内容。");
      apiKeyInputRef.current?.focus();
      return;
    }

    if (savedCheckpoint && !window.confirm("已有未完成的存档，开始新游戏将覆盖当前进度，确定要重开新档吗？")) {
      return;
    }

    const res = await fetch("/api/campaign/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameId: selectedGameId, character }),
    }).then((r) => r.json()).catch(() => null);

    if (!res?.ok) {
      setTitleError(res?.error ?? "无法启动游戏，请检查 API Key 配置与本地服务状态");
      return;
    }

    abortInFlightFreeDialogue();
    staleRestoreGuardRef.current = null;
    latestRepoSnapshotRef.current = null;
    clearSavedProgress();
    setSavedCheckpoint(null);
    setFlags({});
    setInventory([]);
    setClues([]);
    setGaugeValues({});
    setCustomState({});
    setCombatModifiers(null);
    engine.setRuleModifiers(null);
    setDepartedEntityIds([]);
    setCastRelocations([]);
    setDynamicQuests([]);
    discoveredQuestIdsRef.current.clear();
    seenGuideIdsRef.current.clear();
    lastChapterKeyRef.current = null;
    lastRegionKeyRef.current = null;
    mainDoneRef.current = null;
    setTitleCard(null);
    setDiscoveredQuestIds([]);
    setQuestProvenance({});
    setQuestToasts([]);
    setServerPriorityTargets([]);
    setUnlockedMechanics([]);
    setUnlockedPanels([]);
    setDialogueLog([]);
    setShowDialogueHistory(false);
    setActiveDialogue(null);
    setActiveBattle(null);
    setLlmError(null);
    setLlmErrorDismissed(false);
    setDrawer(null);
    setPinnedQuestId(null);
    setMapExpanded(false);

    engine.character = character;
    engine.wx = 7.5 * 16;
    engine.wy = 9.5 * 16;
    engine.safeWx = engine.wx;
    engine.safeWy = engine.wy;
    engine.departedEntityIds.clear();
    engine.prefetchEnabled = false;
    engine.priorityTargetChunk = null;
    engine.priorityTargetChunks = [];
    engine.clearFailedChunks();
    setPlayerCoord({ cx: 0, cy: 0, tx: 7, ty: 9 });

    applyServerState(res, engine, "origin");
    if (res.snapshot) persistRepoSnapshot(res.snapshot);
    void appendJournal("campaign_start", { gameId: selectedGameId });
    setInTitle(false);
    // 不再在总导演规划完成前盲目预取东西南方向：等总导演提交 regions + story + c_0_0 后，
    // 服务端与客户端会自动按主线/对话方向第一时间优先生成正确方向（如北方）！
  }

  async function handleContinueSaved() {
    const engine = engineRef.current;
    const cp = savedCheckpoint;
    if (!engine || !cp) return;
    abortInFlightFreeDialogue();
    if (apiKeyInput.trim()) {
      await handleSaveLLMSettings(true);
    }
    const restoreOverlay: RuntimeWorldOverlay = {
      departedEntityIds: Array.isArray(cp.departedEntityIds) ? cp.departedEntityIds : [],
      castRelocations: Array.isArray(cp.castRelocations) ? cp.castRelocations : [],
      dynamicQuests: Array.isArray(cp.dynamicQuests) ? cp.dynamicQuests : [],
      priorityTargets: [],
      discoveredQuestIds: Array.isArray(cp.discoveredQuestIds) ? cp.discoveredQuestIds : [],
      pinnedQuestId: cp.pinnedQuestId ?? null,
      customState: cp.customState,
      combatModifiers: cp.combatModifiers ?? undefined,
    };
    const snap = await loadRepoSnapshotFromIDB();
    const restoreRes: Record<string, unknown> | null = await fetch("/api/repo/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(snap ? { snapshot: snap } : {}),
        gameId: cp.gameId,
        character: cp.character,
        runtimeOverlay: restoreOverlay,
        pauseAgents: noPrefetchRef.current,
      }),
    }).then((r) => r.json()).catch(() => null);
    if (restoreRes?.ok) {
      applyServerState(restoreRes, engine, "instant");
      if (restoreRes.snapshot) persistRepoSnapshot(restoreRes.snapshot);
    }
    lastChapterKeyRef.current = null;
    lastRegionKeyRef.current = null;
    setTitleCard(null);

    const activeHead =
      restoreRes && typeof restoreRes.head === "string"
        ? restoreRes.head
        : snapshotSourceRef.current.head || null;
    const compiledFromRes = restoreRes?.compiled as { chunks?: Record<string, ChunkData> } | undefined;
    const loadedChunks = compiledFromRes?.chunks ?? snapshotSourceRef.current.chunks;

    const reconciled = reconcileLoadedWorldAndCheckpoint({
      checkpoint: cp,
      snapshotPresent: Boolean((snap || restoreRes?.snapshotRestored) && restoreRes?.ok),
      activeHead,
      loadedChunks,
      isPassable: (wx, wy) => engine.isPlayerBoxPassable(wx, wy),
    });

    if (reconciled.snapshotStale && reconciled.preservedCheckpointHead) {
      staleRestoreGuardRef.current = {
        preservedHeadCommit: reconciled.preservedCheckpointHead,
        staleRestoredHead: activeHead,
      };
    } else {
      staleRestoreGuardRef.current = null;
    }

    engine.character = cp.character;
    setCharacter(cp.character);
    engine.wx = reconciled.finalWx;
    engine.wy = reconciled.finalWy;
    engine.safeWx = reconciled.finalSafeWx;
    engine.safeWy = reconciled.finalSafeWy;
    engine.dir = cp.dir;
    setPlayerCoord({
      cx: Math.floor(reconciled.finalWx / 256),
      cy: Math.floor(reconciled.finalWy / 256),
      tx: Math.floor(reconciled.finalWx / 16),
      ty: Math.floor(reconciled.finalWy / 16),
    });
    setSelectedGameId(cp.gameId);
    if (cp.flags) setFlags(cp.flags);
    if (cp.inventory) setInventory(cp.inventory);
    if (cp.clues) setClues(cp.clues);
    if (cp.unlockedMechanics) setUnlockedMechanics(cp.unlockedMechanics);
    if (cp.unlockedPanels) setUnlockedPanels(cp.unlockedPanels);
    if (cp.gaugeValues) setGaugeValues(cp.gaugeValues);
    if (cp.customState) setCustomState(cp.customState);
    else setCustomState({});
    const restoredMods = cp.combatModifiers ?? null;
    setCombatModifiers(restoredMods);
    engine.setRuleModifiers(restoredMods);
    if (Array.isArray(cp.departedEntityIds)) {
      setDepartedEntityIds(cp.departedEntityIds);
      engine.departedEntityIds.clear();
      for (const id of cp.departedEntityIds) engine.departedEntityIds.add(id);
    }
    if (Array.isArray(cp.castRelocations)) setCastRelocations(cp.castRelocations);
    if (Array.isArray(cp.dynamicQuests)) setDynamicQuests(cp.dynamicQuests);
    const restoredDiscovered = new Set<string>(Array.isArray(cp.discoveredQuestIds) ? cp.discoveredQuestIds : []);
    for (const r of cp.castRelocations ?? []) {
      if (r.status !== "met") restoredDiscovered.add(`rendezvous_${r.actorId}`);
    }
    if (restoredDiscovered.size > 0 || Array.isArray(cp.discoveredQuestIds)) {
      discoveredQuestIdsRef.current = restoredDiscovered;
      setDiscoveredQuestIds(Array.from(restoredDiscovered));
    }
    const restoredProvenance: Record<string, QuestProvenanceRecord> = { ...(cp.questProvenance ?? {}) };
    for (const dq of cp.dynamicQuests ?? []) {
      if (dq.sourceNpcName && !restoredProvenance[dq.id]?.sourceNpcName) {
        restoredProvenance[dq.id] = {
          sourceNpcId: dq.sourceNpcId,
          sourceNpcName: dq.sourceNpcName,
          discoveredVia: dq.discoveredVia ?? "npc_dialogue",
        };
      }
    }
    for (const r of cp.castRelocations ?? []) {
      const rid = `rendezvous_${r.actorId}`;
      if (!restoredProvenance[rid]?.sourceNpcName) {
        restoredProvenance[rid] = {
          sourceNpcId: r.departedEntityId,
          sourceNpcName: r.name,
          discoveredVia: "rendezvous",
        };
      }
    }
    setQuestProvenance(restoredProvenance);
    if (cp.pinnedQuestId !== undefined) setPinnedQuestId(cp.pinnedQuestId);
    setDialogueLog(Array.isArray(cp.dialogueLog) ? cp.dialogueLog : []);
    setInTitle(false);
    if (reconciled.bannerSeverity === "warn") {
      showBanner(reconciled.bannerMessage);
    } else if (restoreRes?.openingResumed === true) {
      showBanner(`${reconciled.bannerMessage}（检测到上次开局未完成，正在后台继续生成…）`);
    } else {
      showBanner(reconciled.bannerMessage);
    }
  }

  function handleClearSaves() {
    staleRestoreGuardRef.current = null;
    latestRepoSnapshotRef.current = null;
    clearSavedProgress();
    void fetch("/api/save", { method: "DELETE" }).catch(() => {});
    setSavedCheckpoint(null);
    showBanner("已清除本机磁盘与浏览器存档");
  }

  function choiceAvailable(choice: DialogueChoice): boolean {
    if (choice.requireFlag && !flags[choice.requireFlag]) return false;
    if (choice.requireItem && !inventory.some((it) => it.id === choice.requireItem)) return false;
    return true;
  }

  /** 统一执行对话选项或机制动作附带的 WorldEffect[]（实体离场/迁移、动态线索、背景预热、成长解锁、Boss STG 等） */
  function executeWorldEffects(
    effects: WorldEffect[] | undefined,
    ctx: { entity?: WorldEntity; chunk?: ChunkData; sourceLabel: string; postBattleNextNode?: number },
    collectedFlags: string[],
    deferDepartures?: PendingDeparture[],
  ): { battleStarted: boolean } {
    let battleStarted = false;
    if (!effects || effects.length === 0) return { battleStarted };
    const eng = engineRef.current;

    for (const ef of effects) {
      if (!ef || typeof ef !== "object") continue;
      if (ef.type === "set_flag" && ef.flag) {
        if (ef.value === false) {
          setFlags((prev) => {
            const next = { ...prev };
            delete next[ef.flag];
            return next;
          });
        } else {
          collectedFlags.push(ef.flag);
        }
      } else if (ef.type === "give_item" && ef.item) {
        const it = ef.item;
        setInventory((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]));
      } else if (ef.type === "add_clue" && ef.clue) {
        const cl = ef.clue;
        setClues((prev) => (prev.some((x) => x.id === cl.id) ? prev : [...prev, cl]));
      } else if (ef.type === "entity_leave" || ef.type === "move_npc") {
        const targetId = ef.entityId ?? ctx.entity?.id;
        let dir: "n" | "s" | "w" | "e" | undefined;
        let partingLabel: string | undefined;
        let bannerMessage: string | undefined;
        if (ef.type === "entity_leave") {
          dir = ef.direction;
          bannerMessage = ef.message;
        } else {
          const targetReg = ef.targetRegion ? regions?.regions.find((r) => r.id === ef.targetRegion) : undefined;
          const dest: [number, number] | undefined = ef.targetChunk
            ?? (targetReg ? [Math.round(targetReg.center[0]), Math.round(targetReg.center[1])] : undefined);
          if (dest && ctx.chunk) {
            const dx = dest[0] - ctx.chunk.cx;
            const dy = dest[1] - ctx.chunk.cy;
            dir = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? "n" : "s") : (dx < 0 ? "w" : "e");
            partingLabel = `→ ${targetReg?.name ?? `(${dest[0]},${dest[1]})`}`;
          }
          const placeName = targetReg?.name ?? (ef.targetChunk ? `(${ef.targetChunk[0]},${ef.targetChunk[1]})` : "远方");
          bannerMessage = `✦ ${ef.name} 动身前往「${placeName}」`;

          // R2-1：立即注册人物约定并弹出 BotW 发现横幅（并在未追踪任何任务时自动置顶追踪）
          const actorId = ef.actorId || ctx.entity?.actorId || ef.entityId || ctx.entity?.id || ef.name;
          const optimisticReloc: CastRelocation = {
            id: `reloc_${actorId}_${Date.now()}`,
            actorId,
            name: ef.name,
            fromChunk: ctx.chunk ? [ctx.chunk.cx, ctx.chunk.cy] : [playerCoord.cx, playerCoord.cy],
            departedEntityId: targetId,
            targetRegion: ef.targetRegion,
            targetChunk: dest ?? [playerCoord.cx, playerCoord.cy],
            arrivalNote: ef.arrivalNote,
            appearance: ef.appearance ?? ctx.entity?.appearance,
            status: "pending",
            ts: Date.now(),
          };
          const rendStep: QuestStepWithProvenance = {
            ...relocationToQuestStep(optimisticReloc, regions),
            sourceNpcId: targetId,
            sourceNpcName: ef.name,
            discoveredVia: "rendezvous",
          };
          setCastRelocations((prev) =>
            prev.some((r) => r.actorId === actorId && r.status !== "met")
              ? prev
              : [...prev, optimisticReloc],
          );
          // 若已有活跃任务（或本轮效果已激活任务）指向同一角色/地点，保留底层约定追踪但跳过重复横幅（R3-3）
          const hasBatchActivate = effects.some((other) => other && other.type === "activate_quest");
          const wouldBeSuppressed = dedupeOverlappingRendezvousQuests(
            [...snapshotSourceRef.current.activeVisibleQuests, rendStep],
            snapshotSourceRef.current.chunks,
            regions,
            snapshotSourceRef.current.flags,
            new Set(snapshotSourceRef.current.departedEntityIds),
          ).every((q) => q.id !== rendStep.id);
          registerDiscoveredQuest(rendStep.id, {
            step: rendStep,
            sourceNpcId: targetId,
            sourceNpcName: ef.name,
            via: "rendezvous",
            silent: hasBatchActivate || wouldBeSuppressed,
          });
        }

        // 若对话尚未结束且离场的就是当前交谈对象，把离场动画与消失延迟到对话关闭那一刻，绝不在对话中途飘走！
        if (deferDepartures && targetId && ctx.entity && ctx.chunk && ctx.entity.id === targetId) {
          deferDepartures.push({
            entity: ctx.entity,
            chunk: ctx.chunk,
            dir,
            partingLabel,
            bannerMessage,
          });
        } else {
          if (targetId) {
            setDepartedEntityIds((prev) => (prev.includes(targetId) ? prev : [...prev, targetId]));
            if (eng && ctx.entity && ctx.chunk && ctx.entity.id === targetId) {
              eng.triggerEntityDeparture(ctx.entity, ctx.chunk, dir, partingLabel);
            } else if (eng) {
              eng.departedEntityIds.add(targetId);
            }
          }
          if (bannerMessage) showBanner(bannerMessage);
        }
      } else if (ef.type === "activate_quest") {
        if (ef.quest) {
          const q = ef.quest;
          const reg = q.targetRegion ? regions?.regions.find((r) => r.id === q.targetRegion) : undefined;
          const resolvedChunk: [number, number] =
            Array.isArray(q.targetChunk) && q.targetChunk.length === 2
              ? q.targetChunk
              : reg
                ? [Math.round(reg.center[0]), Math.round(reg.center[1])]
                : [playerCoord.cx, playerCoord.cy];
          const step: QuestStepWithProvenance = {
            ...q,
            chapterIndex: q.chapterIndex ?? 0,
            targetChunk: resolvedChunk,
            sourceNpcId: q.sourceNpcId ?? ctx.entity?.id,
            sourceNpcName: q.sourceNpcName ?? ctx.entity?.name,
            discoveredVia: "npc_dialogue",
          };
          setDynamicQuests((prev) => mergeQuestSteps(prev, [step]));
          registerDiscoveredQuest(step.id, {
            step,
            sourceNpcId: step.sourceNpcId,
            sourceNpcName: step.sourceNpcName,
            via: "npc_dialogue",
          });
        } else if (ef.questId) {
          const existing = allQuestSteps.find((q) => q.id === ef.questId);
          registerDiscoveredQuest(ef.questId, {
            step: existing,
            sourceNpcId: ctx.entity?.id,
            sourceNpcName: ctx.entity?.name,
            via: "npc_dialogue",
          });
        }
      } else if (ef.type === "complete_quest" && ef.questId) {
        const step = allQuestSteps.find((q) => q.id === ef.questId);
        if (step) collectedFlags.push(step.completeFlag);
      } else if (ef.type === "unlock_mechanic" && ef.mechanicId) {
        const mid = ef.mechanicId;
        if (compiledMechanics[mid]) {
          setUnlockedMechanics((prev) => (prev.includes(mid) ? prev : [...prev, mid]));
        } else {
          pendingMechanicUnlocksRef.current.add(mid);
          void fetch("/api/growth/unlock", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mechanic: mid, panel: ef.panelId, contextHint: ef.hint ?? ctx.sourceLabel }),
          }).catch(() => {});
        }
      } else if (ef.type === "start_battle") {
        // C-6 / C-9 / R2-5：解析 Boss 弹幕战剧本，合并内联覆盖字段；若缺失则提示告警且不冻结对话
        const encId = ef.encounterId ?? ctx.entity?.encounterId;
        const compiledEnc = encId ? snapshotSourceRef.current.compiledEncounters[encId] : undefined;
        let encounter: EncounterDef | null = compiledEnc
          ? {
              ...compiledEnc,
              bossName: ef.bossName ?? compiledEnc.bossName,
              bossTitle: ef.bossTitle ?? compiledEnc.bossTitle,
              bossAppearance: ef.bossAppearance ?? compiledEnc.bossAppearance,
              victoryFlag: ef.victoryFlag ?? compiledEnc.victoryFlag,
              onVictoryBanner: ef.onVictoryBanner ?? compiledEnc.onVictoryBanner,
            }
          : null;
        if (!encounter && Array.isArray(ef.phases) && ef.phases.length > 0) {
          encounter = {
            id: encId ?? `inline_${ctx.entity?.id ?? Date.now()}`,
            bossName: ef.bossName ?? ctx.entity?.name ?? "神秘对手",
            bossTitle: ef.bossTitle ?? ctx.entity?.title,
            bossAppearance: ef.bossAppearance ?? ctx.entity?.appearance,
            phases: ef.phases,
            victoryFlag: ef.victoryFlag ?? ctx.entity?.completedIfFlag ?? `flag_defeated_${ctx.entity?.id ?? "boss"}`,
            onVictoryBanner: ef.onVictoryBanner,
          };
        }
        if (encounter) {
          battleStarted = true;
          if (snapshotSourceRef.current.activeDialogue) {
            closeDialogue(undefined, { skipLogCurrent: false });
          }
          setMapExpanded(false);
          setDrawer(null);
          setActiveBattle({
            encounter,
            sourceEntity: ctx.entity,
            sourceChunk: ctx.chunk,
            postBattleNextNode: ctx.postBattleNextNode,
          });
          postPlayerEvent({
            type: "boss_battle_started",
            importance: "high",
            cx: ctx.chunk?.cx ?? playerCoord.cx,
            cy: ctx.chunk?.cy ?? playerCoord.cy,
            entityId: ctx.entity?.id,
            entityName: encounter.bossName,
            summary: `迎战「${encounter.bossName}」（符卡弹幕战：${encounter.id}）`,
            payload: { encounterId: encounter.id, bossName: encounter.bossName, phasesCount: encounter.phases.length },
          });
        } else {
          showBanner(`⚠ 尚未找到 Boss 弹幕战配置（${encId ?? "未指定"}）`);
        }
      } else if (ef.type === "banner" && ef.text) {
        showBanner(ef.text);
      }
    }
    return { battleStarted };
  }

  /** C-9 / R2-5：Boss 弹幕战胜利回调 —— 写入 victoryFlag、发放奖励与线索、上报事件并平滑呈现战后反应 */
  function handleBattleVictory(result: StgBattleResult) {
    const battle = snapshotSourceRef.current.activeBattle;
    stgDebugSnapshotRef.current = null;
    setActiveBattle(null);
    if (!battle) return;
    const { encounter, sourceEntity, sourceChunk, postBattleNextNode } = battle;
    const newFlags: string[] = [];
    if (encounter.victoryFlag) newFlags.push(encounter.victoryFlag);
    if (sourceEntity?.completedIfFlag && !newFlags.includes(sourceEntity.completedIfFlag)) {
      newFlags.push(sourceEntity.completedIfFlag);
    }
    const updatedFlags: Record<string, boolean> = { ...snapshotSourceRef.current.flags };
    for (const f of newFlags) updatedFlags[f] = true;
    if (newFlags.length > 0) {
      setFlags((prev) => {
        const next = { ...prev };
        for (const f of newFlags) next[f] = true;
        return next;
      });
    }
    const nextInv = [...snapshotSourceRef.current.inventory];
    if (encounter.victoryItems?.length) {
      for (const it of encounter.victoryItems) {
        if (!nextInv.some((x) => x.id === it.id)) nextInv.push(it);
      }
      setInventory(nextInv);
    }
    if (encounter.victoryClues?.length) {
      setClues((prev) => {
        const next = [...prev];
        for (const cl of encounter.victoryClues!) {
          if (!next.some((x) => x.id === cl.id)) next.push(cl);
        }
        return next;
      });
    }
    showBanner(encounter.onVictoryBanner ?? `✦ 击破「${encounter.bossName}」！`);
    postPlayerEvent({
      type: "boss_battle_victory",
      importance: "high",
      cx: sourceChunk?.cx ?? playerCoord.cx,
      cy: sourceChunk?.cy ?? playerCoord.cy,
      entityId: sourceEntity?.id,
      entityName: encounter.bossName,
      extraFlags: newFlags,
      summary: `在弹幕战中战胜「${encounter.bossName}」（得分 ${result.score} · 擦弹 ${result.graze}）`,
      payload: {
        encounterId: encounter.id,
        victoryFlag: encounter.victoryFlag,
        score: result.score,
        graze: result.graze,
        livesRemaining: result.livesRemaining,
        bombsRemaining: result.bombsRemaining,
        spellCardsCaptured: result.spellCardsCaptured,
      },
    });

    // R2-5：若触发战局的 Boss 实体配有战后节点（postBattleNextNode）或 afterDialogue，平滑展开战后对话
    if (sourceEntity && sourceChunk) {
      const shouldDepart = Boolean(sourceEntity.disappearIfFlag && updatedFlags[sourceEntity.disappearIfFlag]);
      if (
        postBattleNextNode !== undefined &&
        postBattleNextNode >= 0 &&
        sourceEntity.dialogue[postBattleNextNode]
      ) {
        abortInFlightFreeDialogue();
        dialogueSessionSeqRef.current += 1;
        triggeredDialogueNodesRef.current.clear();
        setFreeInputText("");
        setShowDialogueHistory(false);
        setActiveDialogue({
          sessionId: dialogueSessionSeqRef.current,
          entity: sourceEntity,
          chunk: sourceChunk,
          nodeIndex: postBattleNextNode,
          phase: initialPhaseForNode(sourceEntity, postBattleNextNode, updatedFlags, nextInv),
          pendingDivider: `${sourceChunk.title || "幻想乡"} · ${sourceEntity.name}（战后）`,
        });
      } else if (sourceEntity.afterDialogue?.trim()) {
        abortInFlightFreeDialogue();
        dialogueSessionSeqRef.current += 1;
        triggeredDialogueNodesRef.current.clear();
        setFreeInputText("");
        setShowDialogueHistory(false);
        setActiveDialogue({
          sessionId: dialogueSessionSeqRef.current,
          entity: sourceEntity,
          chunk: sourceChunk,
          nodeIndex: 0,
          phase: "speech",
          pendingDivider: `${sourceChunk.title || "幻想乡"} · ${sourceEntity.name}（战后）`,
        });
      } else if (shouldDepart) {
        setDepartedEntityIds((prev) => (prev.includes(sourceEntity.id) ? prev : [...prev, sourceEntity.id]));
        engineRef.current?.triggerEntityDeparture(sourceEntity, sourceChunk);
      }
    }
  }

  /** C-9：Boss 弹幕战撤退/败北返回大地图 */
  function handleBattleRetreat(result: StgBattleResult) {
    const battle = snapshotSourceRef.current.activeBattle;
    stgDebugSnapshotRef.current = null;
    setActiveBattle(null);
    if (!battle) return;
    const { encounter, sourceEntity, sourceChunk } = battle;
    showBanner(`已从与「${encounter.bossName}」的弹幕战撤回整备`);
    postPlayerEvent({
      type: "boss_battle_defeat",
      importance: "normal",
      cx: sourceChunk?.cx ?? playerCoord.cx,
      cy: sourceChunk?.cy ?? playerCoord.cy,
      entityId: sourceEntity?.id,
      entityName: encounter.bossName,
      summary: `与「${encounter.bossName}」的弹幕战暂告撤退`,
      payload: {
        encounterId: encounter.id,
        score: result.score,
        graze: result.graze,
      },
    });
  }

  async function handleSelectChoice(choice: DialogueChoice) {
    const dlg = activeDialogue;
    const node = dlg ? (dlg.entity.dialogue[dlg.nodeIndex] ?? dlg.entity.dialogue[0]) : undefined;
    const hero = PLAYER_CHARACTERS[character];

    const rawReply = choice.reply ?? (choice as { text?: string }).text;
    const resolvedNext = dlg ? resolveDialogueNodeIndex(dlg.entity.dialogue, choice.nextNode) : -1;
    const nextNodeObj = dlg && resolvedNext >= 0 ? dlg.entity.dialogue[resolvedNext] : undefined;

    // 若 choice.reply 与下一节点开头完全重复，跳过多余的一次停顿，避免 NPC 同一句话说两遍
    let effectiveReply = rawReply;
    if (rawReply && nextNodeObj?.text) {
      const normReply = normalizeSpeechSnippet(rawReply);
      const normNext = normalizeSpeechSnippet(nextNodeObj.text);
      if (normReply.length >= 4 && normNext.startsWith(normReply)) {
        effectiveReply = undefined;
      }
    }
    const willContinue = Boolean(dlg && (effectiveReply || resolvedNext >= 0));

    if (choice.giveItem) {
      const it = choice.giveItem;
      setInventory((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]));
    }
    if (choice.addClue) {
      const cl = choice.addClue;
      setClues((prev) => (prev.some((x) => x.id === cl.id) ? prev : [...prev, cl]));
    }
    const newFlags: string[] = [];
    if (choice.setFlag) newFlags.push(choice.setFlag);
    if (choice.advanceQuest) {
      const step = allQuestSteps.find((q) => q.id === choice.advanceQuest);
      if (step) newFlags.push(step.completeFlag);
    }

    // 对话还将继续时，暂缓当前交谈对象的视觉离场，直到对话彻底结束那一刻再自然迈步离去
    const deferredDepartures: PendingDeparture[] = [...(dlg?.pendingDepartures ?? [])];
    const effectResult = executeWorldEffects(
      choice.effects,
      {
        entity: dlg?.entity,
        chunk: dlg?.chunk,
        sourceLabel: `与「${dlg?.entity.name ?? "?"}」对话选择「${choice.label}」`,
        postBattleNextNode: resolvedNext >= 0 ? resolvedNext : undefined,
      },
      newFlags,
      willContinue ? deferredDepartures : undefined,
    );

    if (newFlags.length) {
      setFlags((prev) => {
        const next = { ...prev };
        for (const f of newFlags) next[f] = true;
        return next;
      });
      // 若本选项直接结束对话且命中 disappearIfFlag，此刻离场；否则留给 closeDialogue() 在对话收尾时播放
      if (!willContinue && dlg?.entity.disappearIfFlag && newFlags.includes(dlg.entity.disappearIfFlag)) {
        setDepartedEntityIds((prev) => (prev.includes(dlg.entity.id) ? prev : [...prev, dlg.entity.id]));
        engineRef.current?.triggerEntityDeparture(dlg.entity, dlg.chunk);
      }
    }

    // 上报结构化玩家事件与完整快照，供后端事件队列、人物去向表与优先预热调度器立即消费
    const hasHighEffect = Boolean(
      choice.effects?.some((e) => e.type === "move_npc" || (e.type === "emit_event" && e.wakeDirector)),
    );
    postPlayerEvent({
      type: "dialogue_choice",
      importance: hasHighEffect ? "high" : "normal",
      cx: dlg?.chunk.cx ?? playerCoord.cx,
      cy: dlg?.chunk.cy ?? playerCoord.cy,
      entityId: dlg?.entity.id,
      entityName: dlg?.entity.name,
      effects: choice.effects,
      extraFlags: newFlags,
      summary: `对「${dlg?.entity.name ?? "?"}」选择「${choice.label}」${rawReply ? ` → 回应「${rawReply.slice(0, 48)}」` : ""}${newFlags.length ? ` [flags:${newFlags.join(",")}]` : ""}`,
      payload: {
        speaker: node?.speaker ?? dlg?.entity.name,
        nodeText: node?.text?.slice(0, 140),
        choiceLabel: choice.label,
        reply: rawReply?.slice(0, 140),
        flagsSet: newFlags,
        itemGained: choice.giveItem?.name,
        clueGained: choice.addClue?.title,
      },
    });

    if (choice.heal) {
      engineRef.current?.healPlayer();
      showBanner("✦ 体力与灵力已恢复");
    }
    if (choice.unlockMechanic) {
      const mid = choice.unlockMechanic;
      if (compiledMechanics[mid]) {
        setUnlockedMechanics((prev) => (prev.includes(mid) ? prev : [...prev, mid]));
      } else {
        pendingMechanicUnlocksRef.current.add(mid);
      }
    }
    if (choice.unlockPanel) {
      const pid = choice.unlockPanel;
      setUnlockedPanels((prev) => (prev.includes(pid) ? prev : [...prev, pid]));
      if (compiledPanels[pid]) {
        setNewlyMountedPanel(pid);
        setTimeout(() => setNewlyMountedPanel(null), 5000);
      }
    }
    const needsGrowth =
      (choice.unlockMechanic && !compiledMechanics[choice.unlockMechanic]) ||
      (choice.unlockPanel && !compiledPanels[choice.unlockPanel]);
    if (needsGrowth) {
      void fetch("/api/growth/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mechanic: choice.unlockMechanic,
          panel: choice.unlockPanel,
          contextHint: `玩家在与「${dlg?.entity.name ?? "?"}」的对话中选择「${choice.label}」触发生长`,
        }),
      })
        .then((r) => r.json())
        .then((res) => {
          if (res && !res.ok && res.error) showBanner(`⚠ ${res.error}`);
        })
        .catch(() => {});
    }

    // 若在 choices 阶段，当前节点的对方台词已在进入选项时记入历史，这里只记玩家的选择
    const turnsToLog: DialogueTurn[] = [];
    if (dlg && dlg.phase === "speech" && node?.text?.trim()) {
      const nodeSpeaker = node.speaker ?? dlg.entity.name;
      turnsToLog.push({
        role: detectSpeakerRole(nodeSpeaker, dlg.entity, character),
        speaker: nodeSpeaker,
        title: node.title ?? dlg.entity.title,
        text: node.text,
      });
    }
    turnsToLog.push({
      role: "player",
      speaker: hero.name,
      text: choice.label,
    });
    pushDialogueLog(turnsToLog, dlg?.pendingDivider);

    // R2-5：仅当 start_battle 成功进入弹幕战时才提前返回；若 encounter 未找到则继续正常推进或关闭对话，绝不卡死在选项页
    if (effectResult.battleStarted) {
      return;
    }

    const nextFlagsMap: Record<string, boolean> = { ...flags };
    for (const f of newFlags) nextFlagsMap[f] = true;
    const nextInv: ItemDef[] = choice.giveItem && !inventory.some((x) => x.id === choice.giveItem!.id)
      ? [...inventory, choice.giveItem]
      : inventory;

    if (effectiveReply && dlg) {
      const isCharEnt = dlg.entity.kind === "npc" || dlg.entity.kind === "boss";
      const replyRole: "player" | "npc" | "narration" = isCharEnt ? "npc" : "narration";
      setActiveDialogue({
        ...dlg,
        phase: "speech",
        pendingDivider: undefined,
        replyText: effectiveReply,
        replySpeaker: isCharEnt ? dlg.entity.name : "旁白",
        replySpeakerTitle: isCharEnt ? dlg.entity.title : undefined,
        replyRole,
        pendingNextNode: resolvedNext >= 0 ? resolvedNext : undefined,
        pendingReturnToChoices: false,
        pendingDepartures: deferredDepartures,
      });
      return;
    }
    if (resolvedNext >= 0 && dlg) {
      const nextPhase = initialPhaseForNode(dlg.entity, resolvedNext, nextFlagsMap, nextInv);
      setActiveDialogue({
        ...dlg,
        nodeIndex: resolvedNext,
        phase: nextPhase,
        pendingDivider: undefined,
        replyText: undefined,
        replySpeaker: undefined,
        replySpeakerTitle: undefined,
        replyRole: undefined,
        pendingNextNode: undefined,
        pendingReturnToChoices: false,
        pendingDepartures: deferredDepartures,
      });
      return;
    }
    closeDialogue({ ...dlg!, pendingDivider: undefined, pendingDepartures: deferredDepartures }, { skipLogCurrent: true });
  }

  async function handleSendFreeDialogue() {
    const dlg = activeDialogue;
    const msg = freeInputText.trim();
    if (!dlg || !msg || freeInputBusy) return;
    if (!llmCfg.hasKey) {
      showBanner("请先配置 API Key 以使用自由对话");
      return;
    }
    abortInFlightFreeDialogue();
    const controller = new AbortController();
    freeDialogueAbortRef.current = { sessionId: dlg.sessionId, controller };
    setFreeInputBusy(true);
    try {
      const res = await fetch("/api/dialogue/respond", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          cx: dlg.chunk.cx,
          cy: dlg.chunk.cy,
          entityId: dlg.entity.id,
          message: msg,
          history: dlg.freeHistory ?? [],
        }),
      }).then((r) => r.json()).catch(() => null);

      // Issue #3 / AC-3.2：在任何状态写入之前严格校验会话归属与取消状态，杜绝旧回复污染新会话或存档
      const cur = snapshotSourceRef.current.activeDialogue;
      if (!isDialogueSessionCurrent(cur, dlg.sessionId, dlg.entity.id, controller.signal.aborted)) {
        return;
      }

      if (!res?.ok || !res.reply) {
        showBanner(`⚠ ${res?.error ?? "角色暂时没有回应"}`);
        return;
      }
      setFreeInputText("");
      const newFlags: string[] = [];
      const deferredDepartures: PendingDeparture[] = [...(cur!.pendingDepartures ?? [])];
      if (Array.isArray(res.effects) && res.effects.length > 0) {
        executeWorldEffects(
          res.effects as WorldEffect[],
          { entity: cur!.entity, chunk: cur!.chunk, sourceLabel: `与「${cur!.entity.name}」自由对话` },
          newFlags,
          deferredDepartures,
        );
        if (newFlags.length > 0) {
          setFlags((prev) => {
            const next = { ...prev };
            for (const f of newFlags) next[f] = true;
            return next;
          });
        }
      }
      if (res.runtimeOverlay) {
        applyRuntimeOverlay(res.runtimeOverlay, engineRef.current, {
          fallbackSourceNpc: { id: cur!.entity.id, name: cur!.entity.name },
        });
      }
      const hero = PLAYER_CHARACTERS[snapshotSourceRef.current.character];
      const nextHistory = [
        ...(cur!.freeHistory ?? []),
        { role: "player" as const, text: msg },
        { role: "npc" as const, text: String(res.reply) },
      ];

      const nextFlagsMap: Record<string, boolean> = { ...snapshotSourceRef.current.flags };
      for (const f of newFlags) nextFlagsMap[f] = true;
      const curInv = snapshotSourceRef.current.inventory;
      const isDone = Boolean(cur!.entity.completedIfFlag && nextFlagsMap[cur!.entity.completedIfFlag]);
      const curNode = cur!.entity.dialogue[cur!.nodeIndex] ?? cur!.entity.dialogue[0];
      const curHasChoices =
        !(isDone && cur!.nodeIndex === 0) &&
        (curNode?.choices ?? []).some((c) => choiceMatchesState(c, nextFlagsMap, curInv));

      const turnsToLog: DialogueTurn[] = [];
      if (cur!.replyText) {
        const sp = cur!.replySpeaker ?? cur!.entity.name;
        turnsToLog.push({
          role: cur!.replyRole ?? detectSpeakerRole(sp, cur!.entity, snapshotSourceRef.current.character),
          speaker: sp,
          title: cur!.replySpeakerTitle,
          text: cur!.replyText,
        });
      } else if (cur!.phase === "speech") {
        const curText = isDone && cur!.entity.afterDialogue && cur!.nodeIndex === 0
          ? cur!.entity.afterDialogue
          : (curNode?.text ?? "");
        if (curText.trim()) {
          const sp = curNode?.speaker ?? cur!.entity.name;
          turnsToLog.push({
            role: detectSpeakerRole(sp, cur!.entity, snapshotSourceRef.current.character),
            speaker: sp,
            title: curNode?.title ?? cur!.entity.title,
            text: curText,
          });
        }
      }
      turnsToLog.push({ role: "player", speaker: hero.name, text: msg });
      pushDialogueLog(turnsToLog, cur!.pendingDivider);

      const returnToChoices = Boolean(
        cur!.pendingReturnToChoices ||
        cur!.phase === "choices" ||
        (!cur!.replyText && curHasChoices),
      );
      let nextNodeAfterReply: number | undefined;
      if (cur!.pendingNextNode !== undefined) {
        nextNodeAfterReply = cur!.pendingNextNode;
      } else if (returnToChoices) {
        nextNodeAfterReply = cur!.nodeIndex;
      } else {
        const autoNext = !(isDone && cur!.nodeIndex === 0)
          ? resolveNextDialogueNodeIndex(cur!.entity.dialogue, cur!.nodeIndex)
          : -1;
        nextNodeAfterReply = autoNext >= 0 ? autoNext : undefined;
      }

      setActiveDialogue({
        ...cur!,
        phase: "speech",
        pendingDivider: undefined,
        replyText: String(res.reply),
        replySpeaker: cur!.entity.name,
        replySpeakerTitle: cur!.entity.title,
        replyRole: "npc",
        pendingNextNode: nextNodeAfterReply,
        pendingReturnToChoices: returnToChoices,
        freeHistory: nextHistory,
        pendingDepartures: deferredDepartures,
      });
    } finally {
      if (freeDialogueAbortRef.current?.controller === controller) {
        freeDialogueAbortRef.current = null;
        setFreeInputBusy(false);
      }
    }
  }

  function applyStaticMechanicActionFallback(act: MechanicActionDef) {
    if (act.gaugeDelta) {
      const gaugeDefs = new Map<string, { min?: number; max?: number; initial?: number }>();
      for (const m of Object.values(snapshotSourceRef.current.compiledMechanics)) {
        for (const g of m.gauges ?? []) gaugeDefs.set(g.id, g);
      }
      setGaugeValues((prev) => {
        const next = { ...prev };
        for (const [gid, delta] of Object.entries(act.gaugeDelta!)) {
          const def = gaugeDefs.get(gid);
          const lo = def?.min ?? Number.NEGATIVE_INFINITY;
          const hi = def?.max ?? Number.POSITIVE_INFINITY;
          const cur = next[gid] ?? def?.initial ?? 0;
          next[gid] = Math.max(lo, Math.min(hi, cur + delta));
        }
        return next;
      });
    }
    if (act.giveItem) {
      const it = act.giveItem;
      setInventory((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]));
    }
    const newFlags: string[] = [];
    if (act.setFlag) newFlags.push(act.setFlag);
    executeWorldEffects(act.effects, { sourceLabel: `执行机制动作「${act.name}」` }, newFlags);
    if (newFlags.length) {
      setFlags((prev) => {
        const next = { ...prev };
        for (const f of newFlags) next[f] = true;
        return next;
      });
    }
    postPlayerEvent({
      type: "mechanic_action",
      cx: snapshotSourceRef.current.playerCoord.cx,
      cy: snapshotSourceRef.current.playerCoord.cy,
      effects: act.effects,
      extraFlags: newFlags,
      summary: `执行机制动作「${act.name}」${newFlags.length ? ` [flags:${newFlags.join(",")}]` : ""}`,
      payload: { actionId: act.id, gaugeDelta: act.gaugeDelta, flagsSet: newFlags },
    });
    showBanner(act.logMessage);
  }

  function handleExecuteMechanicAction(act: MechanicActionDef) {
    const mechs = Object.values(snapshotSourceRef.current.compiledMechanics);
    const ownerMech = mechs.find((m) => (m.actions ?? []).some((a) => a.id === act.id));
    const isExecutable = Boolean(
      ownerMech &&
        (act.hasRun ||
          ownerMech.executableActions?.includes(act.id) ||
          ownerMech.executableActions?.includes("*") ||
          ownerMech.sourcePath),
    );
    if (!isExecutable || !ownerMech) {
      applyStaticMechanicActionFallback(act);
      return;
    }
    void fetch("/api/mechanics/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mechanicId: ownerMech.id,
        actionId: act.id,
        snapshot: buildPlayerSnapshot(),
        context: buildAgentUIContext(),
      }),
    })
      .then((r) => r.json())
      .then((res) => {
        if (res?.ok) {
          applyMechanicPatch(res.patch as MechanicPatchResult | undefined, {
            namespaceId: ownerMech.id,
            sourceLabel: `执行机制动作「${act.name}」`,
            customState: res.customState,
            combatModifiers: res.combatModifiers,
            runtimeOverlay: res.runtimeOverlay,
          });
          if (!res.patch?.banner && !res.patch?.logMessage && act.logMessage) {
            showBanner(act.logMessage);
          }
        } else if (res?.error) {
          showBanner(`⚠ ${String(res.error)}`);
        } else {
          applyStaticMechanicActionFallback(act);
        }
      })
      .catch(() => {
        applyStaticMechanicActionFallback(act);
      });
  }

  async function handleInvokeAgent(mode: "replan_story" | "regenerate_chunk" | "create_growth") {
    if (!llmCfg.hasKey) {
      showBanner("请先在 Agent 配置中填入可用的 API Key");
      return;
    }
    setAgentBusy(true);
    try {
      const res = await fetch("/api/agent/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          cx: playerCoord.cx,
          cy: playerCoord.cy,
          flags,
          prompt: customGrowthPrompt.trim() || undefined,
        }),
      }).then((r) => r.json()).catch(() => null);

      if (!res?.ok) {
        showBanner(`⚠ Agent 调用未成功：${res?.error ?? "请查看造物日志"}`);
        return;
      }
      if (res.compiled) {
        if (res.compiled.story) setStory(res.compiled.story);
        if (res.compiled.regions) setRegions(res.compiled.regions);
        if (res.compiled.mechanics) setCompiledMechanics(res.compiled.mechanics);
        if (res.compiled.encounters) setCompiledEncounters(res.compiled.encounters);
        if (res.compiled.panels) {
          setCompiledPanels(res.compiled.panels);
          setUnlockedPanels((prev) => Array.from(new Set([...prev, ...Object.keys(res.compiled.panels)])));
        }
      }
      const nextAssets = res.assets ?? res.compiled?.assets;
      if (nextAssets) syncCustomAssets(nextAssets);
      if (res.chunk && engineRef.current) {
        engineRef.current.mountChunk(res.chunk, "ripple");
        setChunks((prev) => ({ ...prev, [chunkKey(res.chunk.cx, res.chunk.cy)]: res.chunk }));
      }
      if (res.commits) setCommits(res.commits);
      if (res.head) syncHeadAndDisarmStaleGuard(res.head);
      if (res.files) setRepoFiles(res.files);
      if (res.snapshot) persistRepoSnapshot(res.snapshot);
      if (mode === "create_growth" && res.panel) {
        setCustomGrowthPrompt("");
        if (res.panel.overrideSlot === "minimap") {
          setMapExpanded(true);
        } else if (res.panel.overrideSlot === "quests") {
          setJournalTab(res.panel.hasRender && (res.panel.overrideMode ?? "replace") === "replace" ? "story" : "override");
          setDrawer("journal");
        } else if (!res.panel.overrideSlot) {
          setDrawer(res.panel.id);
        }
        showBanner(`✔ Agent 已生成并热挂载「${res.panel.title}」`);
      } else if (mode === "replan_story") {
        showBanner("✔ 总导演 Agent 已更新世界区域布局与剧本");
      } else {
        showBanner(`✔ 建造师 Agent 已更新区块 (${playerCoord.cx},${playerCoord.cy})`);
      }
    } finally {
      setAgentBusy(false);
    }
  }

  async function handleRollback(targetId?: string, reason = "玩家手动触发回滚") {
    const res = await fetch("/api/repo/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId, reason }),
    }).then((r) => r.json()).catch(() => null);
    if (res?.ok && engineRef.current) {
      if (res.noop === true) {
        showBanner("已处于初始版本，无可继续撤回的变更");
        return;
      }
      applyServerState(res, engineRef.current, "instant");
      if (res.snapshot) persistRepoSnapshot(res.snapshot);
      void appendJournal("rollback", { head: res.head, reason });
      showBanner(`↺ 已安全回滚至提交 ${String(res.head).slice(0, 8)}`);
    } else if (res && !res.ok && res.error) {
      showBanner(`⚠ ${String(res.error)}`);
    }
  }

  async function handleOpenRepoFile(path: string) {
    const res = await fetch(`/api/repo/file?path=${encodeURIComponent(path)}`).then((r) => r.json()).catch(() => null);
    if (res?.files) setRepoFiles(res.files);
    setViewingFile({ path, content: res?.content ?? "(空)" });
  }

  const selectedGame = games.find((g) => g.id === selectedGameId) ?? games[0];
  const curChunk = chunks[chunkKey(playerCoord.cx, playerCoord.cy)];
  const curRegion = regions?.regions.find((r) => r.id === curChunk?.region);
  const lastTrace = traces[traces.length - 1];
  const canStartNew = llmCfg.hasKey || apiKeyInput.trim().length > 0;

  const panelsList = Object.values(compiledPanels);
  const hudOverridePanel = panelsList.find((p) => p.overrideSlot === "hud") ?? null;
  const combatOverridePanel = panelsList.find((p) => p.overrideSlot === "combat") ?? null;
  const dialogueOverridePanel = panelsList.find((p) => p.overrideSlot === "dialogue") ?? null;

  const uiStateVersion = [
    head,
    playerCoord.cx,
    playerCoord.cy,
    playerCoord.tx,
    playerCoord.ty,
    Object.keys(flags).filter((k) => flags[k]).length,
    inventory.length,
    clues.length,
    activeVisibleQuests.length,
    activeQuestStep?.id ?? "",
    activeDialogue ? `${activeDialogue.sessionId}:${activeDialogue.nodeIndex}:${activeDialogue.phase}` : "",
    overworldCombatSnap ? `${Math.round(overworldCombatSnap.hp)}:${Math.round(overworldCombatSnap.spirit)}:${overworldCombatSnap.localEnemyCount}` : "",
    uiRenderTick,
  ].join("|");

  function renderAgentUIPanel(
    panel: UIPanelDef,
    slot?: string,
    opts?: { compact?: boolean; extraContext?: Record<string, unknown> },
  ) {
    return (
      <AgentUIRenderer
        panel={panel}
        slot={slot ?? panel.overrideSlot}
        stateVersion={uiStateVersion}
        contextBuilder={() => buildAgentUIContext(opts?.extraContext)}
        onPatch={handleAgentUIPatch}
        compact={opts?.compact}
        renderLegacySection={(sec) =>
          renderPanelSections([sec], {
            panel,
            compiledMechanics,
            gaugeValues,
            inventory,
            clues,
            story,
            dynamicQuests: combinedDynamicQuests,
            discoveredQuestIds,
            chunks,
            regions,
            departedEntityIds,
            playerCoord,
            flags,
            onExecuteMechanicAction: handleExecuteMechanicAction,
          })
        }
      />
    );
  }

  return (
    <div style={{ width: "100%", height: "100%", position: "relative" }}>
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%", display: "block" }} />

      {/* R2-7 / R3-2：统一顶部通知栈（打开大地图/手账/抽屉/对话历史/弹幕战时主动退让，绝不浮在弹窗上方） */}
      {!mapExpanded && !drawer && !activeBattle && !showDialogueHistory && (bannerMsg || (!inTitle && questToasts.length > 0)) && (
        <div className="top-notice-stack" data-testid="top-notice-stack">
          {!inTitle && questToasts.length > 0 && (
            <div data-testid="botw-quest-toast-stack" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8, width: "100%" }}>
              {questToasts.map((t) => (
                <div
                  key={t.key}
                  className="botw-quest-toast"
                  data-testid="botw-quest-toast"
                  onClick={() => {
                    setQuestToasts((prev) => prev.filter((x) => x.key !== t.key));
                    setJournalTab("story");
                    setDrawer("journal");
                  }}
                >
                  <div className="botw-toast-kicker">「{t.category}」</div>
                  <div className="botw-toast-title">{t.title}</div>
                  {t.sourceNpcName && (
                    <div className="botw-toast-source">来自 {t.sourceNpcName}</div>
                  )}
                </div>
              ))}
            </div>
          )}

          {bannerMsg && (
            <div className="pixel-panel top-banner-pill" data-testid="top-banner-msg">
              {bannerMsg}
            </div>
          )}
        </div>
      )}

      {/* 章节 / 区域标题卡（纯展示，不拦截输入） */}
      {titleCard && !inTitle && !mapExpanded && !drawer && !activeBattle && (
        <div key={titleCard.key} className={`scene-title-card scene-title-card-${titleCard.kind}`} data-testid="title-card">
          {titleCard.kicker && <div className="scene-title-card-kicker">{titleCard.kicker}</div>}
          <div className="scene-title-card-title">{titleCard.title}</div>
          {titleCard.sub && <div className="scene-title-card-sub">{titleCard.sub}</div>}
        </div>
      )}

      {/* PT-5：后台 LLM 401/402 等致命鉴权/余额错误时给出清晰克制的非阻塞提示（遵守 SEED_SCOPE.md §6） */}
      {llmError && !llmErrorDismissed && (
        <div className="llm-fatal-banner" role="alert" data-testid="llm-fatal-banner">
          <span>
            ⚠ {llmError.message}
          </span>
          <div className="llm-fatal-banner-actions">
            {!inTitle && (
              <button
                type="button"
                className="pixel-btn"
                style={{ fontSize: 11, padding: "3px 8px" }}
                onClick={() => {
                  setMapExpanded(false);
                  setDrawer("settings");
                }}
              >
                Agent 配置
              </button>
            )}
            <button
              type="button"
              className="pixel-btn"
              style={{ fontSize: 11, padding: "3px 8px" }}
              onClick={() => setLlmErrorDismissed(true)}
            >
              知道了
            </button>
          </div>
        </div>
      )}

      {/* ───────── 标题选作画面（简洁东方氛围，模型配置按需折叠） ───────── */}
      {inTitle && (
        <div className="title-backdrop">
          <div className="pixel-panel title-card" style={{ width: "min(620px, 92vw)" }}>
            <div className="title-header">
              <div>
                <div className="title-main">東方幻想郷生長譚</div>
                <div className="title-sub">Living Gensokyo</div>
              </div>
              <button
                type="button"
                className="pixel-btn"
                style={{ fontSize: 11.5, padding: "4px 9px" }}
                onClick={() => setShowTitleConfig((v) => !v)}
              >
                {llmCfg.hasKey ? `⚙ ${llmCfg.model}` : "⚙ 配置 API Key"}
              </button>
            </div>

            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              <select
                className="pixel-select"
                style={{ flex: 1, minWidth: 240 }}
                value={selectedGameId}
                onChange={(e) => setSelectedGameId((e.target as HTMLSelectElement).value)}
              >
                {games.map((g) => (
                  <option key={g.id} value={g.id}>
                    {`TH${String(g.number).padStart(2, "0")} · ${g.titleZh}（${g.incident}）`}
                  </option>
                ))}
              </select>

              <div style={{ display: "flex", gap: 6 }}>
                <button
                  className={`pixel-btn ${character === "reimu" ? "primary" : ""}`}
                  onClick={() => setCharacter("reimu")}
                >
                  博丽灵梦
                </button>
                <button
                  className={`pixel-btn ${character === "marisa" ? "primary" : ""}`}
                  onClick={() => setCharacter("marisa")}
                >
                  雾雨魔理沙
                </button>
              </div>
            </div>

            {selectedGame && (
              <div style={{ padding: "10px 12px", background: "rgba(12, 8, 18, 0.65)", border: "1px solid rgba(228, 182, 92, 0.28)" }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: "var(--gold)" }}>
                  《{selectedGame.titleZh}》 · {selectedGame.incident}
                  <span style={{ fontSize: 11.5, fontWeight: 400, color: "var(--parchment-dim)", marginLeft: 8 }}>
                    {selectedGame.titleJa}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, lineHeight: 1.6, color: "var(--parchment)", marginTop: 4 }}>
                  {selectedGame.tagline}
                </div>
              </div>
            )}

            {(!llmCfg.hasKey || showTitleConfig) && (() => {
              const activePreset = LLM_PRESETS.find((p) => p.id === selectedPresetId) ?? LLM_PRESETS[0];
              return (
                <div className="llm-onboarding-box">
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <select
                      className="pixel-select"
                      style={{ flex: 1, minWidth: 210, fontSize: 12, padding: "5px 8px" }}
                      value={selectedPresetId}
                      onChange={(e) => handleSelectLLMPreset((e.target as HTMLSelectElement).value)}
                    >
                      {LLM_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>{p.label}</option>
                      ))}
                    </select>
                    {activePreset.keyUrl && (
                      <a
                        className="pixel-btn llm-link-btn"
                        href={activePreset.keyUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        去获取 Key ↗
                      </a>
                    )}
                    <button
                      type="button"
                      className="pixel-btn"
                      style={{ fontSize: 11.5, padding: "5px 9px" }}
                      onClick={() => setShowKeyGuide((v) => !v)}
                    >
                      {showKeyGuide ? "收起教程" : "新手教程"}
                    </button>
                  </div>

                  {activePreset.models.length > 0 && (() => {
                    const isPresetModel = !customModelMode && activePreset.models.some((m) => m.id === llmCfg.model);
                    return (
                      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <select
                          className="pixel-select"
                          style={{ flex: 1, minWidth: 200, fontSize: 12, padding: "5px 8px" }}
                          value={isPresetModel ? llmCfg.model : "__custom__"}
                          onChange={(e) => {
                            const val = (e.target as HTMLSelectElement).value;
                            setLlmTestState({ status: "idle" });
                            if (val === "__custom__") {
                              setCustomModelMode(true);
                              setShowAdvancedLlm(true);
                            } else {
                              setCustomModelMode(false);
                              setLlmCfg((prev) => ({ ...prev, model: val }));
                            }
                          }}
                        >
                          {activePreset.models.map((m) => (
                            <option key={m.id} value={m.id}>{m.label}</option>
                          ))}
                          <option value="__custom__">自定义模型 ID…</option>
                        </select>
                        {!isPresetModel && (
                          <input
                            className="pixel-input"
                            style={{ flex: 1, minWidth: 160, fontSize: 12, padding: "5px 8px" }}
                            placeholder="输入模型 ID，如 gemini-4-hydrogen"
                            value={llmCfg.model}
                            onInput={(e) => {
                              setLlmCfg((prev) => ({ ...prev, model: (e.target as HTMLInputElement).value }));
                              setLlmTestState({ status: "idle" });
                            }}
                          />
                        )}
                      </div>
                    );
                  })()}

                  {showKeyGuide && (
                    <div className="llm-guide-steps">
                      <div>1. 点上方「去获取 Key ↗」登录/注册（{activePreset.guide}）</div>
                      <div>2. 在平台页面新建一个密钥并复制（如 <code>sk-...</code> 或 <code>AIza...</code>）</div>
                      <div>3. 粘贴到下方输入框，点「测试连接」通过即可点「开始游戏」</div>
                      <div className="llm-guide-note">密钥只保存在你自己的电脑本地，不会上传给开发者。</div>
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    <input
                      ref={apiKeyInputRef}
                      type={showApiKey ? "text" : "password"}
                      className="pixel-input"
                      style={{ flex: 2, minWidth: 190, fontSize: 12, padding: "6px 8px" }}
                      placeholder={llmCfg.hasKey ? "已配置 API Key（留空保持不变）" : "粘贴 API Key（sk-... 或 AIza...）"}
                      value={apiKeyInput}
                      onInput={(e) => {
                        setApiKeyInput((e.target as HTMLInputElement).value);
                        setTitleError(null);
                        setLlmTestState({ status: "idle" });
                      }}
                    />
                    <button
                      type="button"
                      className="pixel-btn"
                      style={{ fontSize: 11.5, padding: "5px 8px" }}
                      onClick={() => setShowApiKey((v) => !v)}
                    >
                      {showApiKey ? "隐藏" : "显示"}
                    </button>
                    <button
                      type="button"
                      className="pixel-btn"
                      disabled={llmTestState.status === "testing"}
                      onClick={() => void handleTestLLMConnection()}
                    >
                      {llmTestState.status === "testing" ? "测试中…" : "测试连接"}
                    </button>
                    <button type="button" className="pixel-btn" onClick={() => void handleSaveLLMSettings(false)}>保存</button>
                  </div>

                  {llmTestState.status !== "idle" && llmTestState.message && (
                    <div className={llmTestState.status === "ok" ? "llm-test-ok" : llmTestState.status === "err" ? "llm-test-err" : "llm-guide-note"}>
                      {llmTestState.status === "ok" ? "✔ " : llmTestState.status === "err" ? "⚠ " : ""}
                      {llmTestState.message}
                    </div>
                  )}
                  {titleError && (
                    <div className="llm-test-err">
                      ⚠ {titleError}
                    </div>
                  )}

                  <div>
                    <button
                      type="button"
                      className="quest-board-icon-btn"
                      onClick={() => setShowAdvancedLlm((v) => !v)}
                    >
                      {showAdvancedLlm ? "▾ 收起高级设置" : "▸ 高级设置（接口地址 / 模型名）"}
                    </button>
                    {(showAdvancedLlm || selectedPresetId === "custom") && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                        <input
                          className="pixel-input"
                          style={{ flex: 2, minWidth: 180, fontSize: 11.5, padding: "5px 7px" }}
                          placeholder="接口地址，如 https://api.deepseek.com"
                          value={llmCfg.baseUrl}
                          onInput={(e) => {
                            const nextUrl = (e.target as HTMLInputElement).value;
                            setLlmCfg({ ...llmCfg, baseUrl: nextUrl });
                            setLlmTestState({ status: "idle" });
                          }}
                        />
                        <input
                          className="pixel-input"
                          style={{ flex: 1, minWidth: 130, fontSize: 11.5, padding: "5px 7px" }}
                          placeholder="模型名，如 deepseek-chat / gemini-4-neon"
                          value={llmCfg.model}
                          onInput={(e) => {
                            setLlmCfg({ ...llmCfg, model: (e.target as HTMLInputElement).value });
                            setLlmTestState({ status: "idle" });
                          }}
                        />
                        <select
                          className="pixel-select"
                          style={{ fontSize: 11.5, padding: "5px 7px" }}
                          value={llmCfg.apiMode}
                          onChange={(e) => {
                            setLlmCfg({ ...llmCfg, apiMode: (e.target as HTMLSelectElement).value as "chat" | "responses" | "google" });
                            setLlmTestState({ status: "idle" });
                          }}
                        >
                          <option value="chat">/chat/completions</option>
                          <option value="responses">/responses</option>
                          <option value="google">Gemini 原生 API</option>
                        </select>
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 4 }}>
              {savedCheckpoint ? (
                <>
                  <button className="pixel-btn" onClick={() => void handleStartNewCampaign()}>
                    开始新游戏
                  </button>
                  <button
                    className="pixel-btn primary"
                    style={{ fontSize: 14.5, padding: "8px 22px" }}
                    onClick={() => void handleContinueSaved()}
                  >
                    继续存档（{savedCheckpoint.character === "reimu" ? "博丽灵梦" : "雾雨魔理沙"}）
                  </button>
                </>
              ) : (
                <button
                  className="pixel-btn primary"
                  style={{ fontSize: 14.5, padding: "8px 22px", opacity: canStartNew ? 1 : 0.6 }}
                  onClick={() => void handleStartNewCampaign()}
                >
                  {canStartNew ? "开始游戏" : "请先配置 API Key"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ───────── 游玩中极简像素 RPG HUD（90%+ 画面还给像素世界） ───────── */}
      {!inTitle && (
        <>
          {/* 左上：无框极简地名 + BotW 单任务追踪卡（支持 overrideSlot: "hud" 与 "quests" 真替换/增强） */}
          {!activeDialogue && !activeBattle && (
            <div className="hud-top-left hud-minimal-left">
              {hudOverridePanel?.hasRender &&
              (hudOverridePanel.overrideMode ?? "replace") === "replace" &&
              !useDefaultHudOverride ? (
                <div className="pixel-panel" data-testid="hud-agent-override" style={{ padding: "6px 8px", minWidth: 180, maxWidth: 280 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, marginBottom: 4 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--gold)" }}>{hudOverridePanel.title}</span>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button
                        type="button"
                        className="quest-board-icon-btn"
                        onClick={() => setUseDefaultHudOverride(true)}
                      >
                        默认
                      </button>
                      <button
                        type="button"
                        className="quest-board-icon-btn"
                        onClick={() => {
                          setDrawer("trace");
                          void handleOpenRepoFile(hudOverridePanel.sourcePath ?? `ui/${hudOverridePanel.id}.ui.ts`);
                        }}
                      >
                        源码
                      </button>
                    </div>
                  </div>
                  {renderAgentUIPanel(hudOverridePanel, "hud", { compact: true })}
                </div>
              ) : (
                <>
                  <div className="hud-location-name" data-testid="hud-location-name">
                    {curChunk?.title ?? curRegion?.name ?? ""}
                    {hudOverridePanel?.hasRender && (hudOverridePanel.overrideMode ?? "replace") === "replace" && useDefaultHudOverride && (
                      <button
                        type="button"
                        className="quest-board-icon-btn"
                        style={{ marginLeft: 8 }}
                        onClick={() => setUseDefaultHudOverride(false)}
                      >
                        Agent HUD
                      </button>
                    )}
                  </div>

                  <QuestTrackerCard
                    story={story}
                    dynamicQuests={combinedDynamicQuests}
                    discoveredQuestIds={effectiveDiscoveredQuestIds}
                    questProvenance={questProvenance}
                    chunks={chunks}
                    regions={regions}
                    departedEntityIds={departedEntityIds}
                    flags={flags}
                    playerCoord={playerCoord}
                    pinnedQuestId={pinnedQuestId}
                    onPinQuest={handlePinQuest}
                    onUntrackQuest={handleUntrackQuest}
                    compiledMechanics={compiledMechanics}
                    compiledPanels={compiledPanels}
                    renderQuestOverride={(panel, opts) =>
                      renderAgentUIPanel(panel, "quests", { compact: opts.surface === "card", extraContext: opts })
                    }
                    onOpenSource={(filePath) => {
                      setDrawer("trace");
                      void handleOpenRepoFile(filePath);
                    }}
                    onOpenJournal={(tab) => {
                      if (tab) setJournalTab(tab);
                      setMapExpanded(false);
                      setDrawer("journal");
                    }}
                  />

                  {hudOverridePanel?.hasRender && hudOverridePanel.overrideMode === "augment" && (
                    <div className="pixel-panel" data-testid="hud-agent-augment" style={{ padding: "6px 8px", marginTop: 6, maxWidth: 280 }}>
                      {renderAgentUIPanel(hudOverridePanel, "hud", { compact: true })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* 右上：极简工具条（手账 + Agent 扩展面板 + ☰ 系统菜单）紧贴小地图左侧 */}
          {!activeDialogue && !activeBattle && (
            <div className="hud-top-right hud-minimal-right">
              <button
                className={`hud-chip-btn ${drawer === "journal" ? "active" : ""}`}
                title="手账 [J]"
                onClick={() => {
                  setMapExpanded(false);
                  setDrawer(drawer === "journal" ? null : "journal");
                }}
              >
                手账
                {Object.keys(compiledMechanics).length > 0 && (
                  <span className="hud-chip-dot" />
                )}
              </button>
              {unlockedPanels
                .filter((pid) => {
                  const pDef = compiledPanels[pid];
                  return Boolean(pDef) && !pDef.overrideSlot;
                })
                .map((pid) => {
                  const pDef = compiledPanels[pid];
                  return (
                    <button
                      key={pid}
                      className={`hud-chip-btn ${drawer === pid ? "active" : ""} ${newlyMountedPanel === pid ? "newly-mounted" : ""}`}
                      onClick={() => {
                        setMapExpanded(false);
                        setDrawer(drawer === pid ? null : pid);
                      }}
                    >
                      {pDef.buttonLabel}
                    </button>
                  );
                })}
              <button
                className={`hud-chip-btn ${drawer === "menu" ? "active" : ""}`}
                title="系统菜单 [Esc]"
                onClick={() => {
                  setMapExpanded(false);
                  setDrawer(drawer === "menu" ? null : "menu");
                }}
              >
                ☰
              </button>
            </div>
          )}

          {/* 经典 RPG 双人立绘对话窗（对方说话与己方选项分离，说话侧亮起、另一侧略暗，极简输入框常驻底部） */}
          {activeDialogue && (() => {
            const {
              entity,
              phase,
              pendingDivider,
              replyText,
              replySpeaker,
              replySpeakerTitle,
              replyRole,
              pendingNextNode,
              pendingReturnToChoices,
            } = activeDialogue;
            const isDone = Boolean(entity.completedIfFlag && flags[entity.completedIfFlag]);
            const node = entity.dialogue[activeDialogue.nodeIndex] ?? entity.dialogue[0];
            const displayText = replyText
              ? replyText
              : isDone && entity.afterDialogue && activeDialogue.nodeIndex === 0
                ? entity.afterDialogue
                : (node?.text ?? "");
            const activeSpeaker = replyText ? (replySpeaker ?? entity.name) : (node?.speaker ?? entity.name);
            const activeTitle = replyText ? replySpeakerTitle : (node?.title ?? entity.title);
            const visibleChoices = (node?.choices ?? []).filter(choiceAvailable);
            const hasNodeChoices =
              !replyText && !(isDone && activeDialogue.nodeIndex === 0) && visibleChoices.length > 0;
            const showChoices = !replyText && phase === "choices" && hasNodeChoices;
            const autoNextNodeIndex =
              !hasNodeChoices && !replyText && !(isDone && activeDialogue.nodeIndex === 0)
                ? resolveNextDialogueNodeIndex(entity.dialogue, activeDialogue.nodeIndex)
                : -1;
            const canFreeTalk = entity.kind === "npc" || entity.kind === "boss";
            const canAdvance = Boolean(
              (replyText && pendingNextNode !== undefined) ||
              (!replyText && !showChoices && (hasNodeChoices || autoNextNodeIndex >= 0)),
            );
            const handleAdvance = () => {
              if (replyText && pendingNextNode !== undefined) {
                pushDialogueLog(
                  [{
                    role: replyRole ?? detectSpeakerRole(activeSpeaker, entity, character),
                    speaker: activeSpeaker,
                    title: activeTitle,
                    text: replyText,
                  }],
                  pendingDivider,
                );
                const nextPhase = pendingReturnToChoices
                  ? "choices"
                  : initialPhaseForNode(entity, pendingNextNode, flags, inventory);
                setActiveDialogue({
                  ...activeDialogue,
                  nodeIndex: pendingNextNode,
                  phase: nextPhase,
                  pendingDivider: undefined,
                  replyText: undefined,
                  replySpeaker: undefined,
                  replySpeakerTitle: undefined,
                  replyRole: undefined,
                  pendingNextNode: undefined,
                  pendingReturnToChoices: false,
                });
              } else if (!replyText && !showChoices && hasNodeChoices) {
                if (displayText.trim()) {
                  pushDialogueLog(
                    [{
                      role: detectSpeakerRole(activeSpeaker, entity, character),
                      speaker: activeSpeaker,
                      title: activeTitle,
                      text: displayText,
                    }],
                    pendingDivider,
                  );
                }
                setActiveDialogue({
                  ...activeDialogue,
                  phase: "choices",
                  pendingDivider: undefined,
                });
              } else if (!replyText && !showChoices && autoNextNodeIndex >= 0) {
                if (displayText.trim()) {
                  pushDialogueLog(
                    [{
                      role: detectSpeakerRole(activeSpeaker, entity, character),
                      speaker: activeSpeaker,
                      title: activeTitle,
                      text: displayText,
                    }],
                    pendingDivider,
                  );
                }
                const nextPhase = initialPhaseForNode(entity, autoNextNodeIndex, flags, inventory);
                setActiveDialogue({
                  ...activeDialogue,
                  nodeIndex: autoNextNodeIndex,
                  phase: nextPhase,
                  pendingDivider: undefined,
                  replyText: undefined,
                  pendingNextNode: undefined,
                  pendingReturnToChoices: false,
                });
              } else {
                closeDialogue();
              }
            };
            return (
              <DialogueBox
                character={character}
                entity={entity}
                speaker={activeSpeaker}
                speakerTitle={activeTitle}
                text={displayText}
                speakerRoleOverride={replyText ? replyRole : undefined}
                history={dialogueLog}
                showHistory={showDialogueHistory}
                choices={visibleChoices}
                showChoices={showChoices}
                canAdvance={canAdvance}
                advanceLabel={replyText && pendingReturnToChoices ? "回到选项 ▸" : "继续 ▸"}
                canFreeTalk={canFreeTalk}
                freeInputText={freeInputText}
                freeInputBusy={freeInputBusy}
                customAssets={customAssets}
                onSelectChoice={(ch) => void handleSelectChoice(ch)}
                onAdvance={handleAdvance}
                onClose={() => closeDialogue()}
                onToggleHistory={() => setShowDialogueHistory((v) => !v)}
                onFreeInputChange={setFreeInputText}
                onSendFreeInput={() => void handleSendFreeDialogue()}
                dialogueOverridePanel={dialogueOverridePanel}
                renderDialogueOverride={
                  dialogueOverridePanel?.hasRender
                    ? () => renderAgentUIPanel(dialogueOverridePanel, "dialogue", { compact: false })
                    : undefined
                }
                onOpenOverrideSource={(filePath) => {
                  closeDialogue();
                  setDrawer("trace");
                  void handleOpenRepoFile(filePath);
                }}
              />
            );
          })()}

          {/* 预置且可覆写的幻想乡手账抽屉（按 J 或点击任务卡打开） */}
          {drawer === "journal" && !activeBattle && (
            <GensokyoJournalDrawer
              story={story}
              dynamicQuests={combinedDynamicQuests}
              discoveredQuestIds={effectiveDiscoveredQuestIds}
              questProvenance={questProvenance}
              chunks={chunks}
              regions={regions}
              departedEntityIds={departedEntityIds}
              flags={flags}
              playerCoord={playerCoord}
              pinnedQuestId={pinnedQuestId}
              onPinQuest={handlePinQuest}
              onUntrackQuest={handleUntrackQuest}
              inventory={inventory}
              clues={clues}
              dialogueLog={dialogueLog}
              compiledMechanics={compiledMechanics}
              compiledPanels={compiledPanels}
              gaugeValues={gaugeValues}
              activeTab={journalTab}
              onChangeTab={setJournalTab}
              onClose={() => {
                setDrawer(null);
                blurActiveElement();
              }}
              onExecuteMechanicAction={handleExecuteMechanicAction}
              renderQuestOverride={(panel, opts) =>
                renderAgentUIPanel(panel, "quests", { compact: opts.surface === "card", extraContext: opts })
              }
              onOpenSource={(filePath) => {
                setDrawer("trace");
                void handleOpenRepoFile(filePath);
              }}
            />
          )}

          {/* 经典 RPG 系统菜单（Esc 或点击 ☰ 打开，收纳全部系统/开发选项） */}
          {drawer === "menu" && (
            <div className="pixel-panel sys-menu-drawer">
              <div className="sys-menu-title">系统菜单</div>
              <button className="sys-menu-item" onClick={() => setDrawer(null)}>继续游戏</button>
              <button className="sys-menu-item" onClick={() => { setMapExpanded(false); setDrawer("journal"); }}>
                幻想乡手账 <span className="sys-menu-key">J</span>
              </button>
              <button className="sys-menu-item" onClick={() => { setDrawer(null); setMapExpanded(true); }}>
                世界大地图 <span className="sys-menu-key">M</span>
              </button>
              <div className="sys-menu-sep" />
              <button className="sys-menu-item" onClick={() => setDrawer("saves")}>存档管理</button>
              <button className="sys-menu-item" onClick={() => setDrawer("settings")}>Agent 配置与画面</button>
              <button className="sys-menu-item" onClick={() => setDrawer("trace")}>
                造物日志与回滚 <span className="sys-menu-key">T</span>
              </button>
              <button className="sys-menu-item danger" onClick={() => { setDrawer(null); void handleRollback(); }}>
                ↺ 撤回最近一次 Agent 变更
              </button>
              <button className="sys-menu-item" onClick={() => setShowDebugHud((v) => !v)}>
                调试信息栏（瓦片 / 日志）<span className="sys-menu-key">{showDebugHud ? "开" : "关"}</span>
              </button>
              <div className="sys-menu-sep" />
              <button className="sys-menu-item" onClick={() => { setDrawer(null); setInTitle(true); }}>
                返回标题画面
              </button>
            </div>
          )}

          {/* 右侧通用动态面板宿主（仅渲染由 Agent 编写并通过 QuickJS 沙箱编译的 ui/*.ui.ts） */}
          {drawer && !["trace", "settings", "saves", "journal", "menu"].includes(drawer) && compiledPanels[drawer] && (() => {
            const pDef = compiledPanels[drawer];
            const mechId = pDef.mechanicId ?? drawer;
            const mDef = compiledMechanics[mechId];
            return (
              <div className="pixel-panel hud-drawer">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
                  <div style={{ fontWeight: 700, color: "var(--gold)", fontSize: 15 }}>{pDef.title}</div>
                  <span className="tag-pill" style={{ margin: 0, fontSize: 10.5 }}>🤖 Agent 生成界面</span>
                </div>
                {pDef.subtitle && (
                  <div style={{ fontSize: 11.5, color: "var(--parchment-dim)", marginTop: 2, marginBottom: 8 }}>
                    {pDef.subtitle}
                  </div>
                )}

                {pDef.hasRender && (
                  <div style={{ marginBottom: pDef.sections.length > 0 ? 8 : 0 }}>
                    {renderAgentUIPanel(pDef, "standalone", { compact: false })}
                  </div>
                )}

                {pDef.sections.length > 0 && renderPanelSections(pDef.sections, {
                  panel: pDef,
                  compiledMechanics,
                  gaugeValues,
                  inventory,
                  clues,
                  story,
                  dynamicQuests: combinedDynamicQuests,
                  discoveredQuestIds: effectiveDiscoveredQuestIds,
                  chunks,
                  regions,
                  departedEntityIds,
                  playerCoord,
                  flags,
                  onExecuteMechanicAction: handleExecuteMechanicAction,
                })}

                <div style={{ display: "flex", gap: 6, marginTop: 8, paddingTop: 6, borderTop: "1px dashed rgba(255,255,255,0.12)" }}>
                  <button className="pixel-btn" style={{ fontSize: 11 }} onClick={() => { setDrawer("trace"); void handleOpenRepoFile(`ui/${pDef.id}.ui.ts`); }}>
                    查看源码 (ui/{pDef.id}.ui.ts)
                  </button>
                  {mDef && (
                    <button className="pixel-btn" style={{ fontSize: 11 }} onClick={() => { setDrawer("trace"); void handleOpenRepoFile(`mechanics/${mechId}.ts`); }}>
                      查看规则 (mechanics/{mechId}.ts)
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {/* 系统抽屉 1：日志与回滚 */}
          {drawer === "trace" && (
            <div className="pixel-panel hud-drawer">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <span style={{ fontWeight: 700, color: "var(--gold)" }}>造物日志 & 仓库回滚</span>
                <span style={{ fontSize: 11, fontFamily: "var(--font-mono)" }}>
                  HEAD={head.slice(0, 8)} | STABLE={stable.slice(0, 8)}
                </span>
              </div>

              <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>提交历史（可随时回滚）：</div>
              <div style={{ maxHeight: 130, overflowY: "auto", marginBottom: 10 }}>
                {commits.map((c) => (
                  <div key={c.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, padding: "3px 0", borderBottom: "1px dashed rgba(255,255,255,0.08)" }}>
                    <span style={{ fontFamily: "var(--font-mono)" }}>
                      [{c.status === "stable" ? "✔" : c.status === "probation" ? "⏳" : "↩"}] {c.id.slice(0, 7)} {c.message.slice(0, 34)}
                    </span>
                    <button className="pixel-btn" style={{ padding: "2px 6px", fontSize: 10 }} onClick={() => void handleRollback(c.id, `回滚至 ${c.id.slice(0, 8)}`)}>
                      回滚至此
                    </button>
                  </div>
                ))}
              </div>

              <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>世界仓库源码文件：</div>
              <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 8 }}>
                {repoFiles
                  .filter((f) => f === "AGENTS.md" || f === "SEED_SCOPE.md" || f.startsWith("bible/") || f.startsWith("map/") || f.startsWith("mechanics/") || f.startsWith("encounters/") || f.startsWith("ui/") || f.startsWith("assets/"))
                  .map((f) => (
                    <button key={f} className="pixel-btn" style={{ fontSize: 11, padding: "3px 7px" }} onClick={() => void handleOpenRepoFile(f)}>
                      {f}
                    </button>
                  ))}
              </div>

              {viewingFile && (
                <pre style={{ background: "#0d0814", padding: 8, fontSize: 11, fontFamily: "var(--font-mono)", maxHeight: 180, overflow: "auto", border: "1px solid var(--gold-dim)" }}>
                  <div style={{ color: "var(--gold)", marginBottom: 4 }}>// {viewingFile.path}</div>
                  {viewingFile.content}
                </pre>
              )}

              <div style={{ fontSize: 12, color: "var(--gold)", margin: "8px 0 4px" }}>实时 Agent 工具调用流：</div>
              <div style={{ maxHeight: 200, overflowY: "auto" }}>
                {traces.slice().reverse().map((t) => (
                  <div key={t.id} className={`trace-item ${t.status}`}>
                    <div><b>[{t.agent}]</b> {t.action}</div>
                    <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{t.detail}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 系统抽屉 2：存档管理 */}
          {drawer === "saves" && (
            <div className="pixel-panel hud-drawer">
              <div style={{ fontWeight: 700, color: "var(--gold)", marginBottom: 8 }}>存档管理</div>
              <div style={{ fontSize: 12, color: "var(--parchment-dim)", marginBottom: 10, lineHeight: 1.55 }}>
                当前世界已挂载 {Object.keys(chunks).length} 个区块，提交指针 HEAD={head.slice(0, 8)}。
                位置、状态与世界快照会自动同步保存至本机磁盘存档目录与浏览器本地存储（IndexedDB + localStorage）。
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {savedCheckpoint && (
                  <div className="trace-item ok">
                    <div><b>最近存档</b>：{savedCheckpoint.gameId.toUpperCase()} · {savedCheckpoint.character === "reimu" ? "博丽灵梦" : "雾雨魔理沙"}</div>
                    <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>
                      更新于 {new Date(savedCheckpoint.updatedAt).toLocaleString()}
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button className="pixel-btn" onClick={() => setInTitle(true)}>新建 / 切换作品</button>
                  {savedCheckpoint && (
                    <button className="pixel-btn" onClick={() => void handleContinueSaved()}>重新加载存档</button>
                  )}
                  <button className="pixel-btn danger" onClick={handleClearSaves}>清除本地存档</button>
                </div>
              </div>
            </div>
          )}

          {/* 系统抽屉 3：Agent 配置与渲染设置 */}
          {drawer === "settings" && (
            <div className="pixel-panel hud-drawer">
              <div style={{ fontWeight: 700, color: "var(--gold)", marginBottom: 8 }}>Agent 配置与系统设置</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 12.5 }}>
                <div>
                  像素缩放：
                  {[2, 3, 4].map((z) => (
                    <button
                      key={z}
                      className="pixel-btn"
                      style={{ marginLeft: 6 }}
                      onClick={() => { if (engineRef.current) engineRef.current.zoom = z; }}
                    >
                      {z}x
                    </button>
                  ))}
                  <button className="pixel-btn" style={{ marginLeft: 8 }} onClick={() => engineRef.current?.reloadAssets()}>
                    热重载贴图
                  </button>
                </div>
                <div>
                  <div>模型平台预设：</div>
                  <select
                    className="pixel-select"
                    style={{ width: "100%", marginTop: 4 }}
                    value={selectedPresetId}
                    onChange={(e) => handleSelectLLMPreset((e.target as HTMLSelectElement).value)}
                  >
                    {LLM_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <div>API Base URL：</div>
                  <input
                    className="pixel-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={llmCfg.baseUrl}
                    onInput={(e) => {
                      setLlmCfg({ ...llmCfg, baseUrl: (e.target as HTMLInputElement).value });
                      setLlmTestState({ status: "idle" });
                    }}
                  />
                </div>
                <div>
                  <div>模型与接口模式：</div>
                  {(() => {
                    const settingsPreset = LLM_PRESETS.find((p) => p.id === selectedPresetId);
                    if (!settingsPreset || settingsPreset.models.length === 0) return null;
                    const matched = !customModelMode && settingsPreset.models.some((m) => m.id === llmCfg.model);
                    return (
                      <select
                        className="pixel-select"
                        style={{ width: "100%", marginTop: 4 }}
                        value={matched ? llmCfg.model : "__custom__"}
                        onChange={(e) => {
                          const val = (e.target as HTMLSelectElement).value;
                          setLlmTestState({ status: "idle" });
                          if (val === "__custom__") {
                            setCustomModelMode(true);
                          } else {
                            setCustomModelMode(false);
                            setLlmCfg({ ...llmCfg, model: val });
                          }
                        }}
                      >
                        {settingsPreset.models.map((m) => (
                          <option key={m.id} value={m.id}>{m.label}</option>
                        ))}
                        <option value="__custom__">自定义模型 ID…</option>
                      </select>
                    );
                  })()}
                  <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                    <input
                      className="pixel-input"
                      style={{ flex: 1 }}
                      value={llmCfg.model}
                      onInput={(e) => {
                        setLlmCfg({ ...llmCfg, model: (e.target as HTMLInputElement).value });
                        setLlmTestState({ status: "idle" });
                      }}
                    />
                    <select
                      className="pixel-select"
                      value={llmCfg.apiMode}
                      onChange={(e) => setLlmCfg({ ...llmCfg, apiMode: (e.target as HTMLSelectElement).value as "chat" | "responses" | "google" })}
                    >
                      <option value="chat">/chat/completions</option>
                      <option value="responses">/responses</option>
                      <option value="google">Gemini 原生 API</option>
                    </select>
                  </div>
                </div>
                <div>
                  <div>API Key（{llmCfg.hasKey ? "已配置" : "未配置"}）：</div>
                  <input
                    type={showApiKey ? "text" : "password"}
                    className="pixel-input"
                    style={{ width: "100%", marginTop: 4 }}
                    placeholder={llmCfg.hasKey ? "输入新值可覆盖" : "必填：sk-... 或 AIza..."}
                    value={apiKeyInput}
                    onInput={(e) => {
                      setApiKeyInput((e.target as HTMLInputElement).value);
                      setLlmTestState({ status: "idle" });
                    }}
                  />
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="pixel-btn"
                    disabled={llmTestState.status === "testing"}
                    onClick={() => void handleTestLLMConnection()}
                  >
                    {llmTestState.status === "testing" ? "测试中…" : "测试连接"}
                  </button>
                  <button type="button" className="pixel-btn primary" style={{ flex: 1 }} onClick={() => void handleSaveLLMSettings(false)}>保存配置</button>
                </div>
                {llmTestState.status !== "idle" && llmTestState.message && (
                  <div className={llmTestState.status === "ok" ? "llm-test-ok" : llmTestState.status === "err" ? "llm-test-err" : "llm-guide-note"}>
                    {llmTestState.status === "ok" ? "✔ " : llmTestState.status === "err" ? "⚠ " : ""}
                    {llmTestState.message}
                  </div>
                )}

                <div style={{ borderTop: "1px dashed rgba(255,255,255,0.15)", paddingTop: 8, marginTop: 4 }}>
                  <div style={{ fontWeight: 700, color: "var(--gold)", marginBottom: 6 }}>
                    手动唤醒 Agent（实时生成 · 零兜底）
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                    <button className="pixel-btn" disabled={agentBusy || !llmCfg.hasKey} onClick={() => void handleInvokeAgent("replan_story")}>
                      {agentBusy ? "运行中…" : "调用 Director 规划世界与剧本"}
                    </button>
                    <button className="pixel-btn" disabled={agentBusy || !llmCfg.hasKey} onClick={() => void handleInvokeAgent("regenerate_chunk")}>
                      {agentBusy ? "运行中…" : `调用 Builder 生成/更新 (${playerCoord.cx},${playerCoord.cy})`}
                    </button>
                  </div>
                  <input
                    className="pixel-input"
                    style={{ width: "100%", marginBottom: 6 }}
                    placeholder="向 Rulesmith + Interface 描述希望新增的规则或界面（留空由 Agent 自主决定）"
                    value={customGrowthPrompt}
                    onInput={(e) => setCustomGrowthPrompt((e.target as HTMLInputElement).value)}
                  />
                  <button className="pixel-btn primary" disabled={agentBusy || !llmCfg.hasKey} onClick={() => void handleInvokeAgent("create_growth")}>
                    {agentBusy ? "运行中…" : "调用 Rulesmith + Interface 生成新机制与新面板"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 右上角常驻极简小地图（对话时柔和半透、战斗时隐藏）与展开式大地图 */}
          <Minimap
            chunks={chunks}
            generatingChunkKeys={generatingChunkKeys}
            regions={regions}
            playerCoord={playerCoord}
            activeQuestStep={activeQuestStep}
            activeQuests={activeVisibleQuests}
            discoveredQuestIds={effectiveDiscoveredQuestIds}
            dynamicQuests={combinedDynamicQuests}
            onPinQuest={handlePinQuest}
            onUntrackQuest={handleUntrackQuest}
            compiledPanels={compiledPanels}
            compiledMechanics={compiledMechanics}
            customAssets={customAssets}
            flags={flags}
            departedEntityIds={departedEntityIds}
            castRelocations={castRelocations}
            inventory={inventory}
            clues={clues}
            gaugeValues={gaugeValues}
            story={story}
            expanded={mapExpanded}
            hideCorner={Boolean(activeBattle)}
            dimCorner={Boolean(activeDialogue)}
            onToggleExpanded={() => setMapExpanded((v) => !v)}
            onCloseExpanded={() => {
              setMapExpanded(false);
              blurActiveElement();
            }}
            onOpenSource={(filePath) => {
              setDrawer("trace");
              void handleOpenRepoFile(filePath);
            }}
            onExecuteMechanicAction={handleExecuteMechanicAction}
            renderMinimapOverride={(panel, opts) =>
              renderAgentUIPanel(panel, "minimap", { compact: !opts.expanded, extraContext: opts })
            }
          />

          {/* C-5：左下角《奇奇怪界》式大地图即时战斗轻量 HUD（支持 overrideSlot: "combat" 真替换/增强） */}
          {overworldCombatSnap && !activeDialogue && !activeBattle && !mapExpanded && (
            combatOverridePanel?.hasRender &&
            (combatOverridePanel.overrideMode ?? "replace") === "replace" &&
            !useDefaultCombatHud ? (
              <div className="combat-hud" data-testid="combat-hud-agent-override">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, marginBottom: 4 }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: "var(--gold)" }}>{combatOverridePanel.title}</span>
                  <div style={{ display: "flex", gap: 4 }}>
                    <button
                      type="button"
                      className="quest-board-icon-btn"
                      onClick={() => setUseDefaultCombatHud(true)}
                    >
                      默认
                    </button>
                    <button
                      type="button"
                      className="quest-board-icon-btn"
                      onClick={() => {
                        setDrawer("trace");
                        void handleOpenRepoFile(combatOverridePanel.sourcePath ?? `ui/${combatOverridePanel.id}.ui.ts`);
                      }}
                    >
                      源码
                    </button>
                  </div>
                </div>
                {renderAgentUIPanel(combatOverridePanel, "combat", { compact: true })}
              </div>
            ) : (
              <div>
                <CombatHud
                  character={character}
                  snapshot={overworldCombatSnap}
                  visible={true}
                />
                {combatOverridePanel?.hasRender &&
                  (combatOverridePanel.overrideMode ?? "replace") === "replace" &&
                  useDefaultCombatHud && (
                    <button
                      type="button"
                      className="pixel-btn"
                      style={{ position: "fixed", left: 12, bottom: 132, fontSize: 10, padding: "2px 6px", zIndex: 15 }}
                      onClick={() => setUseDefaultCombatHud(false)}
                    >
                      🤖 Agent 战斗界面
                    </button>
                  )}
                {combatOverridePanel?.hasRender && combatOverridePanel.overrideMode === "augment" && (
                  <div
                    className="pixel-panel"
                    data-testid="combat-hud-agent-augment"
                    style={{ position: "fixed", left: 12, bottom: 136, maxWidth: 260, padding: "6px 8px", zIndex: 15 }}
                  >
                    {renderAgentUIPanel(combatOverridePanel, "combat", { compact: true })}
                  </div>
                )}
              </div>
            )
          )}

          {/* C-6 / C-9：东方 Project 传统纵版 Boss STG 弹幕战全屏覆盖层 */}
          {activeBattle && (
            <StgBattleOverlay
              encounter={activeBattle.encounter}
              character={character}
              combatModifiers={combatModifiers}
              onVictory={handleBattleVictory}
              onRetreat={handleBattleRetreat}
              onSnapshotChange={(snap: StgSnapshot) => {
                stgDebugSnapshotRef.current = { ...snap };
              }}
            />
          )}

          {/* 底部默认完全留空；仅在系统菜单中主动开启调试栏时才显示瓦片与日志 */}
          {showDebugHud && !activeDialogue && !activeBattle && (
            <div className="hud-bottom-bar">
              {inspectInfo && inspectInfo.chunk && (
                <div className="pixel-panel" style={{ padding: "4px 8px", fontSize: 11 }}>
                  ({playerCoord.cx},{playerCoord.cy})·({inspectInfo.wx},{inspectInfo.wy})：
                  {TILE_BY_ID[inspectInfo.groundId ?? ""]?.name ?? inspectInfo.groundId}
                  {inspectInfo.overlayId ? ` · ${TILE_BY_ID[inspectInfo.overlayId]?.name ?? inspectInfo.overlayId}` : ""}
                  {inspectInfo.structureId ? ` · ${PREFAB_BY_ID[inspectInfo.structureId]?.name ?? customAssets[inspectInfo.structureId]?.name ?? inspectInfo.structureId}` : ""}
                  {" · "}{inspectInfo.passable ? "可通行" : "阻挡"}
                </div>
              )}

              {lastTrace && (
                <div className="pixel-panel" style={{ padding: "4px 8px", fontSize: 11, fontFamily: "var(--font-mono)", maxWidth: 420 }}>
                  [{lastTrace.agent}] {lastTrace.action}: {lastTrace.detail.slice(0, 56)}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
