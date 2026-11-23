/**
 * 预置且可覆写的任务追踪器与幻想乡手账（QuestTracker & Gensokyo Journal）。
 *
 * 遵循 seed/SEED_SCOPE.md：
 * - 仅承接 Director / Rulesmith / Interface Agent 写入的动态数据，不预置任何剧情或任务内容。
 * - 若 Director 尚未写入规划且无机制/覆写，安静不渲染空壳，不弹等待焦虑提示。
 * - 若 Agent 通过 `ui/*.ui.ts` 声明 `overrideSlot: "quests"`，优先展示 Agent 覆写内容。
 * - 自动列出所有 Rulesmith 已编译的 `compiledMechanics`，支持直接查看进度条与执行动作。
 */

import { useEffect, useRef, useState } from "preact/hooks";
import {
  ChunkData, ClueDef, ItemDef, MechanicActionDef, MechanicDef,
  QuestStep, RegionsData, StoryData, UIPanelDef, UIPanelSection,
} from "../../shared/world/types";
import { resolveQuestTarget } from "../../shared/world/questLink";
import type { DialogueTurn } from "./DialogueBox";

export type JournalTab = "story" | "mechanics" | "clues" | "inventory" | "dialogue";

const TRACK_META: Record<"main" | "side" | "rumor", { label: string; short: string; color: string }> = {
  main: { label: "主线", short: "主", color: "var(--gold)" },
  side: { label: "支线", short: "支", color: "#7ee8fa" },
  rumor: { label: "传闻", short: "闻", color: "#d7a6ff" },
};

/**
 * 判断一条任务步骤是否已对玩家渐进显现：
 * - 若声明了 unlockIfFlag / unlockIfAnyFlag，须满足对应条件；
 * - 若主线里存在多条未声明 unlockIfFlag 的连续未完成步骤，仅显现当前这一步（不剧透后续节点），
 *   而所有已解锁的支线/传闻保持多线并行可见。
 */
export function partitionVisibleQuests(
  steps: QuestStep[],
  flags: Record<string, boolean>,
): { active: QuestStep[]; completed: QuestStep[] } {
  const completed: QuestStep[] = [];
  const active: QuestStep[] = [];
  let sawOpenUnconditionalMain = false;

  for (const step of steps) {
    const done = Boolean(flags[step.completeFlag]);
    if (done) {
      completed.push(step);
      continue;
    }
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
    active.push(step);
  }
  return { active, completed };
}

export function pickTrackedQuestStep(
  steps: QuestStep[],
  flags: Record<string, boolean>,
  pinnedId: string | null,
): QuestStep | null {
  const { active } = partitionVisibleQuests(steps, flags);
  if (active.length === 0) return null;
  if (pinnedId) {
    const found = active.find((s) => s.id === pinnedId);
    if (found) return found;
  }
  return active.find((s) => (s.track ?? "main") === "main") ?? active[0];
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
    if (sec.kind === "quest_radar" && ctx.story?.questChain?.length) {
      const { active, completed } = partitionVisibleQuests(ctx.story.questChain, ctx.flags);
      const visible = [...active, ...completed];
      return (
        <div key={sIdx} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 12, color: "var(--gold)", marginBottom: 4 }}>{sec.title ?? "探索目标"}：</div>
          {visible.map((q) => (
            <div key={q.id} className={`trace-item ${ctx.flags[q.completeFlag] ? "ok" : "run"}`}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <b>{q.targetName} ({q.targetChunk[0]},{q.targetChunk[1]})</b>
                <span>{ctx.flags[q.completeFlag] ? "✔" : "○"}</span>
              </div>
              <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{q.description}</div>
            </div>
          ))}
        </div>
      );
    }
    return null;
  });
}

export function mergeQuestSteps(
  storySteps: QuestStep[] | undefined,
  dynamicSteps: QuestStep[] | undefined,
): QuestStep[] {
  const out: QuestStep[] = [];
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
  dynamicQuests?: QuestStep[];
  chunks?: Record<string, ChunkData>;
  regions?: RegionsData | null;
  departedEntityIds?: string[];
  flags: Record<string, boolean>;
  playerCoord: { cx: number; cy: number; tx: number; ty: number };
  pinnedQuestId: string | null;
  onPinQuest: (id: string) => void;
  compiledMechanics: Record<string, MechanicDef>;
  compiledPanels: Record<string, UIPanelDef>;
  onOpenJournal: (tab?: JournalTab) => void;
}

export function QuestTrackerCard(props: QuestTrackerCardProps) {
  const {
    story, dynamicQuests, chunks = {}, regions = null, departedEntityIds = [],
    flags, playerCoord, pinnedQuestId, onPinQuest,
    compiledMechanics, compiledPanels, onOpenJournal,
  } = props;
  const [collapsed, setCollapsed] = useState(false);

  const questOverridePanel = Object.values(compiledPanels).find((p) => p.overrideSlot === "quests") ?? null;
  const questChain = mergeQuestSteps(story?.questChain, dynamicQuests);
  const mechanicCount = Object.keys(compiledMechanics).length;

  // 若 Director 尚未规划且无覆写/机制，安静不渲染空壳（遵守 SEED_SCOPE.md 第 6 节）
  if (questChain.length === 0 && !questOverridePanel && mechanicCount === 0) {
    return null;
  }

  const departedSet = new Set(departedEntityIds);
  const { active, completed } = partitionVisibleQuests(questChain, flags);
  const activeStep = pickTrackedQuestStep(questChain, flags, pinnedQuestId);
  const resolvedActive = activeStep
    ? resolveQuestTarget(activeStep, chunks, regions, flags, departedSet)
    : null;
  const allCompleted = questChain.length > 0 && active.length === 0 && completed.length > 0;
  const activeDirShort = activeStep && resolvedActive
    ? formatShortDirection(playerCoord.cx, playerCoord.cy, resolvedActive.chunk)
    : null;

  // 若暂无进行中任务（全部完成或仅有自定义机制/面板），保持极简 1 行入口
  if (active.length === 0) {
    return (
      <button
        type="button"
        className="hud-quest-line"
        title="打开手账 [J]"
        onClick={() => onOpenJournal(questChain.length === 0 && !questOverridePanel && mechanicCount > 0 ? "mechanics" : "story")}
      >
        {allCompleted ? (
          <>
            <span className="hud-quest-diamond" style={{ color: "var(--jade)" }}>✦</span>
            <span className="hud-quest-title">自由探索中</span>
          </>
        ) : questOverridePanel ? (
          <>
            <span className="hud-quest-diamond">◆</span>
            <span className="hud-quest-title">{questOverridePanel.title}</span>
          </>
        ) : (
          <>
            <span className="hud-quest-diamond">✦</span>
            <span className="hud-quest-title">手账 · 机制 {mechanicCount}</span>
          </>
        )}
      </button>
    );
  }

  // 折叠态：单行展示当前追踪任务 + 展开箭头
  if (collapsed && activeStep) {
    return (
      <div className="hud-quest-collapsed-row">
        <button
          type="button"
          className="hud-quest-line"
          title="展开任务看板"
          onClick={() => setCollapsed(false)}
        >
          <span className="hud-quest-diamond" style={{ color: TRACK_META[activeStep.track ?? "main"].color }}>▸</span>
          <span className="hud-quest-title">{activeStep.title}</span>
          {activeDirShort && (
            <span className="hud-quest-dir">{activeDirShort}</span>
          )}
          {active.length > 1 && (
            <span className="hud-quest-count">+{active.length - 1}</span>
          )}
        </button>
      </div>
    );
  }

  return (
    <div className="quest-board" aria-label="任务看板">
      <div className="quest-board-head">
        <span className="quest-board-label">
          任务{active.length > 1 ? ` (${active.length})` : ""}
        </span>
        <div className="quest-board-actions">
          <button
            type="button"
            className="quest-board-icon-btn"
            title="打开手账 [J]"
            onClick={() => onOpenJournal("story")}
          >
            详
          </button>
          <button
            type="button"
            className="quest-board-icon-btn"
            title="收起看板"
            onClick={() => setCollapsed(true)}
          >
            ▾
          </button>
        </div>
      </div>

      <div className="quest-board-list">
        {active.map((step) => {
          const isTracked = activeStep?.id === step.id;
          const isRendezvous = step.group === "人物约定";
          const tm = TRACK_META[step.track ?? "main"];
          const badgeText = isRendezvous ? "约" : tm.short;
          const badgeColor = isRendezvous ? "#7ee8fa" : tm.color;
          const resolved = resolveQuestTarget(step, chunks, regions, flags, departedSet);
          const dirShort = formatShortDirection(playerCoord.cx, playerCoord.cy, resolved.chunk);
          const dirLong = formatChunkDirection(playerCoord.cx, playerCoord.cy, resolved.chunk);
          const targetRegionName = step.targetRegion
            ? regions?.regions.find((r) => r.id === step.targetRegion)?.name
            : undefined;
          const targetDisplay =
            resolved.displayTargetName && targetRegionName && !resolved.displayTargetName.includes(targetRegionName)
              ? `${resolved.displayTargetName} · ${targetRegionName}`
              : resolved.displayTargetName || targetRegionName || `(${resolved.chunk[0]},${resolved.chunk[1]})`;

          return (
            <button
              key={step.id}
              type="button"
              className={`quest-board-item ${isTracked ? "tracked" : ""}`}
              title={isTracked ? "当前追踪目标（点击手账查看详情）" : "点击切换小地图与指引到此任务"}
              onClick={() => onPinQuest(step.id)}
            >
              <div className="quest-board-row">
                <span className="quest-board-cursor">{isTracked ? "▶" : "·"}</span>
                <span
                  className="quest-board-badge"
                  style={{ color: badgeColor, borderColor: badgeColor }}
                >
                  {badgeText}
                </span>
                <span className="quest-board-title">{step.title}</span>
                <span className="quest-board-dir">{dirShort}</span>
              </div>
              {isTracked && (
                <div className="quest-board-sub">
                  <span>→ {targetDisplay}</span>
                  <span>{dirLong}</span>
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface GensokyoJournalDrawerProps {
  story: StoryData | null;
  dynamicQuests?: QuestStep[];
  flags: Record<string, boolean>;
  playerCoord: { cx: number; cy: number; tx: number; ty: number };
  pinnedQuestId: string | null;
  onPinQuest: (id: string) => void;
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
}

const ITEM_KIND_LABEL: Record<ItemDef["kind"], string> = {
  clue_item: "线索物",
  charm: "符札",
  material: "素材",
  key_item: "关键道具",
};

export function GensokyoJournalDrawer(props: GensokyoJournalDrawerProps) {
  const {
    story, dynamicQuests, flags, playerCoord, pinnedQuestId, onPinQuest, inventory, clues, dialogueLog,
    compiledMechanics, compiledPanels, gaugeValues,
    activeTab, onChangeTab, onClose, onExecuteMechanicAction, onOpenSource,
  } = props;

  const dialogueBodyRef = useRef<HTMLDivElement>(null);
  const spokenCount = dialogueLog.filter((t) => t.role !== "divider").length;

  useEffect(() => {
    if (activeTab === "dialogue" && dialogueBodyRef.current) {
      dialogueBodyRef.current.scrollTop = dialogueBodyRef.current.scrollHeight;
    }
  }, [activeTab, dialogueLog.length]);

  const questOverridePanel = Object.values(compiledPanels).find((p) => p.overrideSlot === "quests") ?? null;
  const mechanicsList = Object.values(compiledMechanics);
  const questChain = mergeQuestSteps(story?.questChain, dynamicQuests);
  const { active: activeQuests, completed: completedQuests } = partitionVisibleQuests(questChain, flags);
  const trackedStep = pickTrackedQuestStep(questChain, flags, pinnedQuestId);

  return (
    <div className="pixel-panel hud-drawer journal-drawer">
      <div className="journal-header">
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, color: "var(--gold)", fontSize: 15 }}>
            {questOverridePanel ? questOverridePanel.title : "幻想乡手账"}
          </span>
          {questOverridePanel && (
            <span className="tag-pill" style={{ margin: 0, fontSize: 10.5 }}>🤖 Agent 覆写</span>
          )}
        </div>
        <button className="pixel-btn" style={{ padding: "2px 8px", fontSize: 11 }} onClick={onClose}>
          关闭 [J/Esc]
        </button>
      </div>

      {/* 若 Agent 通过 ui/*.ui.ts 声明 overrideSlot: "quests"，优先展示其覆写内容 */}
      {questOverridePanel && (
        <div className="journal-override-box">
          {questOverridePanel.subtitle && (
            <div style={{ fontSize: 11.5, color: "var(--parchment-dim)", marginBottom: 6 }}>
              {questOverridePanel.subtitle}
            </div>
          )}
          {renderPanelSections(questOverridePanel.sections, {
            panel: questOverridePanel,
            compiledMechanics,
            gaugeValues,
            inventory,
            clues,
            story,
            flags,
            onExecuteMechanicAction,
          })}
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
            <button
              className="pixel-btn"
              style={{ fontSize: 11, padding: "3px 8px" }}
              onClick={() => onOpenSource(`ui/${questOverridePanel.id}.ui.ts`)}
            >
              查看覆写源码 (ui/{questOverridePanel.id}.ui.ts)
            </button>
          </div>
        </div>
      )}

      {/* 4 个简洁页签 */}
      <div className="journal-tabs">
        <button
          className={`pixel-btn journal-tab-btn ${activeTab === "story" ? "primary" : ""}`}
          onClick={() => onChangeTab("story")}
        >
          主线与目标
        </button>
        <button
          className={`pixel-btn journal-tab-btn ${activeTab === "mechanics" ? "primary" : ""}`}
          onClick={() => onChangeTab("mechanics")}
        >
          机制与规则{mechanicsList.length > 0 ? ` (${mechanicsList.length})` : ""}
        </button>
        <button
          className={`pixel-btn journal-tab-btn ${activeTab === "clues" ? "primary" : ""}`}
          onClick={() => onChangeTab("clues")}
        >
          调查线索{clues.length > 0 ? ` (${clues.length})` : ""}
        </button>
        <button
          className={`pixel-btn journal-tab-btn ${activeTab === "inventory" ? "primary" : ""}`}
          onClick={() => onChangeTab("inventory")}
        >
          行囊物品{inventory.length > 0 ? ` (${inventory.length})` : ""}
        </button>
        <button
          className={`pixel-btn journal-tab-btn ${activeTab === "dialogue" ? "primary" : ""}`}
          onClick={() => onChangeTab("dialogue")}
        >
          对话历史{spokenCount > 0 ? ` (${spokenCount})` : ""}
        </button>
      </div>

      {/* Tab 1: 主线与目标 */}
      {activeTab === "story" && (
        <div className="journal-tab-body">
          {story ? (
            <>
              <div className="trace-item run" style={{ marginBottom: 8 }}>
                <div style={{ fontWeight: 700, color: "var(--gold)", fontSize: 13.5 }}>{story.title}</div>
                {story.premise && (
                  <div style={{ color: "var(--parchment)", marginTop: 4, lineHeight: 1.55 }}>{story.premise}</div>
                )}
              </div>
              {activeQuests.length > 0 || completedQuests.length > 0 ? (
                <div>
                  {activeQuests.length > 0 && (
                    <div style={{ marginBottom: 10 }}>
                      <div style={{ fontSize: 11.5, color: "var(--parchment-dim)", marginBottom: 5 }}>
                        进行中（点击可切换小地图追踪）：
                      </div>
                      {activeQuests.map((step) => {
                        const isTracked = trackedStep?.id === step.id;
                        const tm = TRACK_META[step.track ?? "main"];
                        return (
                          <div
                            key={step.id}
                            className={`trace-item ${isTracked ? "run" : ""}`}
                            style={{ cursor: "pointer" }}
                            onClick={() => onPinQuest(step.id)}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                                <span style={{ fontSize: 10, padding: "1px 5px", border: `1px solid ${tm.color}`, color: tm.color, borderRadius: 3 }}>
                                  {tm.label}
                                </span>
                                <b style={{ color: isTracked ? "var(--gold)" : "var(--parchment)" }}>
                                  {isTracked ? "▶ " : ""}{step.title}
                                </b>
                                {step.group && (
                                  <span style={{ fontSize: 10.5, color: "var(--parchment-dim)" }}>· {step.group}</span>
                                )}
                              </div>
                              <span style={{ fontSize: 10.5, color: "var(--parchment-dim)", whiteSpace: "nowrap" }}>
                                ({step.targetChunk[0]},{step.targetChunk[1]})
                              </span>
                            </div>
                            {step.description && (
                              <div style={{ color: "var(--parchment-dim)", marginTop: 3, lineHeight: 1.45 }}>{step.description}</div>
                            )}
                            <div style={{ display: "flex", justifyContent: "space-between", gap: 6, marginTop: 4, fontSize: 11, color: isTracked ? "var(--gold)" : "var(--parchment-dim)" }}>
                              <span>{step.hint}</span>
                              <span style={{ whiteSpace: "nowrap" }}>
                                🧭 {formatChunkDirection(playerCoord.cx, playerCoord.cy, step.targetChunk)}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {completedQuests.length > 0 && (
                    <div>
                      <div style={{ fontSize: 11.5, color: "var(--parchment-dim)", marginBottom: 5 }}>
                        已完成（{completedQuests.length}）：
                      </div>
                      {completedQuests.map((step) => {
                        const tm = TRACK_META[step.track ?? "main"];
                        return (
                          <div key={step.id} className="trace-item ok" style={{ opacity: 0.78 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6 }}>
                              <b style={{ color: "var(--jade)" }}>
                                ✔ [{tm.label}] {step.title}
                              </b>
                              <span style={{ fontSize: 10.5, color: "var(--parchment-dim)", whiteSpace: "nowrap" }}>
                                ({step.targetChunk[0]},{step.targetChunk[1]})
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                story.chapters?.slice(0, 1).map((ch) => (
                  <div key={ch.id} className="trace-item">
                    <div><b>{ch.title}</b></div>
                    <div style={{ color: "var(--parchment-dim)", marginTop: 2 }}>{ch.summary}</div>
                  </div>
                ))
              )}
            </>
          ) : (
            <div style={{ fontSize: 12.5, color: "var(--parchment-dim)", padding: "12px 4px", lineHeight: 1.6 }}>
              手账尚为空白。探索幻想乡并与人物交谈后，见闻与主线将随世界演化自动记录于此。
            </div>
          )}
        </div>
      )}

      {/* Tab 2: 机制与规则（直连 Rulesmith 生成的全部机制） */}
      {activeTab === "mechanics" && (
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
      {activeTab === "clues" && (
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
      {activeTab === "inventory" && (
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
      {activeTab === "dialogue" && (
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
