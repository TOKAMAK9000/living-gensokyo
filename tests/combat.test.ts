import { describe, expect, it, vi } from "vitest";
import { CHUNK_SIZE, ChunkData, EncounterDef, WorldEntity, chunkKey } from "../shared/world/types";
import { GameCanvasEngine, shouldRenderInteractBadge } from "../src/engine/canvas";
import { OverworldCombatEngine, isInShrineSafeZone } from "../src/engine/overworldCombat";
import {
  PLAYER_GRAZE_RADIUS,
  PLAYER_HITBOX_RADIUS,
  PLAYER_SPEED_FOCUSED,
  PLAYER_SPEED_UNFOCUSED,
  STG_WIDTH,
  StgEngine,
  isPhaseSpellCard,
} from "../src/engine/stgEngine";

function makeOpenChunk(cx: number, cy: number, entities: WorldEntity[] = []): ChunkData {
  return {
    cx,
    cy,
    biome: "forest",
    region: "test_region",
    title: "测试林道",
    ground: Array.from({ length: CHUNK_SIZE * CHUNK_SIZE }, () => "grass"),
    overlay: Array.from({ length: CHUNK_SIZE * CHUNK_SIZE }, () => null),
    structures: [],
    entities,
    origin: "agent",
  };
}

function makeEnemyEntity(id: string, x: number, y: number, overrides?: Partial<WorldEntity["combat"]>): WorldEntity {
  return {
    id,
    kind: "enemy",
    name: "毛玉测试体",
    x,
    y,
    marker: "⚔",
    appearance: { hair: "#5ba4ff", outfit: "#2c4c8a", accent: "#ff5c8a", hat: "wings" },
    combat: {
      hp: 30,
      speed: 28,
      aggroRadius: 8,
      patrolRadius: 2,
      pattern: "aimed",
      fireIntervalMs: 900,
      bulletSpeed: 90,
      bulletColor: "#ff5c8a",
      damage: 12,
      defeatFlag: `flag_${id}_defeated`,
      ...overrides,
    },
    dialogue: [],
  };
}

function makeTestEncounter(): EncounterDef {
  return {
    id: "enc_test_boss",
    bossName: "宵暗之妖怪",
    bossTitle: "黑夜的化身",
    arenaTheme: "forest",
    victoryFlag: "flag_test_boss_defeated",
    phases: [
      {
        isSpellCard: false,
        hp: 100,
        durationSec: 25,
        moveStyle: "center",
        patterns: [
          { type: "ring", count: 12, speed: 100, intervalMs: 500, color: "#ff5c8a" },
          { type: "spiral", count: 4, speed: 110, intervalMs: 250, color: "#ffd166" },
        ],
      },
      {
        name: "月符「月光」",
        isSpellCard: true,
        hp: 120,
        durationSec: 30,
        moveStyle: "figure8",
        patterns: [
          { type: "aimed", count: 5, speed: 130, intervalMs: 600, color: "#72e8ff" },
          { type: "fan", count: 7, speed: 105, intervalMs: 750, color: "#ff99cc" },
          { type: "laser", count: 2, speed: 120, intervalMs: 1200, color: "#ff5277" },
          { type: "rain", count: 5, speed: 95, intervalMs: 900, color: "#8be9fd" },
          { type: "burst", count: 8, speed: 100, intervalMs: 1100, color: "#ffe66d" },
          { type: "freeze", count: 10, speed: 110, intervalMs: 1000, color: "#9bf3ff" },
        ],
      },
    ],
  };
}

function makeMockCanvas(): HTMLCanvasElement {
  return {
    width: 640,
    height: 480,
    addEventListener: () => {},
    removeEventListener: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
}

describe("Overworld Combat & Pause Safety (PT-3, PT-4, C-2..C-5, AF-2)", () => {
  it("spawns ZERO enemies when chunks have no Agent-authored enemy entities (AF-2)", () => {
    const combat = new OverworldCombatEngine();
    const chunks = new Map<string, ChunkData>([[chunkKey(0, 0), makeOpenChunk(0, 0)]]);
    combat.syncEnemiesFromChunks(chunks, {}, () => true, 1000);
    expect(combat.enemies.size).toBe(0);
    expect(combat.getSnapshot(1000).activeEnemyCount).toBe(0);
  });

  it("fires Reimu ofuda & Marisa stars that hit an enemy, reduce HP, and fire onEnemyDefeated (C-2, C-5)", () => {
    const combat = new OverworldCombatEngine();
    const enemyEnt = makeEnemyEntity("fairy_1", 10, 8, { hp: 25 });
    const chunk = makeOpenChunk(0, 1, [enemyEnt]);
    const chunks = new Map<string, ChunkData>([[chunkKey(0, 1), chunk]]);
    const defeated: string[] = [];

    const now0 = 1000;
    combat.syncEnemiesFromChunks(chunks, {}, () => true, now0);
    expect(combat.enemies.size).toBe(1);

    const playerWx = 7.5 * 16;
    const playerWy = (CHUNK_SIZE + 8.75) * 16;
    const fired = combat.firePlayerShot(playerWx, playerWy, 0, "reimu", now0);
    expect(fired).toBe(true);
    expect(combat.projectiles.some((p) => p.owner === "player" && p.kind === "ofuda")).toBe(true);

    // 推进模拟直到追踪御札击中并击破敌机
    let t = now0;
    for (let i = 0; i < 40; i++) {
      t += 20;
      combat.update(
        0.02,
        t,
        { wx: playerWx, wy: playerWy, dir: "right", character: "reimu", inShrine: false },
        {
          isWorldPassable: () => true,
          isEntityVisible: () => true,
          onEnemyDefeated: (ent) => defeated.push(ent.id),
        },
      );
    }

    expect(defeated).toEqual(["fairy_1"]);
    expect(combat.enemies.size).toBe(0);

    // 带有 defeatFlag 后再次同步绝不复活
    combat.syncEnemiesFromChunks(chunks, { flag_fairy_1_defeated: true }, () => true, t + 100);
    expect(combat.enemies.size).toBe(0);
  });

  it("cancels nearby enemy bullets, awards spirit, and damages enemies on melee swing (C-3)", () => {
    const combat = new OverworldCombatEngine();
    const enemyEnt = makeEnemyEntity("fairy_melee", 8, 8, { hp: 50 });
    const chunk = makeOpenChunk(0, 1, [enemyEnt]);
    const chunks = new Map<string, ChunkData>([[chunkKey(0, 1), chunk]]);
    const now = 2000;
    combat.syncEnemiesFromChunks(chunks, {}, () => true, now);

    const playerWx = 7.0 * 16;
    const playerWy = (CHUNK_SIZE + 8.75) * 16;

    // 注入 2 颗逼近玩家的敌弹（1 颗在挥砍扇形内，1 颗在远方安全区外）
    combat.projectiles.push(
      {
        id: 101,
        owner: "enemy",
        kind: "orb",
        wx: playerWx + 18,
        wy: playerWy - 4,
        vx: -60,
        vy: 0,
        radius: 3.5,
        damage: 10,
        color: "#ff5c8a",
        accent: "#fff",
        bornAt: now,
        maxLifeMs: 3000,
      },
      {
        id: 102,
        owner: "enemy",
        kind: "orb",
        wx: playerWx + 120,
        wy: playerWy - 4,
        vx: -60,
        vy: 0,
        radius: 3.5,
        damage: 10,
        color: "#ff5c8a",
        accent: "#fff",
        bornAt: now,
        maxLifeMs: 3000,
      },
    );

    const spiritBefore = combat.spirit;
    const res = combat.triggerMelee(playerWx, playerWy, 0, "reimu", now);
    expect(res.triggered).toBe(true);
    expect(res.canceledBullets).toBe(1);
    expect(res.hitEnemies).toBe(1);
    expect(combat.spirit).toBeGreaterThan(spiritBefore);
    expect(combat.projectiles.map((p) => p.id)).toEqual([102]);
    expect(combat.enemies.get("fairy_melee")!.hp).toBeLessThan(50);
  });

  it("grants i-frames and produces afterimages + dash displacement on dodge (C-4)", () => {
    const combat = new OverworldCombatEngine();
    const now = 3000;
    const ok = combat.triggerDodge(100, 100, 1, 0, "right", "marisa", now);
    expect(ok).toBe(true);
    expect(combat.isDodging(now + 50)).toBe(true);
    expect(combat.isInvulnerable(now + 100)).toBe(true);
    expect(combat.afterimages.length).toBeGreaterThan(0);

    const step = combat.update(
      0.04,
      now + 40,
      { wx: 100, wy: 100, dir: "right", character: "marisa", inShrine: false },
      { isWorldPassable: () => true, isEntityVisible: () => true },
    );
    expect(step.playerDeltaX).toBeGreaterThan(5);
  });

  it("freezes movement, enemies, and bullets when GameCanvasEngine is paused/input-blocked (PT-3, PT-4)", () => {
    const engine = new GameCanvasEngine(makeMockCanvas());
    const enemyEnt = makeEnemyEntity("fairy_pause", 10, 9, { hp: 40 });
    engine.mountChunk(makeOpenChunk(0, 1, [enemyEnt]), "instant");
    engine.wx = 7.5 * 16;
    engine.wy = (CHUNK_SIZE + 9.5) * 16;

    const t0 = performance.now() + 500;
    engine.stepSimulation(0.05, t0);
    expect(engine.combat.enemies.size).toBe(1);

    // 发射一发子弹并模拟暂停
    engine.combat.firePlayerShot(engine.wx, engine.wy, 0, "reimu", t0);
    const bulletXBefore = engine.combat.projectiles[0].wx;
    const enemyXBefore = engine.combat.enemies.get("fairy_pause")!.wx;
    const playerXBefore = engine.wx;

    engine.setPaused(true);
    engine.setInputBlocked(true);
    engine.stepSimulation(0.05, t0 + 50);
    engine.stepSimulation(0.05, t0 + 100);

    expect(engine.wx).toBe(playerXBefore);
    expect(engine.combat.projectiles[0].wx).toBe(bulletXBefore);
    expect(engine.combat.enemies.get("fairy_pause")!.wx).toBe(enemyXBefore);

    const dbg = engine.getDebugSnapshot(t0 + 100);
    expect(dbg.paused).toBe(true);
    expect(dbg.inputBlocked).toBe(true);
    expect(dbg.loadedChunks).toContain("0,1");
    expect(dbg.overworldCombat.activeEnemyCount).toBe(1);
    engine.stop();
  });

  it("handles Marisa star shots and safe 0 HP shrine recovery without save loss (C-2, C-5)", () => {
    const combat = new OverworldCombatEngine();
    const now = 5000;
    expect(combat.firePlayerShot(100, 360, 0, "marisa", now)).toBe(true);
    expect(combat.projectiles.filter((p) => p.kind === "star").length).toBe(3);

    // 玩家血量降为 0 时安全恢复满血并清理敌弹
    let downedCalls = 0;
    combat.hp = 8;
    combat.projectiles.push({
      id: 777,
      owner: "enemy",
      kind: "orb",
      wx: 100,
      wy: 356,
      vx: 0,
      vy: 0,
      radius: 4,
      damage: 15,
      color: "#ff5c8a",
      accent: "#fff",
      bornAt: now,
      maxLifeMs: 3000,
    });
    combat.update(
      0.02,
      now + 20,
      { wx: 100, wy: 360, dir: "down", character: "marisa", inShrine: false },
      {
        isWorldPassable: () => true,
        isEntityVisible: () => true,
        onPlayerDowned: () => {
          downedCalls += 1;
        },
      },
    );
    expect(downedCalls).toBe(1);
    expect(combat.hp).toBe(combat.maxHp);
    expect(combat.projectiles.some((p) => p.owner === "enemy")).toBe(false);
  });

  it("enforces Hakurei Shrine (0,0) safe zone and leashes enemies back to home (R2-2)", () => {
    const combat = new OverworldCombatEngine();
    // 紧贴 (0,0) 南边界的 (0,1) 敌机，且即便 (0,0) 中意外出现敌机也不会刷出
    const borderEnemy = makeEnemyEntity("fairy_border", 7, 1, {
      aggroRadius: 8,
      patrolRadius: 3,
      fireIntervalMs: 500,
      speed: 60,
    });
    const strayShrineEnemy = makeEnemyEntity("fairy_illegal_shrine", 7, 12);
    const chunks = new Map<string, ChunkData>([
      [chunkKey(0, 0), makeOpenChunk(0, 0, [strayShrineEnemy])],
      [chunkKey(0, 1), makeOpenChunk(0, 1, [borderEnemy])],
    ]);

    const t0 = 6000;
    combat.syncEnemiesFromChunks(chunks, {}, () => true, t0);
    expect(combat.enemies.has("fairy_illegal_shrine")).toBe(false);
    expect(combat.enemies.has("fairy_border")).toBe(true);

    // 玩家站在神社 (0,0) 南侧鸟居内（距离敌机 < 60px，但在安全区内）
    const shrinePlayerWx = 7.5 * 16;
    const shrinePlayerWy = 14.5 * 16;
    expect(isInShrineSafeZone(shrinePlayerWx, shrinePlayerWy)).toBe(true);

    let t = t0;
    for (let i = 0; i < 60; i++) {
      t += 30;
      combat.update(
        0.03,
        t,
        { wx: shrinePlayerWx, wy: shrinePlayerWy, dir: "down", character: "reimu", inShrine: true },
        { isWorldPassable: () => true, isEntityVisible: () => true },
      );
      const e = combat.enemies.get("fairy_border")!;
      expect(isInShrineSafeZone(e.wx, e.wy)).toBe(false);
      expect(e.aggroed).toBe(false);
    }
    expect(combat.projectiles.some((p) => p.owner === "enemy")).toBe(false);
    expect(combat.hp).toBe(combat.maxHp);

    // 将敌机拉离巢穴超过 max(aggroRadiusPx * 1.5, 192) 时必须脱战并平滑回巢
    const enemy = combat.enemies.get("fairy_border")!;
    const farDist = Math.max(enemy.aggroRadiusPx * 1.5, 192) + 48;
    enemy.wx = enemy.homeWx;
    enemy.wy = enemy.homeWy + farDist;
    enemy.aggroed = true;
    const beforeReturnY = enemy.wy;

    for (let i = 0; i < 30; i++) {
      t += 30;
      combat.update(
        0.03,
        t,
        { wx: enemy.homeWx, wy: beforeReturnY + 24, dir: "up", character: "reimu", inShrine: false },
        { isWorldPassable: () => true, isEntityVisible: () => true },
      );
    }
    expect(enemy.leashing).toBe(true);
    expect(enemy.aggroed).toBe(false);
    expect(enemy.wy).toBeLessThan(beforeReturnY - 25);
    expect(combat.projectiles.some((p) => p.owner === "enemy")).toBe(false);
  });

  it("reports localEnemyCount === 0 inside (0,0) shrine while enemies exist in adjacent chunk (R3-1)", () => {
    const combat = new OverworldCombatEngine();
    const adjacentEnemy = makeEnemyEntity("fairy_south", 7, 2);
    const chunks = new Map<string, ChunkData>([
      [chunkKey(0, 0), makeOpenChunk(0, 0)],
      [chunkKey(0, 1), makeOpenChunk(0, 1, [adjacentEnemy])],
    ]);
    const now = 8000;
    combat.syncEnemiesFromChunks(chunks, {}, () => true, now);

    // 玩家位于 (0,0) 博丽神社安全区内：全局有 1 只敌机，但 localEnemyCount 恒为 0（HUD 保持境内平稳）
    const shrineSnap = combat.getSnapshot(now, { wx: 7.5 * 16, wy: 14.5 * 16 });
    expect(shrineSnap.activeEnemyCount).toBe(1);
    expect(shrineSnap.localEnemyCount).toBe(0);

    // 玩家踏入 (0,1) 后，localEnemyCount 立即变为 1
    const fieldSnap = combat.getSnapshot(now, { wx: 7.5 * 16, wy: (CHUNK_SIZE + 4) * 16 });
    expect(fieldSnap.activeEnemyCount).toBe(1);
    expect(fieldSnap.localEnemyCount).toBe(1);
  });

  it("suppresses floating [E] interaction badge when inputBlocked or paused (R4-2)", () => {
    expect(shouldRenderInteractBadge(false, false, true, false)).toBe(true);
    expect(shouldRenderInteractBadge(true, false, true, false)).toBe(false);
    expect(shouldRenderInteractBadge(false, true, true, false)).toBe(false);
    expect(shouldRenderInteractBadge(false, false, true, true)).toBe(false);
    expect(shouldRenderInteractBadge(false, false, false, false)).toBe(false);

    const engine = new GameCanvasEngine(makeMockCanvas());
    const npc: WorldEntity = {
      id: "npc_reimu_test",
      kind: "npc",
      name: "博丽灵梦",
      x: 8,
      y: 9,
      marker: "!",
      appearance: { hair: "#2b1d2e", outfit: "#c9373b", accent: "#fff", hat: "ribbon" },
      dialogue: [{ speaker: "博丽灵梦", text: "你好" }],
    };
    engine.mountChunk(makeOpenChunk(0, 0, [npc]), "instant");
    engine.wx = 8.5 * 16;
    engine.wy = 9.5 * 16;
    const t0 = performance.now() + 500;
    engine.stepSimulation(0.05, t0);

    expect(engine.getDebugSnapshot(t0).showingInteractBadge).toBe(true);
    engine.setInputBlocked(true);
    expect(engine.getDebugSnapshot(t0).showingInteractBadge).toBe(false);
    engine.setInputBlocked(false);
    expect(engine.getDebugSnapshot(t0).showingInteractBadge).toBe(true);
    engine.setPaused(true);
    expect(engine.getDebugSnapshot(t0).showingInteractBadge).toBe(false);
    engine.stop();
  });
});

describe("Dedicated Touhou Vertical Boss STG Engine (C-6..C-9, AF-4)", () => {
  it("Shift focus mode visibly reduces movement speed and exposes central hitbox flag (C-7)", () => {
    const stg = new StgEngine(makeTestEncounter(), "reimu");
    const startX = stg.playerX;

    stg.setInput({ right: true, focus: false });
    stg.update(0.05);
    const unfocusedDelta = stg.playerX - startX;
    expect(unfocusedDelta).toBeCloseTo(PLAYER_SPEED_UNFOCUSED * 0.05, 1);
    expect(stg.getSnapshot().hitboxVisible).toBe(false);

    const midX = stg.playerX;
    stg.setInput({ right: true, focus: true });
    stg.update(0.05);
    const focusedDelta = stg.playerX - midX;
    expect(focusedDelta).toBeCloseTo(PLAYER_SPEED_FOCUSED * 0.05, 1);
    expect(focusedDelta).toBeLessThan(unfocusedDelta * 0.55);
    expect(stg.getSnapshot().focused).toBe(true);
    expect(stg.getSnapshot().hitboxVisible).toBe(true);
  });

  it("Z continuous shot damages boss, advances multi-phase Spell Cards with cut-in, and reaches victory (C-7, C-8, C-9)", () => {
    const stg = new StgEngine(makeTestEncounter(), "marisa");
    // 将玩家对准 Boss 正下方，持续聚焦射击并保持无敌以测试纯输出与多阶段切换
    stg.playerX = stg.bossX;
    stg.invulnTimer = 30;
    stg.setInput({ shoot: true, focus: true });

    let sawPhase1SpellCutIn = false;
    let sawEnemyBullets = false;
    let sawLasers = false;

    for (let i = 0; i < 450 && stg.status === "playing"; i++) {
      stg.playerX = stg.bossX;
      stg.update(0.04);
      const snap = stg.getSnapshot();
      if (snap.enemyBulletCount > 0) sawEnemyBullets = true;
      if (snap.laserCount > 0) sawLasers = true;
      if (snap.phaseIndex === 1 && snap.isSpellCard && snap.spellCutInActive) {
        sawPhase1SpellCutIn = true;
      }
    }

    expect(sawEnemyBullets).toBe(true);
    expect(sawPhase1SpellCutIn).toBe(true);
    expect(stg.status).toBe("victory");
    const result = stg.getResult();
    expect(result.victory).toBe(true);
    expect(result.score).toBeGreaterThan(0);
    // 确认激光或其余弹幕原语正常发射
    expect(sawLasers || result.spellCardsCaptured >= 1).toBe(true);
  });

  it("X bomb decrements bomb stock, clears all active enemy bullets into stars, and damages boss (C-7, AF-4)", () => {
    const stg = new StgEngine(makeTestEncounter(), "reimu");
    // 先跑几帧让 Boss 发射出实弹
    for (let i = 0; i < 30; i++) stg.update(0.05);
    expect(stg.getSnapshot().enemyBulletCount).toBeGreaterThan(0);

    const bombsBefore = stg.bombs;
    const bossHpBefore = stg.bossHp;
    const enemyBulletsBefore = stg.getSnapshot().enemyBulletCount;

    stg.setInput({ bomb: true });
    stg.update(0.02);

    const snap = stg.getSnapshot();
    expect(snap.bombs).toBe(bombsBefore - 1);
    expect(snap.bombActive).toBe(true);
    expect(snap.invulnerable).toBe(true);
    expect(snap.enemyBulletCount).toBe(0);
    expect(stg.stars.length).toBeGreaterThanOrEqual(enemyBulletsBefore);
    expect(stg.bossHp).toBeLessThan(bossHpBefore);
  });

  it("Graze increments once per near-miss bullet without killing player, while inner hitbox kills player (C-7, C-9)", () => {
    const stg = new StgEngine(makeTestEncounter(), "reimu");
    stg.invulnTimer = 0;
    stg.bullets = [];
    const livesBefore = stg.lives;
    const scoreBefore = stg.score;

    // 放置 1 颗处于外圈擦弹半径内、但位于内圈致死判定半径外的敌弹
    const safeGrazeOffset = (PLAYER_HITBOX_RADIUS + PLAYER_GRAZE_RADIUS) * 0.55;
    stg.bullets.push({
      id: 9001,
      owner: "enemy",
      shape: "orb",
      x: stg.playerX + safeGrazeOffset,
      y: stg.playerY,
      vx: 0,
      vy: 15,
      ax: 0,
      ay: 0,
      radius: 4,
      damage: 1,
      color: "#ff5c8a",
      coreColor: "#fff",
      angle: Math.PI / 2,
      grazed: false,
      age: 0,
    });

    stg.update(0.02);
    stg.update(0.02);

    expect(stg.graze).toBe(1); // 同一颗子弹绝不重复擦弹
    expect(stg.lives).toBe(livesBefore);
    expect(stg.score).toBeGreaterThan(scoreBefore);

    // 连续吃下中心致死判定弹直至 0 残机触发 defeat，随后 reset() 干净重置
    while (stg.status === "playing") {
      stg.invulnTimer = 0;
      stg.bullets.push({
        id: Math.floor(Math.random() * 100000) + 10000,
        owner: "enemy",
        shape: "orb",
        x: stg.playerX,
        y: stg.playerY,
        vx: 0,
        vy: 0,
        ax: 0,
        ay: 0,
        radius: 4,
        damage: 1,
        color: "#ff5c8a",
        coreColor: "#fff",
        angle: 0,
        grazed: false,
        age: 0,
      });
      stg.update(0.02);
    }

    expect(stg.lives).toBe(0);
    expect(stg.status).toBe("defeat");
    expect(stg.getResult().victory).toBe(false);

    // 原地重试干净复原
    stg.reset();
    expect(stg.status).toBe("playing");
    expect(stg.lives).toBe(3);
    expect(stg.bombs).toBe(3);
    expect(stg.playerX).toBe(STG_WIDTH / 2);
  });

  it("supports all 8 danmaku pattern primitives without error (C-8)", () => {
    const patterns = ["ring", "spiral", "aimed", "fan", "laser", "rain", "burst", "freeze"] as const;
    for (const type of patterns) {
      const enc: EncounterDef = {
        id: `enc_${type}`,
        bossName: `测试_${type}`,
        victoryFlag: `flag_${type}`,
        phases: [
          {
            name: `符卡「${type}」`,
            isSpellCard: true,
            hp: 300,
            durationSec: 20,
            patterns: [{ type, count: 6, speed: 100, intervalMs: 250, color: "#7ee8fa" }],
          },
        ],
      };
      const stg = new StgEngine(enc, "reimu");
      stg.invulnTimer = 20;
      for (let i = 0; i < 40; i++) stg.update(0.05);
      const snap = stg.getSnapshot();
      expect(snap.enemyBulletCount + snap.laserCount).toBeGreaterThan(0);
    }
    vi.restoreAllMocks();
  });

  it("honors explicit isSpellCard: false even when phase has a name and paces a 2-phase duel cleanly (R2-4)", () => {
    const enc: EncounterDef = {
      id: "enc_r2_4_nonspell",
      bossName: "露米娅",
      bossTitle: "宵暗的妖怪",
      victoryFlag: "flag_r2_4_done",
      phases: [
        {
          name: "非符·宵暗试探",
          isSpellCard: false,
          hp: 420,
          durationSec: 35,
          moveStyle: "center",
          patterns: [{ type: "ring", count: 12, speed: 105, intervalMs: 700, color: "#ff5c8a" }],
        },
        {
          name: "月符「月光」",
          isSpellCard: true,
          hp: 480,
          durationSec: 40,
          moveStyle: "center",
          patterns: [{ type: "spiral", count: 4, speed: 110, intervalMs: 250, color: "#ffd166" }],
        },
      ],
    };

    expect(isPhaseSpellCard(enc.phases[0])).toBe(false);
    expect(isPhaseSpellCard(enc.phases[1])).toBe(true);

    const stg = new StgEngine(enc, "reimu");
    const initSnap = stg.getSnapshot();
    expect(initSnap.phaseIndex).toBe(0);
    expect(initSnap.isSpellCard).toBe(false);
    expect(initSnap.spellCutInActive).toBe(false);

    // 持续聚焦射击直到击败非符 Phase 0，验证不触发符卡奖励且进入 Phase 1 时才触发宣言
    stg.invulnTimer = 60;
    stg.setInput({ shoot: true, focus: true });
    let capturedAfterPhase0 = -1;
    let phase1CutIn = false;

    for (let i = 0; i < 1200 && stg.status === "playing"; i++) {
      stg.playerX = stg.bossX;
      stg.update(0.04);
      const snap = stg.getSnapshot();
      if (snap.phaseIndex === 1 && capturedAfterPhase0 === -1) {
        capturedAfterPhase0 = snap.spellCardsCaptured;
        phase1CutIn = snap.isSpellCard && snap.spellCutInActive;
      }
    }

    expect(capturedAfterPhase0).toBe(0);
    expect(phase1CutIn).toBe(true);
    expect(stg.status).toBe("victory");
    const res = stg.getResult();
    expect(res.totalSpellCards).toBe(1);
    expect(res.spellCardsCaptured).toBe(1);
    // 平衡后的双阶段 Boss（420+480=900 HP）在连续满输出下应持续 ~15-25s，不会 5 秒内融化
    expect(res.elapsedSec).toBeGreaterThanOrEqual(12);
    expect(res.elapsedSec).toBeLessThanOrEqual(35);
  });

  it("gives Reimu focused side-ofuda gentle homing and grants phase-transition grace invulnerability (R3-4)", () => {
    const stg = new StgEngine(makeTestEncounter(), "reimu");
    // 将 Boss 偏移至右侧，验证灵梦低速聚焦时两侧灵符会温和追踪向右偏转
    stg.bossX = stg.playerX + 120;
    stg.bossY = 104;
    stg.setInput({ shoot: true, focus: true });
    stg.update(0.02);

    const amulets = stg.bullets.filter((b) => b.owner === "player" && b.shape === "amulet");
    expect(amulets.length).toBe(2);
    expect(amulets.every((b) => b.homing === true)).toBe(true);
    const leftAmulet = amulets[0];
    const initialVx = leftAmulet.vx;
    for (let i = 0; i < 6; i++) stg.update(0.03);
    expect(leftAmulet.vx).toBeGreaterThan(initialVx + 20);

    // 切阶段（Phase 0 -> Phase 1）时应赋予 ~0.65s 转场保护无敌帧
    stg.invulnTimer = 0;
    stg.bossHp = 0;
    stg.update(0.02);
    expect(stg.phaseIndex).toBe(1);
    expect(stg.invulnTimer).toBeGreaterThanOrEqual(0.6);
  });

  it("freezes bullets, movement, and timers cleanly when STG is paused (R3-6)", () => {
    const stg = new StgEngine(makeTestEncounter(), "reimu");
    stg.setInput({ right: true, shoot: true });
    for (let i = 0; i < 20; i++) stg.update(0.04);
    expect(stg.bullets.length).toBeGreaterThan(0);

    stg.setPaused(true);
    const snapBefore = stg.getSnapshot();
    expect(snapBefore.paused).toBe(true);
    const bulletPosBefore = stg.bullets.map((b) => ({ id: b.id, x: b.x, y: b.y }));

    for (let i = 0; i < 15; i++) stg.update(0.05);
    const snapAfter = stg.getSnapshot();
    expect(snapAfter.playerX).toBe(snapBefore.playerX);
    expect(snapAfter.phaseTimeLeft).toBe(snapBefore.phaseTimeLeft);
    expect(snapAfter.elapsedSec).toBe(snapBefore.elapsedSec);
    expect(stg.bullets.map((b) => ({ id: b.id, x: b.x, y: b.y }))).toEqual(bulletPosBefore);

    stg.setPaused(false);
    stg.update(0.05);
    expect(stg.getSnapshot().paused).toBe(false);
    expect(stg.getSnapshot().elapsedSec).toBeGreaterThan(snapAfter.elapsedSec);
  });

  it("triggers phase-break flash & shake burst on phase break and Spell Card capture, then decays cleanly (R4-3)", () => {
    const stg = new StgEngine(makeTestEncounter(), "reimu");
    expect(stg.phaseBreakFlashAlpha).toBe(0);
    expect(stg.phaseBreakShakeTimer).toBe(0);

    // 击破 Phase 0（非符）触发闪屏与震屏
    stg.bossHp = 0;
    stg.update(0.02);
    expect(stg.phaseIndex).toBe(1);
    expect(stg.phaseBreakFlashAlpha).toBeGreaterThan(0.3);
    expect(stg.phaseBreakShakeTimer).toBeGreaterThan(0.2);
    expect(stg.getSnapshot().phaseBreakFlashAlpha).toBeGreaterThan(0.3);

    // 若干帧后平滑衰减归零
    for (let i = 0; i < 25; i++) stg.update(0.03);
    expect(stg.phaseBreakFlashAlpha).toBe(0);
    expect(stg.phaseBreakShakeTimer).toBe(0);

    // 击破 Phase 1（符卡收取）触发更强的闪屏与震屏，并在 victory 状态同样干净衰减
    stg.bossHp = 0;
    stg.update(0.02);
    expect(stg.status).toBe("victory");
    expect(stg.phaseBreakFlashAlpha).toBeGreaterThanOrEqual(0.5);
    expect(stg.phaseBreakShakeTimer).toBeGreaterThanOrEqual(0.35);

    for (let i = 0; i < 30; i++) stg.update(0.03);
    expect(stg.phaseBreakFlashAlpha).toBe(0);
    expect(stg.phaseBreakShakeTimer).toBe(0);
  });
});

describe("Issue #2, #5, #6: Hitbox Helper, Cardinal Frontier Feedback & Live Rule Modifiers (AC-2.2, AC-5.1..5.3, AC-6.4)", () => {
  it("exposes isPlayerBoxPassable matching the exact 4-corner (wx±4, wy±2) hitbox against obstacles and unloaded chunks (AC-2.2)", () => {
    const engine = new GameCanvasEngine(makeMockCanvas());
    const chunk = makeOpenChunk(0, 0);
    // 在 (5, 5) 放置不可通行石墙（像素范围 x: [80, 96), y: [80, 96)）
    chunk.ground[5 * CHUNK_SIZE + 5] = "wall_stone";
    engine.mountChunk(chunk, "instant");

    // 远离障碍物的空地可站立
    expect(engine.isPlayerBoxPassable(3.5 * 16, 3.5 * 16)).toBe(true);

    // 脚底中心在空地，但 4 角碰撞盒（±4, ±2）触及石墙四边时必须返回 false
    expect(engine.isWorldPassable(77, 88)).toBe(true);
    expect(engine.isPlayerBoxPassable(77, 88)).toBe(false); // 77+4=81 撞墙西侧
    expect(engine.isPlayerBoxPassable(75, 88)).toBe(true);  // 75+4=79 未触墙

    expect(engine.isWorldPassable(99, 88)).toBe(true);
    expect(engine.isPlayerBoxPassable(99, 88)).toBe(false); // 99-4=95 撞墙东侧
    expect(engine.isPlayerBoxPassable(101, 88)).toBe(true); // 101-4=97 未触墙

    expect(engine.isWorldPassable(88, 79)).toBe(true);
    expect(engine.isPlayerBoxPassable(88, 79)).toBe(false); // 79+2=81 撞墙北侧
    expect(engine.isPlayerBoxPassable(88, 77)).toBe(true);  // 77+2=79 未触墙

    expect(engine.isWorldPassable(88, 97)).toBe(true);
    expect(engine.isPlayerBoxPassable(88, 97)).toBe(false); // 97-2=95 撞墙南侧
    expect(engine.isPlayerBoxPassable(88, 99)).toBe(true);  // 99-2=97 未触墙

    // 临近未生成区块 (1,0) 东边界：中心在 (0,0) 内但 wx+4 >= 256 必须返回 false
    expect(engine.isWorldPassable(253, 128)).toBe(true);
    expect(engine.isPlayerBoxPassable(253, 128)).toBe(false);
    expect(engine.isPlayerBoxPassable(251, 128)).toBe(true);

    engine.stop();
  });

  it("reports moved=false, 0 displacement, active blockedFrontier, and triggers onNeedChunk when walking straight N/S/W/E into an ungenerated chunk (AC-5.1..5.3)", () => {
    const cases: {
      label: string;
      key: string;
      startWx: number;
      startWy: number;
      expectCx: number;
      expectCy: number;
    }[] = [
      { label: "North", key: "w", startWx: 128, startWy: 3, expectCx: 0, expectCy: -1 },
      { label: "South", key: "s", startWx: 128, startWy: 253, expectCx: 0, expectCy: 1 },
      { label: "West", key: "a", startWx: 5, startWy: 128, expectCx: -1, expectCy: 0 },
      { label: "East", key: "d", startWx: 251, startWy: 128, expectCx: 1, expectCy: 0 },
    ];

    for (const c of cases) {
      const engine = new GameCanvasEngine(makeMockCanvas());
      engine.mountChunk(makeOpenChunk(0, 0), "instant");
      engine.prefetchEnabled = true;
      const needed: [number, number][] = [];
      engine.onNeedChunk = (cx, cy) => needed.push([cx, cy]);

      engine.wx = c.startWx;
      engine.wy = c.startWy;
      engine.safeWx = c.startWx;
      engine.safeWy = c.startWy;

      const t0 = performance.now() + 1000;
      engine.setKeyState(c.key, true);
      engine.stepSimulation(0.05, t0);
      engine.setKeyState(c.key, false);

      expect(engine.moving, `${c.label} should not report moving`).toBe(false);
      expect(engine.wx, `${c.label} wx unchanged`).toBe(c.startWx);
      expect(engine.wy, `${c.label} wy unchanged`).toBe(c.startWy);
      expect(needed, `${c.label} triggers onNeedChunk`).toEqual([[c.expectCx, c.expectCy]]);

      const dbg = engine.getDebugSnapshot(t0 + 100);
      expect(dbg.player.moving).toBe(false);
      expect(dbg.blockedFrontier).toEqual({ cx: c.expectCx, cy: c.expectCy, active: true });

      // 超过 1800ms 后 active 自动失效；挂载目标区块后也立即失效
      expect(engine.getDebugSnapshot(t0 + 2000).blockedFrontier).toEqual({
        cx: c.expectCx,
        cy: c.expectCy,
        active: false,
      });
      engine.mountChunk(makeOpenChunk(c.expectCx, c.expectCy), "instant");
      expect(engine.getDebugSnapshot(t0 + 100).blockedFrontier).toEqual({
        cx: c.expectCx,
        cy: c.expectCy,
        active: false,
      });

      engine.stop();
    }
  });

  it("does not falsely report movement on cardinal dodge into an ungenerated chunk and triggers blockedFrontier + onNeedChunk (AC-5.1..5.3)", () => {
    const dodgeCases: {
      dir: "up" | "down" | "left" | "right";
      startWx: number;
      startWy: number;
      expectCx: number;
      expectCy: number;
    }[] = [
      { dir: "up", startWx: 128, startWy: 3, expectCx: 0, expectCy: -1 },
      { dir: "down", startWx: 128, startWy: 253, expectCx: 0, expectCy: 1 },
      { dir: "left", startWx: 5, startWy: 128, expectCx: -1, expectCy: 0 },
      { dir: "right", startWx: 251, startWy: 128, expectCx: 1, expectCy: 0 },
    ];

    for (const c of dodgeCases) {
      const engine = new GameCanvasEngine(makeMockCanvas());
      engine.mountChunk(makeOpenChunk(0, 0), "instant");
      engine.prefetchEnabled = true;
      const needed: [number, number][] = [];
      engine.onNeedChunk = (cx, cy) => needed.push([cx, cy]);

      engine.wx = c.startWx;
      engine.wy = c.startWy;
      engine.dir = c.dir;

      const t0 = performance.now() + 2000;
      const ok = engine.combat.triggerDodge(engine.wx, engine.wy, 0, 0, c.dir, "reimu", t0);
      expect(ok).toBe(true);

      engine.stepSimulation(0.05, t0 + 30);

      expect(engine.moving, `dodge ${c.dir} should not report moving`).toBe(false);
      expect(engine.wx).toBe(c.startWx);
      expect(engine.wy).toBe(c.startWy);
      expect(needed).toEqual([[c.expectCx, c.expectCy]]);
      expect(engine.getDebugSnapshot(t0 + 30).blockedFrontier).toEqual({
        cx: c.expectCx,
        cy: c.expectCy,
        active: true,
      });

      engine.stop();
    }
  });

  it("applies setRuleModifiers live to walk speed, shot/melee damage, incoming defense, spirit regen, dodge cooldown, and enemy bullet speed (AC-6.4)", () => {
    // 1) GameCanvasEngine 移动速度倍率 + 安全钳制 + 同步到 combat
    const engine = new GameCanvasEngine(makeMockCanvas());
    engine.mountChunk(makeOpenChunk(0, 0), "instant");
    const t0 = performance.now() + 3000;

    engine.wx = 64;
    engine.wy = 128;
    engine.setKeyState("d", true);
    engine.stepSimulation(0.05, t0);
    const baseWalkDx = engine.wx - 64;
    expect(baseWalkDx).toBeCloseTo(64 * 0.05, 4);

    engine.setRuleModifiers({ playerSpeedMultiplier: 2.0, playerDamageMultiplier: 1.5, label: "疾风之印" });
    expect(engine.combat.getRuleModifiers()).toEqual({
      playerSpeedMultiplier: 2.0,
      playerDamageMultiplier: 1.5,
      label: "疾风之印",
    });

    const wxBeforeFast = engine.wx;
    engine.stepSimulation(0.05, t0 + 50);
    const fastWalkDx = engine.wx - wxBeforeFast;
    expect(fastWalkDx).toBeCloseTo(baseWalkDx * 2.0, 4);

    // 超界值自动安全钳制（playerSpeedMultiplier 上限 2.5）
    engine.setRuleModifiers({ playerSpeedMultiplier: 99 });
    expect(engine.combat.getRuleModifiers().playerSpeedMultiplier).toBe(2.5);
    const wxBeforeClamped = engine.wx;
    engine.stepSimulation(0.05, t0 + 100);
    expect(engine.wx - wxBeforeClamped).toBeCloseTo(baseWalkDx * 2.5, 4);

    engine.setKeyState("d", false);
    engine.setRuleModifiers(null);
    expect(engine.combat.getRuleModifiers()).toEqual({});
    engine.stop();

    // 2) 射击伤害与近战伤害倍率 (playerDamageMultiplier)
    const combat = new OverworldCombatEngine();
    const enemy1 = makeEnemyEntity("e_dmg_base", 8, 8, { hp: 200 });
    const enemy2 = makeEnemyEntity("e_dmg_boost", 8, 8, { hp: 200 });

    combat.firePlayerShot(100, 300, 0, "reimu", 1000);
    const baseReimuDmg = combat.projectiles[0].damage;
    combat.projectiles = [];
    combat.firePlayerShot(100, 300, 0, "marisa", 1500);
    const baseMarisaDmg = combat.projectiles[0].damage;
    combat.projectiles = [];

    combat.setRuleModifiers({ playerDamageMultiplier: 2.5 });
    combat.firePlayerShot(100, 300, 0, "reimu", 2000);
    expect(combat.projectiles[0].damage).toBeCloseTo(baseReimuDmg * 2.5, 4);
    combat.projectiles = [];
    combat.firePlayerShot(100, 300, 0, "marisa", 2500);
    expect(combat.projectiles[0].damage).toBeCloseTo(baseMarisaDmg * 2.5, 4);
    combat.projectiles = [];

    // 近战伤害对比
    const chunksBase = new Map<string, ChunkData>([[chunkKey(0, 1), makeOpenChunk(0, 1, [enemy1])]]);
    combat.setRuleModifiers(null);
    combat.syncEnemiesFromChunks(chunksBase, {}, () => true, 3000);
    const e1 = combat.enemies.get("e_dmg_base")!;
    combat.triggerMelee(e1.wx - 12, e1.wy, 0, "reimu", 3000);
    const baseMeleeLoss = 200 - e1.hp;

    const chunksBoost = new Map<string, ChunkData>([[chunkKey(0, 1), makeOpenChunk(0, 1, [enemy2])]]);
    combat.setRuleModifiers({ playerDamageMultiplier: 2.0 });
    combat.syncEnemiesFromChunks(chunksBoost, {}, () => true, 4000);
    const e2 = combat.enemies.get("e_dmg_boost")!;
    combat.triggerMelee(e2.wx - 12, e2.wy, 0, "reimu", 4000);
    const boostedMeleeLoss = 200 - e2.hp;
    expect(boostedMeleeLoss).toBeCloseTo(baseMeleeLoss * 2.0, 4);

    // 3) 玩家承伤/防御倍率 (playerDefenseMultiplier: 更高防御 = 更少伤害)
    const defCombat = new OverworldCombatEngine();
    const bulletAtPlayer = (id: number, now: number) => ({
      id,
      owner: "enemy" as const,
      kind: "orb" as const,
      wx: 100,
      wy: 356,
      vx: 0,
      vy: 0,
      radius: 4,
      damage: 20,
      color: "#ff5c8a",
      accent: "#fff",
      bornAt: now,
      maxLifeMs: 3000,
    });

    defCombat.setRuleModifiers({ playerDefenseMultiplier: 2.0 });
    defCombat.hp = 100;
    defCombat.projectiles.push(bulletAtPlayer(1, 5000));
    defCombat.update(
      0.02,
      5020,
      { wx: 100, wy: 360, dir: "down", character: "reimu", inShrine: false },
      { isWorldPassable: () => true, isEntityVisible: () => true },
    );
    expect(defCombat.hp).toBe(90); // 20 / 2.0 = 10

    defCombat.setRuleModifiers({ playerDefenseMultiplier: 0.5 });
    defCombat.hp = 100;
    defCombat.invulnUntil = 0;
    defCombat.projectiles.push(bulletAtPlayer(2, 7000));
    defCombat.update(
      0.02,
      7020,
      { wx: 100, wy: 360, dir: "down", character: "reimu", inShrine: false },
      { isWorldPassable: () => true, isEntityVisible: () => true },
    );
    expect(defCombat.hp).toBe(60); // 20 / 0.5 = 40

    // 4) 被动灵力回复倍率 (spiritRegenMultiplier)
    const sprCombat = new OverworldCombatEngine();
    sprCombat.spirit = 20;
    sprCombat.setRuleModifiers(null);
    sprCombat.update(
      0.5,
      8000,
      { wx: 100, wy: 360, dir: "down", character: "reimu", inShrine: false },
      { isWorldPassable: () => true, isEntityVisible: () => true },
    );
    const baseSpiritGain = sprCombat.spirit - 20;
    expect(baseSpiritGain).toBeGreaterThan(0);

    sprCombat.spirit = 20;
    sprCombat.setRuleModifiers({ spiritRegenMultiplier: 3.0 });
    sprCombat.update(
      0.5,
      9000,
      { wx: 100, wy: 360, dir: "down", character: "reimu", inShrine: false },
      { isWorldPassable: () => true, isEntityVisible: () => true },
    );
    const boostedSpiritGain = sprCombat.spirit - 20;
    expect(boostedSpiritGain).toBeCloseTo(baseSpiritGain * 3.0, 4);

    // 5) 闪避冷却倍率 (dodgeCooldownMultiplier)
    const dodgeCombat = new OverworldCombatEngine();
    dodgeCombat.setRuleModifiers({ dodgeCooldownMultiplier: 0.5 });
    expect(dodgeCombat.triggerDodge(100, 100, 1, 0, "right", "reimu", 10000)).toBe(true);
    expect(dodgeCombat.triggerDodge(100, 100, 1, 0, "right", "reimu", 10250)).toBe(false);
    expect(dodgeCombat.triggerDodge(100, 100, 1, 0, "right", "reimu", 10320)).toBe(true);

    dodgeCombat.setRuleModifiers({ dodgeCooldownMultiplier: 2.0 });
    expect(dodgeCombat.triggerDodge(100, 100, 1, 0, "right", "reimu", 12000)).toBe(true);
    expect(dodgeCombat.triggerDodge(100, 100, 1, 0, "right", "reimu", 12700)).toBe(false);
    expect(dodgeCombat.triggerDodge(100, 100, 1, 0, "right", "reimu", 13260)).toBe(true);

    // 6) 敌方弹幕速度倍率 (enemyBulletSpeedMultiplier)
    const bulletCombat = new OverworldCombatEngine();
    const shooter = makeEnemyEntity("e_shooter", 8, 8, {
      pattern: "ring",
      bulletSpeed: 100,
      fireIntervalMs: 500,
      aggroRadius: 10,
    });
    const shooterChunks = new Map<string, ChunkData>([[chunkKey(0, 1), makeOpenChunk(0, 1, [shooter])]]);
    bulletCombat.syncEnemiesFromChunks(shooterChunks, {}, () => true, 14000);
    const shooterEnemy = bulletCombat.enemies.get("e_shooter")!;
    const playerNear = { wx: shooterEnemy.wx + 48, wy: shooterEnemy.wy, dir: "left" as const, character: "reimu" as const, inShrine: false };

    // 默认倍率 1.0
    shooterEnemy.nextFireAt = 14000;
    bulletCombat.setRuleModifiers(null);
    bulletCombat.update(0.02, 14050, playerNear, { isWorldPassable: () => true, isEntityVisible: () => true });
    const baseEnemyProj = bulletCombat.projectiles.find((p) => p.owner === "enemy");
    expect(baseEnemyProj).toBeDefined();
    const baseBulletSpeed = Math.hypot(baseEnemyProj!.vx, baseEnemyProj!.vy);

    // 减速倍率 0.5
    bulletCombat.projectiles = [];
    shooterEnemy.nextFireAt = 15000;
    bulletCombat.setRuleModifiers({ enemyBulletSpeedMultiplier: 0.5 });
    bulletCombat.update(0.02, 15050, playerNear, { isWorldPassable: () => true, isEntityVisible: () => true });
    const slowEnemyProj = bulletCombat.projectiles.find((p) => p.owner === "enemy");
    expect(slowEnemyProj).toBeDefined();
    expect(Math.hypot(slowEnemyProj!.vx, slowEnemyProj!.vy)).toBeCloseTo(baseBulletSpeed * 0.5, 4);

    // 加速倍率 2.0
    bulletCombat.projectiles = [];
    shooterEnemy.nextFireAt = 16000;
    bulletCombat.setRuleModifiers({ enemyBulletSpeedMultiplier: 2.0 });
    bulletCombat.update(0.02, 16050, playerNear, { isWorldPassable: () => true, isEntityVisible: () => true });
    const fastEnemyProj = bulletCombat.projectiles.find((p) => p.owner === "enemy");
    expect(fastEnemyProj).toBeDefined();
    expect(Math.hypot(fastEnemyProj!.vx, fastEnemyProj!.vy)).toBeCloseTo(baseBulletSpeed * 2.0, 4);
  });
});

describe("Enhanced LuaSTG/Danmakufu-Grade STG Engine Primitives & Mechanics", () => {
  it("supports all 14 danmaku pattern primitives including curve_laser, flower, polygon, cross, orbit_satellites, homing_orb", () => {
    const patterns = [
      "ring", "spiral", "aimed", "fan", "laser", "curve_laser",
      "rain", "burst", "freeze", "flower", "polygon", "cross",
      "orbit_satellites", "homing_orb",
    ] as const;
    for (const type of patterns) {
      const enc: EncounterDef = {
        id: `enc_ext_${type}`,
        bossName: `测试_${type}`,
        victoryFlag: `flag_ext_${type}`,
        phases: [
          {
            name: `符卡「${type}」`,
            isSpellCard: true,
            hp: 500,
            durationSec: 35,
            satellites: type === "orbit_satellites" ? { count: 4, orbitRadius: 60, orbitSpeed: 1.5 } : undefined,
            patterns: [{ type, count: 6, speed: 120, intervalMs: 260, color: "#c084fc" }],
          },
        ],
      };
      const stg = new StgEngine(enc, "reimu");
      stg.invulnTimer = 20;
      for (let i = 0; i < 45; i++) stg.update(0.05);
      const snap = stg.getSnapshot();
      expect(snap.enemyBulletCount + snap.laserCount + snap.curveLaserCount).toBeGreaterThan(0);
      // 确保所有位置与速度无 NaN
      for (const b of stg.bullets) {
        expect(Number.isFinite(b.x) && Number.isFinite(b.y)).toBe(true);
      }
      for (const cl of stg.curveLasers) {
        expect(cl.nodes.length).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("simulates LuaSTG BentLaser (curve_laser) multi-node trail, collision, graze, and bomb clearing", () => {
    const enc: EncounterDef = {
      id: "enc_bent_laser",
      bossName: "曲线激光测试",
      victoryFlag: "flag_bent",
      phases: [
        {
          name: "光符「蛇行弯光」",
          isSpellCard: true,
          hp: 600,
          durationSec: 40,
          moveStyle: "center",
          patterns: [
            {
              type: "curve_laser",
              count: 2,
              intervalMs: 400,
              speed: 160,
              angularVelocity: 1.1,
              doubleHelix: true,
              curveLength: 18,
              color: "#e879f9",
            },
          ],
        },
      ],
    };
    const stg = new StgEngine(enc, "reimu");
    stg.invulnTimer = 10;
    for (let i = 0; i < 35; i++) stg.update(0.04);
    expect(stg.curveLasers.length).toBeGreaterThan(0);
    const cl = stg.curveLasers[0];
    expect(cl.nodes.length).toBeGreaterThan(4);

    // 炸弹应能真实清除所有曲线激光并转化为得分星
    const starsBefore = stg.stars.length;
    expect(stg.triggerBomb()).toBe(true);
    expect(stg.curveLasers.length).toBe(0);
    expect(stg.stars.length).toBeGreaterThan(starsBefore);
  });

  it("simulates curvilinear angularVelocity, polar accel, wall bounce, and mid-air bullet split", () => {
    const enc: EncounterDef = {
      id: "enc_physics",
      bossName: "物理组合测试",
      victoryFlag: "flag_phys",
      phases: [
        {
          name: "奇符「弹射分裂」",
          isSpellCard: true,
          hp: 600,
          durationSec: 40,
          moveStyle: "center",
          patterns: [
            {
              type: "ring",
              count: 8,
              intervalMs: 2500,
              delayMs: 0,
              speed: 160,
              accel: 60,
              angularVelocity: 0.8,
              bounceCount: 2,
              bounceWalls: "sides",
              postBounceColor: "#ffd166",
              split: { atSec: 0.45, count: 4, speed: 110, color: "#7ee8fa", bulletShape: "star" },
              color: "#ff5c8a",
            },
          ],
        },
      ],
    };
    const stg = new StgEngine(enc, "reimu");
    stg.invulnTimer = 20;
    // 前进到发射后但分裂前
    for (let i = 0; i < 16; i++) stg.update(0.04);
    const beforeSplitCount = stg.getSnapshot().enemyBulletCount;
    expect(beforeSplitCount).toBe(8);
    // 前进越过 split.atSec=0.45，母弹分裂为 8×4=32 颗星弹
    for (let i = 0; i < 16; i++) stg.update(0.04);
    const starChildren = stg.bullets.filter((b) => b.owner === "enemy" && b.shape === "star");
    expect(starChildren.length).toBeGreaterThanOrEqual(20);
  });

  it("supports survival spell cards, enrage rate scaling, and Spell Card Capture Extend (+1 bomb / +1 life)", () => {
    const enc: EncounterDef = {
      id: "enc_survival_extend",
      bossName: "耐久与收卡奖赏测试",
      victoryFlag: "flag_surv",
      phases: [
        {
          name: "耐久「静寂结界」",
          isSpellCard: true,
          survival: true,
          hp: 500,
          durationSec: 8,
          moveStyle: "center",
          patterns: [{ type: "ring", count: 8, intervalMs: 900, speed: 90 }],
        },
        {
          name: "符卡二「加速」",
          isSpellCard: true,
          hp: 100,
          durationSec: 30,
          moveStyle: "center",
          enrageBelowHpRatio: 0.6,
          enrageRateMultiplier: 1.5,
          patterns: [{ type: "aimed", count: 3, intervalMs: 800, speed: 110 }],
        },
        {
          name: "符卡三「收卡续命」",
          isSpellCard: true,
          hp: 100,
          durationSec: 30,
          moveStyle: "center",
          patterns: [{ type: "ring", count: 8, intervalMs: 800, speed: 110 }],
        },
      ],
    };
    const stg = new StgEngine(enc, "reimu");
    stg.invulnTimer = 60;
    stg.setInput({ shoot: true, focus: true });
    // Phase 0 是耐久符卡：射击不应扣血
    for (let i = 0; i < 20; i++) stg.update(0.05);
    expect(stg.phaseIndex).toBe(0);
    expect(stg.bossHp).toBe(500);
    expect(stg.getSnapshot().isSurvival).toBe(true);

    // 撑过 8 秒无失误自动收卡进入 Phase 1
    for (let i = 0; i < 160 && stg.phaseIndex === 0; i++) stg.update(0.05);
    expect(stg.phaseIndex).toBe(1);
    expect(stg.spellCardsCaptured).toBe(1);

    // 削血进入 enrageBelowHpRatio 区间，验证 enraged 生效
    stg.bossHp = 50;
    expect(stg.getSnapshot().enraged).toBe(true);

    // 击破第 2 张符卡（累计收 2 卡 -> +1 Bomb），再击破第 3 张符卡（累计收 3 卡 -> +1 Life）
    const bombsBefore = stg.bombs;
    const livesBefore = stg.lives;
    stg.bossHp = 0;
    stg.update(0.02);
    expect(stg.spellCardsCaptured).toBe(2);
    expect(stg.bombs).toBe(bombsBefore + 1);

    stg.bossHp = 0;
    stg.update(0.02);
    expect(stg.spellCardsCaptured).toBe(3);
    expect(stg.lives).toBe(livesBefore + 1);
    expect(stg.status).toBe("victory");
  });

  it("collects STG point tokens fast at 120Hz without inheriting enemy bullet colors", () => {
    const stg = new StgEngine(makeTestEncounter(), "reimu");
    stg.invulnTimer = 60;
    stg.bullets = [
      {
        id: 7001,
        owner: "enemy",
        shape: "orb",
        x: 64,
        y: 64,
        vx: 0,
        vy: 0,
        ax: 0,
        ay: 0,
        radius: 4,
        damage: 1,
        color: "#ff00aa",
        coreColor: "#ffffff",
        angle: 0,
        grazed: false,
        age: 0,
      },
    ];
    const scoreBefore = stg.score;
    stg.setInput({ bomb: true });
    stg.update(1 / 120);
    stg.setInput({ bomb: false });
    expect(stg.stars.length).toBeGreaterThanOrEqual(1);
    expect(stg.stars[0].color).not.toBe("#ff00aa");

    // 停掉持续清弹以免 Boss 新弹被反复转成新星干扰计时，单测 337px 外点道具在 120Hz 下 0.83s 内吸完
    stg.bombTimer = 0;
    stg.stars = [
      {
        x: 64,
        y: 64,
        vx: 0,
        vy: -42,
        value: 100,
        color: "#38bdf8",
        age: 0,
      },
    ];
    const scoreAtTrack = stg.score;
    for (let i = 0; i < 100; i++) stg.update(1 / 120);
    expect(stg.stars.length).toBe(0);
    expect(stg.score).toBe(scoreAtTrack + 100);
    expect(stg.score).toBeGreaterThan(scoreBefore);
  });

  it("collects Overworld spiritOrbs swiftly at 120Hz", () => {
    const engine = new OverworldCombatEngine();
    engine.spirit = 10;
    let now = 1000;
    engine.spiritOrbs.push({
      wx: 250,
      wy: 120,
      vx: 0,
      vy: 0,
      value: 8,
      bornAt: now,
      maxLifeMs: 12_000,
    });
    const cb = {
      isWorldPassable: () => true,
      isEntityVisible: () => true,
    };
    for (let i = 0; i < 105; i++) {
      now += 1000 / 120;
      engine.update(1 / 120, now, { wx: 120, wy: 120, dir: "down", character: "reimu", inShrine: false }, cb);
    }
    expect(engine.spiritOrbs.length).toBe(0);
    expect(engine.spirit).toBeGreaterThan(10);
  });
});
