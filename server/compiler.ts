/**
 * 世界编译器与确定性闸门（`gsk check` 的内核实现）。
 *
 * 给定一个 WorkingTree（或 Commit 的 files），在 QuickJS 沙箱中求值并校验：
 * 1. map/regions.ts         -> 区域图
 * 2. bible/story.ts         -> 剧本与动态任务链（questChain）
 * 3. assets/*.asset.ts      -> Agent 自绘像素素材（CustomAssetDef）
 * 4. map/chunks/*.chunk.ts  -> 16x16 地形 + 建筑 + 实体与对话（entities）
 * 5. mechanics/*.ts         -> 可执行规则与调合/调查动作（MechanicDef）
 * 6. ui/*.ui.ts             -> 动态像素交互面板定义（UIPanelDef）
 */

import {
  evalWorldModule,
  evalWorldModuleWithMeta,
  invokeMechanicHookInSandbox,
  renderUIInSandbox,
} from "./sandbox";
import { WorkingTree } from "./repo";
import { isSeedEntityId, isSeedStarterChunk } from "../shared/world/shrineOrigin";
import { resolveDestinationChunk } from "./worldRuntime";
import {
  AgentRuntimeContext,
  CHUNK_SIZE, ChunkData, CustomAssetDef, Diagnostic, Dir, DIR_DELTA, DIR_NAME, EncounterDef, MechanicDef,
  RegionsData, StoryData, UIPanelDef, chunkKey, formatDiagnostic,
} from "../shared/world/types";
import {
  compileAndValidateChunk, isTilePassableInChunk, validateCustomAsset, validateEncounter, validateMechanic,
  validateRegions, validateStory, validateUIPanel,
} from "../shared/world/validator";

export interface CompiledWorld {
  regions: RegionsData | null;
  story: StoryData | null;
  chunks: Record<string, ChunkData>;
  mechanics?: Record<string, MechanicDef>;
  panels?: Record<string, UIPanelDef>;
  assets?: Record<string, CustomAssetDef>;
  encounters?: Record<string, EncounterDef>;
}

/**
 * 增量合并编译后的世界状态，避免并行 Agent 任务用旧快照覆盖其他 Agent 刚提交的产物。
 */
export function mergeCompiledWorld(
  current: CompiledWorld,
  incoming: Partial<CompiledWorld>,
): CompiledWorld {
  const mergedChunks: Record<string, ChunkData> = { ...current.chunks };
  if (incoming.chunks) {
    for (const [k, ch] of Object.entries(incoming.chunks)) {
      const prev = mergedChunks[k];
      if (prev && prev.origin === "agent" && ch.origin === "seed") {
        continue;
      }
      mergedChunks[k] = ch;
    }
  }
  return {
    regions: incoming.regions ?? current.regions,
    story: incoming.story ?? current.story,
    chunks: mergedChunks,
    mechanics: {
      ...(current.mechanics ?? {}),
      ...(incoming.mechanics ?? {}),
    },
    panels: {
      ...(current.panels ?? {}),
      ...(incoming.panels ?? {}),
    },
    assets: {
      ...(current.assets ?? {}),
      ...(incoming.assets ?? {}),
    },
    encounters: {
      ...(current.encounters ?? {}),
      ...(incoming.encounters ?? {}),
    },
  };
}

function parseChunkCoords(filePath: string): [number, number] | null {
  const m = filePath.match(/^map\/chunks\/c_(-?\d+)_(-?\d+)\.chunk\.ts$/);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10)];
}

/**
 * 编译并校验工作树。
 * - `targets` 省略：全量编译与校验；
 * - `targets` 为单个路径或路径数组：只（重新）求值并报告这些文件/目录，其他内容沿用 `existingCompiled`。
 */
export async function checkWorkingTree(
  wt: WorkingTree,
  targets?: string | string[],
  existingCompiled?: CompiledWorld,
): Promise<{ compiled: CompiledWorld; diagnostics: Diagnostic[]; ok: boolean }> {
  const diagnostics: Diagnostic[] = [];
  let regions: RegionsData | null = existingCompiled?.regions ?? null;
  let story: StoryData | null = existingCompiled?.story ?? null;
  const chunks: Record<string, ChunkData> = { ...(existingCompiled?.chunks ?? {}) };
  const mechanics: Record<string, MechanicDef> = { ...(existingCompiled?.mechanics ?? {}) };
  const panels: Record<string, UIPanelDef> = { ...(existingCompiled?.panels ?? {}) };
  const assets: Record<string, CustomAssetDef> = { ...(existingCompiled?.assets ?? {}) };
  const encounters: Record<string, EncounterDef> = { ...(existingCompiled?.encounters ?? {}) };

  const targetList = targets === undefined
    ? null
    : (Array.isArray(targets) ? targets : [targets]).filter((t) => typeof t === "string" && t.trim());
  const shouldCheck = (p: string) =>
    !targetList ||
    targetList.length === 0 ||
    targetList.some((t) => p === t || p.startsWith(t.replace(/\/$/, "") + "/"));

  const checkedFiles = new Set<string>();
  const markChecked = (p: string) => checkedFiles.add(p);

  // 1) map/regions.ts
  if (wt.read("map/regions.ts") && (shouldCheck("map/regions.ts") || !regions)) {
    markChecked("map/regions.ts");
    const ev = await evalWorldModule("map/regions.ts", wt.read("map/regions.ts")!);
    diagnostics.push(...ev.diagnostics);
    if (ev.value) {
      const v = validateRegions(ev.value);
      if (shouldCheck("map/regions.ts")) diagnostics.push(...v.diagnostics);
      if (v.data) regions = v.data;
    }
  }

  // 2) bible/story.ts
  let storyCrossCheckData: StoryData | null = null;
  if (wt.read("bible/story.ts") && (shouldCheck("bible/story.ts") || !story)) {
    markChecked("bible/story.ts");
    const ev = await evalWorldModule("bible/story.ts", wt.read("bible/story.ts")!);
    if (shouldCheck("bible/story.ts")) diagnostics.push(...ev.diagnostics);
    if (ev.value) {
      const v = validateStory(ev.value, "agent", regions);
      if (shouldCheck("bible/story.ts")) {
        diagnostics.push(...v.diagnostics);
        // 地图可达性节奏提醒：开局第一幕立刻指向过远（曼哈顿距离 > 4 且目标未生成）的区块时，提醒拉近首幕落脚点，避免玩家走出神社撞上大片空白
        if (v.data) {
          for (const q of v.data.questChain ?? []) {
            const [tcx, tcy] = q.targetChunk;
            // 方位词与坐标系自检：cx+ 为东、cx- 为西、cy+ 为南、cy- 为北，避免写出“坐标在 [2,2] 却提示玩家往西走”的误导文案
            const navText = `${q.hint ?? ""} ${q.description ?? ""}`;
            const actualParts: string[] = [];
            if (tcy < 0) actualParts.push(`向北 ${-tcy}`);
            else if (tcy > 0) actualParts.push(`向南 ${tcy}`);
            if (tcx < 0) actualParts.push(`向西 ${-tcx}`);
            else if (tcx > 0) actualParts.push(`向东 ${tcx}`);
            const actualDir = actualParts.join("、") || "原点";
            const badEastWest =
              (tcx > 0 && /(?:向西|西面|西侧|西方|西南|西北|西边)/.test(navText) && !/(?:向东|东面|东侧|东方|东南|东北|东边)/.test(navText)) ||
              (tcx < 0 && /(?:向东|东面|东侧|东方|东南|东北|东边)/.test(navText) && !/(?:向西|西面|西侧|西方|西南|西北|西边)/.test(navText));
            const badNorthSouth =
              (tcy > 0 && /(?:向北|北面|北侧|北方|东北|西北|北边)/.test(navText) && !/(?:向南|南面|南侧|南方|东南|西南|南边)/.test(navText)) ||
              (tcy < 0 && /(?:向南|南面|南侧|南方|东南|西南|南边)/.test(navText) && !/(?:向北|北面|北侧|北方|东北|西北|北边)/.test(navText));
            if (badEastWest || badNorthSouth) {
              diagnostics.push({
                severity: "warning",
                file: "bible/story.ts",
                message: `任务「${q.title}」的 targetChunk=[${tcx},${tcy}] 位于神社 (0,0) 的「${actualDir}」（规则：cx+向东、cx-向西、cy+向南、cy-向北），但文案中出现了相反的方位词，容易误导玩家走反方向，请校准文案或坐标。`,
              });
            }

            if ((q.chapterIndex ?? 0) !== 0) continue;
            if ((q.track ?? "main") === "rumor") continue;
            const dist = Math.abs(tcx) + Math.abs(tcy);
            if (dist > 4 && !chunks[chunkKey(tcx, tcy)]) {
              diagnostics.push({
                severity: "warning",
                file: "bible/story.ts",
                message: `首幕任务「${q.title}」指向 (${tcx},${tcy})，距离起始神社 (0,0) 高达 ${dist} 个区块且沿途尚未生成！玩家走出神社 1 屏就会撞上未生成地图。建议把首幕邻近区域中心与开篇第一站目标放在距 (0,0) 1～3 格的近处（如 [0,2]、[-2,1]、[0,-2]），远方深层区域留给后续章节。`,
              });
            }
          }
        }
      }
      // 主线步骤 completeFlag 跨文件校验推迟到 Step 5 区块/遭遇战/机制全部编译完之后再执行（Step 5.9）
      if (v.data && shouldCheck("bible/story.ts")) storyCrossCheckData = v.data;
      if (v.data) story = v.data;
    }
  }

  // 3) assets/*.asset.ts（在编译区块前先编译自绘像素素材，供 structures / customSprite 引用）
  const assetFiles = wt.list("assets").filter((f) => f.endsWith(".asset.ts") || f.endsWith(".ts"));
  for (const file of assetFiles) {
    const inferredId = file.replace(/^assets\//, "").replace(/(\.asset)?\.ts$/, "");
    const explicit = shouldCheck(file) || wt.touched.has(file);
    if (!explicit && assets[inferredId]) continue;
    markChecked(file);
    const ev = await evalWorldModule(file, wt.read(file)!);
    if (explicit) diagnostics.push(...ev.diagnostics);
    if (!ev.value) continue;
    const v = validateCustomAsset(file, ev.value, "agent");
    if (explicit) diagnostics.push(...v.diagnostics);
    if (v.data) assets[v.data.id] = v.data;
  }

function createSmokeTestContext(
  regions: RegionsData | null,
  story: StoryData | null,
  chunks: Record<string, ChunkData>,
  mechanics: Record<string, MechanicDef>,
  initialGauges?: Record<string, number>,
  initialState?: Record<string, unknown>,
): AgentRuntimeContext {
  const gauges: Record<string, number> = { ...(initialGauges ?? {}) };
  for (const m of Object.values(mechanics)) {
    for (const g of m.gauges ?? []) {
      if (!(g.id in gauges)) gauges[g.id] = g.initial;
    }
  }
  return {
    player: {
      character: "reimu",
      cx: 0,
      cy: 0,
      tx: 7,
      ty: 9,
      hp: 6,
      maxHp: 6,
      spirit: 100,
      maxSpirit: 100,
      regionId: regions?.regions[0]?.id ?? "hakurei_shrine",
      regionName: regions?.regions[0]?.name ?? "博丽神社",
      chunkTitle: chunks["0,0"]?.title ?? "博丽神社",
    },
    flags: {},
    gauges,
    inventory: [],
    clues: [],
    state: initialState ? { ...initialState } : {},
    allCustomState: {},
    world: {
      regions: (regions?.regions ?? []).map((r) => ({
        id: r.id,
        name: r.name,
        biome: r.biome,
        center: r.center,
        radius: r.radius,
      })),
      chunks: Object.values(chunks).map((c) => ({
        cx: c.cx,
        cy: c.cy,
        biome: c.biome,
        region: c.region,
        title: c.title,
        entityCount: c.entities.length,
        explored: true,
      })),
      activeQuests: [],
      nearbyEntities: [],
      mechanics: Object.values(mechanics).map((m) => ({
        id: m.id,
        title: m.title,
        gauges: m.gauges,
        actions: (m.actions ?? []).map((a) => ({ id: a.id, name: a.name, desc: a.desc })),
      })),
      storyTitle: story?.title,
      storyPremise: story?.premise,
      dialogue: null,
      combat: { activeEnemies: 0, bossActive: false, hp: 6, maxHp: 6, spirit: 100, maxSpirit: 100 },
    },
    now: Date.now(),
  };
}

  // 4) mechanics/*.ts（先于区块编译，便于区块里 blocksPassageUntilFlag 核对关联机制能否设置解除标记）
  const mechFiles = wt.list("mechanics").filter((f) => f.endsWith(".ts") && (shouldCheck(f) || wt.touched.has(f)));
  for (const file of mechFiles) {
    const report = shouldCheck(file);
    markChecked(file);
    const srcCode = wt.read(file)!;
    const ev = await evalWorldModuleWithMeta(file, srcCode);
    if (report) diagnostics.push(...ev.diagnostics);
    if (!ev.value) continue;
    const v = validateMechanic(file, ev.value, "agent", {
      sourcePath: file,
      executableActions: ev.meta.executableActions,
      hooks: ev.meta.hooks,
      hasOnAction: ev.meta.hasOnAction,
    });
    if (report) diagnostics.push(...v.diagnostics);
    if (!v.data) continue;
    if (ev.meta.hooks.includes("onCombatModifier")) {
      const initGauges: Record<string, number> = {};
      for (const g of v.data.gauges ?? []) initGauges[g.id] = g.initial;
      const mockCtx = createSmokeTestContext(regions, story, chunks, mechanics, initGauges, v.data.initialState);
      const smoke = await invokeMechanicHookInSandbox(file, srcCode, "onCombatModifier", mockCtx);
      if (!smoke.ok) {
        if (report) {
          diagnostics.push({
            severity: "error",
            file,
            message: `hooks.onCombatModifier 试运行失败: ${smoke.error ?? "未知错误"}`,
          });
        }
        continue;
      }
    }
    mechanics[v.data.id] = v.data;
  }

  // 4.5) encounters/*.ts（Boss 垂直 STG 弹幕战剧本定义）
  const encounterFiles = wt.list("encounters").filter((f) => f.endsWith(".ts") && (shouldCheck(f) || wt.touched.has(f)));
  for (const file of encounterFiles) {
    const report = shouldCheck(file);
    markChecked(file);
    const ev = await evalWorldModule(file, wt.read(file)!);
    if (report) diagnostics.push(...ev.diagnostics);
    if (!ev.value) continue;
    const v = validateEncounter(file, ev.value, "agent");
    if (report) diagnostics.push(...v.diagnostics);
    if (v.data) encounters[v.data.id] = v.data;
  }

  // 5) map/chunks/*.chunk.ts
  // A-1: 只要本次检查涉及任意区块，就一并重新编译 wt.touched 中所有未提交的脏区块，
  // 保证 BFS 与邻居接缝校验永远基于最新编辑后的邻块（绝不命中陈旧 existingCompiled 缓存）。
  const allChunkFiles = wt.list("map/chunks").filter((f) => f.endsWith(".chunk.ts"));
  const checkingAnyChunk = allChunkFiles.some((f) => shouldCheck(f));
  const chunkFiles = allChunkFiles.filter((f) => shouldCheck(f) || (checkingAnyChunk && wt.touched.has(f)));
  const checkedChunkCoords: { file: string; cx: number; cy: number }[] = [];
  for (const file of chunkFiles) {
    markChecked(file);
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
    // 起始片区区块若只含种子自带的 seed_* 实体，仍视为种子区块（不会被误判为 Agent 已生成的外围区块）
    const onlySeedEntities = !Array.isArray(rawEntities) || rawEntities.every((e) => isSeedEntityId((e as { id?: string } | null)?.id));
    const chunkOrigin: "agent" | "seed" = isSeedStarterChunk(cx, cy) && onlySeedEntities ? "seed" : "agent";
    const res = compileAndValidateChunk(cx, cy, ev.value, regions, neighbors, chunkOrigin, assets, mechanics);
    diagnostics.push(...res.diagnostics);
    if (res.data) {
      chunks[chunkKey(cx, cy)] = res.data;
      checkedChunkCoords.push({ file, cx, cy });
    }
  }

  // 5.5) 严格四向连通约束：任何新生成的非起始区块必须能从现有已生成区域（以 (0,0) 为根）经由 N/S/W/E 直接联通，禁止凭空造远方孤岛
  if (checkedChunkCoords.length > 0) {
    const existingCoords = new Set<string>(Object.keys(chunks));
    for (const f of wt.list("map/chunks")) {
      if (!f.endsWith(".chunk.ts")) continue;
      const c = parseChunkCoords(f);
      if (c) existingCoords.add(chunkKey(c[0], c[1]));
    }
    if (existingCoords.has("0,0")) {
      const reachable = new Set<string>(["0,0"]);
      const queue: [number, number][] = [[0, 0]];
      while (queue.length > 0) {
        const [qx, qy] = queue.shift()!;
        for (const dir of ["n", "s", "w", "e"] as Dir[]) {
          const [dx, dy] = DIR_DELTA[dir];
          const nx = qx + dx;
          const ny = qy + dy;
          const nk = chunkKey(nx, ny);
          if (!reachable.has(nk) && existingCoords.has(nk)) {
            reachable.add(nk);
            queue.push([nx, ny]);
          }
        }
      }
      for (const item of checkedChunkCoords) {
        const ck = chunkKey(item.cx, item.cy);
        if (!reachable.has(ck)) {
          delete chunks[ck];
          existingCoords.delete(ck);
          diagnostics.push({
            severity: "error",
            file: item.file,
            message: `区块 (${item.cx},${item.cy}) 未与现有已生成区域直接四向联通（不得在远方凭空生成孤岛区块；请先生成与已生成区块四向相邻的前沿区块）。`,
          });
        }
      }
    }

    // 5.5b) 真实格级可步行连通校验：不仅区块坐标要四向相邻，玩家还必须能真正从起始神社 (0,0) 步行走进新区块并触及其中所有实体！
    // 防止湖岸/悬崖把整条边界或区块中段铺满深水 'W' 或墙，导致后续区块或实体沦为“看着相邻却根本走不进去的死岛”。
    let walkableChunks: Set<string> | null = null;
    const startChunk = chunks["0,0"];
    if (startChunk) {
      let sx = regions?.start?.tile?.[0] ?? 7;
      let sy = regions?.start?.tile?.[1] ?? 9;
      if (!isTilePassableInChunk(startChunk, sx, sy, assets)) {
        outer: for (let y = 0; y < CHUNK_SIZE; y++) {
          for (let x = 0; x < CHUNK_SIZE; x++) {
            if (isTilePassableInChunk(startChunk, x, y, assets)) {
              sx = x;
              sy = y;
              break outer;
            }
          }
        }
      }

      const visitedTiles = new Set<string>();
      walkableChunks = new Set<string>();
      const tq: [number, number, number, number][] = [];
      if (isTilePassableInChunk(startChunk, sx, sy, assets)) {
        visitedTiles.add(`0,0,${sx},${sy}`);
        walkableChunks.add("0,0");
        tq.push([0, 0, sx, sy]);
      }

      let head = 0;
      const dirs4: [number, number][] = [[0, -1], [0, 1], [-1, 0], [1, 0]];
      while (head < tq.length) {
        const [qcx, qcy, qlx, qly] = tq[head++];
        for (const [dx, dy] of dirs4) {
          let ncx = qcx;
          let ncy = qcy;
          let nlx = qlx + dx;
          let nly = qly + dy;
          if (nlx < 0) { ncx--; nlx = CHUNK_SIZE - 1; }
          else if (nlx >= CHUNK_SIZE) { ncx++; nlx = 0; }
          if (nly < 0) { ncy--; nly = CHUNK_SIZE - 1; }
          else if (nly >= CHUNK_SIZE) { ncy++; nly = 0; }
          const nck = chunkKey(ncx, ncy);
          const nc = chunks[nck];
          if (!nc) continue;
          const tk = `${nck},${nlx},${nly}`;
          if (visitedTiles.has(tk)) continue;
          if (!isTilePassableInChunk(nc, nlx, nly, assets)) continue;
          visitedTiles.add(tk);
          walkableChunks.add(nck);
          tq.push([ncx, ncy, nlx, nly]);
        }
      }

      for (const item of checkedChunkCoords) {
        const ck = chunkKey(item.cx, item.cy);
        const curChunk = chunks[ck];
        if (!curChunk) continue;
        if (!walkableChunks.has(ck)) {
          // 精准诊断每个可达邻接区块的真实接缝堵点（区分“整条边被封死”、“边本身可走但邻块内部被深水截断”与“坐标未对齐”）
          const seamNotes: string[] = [];
          for (const dir of ["n", "s", "w", "e"] as Dir[]) {
            const [dx, dy] = DIR_DELTA[dir];
            const nbKey = chunkKey(item.cx + dx, item.cy + dy);
            const nb = chunks[nbKey];
            if (!nb || !walkableChunks.has(nbKey)) continue;
            const nbPassableIndices: number[] = [];
            const nbReachableIndices: number[] = [];
            for (let i = 0; i < CHUNK_SIZE; i++) {
              const [nx, ny] = dir === "n" ? [i, CHUNK_SIZE - 1] : dir === "s" ? [i, 0] : dir === "w" ? [CHUNK_SIZE - 1, i] : [0, i];
              if (isTilePassableInChunk(nb, nx, ny, assets)) {
                nbPassableIndices.push(i);
                if (visitedTiles.has(`${nbKey},${nx},${ny}`)) {
                  nbReachableIndices.push(i);
                }
              }
            }
            if (nbPassableIndices.length === 0) {
              seamNotes.push(`${DIR_NAME[dir]}邻 (${nb.cx},${nb.cy}) 对接边 0 格可通行（被深水/墙封死）`);
            } else if (nbReachableIndices.length === 0) {
              seamNotes.push(
                `${DIR_NAME[dir]}邻 (${nb.cx},${nb.cy}) 对接边虽有可通行格 [${nbPassableIndices.slice(0, 6).join(",")}${nbPassableIndices.length > 6 ? "…" : ""}]，但在 (${nb.cx},${nb.cy}) 内部被整行深水/墙截断、无法从 (0,0) 步行抵达该边！请先编辑 map/chunks/c_${nb.cx}_${nb.cy}.chunk.ts 打通内部通路（如架木桥 'H'）`,
              );
            } else {
              seamNotes.push(`${DIR_NAME[dir]}邻 (${nb.cx},${nb.cy}) 从 (0,0) 可步行抵达的开放坐标 [${nbReachableIndices.slice(0, 6).join(",")}${nbReachableIndices.length > 6 ? "…" : ""}] 未对齐`);
            }
          }
          delete chunks[ck];
          existingCoords.delete(ck);
          diagnostics.push({
            severity: "error",
            file: item.file,
            message: `区块 (${item.cx},${item.cy}) 无法从起始神社 (0,0) 步行抵达（真实格级寻路不可达）！${seamNotes.length > 0 ? `接缝诊断：${seamNotes.join("；")}。` : ""}请确保与至少一个可达邻接区块在接缝处用可通行地块（草/土/石板/浅水 '~'/木桥 'H'/冰面 'i'）对齐连通，必要时先打通被深水封死的相邻湖岸。`,
          });
          continue;
        }

        // 检查本区块内每个实体是否都能从起始神社 (0,0) 真正步行抵达（防止区块中段一整行深水 'W'/悬崖把 NPC 孤立在死岸）
        for (const ent of curChunk.entities ?? []) {
          if (!visitedTiles.has(`${ck},${ent.x},${ent.y}`)) {
            diagnostics.push({
              severity: "error",
              file: item.file,
              message: `实体「${ent.name}」(${ent.id}) 位于区块 (${item.cx},${item.cy}) 的 [${ent.x},${ent.y}]，但该位置无法从起始神社 (0,0) 步行抵达（区块内部可能被整行深水 'W'、悬崖 '#' 或建筑截断）！请架设木桥 'H'、铺浅水 '~' 或打通通道，确保玩家能真正走到该实体身边。`,
            });
          }
        }
      }
    }

    // 5.6) 跨区块人物唯一性校验：防止同一具名角色（如 marisa / rumia）在多个区块同时无条件现身或共用同一 appearIfFlag 产生分身
    for (const item of checkedChunkCoords) {
      const ck = chunkKey(item.cx, item.cy);
      const curChunk = chunks[ck];
      if (!curChunk) continue;
      for (const ent of curChunk.entities ?? []) {
        if (ent.kind !== "npc" && ent.kind !== "boss") continue;
        for (const [otherKey, otherChunk] of Object.entries(chunks)) {
          if (otherKey === ck) continue;
          for (const otherEnt of otherChunk.entities ?? []) {
            if (otherEnt.kind !== "npc" && otherEnt.kind !== "boss") continue;
            const sameActor =
              (Boolean(ent.actorId && otherEnt.actorId) && ent.actorId === otherEnt.actorId) ||
              (Boolean(ent.actorId || otherEnt.actorId) && ent.name === otherEnt.name);
            if (!sameActor) continue;
            const a1 = ent.appearIfFlag || "";
            const a2 = otherEnt.appearIfFlag || "";
            if (!a1 && !a2) {
              diagnostics.push({
                severity: "error",
                file: item.file,
                message: `角色「${ent.name}」(${ent.actorId ?? ent.id}) 与已有区块 (${otherChunk.cx},${otherChunk.cy}) 的 "${otherEnt.id}" 均未设置 appearIfFlag，会导致同一人物在两处同时出现分身！若是迁徙重逢，请设置专属 appearIfFlag（对应上一站的 disappearIfFlag）；否则请勿重复放置该角色。`,
              });
            } else if (a1 && a2 && a1 === a2) {
              diagnostics.push({
                severity: "error",
                file: item.file,
                message: `角色「${ent.name}」(${ent.actorId ?? ent.id}) 与已有区块 (${otherChunk.cx},${otherChunk.cy}) 的 "${otherEnt.id}" 共用了同一 appearIfFlag="${a1}"，会同时现身产生分身！请使用不同的阶段标记或改放本地新角色。`,
              });
            }
          }
        }
      }
    }

    // 5.7) 对话目的地已生成硬闸门（严格零后门）：
    // - 任何对话中的 move_npc 或 activate_quest（无论显式填 targetChunk、仅填 targetRegion 还是引用 story.questChain 的 questId），
    //   其解析出的目标区块都必须**已经生成且可从起始神社 (0,0) 步行抵达**；绝不允许提前给未生成区块画大饼或发导航任务！
    // - 若仅想静默通知后台优先生成某远方区域（不挂任务、不催玩家立刻去），请使用 prioritize_destination。
    const availableChunkList = Object.values(chunks)
      .filter((c) => !walkableChunks || walkableChunks.has(chunkKey(c.cx, c.cy)))
      .sort((a, b) => (Math.abs(a.cx) + Math.abs(a.cy)) - (Math.abs(b.cx) + Math.abs(b.cy)))
      .slice(0, 16)
      .map((c) => `(${c.cx},${c.cy})${c.title ? `「${c.title}」` : ""}`)
      .join("、") || "(0,0)";
    const validRegionIds = new Set((regions?.regions ?? []).map((r) => r.id));

    for (const item of checkedChunkCoords) {
      const ck = chunkKey(item.cx, item.cy);
      const curChunk = chunks[ck];
      if (!curChunk) continue;
      for (let ei = 0; ei < (curChunk.entities?.length ?? 0); ei++) {
        const ent = curChunk.entities[ei];
        for (let ni = 0; ni < (ent.dialogue?.length ?? 0); ni++) {
          const node = ent.dialogue[ni];
          const effectBuckets: { loc: string; effects: typeof node.effects }[] = [];
          if (Array.isArray(node.effects) && node.effects.length > 0) {
            effectBuckets.push({ loc: `dialogue[${ni}]`, effects: node.effects });
          }
          for (let ci = 0; ci < (node.choices?.length ?? 0); ci++) {
            const ch = node.choices![ci];
            if (Array.isArray(ch.effects) && ch.effects.length > 0) {
              effectBuckets.push({ loc: `dialogue[${ni}].choices[${ci}]`, effects: ch.effects });
            }
          }
          for (const bucket of effectBuckets) {
            for (const ef of bucket.effects ?? []) {
              if (!ef || typeof ef !== "object") continue;
              if (ef.type === "move_npc") {
                const hasValidRegion = Boolean(ef.targetRegion && validRegionIds.has(ef.targetRegion));
                if (ef.targetRegion && validRegionIds.size > 0 && !hasValidRegion) {
                  diagnostics.push({
                    severity: "error",
                    file: item.file,
                    message: `entities[${ei}] ("${ent.id}" / ${ent.name}) ${bucket.loc} 的 move_npc 引用了不存在的区域 targetRegion=${JSON.stringify(ef.targetRegion)}（有效区域：${[...validRegionIds].join(", ")}）。`,
                  });
                  continue;
                }
                const dest = resolveDestinationChunk(regions, { regionId: ef.targetRegion, chunk: ef.targetChunk });
                if (!dest) {
                  diagnostics.push({
                    severity: "error",
                    file: item.file,
                    message: `entities[${ei}] ("${ent.id}" / ${ent.name}) ${bucket.loc} 的 move_npc 无法解析目标坐标（targetRegion=${JSON.stringify(ef.targetRegion)}）。`,
                  });
                  continue;
                }
                const [tcx, tcy] = dest.chunk;
                const tk = chunkKey(tcx, tcy);
                if (!existingCoords.has(tk)) {
                  diagnostics.push({
                    severity: "error",
                    file: item.file,
                    message: `entities[${ei}] ("${ent.id}" / ${ent.name}) 对话中的 move_npc 指向了尚未生成的区块 (${tcx},${tcy})${dest.regionName ? `「${dest.regionName}」` : ""}！严禁在对话里把 NPC 赴约指向尚未生成的区块或区域。当前已生成且可步行抵达的区块：${availableChunkList}。请改指向上述已生成区块之一，或仅使用 prioritize_destination 静默预热远方方向。`,
                  });
                } else if (walkableChunks && chunks[tk] && !walkableChunks.has(tk)) {
                  diagnostics.push({
                    severity: "error",
                    file: item.file,
                    message: `entities[${ei}] ("${ent.id}" / ${ent.name}) 对话中的 move_npc 指向的区块 (${tcx},${tcy}) 无法从起始神社 (0,0) 步行抵达！请先打通道路或改指向可达区块：${availableChunkList}。`,
                  });
                }
              } else if (ef.type === "activate_quest") {
                let questTitle = ef.quest?.title ?? ef.quest?.id ?? ef.questId ?? "未命名任务";
                let regionId: string | undefined;
                let dest: ReturnType<typeof resolveDestinationChunk> = null;
                if (ef.quest) {
                  regionId = ef.quest.targetRegion;
                  if (regionId && validRegionIds.size > 0 && !validRegionIds.has(regionId)) {
                    diagnostics.push({
                      severity: "error",
                      file: item.file,
                      message: `entities[${ei}] ("${ent.id}" / ${ent.name}) ${bucket.loc} 的 activate_quest（「${questTitle}」）引用了不存在的区域 targetRegion=${JSON.stringify(regionId)}（有效区域：${[...validRegionIds].join(", ")}）。`,
                    });
                    continue;
                  }
                  dest = resolveDestinationChunk(regions, {
                    regionId: ef.quest.targetRegion,
                    chunk: ef.quest.targetChunk,
                  });
                } else if (ef.questId) {
                  const foundQ = story?.questChain?.find((q) => q.id === ef.questId);
                  if (foundQ) {
                    questTitle = foundQ.title;
                    regionId = foundQ.targetRegion;
                    dest = resolveDestinationChunk(regions, {
                      regionId: foundQ.targetRegion,
                      chunk: foundQ.targetChunk,
                    });
                  }
                }
                if (!dest) {
                  diagnostics.push({
                    severity: "error",
                    file: item.file,
                    message: `entities[${ei}] ("${ent.id}" / ${ent.name}) ${bucket.loc} 的 activate_quest（「${questTitle}」）无法解析目标坐标。`,
                  });
                  continue;
                }
                const [tcx, tcy] = dest.chunk;
                const tk = chunkKey(tcx, tcy);
                if (!existingCoords.has(tk)) {
                  diagnostics.push({
                    severity: "error",
                    file: item.file,
                    message: `entities[${ei}] ("${ent.id}" / ${ent.name}) 对话中的 activate_quest（「${questTitle}」）指向了尚未生成的区块 (${tcx},${tcy})${dest.regionName ? `「${dest.regionName}」` : ""}！严禁在对话里激活指向未生成区块的任务（包括通过 questId 或 targetRegion 间接指向）。当前已生成且可步行抵达的区块：${availableChunkList}。请改指向上述已生成区块之一，或仅使用 prioritize_destination 静默预热远方方向。`,
                  });
                } else if (walkableChunks && chunks[tk] && !walkableChunks.has(tk)) {
                  diagnostics.push({
                    severity: "error",
                    file: item.file,
                    message: `entities[${ei}] ("${ent.id}" / ${ent.name}) 对话中的 activate_quest（「${questTitle}」）指向的区块 (${tcx},${tcy}) 无法从起始神社 (0,0) 步行抵达！请先打通道路或改指向可达区块：${availableChunkList}。`,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // 5.8) 任务完成点硬闸门：story.questChain 中指向本区块的主线/支线步骤（非抵达型），
  // 本区块（或其引用的遭遇战 / 任一机制脚本）必须真的能设置该步骤的 completeFlag，
  // 否则玩家走到目标处却永远完成不了，主线就此断档。
  if (story?.questChain?.length && checkedChunkCoords.length > 0) {
    const mechanicSources = wt.list("mechanics").map((f) => wt.read(f) ?? "");
    for (const item of checkedChunkCoords) {
      const curChunk = chunks[chunkKey(item.cx, item.cy)];
      if (!curChunk) continue;
      const src = wt.read(item.file) ?? "";
      for (const q of story.questChain) {
        if (!q || q.autoCompleteOnEnter) continue;
        if ((q.track ?? "main") === "rumor") continue;
        if (!Array.isArray(q.targetChunk) || q.targetChunk[0] !== item.cx || q.targetChunk[1] !== item.cy) continue;
        const flag = q.completeFlag;
        const inChunk = src.includes(flag) || (src.includes("complete_quest") && src.includes(q.id));
        const viaEncounter = Object.values(encounters).some((enc) => enc.victoryFlag === flag && src.includes(enc.id));
        const viaMechanic = mechanicSources.some((m) => m.includes(flag));
        if (inChunk || viaEncounter || viaMechanic) continue;
        diagnostics.push({
          severity: "error",
          file: item.file,
          message: `本区块是任务「${q.title}」(${q.id}, ${(q.track ?? "main") === "main" ? "主线" : "支线"}) 的目标区块，但区块里没有任何东西能设置它的完成标记 completeFlag="${flag}"——玩家走到这里将永远无法完成这一步，主线会断档。请让目标人物/物件的对话选项 setFlag: "${flag}"、或战斗 defeatFlag、或在此放置 victoryFlag 为 "${flag}" 的遭遇战（encounterId），或改为在 bible/story.ts 中把该步骤设为 autoCompleteOnEnter: true 的抵达型步骤。`,
        });
      }
    }
  }

  // 5.9) bible/story.ts 主线步骤 completeFlag 跨文件校验（在区块、遭遇战、机制全部编译后执行）：
  // 已生成的目标区块里必须真的能完成对应主线步骤；
  // 但 Phase 1 (plan_world) 只写入 map/regions.ts + bible/story.ts，起始区块 c_0_0 要到 Phase 3 (populate_origin) 才写入开场 NPC，
  // 因此仅含 seed_* 实体且本轮未被写入/修改的起始片区区块予以豁免（待 Phase 3 写入时由 5.8 闸门硬校验）。
  if (storyCrossCheckData) {
    const mechanicSources = wt.list("mechanics").map((f) => wt.read(f) ?? "");
    for (const q of storyCrossCheckData.questChain ?? []) {
      if (!q || q.autoCompleteOnEnter || (q.track ?? "main") !== "main") continue;
      const [tcx, tcy] = q.targetChunk;
      const target = chunks[chunkKey(tcx, tcy)];
      if (!target) continue;
      const targetChunkFile = `map/chunks/c_${tcx}_${tcy}.chunk.ts`;
      if (
        isSeedStarterChunk(tcx, tcy) &&
        !wt.touched.has(targetChunkFile) &&
        (target.entities ?? []).every((e) => isSeedEntityId(e.id))
      ) {
        continue;
      }
      const chunkSrc = wt.read(targetChunkFile) ?? JSON.stringify(target);
      const viaEncounter = Object.values(encounters).some((enc) => enc.victoryFlag === q.completeFlag && chunkSrc.includes(enc.id));
      const viaMechanic = mechanicSources.some((m) => m.includes(q.completeFlag));
      if (chunkSrc.includes(q.completeFlag) || viaEncounter || viaMechanic) continue;
      diagnostics.push({
        severity: "error",
        file: "bible/story.ts",
        message: `主线步骤「${q.title}」(${q.id}) 指向已生成的区块 (${tcx},${tcy})，但那里没有任何东西会设置 completeFlag="${q.completeFlag}"，玩家到了也完成不了。请改成 autoCompleteOnEnter: true 的抵达型步骤，或在该区块的实体对话/战斗中设置这个标记。`,
      });
    }
  }

  // 6) ui/*.ui.ts
  const uiFiles = wt.list("ui").filter((f) => (f.endsWith(".ui.ts") || f.endsWith(".ts")) && shouldCheck(f));
  for (const file of uiFiles) {
    markChecked(file);
    const srcCode = wt.read(file)!;
    const ev = await evalWorldModuleWithMeta(file, srcCode);
    diagnostics.push(...ev.diagnostics);
    if (!ev.value) continue;
    const v = validateUIPanel(file, ev.value, "agent", {
      sourcePath: file,
      hasRender: ev.meta.hasRender,
      hasEventHandler: ev.meta.hasEventHandler,
    });
    diagnostics.push(...v.diagnostics);
    if (!v.data) continue;
    if (ev.meta.hasRender) {
      const linkedMech = v.data.mechanicId ? mechanics[v.data.mechanicId] : undefined;
      const mockCtx = createSmokeTestContext(regions, story, chunks, mechanics, undefined, linkedMech?.initialState);
      const smoke = await renderUIInSandbox(file, srcCode, mockCtx);
      if (!smoke.ok) {
        diagnostics.push({
          severity: "error",
          file,
          message: `UI render(ctx) 试运行失败: ${smoke.error ?? "未知错误"}`,
        });
        continue;
      }
    }
    panels[v.data.id] = v.data;
  }

  // 若显式指定了某个已存在（或非标准路径）的校验目标但未命中任何已知世界模块，明确警告而非静默返回 0 errors；
  // 对于多文件任务中尚未落盘的标准世界模块路径（如尚未写入的 bible/story.ts），不产生干扰性的误报 warning。
  const isRecognizedModulePath = (p: string) =>
    p === "map/regions.ts" ||
    p === "bible/story.ts" ||
    /^assets\/[^/]+\.ts$/.test(p) ||
    /^map\/chunks\/c_-?\d+_-?\d+\.chunk\.ts$/.test(p) ||
    /^mechanics\/[^/]+\.ts$/.test(p) ||
    /^encounters\/[^/]+\.ts$/.test(p) ||
    /^ui\/[^/]+\.ts$/.test(p);

  if (targetList && targetList.length > 0) {
    for (const t of targetList) {
      const cleanT = t.replace(/\/$/, "");
      const matched = [...checkedFiles].some((f) => f === cleanT || f.startsWith(cleanT + "/"));
      if (!matched) {
        const existsInTree = wt.read(cleanT) !== undefined || wt.list(cleanT).length > 0;
        if (!existsInTree && isRecognizedModulePath(cleanT)) continue;
        diagnostics.push({
          severity: "warning",
          file: t,
          message: "未匹配到可校验的世界模块（支持 map/regions.ts、bible/story.ts、assets/*.asset.ts、map/chunks/c_<cx>_<cy>.chunk.ts、mechanics/*.ts、encounters/*.encounter.ts、ui/*.ui.ts）",
        });
      }
    }
  }

  const ok = !diagnostics.some((d) => d.severity === "error");
  return { compiled: { regions, story, chunks, mechanics, panels, assets, encounters }, diagnostics, ok };
}

export function formatDiagnosticsReport(diags: Diagnostic[]): string {
  if (!diags.length) return "✔ gsk check: 0 errors, 0 warnings";
  const warnings = diags.filter((d) => d.severity !== "error");
  const errors = diags.filter((d) => d.severity === "error");
  const ordered = [...warnings, ...errors];
  return ordered.map(formatDiagnostic).join("\n") + `\n\n${errors.length ? "✘" : "✔"} gsk check: ${errors.length} error(s), ${warnings.length} warning(s)`;
}
