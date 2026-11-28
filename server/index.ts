/**
 * Agent 世界服务端（HTTP + SSE 实时流）。
 *
 * 严格遵守 seed/SEED_SCOPE.md：
 * - 种子仅初始化固定起始博丽神社 (0,0)（无预置 NPC、任务、奖励或外部区域布局）与只读 seed/ 资料。
 * - 所有神社之外的地图区块、NPC、剧情、规则机制与游戏界面均完全由 Agent 实时生成。
 * - 零离线/程序化兜底：未配置 API Key 或 Agent 失败时，诚实返回未生成状态，绝不补造假内容。
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { WorldRepo, RepoSnapshot } from "./repo";
import { CompiledWorld, checkWorkingTree } from "./compiler";
import {
  AgentRuntimeHooks, BUILDER_POOL_SIZE, CampaignContext, GameIndexEntry, PlayerContext, TraceEvent,
  generateChunkWithBuilder, generateGrowthWithRulesmithAndInterface,
  runDirectorCampaignPlan,
} from "./agents";
import { abortActiveAgentRuns, disposeCampaignSessions, refreshPiModels } from "./piRuntime";
import {
  CLIENT_DISCONNECT_ABORT_MS,
  createDisconnectCleanupController,
  resolveDisconnectAbortMs,
} from "./disconnectCleanup";
export { CLIENT_DISCONNECT_ABORT_MS, createDisconnectCleanupController, resolveDisconnectAbortMs };
import {
  WorldRuntimeState,
  hasGeneratedOrthogonalNeighbor,
  isDirectorInitReady,
  resolveOpeningResumeStep,
  runOpeningSequence,
  shouldResumeOpeningOnRestore,
} from "./worldRuntime";
export { resolveOpeningResumeStep, runOpeningSequence, shouldResumeOpeningOnRestore };
import {
  invokeMechanicActionInSandbox,
  invokeMechanicHookInSandbox,
  invokeUIEventInSandbox,
  renderUIInSandbox,
} from "./sandbox";
import { createSeedStarterBundle } from "../shared/world/shrineOrigin";
import { chunkDataToSourceTS, customAssetToSourceTS, encounterToSourceTS } from "../shared/world/serialize";
import {
  AgentRuntimeContext,
  AgentUINode,
  ClueDef,
  ItemDef,
  MechanicHookName,
  MechanicPatchResult,
  PLAYER_CHARACTERS,
  PlayerCharacterId,
  PlayerSnapshot,
  PlayerTelemetryEvent,
  UIPanelDef,
  UIPanelOverrideSlot,
  WorldEffect,
  WorldEventType,
  chunkKey,
  normalizePlayerCharacter,
} from "../shared/world/types";
import { getLLMConfigFromEnv, parseLLMApiMode, testLLMConnection } from "./llm";
import { getCacheDir, getDataDir, getDistDir, getEnvFilePath, getSeedDir } from "./paths";
import {
  clearDiskSaves,
  getDiskSaveSummary,
  loadCheckpointFromDisk,
  loadWorldSnapshotFromDisk,
  saveCheckpointToDisk,
  saveWorldSnapshotToDisk,
} from "./saveStore";
import { FreeDialogueTurn, generateLiveNpcReply } from "./dialogueRespond";

// 加载本地 .env（若存在）
const envPath = getEnvFilePath();
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function loadSeedFiles(): Record<string, string> {
  const seedRoot = getSeedDir();
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const rel = path.relative(seedRoot, full).replace(/\\/g, "/");
        out[rel] = fs.readFileSync(full, "utf8");
      }
    }
  };
  walk(seedRoot);
  return out;
}

function loadGamesIndex(): GameIndexEntry[] {
  const p = path.join(getSeedDir(), "lore", "games", "index.json");
  if (fs.existsSync(p)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch { /* ignore */ }
  }
  return [];
}

// ───────── 全局会话状态 ─────────
let repo: WorldRepo;
let compiled: CompiledWorld = { regions: null, story: null, chunks: {}, mechanics: {}, panels: {}, assets: {}, encounters: {} };
let currentGameId = "th06";
let currentIncidentName = "红雾异变";
let currentCharacter: PlayerCharacterId = "reimu";
let currentCampaignId = "";
let campaignSeq = 0;
let directorPromise: Promise<void> | null = null;
let directorInitPending = false;
const traceHistory: TraceEvent[] = [];
const telemetryLog: PlayerTelemetryEvent[] = [];
const inFlightChunks = new Map<string, Promise<{ ok: boolean; chunk: unknown; error?: string }>>();
let applyQueue: Promise<void> = Promise.resolve();
const inFlightGrowth = new Map<string, Promise<unknown>>();
/** 玩家当前持有的标记/道具/线索（兼容旧遥测），以及全新的结构化世界运行态（完整快照+事件队列+人物去向+优先预热） */
let playerState: { flags: string[]; inventory: string[]; clues: string[] } = { flags: [], inventory: [], clues: [] };
const worldRuntime = new WorldRuntimeState("reimu");
/** 已为哪一版剧本触发过“任务链走完后的续写”，避免重复触发 */
let storyContinuationFor: string | null = null;
let reactiveDirectorTimer: NodeJS.Timeout | null = null;
/** A-8.2: 后台预热并发上限（默认保守为 2，可通过 GSK_PREFETCH_CONCURRENCY 覆盖） */
const _envPrefetchCap = Number(process.env.GSK_PREFETCH_CONCURRENCY);
const BG_PREFETCH_CONCURRENCY = Math.min(
  BUILDER_POOL_SIZE,
  Number.isFinite(_envPrefetchCap) && _envPrefetchCap >= 1 ? Math.floor(_envPrefetchCap) : 2,
);

function getPlayerContext(): PlayerContext {
  return { telemetry: telemetryLog.slice(), ...playerState };
}

function getRuntimeHooks(seq = campaignSeq, cleanupSeq = disconnectCleanupSeq): AgentRuntimeHooks {
  const isStale = () => seq !== campaignSeq || cleanupSeq !== disconnectCleanupSeq;
  return {
    runtime: worldRuntime,
    getInFlightChunks: () => new Set(inFlightChunks.keys()),
    onPrioritizeMap: () => {
      if (isStale()) return;
      broadcastRuntimeState();
      pumpPriorityChunks();
    },
    onIncrementalCommit: (touched) => {
      if (isStale()) return;
      // R3-5: 开局 directorPromise 仍在执行时绝不提前拉起外围预热；待导演开局彻底收敛后再由 kickOffDirectorAndShrineEntities 启动预热。
      const maybeInitDone =
        !directorInitPending &&
        (touched.includes("map/chunks/c_0_0.chunk.ts") ||
          touched.includes("bible/story.ts") ||
          touched.includes("map/regions.ts"));
      return applyCommit(touched, seq, { triggerPrefetch: maybeInitDone });
    },
    onFatalLlmError: (notice) => {
      if (isStale()) return;
      worldRuntime.llmError = notice;
      worldRuntime.agentsPaused = true;
      if (reactiveDirectorTimer) {
        clearTimeout(reactiveDirectorTimer);
        reactiveDirectorTimer = null;
      }
      pushTrace({
        id: `fatal_${Date.now()}`,
        ts: Date.now(),
        agent: "system",
        action: `llm-fatal-${notice.code ?? "err"}`,
        detail: notice.message,
        status: "err",
      });
      broadcastRuntimeState();
    },
    isStale,
  };
}

function broadcastRuntimeState() {
  broadcast("runtime-state", {
    overlay: worldRuntime.getRuntimeOverlay(),
    latestEventSeq: worldRuntime.getLatestSeq(),
  });
}

/**
 * 趁有空闲 Builder 槽位时，自动沿已发现剧情/NPC约定/玩家紧邻前沿预热区块（A-8.2 严格限流与边界约束）：
 * - 无活跃 SSE 前端连接、已暂停或遇到 401/402 致命错误时完全静默暂停；
 * - 并发上限保守为 BG_PREFETCH_CONCURRENCY（默认 <= 2）；
 * - 距离上限由 worldRuntime.pickNextPriorityChunks 严格限制在玩家紧邻前沿（<= 2~3 格）。
 */
function pumpPriorityChunks() {
  if (
    !getLLMConfigFromEnv().apiKey ||
    !isDirectorInitReady(compiled, directorInitPending) ||
    worldRuntime.agentsPaused ||
    worldRuntime.llmError?.fatal ||
    sseClients.size === 0
  ) {
    return;
  }
  const freeSlots = Math.max(0, BG_PREFETCH_CONCURRENCY - inFlightChunks.size);
  if (freeSlots <= 0) return;
  const inFlightKeys = new Set(inFlightChunks.keys());
  const next = worldRuntime.pickNextPriorityChunks(compiled, inFlightKeys, freeSlots);
  for (const item of next) {
    pushTrace({
      id: `prio_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      agent: "system",
      action: `priority-prefetch (${item.cx},${item.cy})`,
      detail: `优先预热区块 (${item.cx},${item.cy})（P=${item.priority}）：${item.reason}`,
      status: "run",
    });
    void ensureChunk(item.cx, item.cy);
  }
}

/**
 * 定时防抖提醒总导演消费新事件队列：
 * - 遇到高重要性事件（如 NPC 迁往已生成区块、对话显式 wakeDirector）立即在短防抖后唤醒；
 * - 或玩家走进没有活跃剧情的新区域且积累了若干未消费事件时，自然唤醒导演演进世界。
 */
function scheduleReactiveDirector(reason: string, delayMs = 2800) {
  if (
    !getLLMConfigFromEnv().apiKey ||
    !compiled.story ||
    directorBusy ||
    worldRuntime.agentsPaused ||
    worldRuntime.llmError?.fatal ||
    sseClients.size === 0
  ) {
    return;
  }
  if (reactiveDirectorTimer) clearTimeout(reactiveDirectorTimer);
  const seq = campaignSeq;
  reactiveDirectorTimer = setTimeout(() => {
    reactiveDirectorTimer = null;
    if (
      seq !== campaignSeq ||
      directorBusy ||
      !compiled.story ||
      worldRuntime.agentsPaused ||
      worldRuntime.llmError?.fatal ||
      sseClients.size === 0
    ) {
      return;
    }
    void runDirectorTask(reason);
  }, delayMs);
}
const sseClients = new Set<http.ServerResponse>();
const activeDialogueAborts = new Set<AbortController>();
let disconnectCleanupSeq = 0;
const TRACE_LOG_FILE = path.join(getCacheDir(), "traces.jsonl");

const disconnectGraceMs = resolveDisconnectAbortMs();
const disconnectCleanup = createDisconnectCleanupController({
  getClientCount: () => sseClients.size,
  graceMs: disconnectGraceMs,
  onCleanup: async () => {
    if (sseClients.size > 0) return;
    disconnectCleanupSeq += 1;
    if (reactiveDirectorTimer) {
      clearTimeout(reactiveDirectorTimer);
      reactiveDirectorTimer = null;
    }
    let abortedDialogueCount = 0;
    for (const ac of [...activeDialogueAborts]) {
      if (!ac.signal.aborted) {
        abortedDialogueCount += 1;
        ac.abort();
      }
    }
    const res = await abortActiveAgentRuns("前端页面已关闭，中止在途 LLM 调用并回滚未提交草稿");
    if (sseClients.size === 0 && directorInitPending) {
      directorInitPending = false;
      directorPromise = null;
    }
    const headShort = repo ? repo.head.slice(0, 8) : "none";
    const detail =
      res.abortedCount > 0 || abortedDialogueCount > 0
        ? `前端页面已关闭（宽限 ${disconnectGraceMs}ms 后仍无活跃连接）：已中止 ${res.abortedCount} 个在途 Agent 任务${abortedDialogueCount > 0 ? `与 ${abortedDialogueCount} 个自由对话请求` : ""}，回滚 ${res.rolledBackDirs.length} 个未提交工作区，保留干净版本 ${headShort}`
        : `前端页面已关闭（宽限 ${disconnectGraceMs}ms 后仍无活跃连接）：无在途任务，保留干净版本 ${headShort}`;
    console.log(`[gensokyo-server][disconnect-cleanup] ${detail}`);
    pushTrace({
      id: `disconnect_cleanup_${Date.now()}`,
      ts: Date.now(),
      agent: "system",
      action: "disconnect-cleanup",
      detail,
      status: res.abortedCount > 0 || abortedDialogueCount > 0 ? "warn" : "ok",
    });
  },
});

function rotateCampaignSession(gameId: string, character: PlayerCharacterId): string {
  if (currentCampaignId) {
    disposeCampaignSessions(currentCampaignId);
  }
  currentCampaignId = `${gameId}_${character}_${Date.now().toString(36)}_${campaignSeq}`;
  return currentCampaignId;
}

function resolveGameEntry(gameId: string): GameIndexEntry {
  const games = loadGamesIndex();
  const found = games.find((g) => g.id === gameId) ?? games[0];
  if (found) return found;
  return {
    id: gameId,
    number: 6,
    titleJa: gameId,
    titleZh: gameId,
    year: 2002,
    tagline: "",
    incident: currentIncidentName,
    season: "夏",
    protagonists: ["博丽灵梦", "雾雨魔理沙"],
    regions: [],
    file: `${gameId}.md`,
  };
}

function getCurrentCampaignContext(): CampaignContext {
  return {
    campaignId: currentCampaignId,
    game: resolveGameEntry(currentGameId),
    character: currentCharacter,
  };
}

function broadcast(event: string, payload: unknown) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of [...sseClients]) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
      if (sseClients.size === 0) disconnectCleanup.onClientDisconnect();
    }
  }
}

function pushTrace(ev: TraceEvent) {
  traceHistory.push(ev);
  if (traceHistory.length > 500) traceHistory.shift();
  try {
    fs.mkdirSync(path.dirname(TRACE_LOG_FILE), { recursive: true });
    fs.appendFileSync(TRACE_LOG_FILE, JSON.stringify(ev) + "\n", "utf8");
  } catch { /* ignore disk trace write errors */ }

  const importantAgent =
    ev.agent === "director" ||
    ev.agent === "builder" ||
    ev.agent === "rulesmith" ||
    ev.agent === "interface" ||
    ev.agent === "gate";
  const importantStatus =
    ev.status === "warn" ||
    ev.status === "err" ||
    ev.action.startsWith("commit") ||
    ev.action === "reject" ||
    ev.action === "pi-run" ||
    ev.action === "plan-campaign";
  if (importantAgent && (importantStatus || ev.status === "ok")) {
    console.log(`[trace][${ev.agent}][${ev.status}] ${ev.action}: ${ev.detail}`);
  }

  broadcast("trace", ev);
}

/**
 * 初始化固定开场种子：挂载博丽神社精品起始片区（(0,0) 境内 + (0,1) 南参道 + (1,0) 东麓灵泉与 4 符卡结界试炼坛）
 * 及只读 seed/ 参考资料。绝不预设特定原作异变主线、原作引导 NPC 或片区之外的世界布局。
 */
function initWorldForGame(gameId: string, character: PlayerCharacterId = "reimu") {
  campaignSeq += 1;
  directorPromise = null;
  directorInitPending = false;

  const game = resolveGameEntry(gameId);
  currentGameId = game.id;
  currentIncidentName = game.incident ?? "异变";
  currentCharacter = normalizePlayerCharacter(character);
  rotateCampaignSession(currentGameId, currentCharacter);

  const files = loadSeedFiles();
  const starter = createSeedStarterBundle();
  for (const ch of Object.values(starter.chunks)) {
    files[`map/chunks/c_${ch.cx}_${ch.cy}.chunk.ts`] = chunkDataToSourceTS(ch);
  }
  for (const asset of Object.values(starter.assets)) {
    files[`assets/${asset.id}.asset.ts`] = customAssetToSourceTS(asset);
  }
  for (const enc of Object.values(starter.encounters)) {
    files[`encounters/${enc.id}.encounter.ts`] = encounterToSourceTS(enc);
  }

  repo = new WorldRepo(files, `init(${currentGameId}/${currentCharacter}): 博丽神社起始片区`);
  compiled = {
    regions: null,
    story: null,
    chunks: { ...starter.chunks },
    mechanics: {},
    panels: {},
    assets: { ...starter.assets },
    encounters: { ...starter.encounters },
  };
  inFlightChunks.clear();
  inFlightGrowth.clear();
  telemetryLog.length = 0;
  playerState = { flags: [], inventory: [], clues: [] };
  worldRuntime.reset(currentCharacter);
  storyContinuationFor = null;
  if (reactiveDirectorTimer) {
    clearTimeout(reactiveDirectorTimer);
    reactiveDirectorTimer = null;
  }
  applyQueue = Promise.resolve();

  const hero = PLAYER_CHARACTERS[currentCharacter];
  pushTrace({
    id: `init_${Date.now()}`,
    ts: Date.now(),
    agent: "system",
    action: `初始化固定开场（${game.titleZh} · 主角：${hero.name}）`,
    detail: `已挂载博丽神社精品起始片区（(0,0) 境内 / (0,1) 南参道 / (-1,0) 西翼红叶擂台 / (1,0) 东翼灵泉试炼坛），主角「${hero.name}」，外部世界与异变主线由 Agent 实时生成`,
    status: "ok",
  });
}

initWorldForGame("th06", "reimu");

/* ───────── 单一事实来源：任何 Agent 提交后，都从仓库 HEAD 增量重编译被改动的文件 ───────── */

function persistCurrentWorldSnapshotToDisk(): void {
  saveWorldSnapshotToDisk(repo.snapshot(), {
    gameId: currentGameId,
    character: currentCharacter,
  });
}

function worldPayload(changed: string[] = []) {
  return {
    character: currentCharacter,
    compiled,
    changed,
    runtimeOverlay: worldRuntime.getRuntimeOverlay(),
    commits: repo.log(25),
    head: repo.head,
    stable: repo.stable,
    files: repo.listFiles(),
    snapshot: repo.snapshot(),
  };
}

/**
 * 串行地把一次提交应用到服务端 `compiled`：只重新求值本次改动过的文件（其余沿用当前编译结果），
 * 同步更新人物去向表与地图优先预热队列，然后广播一次完整的 `world` 事件。
 * A-8.2: 默认不递归级联调用 `pumpPriorityChunks()`，避免玩家原地不动时后台无限铺开远方区块；
 * 仅当显式传入 `triggerPrefetch: true`（例如首次上架 map/regions.ts）时才拉起一次有界预热。
 */
function applyCommit(
  touched: string[] | undefined,
  seq = campaignSeq,
  opts?: { triggerPrefetch?: boolean },
): Promise<void> {
  const run = async () => {
    if (seq !== campaignSeq || !touched || touched.length === 0) return;
    const chk = await checkWorkingTree(repo.checkoutWorkingTree(), touched, compiled);
    if (seq !== campaignSeq) return;
    compiled = chk.compiled;
    worldRuntime.reconcileCastWithCompiled(compiled);
    worldRuntime.seedPrioritiesFromCompiled(compiled);
    persistCurrentWorldSnapshotToDisk();
    broadcast("world", worldPayload(touched));
    if (opts?.triggerPrefetch) {
      pumpPriorityChunks();
    }
  };
  const next = applyQueue.then(run, run);
  applyQueue = next.catch(() => undefined);
  return next;
}

function ensureChunk(cx: number, cy: number): Promise<{ ok: boolean; chunk: unknown; error?: string }> {
  const key = chunkKey(cx, cy);
  if (compiled.chunks[key]) {
    return Promise.resolve({ ok: true, chunk: compiled.chunks[key] });
  }
  if (worldRuntime.agentsPaused) {
    return Promise.resolve({ ok: false, chunk: null, error: "后台 Agent 生成已暂停（零兜底）" });
  }
  if (worldRuntime.llmError?.fatal) {
    return Promise.resolve({ ok: false, chunk: null, error: worldRuntime.llmError.message });
  }
  if (!getLLMConfigFromEnv().apiKey) {
    return Promise.resolve({ ok: false, chunk: null, error: "未配置 API Key，无法由 Agent 生成新区块" });
  }
  const isOriginChunk = cx === 0 && cy === 0;
  // R2-3 / R3-5: 在总导演开局初始化完成（directorInitPending === false 且 regions + story + 起始神社实体就绪）前，严禁外围非 (0,0) Builder 抢跑！
  if (!isOriginChunk && !isDirectorInitReady(compiled, directorInitPending) && !directorPromise) {
    return Promise.resolve({
      ok: false,
      chunk: null,
      error: "总导演尚未完成开局初始化（regions / story / 起始神社），暂不生成外围区块",
    });
  }
  // 强约束：任何新区块必须与现有已生成区域四向（N/S/W/E）直接联通，禁止在远方凭空生成孤岛！
  if (!hasGeneratedOrthogonalNeighbor(compiled.chunks, cx, cy)) {
    worldRuntime.addPriorityDestination(compiled, {
      chunk: [cx, cy],
      reason: `通往 (${cx},${cy}) 的直接连通扩展`,
      priority: 82,
      source: "player_frontier",
    });
    pumpPriorityChunks();
    return Promise.resolve({
      ok: false,
      chunk: null,
      error: `区块 (${cx},${cy}) 尚未与已生成区域直接联通，已优先推进前沿连通区块`,
    });
  }
  if (inFlightChunks.has(key)) return inFlightChunks.get(key)!;

  const seq = campaignSeq;
  const cleanupSeq = disconnectCleanupSeq;
  const campaign = getCurrentCampaignContext();
  let p: Promise<{ ok: boolean; chunk: unknown; error?: string }> | null = null;
  p = (async () => {
    try {
      if (!isOriginChunk && (directorInitPending || !isDirectorInitReady(compiled, directorInitPending)) && directorPromise) {
        await directorPromise;
      }
      if (seq !== campaignSeq) {
        return { ok: false, chunk: null, error: "战役已切换，已取消旧区块生成" };
      }
      if (cleanupSeq !== disconnectCleanupSeq) {
        return { ok: false, chunk: null, error: "前端页面已关闭，已取消区块生成" };
      }
      if (worldRuntime.agentsPaused || worldRuntime.llmError?.fatal) {
        return { ok: false, chunk: null, error: "后台 Agent 生成已暂停（零兜底）" };
      }
      if (!isOriginChunk && !isDirectorInitReady(compiled, directorInitPending)) {
        return { ok: false, chunk: null, error: "总导演尚未完成开局初始化，跳过外围区块生成" };
      }
      if (compiled.chunks[key]) {
        return { ok: true, chunk: compiled.chunks[key] };
      }
      const res = await generateChunkWithBuilder(
        cx, cy, campaign, repo, () => compiled, pushTrace, false, getPlayerContext, getRuntimeHooks(seq, cleanupSeq),
      );
      if (seq !== campaignSeq || cleanupSeq !== disconnectCleanupSeq) {
        return { ok: false, chunk: null, error: "战役已切换或页面已关闭，已丢弃过期区块" };
      }
      if (res.ok) {
        const shouldRelayUrgent = worldRuntime.hasUrgentUngeneratedDestination(
          compiled,
          new Set(inFlightChunks.keys()),
        );
        await applyCommit(res.touched, seq, { triggerPrefetch: shouldRelayUrgent });
        if (compiled.chunks[key]) return { ok: true, chunk: compiled.chunks[key] };
      }
      return { ok: false, chunk: null, error: res.error };
    } finally {
      if (inFlightChunks.get(key) === p) {
        inFlightChunks.delete(key);
      }
    }
  })();
  inFlightChunks.set(key, p);
  return p;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); }
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

function getPublicLLMInfo() {
  const llmCfg = getLLMConfigFromEnv();
  return {
    hasKey: Boolean(llmCfg.apiKey),
    baseUrl: llmCfg.baseUrl,
    model: llmCfg.model,
    apiMode: llmCfg.apiMode,
  };
}

/* ───────── Issue #6: QuickJS-WASM 可执行机制、世界钩子与自定义 UI 运行期辅助函数 ───────── */

function syncLegacyPlayerStateFromRuntime() {
  playerState = {
    flags: worldRuntime.player.flags.slice(),
    inventory: worldRuntime.player.inventory.map((i) => i.name),
    clues: worldRuntime.player.clues.map((c) => c.title),
  };
}

export function buildAgentRuntimeContextFromState(
  targetCompiled: CompiledWorld,
  targetRuntime: WorldRuntimeState,
  namespaceId?: string,
  extra?: {
    event?: AgentRuntimeContext["event"];
    uiEvent?: AgentRuntimeContext["uiEvent"];
    clientContext?: Record<string, unknown>;
  },
): AgentRuntimeContext {
  const p = targetRuntime.player;
  const cc = extra?.clientContext && typeof extra.clientContext === "object" ? extra.clientContext : {};
  const ccPlayer = cc.player && typeof cc.player === "object" ? (cc.player as Record<string, unknown>) : {};

  const flags: Record<string, boolean> = {};
  for (const f of p.flags) flags[f] = true;
  if (Array.isArray(cc.flags)) {
    for (const f of cc.flags) if (typeof f === "string" && f) flags[f] = true;
  } else if (cc.flags && typeof cc.flags === "object") {
    for (const [k, v] of Object.entries(cc.flags as Record<string, unknown>)) flags[k] = Boolean(v);
  }

  const gauges: Record<string, number> = {};
  for (const m of Object.values(targetCompiled.mechanics ?? {})) {
    for (const g of m.gauges ?? []) gauges[g.id] = g.initial;
  }
  for (const [k, v] of Object.entries(p.gauges)) {
    if (typeof v === "number" && Number.isFinite(v)) gauges[k] = v;
  }
  if (cc.gauges && typeof cc.gauges === "object") {
    for (const [k, v] of Object.entries(cc.gauges as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) gauges[k] = v;
    }
  }

  const inventory: ItemDef[] = Array.isArray(cc.inventory)
    ? (cc.inventory as ItemDef[])
    : p.inventory.map((i) => ({
        id: i.id,
        name: i.name,
        kind: (i.kind === "charm" || i.kind === "material" || i.kind === "key_item" ? i.kind : "clue_item") as ItemDef["kind"],
        desc: i.desc ?? "",
      }));

  const clues: ClueDef[] = Array.isArray(cc.clues)
    ? (cc.clues as ClueDef[])
    : p.clues.map((c) => ({ id: c.id, title: c.title, region: c.region, summary: c.summary ?? "" }));

  const cx = typeof ccPlayer.cx === "number" ? ccPlayer.cx : p.position.cx;
  const cy = typeof ccPlayer.cy === "number" ? ccPlayer.cy : p.position.cy;
  const tx = typeof ccPlayer.tx === "number" ? ccPlayer.tx : p.position.tx;
  const ty = typeof ccPlayer.ty === "number" ? ccPlayer.ty : p.position.ty;
  const curChunk = targetCompiled.chunks[chunkKey(cx, cy)];
  const curRegion = targetCompiled.regions?.regions.find((r) => r.id === (p.currentRegionId ?? curChunk?.region));
  const exploredSet = new Set(p.exploredChunks);

  const allCustomState: Record<string, Record<string, unknown>> = {};
  for (const m of Object.values(targetCompiled.mechanics ?? {})) {
    allCustomState[m.id] = targetRuntime.getMechanicState(m.id, targetCompiled);
  }
  for (const [ns, val] of Object.entries(targetRuntime.customState)) {
    allCustomState[ns] = { ...(allCustomState[ns] ?? {}), ...val };
  }
  const state = namespaceId ? targetRuntime.getMechanicState(namespaceId, targetCompiled) : {};

  const seenQ = new Set<string>();
  const activeQuests: NonNullable<AgentRuntimeContext["world"]>["activeQuests"] = [];
  for (const q of [...targetRuntime.dynamicQuests, ...(targetCompiled.story?.questChain ?? [])]) {
    if (!q?.id || seenQ.has(q.id)) continue;
    if (!targetRuntime.discoveredQuestIds.has(q.id) && !targetRuntime.dynamicQuests.some((dq) => dq.id === q.id)) continue;
    seenQ.add(q.id);
    activeQuests.push({
      id: q.id,
      title: q.title,
      description: q.description,
      targetChunk: q.targetChunk,
      targetName: q.targetName,
      completeFlag: q.completeFlag,
      hint: q.hint,
      completed: Boolean(flags[q.completeFlag]),
    });
  }

  const ccWorld = cc.world && typeof cc.world === "object" ? (cc.world as Record<string, unknown>) : {};
  const dialogueCtx =
    (cc.dialogue && typeof cc.dialogue === "object" ? cc.dialogue : ccWorld.dialogue) as
      | NonNullable<AgentRuntimeContext["world"]>["dialogue"]
      | undefined;
  const combatCtx =
    (cc.combat && typeof cc.combat === "object" ? cc.combat : ccWorld.combat) as
      | NonNullable<AgentRuntimeContext["world"]>["combat"]
      | undefined;

  return {
    player: {
      character: p.character,
      cx,
      cy,
      tx,
      ty,
      ...(typeof ccPlayer.hp === "number" ? { hp: ccPlayer.hp } : {}),
      ...(typeof ccPlayer.maxHp === "number" ? { maxHp: ccPlayer.maxHp } : {}),
      ...(typeof ccPlayer.spirit === "number" ? { spirit: ccPlayer.spirit } : {}),
      ...(typeof ccPlayer.maxSpirit === "number" ? { maxSpirit: ccPlayer.maxSpirit } : {}),
      regionId: (typeof ccPlayer.regionId === "string" ? ccPlayer.regionId : undefined) ?? p.currentRegionId ?? curChunk?.region,
      regionName: (typeof ccPlayer.regionName === "string" ? ccPlayer.regionName : undefined) ?? p.currentRegionName ?? curRegion?.name,
      chunkTitle: (typeof ccPlayer.chunkTitle === "string" ? ccPlayer.chunkTitle : undefined) ?? p.currentChunkTitle ?? curChunk?.title,
    },
    flags,
    gauges,
    inventory,
    clues,
    state,
    allCustomState,
    ...(targetRuntime.combatModifiers ? { combatModifiers: { ...targetRuntime.combatModifiers } } : {}),
    world: {
      regions: (targetCompiled.regions?.regions ?? []).map((r) => ({
        id: r.id,
        name: r.name,
        biome: r.biome,
        center: r.center,
        radius: r.radius,
      })),
      chunks: Object.values(targetCompiled.chunks).map((c) => ({
        cx: c.cx,
        cy: c.cy,
        biome: c.biome,
        region: c.region,
        title: c.title,
        entityCount: c.entities.length,
        explored: exploredSet.has(chunkKey(c.cx, c.cy)),
      })),
      activeQuests,
      nearbyEntities: p.nearbyEntities.length
        ? p.nearbyEntities
        : (curChunk?.entities ?? []).map((e) => ({
            id: e.id,
            name: e.name,
            kind: e.kind,
            x: e.x,
            y: e.y,
            done: Boolean(e.completedIfFlag && flags[e.completedIfFlag]),
          })),
      mechanics: Object.values(targetCompiled.mechanics ?? {}).map((m) => ({
        id: m.id,
        title: m.title,
        gauges: m.gauges,
        actions: (m.actions ?? []).map((a) => ({ id: a.id, name: a.name, desc: a.desc })),
      })),
      storyTitle: targetCompiled.story?.title,
      storyPremise: targetCompiled.story?.premise,
      dialogue: dialogueCtx ?? (p.inDialogueWith ? { entityId: p.inDialogueWith.entityId, speaker: p.inDialogueWith.name, text: "", nodeIndex: p.inDialogueWith.nodeIndex } : null),
      combat: combatCtx ?? null,
    },
    ...(extra?.event ? { event: extra.event } : {}),
    ...(extra?.uiEvent ? { uiEvent: extra.uiEvent } : {}),
    now: Date.now(),
  };
}

export function buildAgentRuntimeContext(
  namespaceId?: string,
  extra?: {
    event?: AgentRuntimeContext["event"];
    uiEvent?: AgentRuntimeContext["uiEvent"];
    clientContext?: Record<string, unknown>;
  },
): AgentRuntimeContext {
  return buildAgentRuntimeContextFromState(compiled, worldRuntime, namespaceId, extra);
}

export async function executeMechanicActionLive(
  targetRepo: WorldRepo,
  targetCompiled: CompiledWorld,
  targetRuntime: WorldRuntimeState,
  opts: {
    mechanicId: string;
    actionId: string;
    payload?: Record<string, unknown>;
    clientContext?: Record<string, unknown>;
  },
): Promise<{
  status: number;
  ok: boolean;
  executedCode: boolean;
  patch?: MechanicPatchResult;
  overlayChanged: boolean;
  wakeDirector: boolean;
  wakeReason?: string;
  error?: string;
}> {
  const mech = targetCompiled.mechanics?.[opts.mechanicId];
  if (!mech) {
    return { status: 404, ok: false, executedCode: false, overlayChanged: false, wakeDirector: false, error: `未找到规则机制: ${opts.mechanicId}` };
  }
  const sourcePath = mech.sourcePath ?? `mechanics/${mech.id}.ts`;
  const tsSource = targetRepo.readFile(sourcePath);
  const ctx = buildAgentRuntimeContextFromState(targetCompiled, targetRuntime, mech.id, { clientContext: opts.clientContext });

  if (tsSource) {
    const res = await invokeMechanicActionInSandbox(sourcePath, tsSource, opts.actionId, ctx, opts.payload);
    if (res.executedCode) {
      let overlayChanged = false;
      let wakeDirector = false;
      let wakeReason: string | undefined;
      if (res.ok && res.patch) {
        const applied = targetRuntime.applyMechanicPatch(targetCompiled, mech.id, res.patch);
        overlayChanged = applied.overlayChanged;
        wakeDirector = applied.wakeDirector;
        wakeReason = applied.wakeReason;
      }
      return {
        status: 200,
        ok: res.ok,
        executedCode: true,
        patch: res.patch,
        overlayChanged,
        wakeDirector,
        wakeReason,
        error: res.error,
      };
    }
    if (!res.ok && res.error) {
      return { status: 200, ok: false, executedCode: false, overlayChanged: false, wakeDirector: false, error: res.error };
    }
  }

  // 旧版声明式 MechanicActionDef 兼容回退
  const act = mech.actions?.find((a) => a.id === opts.actionId);
  if (!act) {
    return { status: 404, ok: false, executedCode: false, overlayChanged: false, wakeDirector: false, error: `机制 ${opts.mechanicId} 中未找到动作: ${opts.actionId}` };
  }
  const staticPatch: MechanicPatchResult = {
    ok: true,
    ...(act.gaugeDelta ? { gaugeDelta: act.gaugeDelta } : {}),
    ...(act.setFlag ? { flags: { [act.setFlag]: true } } : {}),
    ...(act.giveItem ? { giveItems: [act.giveItem] } : {}),
    ...(act.effects ? { effects: act.effects } : {}),
    ...(act.logMessage ? { logMessage: act.logMessage } : {}),
  };
  const applied = targetRuntime.applyMechanicPatch(targetCompiled, mech.id, staticPatch);
  return {
    status: 200,
    ok: true,
    executedCode: false,
    patch: staticPatch,
    overlayChanged: applied.overlayChanged,
    wakeDirector: applied.wakeDirector,
    wakeReason: applied.wakeReason,
  };
}

export async function executeMechanicHooksLive(
  targetRepo: WorldRepo,
  targetCompiled: CompiledWorld,
  targetRuntime: WorldRuntimeState,
  opts: {
    evType: WorldEventType | null;
    summary?: string;
    cx: number;
    cy: number;
    entityId?: string;
    entityName?: string;
    payload?: Record<string, unknown>;
    clientContext?: Record<string, unknown>;
  },
): Promise<{
  hookPatches: { mechanicId: string; hook: MechanicHookName; patch: MechanicPatchResult }[];
  overlayChanged: boolean;
  wakeDirector: boolean;
  wakeReason?: string;
}> {
  const hookPatches: { mechanicId: string; hook: MechanicHookName; patch: MechanicPatchResult }[] = [];
  let overlayChanged = false;
  let wakeDirector = false;
  let wakeReason: string | undefined;

  const mechs = Object.values(targetCompiled.mechanics ?? {});
  if (mechs.length === 0) return { hookPatches, overlayChanged, wakeDirector };

  const hooksToRun: MechanicHookName[] = [];
  if (opts.evType === "player_move_chunk") hooksToRun.push("onChunkEnter");
  if (opts.evType === "dialogue_choice" || opts.evType === "dialogue_free_input" || opts.evType === "player_interact") {
    hooksToRun.push("onDialogue");
  }
  if (opts.evType) hooksToRun.push("onEvent");
  hooksToRun.push("onCombatModifier");

  const eventObj: AgentRuntimeContext["event"] = {
    type: opts.evType ?? "custom_event",
    summary: opts.summary,
    cx: opts.cx,
    cy: opts.cy,
    entityId: opts.entityId,
    speaker: typeof opts.payload?.speaker === "string" ? opts.payload.speaker : opts.entityName,
    choiceLabel: typeof opts.payload?.choiceLabel === "string" ? opts.payload.choiceLabel : undefined,
    playerText: typeof opts.payload?.playerText === "string" ? opts.payload.playerText : undefined,
    payload: opts.payload,
  };

  for (const mech of mechs) {
    const declared = mech.hooks ?? [];
    if (declared.length === 0) continue;
    const sourcePath = mech.sourcePath ?? `mechanics/${mech.id}.ts`;
    const tsSource = targetRepo.readFile(sourcePath);
    if (!tsSource) continue;

    for (const hookName of hooksToRun) {
      if (!declared.includes(hookName)) continue;
      const ctx = buildAgentRuntimeContextFromState(targetCompiled, targetRuntime, mech.id, {
        event: eventObj,
        clientContext: opts.clientContext,
      });
      const res = await invokeMechanicHookInSandbox(sourcePath, tsSource, hookName, ctx);
      if (!res.ok || !res.executedCode || !res.patch || Object.keys(res.patch).length === 0) continue;

      // onCombatModifier 为纯数值修正计算钩子：剥离非 combatModifiers 副作用，且仅在修正值真正变化时才产生补丁与广播，防止状态同步死循环
      const effectivePatch: MechanicPatchResult =
        hookName === "onCombatModifier"
          ? (res.patch.combatModifiers ? { combatModifiers: res.patch.combatModifiers } : {})
          : res.patch;
      if (Object.keys(effectivePatch).length === 0) continue;

      const applied = targetRuntime.applyMechanicPatch(targetCompiled, mech.id, effectivePatch, {
        entityId: opts.entityId,
        entityName: opts.entityName,
        chunk: [opts.cx, opts.cy],
      });
      if (hookName === "onCombatModifier" && !applied.overlayChanged) {
        continue;
      }
      if (applied.overlayChanged) overlayChanged = true;
      if (applied.wakeDirector) {
        wakeDirector = true;
        wakeReason = applied.wakeReason;
      }
      hookPatches.push({ mechanicId: mech.id, hook: hookName, patch: effectivePatch });
    }
  }

  return { hookPatches, overlayChanged, wakeDirector, wakeReason };
}

/** 剥离可能被刚执行的 patch 变更过的运行态字段，保留非变异的界面/战斗辅助提示，防止重渲染被旧 clientContext 覆盖 */
function stripMutatedClientContextFields(
  clientContext?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!clientContext || typeof clientContext !== "object") return undefined;
  const cleaned: Record<string, unknown> = {};
  const blocked = new Set(["flags", "gauges", "inventory", "clues", "state", "allCustomState", "combatModifiers"]);
  for (const [k, v] of Object.entries(clientContext)) {
    if (!blocked.has(k)) cleaned[k] = v;
  }
  return cleaned;
}

function resolveUIPanelTarget(
  targetCompiled: CompiledWorld,
  panelId?: string,
  slot?: UIPanelOverrideSlot,
): UIPanelDef | null {
  if (panelId) return targetCompiled.panels?.[panelId] ?? null;
  if (slot) {
    const panels = Object.values(targetCompiled.panels ?? {});
    const repl = panels.find((p) => p.overrideSlot === slot && p.hasRender && p.overrideMode === "replace");
    if (repl) return repl;
    return panels.find((p) => p.overrideSlot === slot && p.hasRender) ?? null;
  }
  return null;
}

export async function renderUIPanelLive(
  targetRepo: WorldRepo,
  targetCompiled: CompiledWorld,
  targetRuntime: WorldRuntimeState,
  opts: { panelId?: string; slot?: UIPanelOverrideSlot; clientContext?: Record<string, unknown> },
): Promise<{ status: number; ok: boolean; panelId?: string; tree?: AgentUINode; error?: string }> {
  const panel = resolveUIPanelTarget(targetCompiled, opts.panelId, opts.slot);
  if (!panel) {
    return { status: 404, ok: false, error: `未找到 UI 面板: ${opts.panelId ?? opts.slot ?? "(empty)"}` };
  }
  const sourcePath = panel.sourcePath ?? `ui/${panel.id}.ui.ts`;
  const tsSource = targetRepo.readFile(sourcePath);
  if (!tsSource) {
    return { status: 404, ok: false, panelId: panel.id, error: `未找到 UI 源码文件: ${sourcePath}` };
  }
  const namespaceId = panel.mechanicId ?? panel.id;
  const ctx = buildAgentRuntimeContextFromState(targetCompiled, targetRuntime, namespaceId, {
    clientContext: opts.clientContext,
  });
  const rendered = await renderUIInSandbox(sourcePath, tsSource, ctx);
  return { status: 200, ok: rendered.ok, panelId: panel.id, tree: rendered.tree, error: rendered.error };
}

export async function invokeUIEventLive(
  targetRepo: WorldRepo,
  targetCompiled: CompiledWorld,
  targetRuntime: WorldRuntimeState,
  opts: {
    panelId?: string;
    slot?: UIPanelOverrideSlot;
    event: { action: string; payload?: Record<string, unknown> };
    clientContext?: Record<string, unknown>;
  },
): Promise<{
  status: number;
  ok: boolean;
  panelId?: string;
  patch?: MechanicPatchResult;
  tree?: AgentUINode;
  overlayChanged: boolean;
  wakeDirector: boolean;
  wakeReason?: string;
  error?: string;
}> {
  const panel = resolveUIPanelTarget(targetCompiled, opts.panelId, opts.slot);
  if (!panel) {
    return { status: 404, ok: false, overlayChanged: false, wakeDirector: false, error: `未找到 UI 面板: ${opts.panelId ?? opts.slot ?? "(empty)"}` };
  }
  const sourcePath = panel.sourcePath ?? `ui/${panel.id}.ui.ts`;
  const tsSource = targetRepo.readFile(sourcePath);
  if (!tsSource) {
    return { status: 404, ok: false, panelId: panel.id, overlayChanged: false, wakeDirector: false, error: `未找到 UI 源码文件: ${sourcePath}` };
  }
  const namespaceId = panel.mechanicId ?? panel.id;
  const ctx = buildAgentRuntimeContextFromState(targetCompiled, targetRuntime, namespaceId, {
    uiEvent: opts.event,
    clientContext: opts.clientContext,
  });
  const res = await invokeUIEventInSandbox(sourcePath, tsSource, opts.event, ctx);
  let overlayChanged = false;
  let wakeDirector = false;
  let wakeReason: string | undefined;
  let finalTree = res.tree;

  if (res.ok && res.patch) {
    const applied = targetRuntime.applyMechanicPatch(targetCompiled, namespaceId, res.patch);
    overlayChanged = applied.overlayChanged;
    wakeDirector = applied.wakeDirector;
    wakeReason = applied.wakeReason;

    const needsServerRerender =
      panel.hasRender &&
      (!finalTree ||
        Boolean(res.patch.giveItems?.length) ||
        Boolean(res.patch.consumeItemIds?.length) ||
        Boolean(res.patch.addClues?.length) ||
        Boolean(res.patch.combatModifiers) ||
        Boolean(res.patch.effects?.length) ||
        Boolean(res.patch.gaugeDelta) ||
        Boolean(res.patch.gaugeSet) ||
        Boolean(res.patch.flags) ||
        Boolean(res.patch.state));
    if (needsServerRerender) {
      const freshCtx = buildAgentRuntimeContextFromState(targetCompiled, targetRuntime, namespaceId, {
        clientContext: stripMutatedClientContextFields(opts.clientContext),
      });
      const rerendered = await renderUIInSandbox(sourcePath, tsSource, freshCtx);
      if (rerendered.ok && rerendered.tree) {
        finalTree = rerendered.tree;
      }
    }
  }

  return {
    status: 200,
    ok: res.ok,
    panelId: panel.id,
    patch: res.patch,
    tree: finalTree,
    overlayChanged,
    wakeDirector,
    wakeReason,
    error: res.error,
  };
}

/**
 * 开局三段式零撞墙编排：
 * 1) Director 先落盘 map/regions.ts + bible/story.ts（将首幕第一站定在紧邻 (0,0) 仅 1 格的邻块）；
 * 2) 后端定向先由 Builder 快速落地这 1 块首站邻块（不再乱生无关方向，省预算且抢先铺好真实道路与实体）；
 * 3) Director 续接原持久会话（KV-cache 命中）布置 (0,0) 起始神社的开场人物——此时首站邻块与实体已真实存在，
 *    台词、任务、小地图指引 100% 指向已生成可步行抵达的区块，玩家走出神社绝不撞黑墙！
 */
let openingKickoffOverride: ((campaign: CampaignContext) => void) | null = null;

/** 测试用注入钩子：替换开局编排启动器，便于 0-API 端到端验证 /api/repo/restore 触发逻辑 */
export function setOpeningKickoffOverride(fn: ((campaign: CampaignContext) => void) | null): void {
  openingKickoffOverride = fn;
}

function kickOffDirectorAndShrineEntities(campaign: CampaignContext) {
  if (!getLLMConfigFromEnv().apiKey) return;
  if (resolveOpeningResumeStep(compiled) === "ready") return;
  if (openingKickoffOverride) {
    openingKickoffOverride(campaign);
    return;
  }
  const seq = campaignSeq;
  const cleanupSeq = disconnectCleanupSeq;
  directorInitPending = true;
  let dirTask: Promise<void> | null = null;
  dirTask = (async () => {
    try {
      await runOpeningSequence({
        getCompiled: () => compiled,
        isAborted: () => seq !== campaignSeq || cleanupSeq !== disconnectCleanupSeq,
        isPausedOrFatal: () => worldRuntime.agentsPaused || Boolean(worldRuntime.llmError?.fatal),
        runPlanWorld: () =>
          runDirectorCampaignPlan(
            campaign,
            repo,
            () => compiled,
            pushTrace,
            getPlayerContext,
            undefined,
            getRuntimeHooks(seq, cleanupSeq),
            "plan_world",
          ),
        onBootstrapChunkStart: (fcx, fcy) => {
          pushTrace({
            id: `bootstrap_first_${Date.now()}`,
            ts: Date.now(),
            agent: "system",
            action: `bootstrap-first-chunk (${fcx},${fcy})`,
            detail: `开局先定向落地首站紧邻区块 (${fcx},${fcy})，确保开场 NPC 与任务指引 100% 指向已生成可步行抵达之地`,
            status: "run",
          });
        },
        runBootstrapChunk: (fcx, fcy) =>
          generateChunkWithBuilder(
            fcx,
            fcy,
            campaign,
            repo,
            () => compiled,
            pushTrace,
            false,
            getPlayerContext,
            getRuntimeHooks(seq, cleanupSeq),
            { fastBootstrap: true },
          ),
        runPopulateOrigin: () =>
          runDirectorCampaignPlan(
            campaign,
            repo,
            () => compiled,
            pushTrace,
            getPlayerContext,
            undefined,
            getRuntimeHooks(seq, cleanupSeq),
            "populate_origin",
          ),
        runOriginFallbackBuilder: () =>
          generateChunkWithBuilder(
            0,
            0,
            campaign,
            repo,
            () => compiled,
            pushTrace,
            true,
            getPlayerContext,
            getRuntimeHooks(seq, cleanupSeq),
          ),
        applyCommit: (touched) => applyCommit(touched, seq),
      });
    } finally {
      if (seq === campaignSeq) {
        directorInitPending = false;
        if (directorPromise === dirTask) directorPromise = null;
      }
    }
    if (seq === campaignSeq && cleanupSeq === disconnectCleanupSeq && isDirectorInitReady(compiled, directorInitPending)) {
      if (worldRuntime.hasUrgentUngeneratedDestination(compiled, new Set(inFlightChunks.keys()))) {
        pumpPriorityChunks();
      }
    }
  })();
  directorPromise = dirTask;
}

/** 渐进式续写剧本：当前已发现并解锁的主线目标全部完成（或全部已发现目标完成）时，自动唤起总导演展开下一幕 */
function maybeContinueStory() {
  if (worldRuntime.agentsPaused || worldRuntime.llmError?.fatal || sseClients.size === 0) return;
  const story = compiled.story;
  const discoveredStory = (story?.questChain ?? []).filter((q) => worldRuntime.discoveredQuestIds.has(q.id));
  const steps = [...worldRuntime.dynamicQuests, ...discoveredStory];
  if (!story || steps.length === 0 || directorBusy) return;
  const done = new Set(worldRuntime.player.flags.length ? worldRuntime.player.flags : playerState.flags);
  const isUnlocked = (q: (typeof steps)[number]) => {
    if (q.unlockIfFlag && !done.has(q.unlockIfFlag)) return false;
    if (q.unlockIfAnyFlag && q.unlockIfAnyFlag.length > 0 && !q.unlockIfAnyFlag.some((f) => done.has(f))) return false;
    return true;
  };
  const unlocked = steps.filter(isUnlocked);
  if (unlocked.length === 0) return;
  const unlockedMain = unlocked.filter((q) => (q.track ?? "main") === "main");
  const mainDone = unlockedMain.length > 0 && unlockedMain.every((q) => done.has(q.completeFlag));
  const allUnlockedDone = unlocked.every((q) => done.has(q.completeFlag));
  if (!mainDone && !allUnlockedDone) return;

  const doneIds = steps.filter((q) => done.has(q.completeFlag)).map((q) => q.id).sort().join(",");
  const storyKey = `${story.title}|${doneIds}|${steps.length}`;
  if (storyContinuationFor === storyKey) return;
  storyContinuationFor = storyKey;
  const reason = mainDone
    ? "玩家已完成当前阶段的主线目标，请基于玩家的经历与选择渐进展开下一幕剧情与新的分支/支线"
    : "玩家已完成当前所有已显现的目标，请渐进展开新的剧情与去处";
  void runDirectorTask(reason);
}

let directorBusy = false;
async function runDirectorTask(occasion?: string): Promise<{ ok: boolean; error?: string }> {
  const seq = campaignSeq;
  const cleanupSeq = disconnectCleanupSeq;
  directorBusy = true;
  try {
    const res = await runDirectorCampaignPlan(
      getCurrentCampaignContext(), repo, () => compiled, pushTrace, getPlayerContext, occasion, getRuntimeHooks(seq, cleanupSeq),
    );
    if (res.ok && cleanupSeq === disconnectCleanupSeq) await applyCommit(res.touched, seq);
    return { ok: res.ok && seq === campaignSeq && cleanupSeq === disconnectCleanupSeq, error: res.error };
  } finally {
    directorBusy = false;
  }
}

/** 机制/面板生长：后台进行、按 id 去重，完成后通过 world 事件推送 */
function startGrowth(mechanic: string | undefined, panel: string | undefined, contextHint: string | undefined) {
  const key = `${mechanic ?? ""}|${panel ?? ""}`;
  if (inFlightGrowth.has(key)) return inFlightGrowth.get(key)!;
  const seq = campaignSeq;
  const cleanupSeq = disconnectCleanupSeq;
  const p = (async () => {
    const res = await generateGrowthWithRulesmithAndInterface({
      campaign: getCurrentCampaignContext(),
      mechanicId: mechanic,
      panelId: panel,
      contextHint,
      repo,
      getCompiled: () => compiled,
      getPlayer: getPlayerContext,
      runtimeHooks: getRuntimeHooks(seq, cleanupSeq),
      sink: pushTrace,
    });
    if (res.ok && cleanupSeq === disconnectCleanupSeq) await applyCommit(res.touched, seq);
    return res;
  })().finally(() => {
    if (inFlightGrowth.get(key) === p) inFlightGrowth.delete(key);
  });
  inFlightGrowth.set(key, p);
  return p;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  if (url.pathname === "/api/events" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ head: repo.head })}\n\n`);
    sseClients.add(res);
    disconnectCleanup.onClientConnect();
    let closed = false;
    const handleClose = () => {
      if (closed) return;
      closed = true;
      sseClients.delete(res);
      disconnectCleanup.onClientDisconnect();
    };
    req.on("close", handleClose);
    res.on("close", handleClose);
    return;
  }

  if (url.pathname === "/api/games" && req.method === "GET") {
    sendJson(res, 200, { games: loadGamesIndex() });
    return;
  }

  if (url.pathname === "/api/state" && req.method === "GET") {
    const diskSave = getDiskSaveSummary();
    sendJson(res, 200, {
      gameId: currentGameId,
      character: currentCharacter,
      compiled,
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
      eventQueue: worldRuntime.getRecentEvents(40),
      commits: repo.log(25),
      head: repo.head,
      stable: repo.stable,
      traces: traceHistory.slice(-200),
      telemetry: telemetryLog.slice(-60),
      files: repo.listFiles(),
      llm: getPublicLLMInfo(),
      savedCheckpoint: diskSave.checkpoint,
      hasDiskSnapshot: diskSave.hasSnapshot,
    });
    return;
  }

  if (url.pathname === "/api/traces" && req.method === "GET") {
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Math.max(1, Math.min(500, Number(limitParam) || 500)) : traceHistory.length;
    sendJson(res, 200, {
      total: traceHistory.length,
      traces: traceHistory.slice(-limit),
    });
    return;
  }

  if (url.pathname === "/api/campaign/start" && req.method === "POST") {
    const body = await readJsonBody(req);
    const gameId = String(body.gameId ?? "th06");
    const character = normalizePlayerCharacter(body.character);
    if (!getLLMConfigFromEnv().apiKey) {
      sendJson(res, 400, {
        ok: false,
        error: "请先配置有效的 API Key。本游戏不提供任何离线/程序化内容兜底，新建游戏需要由 Agent 实时生成世界。",
        llm: getPublicLLMInfo(),
      });
      return;
    }

    clearDiskSaves();
    initWorldForGame(gameId, character);
    persistCurrentWorldSnapshotToDisk();
    kickOffDirectorAndShrineEntities(getCurrentCampaignContext());

    sendJson(res, 200, {
      ok: true,
      gameId: currentGameId,
      character: currentCharacter,
      compiled,
      commits: repo.log(25),
      head: repo.head,
      stable: repo.stable,
      files: repo.listFiles(),
      snapshot: repo.snapshot(),
      llm: getPublicLLMInfo(),
    });
    return;
  }

  if (url.pathname === "/api/chunk/ensure" && req.method === "POST") {
    const body = await readJsonBody(req);
    const cx = Number(body.cx ?? 0);
    const cy = Number(body.cy ?? 0);
    if (!Number.isInteger(cx) || !Number.isInteger(cy)) {
      sendJson(res, 400, { ok: false, error: "区块坐标必须为整数" });
      return;
    }
    const result = await ensureChunk(cx, cy);
    if (result.ok) {
      persistCurrentWorldSnapshotToDisk();
    }
    sendJson(res, 200, {
      ok: result.ok,
      chunk: result.chunk,
      assets: compiled.assets,
      error: result.error,
      head: repo.head,
      commits: repo.log(25),
      files: repo.listFiles(),
      snapshot: result.ok ? repo.snapshot() : undefined,
    });
    return;
  }

  if (url.pathname === "/api/repo/rollback" && req.method === "POST") {
    const body = await readJsonBody(req);
    const targetId = typeof body.targetId === "string" && body.targetId.trim() ? body.targetId.trim() : undefined;
    const reason = typeof body.reason === "string" ? body.reason : "玩家/守护进程触发回滚";
    const prevHead = repo.head;
    let rev;
    try {
      rev = repo.rollback(targetId, reason);
    } catch (err: unknown) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const noop = rev.id === prevHead;
    if (!noop) {
      const wt = repo.checkoutWorkingTree(rev.id);
      const rechecked = await checkWorkingTree(wt);
      compiled = rechecked.compiled;
      campaignSeq += 1;
      directorPromise = null;
      directorInitPending = false;
      rotateCampaignSession(currentGameId, currentCharacter);
      pushTrace({
        id: `rb_${Date.now()}`, ts: Date.now(), agent: "gate",
        action: `rollback -> ${rev.id.slice(0, 8)}`,
        detail: reason, status: "warn",
      });
      persistCurrentWorldSnapshotToDisk();
      broadcast("world-reset", {
        character: currentCharacter,
        compiled,
        runtimeOverlay: worldRuntime.getRuntimeOverlay(),
        commits: repo.log(25),
        head: repo.head,
        stable: repo.stable,
        files: repo.listFiles(),
      });
    }
    sendJson(res, 200, {
      ok: true,
      noop,
      character: currentCharacter,
      compiled,
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
      commits: repo.log(25),
      head: repo.head,
      stable: repo.stable,
      files: repo.listFiles(),
      snapshot: repo.snapshot(),
    });
    return;
  }

  if (url.pathname === "/api/repo/promote" && req.method === "POST") {
    repo.promoteHeadToStable();
    persistCurrentWorldSnapshotToDisk();
    sendJson(res, 200, {
      ok: true, head: repo.head, stable: repo.stable, commits: repo.log(25), snapshot: repo.snapshot(),
    });
    return;
  }

  if (url.pathname === "/api/admin/agents" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      agentsPaused: worldRuntime.agentsPaused,
      llmError: worldRuntime.llmError,
      sseClients: sseClients.size,
      inFlightChunks: inFlightChunks.size,
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
    });
    return;
  }

  if (url.pathname === "/api/admin/agents" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (typeof body.paused === "boolean") {
      worldRuntime.agentsPaused = body.paused;
      if (body.paused && reactiveDirectorTimer) {
        clearTimeout(reactiveDirectorTimer);
        reactiveDirectorTimer = null;
      }
      pushTrace({
        id: `admin_agents_${Date.now()}`,
        ts: Date.now(),
        agent: "system",
        action: body.paused ? "agents-paused" : "agents-resumed",
        detail: body.paused
          ? "已暂停后台 Agent 生成与预热（零程序化兜底）"
          : "已恢复后台 Agent 生成与预热",
        status: "ok",
      });
      broadcastRuntimeState();
    }
    sendJson(res, 200, {
      ok: true,
      agentsPaused: worldRuntime.agentsPaused,
      llmError: worldRuntime.llmError,
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
    });
    return;
  }

  if (url.pathname === "/api/save" && req.method === "GET") {
    sendJson(res, 200, { ok: true, ...getDiskSaveSummary() });
    return;
  }

  if (url.pathname === "/api/save/checkpoint" && req.method === "POST") {
    const body = await readJsonBody(req);
    const rawCp = (body.checkpoint && typeof body.checkpoint === "object" && !Array.isArray(body.checkpoint))
      ? (body.checkpoint as Record<string, unknown>)
      : (typeof body.gameId === "string" && typeof body.wx === "number" && typeof body.wy === "number")
        ? body
        : null;
    if (!rawCp) {
      sendJson(res, 400, { ok: false, error: "Invalid checkpoint payload" });
      return;
    }
    const saved = saveCheckpointToDisk(rawCp);
    sendJson(res, 200, { ok: true, savedAt: saved.savedAt });
    return;
  }

  if (url.pathname === "/api/save" && req.method === "DELETE") {
    clearDiskSaves();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (url.pathname === "/api/repo/restore" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (body.character === "reimu" || body.character === "marisa") {
      currentCharacter = body.character;
    }
    const requestedGameId = typeof body.gameId === "string" && body.gameId.trim() ? body.gameId.trim() : undefined;
    let openingResumed = false;
    let openingStage = resolveOpeningResumeStep(compiled);
    const hasClientSnapshot = Boolean(body.snapshot && typeof body.snapshot === "object");
    const diskSnapEnvelope = hasClientSnapshot ? null : loadWorldSnapshotFromDisk();
    const effectiveSnapshot = (hasClientSnapshot
      ? body.snapshot
      : diskSnapEnvelope?.snapshot) as RepoSnapshot | undefined;
    const restoredFromDisk = !hasClientSnapshot && Boolean(effectiveSnapshot);

    if (effectiveSnapshot && typeof effectiveSnapshot === "object") {
      repo = WorldRepo.fromSnapshot(effectiveSnapshot);
      const wt = repo.checkoutWorkingTree(repo.head);
      const chk = await checkWorkingTree(wt);
      compiled = chk.compiled;
      if (compiled.story?.gameId) {
        currentGameId = compiled.story.gameId;
        currentIncidentName = resolveGameEntry(currentGameId).incident ?? currentIncidentName;
      } else if (requestedGameId) {
        const g = resolveGameEntry(requestedGameId);
        currentGameId = g.id;
        currentIncidentName = g.incident ?? currentIncidentName;
      }
      campaignSeq += 1;
      directorPromise = null;
      directorInitPending = false;
      inFlightChunks.clear();
      if (reactiveDirectorTimer) {
        clearTimeout(reactiveDirectorTimer);
        reactiveDirectorTimer = null;
      }
      worldRuntime.reset(currentCharacter);
      rotateCampaignSession(currentGameId, currentCharacter);
      const rawOverlay =
        (body.runtimeOverlay && typeof body.runtimeOverlay === "object"
          ? body.runtimeOverlay
          : body.overlay && typeof body.overlay === "object"
            ? body.overlay
            : undefined) as (Partial<import("../shared/world/types").RuntimeWorldOverlay> & { gauges?: Record<string, number> }) | undefined;
      if (rawOverlay) {
        worldRuntime.restoreRuntimeOverlay(rawOverlay);
      }
      if (body.pauseAgents === true) {
        worldRuntime.agentsPaused = true;
      }
      persistCurrentWorldSnapshotToDisk();
      openingStage = resolveOpeningResumeStep(compiled);
      openingResumed = shouldResumeOpeningOnRestore(compiled, {
        hasApiKey: Boolean(getLLMConfigFromEnv().apiKey),
        agentsPaused: worldRuntime.agentsPaused,
        hasFatalLlmError: Boolean(worldRuntime.llmError?.fatal),
      });
      if (openingResumed) {
        kickOffDirectorAndShrineEntities(getCurrentCampaignContext());
      }
      const hero = PLAYER_CHARACTERS[currentCharacter];
      pushTrace({
        id: `restore_${Date.now()}`, ts: Date.now(), agent: "system",
        action: `restore ${repo.head.slice(0, 8)}`,
        detail: `已从${restoredFromDisk ? "本机磁盘" : "本地持久化"}存档恢复世界仓库（主角：${hero.name}${worldRuntime.agentsPaused ? "，后台 Agent 已暂停" : ""}${openingResumed ? `，继续完成中断的开局阶段(${openingStage})` : ""}）与已有内容`, status: "ok",
      });
      broadcastRuntimeState();
    } else {
      if (requestedGameId && !compiled.story?.gameId) {
        const g = resolveGameEntry(requestedGameId);
        currentGameId = g.id;
        currentIncidentName = g.incident ?? currentIncidentName;
      }
      if (body.pauseAgents === true) {
        worldRuntime.agentsPaused = true;
      }
      openingStage = resolveOpeningResumeStep(compiled);
      openingResumed = shouldResumeOpeningOnRestore(compiled, {
        hasApiKey: Boolean(getLLMConfigFromEnv().apiKey),
        agentsPaused: worldRuntime.agentsPaused,
        hasFatalLlmError: Boolean(worldRuntime.llmError?.fatal),
      });
      if (openingResumed && !directorInitPending && !directorPromise) {
        kickOffDirectorAndShrineEntities(getCurrentCampaignContext());
      }
    }
    sendJson(res, 200, {
      ok: true, gameId: currentGameId, character: currentCharacter, compiled,
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
      openingResumed,
      openingStage,
      snapshotRestored: Boolean(effectiveSnapshot),
      restoredFromDisk,
      snapshot: repo.snapshot(),
      commits: repo.log(25),
      head: repo.head, stable: repo.stable, files: repo.listFiles(), llm: getPublicLLMInfo(),
    });
    return;
  }

  if (url.pathname === "/api/repo/file" && req.method === "GET") {
    const p = url.searchParams.get("path") ?? "AGENTS.md";
    const content = repo.readFile(p);
    sendJson(res, 200, { path: p, content: content ?? null, files: repo.listFiles() });
    return;
  }

  if (url.pathname === "/api/player/event" && req.method === "POST") {
    const body = await readJsonBody(req);
    const snap = body.snapshot as Partial<PlayerSnapshot> | undefined;
    if (snap && typeof snap === "object") {
      worldRuntime.updatePlayerSnapshot(snap);
      playerState = {
        flags: worldRuntime.player.flags.slice(),
        inventory: worldRuntime.player.inventory.map((i) => i.name),
        clues: worldRuntime.player.clues.map((c) => c.title),
      };
    }

    const evType = typeof body.type === "string" ? (body.type as WorldEventType) : null;
    const summary = typeof body.summary === "string" ? body.summary : "";
    const importance = body.importance === "high" || body.importance === "low" ? body.importance : "normal";
    const payload = body.payload && typeof body.payload === "object" ? (body.payload as Record<string, unknown>) : undefined;
    const cx = Number(body.cx ?? worldRuntime.player.position.cx ?? 0);
    const cy = Number(body.cy ?? worldRuntime.player.position.cy ?? 0);

    if (evType && summary) {
      worldRuntime.pushEvent({
        type: evType,
        importance,
        cx,
        cy,
        lx: worldRuntime.player.position.lx,
        ly: worldRuntime.player.position.ly,
        summary,
        payload,
      });
    }

    let wakeDirector = false;
    let wakeReason: string | undefined;
    let overlayChanged = false;

    const entityId = typeof body.entityId === "string" ? body.entityId : undefined;
    if (entityId && (evType === "dialogue_choice" || evType === "player_interact" || evType === "dialogue_free_input")) {
      const ch = compiled.chunks[chunkKey(cx, cy)];
      const ent = ch?.entities?.find((e) => e.id === entityId);
      if (worldRuntime.markRelocationMet(entityId, ent?.actorId)) {
        overlayChanged = true;
      }
    }

    if (evType === "quest_tracked" && payload) {
      const tc = Array.isArray(payload.targetChunk) && payload.targetChunk.length === 2
        ? ([Number(payload.targetChunk[0]), Number(payload.targetChunk[1])] as [number, number])
        : undefined;
      const targetRegion = typeof payload.targetRegion === "string" ? payload.targetRegion : undefined;
      const title = typeof payload.title === "string" ? payload.title : undefined;
      const questId = typeof payload.questId === "string" ? payload.questId : undefined;
      worldRuntime.pinnedQuestId = questId ?? null;
      worldRuntime.player.pinnedQuestId = worldRuntime.pinnedQuestId;
      if (tc || targetRegion) {
        worldRuntime.prioritizeTrackedQuest(compiled, { questId, title, regionId: targetRegion, chunk: tc });
        overlayChanged = true;
      }
    }

    // C-1 / C-9: 战斗与垂直 STG Boss 战事件处理
    if (
      evType === "combat_enemy_defeated" ||
      evType === "boss_battle_started" ||
      evType === "boss_battle_victory" ||
      evType === "boss_battle_defeat"
    ) {
      const flagToSet =
        typeof payload?.victoryFlag === "string"
          ? payload.victoryFlag
          : typeof payload?.defeatFlag === "string"
            ? payload.defeatFlag
            : undefined;
      if (flagToSet && !worldRuntime.player.flags.includes(flagToSet)) {
        const nextFlags = [...worldRuntime.player.flags, flagToSet];
        worldRuntime.updatePlayerSnapshot({ flags: nextFlags });
        playerState.flags = nextFlags;
      }
      if (evType === "boss_battle_victory") {
        const bossName = typeof payload?.bossName === "string" ? payload.bossName : "Boss";
        pushTrace({
          id: `stg_win_${Date.now()}`,
          ts: Date.now(),
          agent: "system",
          action: `boss-victory (${bossName})`,
          detail: summary || `击败 Boss「${bossName}」`,
          status: "ok",
        });
      }
    }

    const effects = Array.isArray(body.effects) ? (body.effects as WorldEffect[]) : [];
    if (effects.length > 0) {
      const efRes = worldRuntime.applyEffects(compiled, effects, {
        entityId,
        entityName: typeof body.entityName === "string" ? body.entityName : undefined,
        chunk: [cx, cy],
      });
      if (efRes.wakeDirector) {
        wakeDirector = true;
        wakeReason = efRes.wakeReason;
      }
      if (efRes.overlayChanged) overlayChanged = true;
    }

    // 也检查玩家刚进入一个新区域且该区域尚无进行中的任务，同时积累了未消费的剧情事件时，温和提醒总导演演进
    if (!wakeDirector && evType === "player_move_chunk" && compiled.story) {
      const curChunk = compiled.chunks[chunkKey(cx, cy)];
      const curRegionId = curChunk?.region ?? worldRuntime.player.currentRegionId;
      const unreadForDir = worldRuntime.peekUnread("director-0", 20);
      const meaningfulUnread = unreadForDir.filter((e) => e.type !== "player_move_chunk");
      const hasStepInRegion = [...(compiled.story.questChain ?? []), ...worldRuntime.dynamicQuests].some((q) => {
        if (worldRuntime.player.flags.includes(q.completeFlag)) return false;
        if (q.targetRegion && q.targetRegion === curRegionId) return true;
        const ch = compiled.chunks[chunkKey(q.targetChunk[0], q.targetChunk[1])];
        return ch?.region === curRegionId;
      });
      if (curRegionId && curRegionId !== "hakurei_shrine" && !hasStepInRegion && meaningfulUnread.length >= 2) {
        wakeDirector = true;
        wakeReason = `玩家已踏入「${worldRuntime.player.currentRegionName ?? curRegionId}」(${cx},${cy}) 且事件队列中有 ${unreadForDir.length} 条新经历待消费，请顺势演进本区域剧情与支线`;
      }
    }

    const hookRes = await executeMechanicHooksLive(repo, compiled, worldRuntime, {
      evType,
      summary,
      cx,
      cy,
      entityId,
      entityName: typeof body.entityName === "string" ? body.entityName : undefined,
      payload,
      clientContext: body.context && typeof body.context === "object" ? (body.context as Record<string, unknown>) : undefined,
    });
    if (hookRes.overlayChanged) {
      overlayChanged = true;
      syncLegacyPlayerStateFromRuntime();
    }
    if (hookRes.wakeDirector && !wakeDirector) {
      wakeDirector = true;
      wakeReason = hookRes.wakeReason;
    }

    worldRuntime.seedPrioritiesFromCompiled(compiled);
    if (overlayChanged || effects.length > 0 || hookRes.hookPatches.length > 0) {
      broadcastRuntimeState();
    }
    pumpPriorityChunks();
    maybeContinueStory();
    if (wakeDirector && wakeReason) {
      scheduleReactiveDirector(wakeReason, 2800);
    }

    sendJson(res, 200, {
      ok: true,
      latestEventSeq: worldRuntime.getLatestSeq(),
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
      hookPatches: hookRes.hookPatches,
      customState: worldRuntime.customState,
      combatModifiers: worldRuntime.combatModifiers,
    });
    return;
  }

  if (url.pathname === "/api/mechanics/execute" && req.method === "POST") {
    const body = await readJsonBody(req);
    const mechanicId = typeof body.mechanicId === "string" ? body.mechanicId.trim() : "";
    const actionId = typeof body.actionId === "string" ? body.actionId.trim() : "";
    if (!mechanicId || !actionId) {
      sendJson(res, 400, { ok: false, executedCode: false, error: "缺少 mechanicId 或 actionId" });
      return;
    }
    const snap = body.snapshot as Partial<PlayerSnapshot> | undefined;
    if (snap && typeof snap === "object") {
      worldRuntime.updatePlayerSnapshot(snap);
      syncLegacyPlayerStateFromRuntime();
    }
    const payload = body.payload && typeof body.payload === "object" ? (body.payload as Record<string, unknown>) : undefined;
    const clientContext = body.context && typeof body.context === "object" ? (body.context as Record<string, unknown>) : undefined;
    const result = await executeMechanicActionLive(repo, compiled, worldRuntime, {
      mechanicId,
      actionId,
      payload,
      clientContext,
    });
    if (result.overlayChanged) {
      syncLegacyPlayerStateFromRuntime();
      broadcastRuntimeState();
    }
    if (result.wakeDirector && result.wakeReason) {
      scheduleReactiveDirector(result.wakeReason, 2800);
    }
    sendJson(res, result.status, {
      ok: result.ok,
      executedCode: result.executedCode,
      patch: result.patch,
      customState: worldRuntime.customState,
      combatModifiers: worldRuntime.combatModifiers,
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
      ...(result.error ? { error: result.error } : {}),
    });
    return;
  }

  if (url.pathname === "/api/ui/render" && req.method === "POST") {
    const body = await readJsonBody(req);
    const panelId = typeof body.panelId === "string" && body.panelId.trim() ? body.panelId.trim() : undefined;
    const slot = typeof body.slot === "string" && body.slot.trim() ? (body.slot.trim() as UIPanelOverrideSlot) : undefined;
    if (!panelId && !slot) {
      sendJson(res, 400, { ok: false, error: "缺少 panelId 或 slot" });
      return;
    }
    const clientContext = body.context && typeof body.context === "object" ? (body.context as Record<string, unknown>) : undefined;
    const rendered = await renderUIPanelLive(repo, compiled, worldRuntime, { panelId, slot, clientContext });
    sendJson(res, rendered.status, {
      ok: rendered.ok,
      panelId: rendered.panelId,
      tree: rendered.tree,
      ...(rendered.error ? { error: rendered.error } : {}),
    });
    return;
  }

  if (url.pathname === "/api/ui/event" && req.method === "POST") {
    const body = await readJsonBody(req);
    const panelId = typeof body.panelId === "string" && body.panelId.trim() ? body.panelId.trim() : undefined;
    const slot = typeof body.slot === "string" && body.slot.trim() ? (body.slot.trim() as UIPanelOverrideSlot) : undefined;
    const rawEvent = body.event && typeof body.event === "object" ? (body.event as Record<string, unknown>) : null;
    const action = rawEvent && typeof rawEvent.action === "string" ? rawEvent.action.trim() : "";
    if ((!panelId && !slot) || !action) {
      sendJson(res, 400, { ok: false, error: "缺少 panelId/slot 或 event.action" });
      return;
    }
    const snap = body.snapshot as Partial<PlayerSnapshot> | undefined;
    if (snap && typeof snap === "object") {
      worldRuntime.updatePlayerSnapshot(snap);
      syncLegacyPlayerStateFromRuntime();
    }
    const evPayload = rawEvent?.payload && typeof rawEvent.payload === "object" ? (rawEvent.payload as Record<string, unknown>) : undefined;
    const clientContext = body.context && typeof body.context === "object" ? (body.context as Record<string, unknown>) : undefined;
    const resUi = await invokeUIEventLive(repo, compiled, worldRuntime, {
      panelId,
      slot,
      event: { action, ...(evPayload ? { payload: evPayload } : {}) },
      clientContext,
    });
    if (resUi.overlayChanged) {
      syncLegacyPlayerStateFromRuntime();
      broadcastRuntimeState();
    }
    if (resUi.wakeDirector && resUi.wakeReason) {
      scheduleReactiveDirector(resUi.wakeReason, 2800);
    }
    sendJson(res, resUi.status, {
      ok: resUi.ok,
      panelId: resUi.panelId,
      patch: resUi.patch,
      tree: resUi.tree,
      customState: worldRuntime.customState,
      combatModifiers: worldRuntime.combatModifiers,
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
      ...(resUi.error ? { error: resUi.error } : {}),
    });
    return;
  }

  if (url.pathname === "/api/dialogue/respond" && req.method === "POST") {
    const body = await readJsonBody(req);
    const cx = Number(body.cx ?? worldRuntime.player.position.cx ?? 0);
    const cy = Number(body.cy ?? worldRuntime.player.position.cy ?? 0);
    const entityId = String(body.entityId ?? "");
    const message = String(body.message ?? "").trim();
    const history = Array.isArray(body.history) ? (body.history as FreeDialogueTurn[]) : [];
    if (!entityId || !message) {
      sendJson(res, 400, { ok: false, error: "缺少对话对象或发言内容" });
      return;
    }
    const ch = compiled.chunks[chunkKey(cx, cy)];
    const entity = ch?.entities?.find((e) => e.id === entityId);
    if (!entity) {
      sendJson(res, 404, { ok: false, error: `区块 (${cx},${cy}) 中未找到实体 ${entityId}` });
      return;
    }
    const reqCampaignSeq = campaignSeq;
    const reqCleanupSeq = disconnectCleanupSeq;
    const abortController = new AbortController();
    activeDialogueAborts.add(abortController);
    const onResponseClose = () => {
      if (!res.writableEnded && !abortController.signal.aborted) {
        abortController.abort();
      }
    };
    res.on("close", onResponseClose);
    req.on("aborted", onResponseClose);
    let r;
    try {
      r = await generateLiveNpcReply({
        entity,
        cx,
        cy,
        message,
        history,
        compiled,
        runtime: worldRuntime,
        signal: abortController.signal,
      });
    } finally {
      res.off("close", onResponseClose);
      req.off("aborted", onResponseClose);
      activeDialogueAborts.delete(abortController);
    }
    if (
      abortController.signal.aborted ||
      res.writableEnded ||
      res.destroyed ||
      reqCampaignSeq !== campaignSeq ||
      reqCleanupSeq !== disconnectCleanupSeq
    ) {
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 409, { ok: false, stale: true, error: "会话已切换或中止，已丢弃过期对话回复" });
      }
      return;
    }
    if (!r.ok || !r.reply) {
      sendJson(res, 200, { ok: false, error: r.error ?? "即时回应失败" });
      return;
    }
    worldRuntime.markRelocationMet(entity.id, entity.actorId);
    worldRuntime.pushEvent({
      type: "dialogue_free_input",
      importance: "high",
      cx,
      cy,
      summary: `玩家自由对「${entity.name}」说：「${message.slice(0, 80)}」→ ${entity.name}回应：「${r.reply.slice(0, 90)}」`,
      payload: { entityId: entity.id, entityName: entity.name, playerMessage: message, npcReply: r.reply },
    });
    let overlayChanged = false;
    if (r.effects && r.effects.length > 0) {
      const efRes = worldRuntime.applyEffects(compiled, r.effects, {
        entityId: entity.id,
        entityName: entity.name,
        chunk: [cx, cy],
      });
      if (efRes.overlayChanged) overlayChanged = true;
    }
    if (overlayChanged) broadcastRuntimeState();
    pumpPriorityChunks();
    if (r.wakeDirector) {
      scheduleReactiveDirector(`玩家与「${entity.name}」的自由对话引发新动向：「${message.slice(0, 60)}」`, 3000);
    }
    sendJson(res, 200, {
      ok: true,
      reply: r.reply,
      effects: r.effects ?? [],
      runtimeOverlay: worldRuntime.getRuntimeOverlay(),
    });
    return;
  }

  if (url.pathname === "/api/telemetry" && req.method === "POST") {
    const body = await readJsonBody(req);
    const ev: PlayerTelemetryEvent = {
      ts: Date.now(),
      type: (body.type as PlayerTelemetryEvent["type"]) ?? "enter_chunk",
      cx: Number(body.cx ?? 0),
      cy: Number(body.cy ?? 0),
      detail: String(body.detail ?? ""),
    };
    if (body.type !== "state_sync") {
      telemetryLog.push(ev);
      if (telemetryLog.length > 400) telemetryLog.shift();
    }
    const strList = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)) : undefined);
    const st = body.state as Record<string, unknown> | undefined;
    if (st && typeof st === "object") {
      playerState = {
        flags: strList(st.flags) ?? playerState.flags,
        inventory: strList(st.inventory) ?? playerState.inventory,
        clues: strList(st.clues) ?? playerState.clues,
      };
      worldRuntime.updatePlayerSnapshot({
        flags: playerState.flags,
        position: {
          ...worldRuntime.player.position,
          cx: ev.cx,
          cy: ev.cy,
        },
      });
    }
    maybeContinueStory();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (url.pathname === "/api/growth/unlock" && req.method === "POST") {
    if (!getLLMConfigFromEnv().apiKey) {
      sendJson(res, 400, { ok: false, error: "未配置 API Key，无法生成新机制或新界面" });
      return;
    }
    const body = await readJsonBody(req);
    const mechanic = typeof body.mechanic === "string" ? body.mechanic : undefined;
    const panel = typeof body.panel === "string" ? body.panel : undefined;
    const contextHint = typeof body.contextHint === "string" ? body.contextHint : undefined;
    // 生长在后台进行：不阻塞对话，完成后通过 SSE world 事件热挂载
    void startGrowth(mechanic, panel, contextHint);
    sendJson(res, 200, { ok: true, queued: true });
    return;
  }

  if (url.pathname === "/api/agent/invoke" && req.method === "POST") {
    if (!getLLMConfigFromEnv().apiKey) {
      sendJson(res, 400, { ok: false, error: "未配置 API Key，无法调用 Agent" });
      return;
    }
    const body = await readJsonBody(req);
    const mode = String(body.mode ?? "replan_story");
    const campaign = getCurrentCampaignContext();
    const seq = campaignSeq;

    if (mode === "replan_story") {
      const r = await runDirectorTask(typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.trim() : "玩家请求总导演重新审视并推进剧本");
      sendJson(res, 200, { ok: r.ok, error: r.error, ...worldPayload() });
      return;
    }

    if (mode === "regenerate_chunk") {
      const cx = Number(body.cx ?? 0);
      const cy = Number(body.cy ?? 0);
      const cleanupSeq = disconnectCleanupSeq;
      const r = await generateChunkWithBuilder(cx, cy, campaign, repo, () => compiled, pushTrace, true, getPlayerContext, getRuntimeHooks(seq, cleanupSeq));
      if (r.ok && cleanupSeq === disconnectCleanupSeq) await applyCommit(r.touched, seq);
      sendJson(res, 200, { ok: r.ok && seq === campaignSeq && cleanupSeq === disconnectCleanupSeq, error: r.error, chunk: compiled.chunks[chunkKey(cx, cy)], ...worldPayload() });
      return;
    }

    if (mode === "create_growth") {
      const customId = String(body.customId ?? `custom_${Date.now().toString(36).slice(-4)}`);
      const contextHint = String(body.prompt ?? `根据玩家当前在《${campaign.game.titleZh}》（${currentIncidentName}）的探索，创造新的机制与交互面板`);
      const r = await startGrowth(customId, customId, contextHint) as { ok: boolean; error?: string; mechanic?: unknown; panel?: unknown };
      sendJson(res, 200, {
        ok: r.ok && seq === campaignSeq,
        error: r.error,
        mechanic: compiled.mechanics?.[customId],
        panel: compiled.panels?.[customId],
        ...worldPayload(),
      });
      return;
    }

    sendJson(res, 400, { ok: false, error: "Unknown mode" });
    return;
  }

  if (url.pathname === "/api/settings/llm" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (typeof body.apiKey === "string") process.env.DEEPSEEK_API_KEY = body.apiKey.trim();
    if (typeof body.baseUrl === "string" && body.baseUrl.trim()) process.env.DEEPSEEK_BASE_URL = body.baseUrl.trim();
    if (typeof body.model === "string" && body.model.trim()) process.env.DEEPSEEK_MODEL = body.model.trim();
    if (body.apiMode === "chat" || body.apiMode === "responses" || body.apiMode === "google") {
      process.env.LLM_API = body.apiMode;
    } else if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
      process.env.LLM_API = parseLLMApiMode(undefined, body.baseUrl);
    }
    refreshPiModels();
    if (worldRuntime.llmError?.fatal) {
      worldRuntime.llmError = null;
      worldRuntime.agentsPaused = false;
      broadcastRuntimeState();
    }
    const cfg = getLLMConfigFromEnv();
    if (cfg.apiKey) {
      try {
        const envLines = [
          `DEEPSEEK_API_KEY=${cfg.apiKey}`,
          `DEEPSEEK_BASE_URL=${cfg.baseUrl}`,
          `DEEPSEEK_MODEL=${cfg.model}`,
          `LLM_API=${cfg.apiMode}`,
        ];
        const envFile = getEnvFilePath();
        fs.mkdirSync(path.dirname(envFile), { recursive: true });
        fs.writeFileSync(envFile, envLines.join("\n") + "\n", "utf8");
      } catch { /* ignore */ }
    }
    pushTrace({
      id: `cfg_${Date.now()}`, ts: Date.now(), agent: "system",
      action: "llm-config",
      detail: `已更新 Agent 模型配置：model=${cfg.model}, mode=${cfg.apiMode}, key=${cfg.apiKey ? "已配置" : "未配置"}`,
      status: "ok",
    });
    sendJson(res, 200, { ok: true, llm: getPublicLLMInfo() });
    return;
  }

  if (url.pathname === "/api/settings/llm/test" && req.method === "POST") {
    const body = await readJsonBody(req);
    const current = getLLMConfigFromEnv();
    const apiKey = typeof body.apiKey === "string" && body.apiKey.trim()
      ? body.apiKey.trim()
      : current.apiKey;
    const baseUrl = typeof body.baseUrl === "string" && body.baseUrl.trim()
      ? body.baseUrl.trim()
      : current.baseUrl;
    const model = typeof body.model === "string" && body.model.trim()
      ? body.model.trim()
      : current.model;
    const apiMode = body.apiMode === "chat" || body.apiMode === "responses" || body.apiMode === "google"
      ? body.apiMode
      : typeof body.baseUrl === "string" && body.baseUrl.trim()
        ? parseLLMApiMode(undefined, body.baseUrl)
        : current.apiMode;
    const testRes = await testLLMConnection({
      ...current,
      apiKey,
      baseUrl,
      model,
      apiMode,
    });
    sendJson(res, testRes.status, testRes);
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && !url.pathname.startsWith("/api/")) {
    if (tryServeStaticDist(req, res, url.pathname)) return;
  }

  sendJson(res, 404, { error: "Not found" });
});

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function tryServeStaticDist(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean {
  const distRoot = path.resolve(getDistDir());
  const indexHtml = path.join(distRoot, "index.html");
  if (!fs.existsSync(indexHtml)) return false;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes("\0")) return false;
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const resolved = path.resolve(distRoot, rel);
  if (resolved !== distRoot && !resolved.startsWith(distRoot + path.sep)) {
    return false;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    if (path.extname(rel)) return false;
    filePath = indexHtml;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext] ?? "application/octet-stream";
  const cacheControl = ext === ".html"
    ? "no-cache"
    : rel.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "public, max-age=3600";
  const data = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(data.length),
    "Cache-Control": cacheControl,
  });
  res.end(req.method === "HEAD" ? undefined : data);
  return true;
}

export { server };

function openBrowserUrl(targetUrl: string): void {
  try {
    if (process.platform === "darwin") {
      const child = spawn("open", [targetUrl], { detached: true, stdio: "ignore" });
      child.unref();
      return;
    }
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", targetUrl], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      return;
    }
    const child = spawn("xdg-open", [targetUrl], { detached: true, stdio: "ignore" });
    child.unref();
  } catch { /* ignore */ }
}

function startServerWithFallback(basePort: number, autoPort: boolean, shouldOpenBrowser: boolean): void {
  let candidate = basePort;
  let usedEphemeral = false;

  const tryListen = (p: number) => {
    server.listen(p, "127.0.0.1");
  };

  const onError = (err: NodeJS.ErrnoException) => {
    if (autoPort && err.code === "EADDRINUSE") {
      if (candidate < basePort + 20) {
        candidate += 1;
        tryListen(candidate);
        return;
      }
      if (!usedEphemeral) {
        usedEphemeral = true;
        tryListen(0);
        return;
      }
    }
    console.error("[gensokyo-server] failed to listen:", err.message);
    process.exitCode = 1;
  };

  server.on("error", onError);
  server.once("listening", () => {
    server.off("error", onError);
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : candidate;
    const gameUrl = `http://127.0.0.1:${actualPort}`;
    if (process.env.GSK_PACKAGED === "1") {
      console.log("");
      console.log("==================================================");
      console.log("  東方幻想郷生長譚 ～ Living Gensokyo 已启动");
      console.log(`  游戏地址: ${gameUrl}`);
      console.log(`  存档配置目录: ${getDataDir()}`);
      console.log("  游玩期间请勿关闭此窗口；按 Ctrl+C 或直接关闭窗口即可退出。");
      console.log("==================================================");
      console.log("");
    } else {
      console.log(`[gensokyo-server] listening on ${gameUrl}`);
    }
    if (shouldOpenBrowser) {
      openBrowserUrl(gameUrl);
    }
  });

  tryListen(candidate);
}

const port = Number(process.env.PORT || 8787);
if (!process.env.VITEST) {
  const autoPort = process.env.GSK_AUTO_PORT === "1" || process.env.GSK_PACKAGED === "1";
  const shouldOpen = process.env.GSK_OPEN_BROWSER === "1";
  startServerWithFallback(port, autoPort, shouldOpen);
}
