/**
 * 预置且可覆写的任务追踪器与幻想乡手账（QuestTracker & Gensokyo Journal）。
 *
 * 遵循 seed/SEED_SCOPE.md：
 * - 仅承接 Director / Rulesmith / Interface Agent 写入的动态数据，不预置任何剧情或任务内容。
 * - 若 Director 尚未写入规划且无机制/覆写，安静不渲染空壳，不弹等待焦虑提示。
 * - 若 Agent 通过 `ui/*.ui.ts` 声明 `overrideSlot: "quests"`，优先展示 Agent 覆写内容。
 * - 自动列出所有 Rulesmith 已编译的 `compiledMechanics`，支持直接查看进度条与执行动作。
 */

import { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  CHUNK_SIZE, ChunkData, ClueDef, CustomAssetDef, ItemDef, MechanicActionDef, MechanicDef,
  QuestStep, RegionsData, StoryData, UIPanelDef, UIPanelSection,
} from "../../shared/world/types";
import { isTilePassableInChunk } from "../../shared/world/validator";
import { isQuestTargetNavigable, resolveQuestTarget } from "../../shared/world/questLink";
import type { DialogueTurn } from "./DialogueBox";

export type JournalTab = "story" | "override" | "mechanics" | "clues" | "inventory" | "dialogue";

export const UNTRACKED_QUEST_ID = "__untracked__";

export type QuestStepWithProvenance = QuestStep & {
  sourceNpcId?: string;
  sourceNpcName?: string;
  discoveredVia?: "npc_dialogue" | "rendezvous";
};

export interface QuestProvenanceInfo {
  sourceNpcId?: string;
  sourceNpcName?: string;
  discoveredVia?: "npc_dialogue" | "rendezvous";
}

/** R4-3：将运行态记录的委托人来源信息（sourceNpcId / sourceNpcName / discoveredVia）合并到任务列表上 */
export function applyQuestProvenance(
  steps: QuestStepWithProvenance[],
  provenance?: Record<string, QuestProvenanceInfo>,
): QuestStepWithProvenance[] {
  if (!provenance) return steps;
  return steps.map((step) => {
    const prov = provenance[step.id];
    if (!prov) return step;
    return {
      ...step,
      sourceNpcId: prov.sourceNpcId ?? step.sourceNpcId,
      sourceNpcName: prov.sourceNpcName ?? step.sourceNpcName,
      discoveredVia: prov.discoveredVia ?? step.discoveredVia,
    };
  });
}

const TRACK_META: Record<"main" | "side" | "rumor", { label: string; short: string; color: string }> = {
  main: { label: "主线", short: "主", color: "var(--gold)" },
  side: { label: "支线", short: "支", color: "#7ee8fa" },
  rumor: { label: "传闻", short: "闻", color: "#d7a6ff" },
};

export function isRendezvousQuest(step: QuestStepWithProvenance): boolean {
  return step.group === "人物约定" || step.discoveredVia === "rendezvous" || step.id.startsWith("rendezvous_");
}

export function formatQuestCategoryLabel(step: QuestStepWithProvenance): string {
  if (isRendezvousQuest(step)) return "人物约定";
  return TRACK_META[step.track ?? "main"].label;
}

/**
 * 判断任务步骤是否已对玩家显现（BotW 式 NPC 对话发现机制 B-1 / B-2）：
 * - 当传入 `discoveredQuestIds` 时：严格仅展示已通过 NPC 对话（`activate_quest` / `move_npc`）
 *   发现的任务或人物约定，确保开局（即使 Director 已写入 story.questChain）严格为 0 任务。
 * - 当未传 `discoveredQuestIds` 时（兼容旧单测）：沿用渐进解锁规则。
 */
export function partitionVisibleQuests(
  steps: QuestStepWithProvenance[],
  flags: Record<string, boolean>,
  discoveredQuestIds?: ReadonlySet<string> | readonly string[],
): { active: QuestStepWithProvenance[]; completed: QuestStepWithProvenance[] } {
  const completed: QuestStepWithProvenance[] = [];
  const active: QuestStepWithProvenance[] = [];
  const hasDiscoveryFilter = discoveredQuestIds !== undefined;
  const discoveredSet = hasDiscoveryFilter
    ? (discoveredQuestIds instanceof Set ? discoveredQuestIds : new Set(discoveredQuestIds))
    : null;
  let sawOpenUnconditionalMain = false;

  for (const step of steps) {
    if (discoveredSet) {
      // R2-1：严格仅认运行态 discoveredQuestIds，绝不信任静态写在 story.questChain 上的 discoveredVia
      if (!discoveredSet.has(step.id)) continue;
    }

    const done = Boolean(flags[step.completeFlag]);
    if (done) {
      completed.push(step);
      continue;
    }

    if (!discoveredSet) {
      if (step.unlockIfFlag && !flags[step.unlockIfFlag]) continue;
      if (step.unlockIfAnyFlag && step.unlockIfAnyFlag.length > 0 && !step.unlockIfAnyFlag.some((f) => Boolean(flags[f]))) {
        continue;
      }
      const track = step.track ?? "main";
      const hasExplicitUnlock = Boolean(step.unlockIfFlag || (step.unlockIfAnyFlag && step.unlockIfAnyFlag.length > 0));
      if (track === "main" && !hasExplicitUnlock) {
        if (sawOpenUnconditionalMain) continue;
        sawOpenUnconditionalMain = true;
      }
    }
    active.push(step);
  }
  return { active, completed };
}

/**
 * HUD 追踪目标选择：玩家置顶 > 已生成的主线 > 生成中的主线 > 其他已生成任务。
 * 主线目标区块尚未生成时依然追踪它（箭头指向最近的已生成前沿），避免「主线断档、不知道玩什么」。
 */
export function pickHudQuestStep(
  navigable: QuestStepWithProvenance[],
  pendingMain: QuestStepWithProvenance[],
  pinnedId: string | null,
): QuestStepWithProvenance | null {
  if (pinnedId === UNTRACKED_QUEST_ID) return null;
  const isMain = (s: QuestStepWithProvenance) => (s.track ?? "main") === "main" && !isRendezvousQuest(s);
  if (pinnedId) {
    const pinned = navigable.find((s) => s.id === pinnedId) ?? pendingMain.find((s) => s.id === pinnedId);
    if (pinned) return pinned;
  }
  return navigable.find(isMain) ?? pendingMain[0] ?? navigable[0] ?? null;
}

export function pickTrackedQuestStep(
  steps: QuestStepWithProvenance[],
  flags: Record<string, boolean>,
  pinnedId: string | null,
  discoveredQuestIds?: ReadonlySet<string> | readonly string[],
): QuestStepWithProvenance | null {
  if (pinnedId === UNTRACKED_QUEST_ID) return null;
  const { active } = partitionVisibleQuests(steps, flags, discoveredQuestIds);
  if (active.length === 0) return null;
  if (pinnedId) {
    const found = active.find((s) => s.id === pinnedId);
    if (found) return found;
  }
  return active.find((s) => (s.track ?? "main") === "main" && !isRendezvousQuest(s)) ?? active[0];
}

/**
 * 当目标区块尚未生成时，从已加载区块中选取离目标曼哈顿距离最近、且朝向目标一侧确实存在可通行边缘地块的区块，
 * 返回该真实出口边缘的中位数可通行地块中心 `{ wx, wy }`，避免盲目指向墙体或悬崖。
 * 优先主位移轴朝向边，其次另一朝向目标的开放边；若全被阻挡则退回最近已加载区块中心。
 */
export function computeFrontierGuidePoint(
  targetChunk: [number, number],
  chunks: Record<string, ChunkData>,
  customAssets?: Record<string, CustomAssetDef>,
): { wx: number; wy: number } | null {
  const loaded = Object.values(chunks);
  if (loaded.length === 0) return null;

  const [tcx, tcy] = targetChunk;

  const collectPassableBorderPoints = (
    ch: ChunkData,
    axis: "n" | "s" | "w" | "e",
  ): { wx: number; wy: number }[] => {
    const pts: { wx: number; wy: number }[] = [];
    if (axis === "n" || axis === "s") {
      const ly = axis === "n" ? 0 : CHUNK_SIZE - 1;
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        if (isTilePassableInChunk(ch, lx, ly, customAssets)) {
          pts.push({
            wx: (ch.cx * CHUNK_SIZE + lx + 0.5) * 16,
            wy: (ch.cy * CHUNK_SIZE + ly + 0.5) * 16,
          });
        }
      }
    } else {
      const lx = axis === "w" ? 0 : CHUNK_SIZE - 1;
      for (let ly = 0; ly < CHUNK_SIZE; ly++) {
        if (isTilePassableInChunk(ch, lx, ly, customAssets)) {
          pts.push({
            wx: (ch.cx * CHUNK_SIZE + lx + 0.5) * 16,
            wy: (ch.cy * CHUNK_SIZE + ly + 0.5) * 16,
          });
        }
      }
    }
    return pts;
  };

  interface Candidate {
    ch: ChunkData;
    dist: number;
    primaryPts: { wx: number; wy: number }[];
    secondaryPts: { wx: number; wy: number }[];
  }

  const candidates: Candidate[] = [];
  for (const ch of loaded) {
    const dx = tcx - ch.cx;
    const dy = tcy - ch.cy;
    const dist = Math.abs(dx) + Math.abs(dy);

    const vEdge: "n" | "s" | null = dy < 0 ? "n" : dy > 0 ? "s" : null;
    const hEdge: "w" | "e" | null = dx < 0 ? "w" : dx > 0 ? "e" : null;

    const primaryEdge = Math.abs(dy) >= Math.abs(dx) ? (vEdge ?? hEdge) : (hEdge ?? vEdge);
    const secondaryEdge = primaryEdge === vEdge ? hEdge : vEdge;

    const primaryPts = primaryEdge ? collectPassableBorderPoints(ch, primaryEdge) : [];
    const secondaryPts = secondaryEdge ? collectPassableBorderPoints(ch, secondaryEdge) : [];
    candidates.push({ ch, dist, primaryPts, secondaryPts });
  }

  candidates.sort((a, b) => {
    if (a.dist !== b.dist) return a.dist - b.dist;
    const aHasPrimary = a.primaryPts.length > 0 ? 0 : 1;
    const bHasPrimary = b.primaryPts.length > 0 ? 0 : 1;
    if (aHasPrimary !== bHasPrimary) return aHasPrimary - bHasPrimary;
    return a.ch.cy - b.ch.cy || a.ch.cx - b.ch.cx;
  });

  for (const cand of candidates) {
    const pts = cand.primaryPts.length > 0 ? cand.primaryPts : cand.secondaryPts;
    if (pts.length > 0) {
      return pts[Math.floor(pts.length / 2)];
    }
  }

  const closest = candidates[0].ch;
  return {
    wx: (closest.cx * CHUNK_SIZE + CHUNK_SIZE / 2) * 16,
    wy: (closest.cy * CHUNK_SIZE + CHUNK_SIZE / 2) * 16,
  };
}

function questMatchesActorNameOrId(
  q: QuestStepWithProvenance,
  resolvedName: string,
  rendTargetName: string,
  actorId: string,
): boolean {
  const normRend = rendTargetName.trim();
  const normResolved = resolvedName.trim();
  const normTarget = (q.targetName ?? "").trim();
  const normTitle = (q.title ?? "").trim();
  if (normRend) {
    if (normResolved && (normResolved.includes(normRend) || normRend.includes(normResolved))) return true;
    if (normTarget && (normTarget.includes(normRend) || normRend.includes(normTarget))) return true;
    if (normTitle && normTitle.includes(normRend)) return true;
  }
  const lowActor = actorId.trim().toLowerCase();
  if (lowActor.length >= 2) {
    if (q.id.toLowerCase().includes(lowActor)) return true;
    if (q.targetEntityId && q.targetEntityId.toLowerCase().includes(lowActor)) return true;
  }
  return false;
}

/**
 * R3-3：当某条活跃的普通任务已经指向与 `rendezvous_<actorId>` 相同的角色/实体/目标区块时，
 * 抑制重复的人物约定条目（保留信息更丰富的正式任务，同时底层约定追踪仍继续生效）。
 */
export function dedupeOverlappingRendezvousQuests(
  activeSteps: QuestStepWithProvenance[],
  chunks: Record<string, ChunkData>,
  regions: RegionsData | null,
  flags: Record<string, boolean>,
  departedEntitySet?: Set<string>,
): QuestStepWithProvenance[] {
  const nonRendezvous = activeSteps.filter((s) => !isRendezvousQuest(s));
  if (nonRendezvous.length === 0) return activeSteps;

  const nonRendResolved = nonRendezvous.map((q) => ({
    q,
    resolved: resolveQuestTarget(q, chunks, regions, flags, departedEntitySet),
  }));

  return activeSteps.filter((step) => {
    if (!isRendezvousQuest(step)) return true;
    const actorId = step.id.startsWith("rendezvous_") ? step.id.slice("rendezvous_".length) : "";
    const rResolved = resolveQuestTarget(step, chunks, regions, flags, departedEntitySet);

    const overlaps = nonRendResolved.some(({ q, resolved: qResolved }) => {
      // 1) 命中同一个在场实体或相同 actorId
      if (qResolved.entity && rResolved.entity && qResolved.entity.id === rResolved.entity.id) return true;
      if (actorId && qResolved.entity?.actorId && qResolved.entity.actorId === actorId) return true;
      if (step.targetEntityId && q.targetEntityId && step.targetEntityId === q.targetEntityId) return true;

      // 2) 同一目标区块且名称/actor 指向同一人物
      const sameChunk = qResolved.chunk[0] === rResolved.chunk[0] && qResolved.chunk[1] === rResolved.chunk[1];
      if (sameChunk && questMatchesActorNameOrId(q, qResolved.displayTargetName, step.targetName, actorId)) {
        return true;
      }

      // 3) 同一目标区域（区块尚未落地时）且名称/actor 指向同一人物
      if (
        step.targetRegion &&
        q.targetRegion === step.targetRegion &&
        questMatchesActorNameOrId(q, qResolved.displayTargetName, step.targetName, actorId)
      ) {
        return true;
      }

      return false;
    });

    return !overlaps;
  });
}

export function formatChunkDirection(fromCx: number, fromCy: number, targetChunk: [number, number]): string {
  const dx = targetChunk[0] - fromCx;
  const dy = targetChunk[1] - fromCy;
  if (dx === 0 && dy === 0) return "就在此区块内";
  const parts: string[] = [];
  if (dy < 0) parts.push(`向北 ${-dy}`);
  else if (dy > 0) parts.push(`向南 ${dy}`);
  if (dx < 0) parts.push(`向西 ${-dx}`);
  else if (dx > 0) parts.push(`向东 ${dx}`);
  return parts.length === 1 ? `${parts[0]} 区块` : `${parts.join("、")} 区块`;
}

export function formatShortDirection(fromCx: number, fromCy: number, targetChunk: [number, number]): string {
  const dx = targetChunk[0] - fromCx;
  const dy = targetChunk[1] - fromCy;
  if (dx === 0 && dy === 0) return "本地";
  let s = "";
  if (dy < 0) s += `北${-dy}`;
  else if (dy > 0) s += `南${dy}`;
  if (dx < 0) s += `西${-dx}`;
  else if (dx > 0) s += `东${dx}`;
  return s;
}

export interface OverrideSectionContext {
  panel: UIPanelDef;
  compiledMechanics: Record<string, MechanicDef>;
  gaugeValues: Record<string, number>;
  inventory: ItemDef[];
  clues: ClueDef[];
  story: StoryData | null;
  dynamicQuests?: QuestStepWithProvenance[];
  discoveredQuestIds?: string[];
  chunks?: Record<string, ChunkData>;
  regions?: RegionsData | null;
  departedEntityIds?: string[];
  playerCoord?: { cx: number; cy: number; tx: number; ty: number };
  flags: Record<string, boolean>;
  onExecuteMechanicAction: (act: MechanicActionDef) => void;
}

export function renderPanelSections(sections: UIPanelSection[], ctx: OverrideSectionContext) {
  const mechId = ctx.panel.mechanicId ?? ctx.panel.id;
  const mDef = ctx.compiledMechanics[mechId];
  return sections.map((sec, sIdx) => {
    if (sec.kind === "banner") {
      return (
        <div key={sIdx} className="trace-item run" style={{ marginBottom: 8 }}>
          <div style={{ fontWeight: 700, color: "var(--gold)" }}>{sec.title}</div>
          <div style={{ color: "var(--parchment)", marginTop: 2 }}>{sec.text}</div>
        </div>
      );
    }
    if (sec.kind === "gauges" && mDef?.gauges?.length) {
      return (
        <div key={sIdx} style={{ marginBottom: 10 }}>
          {sec.title && <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title}：</div>}
          {mDef.gauges.map((g) => {
            const val = ctx.gaugeValues[g.id] ?? g.initial ?? 50;
            const pct = Math.max(0, Math.min(100, ((val - g.min) / Math.max(1, g.max - g.min)) * 100));
            return (
              <div key={g.id} style={{ marginBottom: 6 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, marginBottom: 2 }}>
                  <span>{g.label}</span>
                  <span>{val}{g.unit ?? "%"}</span>
                </div>
                <div className="gauge-track">
                  <div className="gauge-fill" style={{ width: `${pct}%`, background: g.color ?? "var(--jade)" }} />
                </div>
              </div>
            );
          })}
        </div>
      );
    }
    if (sec.kind === "mechanic_actions") {
      const targetMech = ctx.compiledMechanics[sec.mechanicId ?? mechId] ?? mDef;
      if (!targetMech?.actions?.length) return null;
      return (
        <div key={sIdx} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>
            {sec.title ?? targetMech.title}：
          </div>
          {targetMech.actions.map((act) => (
            <div key={act.id} className="trace-item ok" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div>
                <div><b>{act.name}</b></div>
                <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{act.desc}</div>
              </div>
              <button className="pixel-btn primary" style={{ whiteSpace: "nowrap" }} onClick={() => ctx.onExecuteMechanicAction(act)}>
                执行
              </button>
            </div>
          ))}
        </div>
      );
    }
    if (sec.kind === "lore_cards") {
      return (
        <div key={sIdx} style={{ marginBottom: 10 }}>
          {sec.title && <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title}：</div>}
          {(sec.cards ?? []).map((c, ci) => (
            <div key={ci} className="trace-item">
              <div><b>{c.heading}</b>{c.badge && <span className="tag-pill">{c.badge}</span>}</div>
              <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{c.body}</div>
            </div>
          ))}
        </div>
      );
    }
    if (sec.kind === "inventory") {
      const filtered = !sec.filterKind || sec.filterKind === "all"
        ? ctx.inventory
        : ctx.inventory.filter((it) => it.kind === sec.filterKind);
      return (
        <div key={sIdx} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "行囊物品"}（{filtered.length}）：</div>
          {filtered.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--parchment-dim)" }}>{sec.emptyHint ?? "暂无物品"}</div>
          ) : filtered.map((it) => (
            <div key={it.id} className="trace-item ok">
              <div><b>{it.name}</b></div>
              <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{it.desc}</div>
            </div>
          ))}
        </div>
      );
    }
    if (sec.kind === "clues") {
      return (
        <div key={sIdx} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "调查线索"}（{ctx.clues.length}）：</div>
          {ctx.clues.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--parchment-dim)" }}>{sec.emptyHint ?? "暂无记录"}</div>
          ) : ctx.clues.map((cl) => (
            <div key={cl.id} className="trace-item run">
              <div><b>{cl.title}</b>（{cl.region}）</div>
              <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{cl.summary}</div>
            </div>
          ))}
        </div>
      );
    }
    if (sec.kind === "quest_radar") {
      const merged = mergeQuestSteps(ctx.story?.questChain, ctx.dynamicQuests);
      const { active, completed } = partitionVisibleQuests(merged, ctx.flags, ctx.discoveredQuestIds ?? []);
      const visible = [...active, ...completed];
      if (visible.length === 0) {
        return (
          <div key={sIdx} style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "探索目标"}：</div>
            <div style={{ fontSize: 12, color: "var(--parchment-dim)" }}>暂无已发现目标，与幻想乡的人物交谈以收集线索。</div>
          </div>
        );
      }
      const depSet = new Set(ctx.departedEntityIds ?? []);
      return (
        <div key={sIdx} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "探索目标"}：</div>
          {visible.map((q) => {
            const resolved = resolveQuestTarget(q, ctx.chunks ?? {}, ctx.regions ?? null, ctx.flags, depSet);
            const dirText = ctx.playerCoord
              ? formatChunkDirection(ctx.playerCoord.cx, ctx.playerCoord.cy, resolved.chunk)
              : null;
            return (
              <div key={q.id} className={`trace-item ${ctx.flags[q.completeFlag] ? "ok" : "run"}`}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                  <b>{resolved.displayTargetName} ({resolved.chunk[0]},{resolved.chunk[1]})</b>
                  <span>{ctx.flags[q.completeFlag] ? "✔" : (dirText ?? "○")}</span>
                </div>
                <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{q.description}</div>
              </div>
            );
          })}
        </div>
      );
    }
    return null;
  });
}

export function mergeQuestSteps(
  storySteps: QuestStepWithProvenance[] | undefined,
  dynamicSteps: QuestStepWithProvenance[] | undefined,
): QuestStepWithProvenance[] {
  const out: QuestStepWithProvenance[] = [];
  const seen = new Set<string>();
  for (const s of [...(storySteps ?? []), ...(dynamicSteps ?? [])]) {
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
  }
  return out;
}

export interface QuestTrackerCardProps {
  story: StoryData | null;
  dynamicQuests?: QuestStepWithProvenance[];
  discoveredQuestIds?: string[];
  questProvenance?: Record<string, QuestProvenanceInfo>;
  chunks?: Record<string, ChunkData>;
  regions?: RegionsData | null;
  departedEntityIds?: string[];
  flags: Record<string, boolean>;
  playerCoord: { cx: number; cy: number; tx: number; ty: number };
  pinnedQuestId: string | null;
  onPinQuest: (id: string) => void;
  onUntrackQuest?: () => void;
  compiledMechanics: Record<string, MechanicDef>;
  compiledPanels: Record<string, UIPanelDef>;
  onOpenJournal: (tab?: JournalTab) => void;
  renderQuestOverride?: (panel: UIPanelDef, opts: { surface: "card" | "journal" }) => ComponentChildren;
  onOpenSource?: (path: string) => void;
}

export function QuestTrackerCard(props: QuestTrackerCardProps) {
  const {
    story, dynamicQuests, discoveredQuestIds = [], questProvenance, chunks = {}, regions = null, departedEntityIds = [],
    flags, playerCoord, pinnedQuestId, onUntrackQuest,
    compiledPanels, onOpenJournal, renderQuestOverride, onOpenSource,
  } = props;
  const [collapsed, setCollapsed] = useState(false);
  const [useDefaultCard, setUseDefaultCard] = useState(false);

  const questOverridePanel = Object.values(compiledPanels).find((p) => p.overrideSlot === "quests") ?? null;
  const hasReplaceQuestOverride = Boolean(
    questOverridePanel?.hasRender &&
      (questOverridePanel.overrideMode ?? "replace") === "replace" &&
      renderQuestOverride,
  );
  const hasAugmentQuestOverride = Boolean(
    questOverridePanel?.hasRender &&
      questOverridePanel.overrideMode === "augment" &&
      renderQuestOverride,
  );

  if (hasReplaceQuestOverride && !useDefaultCard && questOverridePanel) {
    return (
      <div className="quest-pin-card" data-testid="hud-quest-agent-override">
        <div className="quest-pin-top" style={{ marginBottom: 4 }}>
          <span className="quest-pin-title" onClick={() => onOpenJournal("story")}>{questOverridePanel.title}</span>
          <div className="quest-board-actions">
            <button
              type="button"
              className="quest-board-icon-btn"
              title="切换默认任务卡"
              onClick={() => setUseDefaultCard(true)}
            >
              默认
            </button>
            {onOpenSource && (
              <button
                type="button"
                className="quest-board-icon-btn"
                title="查看覆写源码"
                onClick={() => onOpenSource(questOverridePanel.sourcePath ?? `ui/${questOverridePanel.id}.ui.ts`)}
              >
                源码
              </button>
            )}
          </div>
        </div>
        {renderQuestOverride?.(questOverridePanel, { surface: "card" })}
      </div>
    );
  }

  const questChain = applyQuestProvenance(mergeQuestSteps(story?.questChain, dynamicQuests), questProvenance);
  const departedSet = new Set(departedEntityIds);
  const { active: rawActive } = partitionVisibleQuests(questChain, flags, discoveredQuestIds);
  const allActive = dedupeOverlappingRendezvousQuests(rawActive, chunks, regions, flags, departedSet);
  // 已生成目标优先；主线目标尚未生成时也照样展示（标注「前方境域生成中」），主线永不从 HUD 消失
  const navigable = allActive.filter((s) =>
    isQuestTargetNavigable(resolveQuestTarget(s, chunks, regions, flags, departedSet)),
  );
  const pendingMain = allActive.filter((s) => !navigable.includes(s) && (s.track ?? "main") === "main" && !isRendezvousQuest(s));
  const active = [...navigable, ...pendingMain];
  const activeStep = pickHudQuestStep(navigable, pendingMain, pinnedQuestId);

  // B-1 / B-4：0 个已发现进行中任务时，左上角仅保留地名，绝不渲染空任务框或剧透任务！
  if (active.length === 0) {
    if (hasReplaceQuestOverride && useDefaultCard) {
      return (
        <button
          type="button"
          className="hud-quest-line"
          title="切回 Agent 自定义任务面板"
          onClick={() => setUseDefaultCard(false)}
        >
          <span>🤖 {questOverridePanel?.title ?? "Agent 视图"}</span>
        </button>
      );
    }
    return null;
  }

  // 玩家主动取消追踪（纯自由探索态）：仅显示一行极简轻提示入口
  if (!activeStep) {
    return (
      <button
        type="button"
        className="hud-quest-line"
        data-testid="hud-quest-untracked"
        title="已暂停追踪，自由探索中（点击打开手账 [J] 重新选择目标）"
        onClick={() => onOpenJournal("story")}
      >
        <span className="hud-quest-diamond" style={{ color: "var(--jade)" }}>◇</span>
        <span className="hud-quest-title">自由探索中</span>
        <span className="hud-quest-count">手账 {active.length}</span>
      </button>
    );
  }

  const resolvedActive = resolveQuestTarget(activeStep, chunks, regions, flags, departedSet);
  const targetPending = !resolvedActive.chunkLoaded;
  const activeDirShort = formatShortDirection(playerCoord.cx, playerCoord.cy, resolvedActive.chunk);
  const activeDirLong = formatChunkDirection(playerCoord.cx, playerCoord.cy, resolvedActive.chunk);
  const isRendezvous = isRendezvousQuest(activeStep);
  const tm = TRACK_META[activeStep.track ?? "main"];
  const badgeText = isRendezvous ? "约" : tm.short;
  const badgeColor = isRendezvous ? "#7ee8fa" : tm.color;
  const targetRegionName = activeStep.targetRegion
    ? regions?.regions.find((r) => r.id === activeStep.targetRegion)?.name
    : undefined;
  const targetDisplay =
    resolvedActive.displayTargetName && targetRegionName && !resolvedActive.displayTargetName.includes(targetRegionName)
      ? `${resolvedActive.displayTargetName} · ${targetRegionName}`
      : resolvedActive.displayTargetName || targetRegionName || `(${resolvedActive.chunk[0]},${resolvedActive.chunk[1]})`;

  // 折叠态：单行展示当前追踪任务 + 展开箭头
  if (collapsed) {
    return (
      <div className="hud-quest-collapsed-row" data-testid="hud-quest-card" data-quest-id={activeStep.id}>
        <button
          type="button"
          className="hud-quest-line"
          title="展开当前追踪目标"
          onClick={() => setCollapsed(false)}
        >
          <span className="hud-quest-diamond" style={{ color: badgeColor }}>▸</span>
          <span className="hud-quest-title">{activeStep.title}</span>
          <span className="hud-quest-dir">{activeDirShort}</span>
          {active.length > 1 && (
            <span className="hud-quest-count">+{active.length - 1}</span>
          )}
        </button>
      </div>
    );
  }

  // B-4：BotW 式单任务精简追踪卡（最多只展示 1 条当前追踪目标，绝不在画面堆砌多任务墙）
  return (
    <div className="quest-pin-card" aria-label="当前追踪目标" data-testid="hud-quest-card" data-quest-id={activeStep.id}>
      <div className="quest-pin-top">
        <span className="quest-board-badge" style={{ color: badgeColor, borderColor: badgeColor }}>
          {badgeText}
        </span>
        <span
          className="quest-pin-title"
          title="打开幻想乡手账 [J]"
          onClick={() => onOpenJournal("story")}
        >
          {activeStep.title}
        </span>
        <div className="quest-board-actions">
          <button
            type="button"
            className="quest-board-icon-btn"
            title={active.length > 1 ? `打开手账查看全部 ${active.length} 条记录 [J]` : "打开手账 [J]"}
            onClick={() => onOpenJournal("story")}
          >
            {active.length > 1 ? `J+${active.length - 1}` : "J"}
          </button>
          {onUntrackQuest && (
            <button
              type="button"
              className="quest-board-icon-btn"
              title="取消追踪（自由探索）"
              onClick={onUntrackQuest}
            >
              ×
            </button>
          )}
          <button
            type="button"
            className="quest-board-icon-btn"
            title="收起追踪卡"
            onClick={() => setCollapsed(true)}
          >
            ▾
          </button>
        </div>
      </div>

      <div className="quest-pin-meta">
        <span className="quest-pin-target">→ {targetDisplay}</span>
        <span className="quest-pin-dir">🧭 {activeDirLong}{targetPending ? " · 前方境域生成中" : ""}</span>
      </div>

      {activeStep.sourceNpcName && (
        <div className="quest-pin-giver">来源：{activeStep.sourceNpcName}</div>
      )}

      {hasReplaceQuestOverride && useDefaultCard && (
        <div style={{ marginTop: 4, display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            className="quest-board-icon-btn"
            onClick={() => setUseDefaultCard(false)}
          >
            🤖 Agent 视图
          </button>
        </div>
      )}

      {hasAugmentQuestOverride && questOverridePanel && (
        <div style={{ marginTop: 6, paddingTop: 4, borderTop: "1px dashed rgba(255,255,255,0.14)" }}>
          {renderQuestOverride?.(questOverridePanel, { surface: "card" })}
        </div>
      )}
    </div>
  );
}

export interface GensokyoJournalDrawerProps {
  story: StoryData | null;
  dynamicQuests?: QuestStepWithProvenance[];
  discoveredQuestIds?: string[];
  questProvenance?: Record<string, QuestProvenanceInfo>;
  chunks?: Record<string, ChunkData>;
  regions?: RegionsData | null;
  departedEntityIds?: string[];
  flags: Record<string, boolean>;
  playerCoord: { cx: number; cy: number; tx: number; ty: number };
  pinnedQuestId: string | null;
  onPinQuest: (id: string) => void;
  onUntrackQuest?: () => void;
  inventory: ItemDef[];
  clues: ClueDef[];
  dialogueLog: DialogueTurn[];
  compiledMechanics: Record<string, MechanicDef>;
  compiledPanels: Record<string, UIPanelDef>;
  gaugeValues: Record<string, number>;
  activeTab: JournalTab;
  onChangeTab: (tab: JournalTab) => void;
  onClose: () => void;
  onExecuteMechanicAction: (act: MechanicActionDef) => void;
  onOpenSource: (path: string) => void;
  renderQuestOverride?: (panel: UIPanelDef, opts: { surface: "card" | "journal" }) => ComponentChildren;
}

const ITEM_KIND_LABEL: Record<ItemDef["kind"], string> = {
  clue_item: "线索物",
  charm: "符札",
  material: "素材",
  key_item: "关键道具",
};

export function GensokyoJournalDrawer(props: GensokyoJournalDrawerProps) {
  const {
    story, dynamicQuests, discoveredQuestIds = [], questProvenance, chunks = {}, regions = null, departedEntityIds = [],
    flags, playerCoord, pinnedQuestId, onPinQuest, onUntrackQuest, inventory, clues, dialogueLog,
    compiledMechanics, compiledPanels, gaugeValues,
    activeTab, onChangeTab, onClose, onExecuteMechanicAction, onOpenSource, renderQuestOverride,
  } = props;

  const dialogueBodyRef = useRef<HTMLDivElement>(null);
  const [useDefaultJournal, setUseDefaultJournal] = useState(false);
  const spokenCount = dialogueLog.filter((t) => t.role !== "divider").length;

  useEffect(() => {
    if (activeTab === "dialogue" && dialogueBodyRef.current) {
      dialogueBodyRef.current.scrollTop = dialogueBodyRef.current.scrollHeight;
    }
  }, [activeTab, dialogueLog.length]);

  const questOverridePanel = Object.values(compiledPanels).find((p) => p.overrideSlot === "quests") ?? null;
  const hasReplaceJournalOverride = Boolean(
    questOverridePanel?.hasRender &&
      (questOverridePanel.overrideMode ?? "replace") === "replace" &&
      renderQuestOverride,
  );
  const hasRenderJournalOverride = Boolean(questOverridePanel?.hasRender && renderQuestOverride);
  const mechanicsList = Object.values(compiledMechanics);
  const questChain = applyQuestProvenance(mergeQuestSteps(story?.questChain, dynamicQuests), questProvenance);
  const departedSet = new Set(departedEntityIds);
  const { active: rawActiveQuests, completed: completedQuests } = partitionVisibleQuests(questChain, flags, discoveredQuestIds);
  const activeQuests = dedupeOverlappingRendezvousQuests(rawActiveQuests, chunks, regions, flags, departedSet);
  const trackedStep = pinnedQuestId === UNTRACKED_QUEST_ID
    ? null
    : (pinnedQuestId ? activeQuests.find((s) => s.id === pinnedQuestId) : undefined)
      ?? activeQuests.find((s) => (s.track ?? "main") === "main" && !isRendezvousQuest(s))
      ?? activeQuests[0]
      ?? null;

  // B-5：BotW 式分组（主线 / 支线与传闻 / 人物约定 / 已完成）
  const mainQuests = activeQuests.filter((q) => !isRendezvousQuest(q) && (q.track ?? "main") === "main");
  const sideAndRumorQuests = activeQuests.filter((q) => !isRendezvousQuest(q) && (q.track ?? "main") !== "main");
  const rendezvousQuests = activeQuests.filter((q) => isRendezvousQuest(q));

  const effectiveTab: JournalTab = activeTab === "override" && !questOverridePanel ? "story" : activeTab;

  const renderActiveQuestCard = (step: QuestStepWithProvenance) => {
    const isTracked = trackedStep?.id === step.id;
    const isRend = isRendezvousQuest(step);
    const tm = TRACK_META[step.track ?? "main"];
    const tagLabel = isRend ? "约定" : tm.label;
    const tagColor = isRend ? "#7ee8fa" : tm.color;
    // A-3：统一经由 resolveQuestTarget 解析真实坐标与方向；若为旧存档遗留的未生成目标则不显示误导性行走箭头
    const resolved = resolveQuestTarget(step, chunks, regions, flags, departedSet);
    const navigable = isQuestTargetNavigable(resolved);
    const dirLong = navigable
      ? formatChunkDirection(playerCoord.cx, playerCoord.cy, resolved.chunk)
      : "前路尚未显现";
    return (
      <div
        key={step.id}
        className={`trace-item journal-quest-card ${isTracked ? "run" : ""}`}
        onClick={() => {
          if (isTracked && onUntrackQuest) onUntrackQuest();
          else onPinQuest(step.id);
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            <span style={{ fontSize: 10, padding: "1px 5px", border: `1px solid ${tagColor}`, color: tagColor, borderRadius: 3 }}>
              {tagLabel}
            </span>
            <b style={{ color: isTracked ? "var(--gold)" : "var(--parchment)" }}>
              {isTracked ? "★ " : ""}{step.title}
            </b>
          </div>
          <span className={`journal-track-pill ${isTracked ? "active" : ""}`}>
            {isTracked ? "追踪中 · 取消" : "追踪"}
          </span>
        </div>
        {step.sourceNpcName && (
          <div data-testid="journal-quest-source" style={{ fontSize: 11, color: "#f6d583", marginTop: 3 }}>
            来源：{step.sourceNpcName}
          </div>
        )}
        {step.description && (
          <div style={{ color: "var(--parchment-dim)", marginTop: 3, lineHeight: 1.45 }}>{step.description}</div>
        )}
        {step.hint && (
          <div style={{ color: "var(--parchment)", marginTop: 3, fontSize: 11.5 }}>{step.hint}</div>
        )}
        <div className="journal-quest-meta">
          <span>
            目标：{resolved.displayTargetName}
            {navigable ? ` (${resolved.chunk[0]},${resolved.chunk[1]})` : "（暂未生成）"}
          </span>
          <span style={{ whiteSpace: "nowrap", color: isTracked && navigable ? "var(--gold)" : "var(--parchment-dim)" }}>
            {navigable ? `🧭 ${dirLong}` : `🌫 ${dirLong}`}
          </span>
        </div>
      </div>
    );
  };

  return (
    <div className="pixel-panel hud-drawer journal-drawer" data-testid="journal-drawer">
      <div className="journal-header">
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, color: "var(--gold)", fontSize: 15 }}>
            幻想乡手账
          </span>
          {trackedStep && onUntrackQuest && (
            <button
              type="button"
              className="pixel-btn"
              style={{ padding: "1px 7px", fontSize: 10.5 }}
              onClick={onUntrackQuest}
            >
              取消追踪
            </button>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {hasReplaceJournalOverride && questOverridePanel && (
            <>
              <button
                type="button"
                className="pixel-btn"
                style={{ padding: "2px 7px", fontSize: 10.5 }}
                onClick={() => setUseDefaultJournal((v) => !v)}
              >
                {useDefaultJournal ? "Agent 视图" : "默认手账"}
              </button>
              <button
                type="button"
                className="pixel-btn"
                style={{ padding: "2px 7px", fontSize: 10.5 }}
                onClick={() => onOpenSource(questOverridePanel.sourcePath ?? `ui/${questOverridePanel.id}.ui.ts`)}
              >
                源码
              </button>
            </>
          )}
          <button className="pixel-btn" style={{ padding: "2px 8px", fontSize: 11 }} onClick={onClose}>
            关闭 [J/Esc]
          </button>
        </div>
      </div>

      {/* B-7：Agent overrideSlot: "quests" 收纳进独立页签，绝不常驻压在页签上方挤掉对话历史 */}
      <div className="journal-tabs">
        <button
          className={`pixel-btn journal-tab-btn ${effectiveTab === "story" ? "primary" : ""}`}
          onClick={() => onChangeTab("story")}
        >
          冒险手账{activeQuests.length > 0 ? ` (${activeQuests.length})` : ""}
        </button>
        {questOverridePanel && (
          <button
            className={`pixel-btn journal-tab-btn ${effectiveTab === "override" ? "primary" : ""}`}
            onClick={() => onChangeTab("override")}
            title={questOverridePanel.title}
          >
            🤖 {(questOverridePanel.buttonLabel || questOverridePanel.title).slice(0, 6)}
          </button>
        )}
        <button
          className={`pixel-btn journal-tab-btn ${effectiveTab === "mechanics" ? "primary" : ""}`}
          onClick={() => onChangeTab("mechanics")}
        >
          机制{mechanicsList.length > 0 ? ` (${mechanicsList.length})` : ""}
        </button>
        <button
          className={`pixel-btn journal-tab-btn ${effectiveTab === "clues" ? "primary" : ""}`}
          onClick={() => onChangeTab("clues")}
        >
          线索{clues.length > 0 ? ` (${clues.length})` : ""}
        </button>
        <button
          className={`pixel-btn journal-tab-btn ${effectiveTab === "inventory" ? "primary" : ""}`}
          onClick={() => onChangeTab("inventory")}
        >
          行囊{inventory.length > 0 ? ` (${inventory.length})` : ""}
        </button>
        <button
          className={`pixel-btn journal-tab-btn ${effectiveTab === "dialogue" ? "primary" : ""}`}
          onClick={() => onChangeTab("dialogue")}
        >
          对话历史{spokenCount > 0 ? ` (${spokenCount})` : ""}
        </button>
      </div>

      {/* B-7 独立页签：Agent overrideSlot: "quests" 覆写面板 */}
      {effectiveTab === "override" && questOverridePanel && (
        <div className="journal-tab-body" data-testid="journal-override-tab">
          <div className="journal-override-box">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, marginBottom: 4 }}>
              <span style={{ fontWeight: 700, color: "var(--gold)", fontSize: 13.5 }}>{questOverridePanel.title}</span>
              <span className="tag-pill" style={{ margin: 0, fontSize: 10 }}>🤖 Agent 覆写</span>
            </div>
            {questOverridePanel.subtitle && (
              <div style={{ fontSize: 11.5, color: "var(--parchment-dim)", marginBottom: 6 }}>
                {questOverridePanel.subtitle}
              </div>
            )}
            {hasRenderJournalOverride ? (
              <div data-testid="journal-override-agent-ui" style={{ marginBottom: 6 }}>
                {renderQuestOverride?.(questOverridePanel, { surface: "journal" })}
              </div>
            ) : null}
            {questOverridePanel.sections.length > 0 && renderPanelSections(questOverridePanel.sections, {
              panel: questOverridePanel,
              compiledMechanics,
              gaugeValues,
              inventory,
              clues,
              story,
              dynamicQuests,
              discoveredQuestIds,
              chunks,
              regions,
              departedEntityIds,
              playerCoord,
              flags,
              onExecuteMechanicAction,
            })}
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}>
              <button
                className="pixel-btn"
                style={{ fontSize: 11, padding: "3px 8px" }}
                onClick={() => onOpenSource(`ui/${questOverridePanel.id}.ui.ts`)}
              >
                查看覆写源码 (ui/{questOverridePanel.id}.ui.ts)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tab 1: BotW 冒险手账（若 Agent 以 replace 模式覆写，替换默认手账内容并保留一键切回） */}
      {effectiveTab === "story" && (
        <div className="journal-tab-body" data-testid="journal-story-tab">
          {hasReplaceJournalOverride && !useDefaultJournal && questOverridePanel ? (
            <div data-testid="journal-story-agent-override">
              {renderQuestOverride?.(questOverridePanel, { surface: "journal" })}
            </div>
          ) : activeQuests.length === 0 && completedQuests.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--parchment-dim)", padding: "14px 6px", lineHeight: 1.7 }}>
              手账尚为空白。在幻想乡自由漫步并与相遇之人交谈，委托、传闻与人物约定会自动收录于此。
            </div>
          ) : (
            <>
              {mainQuests.length > 0 && (
                <div className="journal-group">
                  <div className="journal-group-title">
                    <span>主线</span>
                    <span>{mainQuests.length}</span>
                  </div>
                  {mainQuests.map(renderActiveQuestCard)}
                </div>
              )}

              {sideAndRumorQuests.length > 0 && (
                <div className="journal-group">
                  <div className="journal-group-title">
                    <span>支线与传闻</span>
                    <span>{sideAndRumorQuests.length}</span>
                  </div>
                  {sideAndRumorQuests.map(renderActiveQuestCard)}
                </div>
              )}

              {rendezvousQuests.length > 0 && (
                <div className="journal-group">
                  <div className="journal-group-title">
                    <span>人物约定</span>
                    <span>{rendezvousQuests.length}</span>
                  </div>
                  {rendezvousQuests.map(renderActiveQuestCard)}
                </div>
              )}

              {completedQuests.length > 0 && (
                <div className="journal-group">
                  <div className="journal-group-title" style={{ color: "var(--jade)" }}>
                    <span>已完成</span>
                    <span>{completedQuests.length}</span>
                  </div>
                  {completedQuests.map((step) => {
                    const resolved = resolveQuestTarget(step, chunks, regions, flags, departedSet);
                    const cat = formatQuestCategoryLabel(step);
                    return (
                      <div key={step.id} className="trace-item ok" style={{ opacity: 0.78 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
                          <b style={{ color: "var(--jade)" }}>
                            ✔ [{cat}] {step.title}
                          </b>
                          <span style={{ fontSize: 10.5, color: "var(--parchment-dim)", whiteSpace: "nowrap" }}>
                            ({resolved.chunk[0]},{resolved.chunk[1]})
                          </span>
                        </div>
                        {step.sourceNpcName && (
                          <div style={{ fontSize: 10.5, color: "var(--parchment-dim)", marginTop: 2 }}>
                            来源：{step.sourceNpcName}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Tab 2: 机制与规则（直连 Rulesmith 生成的全部机制） */}
      {effectiveTab === "mechanics" && (
        <div className="journal-tab-body">
          {mechanicsList.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--parchment-dim)", padding: "12px 4px", lineHeight: 1.6 }}>
              当前尚未生成独立异变机制。与关键人物交互或在设置中唤起 Rulesmith 后，所有规则、数值条与可执行动作将自动汇聚于此。
            </div>
          ) : (
            mechanicsList.map((m) => (
              <div key={m.id} className="mechanic-card">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
                  <span style={{ fontWeight: 700, color: "var(--gold)", fontSize: 13.5 }}>{m.title}</span>
                  {m.incident && <span className="tag-pill" style={{ margin: 0, fontSize: 10 }}>{m.incident}</span>}
                </div>
                {m.description && (
                  <div style={{ fontSize: 12, color: "var(--parchment)", marginTop: 4, lineHeight: 1.5 }}>{m.description}</div>
                )}
                {m.elementalRule && (
                  <div style={{ fontSize: 11.5, color: "var(--parchment-dim)", marginTop: 3 }}>
                    ☯ 法则：{m.elementalRule}
                  </div>
                )}
                {m.gauges && m.gauges.length > 0 && (
                  <div style={{ marginTop: 8 }}>
                    {m.gauges.map((g) => {
                      const val = gaugeValues[g.id] ?? g.initial ?? 50;
                      const pct = Math.max(0, Math.min(100, ((val - g.min) / Math.max(1, g.max - g.min)) * 100));
                      return (
                        <div key={g.id} style={{ marginBottom: 6 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, marginBottom: 2 }}>
                            <span>{g.label}</span>
                            <span>{val}{g.unit ?? "%"}</span>
                          </div>
                          <div className="gauge-track">
                            <div className="gauge-fill" style={{ width: `${pct}%`, background: g.color ?? "var(--jade)" }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {m.actions && m.actions.length > 0 && (
                  <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 5 }}>
                    {m.actions.map((act) => (
                      <div key={act.id} className="trace-item ok" style={{ marginBottom: 0, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <div>
                          <div><b>{act.name}</b></div>
                          <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{act.desc}</div>
                        </div>
                        <button
                          className="pixel-btn primary"
                          style={{ whiteSpace: "nowrap", fontSize: 11.5, padding: "4px 10px" }}
                          onClick={() => onExecuteMechanicAction(act)}
                        >
                          执行
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}>
                  <button
                    className="pixel-btn"
                    style={{ fontSize: 10.5, padding: "2px 7px" }}
                    onClick={() => onOpenSource(`mechanics/${m.id}.ts`)}
                  >
                    查看规则源码 (mechanics/{m.id}.ts)
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Tab 3: 调查线索 */}
      {effectiveTab === "clues" && (
        <div className="journal-tab-body">
          {clues.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--parchment-dim)", padding: "12px 4px" }}>
              尚未收集到异变线索。
            </div>
          ) : (
            clues.map((cl) => (
              <div key={cl.id} className="trace-item run">
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                  <b>{cl.title}</b>
                  <span className="tag-pill" style={{ margin: 0, fontSize: 10 }}>{cl.region}</span>
                </div>
                <div style={{ color: "var(--parchment-dim)", marginTop: 3, lineHeight: 1.5 }}>{cl.summary}</div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Tab 4: 行囊物品 */}
      {effectiveTab === "inventory" && (
        <div className="journal-tab-body">
          {inventory.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--parchment-dim)", padding: "12px 4px" }}>
              行囊空空如也。
            </div>
          ) : (
            inventory.map((it) => (
              <div key={it.id} className="trace-item ok">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                  <b>{it.name}</b>
                  <div style={{ display: "flex", gap: 4 }}>
                    <span className="tag-pill" style={{ margin: 0, fontSize: 10 }}>{ITEM_KIND_LABEL[it.kind] ?? it.kind}</span>
                    {it.element && <span className="tag-pill" style={{ margin: 0, fontSize: 10 }}>{it.element}</span>}
                    {typeof it.power === "number" && <span className="tag-pill" style={{ margin: 0, fontSize: 10 }}>威 {it.power}</span>}
                  </div>
                </div>
                <div style={{ color: "var(--parchment-dim)", marginTop: 3, lineHeight: 1.45 }}>{it.desc}</div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Tab 5: 对话历史 */}
      {effectiveTab === "dialogue" && (
        <div ref={dialogueBodyRef} className="journal-tab-body journal-dialogue-list">
          {spokenCount === 0 ? (
            <div style={{ fontSize: 12.5, color: "var(--parchment-dim)", padding: "12px 4px" }}>
              还没有对话记录。与角色交谈后，每一句对话都会收录在此。
            </div>
          ) : (
            dialogueLog.map((t, idx) =>
              t.role === "divider" ? (
                <div key={idx} className="dlg-log-divider">
                  <span>{t.text}</span>
                </div>
              ) : (
                <div key={idx} className={`dlg-log-line ${t.role}`}>
                  {t.role !== "narration" && <span className="dlg-log-speaker">{t.speaker}：</span>}
                  <span>{t.text}</span>
                </div>
              ),
            )
          )}
        </div>
      )}
    </div>
  );
}
