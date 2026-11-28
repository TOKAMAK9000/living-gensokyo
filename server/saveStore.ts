/**
 * 服务端本地磁盘原子存档层（保存于 `getDataDir()/saves/`）。
 *
 * 解决便携版端口漂移（8787 -> 8788）、切换浏览器或误点开新档导致的存档丢失问题：
 * - `checkpoint.json`：玩家位置、物品、线索、任务与运行期覆盖状态
 * - `world-snapshot.json`：Agent 生成的完整世界仓库快照（RepoSnapshot）
 */

import fs from "node:fs";
import path from "node:path";
import type { RepoSnapshot } from "./repo";
import { getSavesDir } from "./paths";

export interface DiskWorldSnapshotEnvelope {
  version: 1;
  savedAt: number;
  head: string;
  gameId: string;
  character: string;
  snapshot: RepoSnapshot;
}

export interface DiskCheckpointEnvelope {
  version: 1;
  savedAt: number;
  checkpoint: Record<string, unknown>;
}

export function isDiskSaveEnabled(): boolean {
  return !process.env.VITEST || Boolean(process.env.GSK_DATA_DIR?.trim());
}

function writeJsonAtomic(filePath: string, data: unknown): boolean {
  if (!isDiskSaveEnabled()) return false;
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(data), "utf8");
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* ignore */ }
    return false;
  }
}

function readJsonFile<T>(filePath: string): T | null {
  if (!isDiskSaveEnabled()) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function saveWorldSnapshotToDisk(
  snapshot: RepoSnapshot,
  meta: { gameId: string; character: string },
): boolean {
  const envelope: DiskWorldSnapshotEnvelope = {
    version: 1,
    savedAt: Date.now(),
    head: typeof snapshot.head === "string" ? snapshot.head : "",
    gameId: meta.gameId,
    character: meta.character,
    snapshot,
  };
  return writeJsonAtomic(path.join(getSavesDir(), "world-snapshot.json"), envelope);
}

export function loadWorldSnapshotFromDisk(): DiskWorldSnapshotEnvelope | null {
  const env = readJsonFile<DiskWorldSnapshotEnvelope>(path.join(getSavesDir(), "world-snapshot.json"));
  if (!env || typeof env !== "object" || !env.snapshot || typeof env.snapshot !== "object") return null;
  return env;
}

export function saveCheckpointToDisk(checkpoint: Record<string, unknown>): { ok: boolean; savedAt: number } {
  const savedAt = typeof checkpoint.updatedAt === "number" && Number.isFinite(checkpoint.updatedAt)
    ? checkpoint.updatedAt
    : Date.now();
  const ok = writeJsonAtomic(path.join(getSavesDir(), "checkpoint.json"), {
    version: 1,
    savedAt,
    checkpoint,
  } satisfies DiskCheckpointEnvelope);
  return { ok, savedAt };
}

export function loadCheckpointFromDisk(): Record<string, unknown> | null {
  const env = readJsonFile<DiskCheckpointEnvelope>(path.join(getSavesDir(), "checkpoint.json"));
  if (!env || typeof env !== "object" || !env.checkpoint || typeof env.checkpoint !== "object") return null;
  return env.checkpoint;
}

export function clearDiskSaves(): void {
  if (!isDiskSaveEnabled()) return;
  for (const name of ["checkpoint.json", "world-snapshot.json"]) {
    try {
      const p = path.join(getSavesDir(), name);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch { /* ignore */ }
  }
}

export function getDiskSaveSummary() {
  const checkpoint = loadCheckpointFromDisk();
  const snap = loadWorldSnapshotFromDisk();
  const cpUpdatedAt = checkpoint && typeof checkpoint.updatedAt === "number" ? checkpoint.updatedAt : null;
  const savedAt = cpUpdatedAt ?? snap?.savedAt ?? null;
  return {
    hasSave: Boolean(checkpoint || snap),
    checkpoint,
    hasSnapshot: Boolean(snap),
    snapshotHead: snap?.head ?? null,
    savedAt,
  };
}