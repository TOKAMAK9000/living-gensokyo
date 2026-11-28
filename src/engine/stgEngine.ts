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
  BossTier,
  CombatRuleModifiers,
  DanmakuAngleChangeDef,
  DanmakuBulletShape,
  DanmakuPatternDef,
  DanmakuPatternType,
  DanmakuSpeedChangeDef,
  DanmakuSplitDef,
  EncounterDef,
  SpellCardPhaseDef,
  StgSatelliteDef,
} from "../../shared/world/types";

export const STG_WIDTH = 384;
export const STG_HEIGHT = 448;

export const PLAYER_HITBOX_RADIUS = 3.0;
export const PLAYER_GRAZE_RADIUS = 19.0;
export const BOSS_HITBOX_RADIUS = 24.0;
export const PLAYER_SPEED_UNFOCUSED = 200;
export const PLAYER_SPEED_FOCUSED = 88;

const MAX_ENEMY_BULLETS = 900;
const MAX_LASERS = 48;
const MAX_CURVE_LASERS = 24;
const MAX_PARTICLES = 360;

export type StgPatternKind = DanmakuPatternType;

export interface StgPatternInput extends Partial<DanmakuPatternDef> {
  kind?: StgPatternKind;
  arms?: number;
  spreadDeg?: number;
  spreadRad?: number;
  spinRate?: number;
  accent?: string;
}

export interface StgPhaseInput extends Omit<SpellCardPhaseDef, "isSpellCard" | "durationSec" | "patterns" | "moveStyle"> {
  isSpellCard?: boolean;
  durationSec?: number;
  patterns?: StgPatternInput[];
  moveStyle?: SpellCardPhaseDef["moveStyle"] | string;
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

export type StgBulletShape = Exclude<DanmakuBulletShape, "laser">;

export interface StgBullet {
  id: number;
  owner: "player" | "enemy";
  shape: StgBulletShape;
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
  homingDurationSec?: number;
  age: number;
  /** LuaSTG / Danmakufu 极坐标变速与曲线角速度 */
  accel?: number;
  minSpeed?: number;
  maxSpeed?: number;
  angularVelocity?: number;
  angularAccel?: number;
  wobbleAmp?: number;
  wobbleFreq?: number;
  /** 墙壁弹射 */
  bounceRemaining?: number;
  bounceWalls?: "sides" | "top" | "all";
  postBounceColor?: string;
  /** 空中分裂（仿 BulletML fire+vanish） */
  split?: DanmakuSplitDef;
  splitDone?: boolean;
  splitDepth?: number;
  /** 定时变速 / 定时转向 */
  speedChange?: DanmakuSpeedChangeDef & { startSpeed?: number; started?: boolean };
  angleChange?: DanmakuAngleChangeDef & { done?: boolean };
  /** 仅 freeze 弹幕使用：冻结阶段计时器 */
  freezeAt?: number;
  unfreezeAt?: number;
  frozen?: boolean;
  unfrozen?: boolean;
  postFreezeSpeed?: number;
  postFreezeAim?: "random" | "aimed" | "radial" | "tangent";
  /** 贴脸出生保护时间（期间半透明显形、不致死） */
  spawnGrace?: number;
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
  angularVelocity?: number;
}

/** LuaSTG 风格曲线激光（BentLaser）：头部按曲线运动，尾迹节点链形成蛇形光带与分段胶囊判定 */
export interface StgCurveLaser {
  id: number;
  nodes: { x: number; y: number }[];
  maxNodes: number;
  headX: number;
  headY: number;
  angle: number;
  speed: number;
  accel: number;
  minSpeed: number;
  maxSpeed: number;
  angularVelocity: number;
  angularAccel: number;
  wobbleAmp: number;
  wobbleFreq: number;
  width: number;
  color: string;
  age: number;
  maxAge: number;
  sampleAccum: number;
  grazed: boolean;
  bounceRemaining: number;
  bounceWalls: "sides" | "top" | "all";
  headAlive: boolean;
}

/** 环绕 Boss 或阵眼的使魔/子机 */
export interface StgSatellite {
  index: number;
  x: number;
  y: number;
  angle: number;
  orbitRadius: number;
  orbitSpeed: number;
  color: string;
  mode: "orbit_boss" | "wings" | "arena_corners";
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
  bossTier: BossTier;
  status: "intro" | "playing" | "victory" | "defeat";
  paused: boolean;
  phaseIndex: number;
  phaseCount: number;
  phaseName: string;
  flavorText: string;
  isSpellCard: boolean;
  isSurvival: boolean;
  enraged: boolean;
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
  curveLaserCount: number;
  satelliteCount: number;
  elapsedSec: number;
  spellCardsCaptured: number;
  totalSpellCards: number;
  spellCardsRemaining: number;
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
  spinRateCur: number;
  burstLeft: number;
  burstTimer: number;
  burstShotIndex: number;
}

function clampVal(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

const ALL_STG_PATTERNS: StgPatternKind[] = [
  "ring", "spiral", "aimed", "fan", "laser", "curve_laser",
  "rain", "burst", "freeze", "flower", "polygon", "cross",
  "orbit_satellites", "homing_orb",
];

function resolvePatternKind(p: StgPatternInput): StgPatternKind {
  const raw = p.type ?? p.kind ?? "ring";
  return ALL_STG_PATTERNS.includes(raw) ? raw : "ring";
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
  public curveLasers: StgCurveLaser[] = [];
  public satellites: StgSatellite[] = [];
  public stars: StgStarItem[] = [];
  public particles: StgParticle[] = [];

  private patternRuntimes: PatternRuntime[] = [];
  private ruleModifiers: CombatRuleModifiers = {};
  private waypointIndex = 0;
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

  public setRuleModifiers(mods?: CombatRuleModifiers | null): void {
    this.ruleModifiers = mods ? { ...mods } : {};
  }

  private getEnemyBulletSpeedMult(): number {
    const m = this.ruleModifiers.enemyBulletSpeedMultiplier;
    return typeof m === "number" && Number.isFinite(m) ? clampVal(m, 0.3, 2.5) : 1;
  }

  private getPlayerDamageMult(): number {
    const m = this.ruleModifiers.playerDamageMultiplier;
    return typeof m === "number" && Number.isFinite(m) ? clampVal(m, 0.25, 4.0) : 1;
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
    this.waypointIndex = 0;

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
    this.curveLasers = [];
    this.satellites = [];
    this.stars = [];
    this.particles = [];
    this.loadPhase(0, false);
  }

  private initSatellites(phase: StgPhaseInput, defs: StgPatternInput[]): void {
    const needsSatellites =
      Boolean(phase.satellites) ||
      defs.some((d) => d.origin === "satellites" || resolvePatternKind(d) === "orbit_satellites");
    if (!needsSatellites) {
      this.satellites = [];
      return;
    }
    const spec: StgSatelliteDef = phase.satellites ?? {
      count: 4,
      orbitRadius: 64,
      orbitSpeed: 1.35,
      color: "#c084fc",
      mode: "orbit_boss",
    };
    const count = Math.max(2, Math.min(6, Math.round(spec.count || 4)));
    const orbitRadius = clampVal(spec.orbitRadius || 64, 28, 148);
    const orbitSpeed = clampVal(spec.orbitSpeed ?? 1.35, -5.5, 5.5);
    const mode = spec.mode ?? "orbit_boss";
    const color = spec.color ?? "#c084fc";
    this.satellites = [];
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / count;
      this.satellites.push({
        index: i,
        x: this.bossX + Math.cos(angle) * orbitRadius,
        y: this.bossY + Math.sin(angle) * orbitRadius,
        angle,
        orbitRadius,
        orbitSpeed,
        color,
        mode,
      });
    }
    this.updateSatellites(0);
  }

  private loadPhase(index: number, convertExistingBullets: boolean): void {
    if (convertExistingBullets) {
      this.convertEnemyBulletsToStars(120);
    } else {
      this.bullets = this.bullets.filter((b) => b.owner === "player");
      this.lasers = [];
      this.curveLasers = [];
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
    this.waypointIndex = 0;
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

    this.initSatellites(phase, defs);
    this.patternRuntimes = defs.map((def, i) => ({
      def,
      cooldown: Math.max(0.25, (def.delayMs ?? i * 240) / 1000 + 0.35),
      step: 0,
      angle: def.baseAngle ?? def.angleOffset ?? i * 0.7,
      spinRateCur: def.spinSpeed ?? def.spinRate ?? 0,
      burstLeft: 0,
      burstTimer: 0,
      burstShotIndex: 0,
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
          vx: (Math.random() - 0.5) * 36,
          vy: -42 - Math.random() * 24,
          value: valuePerBullet,
          color: "#38bdf8",
          age: 0,
        });
        this.spawnParticles(b.x, b.y, "#fff1a8", 2, 50, 0.28);
      } else {
        kept.push(b);
      }
    }
    this.bullets = kept;
    if (this.lasers.length > 0) {
      count += this.lasers.length * 4;
      this.lasers = [];
    }
    if (this.curveLasers.length > 0) {
      for (const cl of this.curveLasers) {
        for (let i = 0; i < cl.nodes.length; i += 3) {
          const n = cl.nodes[i];
          this.stars.push({
            x: n.x,
            y: n.y,
            vx: (Math.random() - 0.5) * 36,
            vy: -40 - Math.random() * 20,
            value: valuePerBullet,
            color: "#38bdf8",
            age: 0,
          });
        }
        count += Math.max(3, Math.floor(cl.nodes.length / 2));
      }
      this.curveLasers = [];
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

    // 4) Boss 移动、环绕使魔与弹幕发射
    this.updateBossMovement(dt);
    this.updateSatellites(dt);
    this.updatePatterns(dt);

    // 5) 弹幕物理、曲线激光、直线激光、碰撞与擦弹判定
    this.updateBullets(dt);
    this.updateLasers(dt);
    this.updateCurveLasers(dt);

    // 6) 阶段切换判定（击破或计时归零；耐久符卡在倒计时归零且无失误时收卡）
    const curPhase = this.encounter.phases[this.phaseIndex];
    const isSurvival = Boolean(curPhase?.survival);
    if ((!isSurvival && this.bossHp <= 0) || this.phaseTimeLeft <= 0) {
      const captured = Boolean(
        isPhaseSpellCard(curPhase) &&
          this.phaseClean &&
          (isSurvival ? this.phaseTimeLeft <= 0 : this.bossHp <= 0),
      );
      if (captured) {
        this.spellCardsCaptured += 1;
        this.score += 25000;
        let bonusTag = "SPELL CARD BONUS +25,000";
        // 多符卡长战奖赏（经典东方 Extend）：每收 3 卡 +1 残机，每收 2 卡 +1 炸弹
        if (this.spellCardsCaptured % 3 === 0 && this.lives < this.maxLives) {
          this.lives += 1;
          bonusTag = "EXTEND! +1 LIFE · +25,000";
        } else if (this.spellCardsCaptured % 2 === 0 && this.bombs < this.maxBombs) {
          this.bombs += 1;
          bonusTag = "SPELL BONUS +1 BOMB · +25,000";
        }
        this.captureBannerText = bonusTag;
        this.captureBannerTimer = 2.2;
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
    const phase = this.encounter.phases[this.phaseIndex];
    if (phase?.survival) {
      // 耐久符卡 Boss 免疫削血，仅轻微受击反馈
      this.bossHitFlash = 0.03;
      return;
    }
    const scaled = amount * this.getPlayerDamageMult();
    this.bossHp = Math.max(0, this.bossHp - scaled);
    this.bossHitFlash = 0.08;
    this.score += Math.round(scaled * 15);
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

  private isPhaseEnraged(): boolean {
    const phase = this.encounter.phases[this.phaseIndex];
    if (!phase || phase.survival) return false;
    const threshold = phase.enrageBelowHpRatio;
    if (typeof threshold !== "number" || threshold <= 0 || threshold >= 1) return false;
    return this.bossHp / Math.max(1, this.bossMaxHp) <= threshold;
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
    } else if (style === "waypoints" && Array.isArray(phase?.waypoints) && phase.waypoints.length > 0) {
      this.bossMoveTimer -= dt;
      if (this.bossMoveTimer <= 0) {
        this.bossMoveTimer = 2.0;
        const wp = phase.waypoints[this.waypointIndex % phase.waypoints.length];
        this.waypointIndex = (this.waypointIndex + 1) % phase.waypoints.length;
        const wx = wp[0] <= 1 ? wp[0] * STG_WIDTH : wp[0];
        const wy = wp[1] <= 1 ? wp[1] * (STG_HEIGHT * 0.55) : wp[1];
        this.bossTargetX = clampVal(wx, 44, STG_WIDTH - 44);
        this.bossTargetY = clampVal(wy, 54, 196);
      }
    } else {
      this.bossMoveTimer -= dt;
      if (this.bossMoveTimer <= 0) {
        this.bossMoveTimer = style === "dash" || style === "teleport" ? 1.65 : 2.6;
        const marginX = 64;
        const spanX = STG_WIDTH - marginX * 2;
        const seed = Math.sin(this.phaseElapsed * 3.7 + this.phaseIndex * 1.9) * 0.5 + 0.5;
        let tx = marginX + seed * spanX;
        let ty = 82 + ((Math.cos(this.phaseElapsed * 2.3) * 0.5 + 0.5) * 54);
        // 瞬移时保持与玩家至少 72px 安全距，绝不瞬移到玩家脸上
        if (style === "teleport" && Math.hypot(tx - this.playerX, ty - this.playerY) < 72) {
          tx = this.playerX < STG_WIDTH / 2 ? STG_WIDTH - 76 : 76;
          ty = 96;
        }
        this.bossTargetX = tx;
        this.bossTargetY = ty;
        if (style === "teleport") {
          this.spawnParticles(this.bossX, this.bossY, "#d8b4ff", 12, 95, 0.35);
          this.bossX = this.bossTargetX;
          this.bossY = this.bossTargetY;
          this.spawnParticles(this.bossX, this.bossY, "#fff2a6", 12, 95, 0.35);
        }
      }
    }

    const follow = style === "dash" ? 4.8 : style === "waypoints" ? 3.4 : 2.8;
    this.bossX += (this.bossTargetX - this.bossX) * Math.min(1, dt * follow);
    this.bossY += (this.bossTargetY - this.bossY) * Math.min(1, dt * follow);
  }

  private updateSatellites(dt: number): void {
    const n = this.satellites.length;
    if (n === 0) return;
    for (let i = 0; i < n; i++) {
      const s = this.satellites[i];
      s.angle += s.orbitSpeed * dt;
      if (s.mode === "wings") {
        const side = i % 2 === 0 ? -1 : 1;
        const rank = Math.floor(i / 2) + 1;
        const bob = Math.sin(this.phaseElapsed * 2.4 + i) * 14;
        s.x = clampVal(this.bossX + side * (s.orbitRadius * 0.72 * rank), 20, STG_WIDTH - 20);
        s.y = clampVal(this.bossY + 12 + bob, 28, 220);
      } else if (s.mode === "arena_corners") {
        const corners: [number, number][] = [
          [42, 62],
          [STG_WIDTH - 42, 62],
          [42, 168],
          [STG_WIDTH - 42, 168],
          [STG_WIDTH / 2, 48],
          [STG_WIDTH / 2, 162],
        ];
        const [cx, cy] = corners[i % corners.length];
        s.x = cx + Math.cos(s.angle) * 14;
        s.y = cy + Math.sin(s.angle) * 10;
      } else {
        s.x = clampVal(this.bossX + Math.cos(s.angle) * s.orbitRadius, 16, STG_WIDTH - 16);
        s.y = clampVal(this.bossY + Math.sin(s.angle) * (s.orbitRadius * 0.78), 20, 260);
      }
    }
  }

  private updatePatterns(dt: number): void {
    const phase = this.encounter.phases[this.phaseIndex];
    const enrageMult = this.isPhaseEnraged()
      ? clampVal(phase?.enrageRateMultiplier ?? 1.28, 1.0, 1.65)
      : 1;
    const effDt = dt * enrageMult;

    for (const rt of this.patternRuntimes) {
      const d = rt.def;
      // 时间轴窗控制（activeAfterSec / activeUntilSec / cycleOnSec + cycleOffSec）
      if (typeof d.activeAfterSec === "number" && this.phaseElapsed < d.activeAfterSec) continue;
      if (typeof d.activeUntilSec === "number" && this.phaseElapsed > d.activeUntilSec) continue;
      if (typeof d.cycleOnSec === "number" && d.cycleOnSec > 0 && typeof d.cycleOffSec === "number" && d.cycleOffSec > 0) {
        const period = d.cycleOnSec + d.cycleOffSec;
        const tInCycle = (this.phaseElapsed - (d.activeAfterSec ?? 0)) % period;
        if (tInCycle > d.cycleOnSec) continue;
      }

      const kind = resolvePatternKind(d);

      // 节拍连发中（burstCount）
      if (rt.burstLeft > 0) {
        rt.burstTimer -= effDt;
        if (rt.burstTimer <= 0) {
          const gap = clampVal((d.burstGapMs ?? 95) / 1000, 0.04, 1.2);
          rt.burstTimer += gap;
          rt.burstLeft -= 1;
          rt.burstShotIndex += 1;
          this.emitPattern(rt, kind, rt.burstShotIndex);
          rt.step += 1;
        }
        continue;
      }

      rt.cooldown -= effDt;
      if (rt.cooldown > 0) continue;
      const baseInterval = Math.max(0.11, (d.intervalMs ?? (kind === "spiral" ? 160 : 850)) / 1000);
      rt.cooldown += baseInterval;
      rt.burstShotIndex = 0;
      this.emitPattern(rt, kind, 0);
      rt.step += 1;
      const burstCount = Math.max(1, Math.min(8, Math.round(d.burstCount ?? 1)));
      if (burstCount > 1) {
        rt.burstLeft = burstCount - 1;
        rt.burstTimer = clampVal((d.burstGapMs ?? 95) / 1000, 0.04, 1.2);
      }
    }
  }

  private countEnemyBullets(): number {
    let n = 0;
    for (const b of this.bullets) {
      if (b.owner === "enemy") n += 1;
    }
    return n;
  }

  private resolvePatternAnchors(d: StgPatternInput, step: number): { x: number; y: number }[] {
    const ox = Number.isFinite(d.offsetX) ? d.offsetX! : 0;
    const oy = Number.isFinite(d.offsetY) ? d.offsetY! : 0;
    const mode = d.origin ?? "boss";
    if (mode === "satellites" && this.satellites.length > 0) {
      return this.satellites.map((s) => ({ x: s.x + ox, y: s.y + oy }));
    }
    if (mode === "top_edge") {
      return [
        { x: STG_WIDTH * 0.25 + ox, y: 18 + oy },
        { x: STG_WIDTH * 0.5 + ox, y: 18 + oy },
        { x: STG_WIDTH * 0.75 + ox, y: 18 + oy },
      ];
    }
    if (mode === "side_edges") {
      const y = 70 + ((step * 47) % 150);
      return [
        { x: 14 + ox, y: y + oy },
        { x: STG_WIDTH - 14 + ox, y: y + oy },
      ];
    }
    if (mode === "corners") {
      return [
        { x: 26 + ox, y: 36 + oy },
        { x: STG_WIDTH - 26 + ox, y: 36 + oy },
      ];
    }
    if (mode === "random_top") {
      const frac = Math.sin(step * 12.9898 + this.phaseElapsed * 7.13) * 0.5 + 0.5;
      return [{ x: 28 + frac * (STG_WIDTH - 56) + ox, y: 20 + oy }];
    }
    return [{ x: this.bossX + ox, y: this.bossY + oy }];
  }

  private spawnEnemyBullet(
    x: number,
    y: number,
    ang: number,
    speedRaw: number,
    opts?: {
      shape?: StgBulletShape;
      radius?: number;
      color?: string;
      ax?: number;
      ay?: number;
      accel?: number;
      minSpeed?: number;
      maxSpeed?: number;
      angularVelocity?: number;
      angularAccel?: number;
      wobbleAmp?: number;
      wobbleFreq?: number;
      homing?: boolean;
      homingTurnRate?: number;
      homingDurationSec?: number;
      bounceRemaining?: number;
      bounceWalls?: "sides" | "top" | "all";
      postBounceColor?: string;
      split?: DanmakuSplitDef;
      splitDepth?: number;
      speedChange?: DanmakuSpeedChangeDef;
      angleChange?: DanmakuAngleChangeDef;
      freezeAt?: number;
      unfreezeAt?: number;
      postFreezeSpeed?: number;
      postFreezeAim?: "random" | "aimed" | "radial" | "tangent";
    },
  ): void {
    if (this.countEnemyBullets() >= MAX_ENEMY_BULLETS) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(ang)) return;
    const speed = clampVal(speedRaw * this.getEnemyBulletSpeedMult(), 18, 420);
    const distToPlayer = Math.hypot(x - this.playerX, y - this.playerY);
    const spawnGrace = distToPlayer < 32 ? 0.28 : undefined;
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
      radius: clampVal(opts?.radius ?? 4.2, 2.2, 13),
      damage: 1,
      color: opts?.color ?? "#ff5e8a",
      coreColor: "#fff8fc",
      angle: ang,
      grazed: false,
      age: 0,
      accel: opts?.accel,
      minSpeed: opts?.minSpeed,
      maxSpeed: opts?.maxSpeed,
      angularVelocity: opts?.angularVelocity,
      angularAccel: opts?.angularAccel,
      wobbleAmp: opts?.wobbleAmp,
      wobbleFreq: opts?.wobbleFreq,
      homing: opts?.homing,
      homingTurnRate: opts?.homingTurnRate,
      homingDurationSec: opts?.homingDurationSec,
      bounceRemaining: opts?.bounceRemaining,
      bounceWalls: opts?.bounceWalls,
      postBounceColor: opts?.postBounceColor,
      split: opts?.split,
      splitDepth: opts?.splitDepth ?? 0,
      speedChange: opts?.speedChange ? { ...opts.speedChange } : undefined,
      angleChange: opts?.angleChange ? { ...opts.angleChange } : undefined,
      freezeAt: opts?.freezeAt,
      unfreezeAt: opts?.unfreezeAt,
      postFreezeSpeed: opts?.postFreezeSpeed,
      postFreezeAim: opts?.postFreezeAim,
      spawnGrace,
    });
  }

  private spawnCurveLaser(
    x: number,
    y: number,
    ang: number,
    speedRaw: number,
    opts?: {
      color?: string;
      width?: number;
      maxNodes?: number;
      accel?: number;
      minSpeed?: number;
      maxSpeed?: number;
      angularVelocity?: number;
      angularAccel?: number;
      wobbleAmp?: number;
      wobbleFreq?: number;
      bounceRemaining?: number;
      bounceWalls?: "sides" | "top" | "all";
    },
  ): void {
    if (this.curveLasers.length >= MAX_CURVE_LASERS) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(ang)) return;
    const speed = clampVal(speedRaw * this.getEnemyBulletSpeedMult(), 60, 380);
    this.curveLasers.push({
      id: this.nextId++,
      nodes: [{ x, y }],
      maxNodes: Math.max(10, Math.min(44, Math.round(opts?.maxNodes ?? 24))),
      headX: x,
      headY: y,
      angle: ang,
      speed,
      accel: clampVal(opts?.accel ?? 0, -240, 260),
      minSpeed: clampVal(opts?.minSpeed ?? 45, 25, 340),
      maxSpeed: clampVal(opts?.maxSpeed ?? 360, 60, 420),
      angularVelocity: clampVal(opts?.angularVelocity ?? 0.9, -4.5, 4.5),
      angularAccel: clampVal(opts?.angularAccel ?? 0, -3.5, 3.5),
      wobbleAmp: clampVal(opts?.wobbleAmp ?? 0, 0, 4.0),
      wobbleFreq: clampVal(opts?.wobbleFreq ?? 4.0, 0.5, 14),
      width: clampVal(opts?.width ?? 7, 4, 16),
      color: opts?.color ?? "#c084fc",
      age: 0,
      maxAge: 6.5,
      sampleAccum: 0,
      grazed: false,
      bounceRemaining: Math.max(0, Math.min(3, Math.round(opts?.bounceRemaining ?? 0))),
      bounceWalls: opts?.bounceWalls ?? "sides",
      headAlive: true,
    });
  }

  private emitPattern(rt: PatternRuntime, kind: StgPatternKind, burstIdx = 0): void {
    const d = rt.def;
    const baseSpeed = clampVal(d.speed ?? 125, 35, 340);
    const burstSpeedOffset = (d.burstSpeedStep ?? 0) * burstIdx;
    const burstAngleOffset = (d.burstAngleStep ?? 0) * burstIdx;
    const speed = clampVal(baseSpeed + burstSpeedOffset, 30, 360);
    const dirSign = d.alternateDir && rt.step % 2 === 1 ? -1 : 1;
    const color =
      dirSign < 0 && d.secondaryColor
        ? d.secondaryColor
        : (d.color ?? (kind === "freeze" ? "#72e8ff" : kind === "laser" || kind === "curve_laser" ? "#ff77aa" : "#ff5c8a"));
    const radius = clampVal(d.bulletRadius ?? 4.2, 2.4, 12);
    const customShape =
      d.bulletShape && d.bulletShape !== "laser" ? (d.bulletShape as StgBulletShape) : undefined;
    const resolveSpreadRad = (fallbackDeg: number): number => {
      if (d.spreadRad !== undefined) return d.spreadRad;
      if (d.spreadAngle !== undefined) {
        return d.spreadAngle > Math.PI * 2 ? (d.spreadAngle * Math.PI) / 180 : d.spreadAngle;
      }
      return ((d.spreadDeg ?? fallbackDeg) * Math.PI) / 180;
    };
    const spinBase = d.spinSpeed ?? d.spinRate;
    if (d.spinAccel) {
      rt.spinRateCur = clampVal(rt.spinRateCur + d.spinAccel, -3.5, 3.5);
    } else if (spinBase !== undefined && rt.step === 0) {
      rt.spinRateCur = spinBase;
    }
    const spinStep = d.spinAccel ? rt.spinRateCur : spinBase;

    const commonMods = (overrideDir = dirSign) => ({
      ay: typeof d.gravity === "number" ? clampVal(d.gravity, -220, 260) : 0,
      accel: typeof d.accel === "number" ? clampVal(d.accel, -240, 260) : undefined,
      minSpeed: typeof d.minSpeed === "number" ? clampVal(d.minSpeed, 15, 340) : undefined,
      maxSpeed: typeof d.maxSpeed === "number" ? clampVal(d.maxSpeed, 40, 400) : undefined,
      angularVelocity:
        typeof d.angularVelocity === "number"
          ? clampVal(d.angularVelocity, -4.5, 4.5) * overrideDir
          : undefined,
      angularAccel:
        typeof d.angularAccel === "number"
          ? clampVal(d.angularAccel, -3.5, 3.5) * overrideDir
          : undefined,
      wobbleAmp: typeof d.wobbleAmp === "number" ? clampVal(d.wobbleAmp, 0, 4.0) : undefined,
      wobbleFreq: typeof d.wobbleFreq === "number" ? clampVal(d.wobbleFreq, 0.5, 16) : undefined,
      bounceRemaining:
        typeof d.bounceCount === "number" ? Math.max(0, Math.min(3, Math.round(d.bounceCount))) : undefined,
      bounceWalls: d.bounceWalls,
      postBounceColor: d.postBounceColor,
      split: d.split,
      speedChange: d.speedChange,
      angleChange: d.angleChange,
    });

    const anchors = this.resolvePatternAnchors(d, rt.step);
    const speedGrad = clampVal(d.speedGradient ?? 0, -0.8, 0.9);

    for (const anchor of anchors) {
      const aimAngle = Math.atan2(this.playerY - anchor.y, this.playerX - anchor.x);
      const isAimed = d.aimAtPlayer === true || d.aimMode === "aimed" || d.aimMode === "snipe_offset";

      switch (kind) {
        case "ring": {
          const count = Math.max(4, Math.min(48, d.count ?? 14));
          const layers = Math.max(1, Math.min(5, d.layers ?? 1));
          const offset = rt.angle + burstAngleOffset + (isAimed ? aimAngle : 0) + (d.aimMode === "snipe_offset" ? Math.PI / count : 0);
          for (let l = 0; l < layers; l++) {
            const frac = layers > 1 ? l / (layers - 1) - 0.5 : 0;
            const mul = 1 + frac * (speedGrad !== 0 ? speedGrad : 0.36);
            for (let i = 0; i < count; i++) {
              const ang = offset + (Math.PI * 2 * i) / count + l * 0.1 * dirSign;
              this.spawnEnemyBullet(anchor.x, anchor.y, ang, speed * mul, {
                ...commonMods(),
                shape: customShape ?? "orb",
                color: l % 2 === 1 && d.secondaryColor ? d.secondaryColor : color,
                radius,
              });
            }
          }
          break;
        }
        case "spiral": {
          const arms = Math.max(2, Math.min(12, d.arms ?? d.count ?? 4));
          const layers = Math.max(1, Math.min(3, d.layers ?? 1));
          for (let l = 0; l < layers; l++) {
            const mul = 1 + (l - (layers - 1) / 2) * (speedGrad !== 0 ? speedGrad : 0.2);
            for (let i = 0; i < arms; i++) {
              const ang = rt.angle + burstAngleOffset + (Math.PI * 2 * i) / arms;
              this.spawnEnemyBullet(anchor.x, anchor.y, ang, speed * mul, {
                ...commonMods(dirSign),
                shape: customShape ?? "rice",
                color,
                radius: radius * 0.92,
              });
              if (d.doubleHelix) {
                const mirrorAng = -rt.angle - burstAngleOffset + (Math.PI * 2 * i) / arms;
                this.spawnEnemyBullet(anchor.x, anchor.y, mirrorAng, speed * mul, {
                  ...commonMods(-dirSign),
                  shape: customShape ?? "rice",
                  color: d.secondaryColor ?? color,
                  radius: radius * 0.92,
                });
              }
            }
          }
          break;
        }
        case "aimed": {
          const count = Math.max(1, Math.min(17, d.count ?? 5));
          const layers = Math.max(1, Math.min(4, d.layers ?? 1));
          const spread = resolveSpreadRad(46);
          const snipeShift = d.aimMode === "snipe_offset" && count > 1 ? spread / (2 * (count - 1)) : 0;
          for (let l = 0; l < layers; l++) {
            const mul = 1 + (l - (layers - 1) / 2) * (speedGrad !== 0 ? speedGrad : 0.28);
            for (let i = 0; i < count; i++) {
              const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
              this.spawnEnemyBullet(anchor.x, anchor.y, aimAngle + frac * spread + snipeShift + burstAngleOffset, speed * mul, {
                ...commonMods(),
                shape: customShape ?? "rice",
                color: l % 2 === 1 && d.secondaryColor ? d.secondaryColor : color,
                radius,
              });
            }
          }
          break;
        }
        case "fan": {
          const count = Math.max(3, Math.min(23, d.count ?? 9));
          const spread = resolveSpreadRad(95);
          const sweepAmp = d.sweepAmp ?? 0.45;
          const sweepFreq = d.sweepFreq ?? 0.55;
          const sweep = Math.sin(rt.step * sweepFreq) * sweepAmp;
          const center = (isAimed ? aimAngle : (d.baseAngle ?? Math.PI / 2)) + sweep + burstAngleOffset;
          for (let i = 0; i < count; i++) {
            const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
            const mul = 1 + (0.5 - Math.abs(frac)) * speedGrad;
            this.spawnEnemyBullet(anchor.x, anchor.y, center + frac * spread, speed * mul, {
              ...commonMods(),
              shape: customShape ?? "petal",
              color,
              radius,
            });
          }
          break;
        }
        case "laser": {
          const count = Math.max(1, Math.min(10, d.count ?? 2));
          const spread = resolveSpreadRad(36);
          const center =
            d.aimAtPlayer === false || d.aimMode === "fixed"
              ? (d.baseAngle ?? Math.PI / 2) + rt.angle
              : d.aimMode === "sweep"
                ? Math.PI / 2 + Math.sin(rt.step * (d.sweepFreq ?? 0.6)) * (d.sweepAmp ?? 0.55)
                : aimAngle;
          for (let i = 0; i < count; i++) {
            if (this.lasers.length >= MAX_LASERS) break;
            const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
            this.lasers.push({
              id: this.nextId++,
              x: anchor.x,
              y: anchor.y,
              angle: center + frac * spread + burstAngleOffset,
              length: clampVal(d.laserLength ?? 540, 140, 680),
              width: clampVal(d.laserWidth ?? 10, 4, 24),
              color,
              age: 0,
              telegraphSec: clampVal(d.telegraphSec ?? 0.65, 0.3, 1.8),
              activeSec: clampVal(d.activeSec ?? 0.78, 0.25, 3.2),
              grazed: false,
              angularVelocity:
                typeof d.laserSweepRate === "number"
                  ? clampVal(d.laserSweepRate, -2.4, 2.4) * dirSign
                  : undefined,
            });
          }
          break;
        }
        case "curve_laser": {
          const count = Math.max(1, Math.min(6, d.count ?? 2));
          const spread = resolveSpreadRad(56);
          const center = isAimed ? aimAngle : (d.baseAngle ?? Math.PI / 2) + rt.angle;
          const angVel = typeof d.angularVelocity === "number" ? d.angularVelocity : 0.85;
          for (let i = 0; i < count; i++) {
            const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
            const sign = d.doubleHelix ? (i % 2 === 0 ? 1 : -1) * dirSign : dirSign;
            this.spawnCurveLaser(anchor.x, anchor.y, center + frac * spread + burstAngleOffset, speed * 1.15, {
              color: sign < 0 && d.secondaryColor ? d.secondaryColor : color,
              width: d.laserWidth ?? 7.5,
              maxNodes: d.curveLength ?? 24,
              accel: d.accel,
              minSpeed: d.minSpeed,
              maxSpeed: d.maxSpeed,
              angularVelocity: angVel * sign,
              angularAccel: (d.angularAccel ?? 0) * sign,
              wobbleAmp: d.wobbleAmp ?? 0.4,
              wobbleFreq: d.wobbleFreq ?? 4.2,
              bounceRemaining: d.bounceCount ?? 0,
              bounceWalls: d.bounceWalls ?? "sides",
            });
          }
          break;
        }
        case "rain": {
          const count = Math.max(3, Math.min(18, d.count ?? 7));
          const grav = typeof d.gravity === "number" ? d.gravity : 92;
          for (let i = 0; i < count; i++) {
            const rx = 20 + ((i + 0.5 + (rt.step % 2) * 0.35) / count) * (STG_WIDTH - 40);
            const vx = Math.sin(rt.step + i) * 22 + (d.offsetX ?? 0);
            this.spawnEnemyBullet(rx, 14, Math.atan2(speed * 0.55, vx), Math.hypot(vx, speed * 0.55), {
              ...commonMods(),
              shape: customShape ?? "crystal",
              color,
              radius,
              ay: grav,
            });
          }
          break;
        }
        case "burst": {
          const count = Math.max(6, Math.min(36, d.count ?? 12));
          const layerCount = Math.max(2, Math.min(5, d.layers ?? 3));
          for (let l = 0; l < layerCount; l++) {
            const mul = 0.72 + (l / Math.max(1, layerCount - 1)) * (speedGrad > 0 ? speedGrad + 0.35 : 0.55);
            for (let i = 0; i < count; i++) {
              const ang = rt.angle + burstAngleOffset + (Math.PI * 2 * i) / count + (mul - 1) * 0.14 * dirSign;
              this.spawnEnemyBullet(anchor.x, anchor.y, ang, speed * mul, {
                ...commonMods(),
                shape: customShape ?? "star",
                color: l % 2 === 1 && d.secondaryColor ? d.secondaryColor : color,
                radius,
              });
            }
          }
          break;
        }
        case "freeze": {
          const count = Math.max(6, Math.min(32, d.count ?? 14));
          for (let i = 0; i < count; i++) {
            const ang = rt.angle + burstAngleOffset + (Math.PI * 2 * i) / count;
            this.spawnEnemyBullet(anchor.x, anchor.y, ang, speed * 1.15, {
              ...commonMods(),
              shape: customShape ?? "crystal",
              color,
              radius,
              freezeAt: clampVal(d.freezeAt ?? 0.58, 0.2, 2.5),
              unfreezeAt: clampVal(d.unfreezeAt ?? 1.08, 0.45, 3.6),
              postFreezeSpeed: clampVal(d.postFreezeSpeed ?? speed * 0.92, 45, 320),
              postFreezeAim: d.postFreezeAim ?? "random",
            });
          }
          break;
        }
        case "flower": {
          // 东方经典玫瑰花瓣曲线弹幕：r(θ) = 0.62 + 0.38 * cos(k * θ)
          const count = Math.max(12, Math.min(48, d.count ?? 24));
          const petals = Math.max(3, Math.min(12, Math.round(d.petals ?? 5)));
          const base = rt.angle + burstAngleOffset;
          for (let i = 0; i < count; i++) {
            const theta = (Math.PI * 2 * i) / count;
            const mod = 0.62 + 0.38 * Math.cos(petals * theta);
            const ang = base + theta;
            this.spawnEnemyBullet(anchor.x, anchor.y, ang, speed * (0.72 + mod * 0.58), {
              ...commonMods(),
              shape: customShape ?? "petal",
              color: mod > 0.82 && d.secondaryColor ? d.secondaryColor : color,
              radius,
            });
          }
          break;
        }
        case "polygon": {
          // 东方经典多边形/五芒星扩展弹幕：沿 N 边形每条边均匀布弹，按顶点弦长比例赋速保持刚体轮廓扩展
          const sides = Math.max(3, Math.min(8, Math.round(d.sides ?? 5)));
          const perSide = Math.max(3, Math.min(10, Math.round((d.count ?? 20) / sides)));
          const rot = rt.angle + burstAngleOffset;
          const verts: { x: number; y: number }[] = [];
          for (let s = 0; s < sides; s++) {
            const a = rot + (Math.PI * 2 * s) / sides;
            verts.push({ x: Math.cos(a), y: Math.sin(a) });
          }
          for (let s = 0; s < sides; s++) {
            const v0 = verts[s];
            const v1 = verts[(s + 1) % sides];
            for (let k = 0; k < perSide; k++) {
              const t = k / perSide;
              const vx = v0.x + (v1.x - v0.x) * t;
              const vy = v0.y + (v1.y - v0.y) * t;
              const mag = Math.hypot(vx, vy);
              const ang = Math.atan2(vy, vx);
              this.spawnEnemyBullet(anchor.x, anchor.y, ang, speed * mag, {
                ...commonMods(),
                shape: customShape ?? "star",
                color: k === 0 && d.secondaryColor ? d.secondaryColor : color,
                radius,
              });
            }
          }
          break;
        }
        case "cross": {
          // 交错网格/十字弹幕帘（从左右与顶边或 Boss 十字轴同时发射）
          const count = Math.max(4, Math.min(14, d.count ?? 6));
          const phaseFlip = rt.step % 2 === 0;
          if (d.origin === "boss" || !d.origin) {
            const arms = 4;
            for (let a = 0; a < arms; a++) {
              const baseAng = rt.angle + (Math.PI * 2 * a) / arms;
              for (let k = 0; k < Math.min(5, Math.max(2, d.layers ?? 3)); k++) {
                const spd = speed * (0.75 + k * 0.2);
                this.spawnEnemyBullet(anchor.x, anchor.y, baseAng, spd, {
                  ...commonMods(),
                  shape: customShape ?? "kunai",
                  color: a % 2 === 1 && d.secondaryColor ? d.secondaryColor : color,
                  radius,
                });
              }
            }
          } else {
            // 侧壁交叉网格
            for (let i = 0; i < count; i++) {
              const frac = (i + 0.5) / count;
              if (phaseFlip) {
                const y = 36 + frac * (STG_HEIGHT * 0.62);
                this.spawnEnemyBullet(10, y, 0.12, speed, { ...commonMods(), shape: customShape ?? "knife", color, radius });
                this.spawnEnemyBullet(STG_WIDTH - 10, y + 18, Math.PI - 0.12, speed, {
                  ...commonMods(-dirSign),
                  shape: customShape ?? "knife",
                  color: d.secondaryColor ?? color,
                  radius,
                });
              } else {
                const x = 22 + frac * (STG_WIDTH - 44);
                this.spawnEnemyBullet(x, 12, Math.PI / 2, speed, { ...commonMods(), shape: customShape ?? "needle", color, radius });
              }
            }
          }
          break;
        }
        case "orbit_satellites": {
          // 由所有环绕使魔同步发射扇形/切向/自机狙弹幕
          const sources = this.satellites.length > 0 ? this.satellites : [{ x: anchor.x, y: anchor.y, angle: rt.angle, index: 0 }];
          const count = Math.max(1, Math.min(9, d.count ?? 3));
          const spread = resolveSpreadRad(40);
          for (const sat of sources) {
            const satAim = isAimed
              ? Math.atan2(this.playerY - sat.y, this.playerX - sat.x)
              : sat.angle + (d.angleOffset ?? Math.PI / 2);
            for (let i = 0; i < count; i++) {
              const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
              this.spawnEnemyBullet(sat.x, sat.y, satAim + frac * spread + burstAngleOffset, speed, {
                ...commonMods(),
                shape: customShape ?? "amulet",
                color: sat.index % 2 === 1 && d.secondaryColor ? d.secondaryColor : color,
                radius,
              });
            }
          }
          break;
        }
        case "homing_orb": {
          // 有限时间诱导灵玉（诱导 homingDurationSec 后转为直线，公平又具压迫感）
          const count = Math.max(2, Math.min(10, d.count ?? 4));
          const spread = resolveSpreadRad(140);
          const center = (d.baseAngle ?? Math.PI / 2) + rt.angle * 0.25;
          for (let i = 0; i < count; i++) {
            const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
            this.spawnEnemyBullet(anchor.x, anchor.y, center + frac * spread, speed * 0.9, {
              ...commonMods(),
              shape: customShape ?? "ring_orb",
              color,
              radius: Math.max(radius, 5.2),
              homing: true,
              homingTurnRate: clampVal(d.homingTurnRate ?? 1.9, 0.4, 3.6),
              homingDurationSec: clampVal(d.homingDurationSec ?? 1.25, 0.35, 2.4),
            });
          }
          break;
        }
      }
    }

    // 所有锚点共享一次步进角累加，避免多使魔重复累加过快
    const defaultSpin =
      kind === "spiral" ? 0.34 : kind === "burst" ? 0.31 : kind === "freeze" ? 0.27 : kind === "flower" || kind === "polygon" ? 0.24 : 0.22;
    rt.angle += (spinStep ?? defaultSpin) * dirSign;
  }

  private updateBullets(dt: number): void {
    const kept: StgBullet[] = [];
    const pendingSplits: { x: number; y: number; angle: number; color: string; def: DanmakuSplitDef; depth: number }[] = [];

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

      if (b.owner === "enemy") {
        // 1) Freeze 弹幕状态机：飞出 → 空中凝结 → 碎裂重射（支持 random / aimed / radial / tangent）
        if (b.freezeAt !== undefined && b.unfreezeAt !== undefined) {
          if (!b.frozen && b.age >= b.freezeAt) {
            b.frozen = true;
            b.vx = 0;
            b.vy = 0;
            this.spawnParticles(b.x, b.y, "#ccf7ff", 2, 35, 0.25);
          } else if (b.frozen && !b.unfrozen && b.age >= b.unfreezeAt) {
            b.unfrozen = true;
            const aim = Math.atan2(this.playerY - b.y, this.playerX - b.x);
            const jitter = (((b.id * 53) % 100) - 50) / 70;
            let nextAng = aim + jitter;
            if (b.postFreezeAim === "aimed") nextAng = aim;
            else if (b.postFreezeAim === "radial") nextAng = b.angle;
            else if (b.postFreezeAim === "tangent") nextAng = b.angle + Math.PI / 2;
            const spd = (b.postFreezeSpeed ?? 110) * this.getEnemyBulletSpeedMult();
            b.vx = Math.cos(nextAng) * spd;
            b.vy = Math.sin(nextAng) * spd;
            b.angle = nextAng;
          }
        }

        const isFrozenNow = Boolean(b.frozen && !b.unfrozen);
        if (!isFrozenNow) {
          // 2) 有限时间诱导（homing_orb）
          if (b.homing && b.age <= (b.homingDurationSec ?? 1.25)) {
            const desired = Math.atan2(this.playerY - b.y, this.playerX - b.x);
            const cur = Math.atan2(b.vy, b.vx);
            let diff = desired - cur;
            while (diff > Math.PI) diff -= Math.PI * 2;
            while (diff < -Math.PI) diff += Math.PI * 2;
            const rate = b.homingTurnRate ?? 1.8;
            const turn = Math.max(-rate * dt, Math.min(rate * dt, diff));
            const spd = Math.hypot(b.vx, b.vy);
            const nextAng = cur + turn;
            b.vx = Math.cos(nextAng) * spd;
            b.vy = Math.sin(nextAng) * spd;
          }

          // 3) 极坐标加减速 + 曲线角速度 + 正弦摆动（LuaSTG / Danmakufu ObjMove）
          if (b.accel || b.angularVelocity || b.angularAccel || b.wobbleAmp) {
            let spd = Math.hypot(b.vx, b.vy);
            let ang = spd > 0.5 ? Math.atan2(b.vy, b.vx) : b.angle;
            if (b.angularAccel) {
              b.angularVelocity = clampVal((b.angularVelocity ?? 0) + b.angularAccel * dt, -5.0, 5.0);
            }
            if (b.angularVelocity) {
              ang += b.angularVelocity * dt;
            }
            if (b.wobbleAmp) {
              const freq = b.wobbleFreq ?? 5.0;
              ang += Math.cos(b.age * freq) * b.wobbleAmp * dt;
            }
            if (b.accel) {
              spd += b.accel * dt;
              const minS = (b.minSpeed ?? 24) * this.getEnemyBulletSpeedMult();
              const maxS = (b.maxSpeed ?? 360) * this.getEnemyBulletSpeedMult();
              spd = clampVal(spd, Math.min(minS, maxS), Math.max(minS, maxS));
            }
            b.vx = Math.cos(ang) * spd;
            b.vy = Math.sin(ang) * spd;
            b.angle = ang;
          }

          // 4) 定时变速（BulletML changeSpeed）
          if (b.speedChange && b.age >= b.speedChange.atSec) {
            const sc = b.speedChange;
            const curSpd = Math.hypot(b.vx, b.vy);
            if (!sc.started) {
              sc.started = true;
              sc.startSpeed = curSpd;
            }
            const dur = Math.max(0, sc.durationSec ?? 0);
            const target = clampVal(sc.targetSpeed * this.getEnemyBulletSpeedMult(), 15, 380);
            const ang = curSpd > 0.5 ? Math.atan2(b.vy, b.vx) : b.angle;
            const nextSpd =
              dur <= 0.01
                ? target
                : (sc.startSpeed ?? curSpd) + (target - (sc.startSpeed ?? curSpd)) * Math.min(1, (b.age - sc.atSec) / dur);
            b.vx = Math.cos(ang) * nextSpd;
            b.vy = Math.sin(ang) * nextSpd;
          }

          // 5) 定时变向（时停重定向）
          if (b.angleChange && !b.angleChange.done && b.age >= b.angleChange.atSec) {
            b.angleChange.done = true;
            const spd = Math.max(40, Math.hypot(b.vx, b.vy));
            const base = b.angleChange.aimAtPlayer
              ? Math.atan2(this.playerY - b.y, this.playerX - b.x)
              : b.angle + (b.angleChange.deltaAngle ?? 0);
            const jitter = b.angleChange.jitter ? ((((b.id * 37) % 100) / 50 - 1) * b.angleChange.jitter) : 0;
            const nextAng = base + jitter;
            b.vx = Math.cos(nextAng) * spd;
            b.vy = Math.sin(nextAng) * spd;
            b.angle = nextAng;
            this.spawnParticles(b.x, b.y, b.color, 2, 40, 0.2);
          }
        }

        // 6) 空中分裂（BulletML fire+vanish）
        if (b.split && !b.splitDone && (b.splitDepth ?? 0) < 2 && b.age >= b.split.atSec) {
          b.splitDone = true;
          pendingSplits.push({
            x: b.x,
            y: b.y,
            angle: b.angle,
            color: b.color,
            def: b.split,
            depth: (b.splitDepth ?? 0) + 1,
          });
          this.spawnParticles(b.x, b.y, b.split.color ?? b.color, 5, 75, 0.25);
          if (!b.split.keepParent) {
            continue;
          }
        }
      }

      b.vx += b.ax * dt;
      b.vy += b.ay * dt;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      if (Math.hypot(b.vx, b.vy) > 1) {
        b.angle = Math.atan2(b.vy, b.vx);
      }

      // 墙壁弹射（sides / top / all）
      if (b.owner === "enemy" && b.bounceRemaining && b.bounceRemaining > 0) {
        const walls = b.bounceWalls ?? "sides";
        let bounced = false;
        if (walls === "sides" || walls === "all") {
          if (b.x < 6 && b.vx < 0) {
            b.x = 6;
            b.vx = -b.vx;
            bounced = true;
          } else if (b.x > STG_WIDTH - 6 && b.vx > 0) {
            b.x = STG_WIDTH - 6;
            b.vx = -b.vx;
            bounced = true;
          }
        }
        if (walls === "top" || walls === "all") {
          if (b.y < 8 && b.vy < 0) {
            b.y = 8;
            b.vy = -b.vy;
            bounced = true;
          }
        }
        if (walls === "all" && b.y > STG_HEIGHT - 8 && b.vy > 0) {
          b.y = STG_HEIGHT - 8;
          b.vy = -b.vy;
          bounced = true;
        }
        if (bounced) {
          b.bounceRemaining -= 1;
          b.angle = Math.atan2(b.vy, b.vx);
          if (b.postBounceColor) b.color = b.postBounceColor;
          this.spawnParticles(b.x, b.y, b.color, 3, 55, 0.22);
        }
      }

      if (b.x < -36 || b.x > STG_WIDTH + 36 || b.y < -36 || b.y > STG_HEIGHT + 36) {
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
        const spawnGraceActive = b.spawnGrace !== undefined && b.age < b.spawnGrace;
        const distPlayer = Math.hypot(b.x - this.playerX, b.y - this.playerY);
        const hitDist = PLAYER_HITBOX_RADIUS + b.radius * 0.72;
        const grazeDist = PLAYER_GRAZE_RADIUS + b.radius;

        if (!spawnGraceActive && distPlayer <= hitDist) {
          if (this.invulnTimer <= 0) {
            this.onPlayerHit();
            continue;
          }
        } else if (!spawnGraceActive && !b.grazed && distPlayer <= grazeDist) {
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

    // 统一落地分裂子弹
    for (const sp of pendingSplits) {
      const count = Math.max(2, Math.min(14, Math.round(sp.def.count)));
      const spd = clampVal(sp.def.speed ?? 115, 35, 320);
      const col = sp.def.color ?? sp.color;
      const shape =
        sp.def.bulletShape && sp.def.bulletShape !== "laser" ? (sp.def.bulletShape as StgBulletShape) : "rice";
      const baseAng = sp.def.aimAtPlayer
        ? Math.atan2(this.playerY - sp.y, this.playerX - sp.x)
        : sp.angle;
      const hasSpread = typeof sp.def.spreadAngle === "number" && sp.def.spreadAngle > 0;
      const spreadRad = hasSpread
        ? sp.def.spreadAngle! > Math.PI * 2
          ? (sp.def.spreadAngle! * Math.PI) / 180
          : sp.def.spreadAngle!
        : Math.PI * 2;
      for (let i = 0; i < count; i++) {
        const ang = hasSpread
          ? baseAng + (count > 1 ? i / (count - 1) - 0.5 : 0) * spreadRad
          : baseAng + (Math.PI * 2 * i) / count;
        this.spawnEnemyBullet(sp.x, sp.y, ang, spd, {
          shape,
          color: col,
          radius: sp.def.bulletRadius ?? 3.6,
          angularVelocity: sp.def.angularVelocity,
          accel: sp.def.accel,
          splitDepth: sp.depth,
        });
      }
    }
  }

  private updateLasers(dt: number): void {
    const kept: StgLaser[] = [];
    for (const lz of this.lasers) {
      lz.age += dt;
      if (lz.age >= lz.telegraphSec + lz.activeSec) continue;

      if (lz.age >= lz.telegraphSec) {
        if (lz.angularVelocity) {
          lz.angle += lz.angularVelocity * dt;
        }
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

  private updateCurveLasers(dt: number): void {
    const kept: StgCurveLaser[] = [];
    for (const cl of this.curveLasers) {
      cl.age += dt;
      cl.sampleAccum += dt;

      if (cl.headAlive) {
        cl.angularVelocity = clampVal(cl.angularVelocity + cl.angularAccel * dt, -5.0, 5.0);
        const wobble = cl.wobbleAmp ? Math.cos(cl.age * cl.wobbleFreq) * cl.wobbleAmp : 0;
        cl.angle += (cl.angularVelocity + wobble) * dt;
        cl.speed = clampVal(cl.speed + cl.accel * dt, cl.minSpeed, cl.maxSpeed);
        cl.headX += Math.cos(cl.angle) * cl.speed * dt;
        cl.headY += Math.sin(cl.angle) * cl.speed * dt;

        // 曲线激光墙壁弹射
        if (cl.bounceRemaining > 0) {
          let bounced = false;
          if (cl.bounceWalls === "sides" || cl.bounceWalls === "all") {
            if (cl.headX < 6 && Math.cos(cl.angle) < 0) {
              cl.headX = 6;
              cl.angle = Math.PI - cl.angle;
              bounced = true;
            } else if (cl.headX > STG_WIDTH - 6 && Math.cos(cl.angle) > 0) {
              cl.headX = STG_WIDTH - 6;
              cl.angle = Math.PI - cl.angle;
              bounced = true;
            }
          }
          if (cl.bounceWalls === "top" || cl.bounceWalls === "all") {
            if (cl.headY < 8 && Math.sin(cl.angle) < 0) {
              cl.headY = 8;
              cl.angle = -cl.angle;
              bounced = true;
            }
          }
          if (bounced) cl.bounceRemaining -= 1;
        }

        const outOfBounds =
          cl.headX < -28 || cl.headX > STG_WIDTH + 28 || cl.headY < -28 || cl.headY > STG_HEIGHT + 28;
        if (outOfBounds || cl.age >= cl.maxAge) {
          cl.headAlive = false;
        } else if (cl.sampleAccum >= 0.022 || cl.nodes.length === 0) {
          cl.sampleAccum = 0;
          cl.nodes.push({ x: cl.headX, y: cl.headY });
          if (cl.nodes.length > cl.maxNodes) {
            cl.nodes.shift();
          }
        }
      } else if (cl.sampleAccum >= 0.022) {
        cl.sampleAccum = 0;
        cl.nodes.shift();
      }

      if (cl.nodes.length < 2 && !cl.headAlive) continue;

      // 分段胶囊碰撞与擦弹判定（跳过刚从 Boss 处伸出的前 2 帧）
      if (cl.age >= 0.14 && cl.nodes.length >= 2) {
        let minDist = Infinity;
        for (let i = 0; i < cl.nodes.length - 1; i++) {
          const a = cl.nodes[i];
          const b = cl.nodes[i + 1];
          const d = pointToSegmentDist(this.playerX, this.playerY, a.x, a.y, b.x, b.y);
          if (d < minDist) minDist = d;
        }
        if (minDist <= PLAYER_HITBOX_RADIUS + cl.width * 0.34) {
          if (this.invulnTimer <= 0) {
            this.onPlayerHit();
          }
        } else if (!cl.grazed && minDist <= PLAYER_GRAZE_RADIUS + cl.width * 0.5) {
          cl.grazed = true;
          this.graze += 1;
          this.score += 350;
          this.power = Math.min(4.0, Math.round((this.power + 0.02) * 100) / 100);
          this.spawnParticles(this.playerX, this.playerY, "#fff4a3", 5, 95, 0.25);
        }
      }

      kept.push(cl);
    }
    this.curveLasers = kept;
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
      if (s.age < 0.07) {
        if (dist <= 18) {
          this.score += s.value;
          continue;
        }
        const damp = Math.pow(0.05, dt);
        s.vx *= damp;
        s.vy *= damp;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        nextStars.push(s);
        continue;
      }
      const speed = Math.min(720, 440 + (s.age - 0.07) * 1100);
      const pickupRadius = Math.max(22, speed * dt + 6);
      if (dist <= pickupRadius) {
        this.score += s.value;
        continue;
      }
      s.vx = (dx / dist) * speed;
      s.vy = (dy / dist) * speed;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      if (s.age < 4) nextStars.push(s);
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
    if (this.particles.length > MAX_PARTICLES) {
      this.particles.splice(0, this.particles.length - MAX_PARTICLES);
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
    const totalSpellCards = this.encounter.phases.filter((p) => isPhaseSpellCard(p)).length;
    let spellCardsRemaining = 0;
    for (let i = this.phaseIndex + 1; i < this.encounter.phases.length; i++) {
      if (isPhaseSpellCard(this.encounter.phases[i])) spellCardsRemaining += 1;
    }
    return {
      active: true,
      encounterId: this.encounter.id,
      bossName: this.encounter.bossName,
      bossTitle: this.encounter.bossTitle ?? "",
      bossTier: this.encounter.bossTier ?? "minor",
      status: this.status,
      paused: this.paused,
      phaseIndex: this.phaseIndex,
      phaseCount: this.encounter.phases.length,
      phaseName: phase?.name ?? "",
      flavorText: phase?.flavorText ?? "",
      isSpellCard: isPhaseSpellCard(phase),
      isSurvival: Boolean(phase?.survival),
      enraged: this.isPhaseEnraged(),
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
      curveLaserCount: this.curveLasers.length,
      satelliteCount: this.satellites.length,
      elapsedSec: Math.round(this.elapsedSec * 10) / 10,
      spellCardsCaptured: this.spellCardsCaptured,
      totalSpellCards,
      spellCardsRemaining,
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

    // 4) 得分点道具（经典东方正立带框「点」方章，与圆形发光敌弹彻底区分；且半透明置于弹幕层之下以免遮挡敌弹）
    for (const s of this.stars) {
      ctx.save();
      ctx.globalAlpha = 0.82;
      if (s.age >= 0.07) {
        const mag = Math.hypot(s.vx, s.vy);
        if (mag > 40) {
          ctx.strokeStyle = "rgba(125, 211, 252, 0.34)";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.lineTo(s.x - (s.vx / mag) * 10, s.y - (s.vy / mag) * 10);
          ctx.stroke();
        }
      }
      const bx = Math.round(s.x) - 4;
      const by = Math.round(s.y) - 4;
      ctx.fillStyle = "#0c2a4d";
      ctx.fillRect(bx, by, 9, 9);
      ctx.strokeStyle = "#7dd3fc";
      ctx.lineWidth = 1;
      ctx.strokeRect(bx + 0.5, by + 0.5, 8, 8);
      ctx.fillStyle = "#fde047";
      ctx.fillRect(bx + 1, by + 1, 7, 1.5);
      ctx.fillStyle = "#fef08a";
      ctx.font = "bold 7px monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("点", bx + 4.5, by + 5.6);
      ctx.restore();
    }

    // 5) 直线激光（预告线 + 实弹光柱）与曲线激光（LuaSTG BentLaser）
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

    for (const cl of this.curveLasers) {
      if (cl.nodes.length < 2) continue;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(cl.nodes[0].x, cl.nodes[0].y);
      for (let i = 1; i < cl.nodes.length; i++) {
        ctx.lineTo(cl.nodes[i].x, cl.nodes[i].y);
      }
      ctx.strokeStyle = cl.color;
      ctx.globalAlpha = 0.86;
      ctx.lineWidth = cl.width + 2.5;
      ctx.stroke();
      ctx.strokeStyle = "#ffffff";
      ctx.globalAlpha = 0.96;
      ctx.lineWidth = Math.max(2, cl.width * 0.46);
      ctx.stroke();
      const head = cl.nodes[cl.nodes.length - 1];
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(head.x, head.y, cl.width * 0.52, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 5.5) 环绕使魔/子机（Satellites）
    for (const sat of this.satellites) {
      ctx.save();
      ctx.translate(sat.x, sat.y);
      ctx.rotate(this.elapsedSec * 2.6 + sat.index);
      ctx.strokeStyle = sat.color;
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, 10, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = sat.color;
      ctx.globalAlpha = 0.35;
      ctx.beginPath();
      ctx.arc(0, 0, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.globalAlpha = 0.95;
      ctx.fillRect(-2.5, -2.5, 5, 5);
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
        // 东方出生雾效与贴脸保护透明淡入
        if (b.spawnGrace !== undefined && b.age < b.spawnGrace) {
          ctx.globalAlpha = 0.42;
        } else if (b.age < 0.12) {
          const t = b.age / 0.12;
          ctx.globalAlpha = 0.45 + t * 0.55;
          ctx.scale(1.45 - t * 0.45, 1.45 - t * 0.45);
        }
        const outerColor = b.frozen && !b.unfrozen ? "#d9fbff" : b.color;
        ctx.fillStyle = outerColor;
        const r = b.radius;
        if (b.shape === "rice" || b.shape === "crystal") {
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 1.65, r * 0.85, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 0.9, r * 0.42, 0, 0, Math.PI * 2);
          ctx.fill();
        } else if (b.shape === "needle") {
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 2.1, r * 0.52, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.fillRect(-r * 1.1, -r * 0.24, r * 2.2, r * 0.48);
        } else if (b.shape === "kunai" || b.shape === "knife") {
          ctx.beginPath();
          ctx.moveTo(r * 2.0, 0);
          ctx.lineTo(-r * 0.4, r * 0.95);
          ctx.lineTo(-r * 1.5, 0);
          ctx.lineTo(-r * 0.4, -r * 0.95);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.moveTo(r * 1.35, 0);
          ctx.lineTo(-r * 0.3, r * 0.42);
          ctx.lineTo(-r * 0.9, 0);
          ctx.lineTo(-r * 0.3, -r * 0.42);
          ctx.closePath();
          ctx.fill();
        } else if (b.shape === "star") {
          ctx.rotate(this.elapsedSec * 5.5);
          ctx.beginPath();
          for (let i = 0; i < 10; i++) {
            const rad = i % 2 === 0 ? r * 1.45 : r * 0.65;
            const a = (Math.PI * i) / 5;
            if (i === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
            else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
          }
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(1.6, r * 0.5), 0, Math.PI * 2);
          ctx.fill();
        } else if (b.shape === "amulet") {
          ctx.fillRect(-r * 1.25, -r * 0.9, r * 2.5, r * 1.8);
          ctx.fillStyle = b.coreColor;
          ctx.fillRect(-r * 0.78, -r * 0.5, r * 1.56, r * 1.0);
        } else if (b.shape === "petal") {
          ctx.beginPath();
          ctx.ellipse(0, 0, r * 1.45, r * 0.95, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.ellipse(r * 0.2, 0, r * 0.7, r * 0.45, 0, 0, Math.PI * 2);
          ctx.fill();
        } else if (b.shape === "butterfly") {
          ctx.beginPath();
          ctx.ellipse(-r * 0.25, -r * 0.75, r * 1.15, r * 0.72, -0.35, 0, Math.PI * 2);
          ctx.ellipse(-r * 0.25, r * 0.75, r * 1.15, r * 0.72, 0.35, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(1.8, r * 0.55), 0, Math.PI * 2);
          ctx.fill();
        } else if (b.shape === "ring_orb") {
          ctx.strokeStyle = outerColor;
          ctx.lineWidth = Math.max(2, r * 0.45);
          ctx.beginPath();
          ctx.arc(0, 0, r * 1.18, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(1.8, r * 0.56), 0, Math.PI * 2);
          ctx.fill();
        } else if (b.shape === "fireball") {
          ctx.beginPath();
          ctx.arc(0, 0, r * 1.32, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#ffe082";
          ctx.beginPath();
          ctx.arc(r * 0.15, 0, r * 0.82, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(r * 0.25, 0, r * 0.42, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, r + 1.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = b.coreColor;
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(1.8, r * 0.56), 0, Math.PI * 2);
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
    const curPhase = this.encounter.phases[this.phaseIndex];
    const isSurvival = Boolean(curPhase?.survival);
    const enraged = this.isPhaseEnraged();
    // Boss 环绕血量圆弧（耐久符卡展示蓝金护盾环，发狂阶段脉冲红光）
    const hpRatio = isSurvival ? 1 : Math.max(0, Math.min(1, this.bossHp / Math.max(1, this.bossMaxHp)));
    ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, 28, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = isSurvival ? "#7ee8fa" : enraged ? "#ff3b5c" : "#ff6b8b";
    ctx.lineWidth = enraged ? 3.8 : 3;
    ctx.beginPath();
    ctx.arc(x, y, 28, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * hpRatio);
    ctx.stroke();
    if (enraged) {
      ctx.strokeStyle = `rgba(255, 68, 96, ${(0.3 + Math.sin(this.elapsedSec * 12) * 0.2).toFixed(2)})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 35, 0, Math.PI * 2);
      ctx.stroke();
    }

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
