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

import { ClueDef, DynamicPanelId, ItemDef, MechanicId } from "../shared/world/types";

export interface SavedDialogueTurn {
  role: "player" | "npc" | "narration" | "divider";
  speaker: string;
  title?: string;
  text: string;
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
  lastHead: string;
  ts: number;
}

export function checkAndArmBootSentinel(currentHead: string): { crashLoopDetected: boolean; attempts: number } {
  let prev: BootSentinel = { attempts: 0, healthy: true, lastHead: currentHead, ts: Date.now() };
  try {
    const raw = localStorage.getItem(LS_BOOT_KEY);
    if (raw) prev = JSON.parse(raw);
  } catch { /* ignore */ }

  const attempts = prev.healthy ? 1 : prev.attempts + 1;
  const next: BootSentinel = { attempts, healthy: false, lastHead: currentHead, ts: Date.now() };
  try {
    localStorage.setItem(LS_BOOT_KEY, JSON.stringify(next));
  } catch { /* ignore */ }

  // 请求浏览器持久化存储配额
  if (typeof navigator !== "undefined" && navigator.storage?.persist) {
    void navigator.storage.persist().catch(() => {});
  }

  return { crashLoopDetected: attempts >= 2, attempts };
}

export function markBootHealthy(head: string): void {
  const s: BootSentinel = { attempts: 0, healthy: true, lastHead: head, ts: Date.now() };
  try {
    localStorage.setItem(LS_BOOT_KEY, JSON.stringify(s));
  } catch { /* ignore */ }
}

function openIDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
      if (!db.objectStoreNames.contains("journal")) db.createObjectStore("journal", { keyPath: "seq", autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

export async function saveRepoSnapshotToIDB(snapshot: unknown): Promise<void> {
  const db = await openIDB();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(snapshot, "repo_snapshot");
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function loadRepoSnapshotFromIDB(): Promise<unknown | null> {
  const db = await openIDB();
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction("kv", "readonly");
    const req = tx.objectStore("kv").get("repo_snapshot");
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => resolve(null);
  });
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
  try {
    localStorage.removeItem(LS_CHECKPOINT_KEY);
  } catch { /* ignore */ }
  void openIDB().then((db) => {
    if (!db) return;
    const tx = db.transaction(["kv", "journal"], "readwrite");
    tx.objectStore("kv").clear();
    tx.objectStore("journal").clear();
  });
}

export async function appendJournal(type: JournalEntry["type"], payload: Record<string, unknown>): Promise<void> {
  const db = await openIDB();
  if (!db) return;
  const tx = db.transaction("journal", "readwrite");
  tx.objectStore("journal").add({ ts: Date.now(), type, payload });
}
