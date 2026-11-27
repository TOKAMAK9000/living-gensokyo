/**
 * 东方 Project 传统纵版 Boss STG 弹幕战全屏覆盖组件。
 *
 * 严格遵守 seed/SEED_SCOPE.md 与 AF-4：
 * - 零预设 Boss、零“跳过/自动获胜”按钮；一切阶段与弹幕完全由 Agent 传入的 EncounterDef 驱动。
 * - 完整接管 WASD/方向键、Shift（低速+判定点）、Z（连续射击）、X（符卡清弹炸弹），
 *   并在挂载与卸载时干净清理键盘状态，不向底层大地图泄漏任何输入。
 */

import { useEffect, useRef, useState } from "preact/hooks";
import "../combat.css";
import {
  STG_HEIGHT,
  STG_WIDTH,
  StgBattleResult,
  StgEncounterInput,
  StgEngine,
  StgSnapshot,
} from "../engine/stgEngine";

import { CombatRuleModifiers } from "../../shared/world/types";

export interface StgBattleOverlayProps {
  encounter: StgEncounterInput;
  character: "reimu" | "marisa";
  combatModifiers?: CombatRuleModifiers | null;
  onVictory: (result: StgBattleResult) => void;
  onRetreat: (result: StgBattleResult) => void;
  onSnapshotChange?: (snapshot: StgSnapshot) => void;
}

export function StgBattleOverlay({
  encounter,
  character,
  combatModifiers,
  onVictory,
  onRetreat,
  onSnapshotChange,
}: StgBattleOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<StgEngine | null>(null);
  const keysRef = useRef<Set<string>>(new Set());
  const statusChangedAtRef = useRef<number>(0);
  const onSnapshotChangeRef = useRef(onSnapshotChange);
  const onVictoryRef = useRef(onVictory);
  const onRetreatRef = useRef(onRetreat);
  onSnapshotChangeRef.current = onSnapshotChange;
  onVictoryRef.current = onVictory;
  onRetreatRef.current = onRetreat;

  const [snap, setSnap] = useState<StgSnapshot>(() => {
    const tmp = new StgEngine(encounter, character);
    tmp.setRuleModifiers(combatModifiers);
    return tmp.getSnapshot();
  });

  useEffect(() => {
    engineRef.current?.setRuleModifiers(combatModifiers);
  }, [combatModifiers]);

  useEffect(() => {
    const engine = new StgEngine(encounter, character);
    engine.setRuleModifiers(combatModifiers);
    engineRef.current = engine;
    const keys = keysRef.current;
    keys.clear();
    statusChangedAtRef.current = 0;

    const pushSnapshot = () => {
      const cur = engine.getSnapshot();
      setSnap(cur);
      onSnapshotChangeRef.current?.(cur);
      return cur;
    };

    const syncKeys = () => {
      if (engine.paused || engine.status !== "playing") {
        engine.setInput({
          up: false,
          down: false,
          left: false,
          right: false,
          focus: false,
          shoot: false,
          bomb: false,
        });
        return;
      }
      engine.setInput({
        up: keys.has("w") || keys.has("arrowup"),
        down: keys.has("s") || keys.has("arrowdown"),
        left: keys.has("a") || keys.has("arrowleft"),
        right: keys.has("d") || keys.has("arrowright"),
        focus: keys.has("shift"),
        shoot: keys.has("z") || keys.has("j") || keys.has(" "),
        bomb: keys.has("x") || keys.has("k"),
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();

      // R3-6：战斗中按 Esc 切换暂停菜单（不泄漏到底层大地图）
      if (k === "escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && engine.status === "playing") {
          engine.setPaused(!engine.paused);
          keys.clear();
          syncKeys();
          pushSnapshot();
        }
        return;
      }

      // R3-6：胜负结算界面支持 Enter / Space 快捷确认（带 0.5s 防误触保护）
      if ((k === "enter" || k === " ") && (engine.status === "victory" || engine.status === "defeat")) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && performance.now() - statusChangedAtRef.current >= 500) {
          if (engine.status === "victory") {
            onVictoryRef.current(engine.getResult());
          } else {
            engine.reset();
            statusChangedAtRef.current = 0;
            keys.clear();
            syncKeys();
            pushSnapshot();
          }
        }
        return;
      }

      if (
        k === "w" || k === "a" || k === "s" || k === "d" ||
        k === "arrowup" || k === "arrowdown" || k === "arrowleft" || k === "arrowright" ||
        k === "shift" || k === "z" || k === "x" || k === " "
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
      keys.add(k);
      syncKeys();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      keys.delete(e.key.toLowerCase());
      syncKeys();
    };

    const onBlur = () => {
      keys.clear();
      syncKeys();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);

    const initial = pushSnapshot();

    let rafId = 0;
    let lastTs = performance.now();
    let lastUiSync = 0;
    let lastStatus = initial.status;
    let lastPhase = initial.phaseIndex;
    let lastLives = initial.lives;
    let lastBombs = initial.bombs;
    let lastFocused = initial.focused;
    let lastPaused = initial.paused;

    const frame = (ts: number) => {
      const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;

      engine.update(dt);
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (ctx) {
        engine.render(ctx);
      }

      const cur = engine.getSnapshot();
      if (cur.status !== lastStatus && (cur.status === "victory" || cur.status === "defeat")) {
        statusChangedAtRef.current = performance.now();
        keys.clear();
        syncKeys();
      }
      const urgentChange =
        cur.status !== lastStatus ||
        cur.phaseIndex !== lastPhase ||
        cur.lives !== lastLives ||
        cur.bombs !== lastBombs ||
        cur.focused !== lastFocused ||
        cur.paused !== lastPaused;

      if (urgentChange || ts - lastUiSync >= 55) {
        lastUiSync = ts;
        lastStatus = cur.status;
        lastPhase = cur.phaseIndex;
        lastLives = cur.lives;
        lastBombs = cur.bombs;
        lastFocused = cur.focused;
        lastPaused = cur.paused;
        setSnap(cur);
        onSnapshotChangeRef.current?.(cur);
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      keys.clear();
      engineRef.current = null;
    };
  }, [encounter, character]);

  const handleResume = () => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setPaused(false);
    keysRef.current.clear();
    const cur = engine.getSnapshot();
    setSnap(cur);
    onSnapshotChangeRef.current?.(cur);
  };

  const handleRetry = () => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.reset();
    statusChangedAtRef.current = 0;
    keysRef.current.clear();
    const fresh = engine.getSnapshot();
    setSnap(fresh);
    onSnapshotChangeRef.current?.(fresh);
  };

  const handleVictoryContinue = () => {
    const engine = engineRef.current;
    if (engine) {
      onVictory(engine.getResult());
    }
  };

  const handleDefeatRetreat = () => {
    const engine = engineRef.current;
    if (engine) {
      onRetreat(engine.getResult());
    }
  };

  const hpPct = snap.isSurvival ? 100 : Math.max(0, Math.min(100, (snap.bossHp / Math.max(1, snap.bossMaxHp)) * 100));
  const remainingPhases = Math.max(0, snap.phaseCount - snap.phaseIndex - 1);
  const phaseStars =
    snap.spellCardsRemaining > 8
      ? `★×${snap.spellCardsRemaining}`
      : snap.spellCardsRemaining > 0
        ? "★".repeat(snap.spellCardsRemaining)
        : remainingPhases > 0
          ? "◇".repeat(Math.min(remainingPhases, 8))
          : "";
  const livesPips = "♥".repeat(Math.max(0, snap.lives));
  const bombsPips = "✦".repeat(Math.max(0, snap.bombs));

  return (
    <div
      className="stg-backdrop"
      data-testid="stg-battle-overlay"
      data-status={snap.status}
      data-phase={snap.phaseIndex}
      data-boss-hp={Math.round(snap.bossHp)}
      data-lives={snap.lives}
      data-bombs={snap.bombs}
      data-graze={snap.graze}
      data-focused={snap.focused ? "true" : "false"}
      data-paused={snap.paused ? "true" : "false"}
    >
      <div className="stg-shell">
        {/* 左侧：东方经典 384×448 纵版弹幕战区 */}
        <div className="stg-arena-wrap">
          <canvas
            ref={canvasRef}
            width={STG_WIDTH}
            height={STG_HEIGHT}
            className="stg-canvas"
          />

          {/* 顶部 Boss 血条、残余阶段星与符卡名 */}
          <div className="stg-boss-bar-overlay">
            <div className="stg-boss-header-row">
              <span className="stg-boss-name-tag">
                <span>{snap.bossName}</span>
                {phaseStars && <span className="stg-phase-stars">{phaseStars}</span>}
              </span>
              <span className={`stg-timer-badge${snap.phaseTimeLeft <= 8 ? " urgent" : ""}`}>
                {Math.ceil(snap.phaseTimeLeft).toString().padStart(2, "0")}
              </span>
            </div>
            <div className="stg-hp-track">
              <div
                className={`stg-hp-fill${snap.isSpellCard ? " spell" : ""}`}
                style={{ width: `${hpPct}%` }}
              />
            </div>
            {snap.isSpellCard && snap.phaseName && (
              <div className="stg-spell-name-pill">
                {snap.isSurvival ? "⏳ 耐久 · " : ""}
                {snap.phaseName}
              </div>
            )}
          </div>

          {/* 符卡宣言 Cut-In 横幅 */}
          {snap.spellCutInActive && snap.phaseName && (
            <div className="stg-cutin" data-testid="stg-spell-cutin">
              <span className="stg-cutin-tag">
                {snap.isSurvival ? "SURVIVAL SPELL CARD" : "SPELL CARD DECLARATION"}
              </span>
              <span className="stg-cutin-title">{snap.phaseName}</span>
              {snap.flavorText && (
                <span style={{ fontSize: "11px", opacity: 0.85, marginTop: "2px" }}>{snap.flavorText}</span>
              )}
            </div>
          )}

          {/* R3-6：Esc 战斗暂停菜单（冻结弹幕与计时，零意外丢进度） */}
          {snap.status === "playing" && snap.paused && (
            <div className="stg-result-overlay stg-pause-overlay" data-testid="stg-pause-modal">
              <div className="stg-result-card">
                <div className="stg-result-title">⏸ 弾幕決闘 · 暂停</div>
                <div style={{ fontSize: "12px", color: "var(--parchment-dim, #bfae94)" }}>
                  按 Esc 或点击下方按钮继续当前阶段。
                </div>
                <div className="stg-result-actions">
                  <button
                    type="button"
                    className="pixel-btn primary"
                    data-testid="stg-pause-resume"
                    onClick={handleResume}
                  >
                    继续弹幕战
                  </button>
                  <button
                    type="button"
                    className="pixel-btn"
                    data-testid="stg-pause-retry"
                    onClick={handleRetry}
                  >
                    原地重试
                  </button>
                  <button
                    type="button"
                    className="pixel-btn"
                    data-testid="stg-pause-retreat"
                    onClick={handleDefeatRetreat}
                  >
                    撤回大地图整备
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 胜利结算 */}
          {snap.status === "victory" && (
            <div className="stg-result-overlay" data-testid="stg-victory-modal">
              <div className="stg-result-card">
                <div className="stg-result-title">✦ 符卡决斗胜利 ✦</div>
                <div style={{ fontSize: "12.5px", color: "var(--parchment-dim, #bfae94)" }}>
                  成功击破「{snap.bossName}」的弹幕攻势！
                </div>
                <div className="stg-result-stats">
                  <span>得分</span>
                  <strong style={{ textAlign: "right", fontFamily: "var(--font-mono, monospace)" }}>
                    {snap.score.toLocaleString()}
                  </strong>
                  <span>擦弹 Graze</span>
                  <strong style={{ textAlign: "right", fontFamily: "var(--font-mono, monospace)" }}>
                    {snap.graze}
                  </strong>
                  <span>收卡 Spell</span>
                  <strong style={{ textAlign: "right", fontFamily: "var(--font-mono, monospace)" }}>
                    {snap.spellCardsCaptured}
                  </strong>
                  <span>耗时</span>
                  <strong style={{ textAlign: "right", fontFamily: "var(--font-mono, monospace)" }}>
                    {snap.elapsedSec.toFixed(1)}s
                  </strong>
                </div>
                <div className="stg-result-actions">
                  <button
                    type="button"
                    className="pixel-btn primary"
                    data-testid="stg-victory-continue"
                    onClick={handleVictoryContinue}
                  >
                    继续探索幻想乡 [Enter]
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 败北结算（温和 RPG 选择：原地重试 或 撤回大地图整备，绝不损档） */}
          {snap.status === "defeat" && (
            <div className="stg-result-overlay" data-testid="stg-defeat-modal">
              <div className="stg-result-card">
                <div className="stg-result-title defeat">满身疮痍 · 暂退结界</div>
                <div style={{ fontSize: "12px", color: "var(--parchment-dim, #bfae94)" }}>
                  残机已耗尽。可以立即重振旗鼓再战，或暂撤大地图整备后再来。
                </div>
                <div className="stg-result-stats">
                  <span>得分</span>
                  <strong style={{ textAlign: "right", fontFamily: "var(--font-mono, monospace)" }}>
                    {snap.score.toLocaleString()}
                  </strong>
                  <span>擦弹 Graze</span>
                  <strong style={{ textAlign: "right", fontFamily: "var(--font-mono, monospace)" }}>
                    {snap.graze}
                  </strong>
                </div>
                <div className="stg-result-actions">
                  <button
                    type="button"
                    className="pixel-btn primary"
                    data-testid="stg-defeat-retry"
                    onClick={handleRetry}
                  >
                    原地重试 [Enter]
                  </button>
                  <button
                    type="button"
                    className="pixel-btn"
                    data-testid="stg-defeat-retreat"
                    onClick={handleDefeatRetreat}
                  >
                    撤回大地图整备
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 右侧：东方经典纵版侧栏 */}
        <aside className="stg-sidebar">
          <div className="stg-side-head">
            <div className="stg-side-kicker">SPELL CARD DUEL · 弾幕決闘</div>
            <div className="stg-side-boss">{snap.bossName}</div>
            {snap.bossTitle && <div className="stg-side-title">{snap.bossTitle}</div>}
          </div>

          <div className="stg-stat-grid">
            <div className="stg-stat-row">
              <span className="stg-stat-label">阶段 Phase</span>
              <span className="stg-stat-value">
                {snap.phaseIndex + 1} / {snap.phaseCount}
              </span>
            </div>
            <div className="stg-stat-row">
              <span className="stg-stat-label">得分 Score</span>
              <span className="stg-stat-value">{snap.score.toLocaleString()}</span>
            </div>
            <div className="stg-stat-row">
              <span className="stg-stat-label">擦弹 Graze</span>
              <span className="stg-stat-value">{snap.graze}</span>
            </div>
            <div className="stg-stat-row">
              <span className="stg-stat-label">残机 Player</span>
              <span className="stg-pips lives">{livesPips || "—"}</span>
            </div>
            <div className="stg-stat-row">
              <span className="stg-stat-label">符卡 Spell</span>
              <span className="stg-pips bombs">{bombsPips || "—"}</span>
            </div>
            <div className="stg-stat-row">
              <span className="stg-stat-label">灵力 Power</span>
              <span className="stg-stat-value">{snap.power.toFixed(2)} / 4.00</span>
            </div>
          </div>

          <div className="stg-status-pills">
            {snap.isSurvival && <span className="stg-pill focus">⏳ 耐久符卡 · 撑过倒计时收卡</span>}
            {snap.enraged && <span className="stg-pill bomb">🔥 终盘发狂 · 弹幕加速中</span>}
            {snap.focused && <span className="stg-pill focus">◉ FOCUS 低速判定显示</span>}
            {snap.bombActive && <span className="stg-pill bomb">✦ SPELL CARD 发动中</span>}
            {!snap.focused && !snap.bombActive && !snap.isSurvival && !snap.enraged && (
              <span className="stg-pill">
                {character === "marisa" ? "✦ 雾雨魔理沙" : "⛩ 博丽灵梦"} · 出击中
              </span>
            )}
          </div>

          <div className="stg-controls">
            <div className="stg-controls-title">操作指南</div>
            <div className="stg-control-row">
              <span>移动回避</span>
              <kbd>WASD / ↑↓←→</kbd>
            </div>
            <div className="stg-control-row">
              <span>低速 + 判定点</span>
              <kbd>Shift</kbd>
            </div>
            <div className="stg-control-row">
              <span>连续射击</span>
              <kbd>Z</kbd>
            </div>
            <div className="stg-control-row">
              <span>符卡清弹炸弹</span>
              <kbd>X</kbd>
            </div>
            <div className="stg-control-row">
              <span>暂停 / 撤退</span>
              <kbd>Esc</kbd>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
