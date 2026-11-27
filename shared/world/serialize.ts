/**
 * 把编译好的 ChunkData / MechanicDef / UIPanelDef 反向序列化成格式优雅的 .ts 源码，
 * 用于在世界仓库中落盘完整、可检视、可回滚的源码（包括实体、对话、机制与 UI 面板定义）。
 */

import { TILE_BY_ID } from "../catalog/tiles";
import { CHUNK_SIZE, ChunkData, CustomAssetDef, EncounterDef, MechanicDef, UIPanelDef } from "./types";

export function chunkDataToSourceTS(chunk: ChunkData): string {
  const groundRows: string[] = [];
  const overlayRows: string[] = [];
  for (let y = 0; y < CHUNK_SIZE; y++) {
    let gr = "", or = "";
    for (let x = 0; x < CHUNK_SIZE; x++) {
      const idx = y * CHUNK_SIZE + x;
      gr += TILE_BY_ID[chunk.ground[idx]]?.char ?? ",";
      const ov = chunk.overlay[idx];
      or += ov ? (TILE_BY_ID[ov]?.char ?? ".") : ".";
    }
    groundRows.push(gr);
    overlayRows.push(or);
  }
  const structs = chunk.structures.map((s) => `    { prefab: "${s.prefab}", at: [${s.x}, ${s.y}] },`).join("\n");
  const entitiesJson = JSON.stringify(chunk.entities ?? [], null, 2)
    .split("\n")
    .map((line, idx) => (idx === 0 ? line : `  ${line}`))
    .join("\n");

  return `import { defineChunk } from "../../sdk";

export default defineChunk({
  biome: "${chunk.biome}",
  title: ${JSON.stringify(chunk.title ?? "")},
  ground: [
${groundRows.map((r) => `    ${JSON.stringify(r)},`).join("\n")}
  ],
  overlay: [
${overlayRows.map((r) => `    ${JSON.stringify(r)},`).join("\n")}
  ],
  structures: [
${structs}
  ],
  entities: ${entitiesJson},
  notes: ${JSON.stringify(chunk.notes ?? "")},
});
`;
}

export function mechanicToSourceTS(mech: MechanicDef): string {
  return `import { defineMechanic } from "../../sdk";

export default defineMechanic(${JSON.stringify(mech, null, 2)});
`;
}

export function uiPanelToSourceTS(panel: UIPanelDef): string {
  return `import { defineUI } from "../sdk";

export default defineUI(${JSON.stringify(panel, null, 2)});
`;
}

export function customAssetToSourceTS(asset: CustomAssetDef): string {
  const { origin: _origin, ...rest } = asset;
  return `import { defineAsset } from "../sdk";

export default defineAsset(${JSON.stringify(rest, null, 2)});
`;
}

export function encounterToSourceTS(encounter: EncounterDef): string {
  const { origin: _origin, ...rest } = encounter;
  return `import { defineEncounter } from "../sdk";

export default defineEncounter(${JSON.stringify(rest, null, 2)});
`;
}
