import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCacheDir, getDataDir, getDistDir, getEnvFilePath, getSeedDir } from "../server/paths";
import { LLMConfig, testLLMConnection } from "../server/llm";
import { detectLLMPresetId } from "../src/lib/llmPresets";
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
  it("detects provider presets from baseUrl", () => {
    expect(detectLLMPresetId("https://api.deepseek.com")).toBe("deepseek");
    expect(detectLLMPresetId("https://api.siliconflow.cn/v1")).toBe("siliconflow");
    expect(detectLLMPresetId("https://openrouter.ai/api/v1")).toBe("openrouter");
    expect(detectLLMPresetId("https://api.openai.com/v1")).toBe("openai");
    expect(detectLLMPresetId("https://my-proxy.example.com/v1")).toBe("custom");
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

    const travRes = await fetch(`${baseUrl}/%2e%2e/%2e%2e/package.json`);
    expect(travRes.status).toBe(404);
  });
});
