import { TILES, TILE_BY_ID, DEFAULT_GROUND_LEGEND, DEFAULT_OVERLAY_LEGEND, OVERLAY_EMPTY } from "../catalog/tiles";
import { PREFABS, PREFAB_BY_ID } from "../catalog/prefabs";
import { BIOMES, BIOME_BY_ID } from "../catalog/biomes";
import {
  CHUNK_SIZE, ChunkSource, ChunkData, Placement, Diagnostic,
  RegionsData, StoryData, Dir, DIR_DELTA, DIR_NAME, chunkPath,
  MechanicDef, MechanicHookName, MechanicPatchResult, CombatRuleModifiers,
  UIPanelDef, UIPanelOverrideSlot, UIPanelOverrideMode, UIPanelSection,
  AgentUINode, AgentUIStyle, AgentCanvasOp,
  WorldEntity, CustomAssetDef, ItemDef, ClueDef,
  EncounterDef, BossTier, MIN_SPELL_CARDS_BY_TIER, OverworldEnemyCombatDef, OverworldEnemyPattern,
  SpellCardPhaseDef, DanmakuPatternDef, DanmakuPatternType, WorldEffect,
} from "./types";
import { diffFixedShrineTerrain, isSeedStarterChunk } from "./shrineOrigin";
import { resolveDialogueNodeIndex, resolveNextDialogueNodeIndex } from "./questLink";

function resolvePrefabFootprint(
  prefabId: string,
  customAssets?: Record<string, CustomAssetDef>,
): { w: number; h: number; collision: string[] } | null {
  const builtin = PREFAB_BY_ID[prefabId];
  if (builtin) return { w: builtin.w, h: builtin.h, collision: builtin.collision };
  const custom = customAssets?.[prefabId];
  if (custom && custom.kind === "prefab") {
    const w = custom.w ?? Math.max(1, Math.round(custom.width / 16));
    const h = custom.h ?? Math.max(1, Math.min(Math.round(custom.height / 16), 3));
    const collision =
      Array.isArray(custom.collision) && custom.collision.length === h
        ? custom.collision
        : Array.from({ length: h }, () => "X".repeat(w));
    return { w, h, collision };
  }
  return null;
}

/** 找到离目标 (tx,ty) 最近的可通行格，保证实体不会落入墙/水/树碰撞盒 */
export function findNearestPassableTile(
  chunk: ChunkData,
  tx: number,
  ty: number,
  used: Set<string>,
  customAssets?: Record<string, CustomAssetDef>,
): [number, number] {
  for (let r = 0; r < 8; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = tx + dx;
        const y = ty + dy;
        if (x < 2 || x >= CHUNK_SIZE - 2 || y < 2 || y >= CHUNK_SIZE - 2) continue;
        const k = `${x},${y}`;
        if (used.has(k)) continue;
        if (isTilePassableInChunk(chunk, x, y, customAssets)) {
          used.add(k);
          return [x, y];
        }
      }
    }
  }
  return [tx, ty];
}

/** 判断一个已编译区块里的某格（0..15）是否可通行 */
export function isTilePassableInChunk(
  chunk: ChunkData,
  lx: number,
  ly: number,
  customAssets?: Record<string, CustomAssetDef>,
): boolean {
  if (lx < 0 || lx >= CHUNK_SIZE || ly < 0 || ly >= CHUNK_SIZE) return false;
  const idx = ly * CHUNK_SIZE + lx;
  const g = TILE_BY_ID[chunk.ground[idx]];
  if (!g || !g.passable) return false;
  const ovId = chunk.overlay[idx];
  if (ovId) {
    const ov = TILE_BY_ID[ovId];
    if (!ov || !ov.passable) return false;
  }
  for (const s of chunk.structures) {
    const p = resolvePrefabFootprint(s.prefab, customAssets);
    if (!p) continue;
    if (lx >= s.x && lx < s.x + p.w && ly >= s.y && ly < s.y + p.h) {
      const row = p.collision[ly - s.y];
      if (row && row[lx - s.x] === "X") return false;
    }
  }
  return true;
}

/** 找出给定世界坐标所属的 region id */
export function resolveRegionForChunk(cx: number, cy: number, regions: RegionsData | null): { id: string; biome: string } {
  if (!regions || regions.regions.length === 0) return { id: "hakurei_shrine", biome: "shrine_grounds" };
  let best = regions.regions[0];
  let bestScore = Infinity;
  for (const r of regions.regions) {
    const d = Math.hypot(cx - r.center[0], cy - r.center[1]) - r.radius;
    if (d < bestScore) {
      bestScore = d;
      best = r;
    }
  }
  return { id: best.id, biome: best.biome };
}

/**
 * 将 Agent 写的 ChunkSource 转为规范的 ChunkData，并返回全部编译器风格诊断。
 * @param neighbors 已存在的相邻区块，用于接缝检查
 */
export function compileAndValidateChunk(
  cx: number,
  cy: number,
  src: unknown,
  regions: RegionsData | null,
  neighbors: Partial<Record<Dir, ChunkData>> = {},
  origin: "agent" | "seed" = "agent",
  customAssets?: Record<string, CustomAssetDef>,
  mechanics?: Record<string, MechanicDef>,
): { data: ChunkData | null; diagnostics: Diagnostic[] } {
  const file = chunkPath(cx, cy);
  const diags: Diagnostic[] = [];
  const err = (message: string, line?: number) => diags.push({ severity: "error", file, line, message });
  const warn = (message: string, line?: number) => diags.push({ severity: "warning", file, line, message });

  if (!src || typeof src !== "object") {
    err("export default 必须是 defineChunk({...}) 返回的对象", 1);
    return { data: null, diagnostics: diags };
  }
  const s = src as Partial<ChunkSource>;

  const regionInfo = resolveRegionForChunk(cx, cy, regions);
  const biome = typeof s.biome === "string" ? s.biome : regionInfo.biome;
  if (!BIOME_BY_ID[biome]) {
    err(`未知的 biome "${biome}"。可选值: ${BIOMES.map((b) => b.id).join(", ")}`, 2);
  }

  // legend 合并：自定义字符优先，其余走默认字符表
  const groundLegend: Record<string, string> = { ...DEFAULT_GROUND_LEGEND };
  const overlayLegend: Record<string, string> = { ...DEFAULT_OVERLAY_LEGEND };
  if (s.legend && typeof s.legend === "object") {
    for (const [ch, id] of Object.entries(s.legend)) {
      if (ch.length !== 1) {
        err(`legend 的键 "${ch}" 必须是单个字符`, 3);
        continue;
      }
      const def = TILE_BY_ID[id];
      if (!def) {
        err(`legend["${ch}"] 引用了不存在的地块 id "${id}"`, 3);
        continue;
      }
      if (def.layer === "ground") groundLegend[ch] = id;
      else overlayLegend[ch] = id;
    }
  }

  if (!Array.isArray(s.ground) || s.ground.length !== CHUNK_SIZE) {
    err(`ground 必须是长度为 ${CHUNK_SIZE} 的字符串数组（当前为 ${Array.isArray(s.ground) ? s.ground.length : typeof s.ground}）`, 5);
    return { data: null, diagnostics: diags };
  }

  const ground: string[] = new Array(CHUNK_SIZE * CHUNK_SIZE).fill("grass");
  for (let y = 0; y < CHUNK_SIZE; y++) {
    const row = s.ground[y];
    if (typeof row !== "string" || row.length !== CHUNK_SIZE) {
      err(`ground[${y}] 长度必须为 ${CHUNK_SIZE}（当前为 ${typeof row === "string" ? row.length : typeof row}）`, 6 + y);
      continue;
    }
    for (let x = 0; x < CHUNK_SIZE; x++) {
      const ch = row[x];
      const id = groundLegend[ch];
      if (!id) {
        err(`ground[${y}][${x}] 未知字符 '${ch}'。请在 legend 中声明或使用默认地面字符 (${Object.keys(DEFAULT_GROUND_LEGEND).join("")})`, 6 + y);
      } else {
        ground[y * CHUNK_SIZE + x] = id;
      }
    }
  }

  const overlay: (string | null)[] = new Array(CHUNK_SIZE * CHUNK_SIZE).fill(null);
  if (s.overlay !== undefined) {
    if (!Array.isArray(s.overlay) || s.overlay.length !== CHUNK_SIZE) {
      err(`overlay 若提供，必须是长度为 ${CHUNK_SIZE} 的字符串数组`, 24);
    } else {
      for (let y = 0; y < CHUNK_SIZE; y++) {
        const row = s.overlay[y];
        if (typeof row !== "string" || row.length !== CHUNK_SIZE) {
          err(`overlay[${y}] 长度必须为 ${CHUNK_SIZE}（当前为 ${typeof row === "string" ? row.length : typeof row}）`, 25 + y);
          continue;
        }
        for (let x = 0; x < CHUNK_SIZE; x++) {
          const ch = row[x];
          if (ch === OVERLAY_EMPTY || ch === " ") continue;
          const id = overlayLegend[ch];
          if (!id) {
            err(`overlay[${y}][${x}] 未知字符 '${ch}'（空请用 '.'）`, 25 + y);
          } else {
            overlay[y * CHUNK_SIZE + x] = id;
          }
        }
      }
    }
  }

  // structures
  const structures: Placement[] = [];
  const occupiedBy = new Int16Array(CHUNK_SIZE * CHUNK_SIZE).fill(-1);
  const placedMeta: { idx: number; prefab: string; x: number; y: number; w: number; h: number }[] = [];
  if (Array.isArray(s.structures)) {
    for (let i = 0; i < s.structures.length; i++) {
      const st: { prefab?: string; at?: [number, number] } = s.structures[i];
      if (!st || typeof st !== "object" || typeof st.prefab !== "string" || !Array.isArray(st.at)) {
        err(`structures[${i}] 格式应为 { prefab: string, at: [x, y] }`);
        continue;
      }
      const p = resolvePrefabFootprint(st.prefab, customAssets);
      if (!p) {
        const customIds = customAssets
          ? Object.values(customAssets).filter((a) => a.kind === "prefab").map((a) => a.id)
          : [];
        const allIds = [...PREFABS.map((x) => x.id), ...customIds];
        err(`structures[${i}] 未知 prefab "${st.prefab}"。可选: ${allIds.join(", ")}`);
        continue;
      }
      const [sx, sy]: [number, number] = st.at;
      if (!Number.isInteger(sx) || !Number.isInteger(sy) || sx < 0 || sy < 0 || sx + p.w > CHUNK_SIZE || sy + p.h > CHUNK_SIZE) {
        err(`structures[${i}] (${st.prefab} ${p.w}x${p.h}) 放在 [${sx},${sy}] 越出 0..${CHUNK_SIZE - 1} 区块边界`);
        continue;
      }
      let firstConflict: { otherIdx: number; tx: number; ty: number } | null = null;
      let warnedGround = false;
      for (let dy = 0; dy < p.h; dy++) {
        for (let dx = 0; dx < p.w; dx++) {
          const idx = (sy + dy) * CHUNK_SIZE + (sx + dx);
          if (occupiedBy[idx] !== -1 && !firstConflict) {
            firstConflict = { otherIdx: occupiedBy[idx], tx: sx + dx, ty: sy + dy };
          }
          occupiedBy[idx] = i;
          // 清理建筑占地下的阻挡型 overlay（避免树长在房子里）
          overlay[idx] = null;
          // 允许建筑放在 water_shallow（如湖畔栈桥亭）；放在阻挡地面时仅提示 warning
          const g = TILE_BY_ID[ground[idx]];
          if (!warnedGround && g && !g.passable && g.id !== "water_shallow" && st.prefab !== "stone_stairs") {
            warn(`structures[${i}] (${st.prefab}) 在 [${sx + dx},${sy + dy}] 位于阻挡地面 "${g.id}" 上`);
            warnedGround = true;
          }
        }
      }
      if (firstConflict) {
        const other = placedMeta.find((m) => m.idx === firstConflict!.otherIdx);
        const selfRect = `[${sx}..${sx + p.w - 1}, ${sy}..${sy + p.h - 1}]`;
        const otherDesc = other
          ? `structures[${other.idx}] (${other.prefab} ${other.w}x${other.h} @ [${other.x}..${other.x + other.w - 1}, ${other.y}..${other.y + other.h - 1}])`
          : `structures[${firstConflict.otherIdx}]`;
        err(`structures[${i}] (${st.prefab} ${p.w}x${p.h} @ ${selfRect}) 与 ${otherDesc} 在 [${firstConflict.tx},${firstConflict.ty}] 占地重叠`);
      }
      placedMeta.push({ idx: i, prefab: st.prefab, x: sx, y: sy, w: p.w, h: p.h });
      structures.push({ prefab: st.prefab, x: sx, y: sy });
    }
  }

  const data: ChunkData = {
    cx, cy, biome, region: regionInfo.id,
    title: typeof s.title === "string" ? s.title : undefined,
    ground, overlay, structures,
    entities: [],
    notes: typeof s.notes === "string" ? s.notes : undefined,
    origin,
  };

  // 归一化并校验 entities：确保所有实体的坐标自动吸附到最近的可通行格（绝不卡在树/水/建筑碰撞盒里）
  const usedEntityCoords = new Set<string>();
  if (cx === 0 && cy === 0) usedEntityCoords.add("7,9");
  if (Array.isArray(s.entities) && s.entities.length > 0) {
    const normalized: WorldEntity[] = [];
    for (let i = 0; i < s.entities.length; i++) {
      const raw = s.entities[i];
      if (!raw || typeof raw !== "object" || !raw.id || !raw.name) {
        err(`entities[${i}] 必须包含 id 与 name`);
        continue;
      }
      const rx = Number.isInteger(raw.x) ? raw.x : 8;
      const ry = Number.isInteger(raw.y) ? raw.y : 8;
      const [sx, sy] = findNearestPassableTile(data, rx, ry, usedEntityCoords, customAssets);
      const dialogue = Array.isArray(raw.dialogue) && raw.dialogue.length > 0
        ? raw.dialogue
        : [{ speaker: String(raw.name), text: "「……」" }];

      // 检查对话节点连通性、阻挡结界可解除性与区域引用（只报真实的接线错误，不限制创作）
      const visited = new Set<number>([0]);
      const queue: number[] = [0];
      const flagsSetByEntity = new Set<string>();
      const unlockedMechanicsByEntity = new Set<string>();
      const knownRegionIds = new Set((regions?.regions ?? []).map((r) => r.id));
      if (raw.combat?.defeatFlag) flagsSetByEntity.add(raw.combat.defeatFlag);

      const inspectEffects = (effects: WorldEffect[] | undefined) => {
        if (!Array.isArray(effects)) return;
        for (const ef of effects) {
          if (!ef || typeof ef !== "object") continue;
          if (ef.type === "set_flag" && ef.flag && ef.value !== false) {
            flagsSetByEntity.add(ef.flag);
          }
          if (ef.type === "start_battle" && ef.victoryFlag) {
            flagsSetByEntity.add(ef.victoryFlag);
          }
          if (ef.type === "start_battle" && Array.isArray(ef.phases) && ef.phases.length > 0 && !ef.encounterId) {
            const inlineRes = validateEncounter(
              file,
              {
                id: `inline_${raw.id}`,
                bossName: ef.bossName ?? raw.name,
                bossTitle: ef.bossTitle ?? raw.title,
                bossTier: ef.bossTier,
                victoryFlag: ef.victoryFlag ?? raw.completedIfFlag ?? `flag_${raw.id}_victory`,
                phases: ef.phases,
              },
              origin,
            );
            for (const d of inlineRes.diagnostics) {
              diags.push({ ...d, message: `entities[${i}] ("${raw.id}") 内联 start_battle: ${d.message}` });
            }
          }
          if (ef.type === "unlock_mechanic" && ef.mechanicId) {
            unlockedMechanicsByEntity.add(ef.mechanicId);
          }
          if (
            (ef.type === "move_npc" && ef.targetRegion && knownRegionIds.size > 0 && !knownRegionIds.has(ef.targetRegion)) ||
            (ef.type === "prioritize_destination" && ef.regionId && knownRegionIds.size > 0 && !knownRegionIds.has(ef.regionId))
          ) {
            const badId = ef.type === "move_npc" ? ef.targetRegion : ef.regionId;
            warn(`entities[${i}] ("${raw.id}") effect 引用了未在 map/regions.ts 中定义的区域 "${badId}"（已有区域：${[...knownRegionIds].join(", ")}）`);
          }
          if (ef.type === "activate_quest" && ef.quest && Array.isArray(ef.quest.targetChunk) && ef.quest.targetChunk.length === 2) {
            const qdx = ef.quest.targetChunk[0] - cx;
            const qdy = ef.quest.targetChunk[1] - cy;
            const copy = `${ef.quest.hint ?? ""} ${ef.quest.description ?? ""}`;
            const saysEast = /往东|向东|东边|东侧|东方|东北|东南/.test(copy);
            const saysWest = /往西|向西|西边|西侧|西方|西北|西南/.test(copy);
            const saysNorth = /往北|向北|北边|北侧|北方|东北|西北/.test(copy);
            const saysSouth = /往南|向南|南边|南侧|南方|东南|西南/.test(copy);
            const wrongEw = (qdx < 0 && saysEast && !saysWest) || (qdx > 0 && saysWest && !saysEast);
            const wrongNs = (qdy < 0 && saysSouth && !saysNorth) || (qdy > 0 && saysNorth && !saysSouth);
            if (wrongEw || wrongNs) {
              warn(
                `entities[${i}] ("${raw.id}") 激活的任务「${ef.quest.title ?? ef.quest.id}」目标区块 [${ef.quest.targetChunk[0]},${ef.quest.targetChunk[1]}] 相对本区块 (${cx},${cy}) 为 dx=${qdx}, dy=${qdy}（cx+东/cx-西/cy+南/cy-北），但文案出现了相反方位词，容易误导玩家走反方向。`,
              );
            }
          }
        }
      };

      while (queue.length > 0) {
        const idx = queue.shift()!;
        const node = dialogue[idx];
        if (!node) continue;
        if (node.setFlag) flagsSetByEntity.add(node.setFlag);
        inspectEffects(node.effects);
        const choices = Array.isArray(node.choices) ? node.choices : [];
        if (choices.length === 0) {
          if (node.nextNode !== undefined && node.nextNode !== null) {
            const low = typeof node.nextNode === "string" ? node.nextNode.trim().toLowerCase() : "";
            if (low !== "end" && low !== "__end__") {
              const explicitIdx = resolveDialogueNodeIndex(dialogue, node.nextNode);
              if (explicitIdx < 0) {
                const validIds = dialogue.map((d, di) => (d.id ? `${di}/"${d.id}"` : String(di))).join(", ");
                err(`entities[${i}] ("${raw.id}") dialogue[${idx}].nextNode=${JSON.stringify(node.nextNode)} 无效（可用节点：${validIds}，结束对话请填 null 或 "end"）`);
              }
            }
          }
          const nextAuto = resolveNextDialogueNodeIndex(dialogue, idx);
          if (nextAuto >= 0 && !visited.has(nextAuto)) {
            visited.add(nextAuto);
            queue.push(nextAuto);
          }
          continue;
        }
        for (let ci = 0; ci < choices.length; ci++) {
          const ch = choices[ci];
          if (!ch) continue;
          if (ch.setFlag) flagsSetByEntity.add(ch.setFlag);
          if (ch.unlockMechanic) unlockedMechanicsByEntity.add(ch.unlockMechanic);
          if (ch.nextNode !== undefined && ch.nextNode !== null) {
            const lowChoiceNext = typeof ch.nextNode === "string" ? ch.nextNode.trim().toLowerCase() : "";
            if (lowChoiceNext !== "end" && lowChoiceNext !== "__end__") {
              const resolvedIdx = resolveDialogueNodeIndex(dialogue, ch.nextNode);
              if (resolvedIdx < 0) {
                const validIds = dialogue.map((d, di) => (d.id ? `${di}/"${d.id}"` : String(di))).join(", ");
                err(`entities[${i}] ("${raw.id}") dialogue[${idx}].choices[${ci}].nextNode=${JSON.stringify(ch.nextNode)} 无效（可用节点：${validIds}，结束对话请省略或填 null / "end"）`);
              } else if (!visited.has(resolvedIdx)) {
                visited.add(resolvedIdx);
                queue.push(resolvedIdx);
              }
            }
          }
          inspectEffects(ch.effects);
        }
      }

      if (dialogue.length > 1) {
        const unreachable: number[] = [];
        for (let ni = 0; ni < dialogue.length; ni++) {
          if (!visited.has(ni)) unreachable.push(ni);
        }
        if (unreachable.length > 0) {
          warn(`entities[${i}] ("${raw.id}") 存在无法通过选项或顺延到达的对话节点：[${unreachable.join(", ")}]，请检查各选项的 nextNode 索引`);
        }
      }

      if (raw.blocksPassageUntilFlag && raw.completedIfFlag) {
        const flagTarget = String(raw.completedIfFlag);
        let reachableViaMechanic = false;
        for (const mid of unlockedMechanicsByEntity) {
          const mech = mechanics?.[mid];
          if (!mech) {
            // 机制尚未编译/待后台生成，先放行不误报
            reachableViaMechanic = true;
            break;
          }
          if ((mech.actions ?? []).some((a) => a.setFlag === flagTarget || (a.effects ?? []).some((e) => e.type === "set_flag" && e.flag === flagTarget))) {
            reachableViaMechanic = true;
            break;
          }
        }
        if (!flagsSetByEntity.has(flagTarget) && !reachableViaMechanic) {
          warn(`entities[${i}] ("${raw.id}") 开启了结界阻挡 (blocksPassageUntilFlag)，但其解除标记 "${flagTarget}" 既未在可达对话选项中设置，也未由已关联机制动作设置，可能导致玩家被永久拦路`);
        }
      }

      const VALID_ENEMY_PATTERNS = new Set<OverworldEnemyPattern>(["aimed", "ring", "spread", "spiral", "dash"]);
      let normalizedCombat: OverworldEnemyCombatDef | undefined;
      if (raw.combat && typeof raw.combat === "object") {
        const c = raw.combat as Partial<OverworldEnemyCombatDef>;
        const pattern: OverworldEnemyPattern =
          typeof c.pattern === "string" && VALID_ENEMY_PATTERNS.has(c.pattern as OverworldEnemyPattern)
            ? (c.pattern as OverworldEnemyPattern)
            : "aimed";
        normalizedCombat = {
          hp: typeof c.hp === "number" && Number.isFinite(c.hp) && c.hp > 0 ? Math.round(c.hp) : 30,
          speed: typeof c.speed === "number" && Number.isFinite(c.speed) && c.speed > 0 ? c.speed : 36,
          aggroRadius: typeof c.aggroRadius === "number" && Number.isFinite(c.aggroRadius) && c.aggroRadius > 0 ? c.aggroRadius : 5,
          patrolRadius: typeof c.patrolRadius === "number" && Number.isFinite(c.patrolRadius) && c.patrolRadius >= 0 ? c.patrolRadius : 2.5,
          pattern,
          fireIntervalMs: typeof c.fireIntervalMs === "number" && Number.isFinite(c.fireIntervalMs) && c.fireIntervalMs >= 150 ? Math.round(c.fireIntervalMs) : 1400,
          bulletSpeed: typeof c.bulletSpeed === "number" && Number.isFinite(c.bulletSpeed) && c.bulletSpeed > 0 ? c.bulletSpeed : 95,
          bulletColor: typeof c.bulletColor === "string" && c.bulletColor ? c.bulletColor : "#ff5a7a",
          damage: typeof c.damage === "number" && Number.isFinite(c.damage) && c.damage > 0 ? Math.round(c.damage) : 1,
          ...(typeof c.defeatFlag === "string" && c.defeatFlag ? { defeatFlag: c.defeatFlag } : {}),
          ...(c.dropItem && typeof c.dropItem === "object" ? { dropItem: c.dropItem } : {}),
          ...(Array.isArray(c.patterns) && c.patterns.some((pt) => VALID_ENEMY_PATTERNS.has(pt as OverworldEnemyPattern))
            ? { patterns: c.patterns.filter((pt) => VALID_ENEMY_PATTERNS.has(pt as OverworldEnemyPattern)).slice(0, 6) as OverworldEnemyPattern[] }
            : {}),
          ...(typeof c.scale === "number" && Number.isFinite(c.scale) ? { scale: Math.max(1, Math.min(3, c.scale)) } : {}),
          ...(c.elite === true ? { elite: true } : {}),
        };
      }

      normalized.push({
        id: String(raw.id),
        ...(typeof raw.actorId === "string" && raw.actorId ? { actorId: raw.actorId } : {}),
        kind: raw.kind ?? "npc",
        name: String(raw.name),
        title: raw.title ? String(raw.title) : undefined,
        x: sx,
        y: sy,
        marker: raw.marker ?? "!",
        appearance: {
          sprite: raw.appearance?.sprite,
          ...(typeof raw.appearance?.customSprite === "string" && raw.appearance.customSprite
            ? { customSprite: raw.appearance.customSprite }
            : {}),
          hair: raw.appearance?.hair ?? "#f2d46b",
          outfit: raw.appearance?.outfit ?? "#3a5c8a",
          accent: raw.appearance?.accent ?? "#ffffff",
          hat: raw.appearance?.hat ?? "ribbon",
        },
        ...(normalizedCombat ? { combat: normalizedCombat } : {}),
        ...(typeof raw.encounterId === "string" && raw.encounterId ? { encounterId: raw.encounterId } : {}),
        ...(typeof raw.appearIfFlag === "string" && raw.appearIfFlag ? { appearIfFlag: raw.appearIfFlag } : {}),
        ...(typeof raw.disappearIfFlag === "string" && raw.disappearIfFlag ? { disappearIfFlag: raw.disappearIfFlag } : {}),
        completedIfFlag: raw.completedIfFlag,
        blocksPassageUntilFlag: Boolean(raw.blocksPassageUntilFlag),
        afterDialogue: raw.afterDialogue,
        dialogue,
      });
    }
    data.entities = normalized;
  } else {
    // 严格遵守 SEED_SCOPE.md：不自动补造或兜底插入实体
    data.entities = [];
  }

  // 严格遵守 SEED_SCOPE.md 第 2 节：固定起始片区 (0,0)/(0,1)/(1,0) 的预设地形、景物与建筑不得被改写
  if (isSeedStarterChunk(cx, cy)) {
    const terrainDiff = diffFixedShrineTerrain(data);
    if (terrainDiff) {
      err(terrainDiff);
    }
  }

  // 防字符误用：非地底/灼热地貌中出现熔岩 'L'（常见误把 'L' 当成 Lake/Lily 湖水）直接报错拦截
  const NON_LAVA_BIOMES = new Set([
    "shrine_grounds", "plains", "forest", "bamboo", "village", "lake",
    "mansion_grounds", "netherworld", "sky", "magic_forest", "mountain",
  ]);
  if (NON_LAVA_BIOMES.has(biome) && ground.includes("lava")) {
    err(`区块地貌为 "${biome}"，但地面包含了熔岩 'L' (lava)！注意字符表：深水是 'W'、可涉浅水是 '~'、冰面是 'i'、睡莲是 overlay 'l'，'L' 代表熔岩。请替换误用的 'L'。`);
  }

  if (diags.some((d) => d.severity === "error")) {
    return { data: null, diagnostics: diags };
  }

  // ───────── 可通行性与连通性提示（底线保留 ≥1 格可通行，其余仅作温和 warning） ─────────
  let passableCount = 0;
  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let x = 0; x < CHUNK_SIZE; x++) {
      if (isTilePassableInChunk(data, x, y, customAssets)) passableCount++;
    }
  }
  if (passableCount < 1) {
    err("区块内至少需要 1 格可通行地面");
  }

  // 统计每条边上的可通行格，以及与已存在邻居的接缝开口
  const edgeOpen = (dir: Dir): [number, number][] => {
    const pts: [number, number][] = [];
    for (let i = 0; i < CHUNK_SIZE; i++) {
      const [x, y] = dir === "n" ? [i, 0] : dir === "s" ? [i, CHUNK_SIZE - 1] : dir === "w" ? [0, i] : [CHUNK_SIZE - 1, i];
      if (!isTilePassableInChunk(data, x, y, customAssets)) continue;
      const nb = neighbors[dir];
      if (nb) {
        const [nx, ny] = dir === "n" ? [i, CHUNK_SIZE - 1] : dir === "s" ? [i, 0] : dir === "w" ? [CHUNK_SIZE - 1, i] : [0, i];
        if (!isTilePassableInChunk(nb, nx, ny, customAssets)) continue;
      }
      pts.push([x, y]);
    }
    return pts;
  };

  const openByDir: Record<Dir, [number, number][]> = {
    n: edgeOpen("n"), s: edgeOpen("s"), w: edgeOpen("w"), e: edgeOpen("e"),
  };

  // 与已存在邻居接缝对齐检查（非阻断 warning）
  for (const dir of ["n", "s", "w", "e"] as Dir[]) {
    const nb = neighbors[dir];
    if (!nb) continue;
    let nbHasOpenEdge = false;
    for (let i = 0; i < CHUNK_SIZE; i++) {
      const [nx, ny] = dir === "n" ? [i, CHUNK_SIZE - 1] : dir === "s" ? [i, 0] : dir === "w" ? [CHUNK_SIZE - 1, i] : [0, i];
      if (isTilePassableInChunk(nb, nx, ny, customAssets)) { nbHasOpenEdge = true; break; }
    }
    if (nbHasOpenEdge && openByDir[dir].length < 2) {
      warn(`${DIR_NAME[dir]}侧边界与相邻区块 (${nb.cx},${nb.cy}) 对齐的可通行格较少（当前 ${openByDir[dir].length} 格）`);
    }
  }

  // 边界出口提示（并检查朝向远方已规划区域的边界是否被完全封死，如湖岸 .shore() 全铺深水 'W' 挡死去路）
  const dirsWithExit = (["n", "s", "w", "e"] as Dir[]).filter((d) => openByDir[d].length >= 2);
  if (dirsWithExit.length < 2) {
    warn(`四条边中仅有 ${dirsWithExit.length} 条边有 ≥2 格可通行开口`);
  }
  if (regions?.regions?.length) {
    for (const dir of ["n", "s", "w", "e"] as Dir[]) {
      if (neighbors[dir] || openByDir[dir].length > 0) continue;
      const [dx, dy] = DIR_DELTA[dir];
      const blockingRegion = regions.regions.find((r) => {
        const rdx = r.center[0] - cx;
        const rdy = r.center[1] - cy;
        if (dx !== 0 && Math.sign(rdx) === dx && Math.abs(rdx) >= Math.abs(rdy) * 0.5) return true;
        if (dy !== 0 && Math.sign(rdy) === dy && Math.abs(rdy) >= Math.abs(rdx) * 0.5) return true;
        return false;
      });
      if (blockingRegion) {
        warn(
          `${DIR_NAME[dir]}侧边界完全不可通行（0 格开口，例如铺满了深水 'W' 或墙），但${DIR_NAME[dir]}方还有已规划区域「${blockingRegion.name}」！后续区块将无法步行联通。建议在该边界留出至少 2 格浅水 '~'、木桥 'H'、冰面 'i' 或沙洲 's' 通路。`,
        );
      }
    }
  }

  // Flood fill：内部连通性提示（非阻断 warning）
  const allOpen = [...openByDir.n, ...openByDir.s, ...openByDir.w, ...openByDir.e];
  if (allOpen.length > 0) {
    const visited = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE);
    let bestReachOpen = 0;
    for (const [sx, sy] of allOpen) {
      if (visited[sy * CHUNK_SIZE + sx]) continue;
      const q: [number, number][] = [[sx, sy]];
      visited[sy * CHUNK_SIZE + sx] = 1;
      const comp = new Set<number>([sy * CHUNK_SIZE + sx]);
      while (q.length) {
        const [x, y] = q.pop()!;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= CHUNK_SIZE || ny < 0 || ny >= CHUNK_SIZE) continue;
          const idx = ny * CHUNK_SIZE + nx;
          if (visited[idx] || !isTilePassableInChunk(data, nx, ny, customAssets)) continue;
          visited[idx] = 1;
          comp.add(idx);
          q.push([nx, ny]);
        }
      }
      const reachedDirs = (["n", "s", "w", "e"] as Dir[]).filter((d) =>
        openByDir[d].some(([ox, oy]) => comp.has(oy * CHUNK_SIZE + ox)),
      );
      bestReachOpen = Math.max(bestReachOpen, reachedDirs.length);
    }
    if (bestReachOpen < Math.min(2, dirsWithExit.length)) {
      warn(`区块内部出口之间未能直接连通（若非刻意设计隔断/秘境，可考虑架木桥 'H' 或留出通道）`);
    }
  }

  // 起点区块额外检查：中心附近必须可落脚
  if (regions && cx === regions.start.chunk[0] && cy === regions.start.chunk[1]) {
    const [tx, ty] = regions.start.tile;
    if (!isTilePassableInChunk(data, tx, ty, customAssets)) {
      err(`初始落脚点 [${tx},${ty}] 不可通行`);
    }
  }

  return { data: diags.some((d) => d.severity === "error") ? null : data, diagnostics: diags };
}

export function validateRegions(src: unknown): { data: RegionsData | null; diagnostics: Diagnostic[] } {
  const file = "map/regions.ts";
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineRegions({...})");
    return { data: null, diagnostics: diags };
  }
  const r = src as Partial<RegionsData>;
  if (!Array.isArray(r.regions) || r.regions.length < 1) {
    err("regions 至少需要定义 1 个区域");
    return { data: null, diagnostics: diags };
  }
  const ids = new Set<string>();
  for (const reg of r.regions) {
    if (!reg || !reg.id || !reg.name || !BIOME_BY_ID[reg.biome]) {
      err(`区域 "${reg?.id}" 必须包含 id、name 与有效的 biome（当前 "${reg?.biome}"）`);
    }
    if (reg?.id && ids.has(reg.id)) err(`重复的区域 id "${reg.id}"`);
    if (reg?.id) ids.add(reg.id);
  }
  const data: RegionsData = {
    start: r.start ?? { chunk: [0, 0], tile: [8, 12] },
    regions: r.regions,
    bounds: r.bounds ?? { minX: -6, minY: -6, maxX: 6, maxY: 6 },
  };
  return { data: diags.length ? null : data, diagnostics: diags };
}

export function validateStory(
  src: unknown,
  origin: "agent" | "seed" = "agent",
  regions?: RegionsData | null,
): { data: StoryData | null; diagnostics: Diagnostic[] } {
  const file = "bible/story.ts";
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  const warn = (message: string) => diags.push({ severity: "warning", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineStory({...})");
    return { data: null, diagnostics: diags };
  }
  const s = src as Partial<StoryData>;
  if (!s.gameId || !s.title || !Array.isArray(s.chapters) || s.chapters.length === 0) {
    err("story 必须包含 gameId、title 以及非空的 chapters 数组");
    return { data: null, diagnostics: diags };
  }
  let normalizedQuests = s.questChain;
  if (s.questChain !== undefined) {
    if (!Array.isArray(s.questChain)) {
      err("questChain 若提供，必须是数组");
    } else {
      normalizedQuests = s.questChain.map((q, i) => {
        if (!q || !q.id || !q.title || !q.completeFlag) {
          err(`questChain[${i}] 必须包含 id、title 与 completeFlag`);
          return q;
        }
        let targetChunk = q.targetChunk;
        if ((!Array.isArray(targetChunk) || targetChunk.length !== 2) && q.targetRegion && regions?.regions) {
          const reg = regions.regions.find((r) => r.id === q.targetRegion);
          if (reg) {
            targetChunk = [Math.round(reg.center[0]), Math.round(reg.center[1])];
          } else {
            warn(`questChain[${i}] ("${q.id}") 引用了未知区域 targetRegion="${q.targetRegion}"`);
          }
        }
        if (!Array.isArray(targetChunk) || targetChunk.length !== 2) {
          err(`questChain[${i}] ("${q.id}") 必须包含 targetChunk:[cx,cy] 或指向 map/regions.ts 的有效 targetRegion`);
          return q;
        }
        // R2-1: 静态 bible/story.ts 仅存放潜伏剧情钩子，剥离任何静态 discoveredVia/sourceNpcId/sourceNpcName（由运行期 NPC 对话动态写入）
        const {
          discoveredVia: _stripDiscoveredVia,
          sourceNpcId: _stripSourceNpcId,
          sourceNpcName: _stripSourceNpcName,
          ...cleanQuest
        } = q;
        return { ...cleanQuest, targetChunk };
      });
    }
  }
  // 主线骨架硬约束（只约束「有没有一条走得通的主线」，不约束写什么）：
  // ≥3 章；每章 ≥2 步主线；主线步骤按章节顺序排列；每步都指向真实存在的区域。
  // 骨架诊断是 error（会拦截本次提交），但不会让已有剧本数据失效——旧存档/已上架剧本照常可读。
  const skeletonDiags: Diagnostic[] = [];
  const skelErr = (message: string) => skeletonDiags.push({ severity: "error", file, message });
  if (origin === "agent") {
    const chapterCount = s.chapters.length;
    if (chapterCount < 3) {
      skelErr(`chapters 至少需要 3 章（当前 ${chapterCount} 章）：一条完整的异变主线至少要有「起 · 承 · 结」三段，每段都给玩家明确的去处。`);
    }
    const quests = Array.isArray(normalizedQuests) ? normalizedQuests.filter((q) => q && q.id) : [];
    const mains = quests.filter((q) => (q.track ?? "main") === "main");
    if (mains.length === 0) {
      skelErr(`questChain 必须包含 track: "main" 的主线步骤。玩家需要一条从神社出发、按章节推进到异变元凶的主线。`);
    }
    for (let ci = 0; ci < chapterCount; ci++) {
      const n = mains.filter((q) => (q.chapterIndex ?? 0) === ci).length;
      if (n < 2) {
        skelErr(`第 ${ci} 章「${s.chapters[ci]?.title ?? ""}」只有 ${n} 步主线（至少 2 步）。每一章都要有「去哪里 → 做成什么」的连续主线步骤，玩家完成一步后会自动续接下一步。`);
      }
    }
    let lastChapter = -1;
    for (const q of mains) {
      const ci = q.chapterIndex ?? 0;
      if (ci < 0 || ci >= chapterCount) {
        skelErr(`主线步骤 "${q.id}" 的 chapterIndex=${ci} 超出章节范围 0..${chapterCount - 1}`);
      }
      if (ci < lastChapter) {
        skelErr(`主线步骤 "${q.id}"（第 ${ci} 章）排在第 ${lastChapter} 章之后：questChain 中的主线步骤必须按章节顺序排列，引擎按此顺序自动续接主线。`);
      }
      lastChapter = Math.max(lastChapter, ci);
      if (regions?.regions?.length && (!q.targetRegion || !regions.regions.some((r) => r.id === q.targetRegion))) {
        skelErr(`主线步骤 "${q.id}" 必须用 targetRegion 指向 map/regions.ts 中真实存在的区域（当前 ${JSON.stringify(q.targetRegion ?? null)}）。`);
      }
    }
  }

  const out: StoryData = {
    ...(s as StoryData),
    ...(normalizedQuests ? { questChain: normalizedQuests } : {}),
    origin: s.origin ?? origin,
  };
  return { data: diags.some((d) => d.severity === "error") ? null : out, diagnostics: [...diags, ...skeletonDiags] };
}

export interface MechanicMetaInput {
  sourcePath?: string;
  executableActions?: string[];
  hooks?: MechanicHookName[];
  hasOnAction?: boolean;
}

const VALID_MECHANIC_HOOKS = new Set<MechanicHookName>([
  "onEvent",
  "onDialogue",
  "onChunkEnter",
  "onCombatModifier",
]);

export function validateMechanic(
  file: string,
  src: unknown,
  origin: "agent" | "seed" = "agent",
  meta?: MechanicMetaInput,
): { data: MechanicDef | null; diagnostics: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineMechanic({...}) 返回的对象");
    return { data: null, diagnostics: diags };
  }
  const m = src as Partial<MechanicDef>;
  if (!m.id || typeof m.id !== "string") {
    err("mechanic 必须包含字符串 id");
  }
  if (!m.title || typeof m.title !== "string") {
    err("mechanic 必须包含字符串 title（机制中文名称）");
  }
  const metaExecSet = new Set<string>(meta?.executableActions ?? []);
  const hasOnAction = Boolean(meta?.hasOnAction);
  const normalizedActions: NonNullable<MechanicDef["actions"]> = [];
  if (m.actions !== undefined) {
    if (!Array.isArray(m.actions)) {
      err("mechanic.actions 若提供，必须是数组");
    } else {
      for (let i = 0; i < m.actions.length; i++) {
        const a = m.actions[i];
        const isExec = Boolean(a && a.id && (metaExecSet.has(a.id) || hasOnAction || a.hasRun));
        if (!a || !a.id || !a.name || (!isExec && !a.logMessage)) {
          err(`mechanic.actions[${i}] 必须包含 id、name 与 logMessage（或提供可执行 run 函数 / onAction）`);
          continue;
        }
        normalizedActions.push({
          ...a,
          desc: typeof a.desc === "string" && a.desc ? a.desc : a.name,
          logMessage: typeof a.logMessage === "string" && a.logMessage ? a.logMessage : (a.desc || a.name),
          ...(metaExecSet.has(a.id) || a.hasRun ? { hasRun: true } : {}),
        });
      }
    }
  }
  let initialState: Record<string, unknown> | undefined;
  if (m.initialState !== undefined) {
    if (!m.initialState || typeof m.initialState !== "object" || Array.isArray(m.initialState)) {
      err("mechanic.initialState 若提供，必须是普通对象");
    } else {
      initialState = m.initialState;
    }
  }
  if (diags.length) return { data: null, diagnostics: diags };

  const executableActions: string[] = [];
  for (const id of metaExecSet) executableActions.push(id);
  if (hasOnAction) {
    for (const a of normalizedActions) {
      if (!executableActions.includes(a.id)) executableActions.push(a.id);
    }
    if (!executableActions.includes("*")) executableActions.push("*");
  }
  const hooks = (meta?.hooks ?? m.hooks ?? []).filter((h): h is MechanicHookName =>
    VALID_MECHANIC_HOOKS.has(h as MechanicHookName),
  );
  const sourcePath = meta?.sourcePath ?? m.sourcePath ?? file;

  return {
    data: {
      id: m.id!,
      title: m.title!,
      incident: m.incident,
      description: m.description ?? m.title!,
      elementalRule: m.elementalRule,
      gauges: Array.isArray(m.gauges) ? m.gauges : [],
      actions: normalizedActions,
      ...(sourcePath ? { sourcePath } : {}),
      ...(executableActions.length > 0 ? { executableActions } : {}),
      ...(hooks.length > 0 ? { hooks } : {}),
      ...(initialState ? { initialState } : {}),
      origin: m.origin ?? origin,
    },
    diagnostics: diags,
  };
}

export interface UIPanelMetaInput {
  sourcePath?: string;
  hasRender?: boolean;
  hasEventHandler?: boolean;
}

const VALID_OVERRIDE_SLOTS = new Set<UIPanelOverrideSlot>([
  "minimap",
  "quests",
  "hud",
  "combat",
  "dialogue",
]);

export function validateUIPanel(
  file: string,
  src: unknown,
  origin: "agent" | "seed" = "agent",
  meta?: UIPanelMetaInput,
): { data: UIPanelDef | null; diagnostics: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineUI({...}) 返回的对象");
    return { data: null, diagnostics: diags };
  }
  const p = src as Partial<UIPanelDef>;
  if (!p.id || typeof p.id !== "string") {
    err("UI 面板必须包含字符串 id");
  }
  if (!p.title || typeof p.title !== "string") {
    err("UI 面板必须包含字符串 title");
  }
  const hasSlot = p.overrideSlot !== undefined;
  if (!p.buttonLabel || typeof p.buttonLabel !== "string") {
    if (!hasSlot) {
      err("UI 面板必须包含字符串 buttonLabel（显示在右上角 HUD 的按钮文字）");
    }
  }
  if (p.sections !== undefined && !Array.isArray(p.sections)) {
    err("UI 面板 sections 若提供，必须是数组");
  }
  if (p.overrideSlot !== undefined && !VALID_OVERRIDE_SLOTS.has(p.overrideSlot as UIPanelOverrideSlot)) {
    err(`UI 面板 overrideSlot 仅支持 "minimap" | "quests" | "hud" | "combat" | "dialogue"（当前为 "${String(p.overrideSlot)}"）`);
  }
  if (p.overrideMode !== undefined && p.overrideMode !== "replace" && p.overrideMode !== "augment") {
    err(`UI 面板 overrideMode 仅支持 "replace" 或 "augment"（当前为 "${String(p.overrideMode)}"）`);
  }
  if (diags.length) return { data: null, diagnostics: diags };

  const hasRender = Boolean(meta?.hasRender ?? p.hasRender);
  const hasEventHandler = Boolean(meta?.hasEventHandler ?? p.hasEventHandler);
  const sourcePath = meta?.sourcePath ?? p.sourcePath ?? file;
  const resolvedMode: UIPanelOverrideMode | undefined = p.overrideSlot
    ? (p.overrideMode ?? (hasRender ? "replace" : "augment"))
    : p.overrideMode;

  return {
    data: {
      id: p.id!,
      buttonLabel: typeof p.buttonLabel === "string" && p.buttonLabel ? p.buttonLabel : (p.title ?? p.id!),
      shortcutKey: p.shortcutKey,
      title: p.title!,
      subtitle: p.subtitle,
      mechanicId: p.mechanicId,
      ...(p.overrideSlot ? { overrideSlot: p.overrideSlot } : {}),
      ...(resolvedMode ? { overrideMode: resolvedMode } : {}),
      ...(p.minimapOverlay && typeof p.minimapOverlay === "object" ? { minimapOverlay: p.minimapOverlay } : {}),
      ...(sourcePath ? { sourcePath } : {}),
      ...(hasRender ? { hasRender: true } : {}),
      ...(hasEventHandler ? { hasEventHandler: true } : {}),
      sections: Array.isArray(p.sections) ? p.sections : [],
      origin: p.origin ?? origin,
    },
    diagnostics: diags,
  };
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function validateCustomAsset(
  file: string,
  src: unknown,
  origin: "agent" | "seed" = "agent",
): { data: CustomAssetDef | null; diagnostics: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineAsset({...}) 返回的对象");
    return { data: null, diagnostics: diags };
  }
  const a = src as Partial<CustomAssetDef>;
  if (!a.id || typeof a.id !== "string") {
    err("asset 必须包含字符串 id");
  }
  if (a.kind !== "prefab" && a.kind !== "sprite" && a.kind !== "tile") {
    err(`asset.kind 必须是 "prefab" | "sprite" | "tile"（当前为 "${String(a.kind)}"）`);
  }
  if (!a.name || typeof a.name !== "string") {
    err("asset 必须包含字符串 name");
  }
  const width = a.width;
  const height = a.height;
  if (typeof width !== "number" || !Number.isInteger(width) || width < 8 || width > 128) {
    err(`asset.width 必须是 8..128 的整数（当前为 ${String(width)}）`);
  }
  if (typeof height !== "number" || !Number.isInteger(height) || height < 8 || height > 128) {
    err(`asset.height 必须是 8..128 的整数（当前为 ${String(height)}）`);
  }

  const cleanPalette: Record<string, string> = {};
  if (!a.palette || typeof a.palette !== "object" || Array.isArray(a.palette)) {
    err("asset.palette 必须是单字符键到十六进制颜色（#RGB/#RRGGBB/#RRGGBBAA）的映射对象");
  } else {
    for (const [k, v] of Object.entries(a.palette)) {
      if (k.length !== 1) {
        err(`asset.palette 键 "${k}" 必须是单个字符`);
        continue;
      }
      if ((k === "." || k === " ") && (v === "transparent" || v === "")) {
        continue;
      }
      if (typeof v !== "string" || !HEX_COLOR_RE.test(v)) {
        err(`asset.palette["${k}"] 颜色值 "${String(v)}" 无效，应为 #RGB、#RRGGBB 或 #RRGGBBAA`);
        continue;
      }
      cleanPalette[k] = v;
    }
  }

  // 透明边距容错：手写像素图最常见的错误是行尾/末行多数或少数了几个透明 '.'。
  // 只裁掉「多出来且全透明」的部分、只用透明补齐不足的部分；多出来的有色像素仍然报错。
  if (Array.isArray(a.pixels) && typeof height === "number" && Number.isInteger(height) && typeof width === "number" && Number.isInteger(width)) {
    const isClear = (str: string) => /^[. ]*$/.test(str);
    let rows: unknown[] = [...a.pixels];
    let fixedRows = 0;
    rows = rows.map((r) => {
      if (typeof r !== "string") return r;
      if (r.length > width && isClear(r.slice(width))) { fixedRows++; return r.slice(0, width); }
      if (r.length < width && r.length >= width - 2) { fixedRows++; return r + ".".repeat(width - r.length); }
      return r;
    });
    while (rows.length > height && typeof rows[rows.length - 1] === "string" && isClear(rows[rows.length - 1] as string)) rows.pop();
    if (rows.length < height && rows.length >= height - 2) {
      while (rows.length < height) rows.push(".".repeat(width));
      fixedRows++;
    }
    if (fixedRows > 0) {
      diags.push({ severity: "warning", file, message: `asset.pixels 有 ${fixedRows} 处行宽/行数与 ${width}×${height} 相差 1~2 个透明像素，已按透明边距自动对齐（建议用 createPixelCanvas(${width}, ${height}) 绘制）` });
    }
    a.pixels = rows as string[];
  }

  if (!Array.isArray(a.pixels)) {
    err("asset.pixels 必须是字符串数组");
  } else if (typeof height === "number" && Number.isInteger(height) && typeof width === "number" && Number.isInteger(width)) {
    if (a.pixels.length !== height) {
      err(`asset.pixels 行数必须等于 height (${height})，当前为 ${a.pixels.length}`);
    } else {
      let unknownLogged = 0;
      for (let y = 0; y < height; y++) {
        const row: unknown = a.pixels[y];
        if (typeof row !== "string" || row.length !== width) {
          const preview = typeof row === "string" ? ` "${row}"` : "";
          err(`asset.pixels[${y}] 长度必须等于 width (${width})，当前为 ${typeof row === "string" ? row.length : typeof row}${preview}（可用 createPixelCanvas(${width}, ${height}) 避免数错字符）`);
          continue;
        }
        for (let x = 0; x < width; x++) {
          const ch = row[x];
          if (ch === "." || ch === " " || cleanPalette[ch] !== undefined) continue;
          if (unknownLogged < 8) {
            err(`asset.pixels[${y}][${x}] 使用了未在 palette 中声明的字符 '${ch}'`);
          }
          unknownLogged++;
        }
      }
    }
  }

  let w: number | undefined;
  let h: number | undefined;
  let overhang: number | undefined;
  let collision: string[] | undefined;

  if (a.kind === "prefab" && typeof width === "number" && typeof height === "number") {
    w = a.w !== undefined ? a.w : Math.max(1, Math.round(width / 16));
    h = a.h !== undefined ? a.h : Math.max(1, Math.min(Math.round(height / 16), 3));
    if (!Number.isInteger(w) || w < 1 || w > CHUNK_SIZE) {
      err(`prefab asset.w 必须是 1..${CHUNK_SIZE} 的整数（当前为 ${String(w)}）`);
    }
    if (!Number.isInteger(h) || h < 1 || h > CHUNK_SIZE) {
      err(`prefab asset.h 必须是 1..${CHUNK_SIZE} 的整数（当前为 ${String(h)}）`);
    }
    overhang = a.overhang !== undefined ? a.overhang : Math.max(0, Math.ceil(height / 16) - (Number.isInteger(h) ? h : 1));
    if (!Number.isInteger(overhang) || overhang < 0) {
      err(`prefab asset.overhang 必须是非负整数（当前为 ${String(overhang)}）`);
    }
    if (a.collision === undefined) {
      if (Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1) {
        collision = Array.from({ length: h }, () => "X".repeat(w!));
      }
    } else if (!Array.isArray(a.collision) || a.collision.length !== h) {
      err(`prefab asset.collision 行数必须等于 h (${String(h)})`);
    } else {
      for (let ry = 0; ry < a.collision.length; ry++) {
        const crow = a.collision[ry];
        if (typeof crow !== "string" || crow.length !== w) {
          err(`prefab asset.collision[${ry}] 长度必须等于 w (${String(w)})`);
        }
      }
      collision = a.collision;
    }
  }

  if (diags.length) return { data: null, diagnostics: diags };
  return {
    data: {
      id: a.id!,
      kind: a.kind!,
      name: a.name!,
      width: width!,
      height: height!,
      palette: cleanPalette,
      pixels: a.pixels!,
      ...(a.kind === "prefab" ? { w, h, overhang, collision } : {}),
      origin: a.origin ?? origin,
    },
    diagnostics: diags,
  };
}

const VALID_DANMAKU_PATTERNS = new Set<DanmakuPatternType>([
  "ring", "spiral", "aimed", "fan", "laser", "curve_laser",
  "rain", "burst", "freeze", "flower", "polygon", "cross",
  "orbit_satellites", "homing_orb",
]);

const VALID_BOSS_TIERS = new Set<BossTier>(["minor", "stage", "major", "final"]);

const ADVANCED_PATTERN_TYPES = new Set<DanmakuPatternType>([
  "curve_laser", "flower", "polygon", "cross", "orbit_satellites", "homing_orb",
]);

function hasAdvancedDanmakuModifier(pat: DanmakuPatternDef): boolean {
  if (ADVANCED_PATTERN_TYPES.has(pat.type)) return true;
  if (typeof pat.angularVelocity === "number" && Math.abs(pat.angularVelocity) > 0.01) return true;
  if (typeof pat.accel === "number" && Math.abs(pat.accel) > 1) return true;
  if (typeof pat.bounceCount === "number" && pat.bounceCount >= 1) return true;
  if (pat.split && typeof pat.split === "object") return true;
  if (pat.speedChange && typeof pat.speedChange === "object") return true;
  if (pat.angleChange && typeof pat.angleChange === "object") return true;
  if (typeof pat.burstCount === "number" && pat.burstCount >= 2) return true;
  if (pat.doubleHelix || pat.alternateDir) return true;
  if (typeof pat.laserSweepRate === "number" && Math.abs(pat.laserSweepRate) > 0.01) return true;
  if (typeof pat.wobbleAmp === "number" && Math.abs(pat.wobbleAmp) > 0.01) return true;
  if (pat.origin && pat.origin !== "boss") return true;
  return false;
}

export function validateEncounter(
  file: string,
  src: unknown,
  origin: "agent" | "seed" = "agent",
): { data: EncounterDef | null; diagnostics: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const err = (message: string) => diags.push({ severity: "error", file, message });
  const warn = (message: string) => diags.push({ severity: "warning", file, message });
  if (!src || typeof src !== "object") {
    err("export default 必须是 defineEncounter({...}) 返回的对象");
    return { data: null, diagnostics: diags };
  }
  const e = src as Partial<EncounterDef>;
  if (!e.id || typeof e.id !== "string") {
    err("encounter 必须包含字符串 id");
  }
  if (!e.bossName || typeof e.bossName !== "string") {
    err("encounter 必须包含字符串 bossName");
  }
  if (!e.victoryFlag || typeof e.victoryFlag !== "string") {
    err("encounter 必须包含字符串 victoryFlag（胜利后设置的标记）");
  }

  let bossTier: BossTier = "minor";
  if (e.bossTier !== undefined) {
    if (typeof e.bossTier !== "string" || !VALID_BOSS_TIERS.has(e.bossTier as BossTier)) {
      err(`encounter.bossTier="${String(e.bossTier)}" 无效（必须为 "minor" | "stage" | "major" | "final"）`);
    } else {
      bossTier = e.bossTier as BossTier;
    }
  }
  const minSpellCards = MIN_SPELL_CARDS_BY_TIER[bossTier];

  const normalizedPhases: SpellCardPhaseDef[] = [];
  const seenSpellNames = new Set<string>();
  const spellPatternTypes = new Set<DanmakuPatternType>();
  let spellCardCount = 0;
  let complexSpellCardCount = 0;

  if (!Array.isArray(e.phases) || e.phases.length === 0) {
    err(`encounter.phases 必须是非空数组（bossTier="${bossTier}" 至少需要 ${minSpellCards} 张符卡，可穿插非符阶段）`);
  } else {
    for (let i = 0; i < e.phases.length; i++) {
      const ph = e.phases[i];
      if (!ph || typeof ph !== "object") {
        err(`encounter.phases[${i}] 必须是对象`);
        continue;
      }
      const isSpell = Boolean(ph.isSpellCard);
      const isSurvival = Boolean(ph.survival);
      const hp = typeof ph.hp === "number" && Number.isFinite(ph.hp) && ph.hp > 0 ? Math.round(ph.hp) : 0;
      if (hp <= 0) {
        err(`encounter.phases[${i}].hp 必须是正数`);
      } else if (isSpell && !isSurvival && hp < 380) {
        err(`encounter.phases[${i}] 为符卡阶段，hp=${hp} 过低（非耐久符卡至少 380 HP，建议 520–850 HP）`);
      } else if (!isSpell && hp < 320) {
        err(`encounter.phases[${i}] 为非符阶段，hp=${hp} 过低（至少 320 HP，建议 420–600 HP）`);
      }

      const rawDuration = typeof ph.durationSec === "number" && Number.isFinite(ph.durationSec) ? ph.durationSec : 0;
      if (isSpell && rawDuration < 25) {
        err(`encounter.phases[${i}] 为符卡阶段，durationSec=${rawDuration} 过短（每张符卡至少 25 秒，建议 35–55 秒）`);
      } else if (!isSpell && rawDuration > 0 && rawDuration < 18) {
        err(`encounter.phases[${i}] 为非符阶段，durationSec=${rawDuration} 过短（至少 18 秒，建议 25–35 秒）`);
      }
      const durationSec = rawDuration > 0 ? rawDuration : isSpell ? 40 : 28;

      if (isSpell) {
        spellCardCount += 1;
        const trimmedName = typeof ph.name === "string" ? ph.name.trim() : "";
        if (!trimmedName) {
          err(`encounter.phases[${i}] 为符卡（isSpellCard: true），必须提供非空符卡名 name（例如 暗符「...」）`);
        } else if (seenSpellNames.has(trimmedName)) {
          err(`encounter.phases[${i}] 符卡名「${trimmedName}」重复，请为每张符卡设计独特的符卡名与弹幕主题`);
        } else {
          seenSpellNames.add(trimmedName);
        }
      }

      const patterns: DanmakuPatternDef[] = [];
      let phaseHasAdvanced = Boolean(ph.satellites);
      if (!Array.isArray(ph.patterns) || ph.patterns.length === 0) {
        err(`encounter.phases[${i}] 必须包含非空 patterns 数组（至少 1 个弹幕原语）`);
      } else {
        for (let pi = 0; pi < ph.patterns.length; pi++) {
          const pat = ph.patterns[pi];
          if (!pat || typeof pat !== "object" || typeof pat.type !== "string") {
            err(`encounter.phases[${i}].patterns[${pi}] 必须包含 type`);
            continue;
          }
          if (!VALID_DANMAKU_PATTERNS.has(pat.type as DanmakuPatternType)) {
            warn(`encounter.phases[${i}].patterns[${pi}].type="${pat.type}" 非内置原语（支持：${[...VALID_DANMAKU_PATTERNS].join(", ")}），将回退为 "ring"`);
          }
          if (pat.split !== undefined) {
            const sp = pat.split;
            if (!sp || typeof sp !== "object" || typeof sp.atSec !== "number" || sp.atSec <= 0 || typeof sp.count !== "number" || sp.count < 2) {
              err(`encounter.phases[${i}].patterns[${pi}].split 格式无效（需提供 atSec > 0 且 count >= 2）`);
              continue;
            }
          }
          const resolvedType: DanmakuPatternType = VALID_DANMAKU_PATTERNS.has(pat.type as DanmakuPatternType)
            ? (pat.type as DanmakuPatternType)
            : "ring";
          const normalizedPat: DanmakuPatternDef = { ...pat, type: resolvedType };
          patterns.push(normalizedPat);
          if (isSpell) {
            spellPatternTypes.add(resolvedType);
            if (hasAdvancedDanmakuModifier(normalizedPat)) phaseHasAdvanced = true;
          }
        }
      }

      if (isSpell && (patterns.length >= 2 || phaseHasAdvanced)) {
        complexSpellCardCount += 1;
      }

      normalizedPhases.push({
        ...(typeof ph.name === "string" && ph.name.trim() ? { name: ph.name.trim() } : {}),
        isSpellCard: isSpell,
        ...(isSurvival ? { survival: true } : {}),
        hp: hp > 0 ? hp : isSpell ? 580 : 440,
        durationSec,
        patterns,
        ...(ph.satellites ? { satellites: ph.satellites } : {}),
        ...(ph.moveStyle ? { moveStyle: ph.moveStyle } : {}),
        ...(Array.isArray(ph.waypoints) && ph.waypoints.length > 0 ? { waypoints: ph.waypoints } : {}),
        ...(typeof ph.enrageBelowHpRatio === "number" ? { enrageBelowHpRatio: ph.enrageBelowHpRatio } : {}),
        ...(typeof ph.enrageRateMultiplier === "number" ? { enrageRateMultiplier: ph.enrageRateMultiplier } : {}),
        ...(typeof ph.flavorText === "string" && ph.flavorText.trim() ? { flavorText: ph.flavorText.trim() } : {}),
      });
    }

    if (spellCardCount < minSpellCards) {
      err(
        `Boss 符卡数量不足：当前仅包含 ${spellCardCount} 张符卡（isSpellCard: true），而 bossTier="${bossTier}" 硬要求至少 ${minSpellCards} 张符卡（等级标准：minor>=4、stage>=5、major>=6、final>=8；可在符卡之间穿插非符阶段 isSpellCard: false）。请补全足够丰富且有递增节奏的多张符卡！`,
      );
    } else {
      if (spellPatternTypes.size < 2) {
        err(
          `弹幕编排过于单一：${spellCardCount} 张符卡全部只使用了 1 种弹幕原语（${[...spellPatternTypes].join(", ") || "无"}）。请综合运用多种弹幕原语与组合（如 ring/spiral/aimed/fan/laser/curve_laser/flower/polygon/cross/freeze/rain/burst/orbit_satellites/homing_orb，以及曲线角速度、加减速、弹射、分裂、使魔等）。`,
        );
      }
      const minComplexSpells = Math.ceil(spellCardCount / 2);
      if (complexSpellCardCount < minComplexSpells) {
        err(
          `符卡复杂度不足：${spellCardCount} 张符卡中仅 ${complexSpellCardCount} 张具备多层弹幕或进阶曲线/分裂/弹射/使魔机制（至少需要 ${minComplexSpells} 张符卡叠加 >=2 个 patterns 或使用 curve_laser / flower / polygon / satellites / split / bounceCount / angularVelocity / accel / burstCount 等组合能力）。`,
        );
      }
    }
  }
  if (diags.some((d) => d.severity === "error")) {
    return { data: null, diagnostics: diags };
  }
  return {
    data: {
      id: e.id!,
      bossName: e.bossName!,
      ...(e.bossTitle ? { bossTitle: e.bossTitle } : {}),
      bossTier,
      ...(e.bossAppearance ? { bossAppearance: e.bossAppearance } : {}),
      ...(e.arenaTheme ? { arenaTheme: e.arenaTheme } : {}),
      phases: normalizedPhases,
      victoryFlag: e.victoryFlag!,
      ...(Array.isArray(e.victoryItems) ? { victoryItems: e.victoryItems } : {}),
      ...(Array.isArray(e.victoryClues) ? { victoryClues: e.victoryClues } : {}),
      ...(e.onVictoryBanner ? { onVictoryBanner: e.onVictoryBanner } : {}),
      origin: e.origin ?? origin,
    },
    diagnostics: diags,
  };
}


/* ───────── 可执行机制补丁与自定义 UI 树校验/安全清洗（前后端共用） ───────── */

function clampNum(v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.max(min, Math.min(max, v));
}

export function clampCombatRuleModifiers(raw: unknown): CombatRuleModifiers | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: CombatRuleModifiers = {};
  const dmg = clampNum(r.playerDamageMultiplier, 0.25, 4.0);
  if (dmg !== undefined) out.playerDamageMultiplier = dmg;
  const spd = clampNum(r.playerSpeedMultiplier, 0.4, 2.5);
  if (spd !== undefined) out.playerSpeedMultiplier = spd;
  const def = clampNum(r.playerDefenseMultiplier, 0.25, 3.0);
  if (def !== undefined) out.playerDefenseMultiplier = def;
  const spr = clampNum(r.spiritRegenMultiplier, 0.2, 4.0);
  if (spr !== undefined) out.spiritRegenMultiplier = spr;
  const dodge = clampNum(r.dodgeCooldownMultiplier, 0.3, 3.0);
  if (dodge !== undefined) out.dodgeCooldownMultiplier = dodge;
  const bul = clampNum(r.enemyBulletSpeedMultiplier, 0.3, 2.5);
  if (bul !== undefined) out.enemyBulletSpeedMultiplier = bul;
  if (typeof r.label === "string" && r.label.trim()) {
    out.label = r.label.trim().slice(0, 60);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeMechanicPatch(raw: unknown): MechanicPatchResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const patch: MechanicPatchResult = {};
  if (typeof r.ok === "boolean") patch.ok = r.ok;
  if (r.state && typeof r.state === "object" && !Array.isArray(r.state)) {
    const cleanState: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(r.state as Record<string, unknown>)) {
      if (count >= 100) break;
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      cleanState[k] = v;
      count++;
    }
    patch.state = cleanState;
  }
  if (r.gaugeDelta && typeof r.gaugeDelta === "object" && !Array.isArray(r.gaugeDelta)) {
    const gd: Record<string, number> = {};
    for (const [k, v] of Object.entries(r.gaugeDelta as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) gd[k] = v;
    }
    if (Object.keys(gd).length > 0) patch.gaugeDelta = gd;
  }
  if (r.gaugeSet && typeof r.gaugeSet === "object" && !Array.isArray(r.gaugeSet)) {
    const gs: Record<string, number> = {};
    for (const [k, v] of Object.entries(r.gaugeSet as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) gs[k] = v;
    }
    if (Object.keys(gs).length > 0) patch.gaugeSet = gs;
  }
  if (r.flags && typeof r.flags === "object" && !Array.isArray(r.flags)) {
    const fl: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(r.flags as Record<string, unknown>)) {
      if (typeof k === "string" && k.trim()) fl[k] = Boolean(v);
    }
    if (Object.keys(fl).length > 0) patch.flags = fl;
  }
  if (Array.isArray(r.giveItems)) {
    const items = r.giveItems.filter(
      (it): it is ItemDef =>
        Boolean(it && typeof it === "object" && typeof (it as ItemDef).id === "string" && typeof (it as ItemDef).name === "string"),
    );
    if (items.length > 0) patch.giveItems = items.slice(0, 16);
  }
  if (Array.isArray(r.consumeItemIds)) {
    const ids = r.consumeItemIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (ids.length > 0) patch.consumeItemIds = ids.slice(0, 16);
  }
  if (Array.isArray(r.addClues)) {
    const clues = r.addClues.filter(
      (cl): cl is ClueDef =>
        Boolean(cl && typeof cl === "object" && typeof (cl as ClueDef).id === "string" && typeof (cl as ClueDef).title === "string"),
    );
    if (clues.length > 0) patch.addClues = clues.slice(0, 16);
  }
  if (Array.isArray(r.effects)) {
    const effects = r.effects.filter(
      (ef): ef is WorldEffect => Boolean(ef && typeof ef === "object" && typeof (ef as { type?: unknown }).type === "string"),
    );
    if (effects.length > 0) patch.effects = effects.slice(0, 24);
  }
  const mods = clampCombatRuleModifiers(r.combatModifiers);
  if (mods) patch.combatModifiers = mods;
  if (typeof r.logMessage === "string" && r.logMessage.trim()) {
    patch.logMessage = r.logMessage.slice(0, 400);
  }
  if (typeof r.banner === "string" && r.banner.trim()) {
    patch.banner = r.banner.slice(0, 240);
  }
  if (typeof r.error === "string" && r.error.trim()) {
    patch.error = r.error.slice(0, 400);
  }
  return patch;
}

const SAFE_UI_STYLE_KEYS = new Set<string>([
  "display", "flex", "flexDirection", "flexWrap", "alignItems", "justifyContent", "gap",
  "gridTemplateColumns", "width", "minWidth", "maxWidth", "height", "minHeight", "maxHeight",
  "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "margin", "marginTop", "marginRight", "marginBottom", "marginLeft",
  "background", "backgroundColor", "color", "border", "borderTop", "borderRight", "borderBottom", "borderLeft",
  "borderRadius", "boxShadow", "fontSize", "fontWeight", "fontFamily", "lineHeight", "letterSpacing",
  "textAlign", "whiteSpace", "overflow", "overflowX", "overflowY", "opacity", "cursor",
  "position", "top", "right", "bottom", "left", "zIndex",
]);

const UNSAFE_CSS_VALUE_RE = /url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|<script/i;

export function sanitizeAgentUIStyle(raw: unknown): AgentUIStyle | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: AgentUIStyle = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!SAFE_UI_STYLE_KEYS.has(k)) continue;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) continue;
      if (k === "zIndex") {
        out[k] = Math.max(0, Math.min(40, Math.round(v)));
      } else {
        out[k] = v;
      }
    } else if (typeof v === "string") {
      const trimmed = v.trim();
      if (!trimmed || trimmed.length > 200 || UNSAFE_CSS_VALUE_RE.test(trimmed)) continue;
      if (k === "position") {
        const low = trimmed.toLowerCase();
        if (low !== "relative" && low !== "absolute" && low !== "static") continue;
        out[k] = low;
      } else if (k === "zIndex") {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) out[k] = Math.max(0, Math.min(40, Math.round(parsed)));
      } else {
        out[k] = trimmed;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const VALID_CANVAS_OPS = new Set<AgentCanvasOp["op"]>([
  "clear", "rect", "circle", "line", "polygon", "text", "pixelGrid",
]);

const VALID_SECTION_KINDS = new Set<UIPanelSection["kind"]>([
  "banner", "gauges", "inventory", "clues", "quest_radar", "mechanic_actions", "lore_cards",
]);

function sanitizeCanvasOp(raw: unknown): AgentCanvasOp | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.op !== "string" || !VALID_CANVAS_OPS.has(r.op as AgentCanvasOp["op"])) return null;
  switch (r.op) {
    case "clear":
      return { op: "clear", ...(typeof r.color === "string" ? { color: r.color.slice(0, 40) } : {}) };
    case "rect":
      if (typeof r.x !== "number" || typeof r.y !== "number" || typeof r.w !== "number" || typeof r.h !== "number") return null;
      return {
        op: "rect", x: r.x, y: r.y, w: r.w, h: r.h,
        ...(typeof r.fill === "string" ? { fill: r.fill.slice(0, 40) } : {}),
        ...(typeof r.stroke === "string" ? { stroke: r.stroke.slice(0, 40) } : {}),
        ...(typeof r.lineWidth === "number" && Number.isFinite(r.lineWidth) ? { lineWidth: Math.max(0.5, Math.min(20, r.lineWidth)) } : {}),
      };
    case "circle":
      if (typeof r.x !== "number" || typeof r.y !== "number" || typeof r.r !== "number") return null;
      return {
        op: "circle", x: r.x, y: r.y, r: Math.max(0, r.r),
        ...(typeof r.fill === "string" ? { fill: r.fill.slice(0, 40) } : {}),
        ...(typeof r.stroke === "string" ? { stroke: r.stroke.slice(0, 40) } : {}),
        ...(typeof r.lineWidth === "number" && Number.isFinite(r.lineWidth) ? { lineWidth: Math.max(0.5, Math.min(20, r.lineWidth)) } : {}),
      };
    case "line":
      if (typeof r.x1 !== "number" || typeof r.y1 !== "number" || typeof r.x2 !== "number" || typeof r.y2 !== "number" || typeof r.stroke !== "string") return null;
      return {
        op: "line", x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2, stroke: r.stroke.slice(0, 40),
        ...(typeof r.lineWidth === "number" && Number.isFinite(r.lineWidth) ? { lineWidth: Math.max(0.5, Math.min(20, r.lineWidth)) } : {}),
      };
    case "polygon": {
      if (!Array.isArray(r.points) || r.points.length < 2) return null;
      const pts: [number, number][] = [];
      for (const pt of r.points.slice(0, 128)) {
        if (Array.isArray(pt) && typeof pt[0] === "number" && typeof pt[1] === "number") {
          pts.push([pt[0], pt[1]]);
        }
      }
      if (pts.length < 2) return null;
      return {
        op: "polygon", points: pts,
        ...(typeof r.fill === "string" ? { fill: r.fill.slice(0, 40) } : {}),
        ...(typeof r.stroke === "string" ? { stroke: r.stroke.slice(0, 40) } : {}),
        ...(typeof r.lineWidth === "number" && Number.isFinite(r.lineWidth) ? { lineWidth: Math.max(0.5, Math.min(20, r.lineWidth)) } : {}),
      };
    }
    case "text":
      if (typeof r.x !== "number" || typeof r.y !== "number" || typeof r.text !== "string") return null;
      return {
        op: "text", x: r.x, y: r.y, text: r.text.slice(0, 200),
        ...(typeof r.color === "string" ? { color: r.color.slice(0, 40) } : {}),
        ...(typeof r.font === "string" ? { font: r.font.slice(0, 60) } : {}),
        ...(r.align === "left" || r.align === "center" || r.align === "right" ? { align: r.align } : {}),
      };
    case "pixelGrid": {
      if (typeof r.x !== "number" || typeof r.y !== "number" || !r.palette || typeof r.palette !== "object" || !Array.isArray(r.pixels)) return null;
      const palette: Record<string, string> = {};
      for (const [k, v] of Object.entries(r.palette as Record<string, unknown>)) {
        if (k.length === 1 && typeof v === "string") palette[k] = v.slice(0, 40);
      }
      const pixels = r.pixels.filter((row): row is string => typeof row === "string").slice(0, 128).map((row) => row.slice(0, 128));
      return {
        op: "pixelGrid", x: r.x, y: r.y, palette, pixels,
        ...(typeof r.pixelSize === "number" && Number.isFinite(r.pixelSize) ? { pixelSize: Math.max(1, Math.min(32, r.pixelSize)) } : {}),
      };
    }
    default:
      return null;
  }
}

export function validateAgentUINode(
  raw: unknown,
  opts?: { maxDepth?: number; maxNodes?: number },
): { node: AgentUINode | null; errors: string[] } {
  const maxDepth = opts?.maxDepth ?? 24;
  const maxNodes = opts?.maxNodes ?? 400;
  const errors: string[] = [];
  let count = 0;

  const walk = (val: unknown, depth: number): AgentUINode | null => {
    if (depth > maxDepth) {
      errors.push(`AgentUINode 嵌套深度超过上限 (${maxDepth})`);
      return null;
    }
    if (count >= maxNodes) {
      errors.push(`AgentUINode 节点总数超过上限 (${maxNodes})`);
      return null;
    }
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      errors.push("AgentUINode 必须是包含 type 字段的对象");
      return null;
    }
    count++;
    const r = val as Record<string, unknown>;
    const style = sanitizeAgentUIStyle(r.style);
    const walkChildren = (arr: unknown): AgentUINode[] | undefined => {
      if (!Array.isArray(arr)) return undefined;
      const out: AgentUINode[] = [];
      for (const item of arr) {
        if (count >= maxNodes) break;
        const child = walk(item, depth + 1);
        if (child) out.push(child);
      }
      return out;
    };

    switch (r.type) {
      case "box":
        return { type: "box", ...(style ? { style } : {}), ...(Array.isArray(r.children) ? { children: walkChildren(r.children) } : {}) };
      case "row":
        return {
          type: "row",
          ...(typeof r.gap === "number" && Number.isFinite(r.gap) ? { gap: Math.max(0, Math.min(64, r.gap)) } : {}),
          ...(r.align === "start" || r.align === "center" || r.align === "end" || r.align === "stretch" ? { align: r.align } : {}),
          ...(r.justify === "start" || r.justify === "center" || r.justify === "end" || r.justify === "between" ? { justify: r.justify } : {}),
          ...(typeof r.wrap === "boolean" ? { wrap: r.wrap } : {}),
          ...(style ? { style } : {}),
          ...(Array.isArray(r.children) ? { children: walkChildren(r.children) } : {}),
        };
      case "col":
        return {
          type: "col",
          ...(typeof r.gap === "number" && Number.isFinite(r.gap) ? { gap: Math.max(0, Math.min(64, r.gap)) } : {}),
          ...(r.align === "start" || r.align === "center" || r.align === "end" || r.align === "stretch" ? { align: r.align } : {}),
          ...(style ? { style } : {}),
          ...(Array.isArray(r.children) ? { children: walkChildren(r.children) } : {}),
        };
      case "grid":
        return {
          type: "grid",
          ...(typeof r.columns === "number" && Number.isFinite(r.columns) ? { columns: Math.max(1, Math.min(12, Math.round(r.columns))) } : {}),
          ...(typeof r.gap === "number" && Number.isFinite(r.gap) ? { gap: Math.max(0, Math.min(64, r.gap)) } : {}),
          ...(style ? { style } : {}),
          ...(Array.isArray(r.children) ? { children: walkChildren(r.children) } : {}),
        };
      case "text": {
        const text = typeof r.text === "string" ? r.text : (typeof r.text === "number" ? String(r.text) : null);
        if (text === null) {
          errors.push("text 节点缺少 text 字符串");
          return null;
        }
        return {
          type: "text",
          text: text.slice(0, 2000),
          ...(r.tone === "default" || r.tone === "muted" || r.tone === "accent" || r.tone === "warn" || r.tone === "danger" || r.tone === "ok" ? { tone: r.tone } : {}),
          ...(r.size === "xs" || r.size === "sm" || r.size === "md" || r.size === "lg" ? { size: r.size } : {}),
          ...(typeof r.bold === "boolean" ? { bold: r.bold } : {}),
          ...(style ? { style } : {}),
        };
      }
      case "badge":
        if (typeof r.label !== "string") {
          errors.push("badge 节点缺少 label 字符串");
          return null;
        }
        return {
          type: "badge",
          label: r.label.slice(0, 120),
          ...(typeof r.color === "string" ? { color: r.color.slice(0, 40) } : {}),
          ...(typeof r.bg === "string" ? { bg: r.bg.slice(0, 40) } : {}),
          ...(style ? { style } : {}),
        };
      case "progress":
        if (typeof r.value !== "number" || !Number.isFinite(r.value)) {
          errors.push("progress 节点缺少数值 value");
          return null;
        }
        return {
          type: "progress",
          value: r.value,
          ...(typeof r.max === "number" && Number.isFinite(r.max) && r.max > 0 ? { max: r.max } : {}),
          ...(typeof r.label === "string" ? { label: r.label.slice(0, 120) } : {}),
          ...(typeof r.color === "string" ? { color: r.color.slice(0, 40) } : {}),
          ...(typeof r.showValue === "boolean" ? { showValue: r.showValue } : {}),
          ...(style ? { style } : {}),
        };
      case "divider":
        return { type: "divider", ...(style ? { style } : {}) };
      case "section": {
        const sec = r.section as UIPanelSection | undefined;
        if (!sec || typeof sec !== "object" || !VALID_SECTION_KINDS.has(sec.kind)) {
          errors.push("section 节点缺少合法的 section.kind");
          return null;
        }
        return { type: "section", section: sec };
      }
      case "button":
        if (typeof r.label !== "string" || typeof r.action !== "string" || !r.action.trim()) {
          errors.push("button 节点必须包含 label 与 action 字符串");
          return null;
        }
        return {
          type: "button",
          label: r.label.slice(0, 120),
          action: r.action.slice(0, 80),
          ...(r.payload && typeof r.payload === "object" && !Array.isArray(r.payload) ? { payload: r.payload as Record<string, unknown> } : {}),
          ...(typeof r.disabled === "boolean" ? { disabled: r.disabled } : {}),
          ...(r.variant === "primary" || r.variant === "secondary" || r.variant === "danger" || r.variant === "ghost" ? { variant: r.variant } : {}),
          ...(style ? { style } : {}),
        };
      case "input":
        if (typeof r.id !== "string" || typeof r.submitAction !== "string" || !r.submitAction.trim()) {
          errors.push("input 节点必须包含 id 与 submitAction 字符串");
          return null;
        }
        return {
          type: "input",
          id: r.id.slice(0, 80),
          ...(typeof r.placeholder === "string" ? { placeholder: r.placeholder.slice(0, 120) } : {}),
          ...(typeof r.value === "string" ? { value: r.value.slice(0, 400) } : {}),
          submitAction: r.submitAction.slice(0, 80),
          ...(typeof r.submitLabel === "string" ? { submitLabel: r.submitLabel.slice(0, 40) } : {}),
          ...(style ? { style } : {}),
        };
      case "tabs": {
        if (typeof r.activeTab !== "string" || typeof r.onChangeAction !== "string" || !Array.isArray(r.tabs)) {
          errors.push("tabs 节点必须包含 activeTab、onChangeAction 与 tabs 数组");
          return null;
        }
        const tabs = r.tabs
          .filter((t): t is { id: string; label: string } => Boolean(t && typeof t === "object" && typeof (t as { id?: unknown }).id === "string" && typeof (t as { label?: unknown }).label === "string"))
          .slice(0, 20)
          .map((t) => ({ id: t.id.slice(0, 60), label: t.label.slice(0, 60) }));
        return {
          type: "tabs",
          activeTab: r.activeTab.slice(0, 60),
          tabs,
          onChangeAction: r.onChangeAction.slice(0, 80),
          ...(style ? { style } : {}),
        };
      }
      case "canvas": {
        if (typeof r.width !== "number" || typeof r.height !== "number" || !Array.isArray(r.ops)) {
          errors.push("canvas 节点必须包含 width、height 与 ops 数组");
          return null;
        }
        const width = Math.max(1, Math.min(640, Math.round(r.width)));
        const height = Math.max(1, Math.min(480, Math.round(r.height)));
        const ops: AgentCanvasOp[] = [];
        for (const item of r.ops.slice(0, 500)) {
          const op = sanitizeCanvasOp(item);
          if (op) ops.push(op);
        }
        return {
          type: "canvas",
          width,
          height,
          ops,
          ...(typeof r.onClickAction === "string" && r.onClickAction.trim() ? { onClickAction: r.onClickAction.slice(0, 80) } : {}),
          ...(style ? { style } : {}),
        };
      }
      default:
        errors.push(`未知的 AgentUINode 类型 "${String(r.type)}"`);
        return null;
    }
  };

  const node = walk(raw, 0);
  return { node, errors };
}
