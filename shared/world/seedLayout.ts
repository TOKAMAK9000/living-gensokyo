/**
 * 起始片区的版式工具：用 ASCII 行描述地形，并用镜像保证严格左右对称。
 *
 * - `mirrorHalf(rows)`：每行只写左半边 8 格，自动镜像出右半边（适用于以南北中轴对称的区块）。
 * - `mirrorRows(rows, swap)`：整行左右翻转（用于让西翼成为东翼的镜像），可同时替换字符（如樱→枫）。
 * - `mirrorPlacements(list)`：按 prefab 宽度把建筑镜像到对侧（x' = 16 - x - w）。
 */

import { DEFAULT_GROUND_LEGEND, DEFAULT_OVERLAY_LEGEND, OVERLAY_EMPTY } from "../catalog/tiles";
import { PREFAB_BY_ID } from "../catalog/prefabs";
import { CHUNK_SIZE, Placement } from "./types";

const HALF = CHUNK_SIZE / 2;

function reverse(s: string): string {
  return [...s].reverse().join("");
}

/** 左半边 8 字符 → 完整 16 字符（右半边为左半边的镜像） */
export function mirrorHalf(halfRows: string[]): string[] {
  if (halfRows.length !== CHUNK_SIZE) throw new Error(`mirrorHalf: 需要 ${CHUNK_SIZE} 行，实际 ${halfRows.length}`);
  return halfRows.map((row, y) => {
    if (row.length !== HALF) throw new Error(`mirrorHalf: 第 ${y} 行长度应为 ${HALF}，实际 ${row.length}「${row}」`);
    return row + reverse(row);
  });
}

/** 整行左右翻转，可选字符替换表 */
export function mirrorRows(rows: string[], swap: Record<string, string> = {}): string[] {
  return rows.map((row) => [...reverse(row)].map((ch) => swap[ch] ?? ch).join(""));
}

export function parseGroundRows(rows: string[]): string[] {
  if (rows.length !== CHUNK_SIZE) throw new Error(`ground 需要 ${CHUNK_SIZE} 行`);
  const out: string[] = [];
  rows.forEach((row, y) => {
    if (row.length !== CHUNK_SIZE) throw new Error(`ground[${y}] 长度应为 ${CHUNK_SIZE}「${row}」`);
    for (const ch of row) {
      const id = DEFAULT_GROUND_LEGEND[ch];
      if (!id) throw new Error(`ground[${y}] 未知字符 '${ch}'`);
      out.push(id);
    }
  });
  return out;
}

export function parseOverlayRows(rows: string[]): (string | null)[] {
  if (rows.length !== CHUNK_SIZE) throw new Error(`overlay 需要 ${CHUNK_SIZE} 行`);
  const out: (string | null)[] = [];
  rows.forEach((row, y) => {
    if (row.length !== CHUNK_SIZE) throw new Error(`overlay[${y}] 长度应为 ${CHUNK_SIZE}「${row}」`);
    for (const ch of row) {
      if (ch === OVERLAY_EMPTY) {
        out.push(null);
        continue;
      }
      const id = DEFAULT_OVERLAY_LEGEND[ch];
      if (!id) throw new Error(`overlay[${y}] 未知字符 '${ch}'`);
      out.push(id);
    }
  });
  return out;
}

function prefabWidth(prefab: string): number {
  const p = PREFAB_BY_ID[prefab];
  if (!p) throw new Error(`未知 prefab ${prefab}`);
  return p.w;
}

/** 把建筑整体左右镜像（可替换 prefab，替换时要求宽度一致） */
export function mirrorPlacements(list: Placement[], swap: Record<string, string> = {}): Placement[] {
  return list.map((s) => {
    const prefab = swap[s.prefab] ?? s.prefab;
    const w = prefabWidth(s.prefab);
    if (prefabWidth(prefab) !== w) throw new Error(`mirrorPlacements: ${s.prefab} → ${prefab} 宽度不一致`);
    return { prefab, x: CHUNK_SIZE - s.x - w, y: s.y };
  });
}

/** 左侧建筑 + 其镜像（跨越中轴的建筑请单独列出，不要放进这里） */
export function symmetricPlacements(leftSide: Placement[], swap: Record<string, string> = {}): Placement[] {
  return [...leftSide, ...mirrorPlacements(leftSide, swap)];
}

/** 实体格坐标的左右镜像 */
export function mirrorX(x: number): number {
  return CHUNK_SIZE - 1 - x;
}
