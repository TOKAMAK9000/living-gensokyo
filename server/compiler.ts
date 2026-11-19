/**
 * 世界编译器与确定性闸门（`gsk check` 的内核实现）。
 *
 * 给定一个 WorkingTree（或 Commit 的 files），在 QuickJS 沙箱中求值并校验：
 * 1. map/regions.ts         -> 区域图
 * 2. bible/story.ts         -> 剧本与动态任务链（questChain）
 * 3. map/chunks/*.chunk.ts  -> 16x16 地形 + 建筑 + 实体与对话（entities）
 * 4. mechanics/*.ts         -> 可执行规则与调合/调查动作（MechanicDef）
 * 5. ui/*.ui.ts             -> 动态像素交互面板定义（UIPanelDef）
 */

import { evalWorldModule } from "./sandbox";
import { WorkingTree } from "./repo";
import {
  ChunkData, Diagnostic, Dir, DIR_DELTA, MechanicDef, RegionsData,
  StoryData, UIPanelDef, chunkKey, formatDiagnostic,
} from "../shared/world/types";
import {
  compileAndValidateChunk, validateMechanic, validateRegions,
  validateStory, validateUIPanel,
} from "../shared/world/validator";

export interface CompiledWorld {
  regions: RegionsData | null;
  story: StoryData | null;
  chunks: Record<string, ChunkData>;
  mechanics?: Record<string, MechanicDef>;
  panels?: Record<string, UIPanelDef>;
}

function parseChunkCoords(filePath: string): [number, number] | null {
  const m = filePath.match(/^map\/chunks\/c_(-?\d+)_(-?\d+)\.chunk\.ts$/);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10)];
}

export async function checkWorkingTree(
  wt: WorkingTree,
  targetPath?: string,
  existingCompiled?: CompiledWorld,
): Promise<{ compiled: CompiledWorld; diagnostics: Diagnostic[]; ok: boolean }> {
  const diagnostics: Diagnostic[] = [];
  let regions: RegionsData | null = existingCompiled?.regions ?? null;
  let story: StoryData | null = existingCompiled?.story ?? null;
  const chunks: Record<string, ChunkData> = { ...(existingCompiled?.chunks ?? {}) };
  const mechanics: Record<string, MechanicDef> = { ...(existingCompiled?.mechanics ?? {}) };
  const panels: Record<string, UIPanelDef> = { ...(existingCompiled?.panels ?? {}) };

  const shouldCheck = (p: string) => !targetPath || p === targetPath || p.startsWith(targetPath.replace(/\/$/, "") + "/");

  // 1) map/regions.ts
  if (wt.read("map/regions.ts") && (shouldCheck("map/regions.ts") || !regions)) {
    const ev = await evalWorldModule("map/regions.ts", wt.read("map/regions.ts")!);
    diagnostics.push(...ev.diagnostics);
    if (ev.value) {
      const v = validateRegions(ev.value);
      if (shouldCheck("map/regions.ts")) diagnostics.push(...v.diagnostics);
      if (v.data) regions = v.data;
    }
  }

  // 2) bible/story.ts
  if (wt.read("bible/story.ts") && (shouldCheck("bible/story.ts") || !story)) {
    const ev = await evalWorldModule("bible/story.ts", wt.read("bible/story.ts")!);
    if (shouldCheck("bible/story.ts")) diagnostics.push(...ev.diagnostics);
    if (ev.value) {
      const v = validateStory(ev.value, "agent");
      if (shouldCheck("bible/story.ts")) diagnostics.push(...v.diagnostics);
      if (v.data) story = v.data;
    }
  }

  // 3) map/chunks/*.chunk.ts
  const chunkFiles = wt.list("map/chunks").filter((f) => f.endsWith(".chunk.ts") && shouldCheck(f));
  for (const file of chunkFiles) {
    const coords = parseChunkCoords(file);
    if (!coords) {
      diagnostics.push({ severity: "error", file, message: "文件名格式必须为 c_<cx>_<cy>.chunk.ts" });
      continue;
    }
    const [cx, cy] = coords;
    const ev = await evalWorldModule(file, wt.read(file)!);
    diagnostics.push(...ev.diagnostics);
    if (!ev.value) continue;

    const neighbors: Partial<Record<Dir, ChunkData>> = {};
    for (const dir of ["n", "s", "w", "e"] as Dir[]) {
      const [dx, dy] = DIR_DELTA[dir];
      const nb = chunks[chunkKey(cx + dx, cy + dy)];
      if (nb) neighbors[dir] = nb;
    }
    const rawEntities = (ev.value as { entities?: unknown[] } | null)?.entities;
    const chunkOrigin: "agent" | "seed" =
      cx === 0 && cy === 0 && (!Array.isArray(rawEntities) || rawEntities.length === 0)
        ? "seed"
        : "agent";
    const res = compileAndValidateChunk(cx, cy, ev.value, regions, neighbors, chunkOrigin);
    diagnostics.push(...res.diagnostics);
    if (res.data) chunks[chunkKey(cx, cy)] = res.data;
  }

  // 4) mechanics/*.ts
  const mechFiles = wt.list("mechanics").filter((f) => f.endsWith(".ts") && shouldCheck(f));
  for (const file of mechFiles) {
    const ev = await evalWorldModule(file, wt.read(file)!);
    diagnostics.push(...ev.diagnostics);
    if (!ev.value) continue;
    const v = validateMechanic(file, ev.value, "agent");
    diagnostics.push(...v.diagnostics);
    if (v.data) mechanics[v.data.id] = v.data;
  }

  // 5) ui/*.ui.ts
  const uiFiles = wt.list("ui").filter((f) => (f.endsWith(".ui.ts") || f.endsWith(".ts")) && shouldCheck(f));
  for (const file of uiFiles) {
    const ev = await evalWorldModule(file, wt.read(file)!);
    diagnostics.push(...ev.diagnostics);
    if (!ev.value) continue;
    const v = validateUIPanel(file, ev.value, "agent");
    diagnostics.push(...v.diagnostics);
    if (v.data) panels[v.data.id] = v.data;
  }

  const ok = !diagnostics.some((d) => d.severity === "error");
  return { compiled: { regions, story, chunks, mechanics, panels }, diagnostics, ok };
}

export function formatDiagnosticsReport(diags: Diagnostic[]): string {
  if (!diags.length) return "✔ gsk check: 0 errors, 0 warnings";
  const errs = diags.filter((d) => d.severity === "error").length;
  const warns = diags.filter((d) => d.severity === "warning").length;
  return diags.map(formatDiagnostic).join("\n") + `\n\n${errs ? "✘" : "✔"} gsk check: ${errs} error(s), ${warns} warning(s)`;
}
