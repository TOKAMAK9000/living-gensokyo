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
import { Diagnostic } from "../shared/world/types";

let qjsPromise: Promise<QuickJSWASMModule> | null = null;
function qjs(): Promise<QuickJSWASMModule> {
  if (!qjsPromise) qjsPromise = getQuickJS();
  return qjsPromise;
}

const SDK_PRELUDE = `
const __sdk = {
  defineChunk: (x) => x,
  defineRegions: (x) => x,
  defineStory: (x) => x,
  defineActor: (x) => x,
  defineMechanic: (c, f) => (typeof c === "object" && c ? c : { id: String(c) }),
  defineUI: (a, b) => (typeof a === "object" && a ? a : typeof b === "object" && b ? { id: String(a), ...b } : { id: String(a) }),
};
const defineChunk = __sdk.defineChunk;
const defineRegions = __sdk.defineRegions;
const defineStory = __sdk.defineStory;
const defineActor = __sdk.defineActor;
const defineMechanic = __sdk.defineMechanic;
const defineUI = __sdk.defineUI;
const module = { exports: {} };
const exports = module.exports;
`;

export async function evalWorldModule<T = unknown>(
  file: string,
  tsSource: string,
): Promise<{ value: T | null; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];

  // 检查并剥离 import 语句：只允许从 sdk 导入
  const lines = tsSource.split("\n");
  const strippedLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^\s*import\s+.*from\s+["']([^"']+)["']\s*;?\s*$/);
    if (m) {
      const spec = m[1];
      if (!spec.includes("sdk")) {
        diagnostics.push({
          severity: "error", file, line: i + 1,
          message: `不允许导入 "${spec}"（世界模块只能导入 sdk 定义的辅助函数）`,
        });
      }
      strippedLines.push(""); // 保持行号不变
    } else {
      strippedLines.push(line);
    }
  }
  if (diagnostics.length) return { value: null, diagnostics };

  let jsCode: string;
  try {
    const res = await transform(strippedLines.join("\n"), {
      loader: "ts",
      format: "cjs",
      target: "es2020",
      sourcefile: file,
    });
    jsCode = res.code;
  } catch (e: unknown) {
    const anyErr = e as { errors?: { text: string; location?: { line: number } }[]; message?: string };
    if (anyErr.errors?.length) {
      for (const er of anyErr.errors) {
        diagnostics.push({ severity: "error", file, line: er.location?.line, message: er.text });
      }
    } else {
      diagnostics.push({ severity: "error", file, message: anyErr.message ?? String(e) });
    }
    return { value: null, diagnostics };
  }

  const QuickJS = await qjs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  let cycles = 0;
  runtime.setInterruptHandler(() => ++cycles > 50_000);

  const ctx = runtime.newContext();
  try {
    const wrapped = `${SDK_PRELUDE}\n${jsCode}\n;JSON.stringify(module.exports.default ?? module.exports);`;
    const result = ctx.evalCode(wrapped, file);
    if (result.error) {
      const errObj = ctx.dump(result.error);
      result.error.dispose();
      const msg = typeof errObj === "object" && errObj && "message" in errObj
        ? `${(errObj as { name?: string; message?: string }).name ?? "Error"}: ${(errObj as { message?: string }).message}`
        : String(errObj);
      diagnostics.push({ severity: "error", file, message: `沙箱执行错误: ${msg}` });
      return { value: null, diagnostics };
    }
    const jsonStr = ctx.getString(result.value);
    result.value.dispose();
    if (!jsonStr || jsonStr === "undefined") {
      diagnostics.push({ severity: "error", file, line: 1, message: "模块没有 export default" });
      return { value: null, diagnostics };
    }
    return { value: JSON.parse(jsonStr) as T, diagnostics };
  } finally {
    ctx.dispose();
    runtime.dispose();
  }
}
