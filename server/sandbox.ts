/**
 * QuickJS-WASM 隔离沙箱求值器（实现不变式 I1'：永不在宿主进程直接执行 AI 产出的代码）。
 *
 * 流程：
 * 1. 把 Agent 编写的 TS 文件里的 `import { defineChunk, ... } from "...sdk"` 替换为从全局 `__sdk` 取；
 *    禁止任何其他 import / require / fetch / process / eval。
 * 2. 用 esbuild.transform 转译为 CJS（把 `export default` 变成 `module.exports.default`）。
 * 3. 在独立的 QuickJS Runtime（内存上限 16MB、指令中断上限 50k 步）中执行，
 *    将 `module.exports.default` JSON 序列化后取出，再销毁 context。
 */

import { transform } from "esbuild";
import { getQuickJS, QuickJSWASMModule } from "quickjs-emscripten";
import {
  AgentRuntimeContext,
  AgentUINode,
  Diagnostic,
  MechanicHookName,
  MechanicPatchResult,
} from "../shared/world/types";
import { sanitizeMechanicPatch, validateAgentUINode } from "../shared/world/validator";

let qjsPromise: Promise<QuickJSWASMModule> | null = null;
function qjs(): Promise<QuickJSWASMModule> {
  if (!qjsPromise) qjsPromise = getQuickJS();
  return qjsPromise;
}

const SDK_PRELUDE = `
const __createChunkLayout = (baseGroundChar = ",") => {
  const SIZE = 16;
  const base = typeof baseGroundChar === "string" && baseGroundChar.length > 0 ? baseGroundChar[0] : ",";
  const ground = Array.from({ length: SIZE }, () => Array.from({ length: SIZE }, () => base));
  const overlay = Array.from({ length: SIZE }, () => Array.from({ length: SIZE }, () => "."));
  const put = (x, y, ch, layer = "ground") => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= SIZE || iy < 0 || iy >= SIZE) return;
    if (typeof ch !== "string" || ch.length === 0) return;
    if (layer === "overlay") overlay[iy][ix] = ch[0];
    else ground[iy][ix] = ch[0];
  };
  const resolveEndpoint = (p) => {
    if (p === "n") return [7, 0];
    if (p === "s") return [7, SIZE - 1];
    if (p === "w") return [0, 7];
    if (p === "e") return [SIZE - 1, 7];
    return [p[0], p[1]];
  };
  const api = {
    set(x, y, ch, layer = "ground") { put(x, y, ch, layer); return api; },
    fillRect(x, y, w, h, ch, layer = "ground") {
      const rx = Math.round(x), ry = Math.round(y), rw = Math.round(w), rh = Math.round(h);
      for (let dy = 0; dy < rh; dy++) for (let dx = 0; dx < rw; dx++) put(rx + dx, ry + dy, ch, layer);
      return api;
    },
    fillCircle(cx, cy, r, ch, layer = "ground") {
      const r2 = r * r;
      for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
        const dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy <= r2) put(x, y, ch, layer);
      }
      return api;
    },
    road(from, to, ch = "=", width = 2) {
      const p0 = resolveEndpoint(from), p2 = resolveEndpoint(to);
      const isAdj = typeof from === "string" && typeof to === "string" && ((from === "n" || from === "s") !== (to === "n" || to === "s"));
      const p1 = isAdj ? [7, 7] : [(p0[0] + p2[0]) / 2, (p0[1] + p2[1]) / 2];
      const w = Math.max(1, Math.round(width));
      const start = -Math.floor((w - 1) / 2);
      const stamp = (gx, gy) => {
        for (let dy = 0; dy < w; dy++) for (let dx = 0; dx < w; dx++) {
          put(gx + start + dx, gy + start + dy, ch, "ground");
          put(gx + start + dx, gy + start + dy, ".", "overlay");
        }
      };
      const steps = 48;
      let prevX = null, prevY = null;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps, mt = 1 - t;
        const gx = Math.round(mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0]);
        const gy = Math.round(mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1]);
        if (prevX !== null && prevY !== null && gx !== prevX && gy !== prevY) stamp(gx, prevY);
        stamp(gx, gy);
        prevX = gx; prevY = gy;
      }
      return api;
    },
    shore(side, depth = 5, deepCh = "W", shallowCh = "~", bankCh = "s") {
      const phase = side === "n" ? 0.4 : side === "s" ? 1.7 : side === "w" ? 2.9 : 4.1;
      for (let u = 0; u < SIZE; u++) {
        const wave = Math.round(Math.sin(u * 0.45 + phase) * 1.1);
        const reach = Math.max(1, Math.min(SIZE - 2, Math.round(depth) + wave));
        const deepLim = reach >= 4 ? reach - 3 : reach >= 3 ? reach - 2 : 0;
        const shallowLim = reach === 1 ? 1 : reach - 1;
        for (let d = 0; d < reach; d++) {
          const x = side === "w" ? d : side === "e" ? SIZE - 1 - d : u;
          const y = side === "n" ? d : side === "s" ? SIZE - 1 - d : u;
          if (d < deepLim && deepCh) { put(x, y, deepCh, "ground"); put(x, y, ".", "overlay"); }
          else if (d < shallowLim && shallowCh) { put(x, y, shallowCh, "ground"); put(x, y, ".", "overlay"); }
          else if (bankCh) { put(x, y, bankCh, "ground"); put(x, y, ".", "overlay"); }
        }
      }
      return api;
    },
    bridge(x, y, len, dir = "h", ch = "H", width = 2) {
      const nLen = Math.max(0, Math.round(len)), nW = Math.max(1, Math.round(width));
      const rx = Math.round(x), ry = Math.round(y);
      for (let i = 0; i < nLen; i++) for (let w = 0; w < nW; w++) {
        const gx = dir === "v" ? rx + w : rx + i;
        const gy = dir === "v" ? ry + i : ry + w;
        put(gx, gy, ch, "ground");
        put(gx, gy, ".", "overlay");
      }
      return api;
    },
    clearing(cx, cy, r, ch) {
      const r2 = r * r;
      for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
        const dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy <= r2) {
          put(x, y, ".", "overlay");
          if (ch) put(x, y, ch, "ground");
        }
      }
      return api;
    },
    cluster(cx, cy, r, ch, count, seed = 1) {
      if (typeof ch !== "string" || ch.length === 0 || count <= 0) return api;
      const c = ch[0], r2 = r * r, blocked = "=:Hb_w^#R|", allowWater = c === "l" || c === "j";
      const candidates = [];
      for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
        const dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy > r2) continue;
        if (overlay[y][x] !== ".") continue;
        const g = ground[y][x];
        if (blocked.includes(g)) continue;
        if (!allowWater && (g === "W" || g === "L" || g === "~")) continue;
        candidates.push([x, y]);
      }
      let state = ((Math.round(seed) | 0) ^ 0x9e3779b9) >>> 0;
      const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = candidates[i]; candidates[i] = candidates[j]; candidates[j] = tmp;
      }
      const limit = Math.min(Math.round(count), candidates.length);
      for (let i = 0; i < limit; i++) overlay[candidates[i][1]][candidates[i][0]] = c;
      return api;
    },
    build() {
      return { ground: ground.map((r) => r.join("")), overlay: overlay.map((r) => r.join("")) };
    },
  };
  return api;
};
const __createPixelCanvas = (width = 16, height = 16, fillChar = ".") => {
  const W = Math.max(8, Math.min(128, Math.round(width)));
  const H = Math.max(8, Math.min(128, Math.round(height)));
  const base = typeof fillChar === "string" && fillChar.length > 0 ? fillChar[0] : ".";
  const grid = Array.from({ length: H }, () => Array.from({ length: W }, () => base));
  const put = (x, y, ch) => {
    const ix = Math.round(x), iy = Math.round(y);
    if (ix < 0 || ix >= W || iy < 0 || iy >= H) return;
    if (typeof ch !== "string" || ch.length === 0) return;
    grid[iy][ix] = ch[0];
  };
  const api = {
    fill(ch) {
      const c = typeof ch === "string" && ch.length > 0 ? ch[0] : ".";
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) grid[y][x] = c;
      return api;
    },
    pixel(x, y, ch) { put(x, y, ch); return api; },
    rect(x, y, w, h, ch) {
      const rx = Math.round(x), ry = Math.round(y), rw = Math.round(w), rh = Math.round(h);
      for (let dy = 0; dy < rh; dy++) for (let dx = 0; dx < rw; dx++) put(rx + dx, ry + dy, ch);
      return api;
    },
    strokeRect(x, y, w, h, ch) {
      const rx = Math.round(x), ry = Math.round(y), rw = Math.round(w), rh = Math.round(h);
      for (let dx = 0; dx < rw; dx++) { put(rx + dx, ry, ch); put(rx + dx, ry + rh - 1, ch); }
      for (let dy = 0; dy < rh; dy++) { put(rx, ry + dy, ch); put(rx + rw - 1, ry + dy, ch); }
      return api;
    },
    circle(cx, cy, r, ch) {
      const r2 = r * r;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy <= r2) put(x, y, ch);
      }
      return api;
    },
    line(x0, y0, x1, y1, ch) {
      let ax = Math.round(x0), ay = Math.round(y0), bx = Math.round(x1), by = Math.round(y1);
      const dx = Math.abs(bx - ax), dy = Math.abs(by - ay);
      const sx = ax < bx ? 1 : -1, sy = ay < by ? 1 : -1;
      let err = dx - dy;
      while (true) {
        put(ax, ay, ch);
        if (ax === bx && ay === by) break;
        const e2 = 2 * err;
        if (e2 > -dy) { err -= dy; ax += sx; }
        if (e2 < dx) { err += dx; ay += sy; }
      }
      return api;
    },
    mirrorX() {
      const half = Math.floor(W / 2);
      for (let y = 0; y < H; y++) for (let x = 0; x < half; x++) grid[y][W - 1 - x] = grid[y][x];
      return api;
    },
    build() { return grid.map((r) => r.join("")); },
  };
  return api;
};
const __sdk = {
  defineChunk: (x) => x,
  defineRegions: (x) => x,
  defineStory: (x) => x,
  defineActor: (x) => x,
  defineMechanic: (c, f) => {
    if (typeof c === "object" && c) {
      if (typeof f === "function") return Object.assign({}, c, { onAction: c.onAction || f });
      if (typeof f === "object" && f) return Object.assign({}, c, f);
      return c;
    }
    if (typeof f === "function") return { id: String(c), onAction: f };
    if (typeof f === "object" && f) return Object.assign({ id: String(c) }, f);
    return { id: String(c) };
  },
  defineUI: (a, b) => {
    if (typeof a === "object" && a) {
      if (typeof b === "function") return Object.assign({}, a, { render: a.render || b });
      if (typeof b === "object" && b) return Object.assign({}, a, b);
      return a;
    }
    if (typeof b === "function") return { id: String(a), render: b };
    if (typeof b === "object" && b) return Object.assign({ id: String(a) }, b);
    return { id: String(a) };
  },
  defineAsset: (x) => x,
  defineEncounter: (x) => x,
  createChunkLayout: __createChunkLayout,
  createPixelCanvas: __createPixelCanvas,
};
const defineChunk = __sdk.defineChunk;
const defineRegions = __sdk.defineRegions;
const defineStory = __sdk.defineStory;
const defineActor = __sdk.defineActor;
const defineMechanic = __sdk.defineMechanic;
const defineUI = __sdk.defineUI;
const defineAsset = __sdk.defineAsset;
const defineEncounter = __sdk.defineEncounter;
const createChunkLayout = __sdk.createChunkLayout;
const createPixelCanvas = __sdk.createPixelCanvas;
const module = { exports: {} };
const exports = module.exports;
`;

export interface WorldModuleMeta {
  executableActions: string[];
  hasOnAction: boolean;
  hooks: MechanicHookName[];
  hasRender: boolean;
  hasEventHandler: boolean;
}

const EMPTY_META: WorldModuleMeta = {
  executableActions: [],
  hasOnAction: false,
  hooks: [],
  hasRender: false,
  hasEventHandler: false,
};

export async function transpileWorldModule(
  file: string,
  tsSource: string,
): Promise<{ jsCode: string | null; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];

  // 检查并剥离 import 语句（兼容单行、多行及同行后接代码）：只允许从 sdk 导入
  let strippedSource = tsSource.replace(
    /^[ \t]*import\s+[\s\S]*?\bfrom\s+["']([^"']+)["']\s*;?/gm,
    (match, spec: string, offset: number) => {
      if (!spec.includes("sdk")) {
        const line = tsSource.slice(0, offset).split("\n").length;
        diagnostics.push({
          severity: "error",
          file,
          line,
          message: `不允许导入 "${spec}"（世界模块只能导入 sdk 定义的辅助函数）`,
        });
      }
      return match.replace(/[^\n]/g, "");
    },
  );
  // 同样拦截无 from 的副作用导入（如 import "node:fs";）
  strippedSource = strippedSource.replace(
    /^[ \t]*import\s+["']([^"']+)["']\s*;?/gm,
    (match, spec: string, offset: number) => {
      if (!spec.includes("sdk")) {
        const line = tsSource.slice(0, offset).split("\n").length;
        diagnostics.push({
          severity: "error",
          file,
          line,
          message: `不允许导入 "${spec}"（世界模块只能导入 sdk 定义的辅助函数）`,
        });
      }
      return match.replace(/[^\n]/g, "");
    },
  );
  if (diagnostics.length) return { jsCode: null, diagnostics };

  try {
    const res = await transform(strippedSource, {
      loader: "ts",
      format: "cjs",
      target: "es2020",
      sourcefile: file,
    });
    return { jsCode: res.code, diagnostics };
  } catch (e: unknown) {
    const anyErr = e as { errors?: { text: string; location?: { line: number } }[]; message?: string };
    if (anyErr.errors?.length) {
      for (const er of anyErr.errors) {
        diagnostics.push({ severity: "error", file, line: er.location?.line, message: er.text });
      }
    } else {
      diagnostics.push({ severity: "error", file, message: anyErr.message ?? String(e) });
    }
    return { jsCode: null, diagnostics };
  }
}

async function runInQuickJSSandbox(
  file: string,
  wrappedCode: string,
  inputJson: string | null,
  maxCycles: number,
): Promise<{ ok: true; json: string } | { ok: false; error: string }> {
  const QuickJS = await qjs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  let cycles = 0;
  runtime.setInterruptHandler(() => ++cycles > maxCycles);

  const ctx = runtime.newContext();
  try {
    if (inputJson !== null) {
      const h = ctx.newString(inputJson);
      ctx.setProp(ctx.global, "__gskInputJson", h);
      h.dispose();
    }
    const result = ctx.evalCode(wrappedCode, file);
    if (result.error) {
      const errObj = ctx.dump(result.error);
      result.error.dispose();
      const msg =
        typeof errObj === "object" && errObj && "message" in errObj
          ? `${(errObj as { name?: string; message?: string }).name ?? "Error"}: ${(errObj as { message?: string }).message}`
          : String(errObj);
      return { ok: false, error: msg };
    }
    const jsonStr = ctx.getString(result.value);
    result.value.dispose();
    return { ok: true, json: jsonStr };
  } finally {
    ctx.dispose();
    runtime.dispose();
  }
}

export async function evalWorldModuleWithMeta<T = unknown>(
  file: string,
  tsSource: string,
): Promise<{ value: T | null; meta: WorldModuleMeta; jsCode: string | null; diagnostics: Diagnostic[] }> {
  const { jsCode, diagnostics } = await transpileWorldModule(file, tsSource);
  if (!jsCode || diagnostics.length) {
    return { value: null, meta: { ...EMPTY_META }, jsCode: null, diagnostics };
  }

  const trailer = `
;(() => {
  const __hasDefault = Object.prototype.hasOwnProperty.call(module.exports, "default");
  const __exp = __hasDefault ? module.exports.default : (Object.keys(module.exports).length > 0 ? module.exports : undefined);
  if (__exp === undefined) return "__GSK_NO_DEFAULT__";
  const __meta = { executableActions: [], hasOnAction: false, hooks: [], hasRender: false, hasEventHandler: false };
  if (__exp && typeof __exp === "object") {
    if (Array.isArray(__exp.actions)) {
      for (const a of __exp.actions) {
        if (a && typeof a === "object" && typeof a.id === "string" && typeof a.run === "function") {
          __meta.executableActions.push(a.id);
        }
      }
    }
    __meta.hasOnAction = typeof __exp.onAction === "function";
    const __hookNames = ["onEvent", "onDialogue", "onChunkEnter", "onCombatModifier"];
    for (const h of __hookNames) {
      if ((__exp.hooks && typeof __exp.hooks[h] === "function") || typeof __exp[h] === "function") {
        __meta.hooks.push(h);
      }
    }
    __meta.hasRender = typeof __exp.render === "function";
    __meta.hasEventHandler = typeof __exp.onEvent === "function";
  } else if (typeof __exp === "function") {
    __meta.hasRender = true;
  }
  return JSON.stringify({ value: __exp, meta: __meta });
})();`;

  const run = await runInQuickJSSandbox(file, `${SDK_PRELUDE}\n${jsCode}\n${trailer}`, null, 50_000);
  if (!run.ok) {
    diagnostics.push({ severity: "error", file, message: `沙箱执行错误: ${run.error}` });
    return { value: null, meta: { ...EMPTY_META }, jsCode, diagnostics };
  }
  if (!run.json || run.json === "undefined" || run.json === "__GSK_NO_DEFAULT__") {
    diagnostics.push({ severity: "error", file, line: 1, message: "模块没有 export default" });
    return { value: null, meta: { ...EMPTY_META }, jsCode, diagnostics };
  }
  const parsed = JSON.parse(run.json) as { value: T; meta: WorldModuleMeta };
  return { value: parsed.value, meta: parsed.meta ?? { ...EMPTY_META }, jsCode, diagnostics };
}

export async function evalWorldModule<T = unknown>(
  file: string,
  tsSource: string,
): Promise<{ value: T | null; diagnostics: Diagnostic[] }> {
  const res = await evalWorldModuleWithMeta<T>(file, tsSource);
  return { value: res.value, diagnostics: res.diagnostics };
}


const RUNTIME_MAX_CYCLES = 100_000;

const COMBAT_MOD_KEYS = [
  "playerDamageMultiplier",
  "playerSpeedMultiplier",
  "playerDefenseMultiplier",
  "spiritRegenMultiplier",
  "dodgeCooldownMultiplier",
  "enemyBulletSpeedMultiplier",
];

function wrapCombatModifierReturn(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const r = raw as Record<string, unknown>;
  if ("combatModifiers" in r) return raw;
  if (COMBAT_MOD_KEYS.some((k) => k in r)) {
    return { combatModifiers: r };
  }
  return raw;
}

export async function invokeMechanicActionInSandbox(
  file: string,
  tsSource: string,
  actionId: string,
  ctx: AgentRuntimeContext,
  payload?: Record<string, unknown>,
): Promise<{ ok: boolean; patch?: MechanicPatchResult; executedCode: boolean; error?: string }> {
  const { jsCode, diagnostics } = await transpileWorldModule(file, tsSource);
  if (!jsCode || diagnostics.length) {
    return { ok: false, executedCode: false, error: diagnostics.map((d) => d.message).join("; ") };
  }

  const trailer = `
;(() => {
  const __in = JSON.parse(globalThis.__gskInputJson);
  const __exp = module.exports.default ?? module.exports;
  if (!__exp || typeof __exp !== "object") return JSON.stringify({ executedCode: false });
  const __act = Array.isArray(__exp.actions)
    ? __exp.actions.find((a) => a && typeof a === "object" && a.id === __in.actionId)
    : null;
  let __res;
  if (__act && typeof __act.run === "function") {
    __res = __act.run(__in.ctx, __in.payload ?? {});
  } else if (typeof __exp.onAction === "function") {
    __res = __exp.onAction(__in.actionId, __in.ctx, __in.payload ?? {});
  } else {
    return JSON.stringify({ executedCode: false });
  }
  return JSON.stringify({ executedCode: true, rawPatch: __res ?? {} });
})();`;

  const run = await runInQuickJSSandbox(
    file,
    `${SDK_PRELUDE}\n${jsCode}\n${trailer}`,
    JSON.stringify({ actionId, ctx, payload: payload ?? {} }),
    RUNTIME_MAX_CYCLES,
  );
  if (!run.ok) {
    return { ok: false, executedCode: true, error: `沙箱执行错误: ${run.error}` };
  }
  const parsed = JSON.parse(run.json) as { executedCode: boolean; rawPatch?: unknown };
  if (!parsed.executedCode) {
    return { ok: true, executedCode: false };
  }
  const patch = sanitizeMechanicPatch(parsed.rawPatch);
  return {
    ok: patch.ok !== false,
    patch,
    executedCode: true,
    ...(patch.error ? { error: patch.error } : {}),
  };
}

export async function invokeMechanicHookInSandbox(
  file: string,
  tsSource: string,
  hookName: MechanicHookName,
  ctx: AgentRuntimeContext,
): Promise<{ ok: boolean; patch?: MechanicPatchResult; executedCode: boolean; error?: string }> {
  const { jsCode, diagnostics } = await transpileWorldModule(file, tsSource);
  if (!jsCode || diagnostics.length) {
    return { ok: false, executedCode: false, error: diagnostics.map((d) => d.message).join("; ") };
  }

  const trailer = `
;(() => {
  const __in = JSON.parse(globalThis.__gskInputJson);
  const __exp = module.exports.default ?? module.exports;
  if (!__exp || typeof __exp !== "object") return JSON.stringify({ executedCode: false });
  const __fn = (__exp.hooks && typeof __exp.hooks[__in.hookName] === "function")
    ? __exp.hooks[__in.hookName]
    : (typeof __exp[__in.hookName] === "function" ? __exp[__in.hookName] : null);
  if (!__fn) return JSON.stringify({ executedCode: false });
  const __res = __fn(__in.ctx);
  return JSON.stringify({ executedCode: true, rawPatch: __res ?? null });
})();`;

  const run = await runInQuickJSSandbox(
    file,
    `${SDK_PRELUDE}\n${jsCode}\n${trailer}`,
    JSON.stringify({ hookName, ctx }),
    RUNTIME_MAX_CYCLES,
  );
  if (!run.ok) {
    return { ok: false, executedCode: true, error: `沙箱执行错误: ${run.error}` };
  }
  const parsed = JSON.parse(run.json) as { executedCode: boolean; rawPatch?: unknown };
  if (!parsed.executedCode) {
    return { ok: true, executedCode: false };
  }
  if (parsed.rawPatch == null) {
    return { ok: true, patch: {}, executedCode: true };
  }
  const normalized = hookName === "onCombatModifier" ? wrapCombatModifierReturn(parsed.rawPatch) : parsed.rawPatch;
  const patch = sanitizeMechanicPatch(normalized);
  return {
    ok: patch.ok !== false,
    patch,
    executedCode: true,
    ...(patch.error ? { error: patch.error } : {}),
  };
}

export async function renderUIInSandbox(
  file: string,
  tsSource: string,
  ctx: AgentRuntimeContext,
): Promise<{ ok: boolean; tree?: AgentUINode; error?: string }> {
  const { jsCode, diagnostics } = await transpileWorldModule(file, tsSource);
  if (!jsCode || diagnostics.length) {
    return { ok: false, error: diagnostics.map((d) => d.message).join("; ") };
  }

  const trailer = `
;(() => {
  const __in = JSON.parse(globalThis.__gskInputJson);
  const __exp = module.exports.default ?? module.exports;
  const __fn = typeof __exp === "function"
    ? __exp
    : (__exp && typeof __exp === "object" && typeof __exp.render === "function" ? __exp.render : null);
  if (!__fn) return JSON.stringify({ hasRender: false });
  const __tree = __fn(__in.ctx);
  return JSON.stringify({ hasRender: true, rawTree: __tree ?? null });
})();`;

  const run = await runInQuickJSSandbox(
    file,
    `${SDK_PRELUDE}\n${jsCode}\n${trailer}`,
    JSON.stringify({ ctx }),
    RUNTIME_MAX_CYCLES,
  );
  if (!run.ok) {
    return { ok: false, error: `沙箱执行错误: ${run.error}` };
  }
  const parsed = JSON.parse(run.json) as { hasRender: boolean; rawTree?: unknown };
  if (!parsed.hasRender) {
    return { ok: false, error: "UI 模块未定义 render(ctx) 函数" };
  }
  const validated = validateAgentUINode(parsed.rawTree);
  if (!validated.node) {
    return { ok: false, error: validated.errors.join("; ") || "render(ctx) 返回值不是合法的 AgentUINode" };
  }
  return { ok: true, tree: validated.node };
}

export async function invokeUIEventInSandbox(
  file: string,
  tsSource: string,
  event: { action: string; payload?: Record<string, unknown> },
  ctx: AgentRuntimeContext,
): Promise<{ ok: boolean; patch?: MechanicPatchResult; tree?: AgentUINode; error?: string }> {
  const { jsCode, diagnostics } = await transpileWorldModule(file, tsSource);
  if (!jsCode || diagnostics.length) {
    return { ok: false, error: diagnostics.map((d) => d.message).join("; ") };
  }

  const trailer = `
;(() => {
  const __in = JSON.parse(globalThis.__gskInputJson);
  const __exp = module.exports.default ?? module.exports;
  if (!__exp || typeof __exp !== "object" || typeof __exp.onEvent !== "function") {
    return JSON.stringify({ hasEventHandler: false });
  }
  const __ctx = __in.ctx;
  __ctx.uiEvent = __in.event;
  const __rawPatch = __exp.onEvent(__in.event, __ctx) ?? {};
  const __nextCtx = JSON.parse(JSON.stringify(__ctx));
  if (__rawPatch && typeof __rawPatch === "object") {
    if (__rawPatch.state && typeof __rawPatch.state === "object" && !Array.isArray(__rawPatch.state)) {
      __nextCtx.state = Object.assign({}, __nextCtx.state || {}, __rawPatch.state);
    }
    if (__rawPatch.gaugeDelta && typeof __rawPatch.gaugeDelta === "object") {
      __nextCtx.gauges = Object.assign({}, __nextCtx.gauges || {});
      for (const [k, d] of Object.entries(__rawPatch.gaugeDelta)) {
        if (typeof d === "number" && Number.isFinite(d)) {
          __nextCtx.gauges[k] = (typeof __nextCtx.gauges[k] === "number" ? __nextCtx.gauges[k] : 0) + d;
        }
      }
    }
    if (__rawPatch.gaugeSet && typeof __rawPatch.gaugeSet === "object") {
      __nextCtx.gauges = Object.assign({}, __nextCtx.gauges || {});
      for (const [k, v] of Object.entries(__rawPatch.gaugeSet)) {
        if (typeof v === "number" && Number.isFinite(v)) __nextCtx.gauges[k] = v;
      }
    }
    if (__rawPatch.flags && typeof __rawPatch.flags === "object") {
      __nextCtx.flags = Object.assign({}, __nextCtx.flags || {});
      for (const [k, v] of Object.entries(__rawPatch.flags)) __nextCtx.flags[k] = Boolean(v);
    }
  }
  let __rawTree = undefined;
  if (typeof __exp.render === "function") {
    __rawTree = __exp.render(__nextCtx);
  }
  return JSON.stringify({ hasEventHandler: true, rawPatch: __rawPatch, rawTree: __rawTree });
})();`;

  const run = await runInQuickJSSandbox(
    file,
    `${SDK_PRELUDE}\n${jsCode}\n${trailer}`,
    JSON.stringify({ event, ctx }),
    RUNTIME_MAX_CYCLES,
  );
  if (!run.ok) {
    return { ok: false, error: `沙箱执行错误: ${run.error}` };
  }
  const parsed = JSON.parse(run.json) as { hasEventHandler: boolean; rawPatch?: unknown; rawTree?: unknown };
  if (!parsed.hasEventHandler) {
    return { ok: false, error: "UI 模块未定义 onEvent(ev, ctx) 函数" };
  }
  const patch = sanitizeMechanicPatch(parsed.rawPatch);
  let tree: AgentUINode | undefined;
  if (parsed.rawTree !== undefined) {
    const validated = validateAgentUINode(parsed.rawTree);
    if (!validated.node) {
      return {
        ok: false,
        patch,
        error: validated.errors.join("; ") || "onEvent 后重渲染返回值不是合法的 AgentUINode",
      };
    }
    tree = validated.node;
  }
  return {
    ok: patch.ok !== false,
    patch,
    ...(tree ? { tree } : {}),
    ...(patch.error ? { error: patch.error } : {}),
  };
}
