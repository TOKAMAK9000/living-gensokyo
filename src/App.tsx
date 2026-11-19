/**
 * 東方幻想郷生長譚 ～ Living Gensokyo 主界面（Preact）。
 *
 * 严格遵守 seed/SEED_SCOPE.md：
 * - 固定系统外壳仅提供：新建/继续游戏、Agent 配置、存档管理、日志与回滚。
 * - 零离线/程序化兜底：新建游戏必须配置可用 API Key；不预置任务链、引导 NPC、
 *   固定战斗系统、固定罗盘、固定地图或固定玩法面板。
 * - 游戏内具体玩法界面完全由 Agent 编写 `ui/*.ui.ts` 经 QuickJS 沙箱编译后热插拔挂载。
 */

import { useEffect, useRef, useState } from "preact/hooks";
import { GameCanvasEngine, TileInspectInfo } from "./engine/canvas";
import {
  PlayerCheckpoint, appendJournal, checkAndArmBootSentinel, clearSavedProgress,
  loadCheckpointSync, loadRepoSnapshotFromIDB, markBootHealthy,
  saveCheckpointSync, saveRepoSnapshotToIDB,
} from "./persistence";
import {
  ChunkData, ClueDef, DialogueChoice, DynamicPanelId,
  ItemDef, MechanicActionDef, MechanicDef, MechanicId,
  RegionsData, StoryData, UIPanelDef, WorldEntity, chunkKey,
} from "../shared/world/types";
import { TILE_BY_ID } from "../shared/catalog/tiles";
import { PREFAB_BY_ID } from "../shared/catalog/prefabs";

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

export function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<GameCanvasEngine | null>(null);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);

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
  const [gaugeValues, setGaugeValues] = useState<Record<string, number>>({});
  const [customGrowthPrompt, setCustomGrowthPrompt] = useState("");
  const [agentBusy, setAgentBusy] = useState(false);

  // 实体交互宿主状态（仅在 Agent 生成实体后触发）
  const [nearbyPrompt, setNearbyPrompt] = useState<{ entity: WorldEntity; chunk: ChunkData } | null>(null);
  const [activeDialogue, setActiveDialogue] = useState<{ entity: WorldEntity; chunk: ChunkData; nodeIndex: number } | null>(null);

  const [drawer, setDrawer] = useState<DrawerTab>(null);
  const [repoFiles, setRepoFiles] = useState<string[]>([]);
  const [viewingFile, setViewingFile] = useState<{ path: string; content: string } | null>(null);

  const [llmCfg, setLlmCfg] = useState<{ hasKey: boolean; baseUrl: string; model: string; apiMode: "chat" | "responses" }>({
    hasKey: false, baseUrl: "https://api.deepseek.com", model: "deepseek-chat", apiMode: "chat",
  });
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [titleError, setTitleError] = useState<string | null>(null);

  function postTelemetry(type: string, cx: number, cy: number, detail: string) {
    void fetch("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, cx, cy, detail }),
    }).catch(() => {});
  }

  useEffect(() => {
    if (engineRef.current) engineRef.current.flags = flags;
  }, [flags]);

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
          postTelemetry("enter_chunk", cx, cy, `进入区块 (${cx},${cy})`);
        }
        return prev.cx === cx && prev.cy === cy && prev.tx === tx && prev.ty === ty ? prev : { cx, cy, tx, ty };
      });
    };
    engine.onInspectTile = (info) => setInspectInfo(info);
    engine.onNearbyEntityChange = (near) => setNearbyPrompt(near);
    engine.onInteractEntity = (entity, chunk) => {
      postTelemetry("interact", chunk.cx, chunk.cy, `交互实体 ${entity.name} (${entity.id})`);
      setActiveDialogue({ entity, chunk, nodeIndex: 0 });
    };
    engine.onWatchdogAnomaly = (reason) => {
      showBanner(`⚠ 守护进程：${reason}`);
    };

    engine.start();

    void (async () => {
      const [gRes, sRes] = await Promise.all([
        fetch("/api/games").then((r) => r.json()).catch(() => ({ games: [] })),
        fetch("/api/state").then((r) => r.json()).catch(() => null),
      ]);
      if (Array.isArray(gRes.games) && gRes.games.length) setGames(gRes.games);
      if (sRes) {
        applyServerState(sRes, engine, "instant");
        const boot = checkAndArmBootSentinel(sRes.head ?? "init");
        if (boot.crashLoopDetected) {
          showBanner("检测到上次未正常启动，已自动安全回滚至 STABLE");
          void handleRollback(sRes.stable, "启动哨兵检测到连续异常启动");
        } else {
          setTimeout(() => markBootHealthy(sRes.head ?? "init"), 3000);
        }
      }
    })();

    const es = new EventSource("/api/events");
    es.addEventListener("trace", (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as TraceItem;
      setTraces((prev) => [...prev.slice(-80), ev]);
    });
    es.addEventListener("chunk", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as { chunk: ChunkData; commitId: string; commits: CommitMeta[] };
      engine.mountChunk(data.chunk, "ripple");
      setChunks((prev) => ({ ...prev, [chunkKey(data.chunk.cx, data.chunk.cy)]: data.chunk }));
      setCommits(data.commits);
      setHead(data.commitId);
      void appendJournal("chunk_mount", { cx: data.chunk.cx, cy: data.chunk.cy, commit: data.commitId });
    });
    es.addEventListener("story", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as {
        story?: StoryData;
        regions?: RegionsData;
        commits?: CommitMeta[];
        head?: string;
        files?: string[];
      };
      if (data.story) setStory(data.story);
      if (data.regions) setRegions(data.regions);
      if (data.commits) setCommits(data.commits);
      if (data.head) setHead(data.head);
      if (data.files) setRepoFiles(data.files);
    });
    es.addEventListener("growth", (e) => {
      const data = JSON.parse((e as MessageEvent).data) as {
        compiled?: { mechanics?: Record<string, MechanicDef>; panels?: Record<string, UIPanelDef> };
        commits?: CommitMeta[];
        head?: string;
        files?: string[];
      };
      if (data.compiled?.mechanics) setCompiledMechanics(data.compiled.mechanics);
      if (data.compiled?.panels) {
        setCompiledPanels(data.compiled.panels);
        setUnlockedPanels((prev) => Array.from(new Set([...prev, ...Object.keys(data.compiled!.panels!)])));
      }
      if (data.commits) setCommits(data.commits);
      if (data.head) setHead(data.head);
      if (data.files) setRepoFiles(data.files);
    });
    es.addEventListener("world-reset", (e) => {
      const data = JSON.parse((e as MessageEvent).data);
      applyServerState(data, engine, "instant");
    });

    const onKey = (ev: KeyboardEvent) => {
      if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement || ev.target instanceof HTMLSelectElement) {
        return;
      }
      const k = ev.key.toLowerCase();
      if (k === "t") setDrawer((d) => (d === "trace" ? null : "trace"));
      else if (k === "escape") {
        setActiveDialogue(null);
        setDrawer(null);
      }
    };
    window.addEventListener("keydown", onKey);

    return () => {
      es.close();
      engine.stop();
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // 支持 Agent 生成的动态面板快捷键
  useEffect(() => {
    const onPanelShortcut = (ev: KeyboardEvent) => {
      if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement || ev.target instanceof HTMLSelectElement) {
        return;
      }
      const k = ev.key.toLowerCase();
      for (const pid of unlockedPanels) {
        const p = compiledPanels[pid];
        if (p?.shortcutKey && p.shortcutKey.toLowerCase() === k) {
          setDrawer((d) => (d === pid ? null : pid));
          return;
        }
      }
    };
    window.addEventListener("keydown", onPanelShortcut);
    return () => window.removeEventListener("keydown", onPanelShortcut);
  }, [unlockedPanels, compiledPanels]);

  // 持久化玩家状态
  useEffect(() => {
    if (inTitle || !engineRef.current) return;
    const engine = engineRef.current;
    const cp: PlayerCheckpoint = {
      gameId: selectedGameId,
      wx: engine.wx,
      wy: engine.wy,
      dir: engine.dir,
      character,
      safeWx: engine.safeWx,
      safeWy: engine.safeWy,
      headCommit: head,
      updatedAt: Date.now(),
      flags,
      inventory,
      clues,
      unlockedMechanics,
      unlockedPanels,
    };
    saveCheckpointSync(cp);
    setSavedCheckpoint(cp);
  }, [flags, inventory, clues, unlockedMechanics, unlockedPanels, playerCoord, head, inTitle, character, selectedGameId]);

  // 观察期自动转正
  useEffect(() => {
    if (!head || head === stable) return;
    const timer = setTimeout(async () => {
      const res = await fetch("/api/repo/promote", { method: "POST" }).then((r) => r.json()).catch(() => null);
      if (res?.ok) {
        setStable(res.stable);
        setCommits(res.commits);
        if (res.snapshot) void saveRepoSnapshotToIDB(res.snapshot);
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
    } | undefined;
    if (comp) {
      setRegions(comp.regions);
      setStory(comp.story);
      setChunks(comp.chunks ?? {});
      setCompiledMechanics(comp.mechanics ?? {});
      setCompiledPanels(comp.panels ?? {});
      setUnlockedPanels(Object.keys(comp.panels ?? {}));
      engine.replaceAllChunks(comp.chunks ?? {});
      if (revealMode === "origin" && comp.chunks["0,0"]) {
        engine.mountChunk(comp.chunks["0,0"], "origin");
      }
    }
    if (Array.isArray(s.commits)) setCommits(s.commits as CommitMeta[]);
    if (typeof s.head === "string") setHead(s.head);
    if (typeof s.stable === "string") setStable(s.stable);
    if (Array.isArray(s.traces)) setTraces(s.traces as TraceItem[]);
    if (Array.isArray(s.files)) setRepoFiles(s.files as string[]);
    if (s.llm) setLlmCfg(s.llm as typeof llmCfg);
  }

  async function requestChunkFromServer(cx: number, cy: number) {
    const k = chunkKey(cx, cy);
    try {
      const res = await fetch("/api/chunk/ensure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cx, cy }),
      }).then((r) => r.json());
      if (res.ok && res.chunk && engineRef.current) {
        engineRef.current.mountChunk(res.chunk, "ripple");
        setChunks((prev) => ({ ...prev, [k]: res.chunk }));
        if (res.commits) setCommits(res.commits);
        if (res.head) setHead(res.head);
        if (res.files) setRepoFiles(res.files);
        if (res.snapshot) void saveRepoSnapshotToIDB(res.snapshot);
      } else {
        engineRef.current?.generatingChunks.delete(k);
        engineRef.current?.failedChunks.add(k);
      }
    } catch {
      engineRef.current?.generatingChunks.delete(k);
      engineRef.current?.failedChunks.add(k);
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
      setApiKeyInput("");
      setTitleError(null);
      if (res.llm.hasKey) {
        engineRef.current?.clearFailedChunks();
        engineRef.current?.checkFrontierPrefetch();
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

    const res = await fetch("/api/campaign/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameId: selectedGameId }),
    }).then((r) => r.json()).catch(() => null);

    if (!res?.ok) {
      setTitleError(res?.error ?? "无法启动游戏，请检查 API Key 配置与本地服务状态");
      return;
    }

    clearSavedProgress();
    setSavedCheckpoint(null);
    setFlags({});
    setInventory([]);
    setClues([]);
    setUnlockedMechanics([]);
    setUnlockedPanels([]);
    setActiveDialogue(null);
    setDrawer(null);

    engine.character = character;
    engine.wx = 7.5 * 16;
    engine.wy = 9.5 * 16;
    engine.safeWx = engine.wx;
    engine.safeWy = engine.wy;
    engine.clearFailedChunks();

    applyServerState(res, engine, "origin");
    if (res.snapshot) void saveRepoSnapshotToIDB(res.snapshot);
    void appendJournal("campaign_start", { gameId: selectedGameId });
    setInTitle(false);
    setTimeout(() => engine.checkFrontierPrefetch(), 1200);
  }

  async function handleContinueSaved() {
    const engine = engineRef.current;
    const cp = savedCheckpoint;
    if (!engine || !cp) return;
    if (apiKeyInput.trim()) {
      await handleSaveLLMSettings(true);
    }
    const snap = await loadRepoSnapshotFromIDB();
    if (snap) {
      const res = await fetch("/api/repo/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshot: snap }),
      }).then((r) => r.json()).catch(() => null);
      if (res) applyServerState(res, engine, "instant");
    }
    engine.character = cp.character;
    setCharacter(cp.character);
    engine.wx = cp.wx;
    engine.wy = cp.wy;
    engine.safeWx = cp.safeWx;
    engine.safeWy = cp.safeWy;
    engine.dir = cp.dir;
    setSelectedGameId(cp.gameId);
    if (cp.flags) setFlags(cp.flags);
    if (cp.inventory) setInventory(cp.inventory);
    if (cp.clues) setClues(cp.clues);
    if (cp.unlockedMechanics) setUnlockedMechanics(cp.unlockedMechanics);
    if (cp.unlockedPanels) setUnlockedPanels(cp.unlockedPanels);
    setInTitle(false);
    showBanner(`✔ 已恢复存档至区块 (${Math.floor(cp.wx / 256)}, ${Math.floor(cp.wy / 256)})`);
  }

  function handleClearSaves() {
    clearSavedProgress();
    setSavedCheckpoint(null);
    showBanner("已清除本地浏览器存档");
  }

  async function handleSelectChoice(choice: DialogueChoice) {
    if (choice.giveItem) {
      const it = choice.giveItem;
      setInventory((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]));
    }
    if (choice.addClue) {
      const cl = choice.addClue;
      setClues((prev) => (prev.some((x) => x.id === cl.id) ? prev : [...prev, cl]));
    }
    if (choice.setFlag) {
      setFlags((prev) => ({ ...prev, [choice.setFlag!]: true }));
      postTelemetry("quest_step", playerCoord.cx, playerCoord.cy, `达成标记 ${choice.setFlag}`);
    }
    if (choice.unlockMechanic || choice.unlockPanel) {
      const res = await fetch("/api/growth/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mechanic: choice.unlockMechanic,
          panel: choice.unlockPanel,
          contextHint: `玩家通过交互选项「${choice.label}」触发生长`,
        }),
      }).then((r) => r.json()).catch(() => null);

      if (res?.ok) {
        if (res.compiled?.mechanics) setCompiledMechanics(res.compiled.mechanics);
        if (res.compiled?.panels) setCompiledPanels(res.compiled.panels);
        if (choice.unlockMechanic && res.mechanic) {
          setUnlockedMechanics((prev) => (prev.includes(choice.unlockMechanic!) ? prev : [...prev, choice.unlockMechanic!]));
        }
        if (choice.unlockPanel && res.panel) {
          setUnlockedPanels((prev) => (prev.includes(choice.unlockPanel!) ? prev : [...prev, choice.unlockPanel!]));
          setNewlyMountedPanel(choice.unlockPanel);
          setTimeout(() => setNewlyMountedPanel(null), 5000);
        }
        if (res.commits) setCommits(res.commits);
        if (res.head) setHead(res.head);
        if (res.files) setRepoFiles(res.files);
        if (res.snapshot) void saveRepoSnapshotToIDB(res.snapshot);
      } else if (res?.error) {
        showBanner(`⚠ Agent 未能生成新模块：${res.error}`);
      }
    }
    if (choice.nextNode !== undefined && activeDialogue) {
      setActiveDialogue({ ...activeDialogue, nodeIndex: choice.nextNode });
      return;
    }
    setActiveDialogue(null);
  }

  function handleExecuteMechanicAction(act: MechanicActionDef) {
    if (act.gaugeDelta) {
      setGaugeValues((prev) => {
        const next = { ...prev };
        for (const [gid, delta] of Object.entries(act.gaugeDelta!)) {
          next[gid] = Math.max(0, Math.min(100, (next[gid] ?? 50) + delta));
        }
        return next;
      });
    }
    if (act.giveItem) {
      const it = act.giveItem;
      setInventory((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]));
    }
    if (act.setFlag) {
      setFlags((prev) => ({ ...prev, [act.setFlag!]: true }));
    }
    postTelemetry("forge_item", playerCoord.cx, playerCoord.cy, `执行动作 ${act.name}`);
    showBanner(act.logMessage);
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
        if (res.compiled.panels) {
          setCompiledPanels(res.compiled.panels);
          setUnlockedPanels((prev) => Array.from(new Set([...prev, ...Object.keys(res.compiled.panels)])));
        }
      }
      if (res.chunk && engineRef.current) {
        engineRef.current.mountChunk(res.chunk, "ripple");
        setChunks((prev) => ({ ...prev, [chunkKey(res.chunk.cx, res.chunk.cy)]: res.chunk }));
      }
      if (res.commits) setCommits(res.commits);
      if (res.head) setHead(res.head);
      if (res.files) setRepoFiles(res.files);
      if (res.snapshot) void saveRepoSnapshotToIDB(res.snapshot);
      if (mode === "create_growth" && res.panel) {
        setCustomGrowthPrompt("");
        setDrawer(res.panel.id);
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
      applyServerState(res, engineRef.current, "instant");
      if (res.snapshot) void saveRepoSnapshotToIDB(res.snapshot);
      void appendJournal("rollback", { head: res.head, reason });
      showBanner(`↺ 已安全回滚至提交 ${String(res.head).slice(0, 8)}`);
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

  return (
    <div style={{ width: "100%", height: "100%", position: "relative" }}>
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%", display: "block" }} />

      {bannerMsg && (
        <div
          className="pixel-panel"
          style={{
            position: "fixed", top: 64, left: "50%", transform: "translateX(-50%)",
            zIndex: 50, padding: "8px 16px", color: "var(--gold)", fontSize: 13.5, fontWeight: 700,
          }}
        >
          {bannerMsg}
        </div>
      )}

      {/* ───────── 标题选作与 Agent 配置画面（新建游戏必须配置 API Key） ───────── */}
      {inTitle && (
        <div className="title-backdrop">
          <div className="pixel-panel title-card">
            <div className="title-header">
              <div>
                <div className="title-main">東方幻想郷生長譚 ～ Living Gensokyo</div>
                <div className="title-sub">固定起始神社 · 其余世界、规则与界面全部由 Agent 实时生成 · 零离线兜底（非商业同人）</div>
              </div>
              <span className="tag-pill">
                {llmCfg.hasKey ? `● Agent 已就绪 (${llmCfg.model})` : "✕ 必须配置 API Key"}
              </span>
            </div>

            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
              <label style={{ fontSize: 14, color: "var(--gold)", fontWeight: 700 }}>参考东方原作资料：</label>
              <select
                className="pixel-select"
                style={{ flex: 1, minWidth: 260 }}
                value={selectedGameId}
                onChange={(e) => setSelectedGameId((e.target as HTMLSelectElement).value)}
              >
                {games.map((g) => (
                  <option key={g.id} value={g.id}>
                    {`[TH${String(g.number).padStart(2, "0")} · ${g.year}] ${g.titleZh} —— ${g.incident}`}
                  </option>
                ))}
              </select>

              <div style={{ display: "flex", gap: 6 }}>
                <button
                  className={`pixel-btn ${character === "reimu" ? "primary" : ""}`}
                  onClick={() => setCharacter("reimu")}
                >
                  巫女·博丽灵梦
                </button>
                <button
                  className={`pixel-btn ${character === "marisa" ? "primary" : ""}`}
                  onClick={() => setCharacter("marisa")}
                >
                  魔法使·雾雨魔理沙
                </button>
              </div>
            </div>

            {selectedGame && (
              <div className="game-synopsis-box">
                <div>
                  <div style={{ fontSize: 15, fontWeight: 700, color: "var(--gold)", marginBottom: 4 }}>
                    《{selectedGame.titleZh}》 · {selectedGame.incident}（{selectedGame.season}）
                  </div>
                  <div style={{ fontSize: 12, color: "var(--parchment-dim)", marginBottom: 6 }}>
                    {selectedGame.titleJa}
                  </div>
                  <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
                    {selectedGame.tagline}。原作资料仅作为 Agent 创作参考，不会预先生成地图、NPC、任务或玩法面板。
                  </div>
                </div>
                <div style={{ borderLeft: "1px solid var(--gold-dim)", paddingLeft: 12, fontSize: 12.5, lineHeight: 1.55 }}>
                  <div style={{ color: "var(--gold)", fontWeight: 700, marginBottom: 4 }}>
                    ☯ 运行边界说明
                  </div>
                  <div>1. 种子仅固定保留起始博丽神社地形建筑与主角基础移动。</div>
                  <div>2. 神社之外的世界布局、NPC、任务、规则与玩法 UI 全部由 Agent 实时编写与挂载。</div>
                  <div>3. <b>无任何程序化或离线兜底</b>：新建游戏必须提供可用的 LLM API Key。</div>
                </div>
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "10px 12px", border: "1px solid var(--gold-dim)", background: "rgba(18,10,28,0.65)" }}>
              <div style={{ fontSize: 12.5, color: "var(--gold)", fontWeight: 700 }}>
                Agent 模型配置（必填 · DeepSeek / OpenAI 兼容）
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <input
                  ref={apiKeyInputRef}
                  type="password"
                  className="pixel-input"
                  style={{ flex: 2, minWidth: 220, fontSize: 12, padding: "6px 8px" }}
                  placeholder={llmCfg.hasKey ? "已配置 API Key（输入新值可更新）" : "必填：sk-...（保存至本地服务端 .env）"}
                  value={apiKeyInput}
                  onInput={(e) => {
                    setApiKeyInput((e.target as HTMLInputElement).value);
                    setTitleError(null);
                  }}
                />
                <input
                  className="pixel-input"
                  style={{ flex: 1, minWidth: 150, fontSize: 12, padding: "6px 8px" }}
                  value={llmCfg.model}
                  placeholder="模型名，如 deepseek-chat"
                  onInput={(e) => setLlmCfg({ ...llmCfg, model: (e.target as HTMLInputElement).value })}
                />
                <button className="pixel-btn" onClick={() => void handleSaveLLMSettings(false)}>保存配置</button>
              </div>
              {titleError && (
                <div style={{ fontSize: 12, color: "#ff758f", fontWeight: 700 }}>
                  ⚠ {titleError}
                </div>
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 4 }}>
              {savedCheckpoint && (
                <button className="pixel-btn" onClick={() => void handleContinueSaved()}>
                  继续上次存档（{savedCheckpoint.gameId.toUpperCase()} · 区块 {Math.floor(savedCheckpoint.wx / 256)},{Math.floor(savedCheckpoint.wy / 256)}）
                </button>
              )}
              <button
                className="pixel-btn primary"
                style={{ fontSize: 15, padding: "9px 22px", opacity: canStartNew ? 1 : 0.6 }}
                onClick={() => void handleStartNewCampaign()}
              >
                {canStartNew ? "✦ 踏入博丽神社 · 启动 Agent 创世" : "✦ 请先填入 API Key 后开始"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ───────── 游玩中系统外壳与 Agent 动态 UI 宿主 ───────── */}
      {!inTitle && (
        <>
          {/* 左上：极简位置信息（无预设罗盘、无预设任务链） */}
          <div className="hud-top-left" style={{ maxWidth: 320 }}>
            <div className="pixel-panel" style={{ padding: "8px 12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10 }}>
                <span style={{ fontSize: 14.5, fontWeight: 700, color: "var(--gold)" }}>
                  {curChunk?.title ?? `未生成区域 (${playerCoord.cx},${playerCoord.cy})`}
                </span>
                <span className="tag-pill" style={{ margin: 0, fontSize: 10.5 }}>
                  {curChunk?.origin === "agent" ? "🤖 Agent" : "⛩ 起始种子"}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--parchment-dim)", marginTop: 2 }}>
                <span>{curRegion ? curRegion.name : (curChunk?.notes ?? "")}</span>
                <span style={{ fontFamily: "var(--font-mono)" }}>
                  ({playerCoord.cx},{playerCoord.cy})·({playerCoord.tx},{playerCoord.ty})
                </span>
              </div>
            </div>
          </div>

          {/* 右上：Agent 动态生成的玩法面板按钮（初始 0 个） + 固定系统外壳（Agent配置 / 存档 / 日志与回滚 / 返回标题） */}
          <div className="hud-top-right">
            {unlockedPanels
              .filter((pid) => Boolean(compiledPanels[pid]))
              .map((pid) => {
                const pDef = compiledPanels[pid];
                return (
                  <button
                    key={pid}
                    className={`pixel-btn ${drawer === pid ? "primary" : ""} ${newlyMountedPanel === pid ? "newly-mounted" : ""}`}
                    title={`由 Agent 动态生成 (ui/${pid}.ui.ts)`}
                    onClick={() => setDrawer(drawer === pid ? null : pid)}
                  >
                    {pDef.buttonLabel}
                  </button>
                );
              })}
            <button
              className={`pixel-btn ${drawer === "settings" ? "primary" : ""}`}
              onClick={() => setDrawer(drawer === "settings" ? null : "settings")}
            >
              ⚙ Agent配置
            </button>
            <button
              className={`pixel-btn ${drawer === "saves" ? "primary" : ""}`}
              onClick={() => setDrawer(drawer === "saves" ? null : "saves")}
            >
              💾 存档
            </button>
            <button
              className={`pixel-btn ${drawer === "trace" ? "primary" : ""}`}
              onClick={() => setDrawer(drawer === "trace" ? null : "trace")}
            >
              [T] 日志与回滚
            </button>
            <button className="pixel-btn danger" title="撤回最近一次 Agent 提交并恢复到上一个状态" onClick={() => void handleRollback()}>
              ↺ 回滚
            </button>
            <button className="pixel-btn" onClick={() => setInTitle(true)}>
              标题
            </button>
          </div>

          {/* 靠近 Agent 生成的可交互实体时显示通用交互触发器 */}
          {nearbyPrompt && !activeDialogue && (
            <button
              className="pixel-btn primary interact-prompt-pill"
              style={{ fontSize: 14, padding: "8px 18px" }}
              onClick={() => setActiveDialogue({ entity: nearbyPrompt.entity, chunk: nearbyPrompt.chunk, nodeIndex: 0 })}
            >
              ✦ 按 [E / 空格] 或点击：与「{nearbyPrompt.entity.name}」交互
            </button>
          )}

          {/* 通用实体交互宿主（仅渲染 Agent 编写的实体对话节点） */}
          {activeDialogue && (
            <div className="pixel-panel dialogue-modal">
              {(() => {
                const { entity } = activeDialogue;
                const isDone = Boolean(entity.completedIfFlag && flags[entity.completedIfFlag]);
                const node = entity.dialogue[activeDialogue.nodeIndex] ?? entity.dialogue[0];
                return (
                  <>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", borderBottom: "1px solid var(--gold-dim)", paddingBottom: 6, marginBottom: 8 }}>
                      <div>
                        <span style={{ fontSize: 16, fontWeight: 700, color: "var(--gold)" }}>{node?.speaker ?? entity.name}</span>
                        {(node?.title ?? entity.title) && (
                          <span style={{ fontSize: 12, color: "var(--parchment-dim)", marginLeft: 8 }}>
                            —— {node?.title ?? entity.title}
                          </span>
                        )}
                      </div>
                      <button className="pixel-btn" style={{ padding: "2px 8px", fontSize: 11 }} onClick={() => setActiveDialogue(null)}>
                        关闭 [Esc]
                      </button>
                    </div>
                    <div style={{ fontSize: 13.5, lineHeight: 1.65, whiteSpace: "pre-line", marginBottom: 12 }}>
                      {isDone && entity.afterDialogue ? entity.afterDialogue : node?.text}
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {!isDone && node?.choices?.map((ch, idx) => (
                        <button
                          key={idx}
                          className="pixel-btn primary"
                          style={{ textAlign: "left", padding: "8px 12px", fontSize: 13 }}
                          onClick={() => void handleSelectChoice(ch)}
                        >
                          {idx + 1}. {ch.label}
                        </button>
                      ))}
                      {(isDone || !node?.choices?.length) && (
                        <button className="pixel-btn" onClick={() => setActiveDialogue(null)}>
                          关闭
                        </button>
                      )}
                    </div>
                  </>
                );
              })()}
            </div>
          )}

          {/* 右侧通用动态面板宿主（仅渲染由 Agent 编写并通过 QuickJS 沙箱编译的 ui/*.ui.ts） */}
          {drawer && !["trace", "settings", "saves"].includes(drawer) && compiledPanels[drawer] && (() => {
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

                {pDef.sections.map((sec, sIdx) => {
                  if (sec.kind === "banner") {
                    return (
                      <div key={sIdx} className="trace-item run" style={{ marginBottom: 8 }}>
                        <div style={{ fontWeight: 700, color: "var(--gold)" }}>{sec.title}</div>
                        <div style={{ color: "var(--parchment)", marginTop: 2 }}>{sec.text}</div>
                      </div>
                    );
                  }
                  if (sec.kind === "gauges" && mDef?.gauges?.length) {
                    return (
                      <div key={sIdx} style={{ marginBottom: 10 }}>
                        {sec.title && <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title}：</div>}
                        {mDef.gauges.map((g) => {
                          const val = gaugeValues[g.id] ?? g.initial ?? 50;
                          const pct = Math.max(0, Math.min(100, ((val - g.min) / Math.max(1, g.max - g.min)) * 100));
                          return (
                            <div key={g.id} style={{ marginBottom: 6 }}>
                              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, marginBottom: 2 }}>
                                <span>{g.label}</span>
                                <span>{val}{g.unit ?? "%"}</span>
                              </div>
                              <div style={{ height: 10, background: "#24152e", border: "1px solid var(--gold-dim)" }}>
                                <div style={{ width: `${pct}%`, height: "100%", background: g.color ?? "var(--jade)", transition: "width 0.25s" }} />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  }
                  if (sec.kind === "mechanic_actions") {
                    const targetMech = compiledMechanics[sec.mechanicId ?? mechId] ?? mDef;
                    if (!targetMech?.actions?.length) return null;
                    return (
                      <div key={sIdx} style={{ marginBottom: 10 }}>
                        <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>
                          {sec.title ?? targetMech.title}：
                        </div>
                        {targetMech.actions.map((act) => (
                          <div key={act.id} className="trace-item ok" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                            <div>
                              <div><b>{act.name}</b></div>
                              <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{act.desc}</div>
                            </div>
                            <button className="pixel-btn primary" style={{ whiteSpace: "nowrap" }} onClick={() => handleExecuteMechanicAction(act)}>
                              执行
                            </button>
                          </div>
                        ))}
                      </div>
                    );
                  }
                  if (sec.kind === "lore_cards") {
                    return (
                      <div key={sIdx} style={{ marginBottom: 10 }}>
                        {sec.title && <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title}：</div>}
                        {(sec.cards ?? []).map((c, ci) => (
                          <div key={ci} className="trace-item">
                            <div><b>{c.heading}</b>{c.badge && <span className="tag-pill">{c.badge}</span>}</div>
                            <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{c.body}</div>
                          </div>
                        ))}
                      </div>
                    );
                  }
                  if (sec.kind === "inventory") {
                    const filtered = !sec.filterKind || sec.filterKind === "all"
                      ? inventory
                      : inventory.filter((it) => it.kind === sec.filterKind);
                    return (
                      <div key={sIdx} style={{ marginBottom: 10 }}>
                        <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "物品"}（{filtered.length}）：</div>
                        {filtered.length === 0 ? (
                          <div style={{ fontSize: 12, color: "var(--parchment-dim)" }}>{sec.emptyHint ?? "暂无物品"}</div>
                        ) : filtered.map((it) => (
                          <div key={it.id} className="trace-item ok">
                            <div><b>{it.name}</b></div>
                            <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{it.desc}</div>
                          </div>
                        ))}
                      </div>
                    );
                  }
                  if (sec.kind === "clues") {
                    return (
                      <div key={sIdx} style={{ marginBottom: 10 }}>
                        <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "线索"}（{clues.length}）：</div>
                        {clues.length === 0 ? (
                          <div style={{ fontSize: 12, color: "var(--parchment-dim)" }}>{sec.emptyHint ?? "暂无记录"}</div>
                        ) : clues.map((cl) => (
                          <div key={cl.id} className="trace-item run">
                            <div><b>{cl.title}</b>（{cl.region}）</div>
                            <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{cl.summary}</div>
                          </div>
                        ))}
                      </div>
                    );
                  }
                  if (sec.kind === "quest_radar" && story?.questChain?.length) {
                    return (
                      <div key={sIdx} style={{ marginBottom: 10 }}>
                        <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "探索目标"}：</div>
                        {story.questChain.map((q) => (
                          <div key={q.id} className={`trace-item ${flags[q.completeFlag] ? "ok" : "run"}`}>
                            <div style={{ display: "flex", justifyContent: "space-between" }}>
                              <b>{q.targetName} ({q.targetChunk[0]},{q.targetChunk[1]})</b>
                              <span>{flags[q.completeFlag] ? "✔" : "○"}</span>
                            </div>
                            <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{q.description}</div>
                          </div>
                        ))}
                      </div>
                    );
                  }
                  return null;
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
                  .filter((f) => f === "AGENTS.md" || f === "SEED_SCOPE.md" || f.startsWith("bible/") || f.startsWith("map/") || f.startsWith("mechanics/") || f.startsWith("ui/"))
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
                位置、状态与世界快照自动保存于浏览器本地存储（IndexedDB + localStorage）。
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
                  <div>API Base URL：</div>
                  <input
                    className="pixel-input"
                    style={{ width: "100%", marginTop: 4 }}
                    value={llmCfg.baseUrl}
                    onInput={(e) => setLlmCfg({ ...llmCfg, baseUrl: (e.target as HTMLInputElement).value })}
                  />
                </div>
                <div>
                  <div>模型与接口模式：</div>
                  <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                    <input
                      className="pixel-input"
                      style={{ flex: 1 }}
                      value={llmCfg.model}
                      onInput={(e) => setLlmCfg({ ...llmCfg, model: (e.target as HTMLInputElement).value })}
                    />
                    <select
                      className="pixel-select"
                      value={llmCfg.apiMode}
                      onChange={(e) => setLlmCfg({ ...llmCfg, apiMode: (e.target as HTMLSelectElement).value as "chat" | "responses" })}
                    >
                      <option value="chat">/chat/completions</option>
                      <option value="responses">/responses</option>
                    </select>
                  </div>
                </div>
                <div>
                  <div>API Key（{llmCfg.hasKey ? "已配置" : "未配置"}）：</div>
                  <input
                    type="password"
                    className="pixel-input"
                    style={{ width: "100%", marginTop: 4 }}
                    placeholder={llmCfg.hasKey ? "输入新值可覆盖" : "必填：sk-..."}
                    value={apiKeyInput}
                    onInput={(e) => setApiKeyInput((e.target as HTMLInputElement).value)}
                  />
                </div>
                <button className="pixel-btn primary" onClick={() => void handleSaveLLMSettings(false)}>保存配置</button>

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

          {/* 底部极简基础状态栏 */}
          <div className="hud-bottom-bar">
            <div className="pixel-panel" style={{ padding: "5px 10px", fontSize: 12 }}>
              移动：<b>WASD / 方向键</b>（<b>Shift</b> 疾跑 / 鼠标点击行走）
            </div>

            {inspectInfo && inspectInfo.chunk && (
              <div className="pixel-panel" style={{ padding: "5px 10px", fontSize: 12 }}>
                ({inspectInfo.wx},{inspectInfo.wy})：
                {TILE_BY_ID[inspectInfo.groundId ?? ""]?.name ?? inspectInfo.groundId}
                {inspectInfo.overlayId ? ` · ${TILE_BY_ID[inspectInfo.overlayId]?.name ?? inspectInfo.overlayId}` : ""}
                {inspectInfo.structureId ? ` · ${PREFAB_BY_ID[inspectInfo.structureId]?.name ?? inspectInfo.structureId}` : ""}
                {" · "}{inspectInfo.passable ? "可通行" : "阻挡"}
              </div>
            )}

            {lastTrace && (
              <div className="pixel-panel" style={{ padding: "5px 10px", fontSize: 11.5, fontFamily: "var(--font-mono)", maxWidth: 420 }}>
                [{lastTrace.agent}] {lastTrace.action}: {lastTrace.detail.slice(0, 56)}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
