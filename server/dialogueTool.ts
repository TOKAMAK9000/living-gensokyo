/**
 * `gsk_wire_dialogue` 工具内核：
 * 帮 Agent 在编写对话时自动完成跨系统接线——
 * 1. 把对话选项中的“角色离场 / 前往某地 / 关联新线索任务 / 优先预热某区域”自动编译为规范的 `WorldEffect[]` 与 `disappearIfFlag`；
 * 2. 校验 `targetRegion` / `targetChunk` 是否合法、核查该目标区块是否已生成，并自动把未生成目的地加入优先预热路径；
 * 3. 检查对话图可达性（`nextNode` 越界、孤立不可达节点），返回可直接嵌入 `defineChunk` 的规范 TypeScript 片段与诊断报告。
 */

import { CompiledWorld } from "./compiler";
import { WorldRuntimeState, computeSteppingStones, resolveDestinationChunk } from "./worldRuntime";
import { DialogueChoice, DialogueNode, Dir, QuestStep, WorldEffect, chunkKey } from "../shared/world/types";
import { resolveDialogueNodeIndex, resolveNextDialogueNodeIndex } from "../shared/world/questLink";

export interface WireLeadInput {
  id: string;
  title: string;
  track?: "main" | "side" | "rumor";
  group?: string;
  description: string;
  hint: string;
  targetRegion?: string;
  targetChunk?: [number, number];
  targetTile?: [number, number];
  targetEntityId?: string;
  targetName: string;
  completeFlag: string;
  unlockIfFlag?: string;
}

export interface WireDialogueChoiceInput extends DialogueChoice {
  entityLeaves?: boolean | { message?: string; direction?: Dir };
  npcGoesTo?: {
    actorId?: string;
    name?: string;
    targetRegion?: string;
    targetChunk?: [number, number];
    arrivalNote: string;
  };
  createLead?: WireLeadInput;
  prioritizeDestination?: {
    regionId?: string;
    chunk?: [number, number];
    reason?: string;
  };
}

export interface WireDialogueNodeInput {
  id?: string;
  speaker: string;
  title?: string;
  text: string;
  setFlag?: string;
  giveItem?: import("../shared/world/types").ItemDef;
  addClue?: import("../shared/world/types").ClueDef;
  effects?: WorldEffect[];
  choices?: WireDialogueChoiceInput[];
  nextNode?: number | string | null;
}

export interface WireDialogueInput {
  cx: number;
  cy: number;
  entityId: string;
  entityName?: string;
  actorId?: string;
  dialogue: WireDialogueNodeInput[];
  disappearIfFlag?: string;
  appearIfFlag?: string;
  afterDialogue?: string;
}

export interface WireDialogueResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  mapChecks: string[];
  disappearIfFlag?: string;
  appearIfFlag?: string;
  afterDialogue?: string;
  dialogue: DialogueNode[];
  tsSnippet: string;
}

export function wireDialogueForAgent(
  input: WireDialogueInput,
  compiled: CompiledWorld,
  runtime?: WorldRuntimeState,
  inFlightKeys: Set<string> = new Set(),
  onPrioritize?: () => void,
): WireDialogueResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const mapChecks: string[] = [];
  let inferredDisappearFlag = input.disappearIfFlag;

  if (!Array.isArray(input.dialogue) || input.dialogue.length === 0) {
    errors.push("dialogue 必须是非空数组");
    return {
      ok: false,
      errors,
      warnings,
      mapChecks,
      dialogue: [],
      tsSnippet: "",
    };
  }

  const formatGeneratedChunksList = (): string => {
    const entries = Object.values(compiled.chunks)
      .sort((a, b) => (Math.abs(a.cx) + Math.abs(a.cy)) - (Math.abs(b.cx) + Math.abs(b.cy)))
      .slice(0, 16)
      .map((c) => `(${c.cx},${c.cy})${c.title ? `「${c.title}」` : ""}`);
    return entries.length > 0 ? entries.join("、") : "暂无已生成区块";
  };

  const checkAndPrioritize = (
    label: string,
    opts: { regionId?: string; chunk?: [number, number] },
    priority: number,
    source: "quest" | "npc_move" | "dialogue",
    requireGeneratedForConcreteChunk: boolean,
  ): { chunk: [number, number] | null; exists: boolean } => {
    const hasConcreteChunk = Array.isArray(opts.chunk) && opts.chunk.length === 2;
    const validRegionIds = new Set((compiled.regions?.regions ?? []).map((r) => r.id));
    if (opts.regionId && validRegionIds.size > 0 && !validRegionIds.has(opts.regionId)) {
      const validIds = (compiled.regions?.regions ?? []).map((r) => `${r.id}(${r.name})`).join("、");
      const msg = `${label} 引用了不存在的区域 regionId="${opts.regionId}"（当前可用区域：${validIds}）`;
      if (requireGeneratedForConcreteChunk) errors.push(msg);
      else warnings.push(msg);
      return { chunk: opts.chunk ?? null, exists: false };
    }
    const resolved = resolveDestinationChunk(compiled.regions, opts);
    if (!resolved) {
      const validIds = (compiled.regions?.regions ?? []).map((r) => `${r.id}(${r.name})`).join("、") || "尚无区域规划";
      const msg = `${label} 无法解析目的地（regionId=${opts.regionId ?? "无"}）；当前可用区域：${validIds}`;
      if (requireGeneratedForConcreteChunk) errors.push(msg);
      else warnings.push(msg);
      return { chunk: opts.chunk ?? null, exists: false };
    }
    const [tcx, tcy] = resolved.chunk;
    const k = chunkKey(tcx, tcy);
    const exists = Boolean(compiled.chunks[k]);
    const manhattan = Math.abs(tcx - input.cx) + Math.abs(tcy - input.cy);
    const stones = computeSteppingStones(input.cx, input.cy, tcx, tcy, Math.max(8, manhattan));
    const ungeneratedStones = stones.filter(([sx, sy]) => !compiled.chunks[chunkKey(sx, sy)]);
    if (exists) {
      const existingChunk = compiled.chunks[k];
      mapChecks.push(`✔ ${label} → (${tcx},${tcy})${resolved.regionName ? `「${resolved.regionName}」` : ""} 已生成（现有实体：${existingChunk.entities.map((e) => e.name).join("、") || "无"}）`);
    } else {
      if (runtime) {
        runtime.addPriorityDestination(compiled, {
          regionId: resolved.regionId,
          chunk: resolved.chunk,
          reason: label,
          priority,
          source,
        });
        onPrioritize?.();
      }
      if (inFlightKeys.has(k)) {
        mapChecks.push(`⏳ ${label} → (${tcx},${tcy})${resolved.regionName ? `「${resolved.regionName}」` : ""} 正在后台生成中`);
      } else {
        mapChecks.push(
          `⚡ ${label} → (${tcx},${tcy})${resolved.regionName ? `「${resolved.regionName}」` : ""} 尚未生成（距此 ${manhattan} 格，沿途有 ${ungeneratedStones.length} 块待生），已加入优先并发预热路径：${stones.slice(0, 6).map(([x, y]) => `(${x},${y})`).join(" → ") || `(${tcx},${tcy})`}`,
        );
      }
      if (requireGeneratedForConcreteChunk && hasConcreteChunk) {
        errors.push(
          `${label} 指向了尚未生成的区块 (${tcx},${tcy})${resolved.regionName ? `「${resolved.regionName}」` : ""}！禁止在对话中把 NPC 下一步去向或任务的具体坐标 targetChunk 指向未生成区块（已将该方向加入后台预热队列）。当前已生成区块：${formatGeneratedChunksList()}。请二选一：(1) 改指向上述已生成区块之一；(2) 省略 targetChunk 仅填有效的 targetRegion（区域级指引）。`,
        );
      } else if (ungeneratedStones.length > 3) {
        warnings.push(
          `${label} 指向的 (${tcx},${tcy})${resolved.regionName ? `「${resolved.regionName}」` : ""} 距离当前区块 (${input.cx},${input.cy}) 有 ${ungeneratedStones.length} 块尚未生成的地图！玩家现在立刻动身大概率会撞上大片未生成边界。建议把玩家马上要去的第一站区域或落脚点设在距此 1～3 格的近处区块（例如 ${stones.slice(0, 2).map(([x, y]) => `(${x},${y})`).join(" 或 ")}），让目的地能迅速落地可达。`,
        );
      }
    }
    return { chunk: resolved.chunk, exists };
  };

  const normalizedDialogue: DialogueNode[] = input.dialogue.map((node, ni) => {
    const outChoices: DialogueChoice[] | undefined = Array.isArray(node.choices)
      ? node.choices.map((ch, ci) => {
          const effects: WorldEffect[] = Array.isArray(ch.effects) ? [...ch.effects] : [];
          let setFlag = ch.setFlag;

          // 1) entityLeaves / npcGoesTo 自动接线离场标记与迁移效果
          if (ch.npcGoesTo) {
            if (!setFlag) setFlag = `flag_${input.entityId}_relocated`;
            if (!inferredDisappearFlag) inferredDisappearFlag = setFlag;
            const destRes = checkAndPrioritize(
              `NPC「${ch.npcGoesTo.name ?? input.entityName ?? input.entityId}」前往`,
              { regionId: ch.npcGoesTo.targetRegion, chunk: ch.npcGoesTo.targetChunk },
              90,
              "npc_move",
              true,
            );
            const includeChunk = Boolean(ch.npcGoesTo.targetChunk || (destRes.exists && destRes.chunk));
            effects.push({
              type: "move_npc",
              actorId: ch.npcGoesTo.actorId ?? input.actorId ?? input.entityId,
              entityId: input.entityId,
              name: ch.npcGoesTo.name ?? input.entityName ?? node.speaker,
              ...(ch.npcGoesTo.targetRegion ? { targetRegion: ch.npcGoesTo.targetRegion } : {}),
              ...(includeChunk && destRes.chunk ? { targetChunk: destRes.chunk } : {}),
              arrivalNote: ch.npcGoesTo.arrivalNote,
            });
          } else if (ch.entityLeaves) {
            if (!setFlag) setFlag = `flag_${input.entityId}_left`;
            if (!inferredDisappearFlag) inferredDisappearFlag = setFlag;
            const leaveOpts = typeof ch.entityLeaves === "object" ? ch.entityLeaves : {};
            effects.push({
              type: "entity_leave",
              entityId: input.entityId,
              ...(leaveOpts.message ? { message: leaveOpts.message } : {}),
              ...(leaveOpts.direction ? { direction: leaveOpts.direction } : {}),
            });
          }

          // 2) createLead 自动接线动态线索/任务（免冲突且不剧透）
          if (ch.createLead) {
            const lead = ch.createLead;
            if (!setFlag) setFlag = `flag_lead_${lead.id}`;
            const destRes = checkAndPrioritize(
              `线索「${lead.title}」`,
              { regionId: lead.targetRegion, chunk: lead.targetChunk },
              (lead.track ?? "main") === "main" ? 92 : 74,
              "quest",
              true,
            );
            const includeChunk = Boolean(lead.targetChunk || (destRes.exists && destRes.chunk) || !lead.targetRegion);
            const questObj: Omit<QuestStep, "chapterIndex" | "targetChunk"> & { chapterIndex?: number; targetChunk?: [number, number] } = {
              id: lead.id,
              chapterIndex: 0,
              track: lead.track ?? "side",
              ...(lead.group ? { group: lead.group } : {}),
              unlockIfFlag: lead.unlockIfFlag ?? setFlag,
              title: lead.title,
              description: lead.description,
              ...(lead.targetRegion ? { targetRegion: lead.targetRegion } : {}),
              ...(includeChunk ? { targetChunk: destRes.chunk ?? lead.targetChunk ?? [input.cx, input.cy] } : {}),
              ...(lead.targetTile ? { targetTile: lead.targetTile } : {}),
              ...(lead.targetEntityId ? { targetEntityId: lead.targetEntityId } : {}),
              targetName: lead.targetName,
              completeFlag: lead.completeFlag,
              hint: lead.hint,
            };
            effects.push({ type: "activate_quest", quest: questObj });
          }

          // 3) prioritizeDestination 仅预热不塞任务标记（适合传闻/风物提示）
          if (ch.prioritizeDestination) {
            const pd = ch.prioritizeDestination;
            const destRes = checkAndPrioritize(
              pd.reason || `对话节点 ${ni} 选项 ${ci} 提及的目的地`,
              { regionId: pd.regionId, chunk: pd.chunk },
              80,
              "dialogue",
              false,
            );
            effects.push({
              type: "prioritize_destination",
              ...(pd.regionId ? { regionId: pd.regionId } : {}),
              ...(destRes.chunk ? { chunk: destRes.chunk } : {}),
              ...(pd.reason ? { reason: pd.reason } : {}),
            });
          }

          // 也核查直接写在 effects 里的目的地（具体 targetChunk 必须已生成，纯 targetRegion 允许区域级预热）
          for (const ef of ch.effects ?? []) {
            if (ef.type === "move_npc") {
              checkAndPrioritize(`NPC「${ef.name}」前往`, { regionId: ef.targetRegion, chunk: ef.targetChunk }, 90, "npc_move", true);
            } else if (ef.type === "activate_quest") {
              if (ef.quest) {
                checkAndPrioritize(
                  `任务「${ef.quest.title ?? ef.quest.id}」`,
                  { regionId: ef.quest.targetRegion, chunk: ef.quest.targetChunk },
                  (ef.quest.track ?? "main") === "main" ? 92 : 74,
                  "quest",
                  true,
                );
              } else if (ef.questId) {
                const storyQuest = compiled.story?.questChain?.find((q) => q.id === ef.questId);
                if (storyQuest) {
                  checkAndPrioritize(
                    `任务「${storyQuest.title}」`,
                    { regionId: storyQuest.targetRegion, chunk: storyQuest.targetRegion ? undefined : storyQuest.targetChunk },
                    (storyQuest.track ?? "main") === "main" ? 92 : 74,
                    "quest",
                    true,
                  );
                }
              }
            } else if (ef.type === "prioritize_destination") {
              checkAndPrioritize(ef.reason || "对话指向目的地", { regionId: ef.regionId, chunk: ef.chunk }, 80, "dialogue", false);
            }
          }

          const clean: DialogueChoice = {
            label: ch.label,
            ...(ch.requireFlag ? { requireFlag: ch.requireFlag } : {}),
            ...(ch.requireItem ? { requireItem: ch.requireItem } : {}),
            ...(ch.nextNode !== undefined ? { nextNode: ch.nextNode } : {}),
            ...(ch.reply ? { reply: ch.reply } : {}),
            ...(ch.giveItem ? { giveItem: ch.giveItem } : {}),
            ...(ch.addClue ? { addClue: ch.addClue } : {}),
            ...(setFlag ? { setFlag } : {}),
            ...(ch.unlockMechanic ? { unlockMechanic: ch.unlockMechanic } : {}),
            ...(ch.unlockPanel ? { unlockPanel: ch.unlockPanel } : {}),
            ...(ch.advanceQuest ? { advanceQuest: ch.advanceQuest } : {}),
            ...(ch.heal ? { heal: ch.heal } : {}),
            ...(effects.length > 0 ? { effects } : {}),
          };
          return clean;
        })
      : undefined;

    for (const ef of node.effects ?? []) {
      if (ef.type === "move_npc") {
        checkAndPrioritize(`NPC「${ef.name}」前往`, { regionId: ef.targetRegion, chunk: ef.targetChunk }, 90, "npc_move", true);
      } else if (ef.type === "activate_quest" && ef.quest) {
        checkAndPrioritize(
          `任务「${ef.quest.title ?? ef.quest.id}」`,
          { regionId: ef.quest.targetRegion, chunk: ef.quest.targetChunk },
          (ef.quest.track ?? "main") === "main" ? 92 : 74,
          "quest",
          true,
        );
      } else if (ef.type === "prioritize_destination") {
        checkAndPrioritize(ef.reason || "对话指向目的地", { regionId: ef.regionId, chunk: ef.chunk }, 80, "dialogue", false);
      }
    }

    return {
      ...(node.id ? { id: node.id } : {}),
      speaker: node.speaker,
      ...(node.title ? { title: node.title } : {}),
      text: node.text,
      ...(node.setFlag ? { setFlag: node.setFlag } : {}),
      ...(node.giveItem ? { giveItem: node.giveItem } : {}),
      ...(node.addClue ? { addClue: node.addClue } : {}),
      ...(Array.isArray(node.effects) && node.effects.length > 0 ? { effects: node.effects } : {}),
      ...(outChoices && outChoices.length > 0 ? { choices: outChoices } : {}),
      ...(node.nextNode !== undefined ? { nextNode: node.nextNode } : {}),
    };
  });

  // 校验 disappearIfFlag 是否已经被设为 true（防止新生成的重逢 NPC 一出场就隐身！）
  if (inferredDisappearFlag && runtime?.player.flags.includes(inferredDisappearFlag)) {
    errors.push(
      `disappearIfFlag="${inferredDisappearFlag}" 在当前世界已经是 true，这样实体「${input.entityName ?? input.entityId}」一生成就会立即隐身！请换一个本幕专属的新 flag（如 "flag_${input.entityId}_left"）`,
    );
  }

  // 对话图可达性校验（支持数字下标、语义化 node.id、node.nextNode 显式合流/结束与防兄弟分支穿透）+ 伪分支提醒
  const visited = new Set<number>([0]);
  const q: number[] = [0];
  while (q.length > 0) {
    const idx = q.shift()!;
    const nd = normalizedDialogue[idx];
    if (!nd) continue;
    const chs = nd.choices ?? [];
    if (chs.length === 0) {
      if (nd.nextNode !== undefined && nd.nextNode !== null) {
        const low = typeof nd.nextNode === "string" ? nd.nextNode.trim().toLowerCase() : "";
        if (low !== "end" && low !== "__end__") {
          const explicitIdx = resolveDialogueNodeIndex(normalizedDialogue, nd.nextNode);
          if (explicitIdx < 0) {
            const validIds = normalizedDialogue.map((d, di) => (d.id ? `${di}/"${d.id}"` : String(di))).join(", ");
            errors.push(`dialogue[${idx}].nextNode=${JSON.stringify(nd.nextNode)} 无效（可用节点：${validIds}，结束对话请填 null 或 "end"）`);
          }
        }
      }
      const nextAuto = resolveNextDialogueNodeIndex(normalizedDialogue, idx);
      if (nextAuto >= 0 && !visited.has(nextAuto)) {
        visited.add(nextAuto);
        q.push(nextAuto);
      }
      continue;
    }
    const resolvedTargets = new Set<number>();
    let sameTargetWithoutDiff = 0;
    for (let ci = 0; ci < chs.length; ci++) {
      const ch = chs[ci];
      const nxt = ch.nextNode;
      if (nxt !== undefined && nxt !== null) {
        const lowNxt = typeof nxt === "string" ? nxt.trim().toLowerCase() : "";
        if (lowNxt !== "end" && lowNxt !== "__end__") {
          const resolvedIdx = resolveDialogueNodeIndex(normalizedDialogue, nxt);
          if (resolvedIdx < 0) {
            const validIds = normalizedDialogue.map((d, di) => (d.id ? `${di}/"${d.id}"` : String(di))).join(", ");
            errors.push(`dialogue[${idx}].choices[${ci}].nextNode=${JSON.stringify(nxt)} 无效（可用节点：${validIds}，结束对话请省略或填 null / "end"）`);
          } else {
            resolvedTargets.add(resolvedIdx);
            if (!ch.reply && !ch.setFlag && !ch.giveItem && !ch.addClue && !(ch.effects?.length)) {
              sameTargetWithoutDiff++;
            }
            if (ch.reply && normalizedDialogue[resolvedIdx]?.text) {
              const normR = ch.reply.trim().replace(/^[「『"“']+|["”'」』。！!？?…\s]+$/g, "");
              const normN = normalizedDialogue[resolvedIdx].text.trim().replace(/^[「『"“']+/g, "");
              if (normR.length >= 4 && normN.startsWith(normR)) {
                warnings.push(
                  `dialogue[${idx}].choices[${ci}].reply 与目标节点 "${normalizedDialogue[resolvedIdx].id ?? resolvedIdx}" 的开头台词重复，建议省略冗余 reply 或写不同承接语，避免角色把同一句话说两遍。`,
                );
              }
            }
            if (!visited.has(resolvedIdx)) {
              visited.add(resolvedIdx);
              q.push(resolvedIdx);
            }
          }
        }
      }
    }
    if (chs.length >= 2 && resolvedTargets.size === 1 && sameTargetWithoutDiff >= 2) {
      warnings.push(
        `dialogue[${idx}] 的 ${chs.length} 个选项全都跳往同一节点且缺乏差异化 reply/分支，玩家会觉得选什么都没反应——建议用语义化 node.id 写出真分支、为各选项补写专属 reply，或若此处本就无抉择则省略 choices 直接顺延。`,
      );
    }
  }
  const unreachable: number[] = [];
  for (let i = 0; i < normalizedDialogue.length; i++) {
    if (!visited.has(i)) unreachable.push(i);
  }
  if (unreachable.length > 0) {
    warnings.push(`存在无法到达的对话节点：[${unreachable.join(", ")}]，请检查 nextNode`);
  }

  const snippetLines: string[] = [];
  if (input.actorId) snippetLines.push(`actorId: ${JSON.stringify(input.actorId)},`);
  if (input.appearIfFlag) snippetLines.push(`appearIfFlag: ${JSON.stringify(input.appearIfFlag)},`);
  if (inferredDisappearFlag) snippetLines.push(`disappearIfFlag: ${JSON.stringify(inferredDisappearFlag)},`);
  if (input.afterDialogue) snippetLines.push(`afterDialogue: ${JSON.stringify(input.afterDialogue)},`);
  snippetLines.push(`dialogue: ${JSON.stringify(normalizedDialogue, null, 2)},`);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    mapChecks,
    disappearIfFlag: inferredDisappearFlag,
    appearIfFlag: input.appearIfFlag,
    afterDialogue: input.afterDialogue,
    dialogue: normalizedDialogue,
    tsSnippet: snippetLines.join("\n"),
  };
}

export function formatWireDialogueReport(res: WireDialogueResult): string {
  const parts: string[] = [];
  if (res.errors.length) {
    parts.push("✘ 对话接线错误：\n" + res.errors.map((e) => `- ${e}`).join("\n"));
  } else {
    parts.push("✔ 对话图与事件链校验通过");
  }
  if (res.warnings.length) {
    parts.push("⚠ 注意：\n" + res.warnings.map((w) => `- ${w}`).join("\n"));
  }
  if (res.mapChecks.length) {
    parts.push("【目的地地图状态与优先预热】\n" + res.mapChecks.join("\n"));
  }
  if (res.ok) {
    parts.push("【可直接写入实体的规范片段】\n```ts\n" + res.tsSnippet + "\n```");
  }
  return parts.join("\n\n");
}
