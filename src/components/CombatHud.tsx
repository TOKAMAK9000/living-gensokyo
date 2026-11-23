/**
 * 大地图《奇奇怪界》式即时动作战斗轻量状态 HUD。
 */

import "../combat.css";
import { OverworldCombatSnapshot } from "../engine/overworldCombat";

export interface CombatHudProps {
  character: "reimu" | "marisa";
  snapshot: OverworldCombatSnapshot;
  visible?: boolean;
}

export function CombatHud({ character, snapshot, visible = true }: CombatHudProps) {
  if (!visible) return null;

  const hpPct = Math.max(0, Math.min(100, (snapshot.hp / Math.max(1, snapshot.maxHp)) * 100));
  const spiritPct = Math.max(0, Math.min(100, (snapshot.spirit / Math.max(1, snapshot.maxSpirit)) * 100));
  const lowHp = hpPct <= 30;
  const roleLabel = character === "marisa" ? "✦ 魔理沙" : "⛩ 灵梦";
  const meleeLabel = character === "marisa" ? "扫帚消弹" : "拂尘消弹";

  return (
    <div
      className="combat-hud"
      data-testid="combat-hud"
      data-hp={Math.round(snapshot.hp)}
      data-max-hp={Math.round(snapshot.maxHp)}
      data-spirit={Math.round(snapshot.spirit)}
      data-enemies={snapshot.activeEnemyCount}
      data-local-enemies={snapshot.localEnemyCount}
      data-player-bullets={snapshot.playerBulletCount}
      data-enemy-bullets={snapshot.enemyBulletCount}
    >
      <div className="combat-hud-top">
        <span className="combat-hud-role">{roleLabel}</span>
        {snapshot.localEnemyCount > 0 ? (
          <span className="combat-hud-enemies">⚔ 敌影 ×{snapshot.localEnemyCount}</span>
        ) : (
          <span style={{ fontSize: "10px", color: "var(--parchment-dim, #bfae94)" }}>
            {snapshot.isDodging ? "残影闪避" : "境内平稳"}
          </span>
        )}
      </div>

      <div className="combat-bar-row">
        <span className="combat-bar-label">体力</span>
        <div className="combat-bar-track">
          <div className={`combat-bar-fill hp${lowHp ? " low" : ""}`} style={{ width: `${hpPct}%` }} />
        </div>
        <span className="combat-bar-val">
          {Math.ceil(snapshot.hp)}/{snapshot.maxHp}
        </span>
      </div>

      <div className="combat-bar-row">
        <span className="combat-bar-label">灵力</span>
        <div className="combat-bar-track">
          <div className="combat-bar-fill spirit" style={{ width: `${spiritPct}%` }} />
        </div>
        <span className="combat-bar-val">
          {Math.floor(snapshot.spirit)}/{snapshot.maxSpirit}
        </span>
      </div>

      <div className="combat-hud-keys">
        <span>
          <kbd>Z</kbd>射击
        </span>
        <span>
          <kbd>X</kbd>
          {meleeLabel}
        </span>
        <span>
          <kbd>C</kbd>闪避
        </span>
      </div>
    </div>
  );
}
