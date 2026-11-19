/**
 * ACI 工具集与虚拟白名单 Shell。
 *
 * 设计原则（参考 SWE-agent ACI）：
 * - 工具签名与模型在 RL 训练中最熟悉的完全一致：read_file / write_file / edit_file / bash
 * - 按角色强制隔离写权限（Director 只能写 bible/、map/regions.ts、features/；Builder 只能写 map/chunks/）
 * - bash 只允许白名单命令：ls / cat / head / tail / grep / find / git / gsk
 * - `gsk check [path]` 输出编译器风格 `file:line: error: ...`，Agent 可以立刻定位修复
 */

import { WorkingTree } from "./repo";
import { CompiledWorld, checkWorkingTree, formatDiagnosticsReport } from "./compiler";
import { CHUNK_SIZE, Dir, DIR_DELTA, DIR_NAME, chunkKey } from "../shared/world/types";
import { TILE_BY_ID } from "../shared/catalog/tiles";
import { isTilePassableInChunk } from "../shared/world/validator";

export type AgentRole = "director" | "builder" | "rulesmith" | "interface";

function canWrite(role: AgentRole, path: string): { ok: boolean; reason?: string } {
  const p = path.replace(/^\/+/, "");
  if (p.startsWith("sdk/") || p.startsWith("lore/") || p === "AGENTS.md") {
    return { ok: false, reason: `"${p}" 是只读系统文件` };
  }
  if (role === "director") {
    if (p.startsWith("bible/") || p.startsWith("features/") || p === "map/regions.ts") return { ok: true };
    return { ok: false, reason: `Director 角色只允许写入 bible/*、features/* 与 map/regions.ts` };
  }
  if (role === "builder") {
    if (p.startsWith("map/chunks/") || p.startsWith("actors/")) return { ok: true };
    return { ok: false, reason: `Builder 角色只允许写入 map/chunks/*.chunk.ts 与 actors/*` };
  }
  if (role === "rulesmith" || role === "interface") {
    if (p.startsWith("mechanics/") || p.startsWith("ui/")) return { ok: true };
    return { ok: false, reason: `Rulesmith/Interface 角色只允许写入 mechanics/* 与 ui/*` };
  }
  return { ok: false, reason: "未知角色" };
}

export const AGENT_TOOLS_SCHEMA = [
  {
    type: "function" as const,
    function: {
      name: "read_file",
      description: "Read a file from the world repository with line numbers.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Relative path in world repo, e.g. 'sdk/tiles.md' or 'map/regions.ts'" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "write_file",
      description: "Create or overwrite a file in the world repository.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to write" },
          content: { type: "string", description: "Full file content" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "edit_file",
      description: "Replace an exact string in an existing file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_str: { type: "string", description: "Exact text to replace" },
          new_str: { type: "string", description: "Replacement text" },
        },
        required: ["path", "old_str", "new_str"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "bash",
      description: "Run a read/check command in the virtual world shell. Allowed: ls, cat, grep, find, git status/diff/log, `gsk check [path]`, `gsk neighbors <cx> <cy>`.",
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "Command to execute, e.g. 'gsk check map/chunks/c_1_0.chunk.ts'" } },
        required: ["command"],
      },
    },
  },
];

export async function executeAgentTool(
  role: AgentRole,
  wt: WorkingTree,
  existingCompiled: CompiledWorld,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ output: string; lastCheckOk?: boolean; lastCompiled?: CompiledWorld }> {
  if (toolName === "read_file") {
    const p = String(args.path ?? "");
    const content = wt.read(p);
    if (content === undefined) {
      return { output: `Error: file not found: ${p}\nAvailable in directory: ${wt.list(p.split("/").slice(0, -1).join("/")).slice(0, 30).join(", ")}` };
    }
    const numbered = content.split("\n").map((l, i) => `${String(i + 1).padStart(3, " ")} | ${l}`).join("\n");
    return { output: numbered };
  }

  if (toolName === "write_file") {
    const p = String(args.path ?? "");
    const perm = canWrite(role, p);
    if (!perm.ok) return { output: `Permission denied: ${perm.reason}` };
    wt.write(p, String(args.content ?? ""));
    // 写入后自动跑一次针对该文件的快速检查，省掉一次往返
    const chk = await checkWorkingTree(wt, p, existingCompiled);
    return {
      output: `Wrote ${p} (${String(args.content ?? "").split("\n").length} lines).\nAuto-check:\n${formatDiagnosticsReport(chk.diagnostics)}`,
      lastCheckOk: chk.ok,
      lastCompiled: chk.compiled,
    };
  }

  if (toolName === "edit_file") {
    const p = String(args.path ?? "");
    const perm = canWrite(role, p);
    if (!perm.ok) return { output: `Permission denied: ${perm.reason}` };
    const cur = wt.read(p);
    if (cur === undefined) return { output: `Error: file not found: ${p}` };
    const oldStr = String(args.old_str ?? "");
    const newStr = String(args.new_str ?? "");
    if (!cur.includes(oldStr)) return { output: `Error: old_str not found in ${p}` };
    wt.write(p, cur.replace(oldStr, newStr));
    const chk = await checkWorkingTree(wt, p, existingCompiled);
    return {
      output: `Edited ${p}.\nAuto-check:\n${formatDiagnosticsReport(chk.diagnostics)}`,
      lastCheckOk: chk.ok,
      lastCompiled: chk.compiled,
    };
  }

  if (toolName === "bash") {
    const cmd = String(args.command ?? "").trim();
    return runVirtualBash(wt, existingCompiled, cmd);
  }

  return { output: `Unknown tool: ${toolName}` };
}

async function runVirtualBash(
  wt: WorkingTree,
  existingCompiled: CompiledWorld,
  command: string,
): Promise<{ output: string; lastCheckOk?: boolean; lastCompiled?: CompiledWorld }> {
  const parts = command.split(/\s+/);
  const bin = parts[0];

  if (bin === "ls") {
    const dir = parts[1] && !parts[1].startsWith("-") ? parts[1] : (parts[2] ?? "");
    return { output: wt.list(dir).join("\n") || "(empty)" };
  }
  if (bin === "find") {
    const dir = parts[1] && !parts[1].startsWith("-") ? parts[1] : "";
    return { output: wt.list(dir).join("\n") };
  }
  if (bin === "cat" || bin === "head" || bin === "tail") {
    const p = parts[parts.length - 1];
    const c = wt.read(p);
    if (c === undefined) return { output: `${bin}: ${p}: No such file` };
    const lines = c.split("\n");
    if (bin === "head") return { output: lines.slice(0, 30).join("\n") };
    if (bin === "tail") return { output: lines.slice(-30).join("\n") };
    return { output: c };
  }
  if (bin === "grep") {
    const pattern = parts[1]?.replace(/^["']|["']$/g, "") ?? "";
    const dir = parts[2] ?? "";
    const out: string[] = [];
    for (const f of wt.list(dir)) {
      const c = wt.read(f) ?? "";
      c.split("\n").forEach((line, idx) => {
        if (line.includes(pattern)) out.push(`${f}:${idx + 1}:${line}`);
      });
    }
    return { output: out.slice(0, 60).join("\n") || "(no matches)" };
  }
  if (bin === "git") {
    const sub = parts[1];
    if (sub === "status") return { output: `Modified/added in working tree:\n${[...wt.touched].join("\n") || "(clean)"}` };
    return { output: `Base commit: ${wt.baseCommitId}\nTouched: ${[...wt.touched].join(", ")}` };
  }
  if (bin === "gsk") {
    const sub = parts[1];
    if (sub === "check") {
      const target = parts[2];
      const res = await checkWorkingTree(wt, target, existingCompiled);
      return {
        output: formatDiagnosticsReport(res.diagnostics),
        lastCheckOk: res.ok,
        lastCompiled: res.compiled,
      };
    }
    if (sub === "neighbors") {
      const cx = parseInt(parts[2], 10);
      const cy = parseInt(parts[3], 10);
      return { output: describeNeighborSeams(cx, cy, existingCompiled) };
    }
    return { output: "Usage: gsk check [path] | gsk neighbors <cx> <cy>" };
  }
  return { output: `bash: command '${bin}' not in whitelist (allowed: ls, cat, head, tail, grep, find, git, gsk)` };
}

/** 生成相邻区块接缝说明，告诉 Builder 四条边哪些坐标是通的/是路 */
export function describeNeighborSeams(cx: number, cy: number, compiled: CompiledWorld): string {
  const lines: string[] = [`区块 (${cx},${cy}) 的四邻接缝状态：`];
  for (const dir of ["n", "s", "w", "e"] as Dir[]) {
    const [dx, dy] = DIR_DELTA[dir];
    const nb = compiled.chunks[chunkKey(cx + dx, cy + dy)];
    if (!nb) {
      lines.push(`- ${DIR_NAME[dir]}侧 (${cx + dx},${cy + dy})：尚未生成（建议在中间 6..9 留出通路口）`);
      continue;
    }
    const openIndices: number[] = [];
    const roadIndices: number[] = [];
    let edgeChars = "";
    for (let i = 0; i < CHUNK_SIZE; i++) {
      const [nx, ny] = dir === "n" ? [i, CHUNK_SIZE - 1] : dir === "s" ? [i, 0] : dir === "w" ? [CHUNK_SIZE - 1, i] : [0, i];
      const pass = isTilePassableInChunk(nb, nx, ny);
      if (pass) openIndices.push(i);
      const gId = nb.ground[ny * CHUNK_SIZE + nx];
      const g = TILE_BY_ID[gId];
      if (pass && g?.tags.includes("path")) roadIndices.push(i);
      edgeChars += pass ? (g?.char ?? ",") : "#";
    }
    lines.push(
      `- ${DIR_NAME[dir]}侧 (${nb.cx},${nb.cy}) "${nb.title ?? nb.biome}": 接触边图案="${edgeChars}" | 可通行坐标=[${openIndices.join(",")}] | 道路坐标=[${roadIndices.join(",") || "无"}]（你必须在自己这侧对应位置留出 ≥2 格可通行地面与之对齐！）`,
    );
  }
  return lines.join("\n");
}
