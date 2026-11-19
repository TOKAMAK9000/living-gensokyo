/**
 * 幻想乡像素美术资源锻造器入口（`npm run forge`）
 *
 * 读取 shared/catalog/tiles.ts 与 shared/catalog/prefabs.ts 语义契约，
 * 100% 确定性地生成：
 * - public/assets/atlas.png
 * - public/assets/chars/reimu.png
 * - public/assets/chars/marisa.png
 * - public/assets/ui/icons.png
 * - public/assets/manifest.json
 * - public/assets/preview.png
 * - public/assets/preview_scene.png
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { PREFABS } from "../../shared/catalog/prefabs";
import { TILES } from "../../shared/catalog/tiles";
import { PixelCanvas } from "./canvas";
import { generateAllPrefabs } from "./prefabs";
import { buildContactSheet, buildPreviewScene } from "./preview";
import { DIRECTIONS, generateCharacterSheet, generateIconsSheet, ICON_NAMES } from "./sprites";
import { generateAllTiles } from "./tiles";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AssetManifest {
  version: number;
  tileSize: number;
  atlas: string;
  tiles: Record<string, { variants: Array<{ frames: Rect[] }> }>;
  prefabs: Record<string, Rect>;
  sprites: Record<
    string,
    {
      image: string;
      frameW: number;
      frameH: number;
      directions: readonly string[];
      framesPerDir: number;
    }
  >;
  icons: {
    image: string;
    size: number;
    names: readonly string[];
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "../..");
const ASSETS_DIR = path.join(ROOT_DIR, "public/assets");

function main(): void {
  const startTime = Date.now();

  // 1. 生成全部地块与预制件并校验契约完整性
  const tilesMap = generateAllTiles();
  const prefabsMap = generateAllPrefabs();

  for (const t of TILES) {
    if (!tilesMap.has(t.id)) {
      throw new Error(`[forge] Contract violation: missing tile "${t.id}"`);
    }
  }
  for (const p of PREFABS) {
    if (!prefabsMap.has(p.id)) {
      throw new Error(`[forge] Contract violation: missing prefab "${p.id}"`);
    }
  }

  // 2. 简单行打包（Row Packing，宽 <= 1024，此处固定 512px 宽）
  const ATLAS_MAX_W = 512;
  interface PackedItem {
    canvas: PixelCanvas;
    rect: Rect;
  }
  const packedItems: PackedItem[] = [];
  const manifestTiles: AssetManifest["tiles"] = {};
  const manifestPrefabs: AssetManifest["prefabs"] = {};

  let curX = 0;
  let curY = 0;
  let rowH = 0;

  const alloc = (canvas: PixelCanvas): Rect => {
    const w = canvas.width;
    const h = canvas.height;
    if (w > ATLAS_MAX_W) {
      throw new Error(`Canvas width ${w} exceeds ATLAS_MAX_W ${ATLAS_MAX_W}`);
    }
    if (curX + w > ATLAS_MAX_W) {
      curX = 0;
      curY += rowH;
      rowH = 0;
    }
    const rect: Rect = { x: curX, y: curY, w, h };
    curX += w;
    if (h > rowH) rowH = h;
    packedItems.push({ canvas, rect });
    return rect;
  };

  // 先打包全部地块（按 TILES 顺序）
  for (const def of TILES) {
    const gen = tilesMap.get(def.id)!;
    const expectedVariants = def.variants ?? 1;
    const expectedFrames = def.frames ?? 1;
    if (gen.variants.length !== expectedVariants) {
      throw new Error(`Tile "${def.id}" variants length mismatch`);
    }
    const variantsEntry: Array<{ frames: Rect[] }> = [];
    for (const vFrames of gen.variants) {
      if (vFrames.length !== expectedFrames) {
        throw new Error(`Tile "${def.id}" frames length mismatch`);
      }
      const framesRects: Rect[] = [];
      for (const frameCanvas of vFrames) {
        framesRects.push(alloc(frameCanvas));
      }
      variantsEntry.push({ frames: framesRects });
    }
    manifestTiles[def.id] = { variants: variantsEntry };
  }

  // 换行打包全部预制件（按 PREFABS 顺序）
  if (curX > 0) {
    curX = 0;
    curY += rowH;
    rowH = 0;
  }
  for (const def of PREFABS) {
    const gen = prefabsMap.get(def.id)!;
    manifestPrefabs[def.id] = alloc(gen.canvas);
  }

  const atlasHeight = curY + rowH;
  const atlasCanvas = new PixelCanvas(ATLAS_MAX_W, atlasHeight);
  for (const item of packedItems) {
    atlasCanvas.blit(item.canvas, item.rect.x, item.rect.y, true);
  }

  // 3. 生成角色行走图与 UI 图标
  const reimuSheet = generateCharacterSheet("reimu");
  const marisaSheet = generateCharacterSheet("marisa");
  const iconsSheet = generateIconsSheet();

  // 4. 保存所有 PNG 资源
  const atlasPath = path.join(ASSETS_DIR, "atlas.png");
  const reimuPath = path.join(ASSETS_DIR, "chars/reimu.png");
  const marisaPath = path.join(ASSETS_DIR, "chars/marisa.png");
  const iconsPath = path.join(ASSETS_DIR, "ui/icons.png");
  const previewPath = path.join(ASSETS_DIR, "preview.png");
  const previewScenePath = path.join(ASSETS_DIR, "preview_scene.png");
  const manifestPath = path.join(ASSETS_DIR, "manifest.json");

  atlasCanvas.savePNG(atlasPath);
  reimuSheet.savePNG(reimuPath);
  marisaSheet.savePNG(marisaPath);
  iconsSheet.savePNG(iconsPath);

  // 5. 生成并保存 manifest.json
  const manifest: AssetManifest = {
    version: 1,
    tileSize: 16,
    atlas: "atlas.png",
    tiles: manifestTiles,
    prefabs: manifestPrefabs,
    sprites: {
      reimu: {
        image: "chars/reimu.png",
        frameW: 16,
        frameH: 24,
        directions: DIRECTIONS,
        framesPerDir: 4,
      },
      marisa: {
        image: "chars/marisa.png",
        frameW: 16,
        frameH: 24,
        directions: DIRECTIONS,
        framesPerDir: 4,
      },
    },
    icons: {
      image: "ui/icons.png",
      size: 16,
      names: ICON_NAMES,
    },
  };
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");

  // 6. 生成 3x 总览图与 3x 示例场景图
  const contactSheet = buildContactSheet(tilesMap, prefabsMap, reimuSheet, marisaSheet, iconsSheet);
  contactSheet.savePNG(previewPath);

  const previewScene = buildPreviewScene(tilesMap, prefabsMap, reimuSheet, marisaSheet);
  previewScene.savePNG(previewScenePath);

  const elapsed = Date.now() - startTime;
  console.log(
    `[forge] Generated ${TILES.length} tiles, ${PREFABS.length} prefabs, 2 character sheets, ${ICON_NAMES.length} UI icons in ${elapsed}ms.`,
  );
  console.log(`[forge] Atlas size: ${atlasCanvas.width}x${atlasCanvas.height}px -> public/assets/atlas.png`);
  console.log(`[forge] Preview sheet: ${contactSheet.width}x${contactSheet.height}px -> public/assets/preview.png`);
  console.log(`[forge] Preview scene: ${previewScene.width}x${previewScene.height}px -> public/assets/preview_scene.png`);
}

main();
