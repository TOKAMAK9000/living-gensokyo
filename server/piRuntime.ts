/**
 * 基于 `@earendil-works/pi-durable` 的持久化 Agent 运行时。
 *
 * 职责：
 * - 管理全局共享的 Pi Durable `Harness`（Node JSONL 存储于 `.cache/pi-durable`，测试环境使用 `MemoryStorage`）
 * - 挂载 Pi 官方极简编码工具（read / write / edit / bash）与幻想乡扩展工具（gsk_check / gsk_neighbors）
 * - 通过 `ToolTask` 与 `GenerationTask` 钩子执行路径边界、自动 `gsk check`、并行冲突变基与 `onYield` 收尾提醒（无轮次/次数上限）
 * - 每次任务在 `.cache/worlds/runs/<runId>` 独立物化工作树并在结束时清理，零程序化兜底
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { NOOP_TELEMETRY_CONTEXT } from "@earendil-works/pi-telemetry";
import { arr, int, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  CompactionTask,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  LiveDoc,
  MemoryStorage,
  ToolTask,
  type ConversationId,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import {
  configureModelsProvider,
  createConfiguredModels,
  GENSOKYO_LLM_PROVIDER_ID,
  getLLMConfigFromEnv,
  type LLMApiMode,
} from "./llm";
import { AgentRole, canWrite, describeNeighborSeams, resolveSafeWorkspacePath } from "./tools";
import { WorkingTree, WorldRepo } from "./repo";
import { getAppRoot, getCacheDir } from "./paths";
import { CompiledWorld, checkWorkingTree, formatDiagnosticsReport } from "./compiler";
import { WorldRuntimeState } from "./worldRuntime";
import { WireDialogueInput, formatWireDialogueReport, wireDialogueForAgent } from "./dialogueTool";
import type { LlmErrorNotice } from "../shared/world/types";

export const DEFAULT_MAX_IDENTICAL_ERRORS = 3;
export const DEFAULT_MAX_NUDGES = 4;
export const DEFAULT_MAX_TOOL_CALLS = 40;
export const BUILDER_ROTATE_TOKEN_THRESHOLD = 32_000;
export const BUILDER_ROTATE_MAX_TASKS = 5;

/** 识别 401/402/余额不足等致命鉴权/计费错误：命中后立即中止重试并暂停后台预热（零兜底） */
export function detectFatalLlmError(raw: string): LlmErrorNotice | null {
  const msg = String(raw ?? "").trim();
  if (!msg) return null;
  const is402 = /\b402\b|insufficient\s+balance|insufficient_quota|payment\s+required|余额不足/i.test(msg);
  if (is402) {
    return {
      code: 402,
      message: "LLM 接口返回 402 / 余额不足（Insufficient Balance），已暂停后台 Agent 生成。请充值或更换 API Key 后继续。",
      fatal: true,
    };
  }
  const is401 = /\b401\b|invalid[_\s-]?api[_\s-]?key|api[_\s-]?key[_\s-]?invalid|api\s+key\s+not\s+valid|authentication\s+fail|unauthorized|无效的\s*api\s*key/i.test(msg);
  if (is401) {
    return {
      code: 401,
      message: "LLM 接口返回 401 / 鉴权失败（API Key 无效），已暂停后台 Agent 生成。请在设置中更新 API Key。",
      fatal: true,
    };
  }
  return null;
}

/** 归一化 gsk_check 报错签名，即使文件字节略有变化也能识别连续重复的相同错误 */
export function normalizeCheckErrorSignature(report: string): string {
  const lines = String(report ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.includes(": error:") || l.startsWith("✘"));
  const base = lines.length > 0 ? lines.join("\n") : String(report ?? "").trim();
  return base.replace(/:\d+:\s*error:/g, ":error:").replace(/\s+/g, " ").trim();
}

export interface RunLoopGuard {
  toolCalls: number;
  nudges: number;
  lastErrorSig: string;
  consecutiveSameError: number;
  tripped: boolean;
  tripReason: string;
  recordToolCall(): { tripped: boolean; reason?: string };
  recordCheckError(report: string): { tripped: boolean; consecutive: number; reason?: string };
  recordCheckSuccess(): void;
  recordNudge(): { tripped: boolean; reason?: string };
  tripFatal(reason: string): void;
}

export function createRunLoopGuard(limits?: {
  maxIdenticalErrors?: number;
  maxNudges?: number;
  maxToolCalls?: number;
}): RunLoopGuard {
  const maxIdenticalErrors = limits?.maxIdenticalErrors ?? DEFAULT_MAX_IDENTICAL_ERRORS;
  const maxNudges = limits?.maxNudges ?? DEFAULT_MAX_NUDGES;
  const maxToolCalls = limits?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;

  const state: RunLoopGuard = {
    toolCalls: 0,
    nudges: 0,
    lastErrorSig: "",
    consecutiveSameError: 0,
    tripped: false,
    tripReason: "",
    recordToolCall() {
      this.toolCalls += 1;
      if (this.tripped) return { tripped: true, reason: this.tripReason };
      if (this.toolCalls > maxToolCalls) {
        this.tripped = true;
        this.tripReason = `单任务工具调用次数超过安全上限 (${maxToolCalls})，触发熔断中止`;
        return { tripped: true, reason: this.tripReason };
      }
      return { tripped: false };
    },
    recordCheckError(report: string) {
      const sig = normalizeCheckErrorSignature(report);
      if (sig && sig === this.lastErrorSig) {
        this.consecutiveSameError += 1;
      } else {
        this.lastErrorSig = sig;
        this.consecutiveSameError = 1;
      }
      if (this.consecutiveSameError >= maxIdenticalErrors) {
        this.tripped = true;
        this.tripReason = `相同 gsk_check 错误连续重复 ${this.consecutiveSameError} 次，触发防死循环熔断中止：${sig.slice(0, 180)}`;
        return { tripped: true, consecutive: this.consecutiveSameError, reason: this.tripReason };
      }
      return { tripped: false, consecutive: this.consecutiveSameError };
    },
    recordCheckSuccess() {
      this.lastErrorSig = "";
      this.consecutiveSameError = 0;
    },
    recordNudge() {
      if (this.tripped) return { tripped: true, reason: this.tripReason };
      if (this.nudges >= maxNudges) {
        this.tripped = true;
        this.tripReason = `收尾提醒次数达到上限 (${maxNudges})，触发熔断中止`;
        return { tripped: true, reason: this.tripReason };
      }
      this.nudges += 1;
      return { tripped: false };
    },
    tripFatal(reason: string) {
      this.tripped = true;
      this.tripReason = reason;
    },
  };
  return state;
}

/** R2-3: 检查当前运行态是否因 agentsPaused / 致命错误 / 熔断器而需要立即中止工具调用或收尾提醒 */
export function checkRunExecutionAllowed(
  guard: RunLoopGuard,
  opts?: { agentsPaused?: boolean; fatalLlmError?: LlmErrorNotice | null; recordToolCall?: boolean },
): { allowed: true } | { allowed: false; reason: string; paused?: boolean } {
  if (opts?.agentsPaused) {
    const reason = "后台 Agent 生成已暂停（agentsPaused=true），立即中止进行中任务";
    guard.tripFatal(reason);
    return { allowed: false, reason, paused: true };
  }
  if (opts?.fatalLlmError) {
    return { allowed: false, reason: opts.fatalLlmError.message };
  }
  if (opts?.recordToolCall) {
    const res = guard.recordToolCall();
    if (res.tripped) {
      return { allowed: false, reason: res.reason ?? "Circuit breaker tripped" };
    }
  } else if (guard.tripped) {
    return { allowed: false, reason: guard.tripReason || "Circuit breaker tripped" };
  }
  return { allowed: true };
}

/** A-8.4: Builder 持久会话防上下文膨胀轮转策略 */
export function shouldRotateRoleSession(
  role: AgentRole,
  stats: { tasksCompleted: number; lastInputTokens: number },
): boolean {
  if (role !== "builder") return false;
  return (
    stats.lastInputTokens >= BUILDER_ROTATE_TOKEN_THRESHOLD ||
    stats.tasksCompleted >= BUILDER_ROTATE_MAX_TASKS
  );
}

export interface TraceEvent {
  id: string;
  ts: number;
  agent: "director" | "builder" | "rulesmith" | "interface" | "gate" | "system";
  action: string;
  detail: string;
  status: "run" | "ok" | "warn" | "err";
}

export type TraceSink = (ev: TraceEvent) => void;

type PiContext = Parameters<typeof Harness.open>[2];

export const BACKGROUND_CONTEXT: PiContext = {
  abortSignal: undefined,
  telemetry: NOOP_TELEMETRY_CONTEXT,
  value<T>(): T | undefined {
    return undefined;
  },
  toString() {
    return "[Context BACKGROUND_CONTEXT]";
  },
};

interface ActiveRunContext {
  role: AgentRole;
  consumerId: string;
  runDir: string;
  repo: WorldRepo;
  wt: WorkingTree;
  initialFiles: Record<string, string>;
  /** 本任务累计写入/修改过的所有文件（增量发布后会移出 wt.touched，但仍保留于此供 requiredFiles 检查） */
  everTouched: Set<string>;
  /** 若本任务期间已通过实时增量发布提交过干净产物，记录最新提交 ID */
  lastPublishedCommitId?: string;
  /** 每次阶段性产物通过确定性闸门（0 errors 且无并行冲突）时实时通知服务端挂载并广播前端 */
  onIncrementalCommit?: (touched: string[]) => Promise<void> | void;
  /** 防战役切换竞态：返回 true 时禁止向仓库提交过期任务产物 */
  isStale?: () => boolean;
  /** 读取服务端“活”的世界编译结果（其他 Agent 并行提交后会即时更新），检查与接缝信息永远基于最新世界 */
  getCompiled: () => CompiledWorld;
  runtime?: WorldRuntimeState;
  getInFlightChunks?: () => Set<string>;
  onPrioritizeMap?: () => void;
  targetCheckPath?: string;
  requiredFiles: string[];
  sink: TraceSink;
  lastError: string;
  /** 已发出的收尾提醒次数 */
  nudges: number;
  /** 防死循环/预算失控熔断器（A-8.1） */
  loopGuard: RunLoopGuard;
  /** 本次运行关联的角色会话引用（用于追踪 token 用量与轮转） */
  session?: RoleSession;
  /** 致命 LLM 鉴权/余额错误回调 */
  onFatalLlmError?: (notice: LlmErrorNotice) => void;
  /** 本次运行是否已触发致命 LLM 错误 */
  fatalLlmError?: LlmErrorNotice | null;
  /** 上一次收尾提醒时的工作区签名：Agent 在提醒后未做任何改动就再次结束，视为它主动收尾 */
  lastNudgeSignature?: string;
  /** 冲突变基后的基线内容（文件 -> 视为“基线”的内容） */
  rebasedBase: Record<string, string | undefined>;
  /** 是否已由外部优雅断开/中止流程强制终止 */
  aborted?: boolean;
}

export const PI_COMPACTION_POLICY = {
  enabled: true,
  reserveTokens: 16_384,
  keepRecentTokens: 16_384,
  backgroundTokens: 32_768,
} as const;

export const PI_HARNESS_SETTINGS = {
  // timeoutMs 是首字节超时（流式响应开始后不再计时），用于发现挂死的连接，而不是限制生成长度
  stream: { timeoutMs: 120_000, maxRetries: 1 },
  retry: { enabled: true, maxRetries: 1, baseDelayMs: 1_500 },
  compaction: PI_COMPACTION_POLICY,
  afterFailedRun: "continue" as const,
} as const;

/** bash 未显式给出 timeout 时的默认值（Agent 可以自行传入任意更长的 timeout） */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 60;

interface RoleSession {
  campaignId: string;
  role: AgentRole;
  slot: number;
  workspaceDir: string;
  conversationId: ConversationId | null;
  modelId: string;
  apiMode?: LLMApiMode;
  instructions: string;
  queue: Promise<void>;
  pending: number;
  disposed: boolean;
  /** 该会话自创建/上次轮转以来完成的任务数（用于 A-8.4 Builder 轮转） */
  tasksCompleted: number;
  /** 最近一次模型回复的输入 token 总量（含 cacheRead，用于 A-8.4 轮转） */
  lastInputTokens: number;
}

type ActiveConversationHandle = Awaited<ReturnType<Harness["createConversation"]>>;

const activeRuns = new Map<ConversationId, ActiveRunContext>();
const activeConversations = new Map<ConversationId, ActiveConversationHandle>();
const roleSessions = new Map<string, RoleSession>();
const sharedModels = createConfiguredModels(getLLMConfigFromEnv());
let harnessPromise: Promise<Harness> | null = null;
let abortEpoch = 0;

export function emitTrace(
  sink: TraceSink,
  agent: TraceEvent["agent"],
  action: string,
  detail: string,
  status: TraceEvent["status"] = "ok",
): void {
  sink({
    id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    agent,
    action,
    detail,
    status,
  });
}

export function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "DEEPSEEK_API_KEY" || /_API_KEY$/i.test(k) || /^API_KEY$/i.test(k)) continue;
    clean[k] = v;
  }
  // 强制非交互模式，保证 Agent 自动批准执行时不会被终端交互提示挂死
  clean.CI = "true";
  clean.NONINTERACTIVE = "1";
  clean.GIT_TERMINAL_PROMPT = "0";
  clean.PAGER = "cat";
  return clean;
}

export function checkBashCommandSafety(command: string, runDir: string, repoRoot: string): { ok: true } | { ok: false; reason: string } {
  const cmd = command.trim();
  if (!cmd) return { ok: false, reason: "空命令被拒绝" };
  if (/(?:^|[\s/'"])\.env(?:\b|$)/i.test(cmd)) {
    return { ok: false, reason: "禁止通过 bash 访问 .env 文件" };
  }
  // 放行代码文本里常见的 `"../sdk"` / `"../../sdk"` 导入字面量，以及普通引号内的地图点号字符串（如 `"...."` / `"..B.."`）；
  // 仍严格拦截真正的目录穿越（`../`、`/..`、以及独立 shell 路径词元 `..` 如 `cd ..` / `ls ..`）。
  const cmdWithoutSdkImport = cmd.replace(/(['"])(?:\.\.\/){1,2}sdk(?:\/[A-Za-z0-9._-]+)?\1/g, "$1__sdk__$1");
  const hasSlashParentRef = /(?:^|[\s/'";|&=(])\.\.[\\/]|[\\/]\.\.(?:[\s/'";|&)]|$)/.test(cmdWithoutSdkImport);
  const hasStandaloneParentArg = /(?:^|[\s;|&(])\.\.(?:[\s;|&)]|$)/.test(cmdWithoutSdkImport);
  if (hasSlashParentRef || hasStandaloneParentArg) {
    return { ok: false, reason: "禁止通过 bash 使用 '..' 越出隔离工作区" };
  }
  if (/\b(printenv|env)\b|DEEPSEEK_API_KEY|\$\{?[A-Z0-9_]*API_KEY\}?/i.test(cmd)) {
    return { ok: false, reason: "禁止通过 bash 读取敏感环境变量" };
  }
  if (/(?:^|[\s;=])~(?:\/|[\s;]|$)/.test(cmd)) {
    return { ok: false, reason: "禁止通过 bash 访问用户主目录 (~)" };
  }
  const normRunDir = path.resolve(runDir);
  const normRepoRoot = path.resolve(repoRoot);
  if (cmd.includes(normRepoRoot) && !cmd.includes(normRunDir)) {
    return { ok: false, reason: "禁止通过 bash 访问主仓库绝对路径" };
  }
  // 拒绝指向隔离目录之外的系统绝对路径（放行 /dev/null、/bin/*、/usr/bin/* 以及 grep/sed 里的非系统斜杠模式）
  const blockedSystemPrefixes = [
    "/Users/", "/home/", "/etc/", "/var/", "/tmp/", "/private/",
    "/System/", "/Library/", "/opt/", "/Volumes/", "/root/", "/proc/", "/sys/",
  ];
  const absMatches = cmd.match(/(?:^|[\s'"])(\/[A-Za-z0-9._~/-]+)/g) ?? [];
  for (const raw of absMatches) {
    const p = raw.trim().replace(/^['"]/, "");
    if (p === "/dev/null" || p.startsWith("/bin/") || p.startsWith("/usr/bin/")) continue;
    const isSystemPath = blockedSystemPrefixes.some((pref) => p.startsWith(pref) || p === pref.slice(0, -1));
    if (!isSystemPath) continue;
    const resolved = path.resolve(p);
    if (resolved !== normRunDir && !resolved.startsWith(normRunDir + path.sep)) {
      return { ok: false, reason: `禁止通过 bash 访问隔离工作区外的绝对路径："${p}"` };
    }
  }
  return { ok: true };
}

function isSymlinkEscapingRoot(runDir: string, absPath: string): boolean {
  const realRoot = fs.existsSync(runDir) ? fs.realpathSync(runDir) : path.resolve(runDir);
  let cursor = absPath;
  while (true) {
    if (fs.existsSync(cursor)) {
      const realTarget = fs.realpathSync(cursor);
      const rel = path.relative(realRoot, realTarget);
      return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

function extractOutputText(output: ToolExecutionResult["output"]): string {
  if (!output) return "";
  if (typeof output === "string") return output;
  return output
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function syncWorkspaceFromWorkingTree(wt: WorkingTree, workspaceDir: string): void {
  fs.mkdirSync(workspaceDir, { recursive: true });
  const expectedFiles = new Set<string>();
  for (const [rel, content] of Object.entries(wt.files)) {
    const safe = resolveSafeWorkspacePath(workspaceDir, rel);
    if (!safe.ok || !safe.relPath) continue;
    expectedFiles.add(safe.relPath);
    fs.mkdirSync(path.dirname(safe.absPath), { recursive: true });
    if (fs.existsSync(safe.absPath)) {
      try {
        if (fs.readFileSync(safe.absPath, "utf8") === content) continue;
      } catch {
        /* overwrite on read error */
      }
    }
    fs.writeFileSync(safe.absPath, content, "utf8");
  }

  // 清理工作区中不属于当前 repo 快照的残留文件（如上次未通过闸门的草稿或已回滚文件）
  const prune = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        prune(full);
        try {
          if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
        } catch {
          /* ignore */
        }
      } else if (ent.isFile()) {
        const rel = path.relative(workspaceDir, full).split(path.sep).join("/");
        if (!expectedFiles.has(rel)) {
          try {
            fs.rmSync(full, { force: true });
          } catch {
            /* ignore */
          }
        }
      }
    }
  };
  prune(workspaceDir);
}

/** 将指定工作区目录干净回滚至仓库当前 HEAD 快照（恢复被半途修改的文件并清除未提交的新建草稿） */
export function rollbackWorkspaceToRepoHead(repo: WorldRepo, workspaceDir: string): void {
  syncWorkspaceFromWorkingTree(repo.checkoutWorkingTree(), workspaceDir);
}

/**
 * 优雅中止全部在途 Agent 任务：
 * 1. 立即触发熔断标记并调用 pi-durable `conversation.abort(..., { background: true })` 切断在途 LLM HTTP 流；
 * 2. 清空受影响会话的 `conversationId`，避免半途打断的工具轮次污染后续对话；
 * 3. 将工作区目录回滚至 `repo.head` 最新干净快照，不留任何编辑到一半的草稿文件。
 */
export async function abortActiveAgentRuns(
  reason = "前端页面已关闭，中止在途 LLM 调用并回滚未提交草稿",
): Promise<{ abortedCount: number; rolledBackDirs: string[] }> {
  abortEpoch += 1;
  const entries = [...activeRuns.entries()];
  const abortPromises: Promise<unknown>[] = [];
  const rolledBackSet = new Set<string>();

  for (const [convId, runCtx] of entries) {
    runCtx.aborted = true;
    runCtx.lastError = reason;
    runCtx.loopGuard.tripFatal(reason);
    if (runCtx.session) {
      runCtx.session.conversationId = null;
    }
    emitTrace(runCtx.sink, runCtx.role, "abort-run", reason, "warn");
    const conv = activeConversations.get(convId);
    if (conv) {
      abortPromises.push(
        conv.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => undefined),
      );
    }
  }

  if (abortPromises.length > 0) {
    await Promise.allSettled(abortPromises);
  }

  for (const [, runCtx] of entries) {
    if (runCtx.session?.disposed) continue;
    try {
      rollbackWorkspaceToRepoHead(runCtx.repo, runCtx.runDir);
      rolledBackSet.add(runCtx.runDir);
    } catch {
      /* ignore rollback fs errors on already-removed dir */
    }
  }

  return {
    abortedCount: entries.length,
    rolledBackDirs: [...rolledBackSet],
  };
}

/** 清理指定战役下的所有持久化角色会话及其工作区目录 */
export function disposeCampaignSessions(campaignId: string): void {
  for (const [key, sess] of [...roleSessions.entries()]) {
    if (sess.campaignId === campaignId) {
      sess.disposed = true;
      roleSessions.delete(key);
    }
  }
  const campaignDir = path.join(getCacheDir(), "worlds", "campaigns", campaignId);
  try {
    fs.rmSync(campaignDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function isCommittableWorldModulePath(rel: string): boolean {
  return (
    rel === "map/regions.ts" ||
    rel === "bible/story.ts" ||
    /^map\/chunks\/c_-?\d+_-?\d+\.chunk\.ts$/.test(rel) ||
    /^assets\/[^/]+\.ts$/.test(rel) ||
    /^mechanics\/[^/]+\.ts$/.test(rel) ||
    /^encounters\/[^/]+\.ts$/.test(rel) ||
    /^ui\/[^/]+\.ts$/.test(rel) ||
    /^actors\/[^/]+\.ts$/.test(rel) ||
    /^features\/[^/]+\.ts$/.test(rel)
  );
}

function syncAllEligibleFiles(runCtx: ActiveRunContext): void {
  if (!fs.existsSync(runCtx.runDir)) return;
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = path.relative(runCtx.runDir, full).split(path.sep).join("/");
        if (!canWrite(runCtx.role, rel).ok) continue;
        // 忽略 Agent 在 bash 中生成的临时草稿文件（如 map/chunks/_ov.txt、_rows.txt），绝不提交进世界仓库
        if (!isCommittableWorldModulePath(rel)) continue;
        const diskContent = fs.readFileSync(full, "utf8");
        const initialContent = runCtx.initialFiles[rel];
        if (initialContent === undefined || initialContent !== diskContent || runCtx.wt.touched.has(rel)) {
          runCtx.wt.write(rel, diskContent);
        }
      }
    }
  };
  walk(runCtx.runDir);
}

/** 本次任务需要检查的全部文件：所有尚未发布的改动文件 + 尚未写入的必需文件 */
function currentCheckTargets(runCtx: ActiveRunContext): string[] {
  const set = new Set<string>();
  for (const f of runCtx.requiredFiles) {
    if (!runCtx.everTouched.has(f) || runCtx.wt.touched.has(f)) set.add(f);
  }
  if (runCtx.targetCheckPath && (!runCtx.everTouched.has(runCtx.targetCheckPath) || runCtx.wt.touched.has(runCtx.targetCheckPath))) {
    set.add(runCtx.targetCheckPath);
  }
  for (const f of runCtx.wt.touched) set.add(f);
  return [...set];
}

/**
 * 实时增量上架：当工作区全部未发布改动已通过确定性闸门（0 errors 且无并行写冲突）时，
 * 立刻原子提交并通知服务端热挂载广播（例如 map/regions.ts 一落盘，小地图瞬间点亮且 4 个并行 Builder 立刻开始铺路，
 * 玩家无需干等整个长任务结束）。
 */
async function tryIncrementalPublish(runCtx: ActiveRunContext): Promise<string[]> {
  if (!runCtx.onIncrementalCommit || runCtx.isStale?.() || runCtx.aborted || runCtx.loopGuard.tripped) return [];
  if (runCtx.wt.touched.size === 0) return [];
  if (detectConflicts(runCtx).length > 0) return [];

  const dirty = [...runCtx.wt.touched].filter(
    (f) => runCtx.wt.files[f] !== runCtx.repo.readFile(f) || !(f in runCtx.wt.files),
  );
  if (dirty.length === 0) {
    for (const f of [...runCtx.wt.touched]) {
      runCtx.everTouched.add(f);
      runCtx.wt.touched.delete(f);
    }
    return [];
  }

  const commit = runCtx.repo.commitWorkingTree(
    runCtx.wt,
    `${runCtx.role}: live-publish ${dirty.join("+")}`,
    runCtx.role,
    "probation",
  );
  runCtx.lastPublishedCommitId = commit.id;
  for (const f of dirty) {
    const content = runCtx.wt.files[f];
    runCtx.everTouched.add(f);
    runCtx.rebasedBase[f] = content;
    runCtx.initialFiles[f] = content ?? "";
    runCtx.wt.touched.delete(f);
  }
  for (const f of [...runCtx.wt.touched]) {
    runCtx.everTouched.add(f);
    runCtx.wt.touched.delete(f);
  }

  emitTrace(
    runCtx.sink,
    "gate",
    `live-publish ${commit.id.slice(0, 8)}`,
    `✔ 阶段产物通过闸门并实时上架：${dirty.join(", ")}`,
    "ok",
  );
  await runCtx.onIncrementalCommit(dirty);
  return dirty;
}

/**
 * 检测并行冲突：某个被本任务改动的文件，在本任务开始之后又被其他 Agent 提交了不同内容。
 */
function detectConflicts(runCtx: ActiveRunContext): string[] {
  const out: string[] = [];
  for (const f of runCtx.wt.touched) {
    const base = f in runCtx.rebasedBase ? runCtx.rebasedBase[f] : runCtx.repo.readFile(f, runCtx.wt.baseCommitId);
    const head = runCtx.repo.readFile(f);
    if (head !== base && head !== runCtx.wt.files[f]) out.push(f);
  }
  return out;
}

/** 把冲突文件变基到 HEAD 最新版本（写回工作区），让 Agent 在最新内容上重新施加自己的修改 */
function rebaseConflicts(runCtx: ActiveRunContext, files: string[]): void {
  for (const f of files) {
    const head = runCtx.repo.readFile(f);
    runCtx.rebasedBase[f] = head;
    const safe = resolveSafeWorkspacePath(runCtx.runDir, f);
    if (!safe.ok) continue;
    if (head === undefined) {
      fs.rmSync(safe.absPath, { force: true });
      delete runCtx.wt.files[f];
    } else {
      fs.mkdirSync(path.dirname(safe.absPath), { recursive: true });
      fs.writeFileSync(safe.absPath, head, "utf8");
      runCtx.wt.files[f] = head;
    }
    runCtx.initialFiles[f] = head ?? "";
  }
}

function workspaceSignature(runCtx: ActiveRunContext, extra: string): string {
  const h = crypto.createHash("sha1");
  for (const f of [...runCtx.wt.touched].sort()) {
    h.update(f);
    h.update("\0");
    h.update(runCtx.wt.files[f] ?? "<deleted>");
    h.update("\0");
  }
  h.update(extra);
  return h.digest("hex");
}

/** 结合当前运行态标志位校验新写入的区块：防止新生成的重逢实体误复用已为 true 的 disappearIfFlag 而一出场就隐身 */
async function checkWithRuntimeDiagnostics(runCtx: ActiveRunContext, targets?: string[]) {
  const chk = await checkWorkingTree(runCtx.wt, targets, runCtx.getCompiled());
  const activeFlags = new Set(runCtx.runtime?.player.flags ?? []);
  if (activeFlags.size === 0) return chk;
  const touchedChunks = [...runCtx.wt.touched].filter((f) => /^map\/chunks\/c_-?\d+_-?\d+\.chunk\.ts$/.test(f));
  if (touchedChunks.length === 0) return chk;
  const extraErrors: { severity: "error"; file: string; message: string }[] = [];
  for (const rel of touchedChunks) {
    const m = rel.match(/^map\/chunks\/c_(-?\d+)_(-?\d+)\.chunk\.ts$/);
    if (!m) continue;
    const key = `${Number(m[1])},${Number(m[2])}`;
    const ch = chk.compiled.chunks[key];
    if (!ch) continue;
    for (const ent of ch.entities ?? []) {
      if (!ent.disappearIfFlag || !activeFlags.has(ent.disappearIfFlag)) continue;
      if (runCtx.runtime?.departedEntityIds.has(ent.id)) continue;
      extraErrors.push({
        severity: "error",
        file: rel,
        message: `实体「${ent.name}」(${ent.id}) 设置了 disappearIfFlag="${ent.disappearIfFlag}"，但该标记在当前世界已经是 true，会导致实体一生成就隐身！请改为本幕专属的新标记名（如 "flag_${ent.id}_left"）。`,
      });
    }
  }
  if (extraErrors.length === 0) return chk;
  return {
    ...chk,
    ok: false,
    diagnostics: [...chk.diagnostics, ...extraErrors],
  };
}

/**
 * 获取包含当前工作区未提交草稿（如刚刚写入的 map/regions.ts、bible/story.ts）的有效 CompiledWorld，
 * 让 gsk_wire_dialogue / gsk_prioritize_map / gsk_world_state 在 Director 尚未 commit 时也能准确解析新规划的区域！
 */
async function getEffectiveCompiled(runCtx?: ActiveRunContext): Promise<CompiledWorld> {
  if (!runCtx) return { regions: null, story: null, chunks: {} };
  const base = runCtx.getCompiled();
  syncAllEligibleFiles(runCtx);
  const draftTargets: string[] = [];
  if (runCtx.wt.read("map/regions.ts") && (runCtx.wt.touched.has("map/regions.ts") || !base.regions)) {
    draftTargets.push("map/regions.ts");
  }
  if (runCtx.wt.read("bible/story.ts") && (runCtx.wt.touched.has("bible/story.ts") || !base.story)) {
    draftTargets.push("bible/story.ts");
  }
  for (const rel of runCtx.wt.touched) {
    if (/^map\/chunks\/c_-?\d+_-?\d+\.chunk\.ts$/.test(rel) && runCtx.wt.read(rel)) {
      draftTargets.push(rel);
    }
  }
  if (draftTargets.length === 0) return base;
  try {
    const chk = await checkWorkingTree(runCtx.wt, draftTargets, base);
    return chk.compiled;
  } catch {
    return base;
  }
}

function createGensokyoExtension() {
  const gskCheckTool = defineTool({
    name: "gsk_check",
    description:
      "Run the deterministic Gensokyo compiler and validator (QuickJS sandbox + regions/story/chunks/assets/mechanics/encounters/ui validation + shrine origin protection) on the current workspace or a specific relative file path (always includes all dirty sibling edits).",
    parameters: obj(
      {
        path: opt(str({ description: "Optional relative file or directory path, e.g. 'map/chunks/c_1_0.chunk.ts'" })),
      },
      { open: true },
    ),
    async execute(args, api) {
      const runCtx = activeRuns.get(api.conversationId);
      if (!runCtx) {
        return { isError: true, output: [{ type: "text", text: "Error: no active Gensokyo run context" }] };
      }
      syncAllEligibleFiles(runCtx);
      // A-1: 永远并入 runCtx.wt.touched 中的所有未提交改动文件，防止编辑邻块 c_0_-4 后单独检查 c_0_-5 时仍命中陈旧编译缓存
      const targetSet = new Set<string>(currentCheckTargets(runCtx));
      if (args.path && args.path.trim()) {
        const safe = resolveSafeWorkspacePath(runCtx.runDir, args.path);
        if (!safe.ok) {
          return { isError: true, output: [{ type: "text", text: `Error: ${safe.reason}` }] };
        }
        if (safe.relPath) targetSet.add(safe.relPath);
      }
      const targets = [...targetSet];
      const chk = await checkWithRuntimeDiagnostics(runCtx, targets.length ? targets : undefined);
      const report = formatDiagnosticsReport(chk.diagnostics);
      let breakerNote = "";
      if (!chk.ok) {
        runCtx.lastError = report;
        const guardRes = runCtx.loopGuard.recordCheckError(report);
        if (guardRes.tripped) {
          runCtx.lastError = guardRes.reason ?? report;
          emitTrace(runCtx.sink, runCtx.role, "circuit-breaker", runCtx.lastError, "err");
          breakerNote = `\n⛔ ${runCtx.lastError}。请立即停止重试并结束本轮回复。`;
        }
      } else {
        runCtx.loopGuard.recordCheckSuccess();
      }
      const checkedAllTouched = [...runCtx.wt.touched].every((f) => targets.includes(f));
      let publishNote = "";
      if (chk.ok && checkedAllTouched) {
        const published = await tryIncrementalPublish(runCtx);
        if (published.length > 0) {
          publishNote = `\n✔ 已实时上架给玩家：${published.join(", ")}`;
        }
      }
      return {
        isError: !chk.ok,
        output: [{ type: "text", text: `${report}${publishNote}${breakerNote}` }],
      };
    },
  });

  const gskNeighborsTool = defineTool({
    name: "gsk_neighbors",
    description: "Inspect neighboring chunks' boundary passable coordinates and roads around chunk (cx, cy).",
    parameters: obj(
      {
        cx: int({ description: "Chunk X coordinate" }),
        cy: int({ description: "Chunk Y coordinate" }),
      },
      { open: true },
    ),
    async execute(args, api) {
      const runCtx = activeRuns.get(api.conversationId);
      const compiled = runCtx?.getCompiled() ?? { regions: null, story: null, chunks: {} };
      return {
        output: [{ type: "text", text: describeNeighborSeams(args.cx, args.cy, compiled) }],
      };
    },
  });

  const gskWorldStateTool = defineTool({
    name: "gsk_world_state",
    description:
      "Inspect live player snapshot (exact coords, facing, flags, inventory, clues, gauges), unread event queue, NPC cast relocations, and map generation status. Optionally pass regionId or cx/cy to check whether a destination chunk is generated.",
    parameters: obj(
      {
        regionId: opt(str({ description: "Optional region id from map/regions.ts to inspect map status" })),
        cx: opt(int({ description: "Optional chunk X coordinate to inspect" })),
        cy: opt(int({ description: "Optional chunk Y coordinate to inspect" })),
      },
      { open: true },
    ),
    async execute(args, api) {
      const runCtx = activeRuns.get(api.conversationId);
      const compiled = await getEffectiveCompiled(runCtx);
      const inFlight = runCtx?.getInFlightChunks?.() ?? new Set<string>();
      const parts: string[] = [];
      if (runCtx?.runtime) {
        const brief = runCtx.runtime.formatAgentContextBrief(runCtx.consumerId, compiled, inFlight);
        parts.push(brief.text);
        if (args.regionId || (args.cx !== undefined && args.cy !== undefined)) {
          parts.push(runCtx.runtime.inspectDestination(compiled, inFlight, {
            regionId: args.regionId,
            cx: args.cx,
            cy: args.cy,
          }));
        }
      } else {
        parts.push(`已生成区块：${Object.keys(compiled.chunks).join(", ") || "无"}`);
      }
      return { output: [{ type: "text", text: parts.join("\n\n") }] };
    },
  });

  const gskWireDialogueTool = defineTool({
    name: "gsk_wire_dialogue",
    description:
      "Validate and wire a rich dialogue tree with world consequences (entityLeaves, npcGoesTo, createLead, prioritizeDestination, effects). Checks dialogue reachability, resolves targetRegion -> coordinates, checks if destination chunks are generated, queues priority map generation, and returns a clean TypeScript snippet ready for defineChunk.",
    parameters: obj(
      {
        cx: int({ description: "Chunk X coordinate where this entity lives" }),
        cy: int({ description: "Chunk Y coordinate where this entity lives" }),
        entityId: str({ description: "Entity id" }),
        entityName: opt(str({ description: "Entity display name" })),
        actorId: opt(str({ description: "Canonical character id across chunks, e.g. 'marisa'" })),
        disappearIfFlag: opt(str({ description: "Optional flag name that hides/removes this entity once set" })),
        appearIfFlag: opt(str({ description: "Optional flag name required for this entity to appear" })),
        afterDialogue: opt(str({ description: "Optional short follow-up line after completion" })),
        dialogue: arr(unknown(), { description: "DialogueNode[] array; choices may include entityLeaves, npcGoesTo, createLead, prioritizeDestination, and/or effects[]" }),
      },
      { open: true },
    ),
    async execute(args, api) {
      const runCtx = activeRuns.get(api.conversationId);
      const compiled = await getEffectiveCompiled(runCtx);
      const inFlight = runCtx?.getInFlightChunks?.() ?? new Set<string>();
      const res = wireDialogueForAgent(
        args as unknown as WireDialogueInput,
        compiled,
        runCtx?.runtime,
        inFlight,
        runCtx?.onPrioritizeMap,
      );
      return {
        isError: !res.ok,
        output: [{ type: "text", text: formatWireDialogueReport(res) }],
      };
    },
  });

  const gskPrioritizeMapTool = defineTool({
    name: "gsk_prioritize_map",
    description:
      "Prioritize background generation of chunks along the connected path toward a target region or chunk coordinate (useful when a quest, rumor, or NPC points the player in a specific direction).",
    parameters: obj(
      {
        regionId: opt(str({ description: "Target region id from map/regions.ts" })),
        cx: opt(int({ description: "Optional explicit target chunk X" })),
        cy: opt(int({ description: "Optional explicit target chunk Y" })),
        reason: str({ description: "Why this direction/destination should be prioritized" }),
      },
      { open: true },
    ),
    async execute(args, api) {
      const runCtx = activeRuns.get(api.conversationId);
      const compiled = await getEffectiveCompiled(runCtx);
      const inFlight = runCtx?.getInFlightChunks?.() ?? new Set<string>();
      if (!runCtx?.runtime) {
        return { output: [{ type: "text", text: "当前运行环境未挂载地图优先调度器。" }] };
      }
      const added = runCtx.runtime.addPriorityDestination(compiled, {
        regionId: args.regionId,
        chunk: args.cx !== undefined && args.cy !== undefined ? [args.cx, args.cy] : undefined,
        reason: args.reason,
        priority: 94,
        source: "agent_tool",
      });
      if (!added) {
        return {
          isError: true,
          output: [{ type: "text", text: runCtx.runtime.inspectDestination(compiled, inFlight, { regionId: args.regionId, cx: args.cx, cy: args.cy }) }],
        };
      }
      runCtx.onPrioritizeMap?.();
      const info = runCtx.runtime.inspectDestination(compiled, inFlight, {
        regionId: added.regionId,
        cx: added.targetChunk[0],
        cy: added.targetChunk[1],
      });
      return {
        output: [{ type: "text", text: `✔ 已加入地图优先预热队列（优先级 ${added.priority}）：\n${info}` }],
      };
    },
  });

  const toolHooks = hook(ToolTask, {
    async beforeTool(call, api) {
      const runCtx = activeRuns.get(api.conversationId);
      if (!runCtx) return undefined;
      const check = checkRunExecutionAllowed(runCtx.loopGuard, {
        agentsPaused: runCtx.runtime?.agentsPaused,
        fatalLlmError: runCtx.fatalLlmError ?? (runCtx.runtime?.llmError?.fatal ? runCtx.runtime.llmError : null),
        recordToolCall: true,
      });
      if (!check.allowed) {
        runCtx.lastError = check.reason;
        emitTrace(runCtx.sink, runCtx.role, check.paused ? "paused-abort" : "circuit-breaker", check.reason, check.paused ? "warn" : "err");
        return { block: `已中止执行（${check.reason}），请立即结束回复，不要继续调用工具。` };
      }
      const args = (call.arguments ?? {}) as Record<string, unknown>;

      if (call.name === "read" || call.name === "write" || call.name === "edit") {
        const rawPath = String(args.path ?? "");
        const safe = resolveSafeWorkspacePath(runCtx.runDir, rawPath);
        if (!safe.ok) {
          emitTrace(runCtx.sink, runCtx.role, `${call.name}(${rawPath})`, safe.reason, "warn");
          return { block: safe.reason };
        }
        if (isSymlinkEscapingRoot(runCtx.runDir, safe.absPath)) {
          const reason = `符号链接指向工作区之外，已拦截："${rawPath}"`;
          emitTrace(runCtx.sink, runCtx.role, `${call.name}(${rawPath})`, reason, "warn");
          return { block: reason };
        }
        if (call.name === "write" || call.name === "edit") {
          const perm = canWrite(runCtx.role, safe.relPath);
          if (!perm.ok) {
            const reason = perm.reason ?? "Permission denied";
            emitTrace(runCtx.sink, runCtx.role, `${call.name}(${safe.relPath})`, reason, "warn");
            return { block: reason };
          }
        }
        emitTrace(runCtx.sink, runCtx.role, `${call.name}(${safe.relPath})`, "执行工具…", "run");
        return undefined;
      }

      if (call.name === "bash") {
        const cmd = String(args.command ?? "");
        const safeBash = checkBashCommandSafety(cmd, runCtx.runDir, getAppRoot());
        if (!safeBash.ok) {
          emitTrace(runCtx.sink, runCtx.role, `bash(${cmd.slice(0, 60)})`, safeBash.reason, "warn");
          return { block: safeBash.reason };
        }
        emitTrace(runCtx.sink, runCtx.role, `bash(${cmd.slice(0, 80)})`, "执行命令…", "run");
        const rawTimeout = typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0
          ? args.timeout
          : DEFAULT_BASH_TIMEOUT_SECONDS;
        if (args.timeout !== rawTimeout) {
          return { arguments: { command: cmd, timeout: rawTimeout } };
        }
        return undefined;
      }

      emitTrace(
        runCtx.sink,
        runCtx.role,
        `${call.name}(${JSON.stringify(args).slice(0, 80)})`,
        "执行工具…",
        "run",
      );
      return undefined;
    },

    async afterTool(call, result, api) {
      const runCtx = activeRuns.get(api.conversationId);
      if (!runCtx) return undefined;
      const args = (call.arguments ?? {}) as Record<string, unknown>;
      const baseText = extractOutputText(result.output);
      const diagText = (result.diagnostics ?? []).map((d) => d.message).join(" | ");
      const effectiveText = baseText || diagText;

      if ((call.name === "write" || call.name === "edit") && !result.isError) {
        const safe = resolveSafeWorkspacePath(runCtx.runDir, String(args.path ?? ""));
        if (safe.ok && canWrite(runCtx.role, safe.relPath).ok && fs.existsSync(safe.absPath)) {
          const diskContent = fs.readFileSync(safe.absPath, "utf8");
          runCtx.wt.write(safe.relPath, diskContent);
          runCtx.everTouched.add(safe.relPath);
          const chk = await checkWithRuntimeDiagnostics(runCtx, currentCheckTargets(runCtx));
          const report = formatDiagnosticsReport(chk.diagnostics);
          let breakerNote = "";
          if (!chk.ok) {
            runCtx.lastError = report;
            const guardRes = runCtx.loopGuard.recordCheckError(report);
            if (guardRes.tripped) {
              runCtx.lastError = guardRes.reason ?? report;
              emitTrace(runCtx.sink, runCtx.role, "circuit-breaker", runCtx.lastError, "err");
              breakerNote = `\n⛔ ${runCtx.lastError}。请立即停止重试并结束回复。`;
            }
          } else {
            runCtx.loopGuard.recordCheckSuccess();
          }
          emitTrace(
            runCtx.sink,
            runCtx.role,
            `${call.name}(${safe.relPath})`,
            report.split("\n").slice(-3).join(" | ").slice(0, 260),
            chk.ok ? "ok" : "warn",
          );
          let publishNote = "";
          if (chk.ok) {
            const published = await tryIncrementalPublish(runCtx);
            if (published.length > 0) {
              publishNote = `\n✔ 已实时上架给玩家：${published.join(", ")}${published.includes("map/regions.ts") ? "（后台并行建造师已可同步铺开周边区块）" : ""}`;
            }
          }
          const remaining = runCtx.requiredFiles.filter(
            (f) => !runCtx.wt.touched.has(f) && !runCtx.everTouched.has(f),
          );
          const progressNote = !chk.ok
            ? breakerNote
            : remaining.length > 0
              ? `\n尚余必需文件待写入：${remaining.join(", ")}`
              : "\n所有必需文件均已通过 gsk_check 并上架，可直接结束回复。";
          const combined = `${baseText ? `${baseText}\n` : ""}Auto-check:\n${report}${publishNote}${progressNote}`;
          return {
            ...result,
            output: [{ type: "text", text: combined }],
          };
        }
      }

      const labelArg =
        call.name === "read" || call.name === "write" || call.name === "edit"
          ? String(args.path ?? "")
          : call.name === "bash"
            ? String(args.command ?? "").slice(0, 60)
            : JSON.stringify(args).slice(0, 60);
      const isErr = Boolean(result.isError) || effectiveText.includes("✘ gsk check");
      if (isErr && effectiveText) {
        runCtx.lastError = effectiveText;
      }
      emitTrace(
        runCtx.sink,
        runCtx.role,
        `${call.name}(${labelArg})`,
        (effectiveText || (isErr ? "工具调用失败" : "完成")).split("\n").slice(-3).join(" | ").slice(0, 240),
        isErr ? "warn" : "ok",
      );
      return undefined;
    },
  });

  const generationHooks = hook(GenerationTask, {
    async afterResponse(message, api) {
      const runCtx = activeRuns.get(api.conversationId);
      if (!runCtx) return;
      const text = message.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("")
        .trim();
      if (text) {
        emitTrace(runCtx.sink, runCtx.role, "thought", text.slice(0, 220), "ok");
      }
      const usage = message.usage;
      if (usage && (usage.input > 0 || usage.cacheRead > 0)) {
        const totalIn = usage.input + usage.cacheRead;
        if (runCtx.session) {
          runCtx.session.lastInputTokens = totalIn;
        }
        const pct = totalIn > 0 ? Math.round((usage.cacheRead / totalIn) * 100) : 0;
        emitTrace(
          runCtx.sink,
          runCtx.role,
          "kv-cache",
          `prefix hit ${usage.cacheRead}/${totalIn} tokens (${pct}%), out=${usage.output}`,
          "ok",
        );
      }
      if (message.stopReason === "error" && message.errorMessage) {
        runCtx.lastError = `model_error: ${message.errorMessage}`;
        emitTrace(runCtx.sink, runCtx.role, "llm-error", message.errorMessage.slice(0, 300), "err");
        const fatal = detectFatalLlmError(message.errorMessage);
        if (fatal) {
          runCtx.fatalLlmError = fatal;
          runCtx.loopGuard.tripFatal(fatal.message);
          runCtx.onFatalLlmError?.(fatal);
        }
      }
    },

    async onYield(_answer, api) {
      const runCtx = activeRuns.get(api.conversationId);
      if (!runCtx) return undefined;
      const yieldCheck = checkRunExecutionAllowed(runCtx.loopGuard, {
        agentsPaused: runCtx.runtime?.agentsPaused,
        fatalLlmError: runCtx.fatalLlmError ?? (runCtx.runtime?.llmError?.fatal ? runCtx.runtime.llmError : null),
        recordToolCall: false,
      });
      if (!yieldCheck.allowed) {
        runCtx.lastError = yieldCheck.reason;
        if (yieldCheck.paused) {
          emitTrace(runCtx.sink, runCtx.role, "paused-abort", yieldCheck.reason, "warn");
        }
        return undefined;
      }
      syncAllEligibleFiles(runCtx);

      // A-8.1: 有明确安全熔断上限（最多 4 次 nudge；连续相同错误 >= 3 次或工具调用超上限立即停止）
      const nudge = (reason: string, message: string) => {
        const sig = workspaceSignature(runCtx, reason);
        if (sig === runCtx.lastNudgeSignature) return undefined;
        const nRes = runCtx.loopGuard.recordNudge();
        if (nRes.tripped) {
          runCtx.lastError = nRes.reason ?? reason;
          emitTrace(runCtx.sink, runCtx.role, "circuit-breaker", runCtx.lastError, "err");
          return undefined;
        }
        runCtx.lastNudgeSignature = sig;
        runCtx.nudges = runCtx.loopGuard.nudges;
        emitTrace(runCtx.sink, runCtx.role, `nudge #${runCtx.nudges}`, reason.split("\n").slice(-3).join(" | ").slice(0, 260), "warn");
        return { continue: message };
      };

      const missing = runCtx.requiredFiles.filter(
        (f) => !runCtx.wt.touched.has(f) && !runCtx.everTouched.has(f),
      );
      if (missing.length > 0) {
        runCtx.lastError = `尚未写入目标文件：${missing.join(", ")}`;
        return nudge(runCtx.lastError, `本次任务的目标文件还没有写入：${missing.join(", ")}。请用 write 写入完整代码后再结束。`);
      }

      if (runCtx.wt.touched.size === 0 && runCtx.lastPublishedCommitId) {
        return undefined;
      }

      const conflicts = detectConflicts(runCtx);
      if (conflicts.length > 0) {
        rebaseConflicts(runCtx, conflicts);
        runCtx.lastError = `并行冲突：${conflicts.join(", ")}`;
        return nudge(
          runCtx.lastError,
          `在你创作期间，其他 Agent 也更新了这些文件：${conflicts.join(", ")}。工作区里已换成它们的最新版本，请 read 后在最新内容上重新施加你的修改再结束。`,
        );
      }

      const chk = await checkWithRuntimeDiagnostics(runCtx, currentCheckTargets(runCtx));
      if (chk.ok) return undefined;

      const report = formatDiagnosticsReport(chk.diagnostics);
      runCtx.lastError = report;
      return nudge(report, `gsk check 仍有错误，修复后再结束：\n${report}`);
    },
  });

  const compactionHooks = hook(CompactionTask, {
    async beforeCompact(compaction, api) {
      const runCtx = activeRuns.get(api.conversationId);
      if (runCtx) {
        emitTrace(
          runCtx.sink,
          runCtx.role,
          `auto-compact(${compaction.reason})`,
          `自动压缩早期上下文（${compaction.entries.length} 条记录），保留近期窗口与完整系统指令`,
          "run",
        );
      }
      return undefined;
    },
  });

  return defineExtension<ToolRegistration<any, any>>({
    name: "gensokyo-tools",
    tools: [
      gskCheckTool as ToolRegistration<any, any>,
      gskNeighborsTool as ToolRegistration<any, any>,
      gskWorldStateTool as ToolRegistration<any, any>,
      gskWireDialogueTool as ToolRegistration<any, any>,
      gskPrioritizeMapTool as ToolRegistration<any, any>,
    ],
    hooks: [toolHooks, generationHooks, compactionHooks],
  });
}

export function refreshPiModels(): void {
  configureModelsProvider(sharedModels, getLLMConfigFromEnv());
}

async function getHarness(): Promise<Harness> {
  if (harnessPromise) return harnessPromise;
  harnessPromise = (async () => {
    const isTestEnv = Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";
    const storage = isTestEnv
      ? new MemoryStorage()
      : await (async () => {
          const dir = path.join(getCacheDir(), "pi-durable");
          fs.mkdirSync(dir, { recursive: true });
          return openNodeJsonlStorage(dir, BACKGROUND_CONTEXT);
        })();

    const registry = createRegistry<ToolRegistration<any, any>>();
    registry.install(
      defineExtension<ToolRegistration<any, any>>({
        name: "coding-tools",
        tools: [
          createReadTool() as ToolRegistration<any, any>,
          createWriteTool() as ToolRegistration<any, any>,
          createEditTool() as ToolRegistration<any, any>,
          createBashTool() as ToolRegistration<any, any>,
        ],
      }),
    );
    registry.install(createGensokyoExtension());

    return Harness.open(
      storage,
      {
        models: () => sharedModels,
        registry,
        env: ({ cwd }) =>
          new NodeExecutionEnv({
            cwd: cwd ?? process.cwd(),
            shellEnv: buildSanitizedEnv(),
          }),
        settings: {
          stream: { ...PI_HARNESS_SETTINGS.stream },
          retry: { ...PI_HARNESS_SETTINGS.retry },
          compaction: { ...PI_HARNESS_SETTINGS.compaction },
          afterFailedRun: PI_HARNESS_SETTINGS.afterFailedRun,
        },
        onReport: (report) => {
          console.error(`[pi-durable report] kind=${report.kind}`, report.error);
        },
      },
      BACKGROUND_CONTEXT,
    );
  })();
  return harnessPromise;
}

function getOrCreateRoleSession(
  campaignId: string,
  role: AgentRole,
  instructions: string,
  modelId: string,
  poolSize = 1,
): RoleSession {
  // 同角色可有多个并行会话（如 Builder 池）：各自独立工作区与对话，共享完全相同的 system 前缀（KV 前缀缓存照样命中）
  let best: RoleSession | null = null;
  for (let slot = 0; slot < Math.max(1, poolSize); slot++) {
    const key = `${campaignId}:${role}#${slot}`;
    let sess = roleSessions.get(key);
    if (!sess || sess.disposed || sess.instructions !== instructions) {
      sess = {
        campaignId,
        role,
        slot,
        workspaceDir: path.join(getCacheDir(), "worlds", "campaigns", campaignId, `${role}-${slot}`),
        conversationId: null,
        modelId,
        instructions,
        queue: Promise.resolve(),
        pending: 0,
        disposed: false,
        tasksCompleted: 0,
        lastInputTokens: 0,
      };
      roleSessions.set(key, sess);
    }
    if (!best || sess.pending < best.pending) best = sess;
  }
  return best!;
}

export interface PiAgentTaskResult {
  ok: boolean;
  commitId?: string;
  compiled: CompiledWorld;
  /** 本次提交实际改动的文件（供服务端增量重编译 HEAD） */
  touched?: string[];
  error?: string;
}

export async function runPiAgentTask(opts: {
  campaignId?: string;
  role: AgentRole;
  systemPrompt: string;
  userBrief?: string;
  prepare?: (ctx: { consumerId: string }) => { userBrief: string; skip?: boolean; consumeUpToSeq?: number } | null;
  repo: WorldRepo;
  /** 服务端“活”的世界编译结果读取器 */
  getCompiled: () => CompiledWorld;
  runtime?: WorldRuntimeState;
  getInFlightChunks?: () => Set<string>;
  onPrioritizeMap?: () => void;
  onIncrementalCommit?: (touched: string[]) => Promise<void> | void;
  onFatalLlmError?: (notice: LlmErrorNotice) => void;
  isStale?: () => boolean;
  targetCheckPath?: string;
  requiredFiles?: string[];
  /** 同角色并行会话数（默认 1） */
  poolSize?: number;
  sink: TraceSink;
}): Promise<PiAgentTaskResult> {
  if (opts.isStale?.()) {
    return { ok: false, compiled: opts.getCompiled(), error: "任务已过期或前端页面已关闭，跳过执行" };
  }
  if (opts.runtime?.agentsPaused) {
    return { ok: false, compiled: opts.getCompiled(), error: "后台 Agent 生成已暂停（零兜底）" };
  }
  if (opts.runtime?.llmError?.fatal) {
    return { ok: false, compiled: opts.getCompiled(), error: opts.runtime.llmError.message };
  }
  const cfg = getLLMConfigFromEnv();
  if (!cfg.apiKey) {
    const reason = "未配置 API Key，无法运行 Agent（本系统不提供离线程序化兜底）";
    emitTrace(opts.sink, opts.role, "no-api-key", reason, "warn");
    return { ok: false, compiled: opts.getCompiled(), error: reason };
  }

  const startAbortEpoch = abortEpoch;
  const ephemeral = !opts.campaignId;
  const campaignId = opts.campaignId ?? `ephemeral_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const session = getOrCreateRoleSession(campaignId, opts.role, opts.systemPrompt, cfg.model, opts.poolSize);
  const consumerId = `${opts.role}-${session.slot}`;
  session.pending += 1;

  const runTask = async (): Promise<PiAgentTaskResult> => {
    if (session.disposed) {
      return { ok: false, compiled: opts.getCompiled(), error: "战役会话已切换，已取消旧任务" };
    }
    if (opts.isStale?.() || startAbortEpoch !== abortEpoch) {
      if (ephemeral) disposeCampaignSessions(campaignId);
      return { ok: false, compiled: opts.getCompiled(), error: "任务已过期或前端页面已关闭，已取消排队中的 Agent 任务" };
    }
    if (opts.runtime?.agentsPaused) {
      return { ok: false, compiled: opts.getCompiled(), error: "后台 Agent 生成已暂停（零兜底）" };
    }
    if (opts.runtime?.llmError?.fatal) {
      return { ok: false, compiled: opts.getCompiled(), error: opts.runtime.llmError.message };
    }

    // A-8.4: Builder 持久会话防上下文膨胀轮转（输入 token >= 32k 或累计完成 >= 5 块后自动换新会话）
    if (session.conversationId && shouldRotateRoleSession(opts.role, session)) {
      emitTrace(
        opts.sink,
        opts.role,
        "session-rotate",
        `轮转 ${consumerId} 持久会话防止上下文膨胀（tokens=${session.lastInputTokens}, tasks=${session.tasksCompleted}）`,
        "ok",
      );
      session.conversationId = null;
      session.tasksCompleted = 0;
      session.lastInputTokens = 0;
    }

    const latestCfg = getLLMConfigFromEnv();
    if (!latestCfg.apiKey) {
      const reason = "未配置 API Key，无法运行 Agent（本系统不提供离线程序化兜底）";
      emitTrace(opts.sink, opts.role, "no-api-key", reason, "warn");
      return { ok: false, compiled: opts.getCompiled(), error: reason };
    }
    refreshPiModels();

    const prepared = opts.prepare ? opts.prepare({ consumerId }) : { userBrief: opts.userBrief ?? "" };
    if (!prepared || prepared.skip) {
      return { ok: true, compiled: opts.getCompiled(), commitId: opts.repo.head, touched: [] };
    }
    const userBrief = prepared.userBrief;

    const wt = opts.repo.checkoutWorkingTree();
    const requiredFiles = opts.requiredFiles ?? (opts.targetCheckPath ? [opts.targetCheckPath] : []);
    const label = opts.targetCheckPath ?? requiredFiles.join(", ");

    syncWorkspaceFromWorkingTree(wt, session.workspaceDir);

    let conversationId: ConversationId | null = session.conversationId;
    const runCtx: ActiveRunContext = {
      role: opts.role,
      consumerId,
      runDir: session.workspaceDir,
      repo: opts.repo,
      wt,
      initialFiles: { ...wt.files },
      everTouched: new Set<string>(),
      onIncrementalCommit: opts.onIncrementalCommit,
      onFatalLlmError: opts.onFatalLlmError,
      isStale: opts.isStale,
      getCompiled: opts.getCompiled,
      runtime: opts.runtime,
      getInFlightChunks: opts.getInFlightChunks,
      onPrioritizeMap: opts.onPrioritizeMap,
      targetCheckPath: opts.targetCheckPath,
      requiredFiles,
      sink: opts.sink,
      lastError: "Agent 未能产出通过确定性闸门的代码",
      nudges: 0,
      loopGuard: createRunLoopGuard(),
      session,
      fatalLlmError: null,
      rebasedBase: {},
    };

    let passed = false;
    try {
      const harness = await getHarness();
      let conversation = conversationId ? await harness.conversation(conversationId, BACKGROUND_CONTEXT) : undefined;
      if (!conversation) {
        conversation = await harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: { provider: GENSOKYO_LLM_PROVIDER_ID, modelId: latestCfg.model },
              cwd: session.workspaceDir,
              instructions: session.instructions,
              compaction: { ...PI_COMPACTION_POLICY },
            },
          },
          BACKGROUND_CONTEXT,
        );
        session.conversationId = conversation.id;
        session.modelId = latestCfg.model;
        session.apiMode = latestCfg.apiMode;
        conversationId = conversation.id;
      } else if (session.modelId !== latestCfg.model || session.apiMode !== latestCfg.apiMode) {
        await conversation.configure(
          {
            model: { provider: GENSOKYO_LLM_PROVIDER_ID, modelId: latestCfg.model },
          },
          BACKGROUND_CONTEXT,
        );
        session.modelId = latestCfg.model;
        session.apiMode = latestCfg.apiMode;
      }

      if (opts.isStale?.() || startAbortEpoch !== abortEpoch || session.disposed) {
        session.conversationId = null;
        return { ok: false, compiled: opts.getCompiled(), error: "任务已过期或前端页面已关闭，中止启动 LLM 调用" };
      }

      activeRuns.set(conversation.id, runCtx);
      activeConversations.set(conversation.id, conversation);

      emitTrace(
        opts.sink,
        opts.role,
        "pi-run",
        `Pi Durable 持久会话 (${latestCfg.model}) 处理 ${label}…`,
        "run",
      );

      const submission = await conversation.submit({ type: "input", content: userBrief }, BACKGROUND_CONTEXT);
      const settled = await submission.wait(BACKGROUND_CONTEXT);

      const runCompleted = settled.status === "done" && !runCtx.aborted;
      if (!runCompleted) {
        if (runCtx.aborted) {
          emitTrace(opts.sink, opts.role, "run-aborted", runCtx.lastError.slice(0, 320), "warn");
        } else {
          const live = await harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT);
          if (live?.runFailure) {
            const failMsg = `${live.runFailure.reason}${live.runFailure.detail ? `: ${live.runFailure.detail}` : ""}`;
            runCtx.lastError = failMsg;
            emitTrace(opts.sink, opts.role, `run-${live.runFailure.reason}`, failMsg.slice(0, 320), "err");
            const fatal = detectFatalLlmError(failMsg);
            if (fatal && !runCtx.fatalLlmError) {
              runCtx.fatalLlmError = fatal;
              runCtx.onFatalLlmError?.(fatal);
            }
          } else {
            runCtx.lastError = `Pi run ended with status=${settled.status}`;
            emitTrace(opts.sink, opts.role, "run-unanswered", runCtx.lastError, "err");
          }
        }
      }

      let finalCompiled: CompiledWorld = opts.getCompiled();
      let alreadyPublishedAll = false;
      if (runCompleted && !runCtx.aborted && !opts.isStale?.()) {
        syncAllEligibleFiles(runCtx);

        const missing = requiredFiles.filter((f) => !wt.touched.has(f) && !runCtx.everTouched.has(f));
        if (missing.length > 0) {
          if (runCtx.lastError === "Agent 未能产出通过确定性闸门的代码") {
            runCtx.lastError = `尚未写入必需文件：${missing.join(", ")}`;
          }
        } else if (wt.touched.size > 0) {
          // 闸门检查本次任务改动过的“全部”文件，而不仅是目标文件：顺手写的规则/界面/素材同样要能跑
          const finalChk = await checkWorkingTree(wt, currentCheckTargets(runCtx), opts.getCompiled());
          passed = finalChk.ok && !runCtx.aborted && !opts.isStale?.();
          finalCompiled = finalChk.compiled;
          if (!finalChk.ok) {
            runCtx.lastError = formatDiagnosticsReport(finalChk.diagnostics);
          } else if (passed) {
            // 与提交同步（中间无 await）：检查在本任务期间被其他 Agent 改过的同一文件，避免静默覆盖
            const conflicts = detectConflicts(runCtx);
            if (conflicts.length > 0) {
              passed = false;
              runCtx.lastError = `并行冲突（这些文件在本任务期间被其他 Agent 更新）：${conflicts.join(", ")}`;
            }
          }
        } else if (runCtx.lastPublishedCommitId) {
          passed = true;
          alreadyPublishedAll = true;
          finalCompiled = opts.getCompiled();
        }
      }

      if (!passed) {
        emitTrace(
          opts.sink,
          "gate",
          runCtx.aborted ? "aborted-rollback" : "reject",
          `${requiredFiles.join(", ")} ${runCtx.aborted ? "已中止并回滚未提交草稿" : "未通过确定性闸门（不做兜底）"}：${runCtx.lastError.slice(0, 300)}`,
          "warn",
        );
        return { ok: false, compiled: opts.getCompiled(), error: runCtx.lastError };
      }

      if (alreadyPublishedAll) {
        if (opts.runtime && prepared.consumeUpToSeq !== undefined) {
          opts.runtime.markConsumed(consumerId, prepared.consumeUpToSeq);
        }
        session.tasksCompleted += 1;
        return {
          ok: true,
          commitId: runCtx.lastPublishedCommitId,
          compiled: finalCompiled,
          touched: [],
        };
      }

      const commitLabel = opts.targetCheckPath ?? requiredFiles.join("+");
      const touched = [...wt.touched].filter((f) => wt.files[f] !== opts.repo.readFile(f) || !(f in wt.files));
      const commit = opts.repo.commitWorkingTree(wt, `${opts.role}: live-gen ${commitLabel}`, opts.role, "probation");
      if (opts.runtime && prepared.consumeUpToSeq !== undefined) {
        opts.runtime.markConsumed(consumerId, prepared.consumeUpToSeq);
      }
      emitTrace(
        opts.sink,
        "gate",
        `commit ${commit.id.slice(0, 8)}`,
        `✔ Agent 产物通过闸门并原子挂载：${touched.join(", ") || commitLabel}`,
        "ok",
      );
      session.tasksCompleted += 1;
      return { ok: true, commitId: commit.id, compiled: finalCompiled, touched: [...wt.touched] };
    } catch (e: unknown) {
      passed = false;
      const errMsg = e instanceof Error ? e.message : String(e);
      if (!runCtx.aborted) {
        runCtx.lastError = errMsg;
        const fatal = detectFatalLlmError(errMsg);
        if (fatal && !runCtx.fatalLlmError) {
          runCtx.fatalLlmError = fatal;
          runCtx.onFatalLlmError?.(fatal);
        }
        emitTrace(opts.sink, opts.role, "runtime-error", errMsg.slice(0, 320), "err");
      }
      emitTrace(
        opts.sink,
        "gate",
        runCtx.aborted ? "aborted-rollback" : "reject",
        `${requiredFiles.join(", ")} ${runCtx.aborted ? "已中止并回滚未提交草稿" : "执行异常（不做兜底）"}：${runCtx.lastError.slice(0, 300)}`,
        "warn",
      );
      return { ok: false, compiled: opts.getCompiled(), error: runCtx.lastError };
    } finally {
      if (conversationId) {
        activeRuns.delete(conversationId);
        activeConversations.delete(conversationId);
      }
      if (ephemeral) {
        disposeCampaignSessions(campaignId);
      } else if (!passed && !session.disposed) {
        try {
          rollbackWorkspaceToRepoHead(opts.repo, session.workspaceDir);
        } catch {
          /* ignore rollback fs errors */
        }
      }
    }
  };

  // 按角色会话串行执行：保证同一会话内严格 append-only（最大化 KV 前缀缓存），同时消除同角色文件竞争
  const queued = session.queue.then(runTask, runTask).finally(() => {
    session.pending = Math.max(0, session.pending - 1);
  });
  session.queue = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}
