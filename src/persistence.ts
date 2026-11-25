/**
 * 客户端持久化、崩溃循环哨兵（Boot Sentinel）与 WAL 动作日志。
 *
 * 实现 v2 方案 Part B：
 * 1. 启动哨兵（`gsk.boot`）：启动时记录 attempt++；稳定运行 3 秒后标记 healthy=true。
 *    若连续两次启动未达 healthy，自动触发安全模式回滚到 STABLE。
 * 2. IndexedDB（带 localStorage 同步镜像兜底）：保存世界仓库快照（RepoSnapshot）、
 *    玩家状态快照（Checkpoint：坐标、朝向、已探索格、安全点）与 WAL 动作日志。
 * 3. `pagehide` / `visibilitychange` 与每 300ms 节流落盘，随时关闭标签页再打开可无缝续玩。
 */

const DB_NAME = "gensokyo_world_db";
const DB_VERSION = 1;
const LS_CHECKPOINT_KEY = "gsk.checkpoint.v1";
const LS_BOOT_KEY = "gsk.boot.v1";

import {
  CHUNK_SIZE,
  CastRelocation,
  ChunkData,
  ClueDef,
  CombatRuleModifiers,
  DynamicPanelId,
  ItemDef,
  MechanicId,
  QuestStep,
  chunkKey,
} from "../shared/world/types";

export interface SavedDialogueTurn {
  role: "player" | "npc" | "narration" | "divider";
  speaker: string;
  title?: string;
  text: string;
}

export interface QuestProvenanceRecord {
  sourceNpcId?: string;
  sourceNpcName?: string;
  discoveredVia?: "npc_dialogue" | "rendezvous";
}

export interface PlayerCheckpoint {
  gameId: string;
  /** 世界像素坐标（1 格 = 16px） */
  wx: number;
  wy: number;
  dir: "down" | "left" | "right" | "up";
  character: "reimu" | "marisa";
  /** 最近确认可通行的安全坐标（回滚或卡死时八云紫隙间送回此处） */
  safeWx: number;
  safeWy: number;
  headCommit: string;
  updatedAt: number;
  flags?: Record<string, boolean>;
  inventory?: ItemDef[];
  clues?: ClueDef[];
  unlockedMechanics?: MechanicId[];
  unlockedPanels?: DynamicPanelId[];
  dialogueLog?: SavedDialogueTurn[];
  /** BotW 式 NPC 触发任务发现列表（A-5 / B-2） */
  discoveredQuestIds?: string[];
  /** 任务委托人/来源 NPC 记录（R4-3 / A-5） */
  questProvenance?: Record<string, QuestProvenanceRecord>;
  /** 已离场实体 ID，读档后不再复活（A-5） */
  departedEntityIds?: string[];
  /** 跨区块 NPC 约定去向（A-5） */
  castRelocations?: CastRelocation[];
  /** 对话动态生成的任务步骤（A-5） */
  dynamicQuests?: QuestStep[];
  /** Agent 规则机制数值条（A-5） */
  gaugeValues?: Record<string, number>;
  /** 当前追踪或显式取消追踪的任务 ID（A-5） */
  pinnedQuestId?: string | null;
  /** Agent 自定义机制持久状态（按 mechanicId / panelId 命名空间隔离） */
  customState?: Record<string, Record<string, unknown>>;
  /** Agent 机制动态计算生效的战斗/移动规则修正 */
  combatModifiers?: CombatRuleModifiers | null;
}

export interface JournalEntry {
  seq: number;
  ts: number;
  type: "move" | "chunk_mount" | "rollback" | "campaign_start";
  payload: Record<string, unknown>;
}

export interface BootSentinel {
  attempts: number;
  healthy: boolean;
  /** 仅在发生真实未捕获运行时崩溃时置 true，避免正常快速刷新误判回滚（PT-5） */
  crashed?: boolean;
  lastHead: string;
  ts: number;
}

export function checkAndArmBootSentinel(currentHead: string): { crashLoopDetected: boolean; attempts: number } {
  let prev: BootSentinel = { attempts: 0, healthy: true, crashed: false, lastHead: currentHead, ts: Date.now() };
  try {
    const raw = localStorage.getItem(LS_BOOT_KEY);
    if (raw) prev = JSON.parse(raw);
  } catch { /* ignore */ }

  // 仅当上次启动发生了真实未捕获崩溃（crashed === true 且未转入 healthy）才累加崩溃计数
  const prevCrashed = Boolean(!prev.healthy && prev.crashed);
  const attempts = prevCrashed ? prev.attempts + 1 : 0;
  const crashLoopDetected = prevCrashed && attempts >= 2;
  const next: BootSentinel = {
    attempts: crashLoopDetected ? 0 : attempts,
    healthy: false,
    crashed: false,
    lastHead: currentHead,
    ts: Date.now(),
  };
  try {
    localStorage.setItem(LS_BOOT_KEY, JSON.stringify(next));
  } catch { /* ignore */ }

  // 请求浏览器持久化存储配额
  if (typeof navigator !== "undefined" && navigator.storage?.persist) {
    void navigator.storage.persist().catch(() => {});
  }

  return { crashLoopDetected, attempts };
}

export function markBootCrashed(head: string): void {
  let prevAttempts = 0;
  try {
    const raw = localStorage.getItem(LS_BOOT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as BootSentinel;
      if (parsed.healthy) return; // 启动完成后不再视为启动崩溃
      prevAttempts = typeof parsed.attempts === "number" ? parsed.attempts : 0;
    }
  } catch { /* ignore */ }
  const s: BootSentinel = {
    attempts: Math.max(1, prevAttempts),
    healthy: false,
    crashed: true,
    lastHead: head,
    ts: Date.now(),
  };
  try {
    localStorage.setItem(LS_BOOT_KEY, JSON.stringify(s));
  } catch { /* ignore */ }
}

export function markBootHealthy(head: string): void {
  const s: BootSentinel = { attempts: 0, healthy: true, crashed: false, lastHead: head, ts: Date.now() };
  try {
    localStorage.setItem(LS_BOOT_KEY, JSON.stringify(s));
  } catch { /* ignore */ }
}

export interface StoredRepoSnapshotEnvelope {
  __gskEnvelope: 1;
  snapshot: unknown;
  head: string | null;
  savedAt: number;
}

let cachedDbPromise: Promise<IDBDatabase | null> | null = null;
let snapshotWriteQueue: Promise<void> = Promise.resolve();
let snapshotWriteSeq = 0;

function extractSnapshotHead(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const h = (snapshot as { head?: unknown }).head;
  return typeof h === "string" && h.trim() ? h.trim() : null;
}

function resetCachedIDB(): void {
  cachedDbPromise = null;
}

function openIDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (cachedDbPromise) return cachedDbPromise;
  const pending = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("journal")) db.createObjectStore("journal", { keyPath: "seq", autoIncrement: true });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          if (cachedDbPromise === pending) resetCachedIDB();
        };
        db.onversionchange = () => {
          try { db.close(); } catch { /* ignore */ }
          if (cachedDbPromise === pending) resetCachedIDB();
        };
        db.onerror = () => {
          if (cachedDbPromise === pending) resetCachedIDB();
        };
        resolve(db);
      };
      req.onerror = () => {
        if (cachedDbPromise === pending) resetCachedIDB();
        resolve(null);
      };
      req.onblocked = () => {
        if (cachedDbPromise === pending) resetCachedIDB();
        resolve(null);
      };
    } catch {
      if (cachedDbPromise === pending) resetCachedIDB();
      resolve(null);
    }
  });
  cachedDbPromise = pending;
  return pending;
}

async function runWithIDB<T>(fn: (db: IDBDatabase) => Promise<T>, fallback: T): Promise<T> {
  let db = await openIDB();
  if (!db) return fallback;
  try {
    return await fn(db);
  } catch {
    resetCachedIDB();
    db = await openIDB();
    if (!db) return fallback;
    try {
      return await fn(db);
    } catch {
      resetCachedIDB();
      return fallback;
    }
  }
}

export function saveRepoSnapshotToIDB(snapshot: unknown): Promise<boolean> {
  const mySeq = ++snapshotWriteSeq;
  const envelope: StoredRepoSnapshotEnvelope = {
    __gskEnvelope: 1,
    snapshot,
    head: extractSnapshotHead(snapshot),
    savedAt: Date.now(),
  };
  let resultPromise: Promise<boolean>;
  resultPromise = new Promise<boolean>((resolve) => {
    snapshotWriteQueue = snapshotWriteQueue
      .catch(() => {})
      .then(async () => {
        // 单调序列队列：若有更新的快照已排队，跳过过时写入避免旧快照覆盖新快照
        if (mySeq < snapshotWriteSeq) {
          resolve(true);
          return;
        }
        const ok = await runWithIDB<boolean>(
          (db) =>
            new Promise<boolean>((resTx) => {
              const tx = db.transaction("kv", "readwrite");
              tx.objectStore("kv").put(envelope, "repo_snapshot");
              tx.oncomplete = () => resTx(true);
              tx.onerror = () => resTx(false);
              tx.onabort = () => resTx(false);
            }),
          false,
        );
        resolve(ok);
      });
  });
  return resultPromise;
}

export async function loadRepoSnapshotMetaFromIDB(): Promise<{
  snapshot: unknown;
  head: string | null;
  savedAt: number | null;
} | null> {
  const raw = await runWithIDB<unknown | null>(
    (db) =>
      new Promise<unknown | null>((resolve) => {
        const tx = db.transaction("kv", "readonly");
        const req = tx.objectStore("kv").get("repo_snapshot");
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      }),
    null,
  );
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object" && (raw as Partial<StoredRepoSnapshotEnvelope>).__gskEnvelope === 1 && "snapshot" in (raw as object)) {
    const env = raw as StoredRepoSnapshotEnvelope;
    return {
      snapshot: env.snapshot,
      head: typeof env.head === "string" ? env.head : extractSnapshotHead(env.snapshot),
      savedAt: typeof env.savedAt === "number" ? env.savedAt : null,
    };
  }
  // 向后兼容旧版直接裸存 RepoSnapshot 的数据
  return {
    snapshot: raw,
    head: extractSnapshotHead(raw),
    savedAt: null,
  };
}

export async function loadRepoSnapshotFromIDB(): Promise<unknown | null> {
  const meta = await loadRepoSnapshotMetaFromIDB();
  return meta ? meta.snapshot : null;
}

export function saveCheckpointSync(cp: PlayerCheckpoint): void {
  try {
    localStorage.setItem(LS_CHECKPOINT_KEY, JSON.stringify(cp));
  } catch { /* ignore */ }
}

export function loadCheckpointSync(): PlayerCheckpoint | null {
  try {
    const raw = localStorage.getItem(LS_CHECKPOINT_KEY);
    return raw ? (JSON.parse(raw) as PlayerCheckpoint) : null;
  } catch {
    return null;
  }
}

export function clearSavedProgress(): void {
  snapshotWriteSeq++;
  try {
    localStorage.removeItem(LS_CHECKPOINT_KEY);
  } catch { /* ignore */ }
  snapshotWriteQueue = snapshotWriteQueue
    .catch(() => {})
    .then(async () => {
      await runWithIDB<void>(
        (db) =>
          new Promise<void>((resolve) => {
            const tx = db.transaction(["kv", "journal"], "readwrite");
            tx.objectStore("kv").clear();
            tx.objectStore("journal").clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
          }),
        undefined,
      );
    });
}

export async function appendJournal(type: JournalEntry["type"], payload: Record<string, unknown>): Promise<void> {
  await runWithIDB<void>(
    (db) =>
      new Promise<void>((resolve) => {
        const tx = db.transaction("journal", "readwrite");
        tx.objectStore("journal").add({ ts: Date.now(), type, payload });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      }),
    undefined,
  );
}

export type RestoreMismatchKind =
  | "none"
  | "snapshot_missing"
  | "snapshot_head_mismatch"
  | "player_pos_unloaded"
  | "player_pos_impassable";

export interface RestoreReconcileInput {
  checkpoint: Pick<PlayerCheckpoint, "wx" | "wy" | "safeWx" | "safeWy" | "headCommit">;
  /** 是否从 IndexedDB 读取到了世界仓库快照 */
  snapshotPresent: boolean;
  /** 恢复后服务端实际生效的 HEAD 提交 ID（无快照时为服务端当前 HEAD） */
  activeHead: string | null | undefined;
  /** 恢复后当前已挂载的世界区块表 */
  loadedChunks: Record<string, ChunkData>;
  /** 使用引擎精确 4-corner hitbox（wx±4, wy±2）判断像素位置是否可立足 */
  isPassable: (wx: number, wy: number) => boolean;
  /** 博丽神社默认落脚点（默认 7.5*16, 9.5*16） */
  shrineSpawn?: { wx: number; wy: number };
}

export interface RestoreReconcileResult {
  mismatchKind: RestoreMismatchKind;
  snapshotStale: boolean;
  positionRecovered: boolean;
  finalWx: number;
  finalWy: number;
  finalSafeWx: number;
  finalSafeWy: number;
  /** 当快照缺失或 HEAD 落后时保留 checkpoint 原记录的较新 headCommit，防止自动存档将其覆盖 */
  preservedCheckpointHead: string | null;
  bannerMessage: string;
  bannerSeverity: "ok" | "warn";
}

function isChunkLoadedAtWorldPos(wx: number, wy: number, loadedChunks: Record<string, ChunkData>): boolean {
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return false;
  const chunkPx = CHUNK_SIZE * 16;
  const cx = Math.floor(wx / chunkPx);
  const cy = Math.floor(wy / chunkPx);
  return Boolean(loadedChunks[chunkKey(cx, cy)]);
}

function findNearestPassableTile(
  targetWx: number,
  targetWy: number,
  loadedChunks: Record<string, ChunkData>,
  isPassable: (wx: number, wy: number) => boolean,
): { wx: number; wy: number } | null {
  const refWx = Number.isFinite(targetWx) ? targetWx : 7.5 * 16;
  const refWy = Number.isFinite(targetWy) ? targetWy : 9.5 * 16;
  const origin = loadedChunks["0,0"];
  const scanChunk = (ch: ChunkData): { wx: number; wy: number; dist: number } | null => {
    let best: { wx: number; wy: number; dist: number } | null = null;
    for (let ly = 0; ly < CHUNK_SIZE; ly++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const wx = (ch.cx * CHUNK_SIZE + lx + 0.5) * 16;
        const wy = (ch.cy * CHUNK_SIZE + ly + 0.5) * 16;
        if (!isPassable(wx, wy)) continue;
        const dist = Math.hypot(wx - refWx, wy - refWy);
        if (!best || dist < best.dist) {
          best = { wx, wy, dist };
        }
      }
    }
    return best;
  };

  if (origin) {
    const inOrigin = scanChunk(origin);
    if (inOrigin) return { wx: inOrigin.wx, wy: inOrigin.wy };
  }

  let overallBest: { wx: number; wy: number; dist: number } | null = null;
  for (const ch of Object.values(loadedChunks)) {
    if (ch.cx === 0 && ch.cy === 0) continue;
    const cand = scanChunk(ch);
    if (cand && (!overallBest || cand.dist < overallBest.dist)) {
      overallBest = cand;
    }
  }
  return overallBest ? { wx: overallBest.wx, wy: overallBest.wy } : null;
}

/**
 * 纯函数：核对恢复后的世界快照/区块与本地 PlayerCheckpoint 是否一致，
 * 并通过 (cp.wx,cp.wy) → (cp.safeWx,cp.safeWy) → 博丽神社 → 已加载区块最近可通行格 级联确保玩家绝不卡死（Issue #2 / AC-2.2..2.4）。
 */
export function reconcileLoadedWorldAndCheckpoint(input: RestoreReconcileInput): RestoreReconcileResult {
  const { checkpoint, snapshotPresent, activeHead, loadedChunks, isPassable } = input;
  const shrine = input.shrineSpawn ?? { wx: 7.5 * 16, wy: 9.5 * 16 };
  const cpHead = typeof checkpoint.headCommit === "string" ? checkpoint.headCommit.trim() : "";
  const liveHead = typeof activeHead === "string" ? activeHead.trim() : "";
  const headsMatch = !cpHead || (Boolean(liveHead) && liveHead === cpHead);
  const snapshotStale = !headsMatch;

  const isPosValid = (wx: number, wy: number) =>
    isChunkLoadedAtWorldPos(wx, wy, loadedChunks) && isPassable(wx, wy);

  const posChunkLoaded = isChunkLoadedAtWorldPos(checkpoint.wx, checkpoint.wy, loadedChunks);
  const posPassable = posChunkLoaded && isPassable(checkpoint.wx, checkpoint.wy);

  let finalWx: number;
  let finalWy: number;
  let finalSafeWx: number;
  let finalSafeWy: number;
  let positionRecovered = false;

  if (posPassable) {
    finalWx = checkpoint.wx;
    finalWy = checkpoint.wy;
    if (isPosValid(checkpoint.safeWx, checkpoint.safeWy)) {
      finalSafeWx = checkpoint.safeWx;
      finalSafeWy = checkpoint.safeWy;
    } else {
      finalSafeWx = finalWx;
      finalSafeWy = finalWy;
    }
  } else {
    positionRecovered = true;
    if (isPosValid(checkpoint.safeWx, checkpoint.safeWy)) {
      finalWx = checkpoint.safeWx;
      finalWy = checkpoint.safeWy;
    } else if (isPosValid(shrine.wx, shrine.wy)) {
      finalWx = shrine.wx;
      finalWy = shrine.wy;
    } else {
      const nearest = findNearestPassableTile(checkpoint.wx, checkpoint.wy, loadedChunks, isPassable);
      if (nearest) {
        finalWx = nearest.wx;
        finalWy = nearest.wy;
      } else {
        finalWx = shrine.wx;
        finalWy = shrine.wy;
      }
    }
    finalSafeWx = finalWx;
    finalSafeWy = finalWy;
  }

  let mismatchKind: RestoreMismatchKind = "none";
  if (!snapshotPresent && !headsMatch) {
    mismatchKind = "snapshot_missing";
  } else if (snapshotPresent && !headsMatch) {
    mismatchKind = "snapshot_head_mismatch";
  } else if (!posChunkLoaded) {
    mismatchKind = "player_pos_unloaded";
  } else if (!posPassable) {
    mismatchKind = "player_pos_impassable";
  }

  const chunkPx = CHUNK_SIZE * 16;
  const finalCx = Math.floor(finalWx / chunkPx);
  const finalCy = Math.floor(finalWy / chunkPx);
  const cpShort = cpHead ? cpHead.slice(0, 8) : "未知";
  const liveShort = liveHead ? liveHead.slice(0, 8) : "未知";

  let bannerMessage: string;
  switch (mismatchKind) {
    case "none":
      bannerMessage = `✔ 已恢复存档至区块 (${finalCx}, ${finalCy})`;
      break;
    case "snapshot_missing":
      bannerMessage = positionRecovered
        ? `⚠ 本地世界快照缺失（预期提交 ${cpShort}，当前 ${liveShort}），已安全送回区块 (${finalCx}, ${finalCy})`
        : `⚠ 本地世界快照缺失（预期提交 ${cpShort}，当前 ${liveShort}），已保留原存档记录`;
      break;
    case "snapshot_head_mismatch":
      bannerMessage = positionRecovered
        ? `⚠ 本地世界快照版本落后（存档 ${cpShort} ≠ 已恢复 ${liveShort}），已安全送回区块 (${finalCx}, ${finalCy})`
        : `⚠ 本地世界快照版本落后（存档 ${cpShort} ≠ 已恢复 ${liveShort}），已保留原存档记录`;
      break;
    case "player_pos_unloaded":
      bannerMessage = `⚠ 存档坐标所在区块尚未加载，已安全恢复至区块 (${finalCx}, ${finalCy})`;
      break;
    case "player_pos_impassable":
      bannerMessage = `⚠ 存档坐标当前不可通行，已安全恢复至区块 (${finalCx}, ${finalCy})`;
      break;
  }

  return {
    mismatchKind,
    snapshotStale,
    positionRecovered,
    finalWx,
    finalWy,
    finalSafeWx,
    finalSafeWy,
    preservedCheckpointHead: snapshotStale && cpHead ? cpHead : null,
    bannerMessage,
    bannerSeverity: mismatchKind === "none" ? "ok" : "warn",
  };
}

export interface StaleRestoreGuard {
  preservedHeadCommit: string;
  staleRestoredHead: string | null;
}

/**
 * 纯函数：判断当前是否应跳过自动存档落盘，避免陈旧世界快照恢复后将 localStorage 中较新的原始存档
 * （含原始 headCommit 与原始 wx/wy/safeWx/safeWy）覆盖破坏（Issue #2 / AC-2.5）。
 */
export function shouldSkipStaleCheckpointAutosave(
  guard: StaleRestoreGuard | null | undefined,
  currentHead: string | null | undefined,
): { skip: boolean; shouldDisarm: boolean } {
  if (!guard) return { skip: false, shouldDisarm: false };
  const headNorm = typeof currentHead === "string" ? currentHead.trim() : "";
  const staleNorm = typeof guard.staleRestoredHead === "string" ? guard.staleRestoredHead.trim() : "";
  if (!headNorm || headNorm === staleNorm) {
    return { skip: true, shouldDisarm: false };
  }
  return { skip: false, shouldDisarm: true };
}
