/**
 * 《奇奇怪界》式大地图即时动作战斗引擎（纯运行底座，零预设敌人/零程序化补怪）。
 *
 * 严格遵守 seed/SEED_SCOPE.md：
 * - 仅从 Agent 生成的区块实体中（`entity.kind === "enemy"` 或存在 `entity.combat`）激活实时敌人。
 * - 提供完整的射击（灵梦追踪御札 / 魔理沙高速星弹）、拂尘/扫帚消弹近战斩、闪避无敌帧与残影、
 *   实时敌机巡逻/索敌/弹幕发射、障碍物与受击判定、灵力回复与 0 HP 安全回撤机制。
 * - 更新逻辑完全无 DOM 依赖，可在 Vitest 环境中纯无头仿真测试。
 */

import {
  CHUNK_SIZE,
  ChunkData,
  CombatRuleModifiers,
  OverworldEnemyCombatDef,
  OverworldEnemyPattern,
  WorldEntity,
  chunkKey,
} from "../../shared/world/types";
import { clampCombatRuleModifiers } from "../../shared/world/validator";

export type { OverworldEnemyCombatDef, OverworldEnemyPattern };
export type OverworldEnemyConfig = Partial<OverworldEnemyCombatDef>;

export interface ActiveOverworldEnemy {
  entityId: string;
  chunkKey: string;
  entity: WorldEntity;
  chunk: ChunkData;
  homeWx: number;
  homeWy: number;
  wx: number;
  wy: number;
  vx: number;
  vy: number;
  hp: number;
  maxHp: number;
  speed: number;
  aggroRadiusPx: number;
  patrolRadiusPx: number;
  pattern: OverworldEnemyPattern;
  /** 多段弹幕循环序列（长度 ≤1 时只用 pattern） */
  patterns: OverworldEnemyPattern[];
  patternIdx: number;
  /** 体型缩放（影响绘制、受击与接触判定） */
  scale: number;
  elite: boolean;
  fireIntervalMs: number;
  bulletSpeed: number;
  bulletColor: string;
  damage: number;
  nextFireAt: number;
  spiralAngle: number;
  patrolAngle: number;
  patrolTimer: number;
  hitFlashUntil: number;
  knockbackVx: number;
  knockbackVy: number;
  knockbackUntil: number;
  dashUntil: number;
  dashVx: number;
  dashVy: number;
  aggroed: boolean;
  leashing: boolean;
  defeated: boolean;
}

export interface OverworldProjectile {
  id: number;
  owner: "player" | "enemy";
  kind: "ofuda" | "star" | "orb" | "pellet";
  wx: number;
  wy: number;
  vx: number;
  vy: number;
  radius: number;
  damage: number;
  color: string;
  accent: string;
  homing?: boolean;
  homingTurnRate?: number;
  bornAt: number;
  maxLifeMs: number;
}

export interface MeleeArcSwing {
  wx: number;
  wy: number;
  angle: number;
  arcHalfRad: number;
  radius: number;
  startAt: number;
  durationMs: number;
  character: "reimu" | "marisa";
  hitEnemyIds: Set<string>;
}

export interface OverworldAfterimage {
  wx: number;
  wy: number;
  dir: "down" | "left" | "right" | "up";
  character: "reimu" | "marisa";
  bornAt: number;
  durationMs: number;
}

export interface OverworldParticle {
  wx: number;
  wy: number;
  vx: number;
  vy: number;
  color: string;
  size: number;
  bornAt: number;
  lifeMs: number;
}

export interface SpiritOrb {
  wx: number;
  wy: number;
  vx: number;
  vy: number;
  value: number;
  bornAt: number;
  maxLifeMs: number;
}

export interface OverworldCombatSnapshot {
  hp: number;
  maxHp: number;
  spirit: number;
  maxSpirit: number;
  isDodging: boolean;
  isInvulnerable: boolean;
  meleeActive: boolean;
  meleeCooldownRatio: number;
  dodgeCooldownRatio: number;
  activeEnemyCount: number;
  /** 当前所在区块内或临近索敌范围内的敌影数（位于 (0,0) 博丽神社安全区内恒为 0，供 HUD 保持境内平稳） */
  localEnemyCount: number;
  playerBulletCount: number;
  enemyBulletCount: number;
  defeatedCount: number;
  canceledBulletsCount: number;
}

export interface OverworldCombatCallbacks {
  isWorldPassable: (wx: number, wy: number) => boolean;
  isProjectilePassable?: (wx: number, wy: number) => boolean;
  isEntityVisible: (ent: WorldEntity) => boolean;
  onEnemyDefeated?: (entity: WorldEntity, chunk: ChunkData) => void;
  onPlayerDamaged?: (damage: number, hpLeft: number) => void;
  onPlayerDowned?: () => void;
}

export const SHRINE_CHUNK_PX = CHUNK_SIZE * 16;

/** 博丽神社起始区块 (0,0) 安全区判定（0 <= wx < 256 && 0 <= wy < 256） */
export function isInShrineSafeZone(wx: number, wy: number): boolean {
  return wx >= 0 && wx < SHRINE_CHUNK_PX && wy >= 0 && wy < SHRINE_CHUNK_PX;
}

/** 判断一个世界实体是否属于大地图即时战斗敌机（仅认 Agent 显式声明，零兜底生成） */
export function isOverworldCombatEnemy(ent: WorldEntity): boolean {
  const rec = ent as WorldEntity & { kind: string; combat?: OverworldEnemyConfig };
  return rec.kind === "enemy" || Boolean(rec.combat);
}

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function dirToAngle(dir: "down" | "left" | "right" | "up"): number {
  switch (dir) {
    case "right": return 0;
    case "down": return Math.PI / 2;
    case "left": return Math.PI;
    case "up": return -Math.PI / 2;
  }
}

export class OverworldCombatEngine {
  public hp = 100;
  public maxHp = 100;
  public spirit = 30;
  public maxSpirit = 100;

  public invulnUntil = 0;
  public lastDamagedAt = 0;
  public fireCooldownUntil = 0;
  public meleeCooldownUntil = 0;
  public dodgeCooldownUntil = 0;
  public dodgeActiveUntil = 0;
  public dodgeVx = 0;
  public dodgeVy = 0;

  public defeatedCount = 0;
  public canceledBulletsCount = 0;
  public hitFlashUntil = 0;

  public enemies = new Map<string, ActiveOverworldEnemy>();
  public projectiles: OverworldProjectile[] = [];
  public meleeSwings: MeleeArcSwing[] = [];
  public afterimages: OverworldAfterimage[] = [];
  public particles: OverworldParticle[] = [];
  public spiritOrbs: SpiritOrb[] = [];

  private nextProjectileId = 1;
  private lastAfterimageAt = 0;
  private lastPlayerWx = 7.5 * 16;
  private lastPlayerWy = 9.5 * 16;
  private ruleModifiers: CombatRuleModifiers = {};
  private lastDodgeCooldownMs = 620;

  public setRuleModifiers(mods?: CombatRuleModifiers | null): void {
    this.ruleModifiers = clampCombatRuleModifiers(mods) ?? {};
  }

  public getRuleModifiers(): CombatRuleModifiers {
    return { ...this.ruleModifiers };
  }

  private getDodgeCooldownMs(): number {
    return Math.max(120, Math.round(620 * (this.ruleModifiers.dodgeCooldownMultiplier ?? 1)));
  }

  public resetPlayer(): void {
    this.hp = this.maxHp;
    this.spirit = 30;
    this.invulnUntil = 0;
    this.lastDamagedAt = 0;
    this.fireCooldownUntil = 0;
    this.meleeCooldownUntil = 0;
    this.dodgeCooldownUntil = 0;
    this.dodgeActiveUntil = 0;
    this.projectiles = [];
    this.meleeSwings = [];
    this.afterimages = [];
    this.particles = [];
    this.spiritOrbs = [];
  }

  /** 神社古井/茶棚/石碑等对话治愈选项：恢复体力与灵力并绽放柔和治愈粒子 */
  public healPlayer(now = performance.now(), hpRatio = 1, spiritBonus = 45): void {
    const targetHp = Math.min(this.maxHp, Math.max(this.hp, Math.round(this.maxHp * hpRatio)));
    this.hp = targetHp;
    this.spirit = Math.min(this.maxSpirit, this.spirit + spiritBonus);
    this.spawnParticles(this.lastPlayerWx, this.lastPlayerWy - 6, "#88f7b2", 14, now, 52, 460);
    this.spawnParticles(this.lastPlayerWx, this.lastPlayerWy - 8, "#fff6c8", 8, now, 36, 380);
  }

  public clearRuntimeEntities(): void {
    this.enemies.clear();
    this.projectiles = [];
    this.meleeSwings = [];
    this.afterimages = [];
    this.particles = [];
    this.spiritOrbs = [];
  }

  /**
   * 仅从已加载区块中 Agent 放置的敌机实体同步实时敌人。
   * 若 Agent 未放置任何敌机，则地图上保持 0 个敌机（严守 SEED_SCOPE.md）。
   */
  public syncEnemiesFromChunks(
    chunks: Map<string, ChunkData>,
    flags: Record<string, boolean>,
    isEntityVisible: (ent: WorldEntity) => boolean,
    now: number,
  ): void {
    const activeIds = new Set<string>();
    for (const [ck, chunk] of chunks.entries()) {
      // 博丽神社起始区块 (0,0) 为和平安全区，不刷出敌对战斗单位
      if (chunk.cx === 0 && chunk.cy === 0) continue;
      for (const ent of chunk.entities ?? []) {
        if (!isOverworldCombatEnemy(ent)) continue;
        const combatCfg = (ent as WorldEntity & { combat?: OverworldEnemyConfig }).combat;
        if (!isEntityVisible(ent)) continue;
        if (combatCfg?.defeatFlag && flags[combatCfg.defeatFlag]) continue;
        if (ent.completedIfFlag && flags[ent.completedIfFlag]) continue;

        activeIds.add(ent.id);
        const existing = this.enemies.get(ent.id);
        if (existing) {
          existing.entity = ent;
          existing.chunk = chunk;
          existing.chunkKey = ck;
          continue;
        }

        const homeWx = (chunk.cx * CHUNK_SIZE + ent.x + 0.5) * 16;
        const homeWy = (chunk.cy * CHUNK_SIZE + ent.y + 0.75) * 16;
        const maxHp = Math.max(10, combatCfg?.hp ?? 45);
        this.enemies.set(ent.id, {
          entityId: ent.id,
          chunkKey: ck,
          entity: ent,
          chunk,
          homeWx,
          homeWy,
          wx: homeWx,
          wy: homeWy,
          vx: 0,
          vy: 0,
          hp: maxHp,
          maxHp,
          speed: Math.max(14, Math.min(90, combatCfg?.speed ?? 32)),
          aggroRadiusPx: Math.max(48, (combatCfg?.aggroRadius ?? 7) * 16),
          patrolRadiusPx: Math.max(12, (combatCfg?.patrolRadius ?? 2.2) * 16),
          pattern: combatCfg?.pattern ?? "aimed",
          patterns: Array.isArray(combatCfg?.patterns) ? combatCfg!.patterns!.slice(0, 6) : [],
          patternIdx: 0,
          scale: Math.max(1, Math.min(3, combatCfg?.scale ?? 1)),
          elite: combatCfg?.elite === true,
          fireIntervalMs: Math.max(450, combatCfg?.fireIntervalMs ?? 1500),
          bulletSpeed: Math.max(45, Math.min(200, combatCfg?.bulletSpeed ?? 88)),
          bulletColor: combatCfg?.bulletColor ?? ent.appearance.accent ?? "#ff5e7a",
          damage: Math.max(4, Math.min(40, combatCfg?.damage ?? 12)),
          nextFireAt: now + 550 + (ent.x * 73 + ent.y * 41) % 600,
          spiralAngle: 0,
          patrolAngle: ((ent.x * 37 + ent.y * 19) % 628) / 100,
          patrolTimer: 0,
          hitFlashUntil: 0,
          knockbackVx: 0,
          knockbackVy: 0,
          knockbackUntil: 0,
          dashUntil: 0,
          dashVx: 0,
          dashVy: 0,
          aggroed: false,
          leashing: false,
          defeated: false,
        });
      }
    }

    for (const id of [...this.enemies.keys()]) {
      if (!activeIds.has(id)) {
        this.enemies.delete(id);
      }
    }
  }

  /** C-2: 发射灵梦追踪御札 / 魔理沙高速星弹 */
  public firePlayerShot(
    playerWx: number,
    playerWy: number,
    aimAngle: number,
    character: "reimu" | "marisa",
    now: number,
  ): boolean {
    if (now < this.fireCooldownUntil) return false;
    const muzzleX = playerWx + Math.cos(aimAngle) * 7;
    const muzzleY = playerWy - 5 + Math.sin(aimAngle) * 7;

    const dmgMult = this.ruleModifiers.playerDamageMultiplier ?? 1;
    if (character === "reimu") {
      this.fireCooldownUntil = now + 175;
      const spreadOffsets = [-0.14, 0.14];
      const shotDamage = Math.max(1, Math.round(14 * dmgMult * 10) / 10);
      for (const off of spreadOffsets) {
        const ang = aimAngle + off;
        const speed = 195;
        this.projectiles.push({
          id: this.nextProjectileId++,
          owner: "player",
          kind: "ofuda",
          wx: muzzleX,
          wy: muzzleY,
          vx: Math.cos(ang) * speed,
          vy: Math.sin(ang) * speed,
          radius: 4.5,
          damage: shotDamage,
          color: "#f7efe4",
          accent: "#d93640",
          homing: true,
          homingTurnRate: 4.2,
          bornAt: now,
          maxLifeMs: 1350,
        });
      }
    } else {
      this.fireCooldownUntil = now + 150;
      const spreadOffsets = [-0.16, 0, 0.16];
      const shotDamage = Math.max(1, Math.round(10 * dmgMult * 10) / 10);
      for (const off of spreadOffsets) {
        const ang = aimAngle + off;
        const speed = 260;
        this.projectiles.push({
          id: this.nextProjectileId++,
          owner: "player",
          kind: "star",
          wx: muzzleX,
          wy: muzzleY,
          vx: Math.cos(ang) * speed,
          vy: Math.sin(ang) * speed,
          radius: 4.2,
          damage: shotDamage,
          color: "#ffe36e",
          accent: "#72e8ff",
          homing: false,
          bornAt: now,
          maxLifeMs: 1050,
        });
      }
    }

    this.spawnParticles(muzzleX, muzzleY, character === "reimu" ? "#ff929a" : "#ffe880", 3, 45, now, 180);
    return true;
  }

  /** C-3: 拂尘/扫帚近战挥砍 —— 主动消除扇形及贴身敌弹并击伤/击退近身敌人 */
  public triggerMelee(
    playerWx: number,
    playerWy: number,
    aimAngle: number,
    character: "reimu" | "marisa",
    now: number,
    callbacks?: Pick<OverworldCombatCallbacks, "onEnemyDefeated">,
  ): { triggered: boolean; canceledBullets: number; hitEnemies: number } {
    if (now < this.meleeCooldownUntil) {
      return { triggered: false, canceledBullets: 0, hitEnemies: 0 };
    }
    this.meleeCooldownUntil = now + 360;
    const swing: MeleeArcSwing = {
      wx: playerWx,
      wy: playerWy - 4,
      angle: aimAngle,
      arcHalfRad: Math.PI * 0.6,
      radius: 36,
      startAt: now,
      durationMs: 210,
      character,
      hitEnemyIds: new Set<string>(),
    };
    this.meleeSwings.push(swing);
    const res = this.resolveMeleeSwing(swing, now, callbacks);
    return { triggered: true, ...res };
  }

  private resolveMeleeSwing(
    swing: MeleeArcSwing,
    now: number,
    callbacks?: Pick<OverworldCombatCallbacks, "onEnemyDefeated">,
  ): { canceledBullets: number; hitEnemies: number } {
    let canceledBullets = 0;
    let hitEnemies = 0;

    // 1) 主动消除扇形范围内与紧贴身周的敌方弹幕
    const remaining: OverworldProjectile[] = [];
    for (const proj of this.projectiles) {
      if (proj.owner !== "enemy") {
        remaining.push(proj);
        continue;
      }
      const dx = proj.wx - swing.wx;
      const dy = proj.wy - swing.wy;
      const dist = Math.hypot(dx, dy);
      const angDiff = Math.abs(normalizeAngle(Math.atan2(dy, dx) - swing.angle));
      const inArc = dist <= swing.radius + proj.radius && (dist <= 18 || angDiff <= swing.arcHalfRad);
      if (inArc) {
        canceledBullets += 1;
        this.canceledBulletsCount += 1;
        this.spirit = Math.min(this.maxSpirit, this.spirit + 6);
        this.spawnParticles(proj.wx, proj.wy, "#9bf3ff", 5, 70, now, 280);
      } else {
        remaining.push(proj);
      }
    }
    this.projectiles = remaining;

    // 2) 对扇形内敌人造成近战伤害与击退
    for (const enemy of this.enemies.values()) {
      if (enemy.defeated || swing.hitEnemyIds.has(enemy.entityId)) continue;
      const dx = enemy.wx - swing.wx;
      const dy = (enemy.wy - 6 * enemy.scale) - swing.wy;
      const dist = Math.hypot(dx, dy);
      const angDiff = Math.abs(normalizeAngle(Math.atan2(dy, dx) - swing.angle));
      if (dist <= swing.radius + 8 * enemy.scale && (dist <= 18 * enemy.scale || angDiff <= swing.arcHalfRad)) {
        swing.hitEnemyIds.add(enemy.entityId);
        hitEnemies += 1;
        const pushAng = dist > 0.5 ? Math.atan2(dy, dx) : swing.angle;
        const knock = enemy.elite ? 60 : 145;
        enemy.knockbackVx = Math.cos(pushAng) * knock;
        enemy.knockbackVy = Math.sin(pushAng) * knock;
        enemy.knockbackUntil = now + 170;
        const dmgMult = this.ruleModifiers.playerDamageMultiplier ?? 1;
        const meleeDamage = Math.max(1, Math.round(24 * dmgMult * 10) / 10);
        this.damageEnemy(enemy, meleeDamage, now, callbacks);
      }
    }

    return { canceledBullets, hitEnemies };
  }

  /** C-4: 瞬步闪避（短暂无敌帧 + 残影轨迹） */
  public triggerDodge(
    playerWx: number,
    playerWy: number,
    moveDx: number,
    moveDy: number,
    facingDir: "down" | "left" | "right" | "up",
    character: "reimu" | "marisa",
    now: number,
  ): boolean {
    if (now < this.dodgeCooldownUntil) return false;
    let dx = moveDx;
    let dy = moveDy;
    const len = Math.hypot(dx, dy);
    if (len < 0.01) {
      dx = facingDir === "left" ? -1 : facingDir === "right" ? 1 : 0;
      dy = facingDir === "up" ? -1 : facingDir === "down" ? 1 : 0;
    } else {
      dx /= len;
      dy /= len;
    }

    const dashSpeed = 220;
    this.dodgeVx = dx * dashSpeed;
    this.dodgeVy = dy * dashSpeed;
    this.dodgeActiveUntil = now + 185;
    this.invulnUntil = Math.max(this.invulnUntil, now + 310);
    const dodgeCdMs = this.getDodgeCooldownMs();
    this.lastDodgeCooldownMs = dodgeCdMs;
    this.dodgeCooldownUntil = now + dodgeCdMs;
    this.lastAfterimageAt = now;

    this.afterimages.push({
      wx: playerWx,
      wy: playerWy,
      dir: facingDir,
      character,
      bornAt: now,
      durationMs: 260,
    });
    this.spawnParticles(playerWx, playerWy - 4, character === "reimu" ? "#ffcad0" : "#fff1a8", 6, 55, now, 220);
    return true;
  }

  public isDodging(now: number): boolean {
    return now < this.dodgeActiveUntil;
  }

  public isInvulnerable(now: number): boolean {
    return now < this.invulnUntil;
  }

  private damageEnemy(
    enemy: ActiveOverworldEnemy,
    amount: number,
    now: number,
    callbacks?: Pick<OverworldCombatCallbacks, "onEnemyDefeated">,
  ): void {
    if (enemy.defeated) return;
    enemy.hp = Math.max(0, enemy.hp - amount);
    enemy.hitFlashUntil = now + 110;
    enemy.aggroed = true;
    this.spirit = Math.min(this.maxSpirit, this.spirit + 2.5);
    this.spawnParticles(enemy.wx, enemy.wy - 6, "#fff0b3", 4, 65, now, 220);

    if (enemy.hp <= 0) {
      enemy.defeated = true;
      this.defeatedCount += 1;
      this.enemies.delete(enemy.entityId);
      this.spawnParticles(enemy.wx, enemy.wy - 6, enemy.bulletColor, 14, 95, now, 420);
      this.spawnParticles(enemy.wx, enemy.wy - 6, "#fff8d6", 8, 65, now, 340);
      for (let i = 0; i < 3; i++) {
        const ang = (Math.PI * 2 * i) / 3 + 0.4;
        this.spiritOrbs.push({
          wx: enemy.wx,
          wy: enemy.wy - 6,
          vx: Math.cos(ang) * 42,
          vy: Math.sin(ang) * 42,
          value: 6,
          bornAt: now,
          maxLifeMs: 5500,
        });
      }
      callbacks?.onEnemyDefeated?.(enemy.entity, enemy.chunk);
    }
  }

  private fireEnemyPattern(enemy: ActiveOverworldEnemy, playerWx: number, playerWy: number, now: number): void {
    const ox = enemy.wx;
    const oy = enemy.wy - 6;
    const baseAngle = Math.atan2(playerWy - 4 - oy, playerWx - ox);
    const spd = enemy.bulletSpeed * (this.ruleModifiers.enemyBulletSpeedMultiplier ?? 1);
    const col = enemy.bulletColor;

    const pushEnemyBullet = (ang: number, speedMul = 1, radius = 3.5) => {
      this.projectiles.push({
        id: this.nextProjectileId++,
        owner: "enemy",
        kind: "orb",
        wx: ox,
        wy: oy,
        vx: Math.cos(ang) * spd * speedMul,
        vy: Math.sin(ang) * spd * speedMul,
        radius,
        damage: enemy.damage,
        color: col,
        accent: "#fff8f0",
        bornAt: now,
        maxLifeMs: 3600,
      });
    };

    switch (enemy.pattern) {
      case "ring": {
        const count = 8;
        const offset = enemy.spiralAngle;
        enemy.spiralAngle += 0.28;
        for (let i = 0; i < count; i++) {
          pushEnemyBullet(offset + (Math.PI * 2 * i) / count, 0.9, 3.4);
        }
        break;
      }
      case "spread": {
        const count = 5;
        const span = 0.95;
        for (let i = 0; i < count; i++) {
          const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
          pushEnemyBullet(baseAngle + frac * span, 0.95, 3.4);
        }
        break;
      }
      case "spiral": {
        const arms = 3;
        for (let i = 0; i < arms; i++) {
          pushEnemyBullet(enemy.spiralAngle + (Math.PI * 2 * i) / arms, 0.92, 3.4);
        }
        enemy.spiralAngle += 0.48;
        break;
      }
      case "dash": {
        enemy.dashVx = Math.cos(baseAngle) * Math.max(105, enemy.speed * 3.1);
        enemy.dashVy = Math.sin(baseAngle) * Math.max(105, enemy.speed * 3.1);
        enemy.dashUntil = now + 340;
        for (const off of [-0.55, -0.2, 0.2, 0.55]) {
          pushEnemyBullet(baseAngle + off, 0.85, 3.2);
        }
        break;
      }
      case "aimed":
      default: {
        pushEnemyBullet(baseAngle, 1.05, 3.6);
        pushEnemyBullet(baseAngle - 0.14, 0.88, 3.1);
        pushEnemyBullet(baseAngle + 0.14, 0.88, 3.1);
        break;
      }
    }
  }

  public update(
    dt: number,
    now: number,
    playerState: {
      wx: number;
      wy: number;
      dir: "down" | "left" | "right" | "up";
      character: "reimu" | "marisa";
      inShrine: boolean;
    },
    callbacks: OverworldCombatCallbacks,
  ): { playerDeltaX: number; playerDeltaY: number } {
    let playerDeltaX = 0;
    let playerDeltaY = 0;
    this.lastPlayerWx = playerState.wx;
    this.lastPlayerWy = playerState.wy;
    const projPassable = callbacks.isProjectilePassable ?? callbacks.isWorldPassable;

    // 1) 闪避位移与残影生成
    if (now < this.dodgeActiveUntil) {
      playerDeltaX = this.dodgeVx * dt;
      playerDeltaY = this.dodgeVy * dt;
      if (now - this.lastAfterimageAt >= 42) {
        this.lastAfterimageAt = now;
        this.afterimages.push({
          wx: playerState.wx,
          wy: playerState.wy,
          dir: playerState.dir,
          character: playerState.character,
          bornAt: now,
          durationMs: 250,
        });
      }
    }

    // 2) 更新近战挥砍并在活跃帧持续消弹
    const liveSwings: MeleeArcSwing[] = [];
    for (const sw of this.meleeSwings) {
      if (now - sw.startAt < sw.durationMs) {
        sw.wx = playerState.wx;
        sw.wy = playerState.wy - 4;
        this.resolveMeleeSwing(sw, now, callbacks);
        liveSwings.push(sw);
      }
    }
    this.meleeSwings = liveSwings;

    // 3) 敌机巡逻、索敌、移动、安全区隔离与脱战回巢（R2-2）
    const playerInShrine = playerState.inShrine || isInShrineSafeZone(playerState.wx, playerState.wy);
    const canEnemyStand = (x: number, y: number) =>
      !isInShrineSafeZone(x - 4, y - 2) &&
      !isInShrineSafeZone(x + 4, y - 2) &&
      !isInShrineSafeZone(x - 4, y + 2) &&
      !isInShrineSafeZone(x + 4, y + 2) &&
      callbacks.isWorldPassable(x - 4, y - 2) &&
      callbacks.isWorldPassable(x + 4, y - 2) &&
      callbacks.isWorldPassable(x - 4, y + 2) &&
      callbacks.isWorldPassable(x + 4, y + 2);

    let anyAggro = false;
    for (const enemy of this.enemies.values()) {
      if (enemy.defeated) continue;
      const dxToPlayer = playerState.wx - enemy.wx;
      const dyToPlayer = playerState.wy - enemy.wy;
      const distToPlayer = Math.hypot(dxToPlayer, dyToPlayer);
      const dxHome = enemy.homeWx - enemy.wx;
      const dyHome = enemy.homeWy - enemy.wy;
      const distFromHome = Math.hypot(dxHome, dyHome);
      const leashRadiusPx = Math.max(enemy.aggroRadiusPx * 1.5, 192);

      // 玩家在神社安全区内，或敌机被拉离巢穴过远时强制脱战并平滑回巢
      if (playerInShrine) {
        enemy.aggroed = false;
        if (distFromHome > enemy.patrolRadiusPx) {
          enemy.leashing = true;
        }
      } else if (distFromHome > leashRadiusPx) {
        enemy.aggroed = false;
        enemy.leashing = true;
      }

      if (enemy.leashing) {
        if (distFromHome <= Math.max(12, enemy.patrolRadiusPx * 0.65)) {
          enemy.leashing = false;
        }
      } else if (!playerInShrine) {
        if (distToPlayer <= enemy.aggroRadiusPx) enemy.aggroed = true;
        else if (distToPlayer > enemy.aggroRadiusPx * 1.45) enemy.aggroed = false;
      }
      if (enemy.aggroed) anyAggro = true;

      let mvx = 0;
      let mvy = 0;
      if (now < enemy.knockbackUntil) {
        mvx = enemy.knockbackVx;
        mvy = enemy.knockbackVy;
      } else if (enemy.leashing) {
        const returnSpeed = enemy.speed * 1.15;
        if (distFromHome > 1) {
          mvx = (dxHome / distFromHome) * returnSpeed;
          mvy = (dyHome / distFromHome) * returnSpeed;
        }
      } else if (now < enemy.dashUntil && !playerInShrine) {
        mvx = enemy.dashVx;
        mvy = enemy.dashVy;
      } else if (enemy.aggroed && !playerInShrine) {
        const preferredDist = enemy.pattern === "dash" ? 26 : 58;
        if (distToPlayer > preferredDist + 10) {
          mvx = (dxToPlayer / Math.max(1, distToPlayer)) * enemy.speed;
          mvy = (dyToPlayer / Math.max(1, distToPlayer)) * enemy.speed;
        } else if (distToPlayer < preferredDist - 12) {
          mvx = -(dxToPlayer / Math.max(1, distToPlayer)) * enemy.speed * 0.65;
          mvy = -(dyToPlayer / Math.max(1, distToPlayer)) * enemy.speed * 0.65;
        } else {
          // 轻微绕行，制造弹幕对射灵动感
          const strafeAng = Math.atan2(dyToPlayer, dxToPlayer) + Math.PI / 2;
          mvx = Math.cos(strafeAng) * enemy.speed * 0.55;
          mvy = Math.sin(strafeAng) * enemy.speed * 0.55;
        }
      } else {
        enemy.patrolTimer += dt;
        enemy.patrolAngle += dt * 0.85;
        const targetX = enemy.homeWx + Math.cos(enemy.patrolAngle) * enemy.patrolRadiusPx;
        const targetY = enemy.homeWy + Math.sin(enemy.patrolAngle * 0.7) * enemy.patrolRadiusPx * 0.7;
        const pdx = targetX - enemy.wx;
        const pdy = targetY - enemy.wy;
        const pdist = Math.hypot(pdx, pdy);
        if (pdist > 2) {
          mvx = (pdx / pdist) * enemy.speed * 0.52;
          mvy = (pdy / pdist) * enemy.speed * 0.52;
        }
      }

      const nx = enemy.wx + mvx * dt;
      const ny = enemy.wy + mvy * dt;
      if (canEnemyStand(nx, enemy.wy)) enemy.wx = nx;
      if (canEnemyStand(enemy.wx, ny)) enemy.wy = ny;
      enemy.vx = mvx;
      enemy.vy = mvy;

      // 敌机发射弹幕（玩家位于 (0,0) 安全区或敌机回巢期间绝不开火）
      if (enemy.aggroed && !enemy.leashing && !playerInShrine && now >= enemy.nextFireAt) {
        if (enemy.patterns.length > 1) {
          enemy.pattern = enemy.patterns[enemy.patternIdx % enemy.patterns.length];
          enemy.patternIdx++;
        }
        const enraged = enemy.elite && enemy.hp <= enemy.maxHp * 0.5;
        const baseInterval = enemy.pattern === "spiral" ? Math.max(340, enemy.fireIntervalMs * 0.42) : enemy.fireIntervalMs;
        const interval = enraged ? Math.max(260, baseInterval * 0.68) : baseInterval;
        enemy.nextFireAt = now + interval;
        this.fireEnemyPattern(enemy, playerState.wx, playerState.wy, now);
      }

      // 贴身接触判定
      if (!playerInShrine && distToPlayer <= 11 * enemy.scale && now >= this.invulnUntil) {
        this.damagePlayer(Math.max(6, Math.round(enemy.damage * 0.8)), playerState.wx, playerState.wy, now, callbacks);
      }
    }

    // 4) 更新子弹物理、追踪与碰撞
    const nextProjectiles: OverworldProjectile[] = [];
    for (const proj of this.projectiles) {
      if (now - proj.bornAt > proj.maxLifeMs) continue;

      if (proj.owner === "player" && proj.homing) {
        const nearest = this.findNearestEnemy(proj.wx, proj.wy, 160);
        if (nearest) {
          const desired = Math.atan2(nearest.wy - 6 - proj.wy, nearest.wx - proj.wx);
          const cur = Math.atan2(proj.vy, proj.vx);
          const diff = normalizeAngle(desired - cur);
          const maxTurn = (proj.homingTurnRate ?? 4.0) * dt;
          const nextAng = cur + Math.max(-maxTurn, Math.min(maxTurn, diff));
          const speed = Math.hypot(proj.vx, proj.vy);
          proj.vx = Math.cos(nextAng) * speed;
          proj.vy = Math.sin(nextAng) * speed;
        }
      }

      proj.wx += proj.vx * dt;
      proj.wy += proj.vy * dt;

      // 敌方弹幕撞上博丽神社 (0,0) 大结界边界时自动消散，绝不越界伤人
      if (proj.owner === "enemy" && isInShrineSafeZone(proj.wx, proj.wy)) {
        this.spawnParticles(proj.wx, proj.wy, "#ffe6a3", 3, 40, now, 180);
        continue;
      }

      if (!projPassable(proj.wx, proj.wy)) {
        this.spawnParticles(proj.wx, proj.wy, proj.color, 3, 45, now, 180);
        continue;
      }

      if (proj.owner === "player") {
        let hit = false;
        for (const enemy of this.enemies.values()) {
          if (enemy.defeated) continue;
          const dist = Math.hypot(proj.wx - enemy.wx, proj.wy - (enemy.wy - 6 * enemy.scale));
          if (dist <= proj.radius + 9 * enemy.scale) {
            this.damageEnemy(enemy, proj.damage, now, callbacks);
            hit = true;
            break;
          }
        }
        if (hit) continue;
      } else {
        const dist = Math.hypot(proj.wx - playerState.wx, proj.wy - (playerState.wy - 5));
        if (dist <= proj.radius + 4.5) {
          if (now >= this.invulnUntil) {
            this.damagePlayer(proj.damage, playerState.wx, playerState.wy, now, callbacks);
          }
          this.spawnParticles(proj.wx, proj.wy, proj.color, 4, 55, now, 220);
          continue;
        }
      }

      nextProjectiles.push(proj);
    }
    this.projectiles = nextProjectiles;

    // 5) 灵力珠吸附回收（帧率无关高速磁吸，避免高刷屏阻尼卡住）
    const nextOrbs: SpiritOrb[] = [];
    for (const orb of this.spiritOrbs) {
      if (now - orb.bornAt > orb.maxLifeMs) continue;
      const ageSec = Math.max(0, (now - orb.bornAt) / 1000);
      const dx = playerState.wx - orb.wx;
      const dy = (playerState.wy - 6) - orb.wy;
      const dist = Math.hypot(dx, dy);
      const pullRadius = ageSec > 0.35 ? 240 : 150;
      if (ageSec >= 0.10 && dist < pullRadius) {
        const speed = Math.min(420, 220 + (ageSec - 0.10) * 520);
        if (dist <= Math.max(14, speed * dt + 5)) {
          this.spirit = Math.min(this.maxSpirit, this.spirit + orb.value);
          this.hp = Math.min(this.maxHp, this.hp + 2);
          this.spawnParticles(orb.wx, orb.wy, "#9bf3ff", 4, 40, now, 200);
          continue;
        }
        orb.vx = (dx / Math.max(1, dist)) * speed;
        orb.vy = (dy / Math.max(1, dist)) * speed;
      } else {
        if (dist <= 14) {
          this.spirit = Math.min(this.maxSpirit, this.spirit + orb.value);
          this.hp = Math.min(this.maxHp, this.hp + 2);
          this.spawnParticles(orb.wx, orb.wy, "#9bf3ff", 4, 40, now, 200);
          continue;
        }
        const damp = Math.pow(0.06, dt);
        orb.vx *= damp;
        orb.vy *= damp;
      }
      orb.wx += orb.vx * dt;
      orb.wy += orb.vy * dt;
      nextOrbs.push(orb);
    }
    this.spiritOrbs = nextOrbs;

    // 6) 粒子与残影清理
    this.afterimages = this.afterimages.filter((a) => now - a.bornAt < a.durationMs);
    const nextParticles: OverworldParticle[] = [];
    for (const pt of this.particles) {
      if (now - pt.bornAt >= pt.lifeMs) continue;
      pt.wx += pt.vx * dt;
      pt.wy += pt.vy * dt;
      pt.vx *= 0.92;
      pt.vy *= 0.92;
      nextParticles.push(pt);
    }
    this.particles = nextParticles;

    // 7) 神社/脱战温和回复 + 灵力被动自然回复（受 spiritRegenMultiplier 动态调节）
    if (this.hp < this.maxHp && (playerState.inShrine || (!anyAggro && now - this.lastDamagedAt > 4000))) {
      const rate = playerState.inShrine ? 9 : 3.5;
      this.hp = Math.min(this.maxHp, this.hp + rate * dt);
    }
    if (this.spirit < this.maxSpirit) {
      const spiritRegenMult = this.ruleModifiers.spiritRegenMultiplier ?? 1;
      const baseSpiritRate = playerState.inShrine ? 6 : 2.5;
      this.spirit = Math.min(this.maxSpirit, this.spirit + baseSpiritRate * spiritRegenMult * dt);
    }

    return { playerDeltaX, playerDeltaY };
  }

  private damagePlayer(
    amount: number,
    playerWx: number,
    playerWy: number,
    now: number,
    callbacks: OverworldCombatCallbacks,
  ): void {
    const defenseMult = this.ruleModifiers.playerDefenseMultiplier ?? 1;
    const effectiveDamage = Math.max(1, Math.round((amount / defenseMult) * 10) / 10);
    this.hp = Math.max(0, this.hp - effectiveDamage);
    this.invulnUntil = now + 850;
    this.lastDamagedAt = now;
    this.hitFlashUntil = now + 180;
    this.spawnParticles(playerWx, playerWy - 5, "#ff5b6e", 10, 85, now, 320);
    callbacks.onPlayerDamaged?.(effectiveDamage, this.hp);

    if (this.hp <= 0) {
      // 0 HP 安全恢复：无损回撤并清理周围敌弹，绝不损坏存档
      this.hp = this.maxHp;
      this.invulnUntil = now + 2200;
      this.projectiles = this.projectiles.filter((p) => p.owner === "player");
      callbacks.onPlayerDowned?.();
    }
  }

  public findNearestEnemy(wx: number, wy: number, maxDistPx = 180): ActiveOverworldEnemy | null {
    let best: ActiveOverworldEnemy | null = null;
    let bestDist = maxDistPx;
    for (const enemy of this.enemies.values()) {
      if (enemy.defeated) continue;
      const d = Math.hypot(enemy.wx - wx, enemy.wy - 6 - wy);
      if (d < bestDist) {
        bestDist = d;
        best = enemy;
      }
    }
    return best;
  }

  public spawnParticles(
    wx: number,
    wy: number,
    color: string,
    count: number,
    speed: number,
    now: number,
    lifeMs: number,
  ): void {
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / Math.max(1, count) + (i * 1.618) % 1;
      const mag = speed * (0.45 + ((i * 37) % 100) / 150);
      this.particles.push({
        wx,
        wy,
        vx: Math.cos(ang) * mag,
        vy: Math.sin(ang) * mag,
        color,
        size: i % 3 === 0 ? 2 : 1.5,
        bornAt: now,
        lifeMs,
      });
    }
    if (this.particles.length > 240) {
      this.particles.splice(0, this.particles.length - 240);
    }
  }

  public getSnapshot(now: number, playerPos?: { wx: number; wy: number }): OverworldCombatSnapshot {
    let playerBulletCount = 0;
    let enemyBulletCount = 0;
    for (const p of this.projectiles) {
      if (p.owner === "player") playerBulletCount += 1;
      else enemyBulletCount += 1;
    }
    const pwx = playerPos?.wx ?? this.lastPlayerWx;
    const pwy = playerPos?.wy ?? this.lastPlayerWy;
    let localEnemyCount = 0;
    if (!isInShrineSafeZone(pwx, pwy)) {
      const pcx = Math.floor(pwx / SHRINE_CHUNK_PX);
      const pcy = Math.floor(pwy / SHRINE_CHUNK_PX);
      const curChunkKey = chunkKey(pcx, pcy);
      for (const enemy of this.enemies.values()) {
        if (enemy.defeated) continue;
        const dist = Math.hypot(enemy.wx - pwx, enemy.wy - pwy);
        if (enemy.chunkKey === curChunkKey || dist <= enemy.aggroRadiusPx * 1.4) {
          localEnemyCount += 1;
        }
      }
    }
    const meleeLeft = Math.max(0, this.meleeCooldownUntil - now);
    const dodgeLeft = Math.max(0, this.dodgeCooldownUntil - now);
    return {
      hp: Math.round(this.hp * 10) / 10,
      maxHp: this.maxHp,
      spirit: Math.round(this.spirit * 10) / 10,
      maxSpirit: this.maxSpirit,
      isDodging: now < this.dodgeActiveUntil,
      isInvulnerable: now < this.invulnUntil,
      meleeActive: this.meleeSwings.length > 0,
      meleeCooldownRatio: Math.min(1, meleeLeft / 360),
      dodgeCooldownRatio: Math.min(1, dodgeLeft / Math.max(1, this.lastDodgeCooldownMs)),
      activeEnemyCount: this.enemies.size,
      localEnemyCount,
      playerBulletCount,
      enemyBulletCount,
      defeatedCount: this.defeatedCount,
      canceledBulletsCount: this.canceledBulletsCount,
    };
  }

  /** 绘制闪避残影（置于玩家本体之下） */
  public renderAfterimages(ctx: CanvasRenderingContext2D, now: number): void {
    for (const a of this.afterimages) {
      const prog = Math.min(1, (now - a.bornAt) / a.durationMs);
      const alpha = (1 - prog) * 0.48;
      if (alpha <= 0.02) continue;
      ctx.save();
      ctx.globalAlpha = alpha;
      const x = Math.round(a.wx - 6);
      const y = Math.round(a.wy - 18);
      ctx.fillStyle = a.character === "reimu" ? "#ff98a4" : "#89ecff";
      ctx.fillRect(x + 2, y + 2, 8, 15);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x + 4, y + 4, 4, 5);
      ctx.restore();
    }
  }

  /** 绘制单只实时敌机（含 customSprite 像素图、血条、受击闪白与索敌光环） */
  public renderEnemy(
    ctx: CanvasRenderingContext2D,
    enemy: ActiveOverworldEnemy,
    now: number,
    customSpriteCanvas?: HTMLCanvasElement | null,
  ): void {
    const bob = Math.round(Math.sin(now / 180 + enemy.homeWx * 0.1) * 1.4);
    const ex = Math.round(enemy.wx);
    const ey = Math.round(enemy.wy);
    const flash = now < enemy.hitFlashUntil;
    const app = enemy.entity.appearance;

    ctx.save();
    if (enemy.scale !== 1) {
      ctx.translate(ex, ey);
      ctx.scale(enemy.scale, enemy.scale);
      ctx.translate(-ex, -ey);
    }
    // 脚下阴影与敌意光环
    ctx.fillStyle = enemy.aggroed ? "rgba(235, 68, 90, 0.34)" : "rgba(0, 0, 0, 0.32)";
    ctx.beginPath();
    ctx.ellipse(ex, ey, enemy.aggroed ? 9 : 7, enemy.aggroed ? 4.5 : 3.2, 0, 0, Math.PI * 2);
    ctx.fill();

    let topY = ey - 19 + bob;
    if (customSpriteCanvas) {
      const drawX = Math.round(ex - customSpriteCanvas.width / 2);
      const drawY = Math.round(ey - customSpriteCanvas.height + 2 + bob);
      topY = drawY;
      ctx.drawImage(customSpriteCanvas, drawX, drawY);
      if (flash) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = 0.7;
        ctx.drawImage(customSpriteCanvas, drawX, drawY);
        ctx.restore();
      }
    } else {
      // Q 版妖精/妖怪像素小人（含翅膀）
      const x = ex - 8;
      const y = ey - 19 + bob;
      if (app.hat === "wings" || enemy.pattern === "spiral" || enemy.pattern === "ring") {
        ctx.fillStyle = flash ? "#ffffff" : "rgba(215, 240, 255, 0.85)";
        ctx.fillRect(x, y + 7, 3, 6);
        ctx.fillRect(x + 13, y + 7, 3, 6);
      }
      ctx.fillStyle = flash ? "#ffffff" : "#1c1226";
      ctx.fillRect(x + 3, y + 2, 10, 16);
      ctx.fillStyle = flash ? "#ffffff" : (app.outfit || "#6c3ba8");
      ctx.fillRect(x + 4, y + 9, 8, 8);
      ctx.fillStyle = flash ? "#fff0a6" : (app.accent || enemy.bulletColor);
      ctx.fillRect(x + 6, y + 10, 4, 5);
      ctx.fillStyle = flash ? "#ffffff" : "#f7dcc4";
      ctx.fillRect(x + 5, y + 4, 6, 5);
      ctx.fillStyle = flash ? "#ffffff" : (app.hair || "#4a90e2");
      ctx.fillRect(x + 4, y + 2, 8, 3);
      ctx.fillRect(x + 4, y + 5, 1, 3);
      ctx.fillRect(x + 11, y + 5, 1, 3);
      ctx.fillStyle = "#1c1226";
      ctx.fillRect(x + 6, y + 6, 1, 2);
      ctx.fillRect(x + 9, y + 6, 1, 2);
    }

    // 精英/中 Boss：头顶名字 + 加长血条（不随体型缩放，保持清晰）
    if (enemy.elite) {
      ctx.restore();
      ctx.save();
      const scaledTop = ey - (ey - topY) * enemy.scale;
      const bw = 40;
      const bx = Math.round(ex - bw / 2);
      const by = Math.round(scaledTop - 7);
      ctx.fillStyle = "rgba(15, 9, 22, 0.9)";
      ctx.fillRect(bx - 1, by - 1, bw + 2, 5);
      ctx.fillStyle = enemy.hp <= enemy.maxHp * 0.5 ? "#ff7a3d" : "#e34c50";
      ctx.fillRect(bx, by, Math.max(1, Math.round((enemy.hp / enemy.maxHp) * bw)), 3);
      ctx.font = "6px sans-serif";
      ctx.textAlign = "center";
      ctx.fillStyle = "#ffe08a";
      ctx.fillText(enemy.entity.name.slice(0, 10), ex, by - 2);
      ctx.textAlign = "start";
      ctx.restore();
      return;
    }
    // 迷你血条（受伤或索敌时显示）
    if (enemy.aggroed || enemy.hp < enemy.maxHp) {
      const bw = 18;
      const bx = ex - bw / 2;
      const by = topY - 5;
      ctx.fillStyle = "rgba(15, 9, 22, 0.85)";
      ctx.fillRect(bx - 1, by - 1, bw + 2, 4);
      ctx.fillStyle = "#e34c50";
      ctx.fillRect(bx, by, Math.max(1, Math.round((enemy.hp / enemy.maxHp) * bw)), 2);
    }
    ctx.restore();
  }

  /** 绘制全部大地图战斗投射物、近战消弹扇弧、灵力珠与粒子 */
  public renderEffects(ctx: CanvasRenderingContext2D, now: number): void {
    // 1) 近战消弹斩弧（拂尘/扫帚）
    for (const sw of this.meleeSwings) {
      const prog = Math.min(1, (now - sw.startAt) / sw.durationMs);
      const alpha = (1 - prog) * 0.85;
      const r = sw.radius * (0.72 + prog * 0.34);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = sw.character === "reimu" ? "#fff1d0" : "#ffe66d";
      ctx.lineWidth = 4.5 * (1 - prog * 0.5);
      ctx.beginPath();
      ctx.arc(sw.wx, sw.wy, r, sw.angle - sw.arcHalfRad, sw.angle + sw.arcHalfRad);
      ctx.stroke();

      ctx.strokeStyle = sw.character === "reimu" ? "#e34c50" : "#6ee7ff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sw.wx, sw.wy, r - 4, sw.angle - sw.arcHalfRad * 0.9, sw.angle + sw.arcHalfRad * 0.9);
      ctx.stroke();

      // 挥动的御币/扫帚光束
      const wandAng = sw.angle - sw.arcHalfRad + sw.arcHalfRad * 2 * prog;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sw.wx, sw.wy);
      ctx.lineTo(sw.wx + Math.cos(wandAng) * r, sw.wy + Math.sin(wandAng) * r);
      ctx.stroke();
      ctx.restore();
    }

    // 2) 灵力晶石（正立翡翠金心菱形◇，与圆形高光敌弹彻底区分）
    for (const orb of this.spiritOrbs) {
      ctx.save();
      const speed = Math.hypot(orb.vx, orb.vy);
      if (speed > 90) {
        ctx.strokeStyle = "rgba(110, 231, 183, 0.35)";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(orb.wx, orb.wy);
        ctx.lineTo(orb.wx - (orb.vx / speed) * 8, orb.wy - (orb.vy / speed) * 8);
        ctx.stroke();
      }
      const bob = Math.sin(now * 0.008 + orb.bornAt * 0.01) * 1.1;
      const cx = orb.wx;
      const cy = orb.wy + bob;
      ctx.beginPath();
      ctx.moveTo(cx, cy - 4.4);
      ctx.lineTo(cx + 3.2, cy);
      ctx.lineTo(cx, cy + 4.4);
      ctx.lineTo(cx - 3.2, cy);
      ctx.closePath();
      ctx.fillStyle = "rgba(52, 211, 153, 0.85)";
      ctx.fill();
      ctx.strokeStyle = "#064e3b";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx, cy - 2.0);
      ctx.lineTo(cx + 1.4, cy);
      ctx.lineTo(cx, cy + 2.0);
      ctx.lineTo(cx - 1.4, cy);
      ctx.closePath();
      ctx.fillStyle = "#fef08a";
      ctx.fill();
      ctx.restore();
    }

    // 3) 玩家与敌方子弹
    for (const p of this.projectiles) {
      ctx.save();
      ctx.translate(p.wx, p.wy);
      const ang = Math.atan2(p.vy, p.vx);
      if (p.kind === "ofuda") {
        ctx.rotate(ang);
        ctx.fillStyle = p.color;
        ctx.fillRect(-4, -2.5, 8, 5);
        ctx.fillStyle = p.accent;
        ctx.fillRect(-2, -1, 4, 2);
      } else if (p.kind === "star") {
        ctx.rotate(ang + now * 0.015);
        ctx.fillStyle = p.color;
        ctx.fillRect(-3.5, -1, 7, 2);
        ctx.fillRect(-1, -3.5, 2, 7);
        ctx.fillStyle = p.accent;
        ctx.fillRect(-1.5, -1.5, 3, 3);
      } else {
        // 东方风双层发光弹幕珠（彩色外圈 + 纯白高亮内芯）
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(0, 0, p.radius + 0.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = p.accent;
        ctx.beginPath();
        ctx.arc(0, 0, Math.max(1.4, p.radius * 0.52), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 4) 火花粒子
    for (const pt of this.particles) {
      const prog = (now - pt.bornAt) / pt.lifeMs;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - prog);
      ctx.fillStyle = pt.color;
      ctx.fillRect(Math.round(pt.wx - pt.size / 2), Math.round(pt.wy - pt.size / 2), pt.size, pt.size);
      ctx.restore();
    }
  }
}
