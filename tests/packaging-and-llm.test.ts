import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCacheDir, getDataDir, getDistDir, getEnvFilePath, getSeedDir } from "../server/paths";
import { saveWorldSnapshotToDisk } from "../server/saveStore";
import type { RepoSnapshot } from "../server/repo";
import {
  GENSOKYO_LLM_PROVIDER_ID,
  LLMConfig,
  createConfiguredModels,
  normalizeLLMBaseUrl,
  testLLMConnection,
} from "../server/llm";
import { LLM_PRESETS, detectLLMPresetId } from "../src/lib/llmPresets";
import { server } from "../server/index";

const BASE_CFG: LLMConfig = {
  apiKey: "sk-test-123",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-chat",
  apiMode: "chat",
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
};

describe("server/paths", () => {
  it("resolves OS app-data dir in packaged mode and respects explicit overrides", () => {
    expect(getDataDir({}, "darwin", "/Users/alice")).toBe(process.cwd());
    expect(getDataDir({ GSK_PACKAGED: "1" }, "darwin", "/Users/alice"))
      .toBe(path.join("/Users/alice", "Library", "Application Support", "LivingGensokyo"));
    expect(getDataDir({ GSK_PACKAGED: "1", APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" }, "win32", "C:\\Users\\Alice"))
      .toBe(path.join("C:\\Users\\Alice\\AppData\\Roaming", "LivingGensokyo"));
    expect(getDataDir({ GSK_PACKAGED: "1", GSK_DATA_DIR: "/tmp/custom-gsk-data" }, "darwin", "/Users/alice"))
      .toBe(path.resolve("/tmp/custom-gsk-data"));
    expect(getEnvFilePath()).toContain(".env");
    expect(getCacheDir()).toContain(".cache");
    expect(getSeedDir()).toContain("seed");
    expect(getDistDir()).toContain("dist");
  });
});

describe("testLLMConnection & presets", () => {
  it("detects provider presets from baseUrl and normalizes Gemini baseUrl", () => {
    expect(detectLLMPresetId("https://api.deepseek.com")).toBe("deepseek");
    expect(detectLLMPresetId("https://generativelanguage.googleapis.com/v1beta")).toBe("google");
    expect(detectLLMPresetId("https://generativelanguage.googleapis.com/v1beta/openai")).toBe("custom");
    expect(detectLLMPresetId("https://api.siliconflow.cn/v1")).toBe("siliconflow");
    expect(detectLLMPresetId("https://openrouter.ai/api/v1")).toBe("openrouter");
    expect(detectLLMPresetId("https://api.openai.com/v1")).toBe("openai");
    expect(detectLLMPresetId("https://my-proxy.example.com/v1")).toBe("custom");

    expect(normalizeLLMBaseUrl("https://generativelanguage.googleapis.com", "google"))
      .toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(normalizeLLMBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai", "google"))
      .toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(normalizeLLMBaseUrl("https://generativelanguage.googleapis.com/v1beta", "google"))
      .toBe("https://generativelanguage.googleapis.com/v1beta");
  });

  it("registers native google-generative-ai model with gemini-4-neon and gemini-4-hydrogen thinkingLevelMap", () => {
    const googlePreset = LLM_PRESETS.find((p) => p.id === "google");
    expect(googlePreset?.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"]),
    );

    for (const modelId of ["gemini-4-neon", "gemini-4-hydrogen"]) {
      const models = createConfiguredModels({
        apiKey: "AIza-test-key",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        model: modelId,
        apiMode: "google",
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
      });
      const model = models.getModel(GENSOKYO_LLM_PROVIDER_ID, modelId);
      expect(model).toBeDefined();
      expect(model?.api).toBe("google-generative-ai");
      expect(model?.reasoning).toBe(true);
      expect(model?.thinkingLevelMap).toEqual({
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: null,
        max: null,
      });
    }
  });

  it("tests native Gemini connection with x-goog-api-key and maps 400 API_KEY_INVALID / 403", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const geminiCfg: LLMConfig = {
      apiKey: "AIza-test-key",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-4-neon",
      apiMode: "google",
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
    };
    const okRes = await testLLMConnection(geminiCfg, (async (url, init) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response("{}", { status: 200 });
    }) as typeof fetch);
    expect(okRes.ok).toBe(true);
    expect(seenUrl).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent");
    expect(seenHeaders["x-goog-api-key"]).toBe("AIza-test-key");
    expect(seenHeaders.Authorization).toBeUndefined();
    expect((seenBody.generationConfig as { thinkingConfig?: { thinkingLevel?: string } })?.thinkingConfig?.thinkingLevel).toBe("LOW");

    const invalidKey = await testLLMConnection(
      geminiCfg,
      (async () => new Response(JSON.stringify({ error: { status: "INVALID_ARGUMENT", message: "API key not valid." } }), { status: 400 })) as typeof fetch,
    );
    expect(invalidKey.ok).toBe(false);
    expect(invalidKey.status).toBe(401);

    const forbidden = await testLLMConnection(
      geminiCfg,
      (async () => new Response("Permission denied", { status: 403 })) as typeof fetch,
    );
    expect(forbidden.ok).toBe(false);
    expect(forbidden.status).toBe(403);
    expect(forbidden.error).toContain("付费层级");
  });

  it("handles empty key, 200, 401, 402, 404, 429, and network failures", async () => {
    const empty = await testLLMConnection({ ...BASE_CFG, apiKey: "" });
    expect(empty.ok).toBe(false);
    expect(empty.status).toBe(400);

    const okRes = await testLLMConnection(BASE_CFG, (async () => new Response("{}", { status: 200 })) as typeof fetch);
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe(200);

    const r401 = await testLLMConnection(BASE_CFG, (async () => new Response("invalid", { status: 401 })) as typeof fetch);
    expect(r401.ok).toBe(false);
    expect(r401.status).toBe(401);
    expect(r401.error).toContain("API Key 无效");

    const r402 = await testLLMConnection(BASE_CFG, (async () => new Response("insufficient balance", { status: 402 })) as typeof fetch);
    expect(r402.ok).toBe(false);
    expect(r402.status).toBe(402);
    expect(r402.error).toContain("余额不足");

    const r404 = await testLLMConnection(BASE_CFG, (async () => new Response("not found", { status: 404 })) as typeof fetch);
    expect(r404.ok).toBe(false);
    expect(r404.status).toBe(404);

    const r429 = await testLLMConnection(BASE_CFG, (async () => new Response("rate limit", { status: 429 })) as typeof fetch);
    expect(r429.ok).toBe(false);
    expect(r429.status).toBe(429);

    const rNet = await testLLMConnection(BASE_CFG, (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch);
    expect(rNet.ok).toBe(false);
    expect(rNet.status).toBe(502);
    expect(rNet.error).toContain("连不上");
  });
});

describe("HTTP /api/settings/llm/test & traversal guard", () => {
  let baseUrl = "";
  let prevKey: string | undefined;

  beforeAll(async () => {
    prevKey = process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (prevKey !== undefined) process.env.DEEPSEEK_API_KEY = prevKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("returns 400 JSON when no API key is configured and blocks path traversal", async () => {
    const testRes = await fetch(`${baseUrl}/api/settings/llm/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(testRes.status).toBe(400);
    const json = (await testRes.json()) as { ok: boolean; error: string };
    expect(json.ok).toBe(false);

    const geminiEmptyRes = await fetch(`${baseUrl}/api/settings/llm/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiMode: "google", model: "gemini-4-neon" }),
    });
    expect(geminiEmptyRes.status).toBe(400);

    const travRes = await fetch(`${baseUrl}/%2e%2e/%2e%2e/package.json`);
    expect(travRes.status).toBe(404);
  });

  it("persists checkpoint & world snapshot to GSK_DATA_DIR/saves and restores without client snapshot", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsk-saves-test-"));
    const prevDataDir = process.env.GSK_DATA_DIR;
    process.env.GSK_DATA_DIR = tmpDir;
    try {
      const cp = {
        gameId: "th06",
        wx: 180,
        wy: 210,
        dir: "right",
        character: "marisa",
        safeWx: 180,
        safeWy: 210,
        headCommit: "test_head_1",
        updatedAt: Date.now(),
      };
      const saveCpRes = await fetch(`${baseUrl}/api/save/checkpoint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkpoint: cp }),
      });
      expect(saveCpRes.status).toBe(200);
      expect(fs.existsSync(path.join(tmpDir, "saves", "checkpoint.json"))).toBe(true);

      const getSaveRes = (await fetch(`${baseUrl}/api/save`).then((r) => r.json())) as {
        ok: boolean;
        hasSave: boolean;
        checkpoint?: { wx: number; character: string };
      };
      expect(getSaveRes.ok).toBe(true);
      expect(getSaveRes.hasSave).toBe(true);
      expect(getSaveRes.checkpoint?.wx).toBe(180);
      expect(getSaveRes.checkpoint?.character).toBe("marisa");

      const stateRes = (await fetch(`${baseUrl}/api/state`).then((r) => r.json())) as {
        savedCheckpoint?: { wx: number; wy: number };
      };
      expect(stateRes.savedCheckpoint?.wx).toBe(180);
      expect(stateRes.savedCheckpoint?.wy).toBe(210);

      const promoteRes = (await fetch(`${baseUrl}/api/repo/promote`, { method: "POST" }).then((r) => r.json())) as {
        snapshot: RepoSnapshot;
      };
      expect(saveWorldSnapshotToDisk(promoteRes.snapshot, { gameId: "th06", character: "marisa" })).toBe(true);

      const restoreRes = (await fetch(`${baseUrl}/api/repo/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gameId: "th06", character: "marisa", pauseAgents: true }),
      }).then((r) => r.json())) as {
        ok: boolean;
        snapshotRestored?: boolean;
        restoredFromDisk?: boolean;
        snapshot?: RepoSnapshot;
      };
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.snapshotRestored).toBe(true);
      expect(restoreRes.restoredFromDisk).toBe(true);
      expect(restoreRes.snapshot?.head).toBe(promoteRes.snapshot.head);

      const delRes = await fetch(`${baseUrl}/api/save`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      const afterDel = (await fetch(`${baseUrl}/api/save`).then((r) => r.json())) as { hasSave: boolean };
      expect(afterDel.hasSave).toBe(false);
    } finally {
      if (prevDataDir === undefined) delete process.env.GSK_DATA_DIR;
      else process.env.GSK_DATA_DIR = prevDataDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
