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
