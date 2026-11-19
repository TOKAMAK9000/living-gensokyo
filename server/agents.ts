/**
 * 主从结构四角色 Agent 编排器（Director + Builder/Writer + Rulesmith + Interface）。
 *
 * 严格遵守 seed/SEED_SCOPE.md：
 * - 神社之外的区域布局（map/regions.ts）、剧情与引导（bible/story.ts）、
 *   区块地形与实体（map/chunks/*.chunk.ts）、规则机制（mechanics/*.ts）与
 *   游戏界面（ui/*.ui.ts）均完全由 Agent 实时编写并经 QuickJS-WASM 沙箱 + gsk check 校验挂载。
 * - 零程序化兜底：未配置 API Key、调用失败或未通过确定性闸门时，
 *   直接返回失败，绝不自动补造地图、NPC、剧情、任务、规则或游戏界面。
 * - 保护固定开场：起始博丽神社 (0,0) 的预设地形与建筑不可被 Agent 改写，
 *   仅允许 Agent 在 (0,0) 中新增实体（NPC、事件、道具及交互）。
 */

import { callLLMWithTools, ChatMessage, getLLMConfigFromEnv } from "./llm";
import { AGENT_TOOLS_SCHEMA, AgentRole, describeNeighborSeams, executeAgentTool } from "./tools";
import { WorldRepo } from "./repo";
import { CompiledWorld, checkWorkingTree, formatDiagnosticsReport } from "./compiler";
import {
  ChunkData, MechanicDef, PlayerTelemetryEvent,
  UIPanelDef, chunkKey, chunkPath,
} from "../shared/world/types";
import { resolveRegionForChunk } from "../shared/world/validator";
import { BIOME_BY_ID } from "../shared/catalog/biomes";

export interface TraceEvent {
  id: string;
  ts: number;
  agent: "director" | "builder" | "rulesmith" | "interface" | "gate" | "system";
  action: string;
  detail: string;
  status: "run" | "ok" | "warn" | "err";
}

export type TraceSink = (ev: TraceEvent) => void;

function emit(
  sink: TraceSink,
  agent: TraceEvent["agent"],
  action: string,
  detail: string,
  status: TraceEvent["status"] = "ok",
) {
  sink({
    id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    agent,
    action,
    detail,
    status,
  });
}

/** 通用 ReAct Agent 循环（绝不回退到任何离线/程序化兜底） */
async function runAgentLoop(opts: {
  role: AgentRole;
  systemPrompt: string;
  userBrief: string;
  repo: WorldRepo;
  compiled: CompiledWorld;
  targetCheckPath?: string;
  requiredFiles?: string[];
  maxTurns: number;
  sink: TraceSink;
}): Promise<{ ok: boolean; commitId?: string; compiled: CompiledWorld; error?: string }> {
  const cfg = getLLMConfigFromEnv();
  if (!cfg.apiKey) {
    const reason = "未配置 API Key，无法运行 Agent（本系统不提供离线程序化兜底）";
    emit(opts.sink, opts.role, "no-api-key", reason, "warn");
    return { ok: false, compiled: opts.compiled, error: reason };
  }

  const wt = opts.repo.checkoutWorkingTree();
  let latestCompiled = opts.compiled;
  let passed = false;
  let lastError = "Agent 未能产出通过确定性闸门的代码";

  const requiredFiles = opts.requiredFiles ?? (opts.targetCheckPath ? [opts.targetCheckPath] : []);
  const allRequiredTouched = () => requiredFiles.length > 0 && requiredFiles.every((f) => wt.touched.has(f));

  const messages: ChatMessage[] = [
    { role: "system", content: opts.systemPrompt },
    { role: "user", content: opts.userBrief },
  ];

  for (let turn = 1; turn <= opts.maxTurns; turn++) {
    const label = opts.targetCheckPath ?? requiredFiles.join(", ");
    emit(opts.sink, opts.role, `turn #${turn}`, `调用模型 (${cfg.model}) 生成 ${label}…`, "run");
    let resp: { content: string; toolCalls: { id: string; name: string; arguments: string }[] };
    try {
      resp = await callLLMWithTools(cfg, messages, AGENT_TOOLS_SCHEMA);
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e);
      emit(opts.sink, opts.role, "llm-error", lastError, "err");
      break;
    }

    if (resp.content?.trim()) {
      emit(opts.sink, opts.role, "thought", resp.content.trim().slice(0, 180), "ok");
    }

    if (!resp.toolCalls.length) {
      if (wt.touched.size > 0 && allRequiredTouched()) {
        const chk = await checkWorkingTree(wt, opts.targetCheckPath, latestCompiled);
        latestCompiled = chk.compiled;
        if (chk.ok) {
          passed = true;
          break;
        }
        lastError = formatDiagnosticsReport(chk.diagnostics);
        messages.push({ role: "assistant", content: resp.content || "Done." });
        messages.push({
          role: "user",
          content: `gsk check 仍有错误，请调用 write_file / edit_file 修复：\n${lastError}`,
        });
        continue;
      }
      if (requiredFiles.length > 0 && !allRequiredTouched()) {
        const missing = requiredFiles.filter((f) => !wt.touched.has(f));
        lastError = `尚未写入目标文件：${missing.join(", ")}`;
        messages.push({ role: "assistant", content: resp.content || "" });
        messages.push({
          role: "user",
          content: `你尚未写入以下必需文件：${missing.join(", ")}。请立即调用 write_file 写入。`,
        });
        continue;
      }
      break;
    }

    messages.push({
      role: "assistant",
      content: resp.content ?? "",
      tool_calls: resp.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });

    for (const tc of resp.toolCalls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.arguments || "{}");
      } catch {
        parsedArgs = {};
      }
      const argPreview = tc.name === "write_file" || tc.name === "edit_file" || tc.name === "read_file"
        ? String(parsedArgs.path ?? "")
        : String(parsedArgs.command ?? "");

      emit(opts.sink, opts.role, `${tc.name}(${argPreview})`, "执行工具…", "run");
      const res = await executeAgentTool(opts.role, wt, latestCompiled, tc.name, parsedArgs);
      if (res.lastCompiled) latestCompiled = res.lastCompiled;

      const isErr = res.output.includes("✘ gsk check") || res.output.startsWith("Error:") || res.output.startsWith("Permission denied");
      if (isErr) lastError = res.output;
      emit(
        opts.sink,
        opts.role,
        `${tc.name}(${argPreview})`,
        res.output.split("\n").slice(-3).join(" | ").slice(0, 200),
        isErr ? "warn" : "ok",
      );
      messages.push({ role: "tool", tool_call_id: tc.id, content: res.output.slice(0, 4000) });
    }

    if (allRequiredTouched()) {
      const chk = await checkWorkingTree(wt, opts.targetCheckPath, latestCompiled);
      latestCompiled = chk.compiled;
      if (chk.ok) {
        passed = true;
        break;
      }
      lastError = formatDiagnosticsReport(chk.diagnostics);
    }
  }

  if (!passed && wt.touched.size > 0 && allRequiredTouched()) {
    const finalChk = await checkWorkingTree(wt, opts.targetCheckPath, latestCompiled);
    latestCompiled = finalChk.compiled;
    passed = finalChk.ok;
    if (!passed) lastError = formatDiagnosticsReport(finalChk.diagnostics);
  }

  if (!passed) {
    emit(opts.sink, "gate", "reject", `${requiredFiles.join(", ")} 未通过确定性闸门，丢弃工作树分支（不做兜底）`, "warn");
    return { ok: false, compiled: opts.compiled, error: lastError };
  }

  const label = opts.targetCheckPath ?? requiredFiles.join("+");
  const commit = opts.repo.commitWorkingTree(wt, `${opts.role}: live-gen ${label}`, opts.role, "probation");
  emit(opts.sink, "gate", `commit ${commit.id.slice(0, 8)}`, `✔ Agent 产物通过闸门并原子挂载：${label}`, "ok");
  return { ok: true, commitId: commit.id, compiled: latestCompiled };
}

/* ───────── 1. 总导演（Director）：自主决定神社之外的区域布局与本作剧本/引导 ───────── */

export interface GameIndexEntry {
  id: string;
  number: number;
  titleJa: string;
  titleZh: string;
  year: number;
  tagline: string;
  incident: string;
  season: string;
  protagonists: string[];
  regions: { id: string; name: string; biome: string; role: string }[];
  file: string;
}

export async function runDirectorCampaignPlan(
  game: GameIndexEntry,
  repo: WorldRepo,
  compiled: CompiledWorld,
  sink: TraceSink,
  telemetry: PlayerTelemetryEvent[] = [],
  completedFlags: Record<string, boolean> = {},
): Promise<{ ok: boolean; compiled: CompiledWorld; commitId?: string; error?: string }> {
  const loreMd = repo.readFile(`lore/games/${game.file}`) ?? "";
  emit(
    sink,
    "director",
    "plan-campaign",
    `总导演 Agent 正在查阅《${game.titleZh}》（${game.incident}）原作资料，自主规划神社之外的世界布局与剧本…`,
    "run",
  );

  const systemPrompt = `你是《幻想乡生长》的总导演 Agent（Director）。
玩家选择了《${game.titleZh}》（${game.titleJa}，异变：${game.incident}）。
请严格遵守世界仓库中的 \`SEED_SCOPE.md\`：
- 起始博丽神社 (0,0) 的地形与建筑是固定的，神社之外的区域名称、位置、连通关系、世界规模、剧情章节与探索引导全部由你自主决定。
- 原作资料仅作参考，请进行富有创意的自由改编，构建体验时长不少于 60 分钟的开放探索 RPG。

你必须调用 \`write_file\` 依次写入以下两个文件：
1. \`map/regions.ts\`：自主规划神社 (0,0) 之外的世界区域布局（至少 3 个区域，可用 biome: shrine_grounds, village, forest, magic_forest, bamboo_forest, lake, mansion_grounds, mountain, flower_field, netherworld, snowfield, underground, plains）：
\`\`\`ts
import { defineRegions } from "../sdk";
export default defineRegions({
  start: { chunk: [0, 0], tile: [7, 9] },
  bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
  regions: [
    { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "异变调查起点" },
  ]
});
\`\`\`
2. \`bible/story.ts\`：自主设计 4~6 章改编剧本（各章 minutes 之和 ≥ 60）与你原创的动态探索步骤 \`questChain\`：
\`\`\`ts
import { defineStory } from "../sdk";
export default defineStory({
  gameId: "${game.id}",
  title: "改编剧本标题",
  premise: "改编背景与异变展开概要",
  adaptation: ["改编亮点1", "改编亮点2"],
  chapters: [
    { id: "ch1", title: "...", regions: ["..."], summary: "...", objectives: ["..."], minutes: 15 }
  ],
  questChain: [
    {
      id: "step_1",
      chapterIndex: 0,
      title: "步骤名",
      description: "具体事件或调查内容",
      targetChunk: [0, 0],
      targetTile: [8, 6],
      targetEntityId: "ent_...",
      targetName: "实体名称",
      completeFlag: "flag_...",
      hint: "引导提示"
    }
  ],
  origin: "agent"
});
\`\`\`
两个文件均通过 Auto-check（\`✔ gsk check: 0 errors\`）即完成。`;

  const telemetrySummary = telemetry.length > 0
    ? `\n玩家近期探索轨迹：${telemetry.slice(-10).map((t) => `[${t.type}@(${t.cx},${t.cy}): ${t.detail}]`).join(" -> ")}\n已达成标记：${Object.keys(completedFlags).join(", ") || "无"}`
    : "";

  const userBrief = `原作资料摘要（仅供创作参考，不要机械照搬）：\n${loreMd.slice(0, 2800)}${telemetrySummary}\n\n请立即调用 write_file 自主创建 map/regions.ts 和 bible/story.ts。`;

  return runAgentLoop({
    role: "director",
    systemPrompt,
    userBrief,
    repo,
    compiled,
    requiredFiles: ["map/regions.ts", "bible/story.ts"],
    maxTurns: 4,
    sink,
  });
}

/* ───────── 2. 地形与剧情建造师（Builder & Writer）：实时生成区块地形与实体（零兜底） ───────── */

export async function generateChunkWithBuilder(
  cx: number,
  cy: number,
  repo: WorldRepo,
  compiled: CompiledWorld,
  sink: TraceSink,
  gameId = "th06",
  incidentName = "红雾异变",
  forceRegenerate = false,
): Promise<{ ok: boolean; chunk: ChunkData | null; compiled: CompiledWorld; commitId?: string; error?: string }> {
  const key = chunkKey(cx, cy);
  if (!forceRegenerate && compiled.chunks[key]) {
    return { ok: true, chunk: compiled.chunks[key], compiled, commitId: repo.head };
  }

  const targetFile = chunkPath(cx, cy);
  const regInfo = resolveRegionForChunk(cx, cy, compiled.regions);
  const regionObj = compiled.regions?.regions.find((r) => r.id === regInfo.id);
  const biome = BIOME_BY_ID[regInfo.biome];
  const seams = describeNeighborSeams(cx, cy, compiled);
  const tilesDoc = repo.readFile("sdk/tiles.md") ?? "";
  const loreMd = repo.readFile(`lore/games/${gameId}.md`) ?? "";
  const existingShrineSource = cx === 0 && cy === 0 ? repo.readFile(targetFile) ?? "" : "";

  const questStepsHere = (compiled.story?.questChain ?? []).filter(
    (q) => q.targetChunk[0] === cx && q.targetChunk[1] === cy,
  );
  const questRequirementText = questStepsHere.length > 0
    ? `\n【总导演指派的本区块剧情目标（请在 entities 中生成对应实体）】：\n` +
      questStepsHere.map((q) =>
        `- 实体 id="${q.targetEntityId}", name="${q.targetName}", 坐标约 [${q.targetTile[0]}, ${q.targetTile[1]}], completedIfFlag="${q.completeFlag}"\n` +
        `  内容：${q.title} —— ${q.description}\n` +
        `  该实体 dialogue 选项请设置 \`setFlag: "${q.completeFlag}"\`，并可按玩法需要触发 \`unlockMechanic\` / \`unlockPanel\`。`,
      ).join("\n")
    : `\n【自由创作】：你可以结合当前剧目《${compiled.story?.title ?? gameId}》与区域氛围，在 \`entities\` 中自主设计 0~2 个东方角色、事件或可交互物件（带对话、道具/线索奖励或新机制/面板解锁）。`;

  const isShrineOrigin = cx === 0 && cy === 0;
  emit(
    sink,
    "builder",
    `chunk (${cx},${cy})`,
    isShrineOrigin
      ? `正在固定起始神社 (0,0) 内布置开场 NPC/事件实体（保留预设地形建筑不变）…`
      : `开始由 Agent 实时生成区块 (${cx},${cy}) · 区域「${regionObj?.name ?? regInfo.id}」(${biome?.name ?? regInfo.biome})…`,
    "run",
  );

  const shrineProtectionRule = isShrineOrigin
    ? `\n⚠️【起始神社保护铁律（SEED_SCOPE.md）】：
你正在编辑固定开场区块 \`map/chunks/c_0_0.chunk.ts\`。
你**绝对不得修改**现有的 \`ground\`、\`overlay\` 和 \`structures\` 的任何一个字符或坐标！gsk check 会逐格比对，改动任何预设地形或建筑都会被拒绝。
你只允许保留原样 \`ground\`、\`overlay\`、\`structures\`，并在 \`entities\` 数组中添加 NPC、事件、道具及交互。
现有 \`map/chunks/c_0_0.chunk.ts\` 源码如下：\n\`\`\`ts\n${existingShrineSource}\n\`\`\`\n`
    : "";

  const systemPrompt = `你是《幻想乡生长》的地形与剧情建造师 Agent（Builder & Writer）。
你要在世界仓库中编写 \`${targetFile}\`（16×16 区块），定义地形、建筑与东方角色/事件实体（\`entities\`）。

${tilesDoc}
${shrineProtectionRule}
规则（违反会被 \`gsk check\` 拒绝）：
1. 非起始神社区块**严禁超平坦**：ground 必须混合至少 2~3 种地形（主地面 + 斑块 + 道路/水域/木桥 \`H\`），单一字符不得超过 235 格；overlay 与 structures 须有层次且不压深水/墙体。
2. **四邻接缝对齐**：仔细阅读四邻接缝状态，确保与已有邻居在接触边留出 ≥2 格对齐的可通行通道，且内部道路连通。
3. \`entities\` 格式：每个实体包含 \`id\`, \`kind\` ("npc"|"boss"|"clue"|"treasure"|"shrine_spot"), \`name\`, \`title\`, \`x\` (2..13), \`y\` (2..13), \`marker\` ("!"|"?"|"✦"|"⚔"|"⛩"), \`appearance\` ({ hair, outfit, accent, hat }), \`completedIfFlag\`, \`afterDialogue\`, \`dialogue\` 数组（含 \`speaker\`, \`title\`, \`text\`, \`choices\`）。
4. 直接调用 \`write_file\` 写入 \`${targetFile}\`。`;

  const userBrief = `目标区块坐标：(${cx}, ${cy})
所属区域：${regionObj?.name ?? regInfo.id}（biome: "${regInfo.biome}" —— ${biome?.description ?? ""}，区域作用：${regionObj?.description ?? ""}）
当前作品与异变：《${compiled.story?.title ?? gameId}》（${incidentName}）
原作设定参考：${loreMd.slice(0, 900)}
${seams}
${questRequirementText}

请立即调用 \`write_file\` 编写 \`${targetFile}\`。`;

  const res = await runAgentLoop({
    role: "builder",
    systemPrompt,
    userBrief,
    repo,
    compiled,
    targetCheckPath: targetFile,
    maxTurns: 3,
    sink,
  });

  if (res.ok && res.compiled.chunks[key]) {
    const ch = res.compiled.chunks[key];
    ch.origin = "agent";
    return { ok: true, chunk: ch, compiled: res.compiled, commitId: res.commitId };
  }

  return {
    ok: false,
    chunk: null,
    compiled,
    error: res.error ?? `区块 (${cx},${cy}) 未能由 Agent 生成`,
  };
}

/* ───────── 3. 规则工匠与界面画师（Rulesmith & Interface）：实时生成机制与 UI 面板（零兜底） ───────── */

export async function generateGrowthWithRulesmithAndInterface(opts: {
  mechanicId?: string;
  panelId?: string;
  contextHint?: string;
  gameId: string;
  incidentName: string;
  repo: WorldRepo;
  compiled: CompiledWorld;
  sink: TraceSink;
}): Promise<{
  ok: boolean;
  compiled: CompiledWorld;
  commitId?: string;
  mechanic?: MechanicDef;
  panel?: UIPanelDef;
  error?: string;
}> {
  const { mechanicId, panelId, gameId, incidentName, repo, sink } = opts;
  let compiled = opts.compiled;
  const loreMd = repo.readFile(`lore/games/${gameId}.md`) ?? "";
  let anySucceeded = false;
  let lastError: string | undefined;

  if (mechanicId) {
    const targetMechFile = `mechanics/${mechanicId}.ts`;
    emit(sink, "rulesmith", `mechanic:${mechanicId}`, `规则工匠 Agent 正在编写规则模块 ${targetMechFile}…`, "run");

    const sysMech = `你是《幻想乡生长》的规则工匠 Agent（Rulesmith）。
玩家在探索《${gameId}》（${incidentName}）的过程中触发了规则增长，请你现场编写可执行规则模块 \`${targetMechFile}\`。

直接调用 \`write_file\` 写入 \`${targetMechFile}\`：
\`\`\`ts
import { defineMechanic } from "../sdk";
export default defineMechanic({
  id: "${mechanicId}",
  title: "机制名称",
  incident: "${incidentName}",
  description: "机制说明",
  elementalRule: "特殊法则说明（可选）",
  gauges: [{ id: "gauge_1", label: "状态槽名称", min: 0, max: 100, initial: 45, unit: "%", color: "#58c496" }],
  actions: [{
    id: "act_1", name: "可执行动作名称", desc: "动作效果描述",
    gaugeDelta: { gauge_1: 20 },
    giveItem: { id: "item_${mechanicId}_1", name: "道具名", kind: "charm", element: "灵", power: 40, desc: "描述" },
    logMessage: "执行后的反馈文本"
  }],
  origin: "agent"
});
\`\`\`
Auto-check 显示 \`✔ gsk check: 0 errors\` 即完成。`;

    const briefMech = `当前剧目：${gameId}（${incidentName}）\n触发上下文：${opts.contextHint ?? `解锁机制 ${mechanicId}`}\n原作设定参考：\n${loreMd.slice(0, 1200)}\n请立即调用 write_file 编写 ${targetMechFile}。`;

    const mechRes = await runAgentLoop({
      role: "rulesmith",
      systemPrompt: sysMech,
      userBrief: briefMech,
      repo,
      compiled,
      targetCheckPath: targetMechFile,
      maxTurns: 3,
      sink,
    });

    if (mechRes.ok) {
      compiled = mechRes.compiled;
      anySucceeded = true;
    } else {
      lastError = mechRes.error;
    }
  }

  if (panelId) {
    const targetUIFile = `ui/${panelId}.ui.ts`;
    const linkedMechId = mechanicId ?? panelId;
    emit(sink, "interface", `ui:${panelId}`, `界面画师 Agent 正在编写动态 UI 面板 ${targetUIFile}…`, "run");

    const sysUI = `你是《幻想乡生长》的界面画师 Agent（Interface Designer）。
玩家触发了交互增长，请你现场编写一个新的游戏内交互面板 \`${targetUIFile}\`。

直接调用 \`write_file\` 写入 \`${targetUIFile}\`：
\`\`\`ts
import { defineUI } from "../sdk";
export default defineUI({
  id: "${panelId}",
  buttonLabel: "面板按钮文字",
  shortcutKey: "g",
  title: "面板标题",
  subtitle: "副标题说明",
  mechanicId: "${linkedMechId}",
  sections: [
    { kind: "banner", title: "标题", text: "说明文字" },
    { kind: "gauges", title: "状态监测" },
    { kind: "mechanic_actions", title: "可执行动作", mechanicId: "${linkedMechId}" },
    { kind: "lore_cards", title: "资料卡片", cards: [{ heading: "...", body: "...", badge: "..." }] },
    { kind: "inventory", title: "持有物品", filterKind: "all" },
    { kind: "clues", title: "调查线索" },
    { kind: "quest_radar", title: "目标追踪" }
  ],
  origin: "agent"
});
\`\`\`
sections 的 kind 可从 "banner" | "gauges" | "mechanic_actions" | "lore_cards" | "inventory" | "clues" | "quest_radar" 中组合。
Auto-check 显示 \`✔ gsk check: 0 errors\` 即完成。`;

    const briefUI = `当前剧目：${gameId}（${incidentName}）\n关联规则模块：${linkedMechId}\n触发上下文：${opts.contextHint ?? `挂载面板 ${panelId}`}\n请立即调用 write_file 编写 ${targetUIFile}。`;

    const uiRes = await runAgentLoop({
      role: "interface",
      systemPrompt: sysUI,
      userBrief: briefUI,
      repo,
      compiled,
      targetCheckPath: targetUIFile,
      maxTurns: 3,
      sink,
    });

    if (uiRes.ok) {
      compiled = uiRes.compiled;
      anySucceeded = true;
    } else {
      lastError = uiRes.error;
    }
  }

  return {
    ok: anySucceeded,
    compiled,
    commitId: anySucceeded ? repo.head : undefined,
    mechanic: mechanicId ? compiled.mechanics?.[mechanicId] : undefined,
    panel: panelId ? compiled.panels?.[panelId] : undefined,
    error: anySucceeded ? undefined : (lastError ?? "Agent 未能生成规则或界面"),
  };
}
