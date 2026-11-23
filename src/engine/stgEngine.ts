/**
 * 东方 Project 传统纵版 STG Boss 弹幕战引擎（纯运行底座，零预设 Boss 实例）。
 *
 * 严格遵守 seed/SEED_SCOPE.md 与 AF-4：
 * - 全部 Boss 阶段与符卡配置完全由 Agent 编写的 `EncounterDef` / `start_battle` 载荷驱动。
 * - 真·东方核心机制：
 *   1. `Shift` 低速聚焦模式：移速降至约 44%、显示中心发光判定点与旋转光环、火力收束。
 *   2. `Z` 连续射击：灵梦追踪御札+封魔针 / 魔理沙宽幅星弹+聚焦激光导弹，实打实命中 Boss 判定盒扣血。
 *   3. `X` 符卡炸弹（Bomb）：扣减炸弹数、赋予无敌、全屏符卡演出、真实清除所有敌弹并化作得分星与 Boss 伤害。
 *   4. 擦弹（Graze）：同心圆判定（外圈擦弹半径 19px > 内圈致死判定半径 3px），每颗敌弹仅擦弹一次，
 *      迸发金色火花并提升 Graze / Score / Power。
 *   5. 多阶段 Boss 符卡宣言 Cut-In、切阶段清弹、8 种真实可用弹幕原语
 *      （ring / spiral / aimed / fan / laser / rain / burst / freeze）。
 * - 更新逻辑零 DOM 依赖，可在 Vitest 环境中精确无头仿真验证。
 */

import {
  DanmakuPatternDef,
  DanmakuPatternType,
  EncounterDef,
  SpellCardPhaseDef,
  WorldEntity,
} from "../../shared/world/types";

export const STG_WIDTH = 384;
export const STG_HEIGHT = 448;

export const PLAYER_HITBOX_RADIUS = 3.0;
export const PLAYER_GRAZE_RADIUS = 19.0;
export const BOSS_HITBOX_RADIUS = 24.0;
export const PLAYER_SPEED_UNFOCUSED = 200;
export const PLAYER_SPEED_FOCUSED = 88;

export type StgPatternKind = DanmakuPatternType;

export interface StgPatternInput extends Partial<DanmakuPatternDef> {
  kind?: StgPatternKind;
  arms?: number;
  spreadDeg?: number;
  spreadRad?: number;
  spinRate?: number;
  accent?: string;
  aimAtPlayer?: boolean;
}

export interface StgPhaseInput extends Omit<SpellCardPhaseDef, "isSpellCard" | "durationSec" | "patterns" | "moveStyle"> {
  isSpellCard?: boolean;
  durationSec?: number;
  patterns?: StgPatternInput[];
  moveStyle?: SpellCardPhaseDef["moveStyle"] | "dash" | "orbit" | string;
}

export interface StgEncounterInput extends Omit<EncounterDef, "phases" | "victoryFlag"> {
  phases: StgPhaseInput[];
  victoryFlag?: string;
}

export interface StgInputState {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  focus: boolean;
  shoot: boolean;
  bomb: boolean;
}

export interface StgBullet {
  id: number;
  owner: "player" | "enemy";
  shape: "orb" | "rice" | "star" | "amulet" | "needle" | "crystal" | "petal";
  x: number;
  y: number;
  vx: number;
  vy: number;
  ax: number;
  ay: number;
  radius: number;
  damage: number;
  color: string;
  coreColor: string;
  angle: number;
  grazed: boolean;
  homing?: boolean;
  homingTurnRate?: number;
  age: number;
  /** 仅 freeze 弹幕使用：冻结阶段计时器 */
  freezeAt?: number;
  unfreezeAt?: number;
  frozen?: boolean;
  unfrozen?: boolean;
  postFreezeSpeed?: number;
}

export interface StgLaser {
  id: number;
  x: number;
  y: number;
  angle: number;
  length: number;
  width: number;
  color: string;
  age: number;
  telegraphSec: number;
  activeSec: number;
  grazed: boolean;
}

export interface StgStarItem {
  x: number;
  y: number;
  vx: number;
  vy: number;
  value: number;
  color: string;
  age: number;
}

export interface StgParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  size: number;
  age: number;
  life: number;
}

export interface StgSnapshot {
  active: boolean;
  encounterId: string;
  bossName: string;
  bossTitle: string;
  status: "intro" | "playing" | "victory" | "defeat";
  paused: boolean;
  phaseIndex: number;
  phaseCount: number;
  phaseName: string;
  isSpellCard: boolean;
  spellCutInActive: boolean;
  bossHp: number;
  bossMaxHp: number;
  phaseTimeLeft: number;
  playerX: number;
  playerY: number;
  focused: boolean;
  hitboxVisible: boolean;
  shooting: boolean;
  bombActive: boolean;
  invulnerable: boolean;
  lives: number;
  maxLives: number;
  bombs: number;
  maxBombs: number;
  power: number;
  graze: number;
  score: number;
  enemyBulletCount: number;
  playerBulletCount: number;
  laserCount: number;
  elapsedSec: number;
  spellCardsCaptured: number;
  phaseBreakFlashAlpha: number;
}

export interface StgBattleResult {
  encounterId: string;
  bossName: string;
  victory: boolean;
  score: number;
  graze: number;
  elapsedSec: number;
  livesRemaining: number;
  bombsRemaining: number;
  spellCardsCaptured: number;
  totalSpellCards: number;
}

interface PatternRuntime {
  def: StgPatternInput;
  cooldown: number;
  step: number;
  angle: number;
}

function resolvePatternKind(p: StgPatternInput): StgPatternKind {
  const raw = p.type ?? p.kind ?? "ring";
  const allowed: StgPatternKind[] = ["ring", "spiral", "aimed", "fan", "laser", "rain", "burst", "freeze"];
  return allowed.includes(raw) ? raw : "ring";
}

/** 严格尊重显式布尔值 `phase.isSpellCard`，仅在未定义时才按 `phase.name` 推断（R2-4） */
export function isPhaseSpellCard(phase: StgPhaseInput | undefined): boolean {
  if (!phase) return false;
  if (typeof phase.isSpellCard === "boolean") return phase.isSpellCard;
  return Boolean(phase.name);
}

function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export class StgEngine {
  public readonly encounter: StgEncounterInput;
  public readonly character: "reimu" | "marisa";

  public status: "intro" | "playing" | "victory" | "defeat" = "playing";
  public paused = false;
  public playerX = STG_WIDTH / 2;
  public playerY = STG_HEIGHT - 72;
  public bossX = STG_WIDTH / 2;
  public bossY = 104;
  public bossTargetX = STG_WIDTH / 2;
  public bossTargetY = 104;
  public bossMoveTimer = 0;
  public bossHitFlash = 0;

  public phaseIndex = 0;
  public bossHp = 100;
  public bossMaxHp = 100;
  public phaseTimeLeft = 30;
  public phaseElapsed = 0;
  public phaseClean = true;
  public spellCutInTimer = 0;
  public spellCutInTitle = "";
  public captureBannerTimer = 0;
  public captureBannerText = "";

  public lives = 3;
  public maxLives = 5;
  public bombs = 3;
  public maxBombs = 5;
  public power = 2.0;
  public graze = 0;
  public score = 0;
  public elapsedSec = 0;
  public spellCardsCaptured = 0;

  public invulnTimer = 1.2;
  public bombTimer = 0;
  public bombDamageTick = 0;
  public shotCooldown = 0;
  public screenShake = 0;
  public phaseBreakShakeTimer = 0;
  public phaseBreakFlashAlpha = 0;
  public bgScroll = 0;

  public input: StgInputState = {
    up: false,
    down: false,
    left: false,
    right: false,
    focus: false,
    shoot: false,
    bomb: false,
  };

  public bullets: StgBullet[] = [];
  public lasers: StgLaser[] = [];
  public stars: StgStarItem[] = [];
  public particles: StgParticle[] = [];

  private patternRuntimes: PatternRuntime[] = [];
  private nextId = 1;
  private prevBombPressed = false;

  constructor(encounter: StgEncounterInput, character: "reimu" | "marisa" = "reimu") {
    this.encounter = {
      ...encounter,
      phases: encounter.phases?.length
        ? encounter.phases
        : [{ name: encounter.bossName, isSpellCard: true, hp: 320, durationSec: 35, patterns: [{ type: "ring", count: 14, speed: 105, intervalMs: 900 }] }],
    };
    this.character = character;
    this.reset();
  }

  public reset(): void {
    this.status = "playing";
    this.paused = false;
    this.playerX = STG_WIDTH / 2;
    this.playerY = STG_HEIGHT - 72;
    this.bossX = STG_WIDTH / 2;
    this.bossY = 104;
    this.bossTargetX = STG_WIDTH / 2;
    this.bossTargetY = 104;
    this.bossMoveTimer = 0;
    this.bossHitFlash = 0;

    this.lives = 3;
    this.bombs = 3;
    this.power = 2.0;
    this.graze = 0;
    this.score = 0;
    this.elapsedSec = 0;
    this.spellCardsCaptured = 0;

    this.invulnTimer = 1.4;
    this.bombTimer = 0;
    this.bombDamageTick = 0;
    this.shotCooldown = 0;
    this.screenShake = 0;
    this.phaseBreakShakeTimer = 0;
    this.phaseBreakFlashAlpha = 0;
    this.prevBombPressed = false;
    this.captureBannerTimer = 0;

    this.bullets = [];
    this.lasers = [];
    this.stars = [];
    this.particles = [];
    this.loadPhase(0, false);
  }

  private loadPhase(index: number, convertExistingBullets: boolean): void {
    if (convertExistingBullets) {
      this.convertEnemyBulletsToStars(120);
    } else {
      this.bullets = this.bullets.filter((b) => b.owner === "player");
      this.lasers = [];
    }

    const phase = this.encounter.phases[index];
    if (!phase) {
      this.status = "victory";
      this.convertEnemyBulletsToStars(250);
      return;
    }

    this.phaseIndex = index;
    this.bossMaxHp = Math.max(40, phase.hp || 300);
    this.bossHp = this.bossMaxHp;
    this.phaseTimeLeft = Math.max(8, phase.durationSec ?? 32);
    this.phaseElapsed = 0;
    this.phaseClean = true;
    // R3-4：切阶段/新符卡转场给予 ~0.65s 保护无敌帧，防止换阶段首帧暴毙
    if (index > 0) {
      this.invulnTimer = Math.max(this.invulnTimer, 0.65);
    }
    this.bossTargetX = STG_WIDTH / 2;
    this.bossTargetY = 104;
    this.bossMoveTimer = 0.6;

    const isSpell = isPhaseSpellCard(phase);
    if (isSpell && phase.name) {
      this.spellCutInTitle = phase.name;
      this.spellCutInTimer = 2.1;
    } else {
      this.spellCutInTitle = "";
      this.spellCutInTimer = 0;
    }

    const defs: StgPatternInput[] =
      phase.patterns && phase.patterns.length > 0
        ? phase.patterns
        : [{ type: "ring", count: 14, speed: 105, intervalMs: 900 }];

    this.patternRuntimes = defs.map((def, i) => ({
      def,
      cooldown: Math.max(0.25, (def.delayMs ?? i * 240) / 1000 + 0.35),
      step: 0,
      angle: i * 0.7,
    }));
  }

  public setInput(partial: Partial<StgInputState>): void {
    this.input = { ...this.input, ...partial };
  }

  /** R3-6：暂停/恢复 STG 弹幕战模拟（冻结子弹、移动、计时器与符卡倒计时） */
  public setPaused(paused: boolean): void {
    this.paused = paused;
  }

  /** X 键符卡炸弹：扣减炸弹数、赋予无敌、真实清除全部敌弹与激光并造成 Boss 重创 */
  public triggerBomb(): boolean {
    if (this.status !== "playing") return false;
    if (this.bombs <= 0 || this.bombTimer > 0) return false;

    this.bombs -= 1;
    this.phaseClean = false;
    this.bombTimer = 2.1;
    this.bombDamageTick = 0;
    this.invulnTimer = Math.max(this.invulnTimer, 3.0);
    this.screenShake = 8;

    const cleared = this.convertEnemyBulletsToStars(150);
    this.spawnParticles(this.playerX, this.playerY, this.character === "reimu" ? "#ff7799" : "#ffe46b", 26, 170, 0.75);

    // 立即爆发一段重击，剩余伤害在符卡持续期间平滑结算（平衡在单阶段 ~15%-22% 血量，避免一颗炸弹直接秒杀阶段）
    this.applyBossDamage(Math.min(Math.max(18, this.bossMaxHp * 0.08), 55));
    this.score += cleared * 100;
    return true;
  }

  private convertEnemyBulletsToStars(valuePerBullet: number): number {
    let count = 0;
    const kept: StgBullet[] = [];
    for (const b of this.bullets) {
      if (b.owner === "enemy") {
        count += 1;
        this.stars.push({
          x: b.x,
          y: b.y,
          vx: (Math.random() - 0.5) * 40,
          vy: -35 - Math.random() * 25,
          value: valuePerBullet,
          color: b.color,
          age: 0,
        });
        this.spawnParticles(b.x, b.y, "#fff1a8", 2, 50, 0.3);
      } else {
        kept.push(b);
      }
    }
    this.bullets = kept;
    if (this.lasers.length > 0) {
      count += this.lasers.length * 4;
      this.lasers = [];
    }
    return count;
  }

  public update(dtRaw: number): void {
    if (this.paused) return;
    const dt = Math.min(0.05, Math.max(0, dtRaw));
    this.bgScroll += dt * 42;
    this.updateParticlesAndStars(dt);

    if (this.screenShake > 0) this.screenShake = Math.max(0, this.screenShake - dt * 22);
    if (this.phaseBreakShakeTimer > 0) this.phaseBreakShakeTimer = Math.max(0, this.phaseBreakShakeTimer - dt);
    if (this.phaseBreakFlashAlpha > 0) this.phaseBreakFlashAlpha = Math.max(0, this.phaseBreakFlashAlpha - dt * 1.45);
    if (this.bossHitFlash > 0) this.bossHitFlash = Math.max(0, this.bossHitFlash - dt);
    if (this.spellCutInTimer > 0) this.spellCutInTimer = Math.max(0, this.spellCutInTimer - dt);
    if (this.captureBannerTimer > 0) this.captureBannerTimer = Math.max(0, this.captureBannerTimer - dt);

    if (this.status !== "playing") return;

    this.elapsedSec += dt;
    this.phaseElapsed += dt;
    this.phaseTimeLeft = Math.max(0, this.phaseTimeLeft - dt);
    if (this.invulnTimer > 0) this.invulnTimer = Math.max(0, this.invulnTimer - dt);

    // 1) 玩家移动（Shift 聚焦低速模式）
    let dx = 0;
    let dy = 0;
    if (this.input.left) dx -= 1;
    if (this.input.right) dx += 1;
    if (this.input.up) dy -= 1;
    if (this.input.down) dy += 1;
    if (dx !== 0 || dy !== 0) {
      const len = Math.hypot(dx, dy);
      dx /= len;
      dy /= len;
      const speed = this.input.focus ? PLAYER_SPEED_FOCUSED : PLAYER_SPEED_UNFOCUSED;
      this.playerX = Math.max(14, Math.min(STG_WIDTH - 14, this.playerX + dx * speed * dt));
      this.playerY = Math.max(20, Math.min(STG_HEIGHT - 16, this.playerY + dy * speed * dt));
    }

    // 2) X 键释放符卡炸弹（边沿触发防误连放）
    if (this.input.bomb && !this.prevBombPressed) {
      this.triggerBomb();
    }
    this.prevBombPressed = this.input.bomb;

    // 炸弹持续清弹 + 持续伤害
    if (this.bombTimer > 0) {
      this.bombTimer = Math.max(0, this.bombTimer - dt);
      if (this.bombTimer > 0.9) {
        this.convertEnemyBulletsToStars(100);
      }
      this.bombDamageTick += dt;
      if (this.bombDamageTick >= 0.18) {
        this.bombDamageTick -= 0.18;
        this.applyBossDamage(5);
      }
    }

    // 3) Z 键连续射击
    this.shotCooldown = Math.max(0, this.shotCooldown - dt);
    if (this.input.shoot && this.shotCooldown <= 0) {
      this.firePlayerVolley();
    }

    // 4) Boss 移动与弹幕发射
    this.updateBossMovement(dt);
    this.updatePatterns(dt);

    // 5) 弹幕物理、碰撞与擦弹判定
    this.updateBullets(dt);
    this.updateLasers(dt);

    // 6) 阶段切换判定（击破或计时归零）
    if (this.bossHp <= 0 || this.phaseTimeLeft <= 0) {
      const phase = this.encounter.phases[this.phaseIndex];
      const captured = Boolean(isPhaseSpellCard(phase) && this.bossHp <= 0 && this.phaseClean);
      if (captured) {
        this.spellCardsCaptured += 1;
        this.score += 25000;
        this.captureBannerText = `SPELL CARD BONUS +25,000`;
        this.captureBannerTimer = 2.0;
      }
      // R4-3：击破阶段与收卡时的街机感柔白金闪屏与轻微震屏回弹
      this.phaseBreakFlashAlpha = Math.max(this.phaseBreakFlashAlpha, captured ? 0.55 : 0.36);
      this.phaseBreakShakeTimer = Math.max(this.phaseBreakShakeTimer, captured ? 0.38 : 0.26);
      this.screenShake = Math.max(this.screenShake, captured ? 7.5 : 5.0);
      this.spawnParticles(this.bossX, this.bossY, "#ffe082", 28, 160, 0.7);
      if (this.phaseIndex + 1 < this.encounter.phases.length) {
        this.loadPhase(this.phaseIndex + 1, true);
      } else {
        this.convertEnemyBulletsToStars(250);
        this.status = "victory";
      }
    }
  }

  private applyBossDamage(amount: number): void {
    if (this.status !== "playing") return;
    this.bossHp = Math.max(0, this.bossHp - amount);
    this.bossHitFlash = 0.08;
    this.score += Math.round(amount * 15);
  }

  private firePlayerVolley(): void {
    const focused = this.input.focus;
    const pwrBonus = 1 + Math.floor(this.power) * 0.12;

    if (this.character === "reimu") {
      this.shotCooldown = 0.11;
      // 前方封魔针
      const needleOffsets = focused ? [-5, 5] : [-8, 8];
      for (const ox of needleOffsets) {
        this.bullets.push({
          id: this.nextId++,
          owner: "player",
          shape: "needle",
          x: this.playerX + ox,
          y: this.playerY - 12,
          vx: 0,
          vy: -540,
          ax: 0,
          ay: 0,
          radius: 4.5,
          damage: (focused ? 1.35 : 1.05) * pwrBonus,
          color: "#ff5c72",
          coreColor: "#fff4f6",
          angle: -Math.PI / 2,
          grazed: false,
          age: 0,
        });
      }
      // 追踪灵符（R3-4 经典灵梦 A 机：中央封魔针直线高伤，低速聚焦时两侧灵符仍保留温和追踪以便跟打巡游 Boss）
      const amuletSpecs = focused
        ? [
            { ox: -11, vx: -18, vy: -480, dmg: 0.95, homing: true, turnRate: 2.8 },
            { ox: 11, vx: 18, vy: -480, dmg: 0.95, homing: true, turnRate: 2.8 },
          ]
        : [
            { ox: -16, vx: -95, vy: -390, dmg: 0.75, homing: true, turnRate: 7.5 },
            { ox: 16, vx: 95, vy: -390, dmg: 0.75, homing: true, turnRate: 7.5 },
          ];
      for (const s of amuletSpecs) {
        this.bullets.push({
          id: this.nextId++,
          owner: "player",
          shape: "amulet",
          x: this.playerX + s.ox,
          y: this.playerY - 8,
          vx: s.vx,
          vy: s.vy,
          ax: 0,
          ay: 0,
          radius: 5.5,
          damage: s.dmg * pwrBonus,
          color: "#f8ede0",
          coreColor: "#d93640",
          angle: Math.atan2(s.vy, s.vx),
          grazed: false,
          homing: s.homing,
          homingTurnRate: s.turnRate,
          age: 0,
        });
      }
    } else {
      this.shotCooldown = 0.1;
      if (focused) {
        // 魔理沙聚焦：集中双束魔导导弹 + 中央星弹
        const offsets = [-9, 0, 9];
        for (const ox of offsets) {
          this.bullets.push({
            id: this.nextId++,
            owner: "player",
            shape: ox === 0 ? "star" : "needle",
            x: this.playerX + ox,
            y: this.playerY - 12,
            vx: 0,
            vy: ox === 0 ? -560 : -510,
            ax: 0,
            ay: -240,
            radius: 5.2,
            damage: 1.5 * pwrBonus,
            color: ox === 0 ? "#ffe36e" : "#7ee8fa",
            coreColor: "#ffffff",
            angle: -Math.PI / 2,
            grazed: false,
            age: 0,
          });
        }
      } else {
        // 魔理沙高速：五向宽幅星弹幕
        const angles = [-0.26, -0.13, 0, 0.13, 0.26];
        for (const a of angles) {
          const ang = -Math.PI / 2 + a;
          this.bullets.push({
            id: this.nextId++,
            owner: "player",
            shape: "star",
            x: this.playerX + Math.sin(a) * 14,
            y: this.playerY - 10,
            vx: Math.cos(ang) * 510,
            vy: Math.sin(ang) * 510,
            ax: 0,
            ay: 0,
            radius: 4.8,
            damage: 0.72 * pwrBonus,
            color: "#ffe36e",
            coreColor: "#fffde8",
            angle: ang,
            grazed: false,
            age: 0,
          });
        }
      }
    }
  }

  private updateBossMovement(dt: number): void {
    const phase = this.encounter.phases[this.phaseIndex];
    const style = phase?.moveStyle ?? "hover";

    if (style === "center") {
      this.bossTargetX = STG_WIDTH / 2;
      this.bossTargetY = 104;
    } else if (style === "figure8") {
      this.bossTargetX = STG_WIDTH / 2 + Math.sin(this.phaseElapsed * 0.9) * 108;
      this.bossTargetY = 104 + Math.sin(this.phaseElapsed * 1.8) * 28;
    } else if (style === "orbit") {
      this.bossTargetX = STG_WIDTH / 2 + Math.cos(this.phaseElapsed * 1.1) * 96;
      this.bossTargetY = 112 + Math.sin(this.phaseElapsed * 1.1) * 34;
    } else if (style === "patrol") {
      this.bossTargetX = STG_WIDTH / 2 + Math.sin(this.phaseElapsed * 0.85) * 124;
      this.bossTargetY = 96;
    } else if (style === "chase") {
      this.bossTargetX = Math.max(48, Math.min(STG_WIDTH - 48, this.playerX));
      this.bossTargetY = 92 + Math.sin(this.phaseElapsed * 1.4) * 22;
    } else {
      this.bossMoveTimer -= dt;
      if (this.bossMoveTimer <= 0) {
        this.bossMoveTimer = style === "dash" || style === "teleport" ? 1.6 : 2.6;
        const marginX = 64;
        const spanX = STG_WIDTH - marginX * 2;
        const seed = Math.sin(this.phaseElapsed * 3.7 + this.phaseIndex * 1.9) * 0.5 + 0.5;
        this.bossTargetX = marginX + seed * spanX;
        this.bossTargetY = 82 + ((Math.cos(this.phaseElapsed * 2.3) * 0.5 + 0.5) * 54);
        if (style === "teleport") {
          this.spawnParticles(this.bossX, this.bossY, "#d8b4ff", 12, 95, 0.35);
          this.bossX = this.bossTargetX;
          this.bossY = this.bossTargetY;
          this.spawnParticles(this.bossX, this.bossY, "#fff2a6", 12, 95, 0.35);
        }
      }
    }

    const follow = style === "dash" ? 4.8 : 2.8;
    this.bossX += (this.bossTargetX - this.bossX) * Math.min(1, dt * follow);
    this.bossY += (this.bossTargetY - this.bossY) * Math.min(1, dt * follow);
  }

  private updatePatterns(dt: number): void {
    for (const rt of this.patternRuntimes) {
      rt.cooldown -= dt;
      if (rt.cooldown > 0) continue;
      const kind = resolvePatternKind(rt.def);
      const baseInterval = Math.max(0.12, (rt.def.intervalMs ?? (kind === "spiral" ? 160 : 850)) / 1000);
      rt.cooldown += baseInterval;
      this.emitPattern(rt, kind);
      rt.step += 1;
    }
  }

  private spawnEnemyBullet(
    x: number,
    y: number,
    ang: number,
    speed: number,
    opts?: {
      shape?: StgBullet["shape"];
      radius?: number;
      color?: string;
      ax?: number;
      ay?: number;
      freezeAt?: number;
      unfreezeAt?: number;
      postFreezeSpeed?: number;
    },
  ): void {
    this.bullets.push({
      id: this.nextId++,
      owner: "enemy",
      shape: opts?.shape ?? "orb",
      x,
      y,
      vx: Math.cos(ang) * speed,
      vy: Math.sin(ang) * speed,
      ax: opts?.ax ?? 0,
      ay: opts?.ay ?? 0,
      radius: opts?.radius ?? 4.2,
      damage: 1,
      color: opts?.color ?? "#ff5e8a",
      coreColor: "#fff8fc",
      angle: ang,
      grazed: false,
      age: 0,
      freezeAt: opts?.freezeAt,
      unfreezeAt: opts?.unfreezeAt,
      postFreezeSpeed: opts?.postFreezeSpeed,
    });
  }

  private emitPattern(rt: PatternRuntime, kind: StgPatternKind): void {
    const d = rt.def;
    const speed = Math.max(40, Math.min(340, d.speed ?? 125));
    const color = d.color ?? (kind === "freeze" ? "#72e8ff" : kind === "laser" ? "#ff77aa" : "#ff5c8a");
    const radius = Math.max(2.5, Math.min(12, d.bulletRadius ?? 4.2));
    const aimAngle = Math.atan2(this.playerY - this.bossY, this.playerX - this.bossX);
    const customShape =
      d.bulletShape && d.bulletShape !== "laser" ? (d.bulletShape as StgBullet["shape"]) : undefined;
    const resolveSpreadRad = (fallbackDeg: number): number => {
      if (d.spreadRad !== undefined) return d.spreadRad;
      if (d.spreadAngle !== undefined) {
        return d.spreadAngle > Math.PI * 2 ? (d.spreadAngle * Math.PI) / 180 : d.spreadAngle;
      }
      return ((d.spreadDeg ?? fallbackDeg) * Math.PI) / 180;
    };
    const spinStep = d.spinSpeed ?? d.spinRate;

    switch (kind) {
      case "ring": {
        const count = Math.max(4, Math.min(48, d.count ?? 14));
        const layers = Math.max(1, Math.min(4, d.layers ?? 1));
        const offset = rt.angle + (d.aimAtPlayer ? aimAngle : 0);
        rt.angle += spinStep ?? 0.22;
        for (let l = 0; l < layers; l++) {
          const mul = 1 + (l - (layers - 1) / 2) * 0.2;
          for (let i = 0; i < count; i++) {
            const ang = offset + (Math.PI * 2 * i) / count + l * 0.1;
            this.spawnEnemyBullet(this.bossX, this.bossY, ang, speed * mul, {
              shape: customShape ?? "orb",
              color,
              radius,
            });
          }
        }
        break;
      }
      case "spiral": {
        const arms = Math.max(2, Math.min(12, d.arms ?? d.count ?? 4));
        const spin = spinStep ?? 0.34;
        rt.angle += spin;
        for (let i = 0; i < arms; i++) {
          const ang = rt.angle + (Math.PI * 2 * i) / arms;
          this.spawnEnemyBullet(this.bossX, this.bossY, ang, speed, {
            shape: customShape ?? "rice",
            color,
            radius: radius * 0.92,
          });
        }
        break;
      }
      case "aimed": {
        const count = Math.max(1, Math.min(15, d.count ?? 5));
        const spread = resolveSpreadRad(46);
        for (let i = 0; i < count; i++) {
          const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
          this.spawnEnemyBullet(this.bossX, this.bossY, aimAngle + frac * spread, speed, {
            shape: customShape ?? "rice",
            color,
            radius,
          });
        }
        break;
      }
      case "fan": {
        const count = Math.max(3, Math.min(21, d.count ?? 9));
        const spread = resolveSpreadRad(95);
        const sweep = Math.sin(rt.step * 0.55) * 0.45;
        const center = Math.PI / 2 + sweep;
        for (let i = 0; i < count; i++) {
          const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
          this.spawnEnemyBullet(this.bossX, this.bossY, center + frac * spread, speed, {
            shape: customShape ?? "petal",
            color,
            radius,
          });
        }
        break;
      }
      case "laser": {
        const count = Math.max(1, Math.min(8, d.count ?? 2));
        const spread = resolveSpreadRad(36);
        const center = d.aimAtPlayer === false ? Math.PI / 2 + Math.sin(rt.step) * 0.4 : aimAngle;
        for (let i = 0; i < count; i++) {
          const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
          this.lasers.push({
            id: this.nextId++,
            x: this.bossX,
            y: this.bossY,
            angle: center + frac * spread,
            length: 540,
            width: 10,
            color,
            age: 0,
            telegraphSec: 0.65,
            activeSec: 0.72,
            grazed: false,
          });
        }
        break;
      }
      case "rain": {
        const count = Math.max(3, Math.min(18, d.count ?? 7));
        for (let i = 0; i < count; i++) {
          const rx = 20 + ((i + 0.5 + (rt.step % 2) * 0.35) / count) * (STG_WIDTH - 40);
          const vx = Math.sin(rt.step + i) * 18;
          this.spawnEnemyBullet(rx, 14, Math.atan2(speed * 0.55, vx), Math.hypot(vx, speed * 0.55), {
            shape: customShape ?? "crystal",
            color,
            radius,
            ay: 92,
          });
        }
        break;
      }
      case "burst": {
        const count = Math.max(6, Math.min(36, d.count ?? 12));
        const layerCount = Math.max(2, Math.min(4, d.layers ?? 3));
        rt.angle += spinStep ?? 0.31;
        for (let l = 0; l < layerCount; l++) {
          const mul = 0.75 + (l / Math.max(1, layerCount - 1)) * 0.5;
          for (let i = 0; i < count; i++) {
            const ang = rt.angle + (Math.PI * 2 * i) / count + (mul - 1) * 0.12;
            this.spawnEnemyBullet(this.bossX, this.bossY, ang, speed * mul, {
              shape: customShape ?? "star",
              color,
              radius,
            });
          }
        }
        break;
      }
      case "freeze": {
        const count = Math.max(6, Math.min(32, d.count ?? 14));
        rt.angle += spinStep ?? 0.27;
        for (let i = 0; i < count; i++) {
          const ang = rt.angle + (Math.PI * 2 * i) / count;
          this.spawnEnemyBullet(this.bossX, this.bossY, ang, speed * 1.15, {
            shape: customShape ?? "crystal",
            color,
            radius,
            freezeAt: 0.58,
            unfreezeAt: 1.08,
            postFreezeSpeed: speed * 0.92,
          });
        }
        break;
      }
    }
  }

  private updateBullets(dt: number): void {
    const kept: StgBullet[] = [];
    for (const b of this.bullets) {
      b.age += dt;

      if (b.owner === "player" && b.homing) {
        const desired = Math.atan2(this.bossY - b.y, this.bossX - b.x);
        const cur = Math.atan2(b.vy, b.vx);
        let diff = desired - cur;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        const rate = b.homingTurnRate ?? 7.5;
        const turn = Math.max(-rate * dt, Math.min(rate * dt, diff));
        const spd = Math.hypot(b.vx, b.vy);
        const nextAng = cur + turn;
        b.vx = Math.cos(nextAng) * spd;
        b.vy = Math.sin(nextAng) * spd;
      }

      // Freeze 弹幕状态机：飞出 → 空中凝结 → 碎裂重射
      if (b.owner === "enemy" && b.freezeAt !== undefined && b.unfreezeAt !== undefined) {
        if (!b.frozen && b.age >= b.freezeAt) {
          b.frozen = true;
          b.vx = 0;
          b.vy = 0;
          this.spawnParticles(b.x, b.y, "#ccf7ff", 2, 35, 0.25);
        } else if (b.frozen && !b.unfrozen && b.age >= b.unfreezeAt) {
          b.unfrozen = true;
          const aim = Math.atan2(this.playerY - b.y, this.playerX - b.x);
          const jitter = ((b.id * 53) % 100 - 50) / 70;
          const nextAng = aim + jitter;
          const spd = b.postFreezeSpeed ?? 110;
          b.vx = Math.cos(nextAng) * spd;
          b.vy = Math.sin(nextAng) * spd;
          b.angle = nextAng;
        }
      }

      b.vx += b.ax * dt;
      b.vy += b.ay * dt;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      if (Math.hypot(b.vx, b.vy) > 1) {
        b.angle = Math.atan2(b.vy, b.vx);
      }

      if (b.x < -32 || b.x > STG_WIDTH + 32 || b.y < -32 || b.y > STG_HEIGHT + 32) {
        continue;
      }

      if (b.owner === "player") {
        const distBoss = Math.hypot(b.x - this.bossX, b.y - this.bossY);
        if (distBoss <= BOSS_HITBOX_RADIUS + b.radius) {
          this.applyBossDamage(b.damage);
          this.spawnParticles(b.x, b.y, b.color, 3, 75, 0.2);
          continue;
        }
      } else {
        const distPlayer = Math.hypot(b.x - this.playerX, b.y - this.playerY);
        const hitDist = PLAYER_HITBOX_RADIUS + b.radius * 0.72;
        const grazeDist = PLAYER_GRAZE_RADIUS + b.radius;

        if (distPlayer <= hitDist) {
          if (this.invulnTimer <= 0) {
            this.onPlayerHit();
            continue;
          }
        } else if (!b.grazed && distPlayer <= grazeDist) {
          b.grazed = true;
          this.graze += 1;
          this.score += 250;
          this.power = Math.min(4.0, Math.round((this.power + 0.02) * 100) / 100);
          const mx = (this.playerX + b.x) * 0.5;
          const my = (this.playerY + b.y) * 0.5;
          this.spawnParticles(mx, my, "#fff4a3", 4, 90, 0.26);
        }
      }

      kept.push(b);
    }
    this.bullets = kept;
  }

  private updateLasers(dt: number): void {
    const kept: StgLaser[] = [];
    for (const lz of this.lasers) {
      lz.age += dt;
      if (lz.age >= lz.telegraphSec + lz.activeSec) continue;

      if (lz.age >= lz.telegraphSec) {
        const x2 = lz.x + Math.cos(lz.angle) * lz.length;
        const y2 = lz.y + Math.sin(lz.angle) * lz.length;
        const dist = pointToSegmentDist(this.playerX, this.playerY, lz.x, lz.y, x2, y2);
        if (dist <= PLAYER_HITBOX_RADIUS + lz.width * 0.42) {
          if (this.invulnTimer <= 0) {
            this.onPlayerHit();
          }
        } else if (!lz.grazed && dist <= PLAYER_GRAZE_RADIUS + lz.width * 0.5) {
          lz.grazed = true;
          this.graze += 1;
          this.score += 300;
          this.power = Math.min(4.0, Math.round((this.power + 0.02) * 100) / 100);
          this.spawnParticles(this.playerX, this.playerY, "#fff4a3", 5, 95, 0.25);
        }
      }
      kept.push(lz);
    }
    this.lasers = kept;
  }

  private onPlayerHit(): void {
    this.lives = Math.max(0, this.lives - 1);
    this.phaseClean = false;
    this.invulnTimer = 2.6;
    this.screenShake = 9;
    this.spawnParticles(this.playerX, this.playerY, "#ff4d6d", 24, 175, 0.65);

    // 被弹清理周围 130px 内敌弹，避免连续瞬死
    this.bullets = this.bullets.filter((b) => {
      if (b.owner !== "enemy") return true;
      return Math.hypot(b.x - this.playerX, b.y - this.playerY) > 130;
    });

    if (this.lives <= 0) {
      this.status = "defeat";
    } else {
      this.bombs = Math.max(this.bombs, 2);
    }
  }

  private updateParticlesAndStars(dt: number): void {
    const nextStars: StgStarItem[] = [];
    for (const s of this.stars) {
      s.age += dt;
      const dx = this.playerX - s.x;
      const dy = this.playerY - s.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= 18) {
        this.score += s.value;
        continue;
      }
      const pull = s.age > 0.2 ? 680 : 120;
      s.vx += (dx / Math.max(1, dist)) * pull * dt;
      s.vy += (dy / Math.max(1, dist)) * pull * dt;
      s.vx *= 0.92;
      s.vy *= 0.92;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      if (s.age < 5) nextStars.push(s);
    }
    this.stars = nextStars;

    const nextParticles: StgParticle[] = [];
    for (const pt of this.particles) {
      pt.age += dt;
      if (pt.age >= pt.life) continue;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vx *= 0.93;
      pt.vy *= 0.93;
      nextParticles.push(pt);
    }
    this.particles = nextParticles;
  }

  private spawnParticles(x: number, y: number, color: string, count: number, speed: number, life: number): void {
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / Math.max(1, count) + ((i * 29) % 17) * 0.08;
      const mag = speed * (0.4 + ((i * 41) % 100) / 140);
      this.particles.push({
        x,
        y,
        vx: Math.cos(ang) * mag,
        vy: Math.sin(ang) * mag,
        color,
        size: i % 3 === 0 ? 3 : 2,
        age: 0,
        life,
      });
    }
    if (this.particles.length > 320) {
      this.particles.splice(0, this.particles.length - 320);
    }
  }

  public getSnapshot(): StgSnapshot {
    const phase = this.encounter.phases[this.phaseIndex];
    let enemyBulletCount = 0;
    let playerBulletCount = 0;
    for (const b of this.bullets) {
      if (b.owner === "enemy") enemyBulletCount += 1;
      else playerBulletCount += 1;
    }
    return {
      active: true,
      encounterId: this.encounter.id,
      bossName: this.encounter.bossName,
      bossTitle: this.encounter.bossTitle ?? "",
      status: this.status,
      paused: this.paused,
      phaseIndex: this.phaseIndex,
      phaseCount: this.encounter.phases.length,
      phaseName: phase?.name ?? "",
      isSpellCard: isPhaseSpellCard(phase),
      spellCutInActive: this.spellCutInTimer > 0,
      bossHp: Math.round(this.bossHp * 10) / 10,
      bossMaxHp: this.bossMaxHp,
      phaseTimeLeft: Math.round(this.phaseTimeLeft * 10) / 10,
      playerX: Math.round(this.playerX * 10) / 10,
      playerY: Math.round(this.playerY * 10) / 10,
      focused: this.input.focus,
      hitboxVisible: this.input.focus,
      shooting: this.input.shoot,
      bombActive: this.bombTimer > 0,
      invulnerable: this.invulnTimer > 0,
      lives: this.lives,
      maxLives: this.maxLives,
      bombs: this.bombs,
      maxBombs: this.maxBombs,
      power: this.power,
      graze: this.graze,
      score: this.score,
      enemyBulletCount,
      playerBulletCount,
      laserCount: this.lasers.length,
      elapsedSec: Math.round(this.elapsedSec * 10) / 10,
      spellCardsCaptured: this.spellCardsCaptured,
      phaseBreakFlashAlpha: Math.round(this.phaseBreakFlashAlpha * 100) / 100,
    };
  }

  public getResult(): StgBattleResult {
    const totalSpellCards = this.encounter.phases.filter((p) => isPhaseSpellCard(p)).length;
    return {
      encounterId: this.encounter.id,
      bossName: this.encounter.bossName,
      victory: this.status === "victory",
      score: this.score,
      graze: this.graze,
      elapsedSec: Math.round(this.elapsedSec * 10) / 10,
      livesRemaining: this.lives,
      bombsRemaining: this.bombs,
      spellCardsCaptured: this.spellCardsCaptured,
      totalSpellCards,
    };
  }

  /** 绘制 384×448 东方纵版弹幕战区 */
  public render(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    const effectiveShake = Math.max(this.screenShake, this.phaseBreakShakeTimer * 18);
    if (effectiveShake > 0.2) {
      const sx = (Math.sin(this.elapsedSec * 70) * effectiveShake) | 0;
      const sy = (Math.cos(this.elapsedSec * 83) * effectiveShake) | 0;
      ctx.translate(sx, sy);
    }

    // 1) 滚动深空/结界背景（根据 arenaTheme 微调色系）
    const theme = this.encounter.arenaTheme ?? "";
    const grad = ctx.createLinearGradient(0, 0, 0, STG_HEIGHT);
    if (theme.includes("ice") || theme.includes("lake")) {
      grad.addColorStop(0, "#0b1a2e");
      grad.addColorStop(1, "#162c4d");
    } else if (theme.includes("crimson") || theme.includes("mansion")) {
      grad.addColorStop(0, "#240a16");
      grad.addColorStop(1, "#3d1222");
    } else if (theme.includes("forest") || theme.includes("bamboo")) {
      grad.addColorStop(0, "#0b1c18");
      grad.addColorStop(1, "#17302a");
    } else {
      grad.addColorStop(0, "#140b24");
      grad.addColorStop(1, "#26123a");
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, STG_WIDTH, STG_HEIGHT);

    // 纵深结界网格线与流光星点
    ctx.strokeStyle = "rgba(228, 182, 92, 0.08)";
    ctx.lineWidth = 1;
    const gridOff = this.bgScroll % 32;
    for (let y = gridOff; y < STG_HEIGHT; y += 32) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(STG_WIDTH, y);
      ctx.stroke();
    }
    for (let x = 32; x < STG_WIDTH; x += 48) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, STG_HEIGHT);
      ctx.stroke();
    }

    // 2) Boss 背后魔法阵（符卡期间明亮旋转）
    const isSpell = isPhaseSpellCard(this.encounter.phases[this.phaseIndex]);
    ctx.save();
    ctx.translate(this.bossX, this.bossY);
    ctx.rotate(this.elapsedSec * (isSpell ? 0.9 : 0.35));
    const circleR = isSpell ? 46 : 30;
    ctx.strokeStyle = isSpell ? "rgba(255, 198, 108, 0.45)" : "rgba(210, 140, 255, 0.28)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, circleR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a1 = (Math.PI * 2 * i) / 6;
      const a2 = a1 + (Math.PI * 4) / 6;
      ctx.moveTo(Math.cos(a1) * circleR, Math.sin(a1) * circleR);
      ctx.lineTo(Math.cos(a2) * circleR, Math.sin(a2) * circleR);
    }
    ctx.stroke();
    ctx.restore();

    // 3) 符卡炸弹视觉演出
    if (this.bombTimer > 0) {
      const prog = 1 - this.bombTimer / 2.1;
      ctx.save();
      if (this.character === "reimu") {
        // 灵符「梦想封印」：六色阴阳灵玉环绕扩散 + 结界光环
        const ringR = 24 + prog * 230;
        ctx.strokeStyle = `rgba(255, 190, 120, ${(1 - prog) * 0.85})`;
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(this.playerX, this.playerY, ringR, 0, Math.PI * 2);
        ctx.stroke();
        const orbColors = ["#ff4d6d", "#ffb703", "#52d17c", "#4cc9f0", "#b5179e", "#fff3b0"];
        for (let i = 0; i < 6; i++) {
          const ang = prog * 6 + (Math.PI * 2 * i) / 6;
          const dist = Math.sin(prog * Math.PI) * 120;
          const ox = this.playerX + Math.cos(ang) * dist;
          const oy = this.playerY + Math.sin(ang) * dist;
          ctx.fillStyle = orbColors[i];
          ctx.globalAlpha = 0.72 * (1 - prog * 0.4);
          ctx.beginPath();
          ctx.arc(ox, oy, 16, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(ox, oy, 7, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        // 恋符「极限火花」：贯穿天际的七彩魔炮光柱
        const beamW = (1 - Math.abs(prog - 0.45) * 1.4) * 124;
        const w = Math.max(12, beamW);
        const bgGrad = ctx.createLinearGradient(this.playerX - w / 2, 0, this.playerX + w / 2, 0);
        bgGrad.addColorStop(0, "rgba(114, 232, 255, 0)");
        bgGrad.addColorStop(0.25, "rgba(255, 224, 102, 0.72)");
        bgGrad.addColorStop(0.5, "rgba(255, 255, 255, 0.96)");
        bgGrad.addColorStop(0.75, "rgba(255, 130, 198, 0.72)");
        bgGrad.addColorStop(1, "rgba(114, 232, 255, 0)");
        ctx.fillStyle = bgGrad;
        ctx.fillRect(this.playerX - w / 2, 0, w, this.playerY);
      }
      ctx.restore();
    }

    // 4) 得分星道具
    for (const s of this.stars) {
      ctx.fillStyle = s.color;
      ctx.fillRect(s.x - 2, s.y - 2, 4, 4);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(s.x - 1, s.y - 1, 2, 2);
    }

    // 5) 激光（预告线 + 实弹光柱）
    for (const lz of this.lasers) {
      const x2 = lz.x + Math.cos(lz.angle) * lz.length;
      const y2 = lz.y + Math.sin(lz.angle) * lz.length;
      ctx.save();
      if (lz.age < lz.telegraphSec) {
        ctx.strokeStyle = lz.color;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(lz.x, lz.y);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      } else {
        ctx.strokeStyle = lz.color;
        ctx.lineWidth = lz.width;
        ctx.beginPath();
        ctx.moveTo(lz.x, lz.y);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = lz.width * 0.45;
        ctx.beginPath();
        ctx.moveTo(lz.x, lz.y);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 6) Boss 本体与环绕血量圆弧
    this.renderBoss(ctx);

    // 7) 玩家自机与低速中心判定点（Shift）
    this.renderPlayer(ctx);

    // 8) 玩家子弹与敌方弹幕
    for (const b of this.bullets) {
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.angle);
      if (b.owner === "player") {
        ctx.globalAlpha = 0.88;
        if (b.shape === "amulet") {
          ctx.fillStyle = b.color;
          ctx.fillRect(-6, -3.5, 12, 7);
          ctx.fillStyle = b.coreColor;
          ctx.fillRect(-3, -1.5, 6, 3);
        } else if (b.shape === "star") {
          ctx.rotate(this.elapsedSec * 9);
          ctx.fillStyle = b.color;
          ctx.fillRect(-5, -1.5, 10, 3);
          ctx.fillRect(-1.5, -5, 3, 10);
          ctx.fillStyle = b.coreColor;
          ctx.fillRect(-2, -2, 4, 4);
        } else {
          ctx.fillStyle = b.color;
          ctx.fillRect(-7, -2, 14, 4);
          ctx.fillStyle = b.coreColor;
          ctx.fillRect(-5, -1, 10, 2);
        }
      } else {
        // 敌弹：高亮外环 + 白色核心，确保清晰辨识
        ctx.fillStyle = b.frozen && !b.unfrozen ? "#d9fbff" : b.color;
        if (b.shape === "rice" || b.shape === "crystal") {
          ctx.beginPath();
          ctx.ellipse(0, 0, b.radius * 1.6, b.radius * 0.85, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.ellipse(0, 0, b.radius * 0.9, b.radius * 0.42, 0, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, b.radius + 1.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(1.8, b.radius * 0.56), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // 9) 火花粒子
    for (const pt of this.particles) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - pt.age / pt.life);
      ctx.fillStyle = pt.color;
      ctx.fillRect(pt.x - pt.size / 2, pt.y - pt.size / 2, pt.size, pt.size);
      ctx.restore();
    }

    // 10) 收卡奖励横幅 & 底边 ENEMY 位置指示条（东方经典细节）
    if (this.captureBannerTimer > 0 && this.captureBannerText) {
      ctx.save();
      ctx.font = "bold 12px monospace";
      ctx.textAlign = "center";
      ctx.fillStyle = "rgba(18, 12, 28, 0.85)";
      ctx.fillRect(STG_WIDTH / 2 - 110, 138, 220, 22);
      ctx.strokeStyle = "#ffd166";
      ctx.strokeRect(STG_WIDTH / 2 - 110, 138, 220, 22);
      ctx.fillStyle = "#ffe680";
      ctx.fillText(this.captureBannerText, STG_WIDTH / 2, 153);
      ctx.restore();
    }

    // R3-4：强化底边东方经典 Boss ENEMY 对位指示条 + 尖角标
    const bx = Math.max(24, Math.min(STG_WIDTH - 24, this.bossX));
    ctx.save();
    ctx.fillStyle = "rgba(18, 10, 26, 0.84)";
    ctx.fillRect(bx - 24, STG_HEIGHT - 13, 48, 13);
    ctx.fillStyle = "#e34c50";
    ctx.fillRect(bx - 24, STG_HEIGHT - 3, 48, 3);
    ctx.fillStyle = "#ffd166";
    ctx.beginPath();
    ctx.moveTo(bx, STG_HEIGHT - 16);
    ctx.lineTo(bx - 5, STG_HEIGHT - 10);
    ctx.lineTo(bx + 5, STG_HEIGHT - 10);
    ctx.closePath();
    ctx.fill();
    ctx.font = "bold 8px monospace";
    ctx.textAlign = "center";
    ctx.fillStyle = "#ffe6a3";
    ctx.fillText("ENEMY", bx, STG_HEIGHT - 4);
    ctx.restore();

    // R4-3：击破阶段/收卡时的柔白金闪屏
    if (this.phaseBreakFlashAlpha > 0.01) {
      ctx.save();
      ctx.fillStyle = `rgba(255, 244, 212, ${Math.min(0.65, this.phaseBreakFlashAlpha).toFixed(3)})`;
      ctx.fillRect(0, 0, STG_WIDTH, STG_HEIGHT);
      ctx.restore();
    }

    ctx.restore();
  }

  private renderBoss(ctx: CanvasRenderingContext2D): void {
    const app = this.encounter.bossAppearance;
    const flash = this.bossHitFlash > 0;
    const x = Math.round(this.bossX);
    const y = Math.round(this.bossY);

    ctx.save();
    // Boss 环绕血量圆弧
    const hpRatio = Math.max(0, Math.min(1, this.bossHp / Math.max(1, this.bossMaxHp)));
    ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, 28, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = "#ff6b8b";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, 28, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * hpRatio);
    ctx.stroke();

    // 像素 Q 版 Boss 立绘缩影
    if (app?.hat === "wings") {
      ctx.fillStyle = flash ? "#ffffff" : "#2f1b38";
      ctx.fillRect(x - 18, y - 6, 7, 14);
      ctx.fillRect(x + 11, y - 6, 7, 14);
    }
    ctx.fillStyle = flash ? "#ffffff" : "#181022";
    ctx.fillRect(x - 10, y - 16, 20, 32);
    ctx.fillStyle = flash ? "#ffffff" : (app?.outfit ?? "#8e2438");
    ctx.fillRect(x - 8, y - 2, 16, 16);
    ctx.fillStyle = flash ? "#fff2aa" : (app?.accent ?? "#ffd166");
    ctx.fillRect(x - 4, y, 8, 12);
    ctx.fillStyle = flash ? "#ffffff" : "#f7dcc4";
    ctx.fillRect(x - 6, y - 11, 12, 9);
    ctx.fillStyle = flash ? "#ffffff" : (app?.hair ?? "#f2d36b");
    ctx.fillRect(x - 8, y - 15, 16, 6);
    ctx.fillStyle = "#181022";
    ctx.fillRect(x - 4, y - 8, 2, 3);
    ctx.fillRect(x + 2, y - 8, 2, 3);
    ctx.restore();
  }

  private renderPlayer(ctx: CanvasRenderingContext2D): void {
    const x = Math.round(this.playerX);
    const y = Math.round(this.playerY);
    const invulnBlink = this.invulnTimer > 0 && Math.floor(this.elapsedSec * 16) % 2 === 0;

    ctx.save();
    if (invulnBlink) ctx.globalAlpha = 0.45;

    // 机体轮廓（灵梦红白 / 魔理沙黑白金）
    const primary = this.character === "reimu" ? "#d93640" : "#2b2434";
    const secondary = this.character === "reimu" ? "#f8f0e5" : "#ffe36e";

    ctx.fillStyle = "#140d1d";
    ctx.fillRect(x - 9, y - 12, 18, 24);
    ctx.fillStyle = primary;
    ctx.fillRect(x - 7, y - 2, 14, 12);
    ctx.fillStyle = secondary;
    ctx.fillRect(x - 5, y - 9, 10, 9);
    ctx.fillStyle = this.character === "reimu" ? "#ff4d5a" : "#221a28";
    ctx.fillRect(x - 8, y - 13, 16, 4);
    ctx.restore();

    // Shift 聚焦模式：旋转外圈 + 高亮中心判定点（清晰可见！）
    if (this.input.focus) {
      ctx.save();
      ctx.translate(this.playerX, this.playerY);
      ctx.rotate(this.elapsedSec * 2.4);
      ctx.strokeStyle = "rgba(126, 232, 250, 0.72)";
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.arc(0, 0, PLAYER_GRAZE_RADIUS, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // 发光中心致死判定点
      ctx.save();
      ctx.fillStyle = "rgba(255, 68, 96, 0.85)";
      ctx.beginPath();
      ctx.arc(this.playerX, this.playerY, PLAYER_HITBOX_RADIUS + 2.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(this.playerX, this.playerY, PLAYER_HITBOX_RADIUS, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }
}
