/**
 * Agent 世界服务端（HTTP + SSE 实时流）。
 *
 * 严格遵守 seed/SEED_SCOPE.md：
 * - 种子仅初始化固定起始博丽神社 (0,0)（无预置 NPC、任务、奖励或外部区域布局）与只读 seed/ 资料。
 * - 所有神社之外的地图区块、NPC、剧情、规则机制与游戏界面均完全由 Agent 实时生成。
 * - 零离线/程序化兜底：未配置 API Key 或 Agent 失败时，诚实返回未生成状态，绝不补造假内容。
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WorldRepo, RepoSnapshot } from "./repo";
import { CompiledWorld, checkWorkingTree } from "./compiler";
import {
  GameIndexEntry, TraceEvent,
  generateChunkWithBuilder, generateGrowthWithRulesmithAndInterface,
  runDirectorCampaignPlan,
} from "./agents";
import { createFixedShrineOriginChunk } from "../shared/world/shrineOrigin";
import { chunkDataToSourceTS } from "../shared/world/serialize";
import { PlayerTelemetryEvent, chunkKey } from "../shared/world/types";
import { getLLMConfigFromEnv } from "./llm";

// 加载本地 .env（若存在）
const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function loadSeedFiles(): Record<string, string> {
  const seedRoot = path.join(process.cwd(), "seed");
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const rel = path.relative(seedRoot, full).replace(/\\/g, "/");
        out[rel] = fs.readFileSync(full, "utf8");
      }
    }
  };
  walk(seedRoot);
  return out;
}

function loadGamesIndex(): GameIndexEntry[] {
  const p = path.join(process.cwd(), "seed", "lore", "games", "index.json");
  if (fs.existsSync(p)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch { /* ignore */ }
  }
  return [];
}

// ───────── 全局会话状态 ─────────
let repo: WorldRepo;
let compiled: CompiledWorld = { regions: null, story: null, chunks: {}, mechanics: {}, panels: {} };
let currentGameId = "th06";
let currentIncidentName = "红雾异变";
const traceHistory: TraceEvent[] = [];
const telemetryLog: PlayerTelemetryEvent[] = [];
const inFlightChunks = new Map<string, Promise<{ ok: boolean; chunk: unknown; error?: string }>>();
const sseClients = new Set<http.ServerResponse>();

function broadcast(event: string, payload: unknown) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

function pushTrace(ev: TraceEvent) {
  traceHistory.push(ev);
  if (traceHistory.length > 120) traceHistory.shift();
  broadcast("trace", ev);
}

/**
 * 初始化固定开场种子：仅挂载 (0,0) 博丽神社固定地形与建筑（零预置实体），
 * 以及只读 seed/ 参考资料。绝不预设外部区域布局、剧本、任务或兜底内容。
 */
function initWorldForGame(gameId: string) {
  const games = loadGamesIndex();
  const game = games.find((g) => g.id === gameId) ?? games[0];
  currentGameId = game?.id ?? gameId;
  currentIncidentName = game?.incident ?? "异变";

  const files = loadSeedFiles();
  const originChunk = createFixedShrineOriginChunk();
  files["map/chunks/c_0_0.chunk.ts"] = chunkDataToSourceTS(originChunk);

  repo = new WorldRepo(files, `init(${currentGameId}): 固定起始神社`);
  compiled = {
    regions: null,
    story: null,
    chunks: { "0,0": originChunk },
    mechanics: {},
    panels: {},
  };
  inFlightChunks.clear();
  telemetryLog.length = 0;

  pushTrace({
    id: `init_${Date.now()}`,
    ts: Date.now(),
    agent: "system",
    action: `初始化固定开场（${game?.titleZh ?? currentGameId}）`,
    detail: "仅挂载固定起始博丽神社 (0,0)（无预置 NPC、任务或外部地图），其余全部交由 Agent 实时生成",
    status: "ok",
  });
}

initWorldForGame("th06");

function ensureChunk(cx: number, cy: number): Promise<{ ok: boolean; chunk: unknown; error?: string }> {
  const key = chunkKey(cx, cy);
  if (compiled.chunks[key]) {
    return Promise.resolve({ ok: true, chunk: compiled.chunks[key] });
  }
  if (!getLLMConfigFromEnv().apiKey) {
    return Promise.resolve({ ok: false, chunk: null, error: "未配置 API Key，无法由 Agent 生成新区块" });
  }
  if (inFlightChunks.has(key)) return inFlightChunks.get(key)!;

  const p = (async () => {
    try {
      const res = await generateChunkWithBuilder(
        cx, cy, repo, compiled, pushTrace, currentGameId, currentIncidentName, false,
      );
      if (res.ok && res.chunk) {
        compiled = res.compiled;
        broadcast("chunk", { chunk: res.chunk, commitId: res.commitId ?? repo.head, commits: repo.log(20) });
        return { ok: true, chunk: res.chunk };
      }
      return { ok: false, chunk: null, error: res.error };
    } finally {
      inFlightChunks.delete(key);
    }
  })();
  inFlightChunks.set(key, p);
  return p;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); }
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

function getPublicLLMInfo() {
  const llmCfg = getLLMConfigFromEnv();
  return {
    hasKey: Boolean(llmCfg.apiKey),
    baseUrl: llmCfg.baseUrl,
    model: llmCfg.model,
    apiMode: llmCfg.apiMode,
  };
}

/** 后台启动 Director 规划 + 在固定起始神社 (0,0) 内布置开场交互实体 */
function kickOffDirectorAndShrineEntities(game: GameIndexEntry) {
  if (!getLLMConfigFromEnv().apiKey) return;
  void (async () => {
    const dirRes = await runDirectorCampaignPlan(game, repo, compiled, pushTrace, telemetryLog);
    if (!dirRes.ok) return;
    compiled = dirRes.compiled;
    broadcast("story", {
      story: compiled.story,
      regions: compiled.regions,
      commits: repo.log(25),
      head: repo.head,
      files: repo.listFiles(),
    });
    const r0 = await generateChunkWithBuilder(
      0, 0, repo, compiled, pushTrace, currentGameId, currentIncidentName, true,
    );
    if (r0.ok && r0.chunk) {
      compiled = r0.compiled;
      broadcast("chunk", { chunk: r0.chunk, commitId: r0.commitId ?? repo.head, commits: repo.log(25) });
    }
  })();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  if (url.pathname === "/api/events" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ head: repo.head })}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (url.pathname === "/api/games" && req.method === "GET") {
    sendJson(res, 200, { games: loadGamesIndex() });
    return;
  }

  if (url.pathname === "/api/state" && req.method === "GET") {
    sendJson(res, 200, {
      gameId: currentGameId,
      compiled,
      commits: repo.log(25),
      head: repo.head,
      stable: repo.stable,
      traces: traceHistory.slice(-40),
      telemetry: telemetryLog.slice(-60),
      files: repo.listFiles(),
      llm: getPublicLLMInfo(),
    });
    return;
  }

  if (url.pathname === "/api/campaign/start" && req.method === "POST") {
    const body = await readJsonBody(req);
    const gameId = String(body.gameId ?? "th06");
    if (!getLLMConfigFromEnv().apiKey) {
      sendJson(res, 400, {
        ok: false,
        error: "请先配置有效的 API Key。本游戏不提供任何离线/程序化内容兜底，新建游戏需要由 Agent 实时生成世界。",
        llm: getPublicLLMInfo(),
      });
      return;
    }

    initWorldForGame(gameId);
    const games = loadGamesIndex();
    const game = games.find((g) => g.id === currentGameId) ?? games[0];
    if (game) {
      kickOffDirectorAndShrineEntities(game);
    }

    sendJson(res, 200, {
      ok: true,
      gameId: currentGameId,
      compiled,
      commits: repo.log(25),
      head: repo.head,
      stable: repo.stable,
      files: repo.listFiles(),
      snapshot: repo.snapshot(),
      llm: getPublicLLMInfo(),
    });
    return;
  }

  if (url.pathname === "/api/chunk/ensure" && req.method === "POST") {
    const body = await readJsonBody(req);
    const cx = Number(body.cx ?? 0);
    const cy = Number(body.cy ?? 0);
    if (!Number.isInteger(cx) || !Number.isInteger(cy) || Math.abs(cx) > 8 || Math.abs(cy) > 8) {
      sendJson(res, 400, { ok: false, error: "坐标超出结界范围" });
      return;
    }
    const result = await ensureChunk(cx, cy);
    sendJson(res, 200, {
      ok: result.ok,
      chunk: result.chunk,
      error: result.error,
      head: repo.head,
      commits: repo.log(25),
      files: repo.listFiles(),
      snapshot: result.ok ? repo.snapshot() : undefined,
    });
    return;
  }

  if (url.pathname === "/api/repo/rollback" && req.method === "POST") {
    const body = await readJsonBody(req);
    const targetId = typeof body.targetId === "string" ? body.targetId : undefined;
    const reason = typeof body.reason === "string" ? body.reason : "玩家/守护进程触发回滚";
    const rev = repo.rollback(targetId, reason);
    const wt = repo.checkoutWorkingTree(rev.id);
    const rechecked = await checkWorkingTree(wt);
    compiled = rechecked.compiled;
    pushTrace({
      id: `rb_${Date.now()}`, ts: Date.now(), agent: "gate",
      action: `rollback -> ${rev.id.slice(0, 8)}`,
      detail: reason, status: "warn",
    });
    broadcast("world-reset", {
      compiled, commits: repo.log(25), head: repo.head, stable: repo.stable, files: repo.listFiles(),
    });
    sendJson(res, 200, {
      ok: true, compiled, commits: repo.log(25), head: repo.head, stable: repo.stable,
      files: repo.listFiles(), snapshot: repo.snapshot(),
    });
    return;
  }

  if (url.pathname === "/api/repo/promote" && req.method === "POST") {
    repo.promoteHeadToStable();
    sendJson(res, 200, {
      ok: true, head: repo.head, stable: repo.stable, commits: repo.log(25), snapshot: repo.snapshot(),
    });
    return;
  }

  if (url.pathname === "/api/repo/restore" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (body.snapshot && typeof body.snapshot === "object") {
      repo = WorldRepo.fromSnapshot(body.snapshot as RepoSnapshot);
      const wt = repo.checkoutWorkingTree(repo.head);
      const chk = await checkWorkingTree(wt);
      compiled = chk.compiled;
      if (compiled.story?.gameId) currentGameId = compiled.story.gameId;
      pushTrace({
        id: `restore_${Date.now()}`, ts: Date.now(), agent: "system",
        action: `restore ${repo.head.slice(0, 8)}`,
        detail: "已从本地持久化存档恢复世界仓库与已有内容", status: "ok",
      });
    }
    sendJson(res, 200, {
      ok: true, gameId: currentGameId, compiled, commits: repo.log(25),
      head: repo.head, stable: repo.stable, files: repo.listFiles(), llm: getPublicLLMInfo(),
    });
    return;
  }

  if (url.pathname === "/api/repo/file" && req.method === "GET") {
    const p = url.searchParams.get("path") ?? "AGENTS.md";
    const content = repo.readFile(p);
    sendJson(res, 200, { path: p, content: content ?? null, files: repo.listFiles() });
    return;
  }

  if (url.pathname === "/api/telemetry" && req.method === "POST") {
    const body = await readJsonBody(req);
    const ev: PlayerTelemetryEvent = {
      ts: Date.now(),
      type: (body.type as PlayerTelemetryEvent["type"]) ?? "enter_chunk",
      cx: Number(body.cx ?? 0),
      cy: Number(body.cy ?? 0),
      detail: String(body.detail ?? ""),
    };
    telemetryLog.push(ev);
    if (telemetryLog.length > 200) telemetryLog.shift();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (url.pathname === "/api/growth/unlock" && req.method === "POST") {
    if (!getLLMConfigFromEnv().apiKey) {
      sendJson(res, 400, { ok: false, error: "未配置 API Key，无法生成新机制或新界面" });
      return;
    }
    const body = await readJsonBody(req);
    const mechanic = typeof body.mechanic === "string" ? body.mechanic : undefined;
    const panel = typeof body.panel === "string" ? body.panel : undefined;
    const contextHint = typeof body.contextHint === "string" ? body.contextHint : undefined;

    const resGrowth = await generateGrowthWithRulesmithAndInterface({
      mechanicId: mechanic,
      panelId: panel,
      contextHint,
      gameId: currentGameId,
      incidentName: currentIncidentName,
      repo,
      compiled,
      sink: pushTrace,
    });
    if (resGrowth.ok) {
      compiled = resGrowth.compiled;
      broadcast("growth", {
        compiled,
        mechanic: resGrowth.mechanic,
        panel: resGrowth.panel,
        commits: repo.log(25),
        head: repo.head,
        files: repo.listFiles(),
      });
    }
    sendJson(res, 200, {
      ok: resGrowth.ok,
      error: resGrowth.error,
      compiled,
      mechanic: resGrowth.mechanic,
      panel: resGrowth.panel,
      commits: repo.log(25),
      head: repo.head,
      files: repo.listFiles(),
      snapshot: resGrowth.ok ? repo.snapshot() : undefined,
    });
    return;
  }

  if (url.pathname === "/api/agent/invoke" && req.method === "POST") {
    if (!getLLMConfigFromEnv().apiKey) {
      sendJson(res, 400, { ok: false, error: "未配置 API Key，无法调用 Agent" });
      return;
    }
    const body = await readJsonBody(req);
    const mode = String(body.mode ?? "replan_story");
    const games = loadGamesIndex();
    const game = games.find((g) => g.id === currentGameId) ?? games[0];

    if (mode === "replan_story" && game) {
      const flags = (body.flags && typeof body.flags === "object") ? (body.flags as Record<string, boolean>) : {};
      const dirRes = await runDirectorCampaignPlan(game, repo, compiled, pushTrace, telemetryLog, flags);
      if (dirRes.ok) {
        compiled = dirRes.compiled;
        broadcast("story", {
          story: compiled.story,
          regions: compiled.regions,
          commits: repo.log(25),
          head: repo.head,
          files: repo.listFiles(),
        });
      }
      sendJson(res, 200, {
        ok: dirRes.ok,
        error: dirRes.error,
        compiled,
        commits: repo.log(25),
        head: repo.head,
        files: repo.listFiles(),
        snapshot: dirRes.ok ? repo.snapshot() : undefined,
      });
      return;
    }

    if (mode === "regenerate_chunk") {
      const cx = Number(body.cx ?? 0);
      const cy = Number(body.cy ?? 0);
      const r = await generateChunkWithBuilder(
        cx, cy, repo, compiled, pushTrace, currentGameId, currentIncidentName, true,
      );
      if (r.ok && r.chunk) {
        compiled = r.compiled;
        broadcast("chunk", { chunk: r.chunk, commitId: r.commitId ?? repo.head, commits: repo.log(25) });
      }
      sendJson(res, 200, {
        ok: r.ok,
        error: r.error,
        chunk: r.chunk,
        compiled,
        commits: repo.log(25),
        head: repo.head,
        files: repo.listFiles(),
        snapshot: r.ok ? repo.snapshot() : undefined,
      });
      return;
    }

    if (mode === "create_growth") {
      const customId = String(body.customId ?? `custom_${Date.now().toString(36).slice(-4)}`);
      const contextHint = String(body.prompt ?? `根据玩家当前在《${game?.titleZh ?? currentGameId}》（${currentIncidentName}）的探索，创造新的机制与交互面板`);
      const resGrowth = await generateGrowthWithRulesmithAndInterface({
        mechanicId: customId,
        panelId: customId,
        contextHint,
        gameId: currentGameId,
        incidentName: currentIncidentName,
        repo,
        compiled,
        sink: pushTrace,
      });
      if (resGrowth.ok) {
        compiled = resGrowth.compiled;
        broadcast("growth", {
          compiled,
          mechanic: resGrowth.mechanic,
          panel: resGrowth.panel,
          commits: repo.log(25),
          head: repo.head,
          files: repo.listFiles(),
        });
      }
      sendJson(res, 200, {
        ok: resGrowth.ok,
        error: resGrowth.error,
        compiled,
        mechanic: resGrowth.mechanic,
        panel: resGrowth.panel,
        commits: repo.log(25),
        head: repo.head,
        files: repo.listFiles(),
        snapshot: resGrowth.ok ? repo.snapshot() : undefined,
      });
      return;
    }

    sendJson(res, 400, { ok: false, error: "Unknown mode" });
    return;
  }

  if (url.pathname === "/api/settings/llm" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (typeof body.apiKey === "string") process.env.DEEPSEEK_API_KEY = body.apiKey.trim();
    if (typeof body.baseUrl === "string" && body.baseUrl.trim()) process.env.DEEPSEEK_BASE_URL = body.baseUrl.trim();
    if (typeof body.model === "string" && body.model.trim()) process.env.DEEPSEEK_MODEL = body.model.trim();
    if (body.apiMode === "chat" || body.apiMode === "responses") process.env.LLM_API = body.apiMode;
    const cfg = getLLMConfigFromEnv();
    if (cfg.apiKey) {
      try {
        const envLines = [
          `DEEPSEEK_API_KEY=${cfg.apiKey}`,
          `DEEPSEEK_BASE_URL=${cfg.baseUrl}`,
          `DEEPSEEK_MODEL=${cfg.model}`,
          `LLM_API=${cfg.apiMode}`,
        ];
        fs.writeFileSync(path.join(process.cwd(), ".env"), envLines.join("\n") + "\n", "utf8");
      } catch { /* ignore */ }
    }
    pushTrace({
      id: `cfg_${Date.now()}`, ts: Date.now(), agent: "system",
      action: "llm-config",
      detail: `已更新 Agent 模型配置：model=${cfg.model}, mode=${cfg.apiMode}, key=${cfg.apiKey ? "已配置" : "未配置"}`,
      status: "ok",
    });
    sendJson(res, 200, { ok: true, llm: getPublicLLMInfo() });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

const port = Number(process.env.PORT || 8787);
server.listen(port, "127.0.0.1", () => {
  console.log(`[gensokyo-server] listening on http://127.0.0.1:${port}`);
});
