/**
 * 世界仓库角色权限、工作区路径边界校验与相邻区块接缝描述工具。
 *
 * 实际工具执行（read / write / edit / bash + gsk_check / gsk_neighbors）
 * 由 `server/piRuntime.ts` 托管给 `@earendil-works/pi-durable` Harness。
 */

import path from "node:path";
import { CompiledWorld } from "./compiler";
import { CHUNK_SIZE, Dir, DIR_DELTA, DIR_NAME, chunkKey } from "../shared/world/types";
import { TILE_BY_ID } from "../shared/catalog/tiles";
import { isTilePassableInChunk } from "../shared/world/validator";

export type AgentRole = "director" | "builder" | "rulesmith" | "interface";

/**
 * 将工具入参路径严格解析到 `rootDir` 内部，拒绝任何 `..` 越界或指向 `rootDir` 之外的绝对路径。
 */
export function resolveSafeWorkspacePath(
  rootDir: string,
  inputPath: string,
): { ok: true; absPath: string; relPath: string } | { ok: false; reason: string } {
  const raw = String(inputPath ?? "").trim();
  if (!raw) {
    return { ok: false, reason: "路径不能为空" };
  }
  if (raw.includes("\0")) {
    return { ok: false, reason: "路径包含非法空字符" };
  }
  const resolvedRoot = path.resolve(rootDir);
  const absPath = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedRoot, raw);
  const rel = path.relative(resolvedRoot, absPath);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, reason: `路径越界，禁止访问工作区之外的文件："${raw}"` };
  }
  const relPath = rel.split(path.sep).join("/").replace(/^\.\/+/, "");
  return { ok: true, absPath, relPath };
}

/** 世界仓库中所有 Agent 都可以创作/改写的模块目录（角色只代表本次任务的关注点，不再是写入白名单） */
export const WORLD_WRITABLE_PREFIXES = ["bible/", "features/", "map/", "actors/", "assets/", "mechanics/", "ui/", "encounters/"] as const;

/**
 * 写入权限：
 * - 永远禁止改写 SEED_SCOPE.md、AGENTS.md、sdk/*、lore/*（只读协议与资料）；
 * - 其余世界模块目录对所有角色开放——Director 可以顺手放一个关键 NPC，Builder 可以为自己布置的事件写一条规则或一个界面。
 *   起始神社 (0,0) 的地形/建筑保护由确定性闸门（validator）负责，而非写入白名单。
 */
export function canWrite(_role: AgentRole, filePath: string): { ok: boolean; reason?: string } {
  const p = filePath.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "");
  if (!p || p.split("/").includes("..")) {
    return { ok: false, reason: `非法文件路径："${filePath}"` };
  }
  if (
    p === "SEED_SCOPE.md" ||
    p.endsWith("/SEED_SCOPE.md") ||
    p === "AGENTS.md" ||
    p.endsWith("/AGENTS.md") ||
    p === "sdk" ||
    p.startsWith("sdk/") ||
    p === "lore" ||
    p.startsWith("lore/")
  ) {
    return { ok: false, reason: `"${p}" 是只读系统/协议文件，禁止改写` };
  }
  if (WORLD_WRITABLE_PREFIXES.some((pref) => p.startsWith(pref))) return { ok: true };
  return { ok: false, reason: `世界模块需写在 ${WORLD_WRITABLE_PREFIXES.join("、")} 之下` };
}

/** 生成相邻区块接缝说明，客观呈现四条边哪些坐标是可通行/道路 */
export function describeNeighborSeams(cx: number, cy: number, compiled: CompiledWorld): string {
  const lines: string[] = [`区块 (${cx},${cy}) 的四邻接缝状态：`];
  for (const dir of ["n", "s", "w", "e"] as Dir[]) {
    const [dx, dy] = DIR_DELTA[dir];
    const nb = compiled.chunks[chunkKey(cx + dx, cy + dy)];
    if (!nb) {
      lines.push(`- ${DIR_NAME[dir]}侧 (${cx + dx},${cy + dy})：尚未生成`);
      continue;
    }
    const openIndices: number[] = [];
    const roadIndices: number[] = [];
    let edgeChars = "";
    for (let i = 0; i < CHUNK_SIZE; i++) {
      const [nx, ny] = dir === "n" ? [i, CHUNK_SIZE - 1] : dir === "s" ? [i, 0] : dir === "w" ? [CHUNK_SIZE - 1, i] : [0, i];
      const pass = isTilePassableInChunk(nb, nx, ny, compiled.assets);
      if (pass) openIndices.push(i);
      const gId = nb.ground[ny * CHUNK_SIZE + nx];
      const g = TILE_BY_ID[gId];
      if (pass && g?.tags.includes("path")) roadIndices.push(i);
      edgeChars += pass ? (g?.char ?? ",") : "#";
    }
    lines.push(
      `- ${DIR_NAME[dir]}侧 (${nb.cx},${nb.cy}) "${nb.title ?? nb.biome}": 接触边图案="${edgeChars}" | 可通行坐标=[${openIndices.join(",")}] | 道路坐标=[${roadIndices.join(",") || "无"}]`,
    );
  }
  return lines.join("\n");
}
