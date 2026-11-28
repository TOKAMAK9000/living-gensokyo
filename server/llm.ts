/**
 * 基于 @earendil-works/pi-ai 的 LLM Provider 工厂与配置层。
 *
 * 支持 DeepSeek、任意 OpenAI 兼容端点与 Google Gemini 原生 API：
 * - `LLM_API=chat`（默认）：使用 `openai-completions` 协议（DeepSeek 官方原生支持 `deepseek-chat` + tool calls）
 * - `LLM_API=responses`：使用 `openai-responses` 协议
 * - `LLM_API=google`：使用 `google-generative-ai` 原生协议（完整透传 `thoughtSignature` 与 `thinkingLevel`）
 *
 * 注意：`pi-ai@1.5.2` 内置的 catalog 未包含所有新模型（如 `gemini-4-neon`），
 * 因此这里按 `cfg.model` 动态构造模型定义并注册为 `gensokyo-llm` provider。
 */

import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";

export const GENSOKYO_LLM_PROVIDER_ID = "gensokyo-llm";
export const GOOGLE_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GOOGLE_DEFAULT_MODEL = "gemini-4-neon";

export type LLMApiMode = "chat" | "responses" | "google";

export interface LLMConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  apiMode: LLMApiMode;
  contextWindow: number;
  /** 单次回复的最大输出 token（受模型服务端上限约束，可用 LLM_MAX_OUTPUT_TOKENS 覆盖） */
  maxOutputTokens: number;
}

/**
 * 解析当前协议模式；若未显式指定且 baseUrl 指向原生 Google Gemini 端点（非 `/openai`），自动切为 `google`。
 */
export function parseLLMApiMode(raw?: string | null, baseUrl?: string): LLMApiMode {
  const mode = (raw ?? "").trim().toLowerCase();
  if (mode === "google" || mode === "responses" || mode === "chat") return mode;
  const normUrl = (baseUrl ?? "").trim().toLowerCase();
  if (normUrl.includes("generativelanguage.googleapis.com") && !normUrl.includes("/openai")) {
    return "google";
  }
  return "chat";
}

/** 判断 Gemini/Gemma 模型是否使用离散 `thinkingLevel`（Gemini 3+ / 4+ / Gemma 4）而非 `thinkingBudget` */
export function usesGoogleThinkingLevelModel(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return (
    /gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
    /gemini-(?:[4-9]|[1-9]\d)/.test(id) ||
    id === "gemini-flash-latest" ||
    id === "gemini-flash-lite-latest" ||
    id === "gemini-pro-latest" ||
    /gemma-?4/.test(id)
  );
}

/** 构造 Gemini `thinkingLevelMap`，防止不支持 `off` 的思考模型（如 `gemini-4-neon`）被传入 `thinkingBudget: 0` */
export function buildGoogleThinkingLevelMap(modelId: string): ThinkingLevelMap | undefined {
  if (!usesGoogleThinkingLevelModel(modelId)) return undefined;
  const id = modelId.trim().toLowerCase();
  if (/gemma-?4/.test(id)) {
    return { off: null, minimal: "MINIMAL", low: null, medium: null, high: "HIGH" };
  }
  if (/gemini-3(?:\.\d+)?-flash/.test(id) || id === "gemini-flash-latest" || id === "gemini-flash-lite-latest") {
    return { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
  }
  return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
}

/** 判断 Google 模型是否具备思考输出能力 */
export function isGoogleReasoningModel(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (!id) return true;
  if (/gemini-(?:1\.5|1\.0)|gemini-2\.0-(?:flash|pro)(?!.*thinking)/.test(id)) return false;
  return (
    usesGoogleThinkingLevelModel(id) ||
    /gemini-2\.5/.test(id) ||
    /deep-research/.test(id) ||
    /thinking/.test(id)
  );
}

export function getLLMConfigFromEnv(): LLMConfig {
  const deepseekKey = process.env.DEEPSEEK_API_KEY?.trim() ?? "";
  const geminiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  const apiKey = deepseekKey || geminiKey;
  const usingGeminiEnvOnly = !deepseekKey && Boolean(geminiKey);
  const rawBaseUrl =
    process.env.DEEPSEEK_BASE_URL?.trim() ||
    (usingGeminiEnvOnly ? GOOGLE_DEFAULT_BASE_URL : "https://api.deepseek.com");
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");
  let apiMode = parseLLMApiMode(process.env.LLM_API?.trim(), rawBaseUrl);
  if (usingGeminiEnvOnly && !process.env.LLM_API?.trim()) {
    apiMode = "google";
  }
  const model =
    process.env.DEEPSEEK_MODEL?.trim() ||
    (apiMode === "google" ? GOOGLE_DEFAULT_MODEL : "deepseek-chat");
  const parsedWindow = Number(process.env.LLM_CONTEXT_WINDOW);
  const contextWindow = Number.isFinite(parsedWindow) && parsedWindow >= 16_000
    ? Math.floor(parsedWindow)
    : apiMode === "google" ? 1_048_576 : 128_000;
  const parsedOut = Number(process.env.LLM_MAX_OUTPUT_TOKENS);
  // deepseek-chat 服务端上限为 8K；Gemini/reasoner 类模型思考与输出共享 64K 默认上限。
  const maxOutputTokens = Number.isFinite(parsedOut) && parsedOut >= 1024
    ? Math.floor(parsedOut)
    : (apiMode === "google" || model.includes("reasoner")) ? 65_536 : 8_192;
  return { apiKey, baseUrl, model, apiMode, contextWindow, maxOutputTokens };
}

/**
 * 规范化 LLM 端点的 baseUrl：
 * - `google` 模式：去除误填的 `/openai`、`/chat/completions`、`/responses` 或 `/models/...`，裸域名自动补齐 `/v1beta`
 * - OpenAI 兼容模式：去除末尾斜杠及误填的 `/chat/completions` / `/responses`，裸 `api.openai.com` 自动补齐 `/v1`
 */
export function normalizeLLMBaseUrl(rawBaseUrl: string, apiMode: LLMApiMode = "chat"): string {
  if (apiMode === "google") {
    let url = (rawBaseUrl.trim() || GOOGLE_DEFAULT_BASE_URL).replace(/\/+$/, "");
    url = url
      .replace(/\/chat\/completions$/i, "")
      .replace(/\/responses$/i, "")
      .replace(/\/openai$/i, "")
      .replace(/\/models\/.*$/i, "");
    if (/^https?:\/\/generativelanguage\.googleapis\.com$/i.test(url)) {
      url = `${url}/v1beta`;
    }
    return url;
  }
  let url = (rawBaseUrl.trim() || "https://api.deepseek.com").replace(/\/+$/, "");
  url = url.replace(/\/chat\/completions$/i, "").replace(/\/responses$/i, "");
  if (/^https?:\/\/api\.openai\.com$/i.test(url)) {
    url = `${url}/v1`;
  }
  return url;
}

export function configureModelsProvider(models: MutableModels, cfg: LLMConfig): MutableModels {
  const normalizedBaseUrl = normalizeLLMBaseUrl(cfg.baseUrl, cfg.apiMode);
  const apiKey = cfg.apiKey.trim();
  const isReasoning = cfg.model.includes("reasoner");

  const auth = {
    apiKey: {
      name: "Configured LLM API key",
      async check() {
        return apiKey ? { type: "api_key" as const, source: "DEEPSEEK_API_KEY" } : undefined;
      },
      async resolve() {
        if (!apiKey) return undefined;
        return {
          auth: { apiKey, baseUrl: normalizedBaseUrl },
          source: "DEEPSEEK_API_KEY",
        };
      },
    },
  };

  if (cfg.apiMode === "google") {
    const thinkingLevelMap = buildGoogleThinkingLevelMap(cfg.model);
    const googleModel: Model<"google-generative-ai"> = {
      id: cfg.model,
      name: cfg.model,
      type: "chat",
      api: "google-generative-ai",
      baseUrl: normalizedBaseUrl,
      provider: GENSOKYO_LLM_PROVIDER_ID,
      reasoning: isGoogleReasoningModel(cfg.model),
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: cfg.contextWindow,
      maxTokens: cfg.maxOutputTokens,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    };
    models.setProvider(
      createProvider({
        id: GENSOKYO_LLM_PROVIDER_ID,
        name: "Configured LLM (Google Gemini)",
        baseUrl: normalizedBaseUrl,
        auth,
        models: [googleModel],
        api: googleGenerativeAIApi(),
      }),
    );
    return models;
  }

  if (cfg.apiMode === "responses") {
    const responsesModel: Model<"openai-responses"> = {
      id: cfg.model,
      name: cfg.model,
      type: "chat",
      api: "openai-responses",
      baseUrl: normalizedBaseUrl,
      provider: GENSOKYO_LLM_PROVIDER_ID,
      reasoning: isReasoning,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: cfg.contextWindow,
      maxTokens: cfg.maxOutputTokens,
    };
    models.setProvider(
      createProvider({
        id: GENSOKYO_LLM_PROVIDER_ID,
        name: "Configured LLM",
        baseUrl: normalizedBaseUrl,
        auth,
        models: [responsesModel],
        api: openAIResponsesApi(),
      }),
    );
    return models;
  }

  const completionsModel: Model<"openai-completions"> = {
    id: cfg.model,
    name: cfg.model,
    type: "chat",
    api: "openai-completions",
    baseUrl: normalizedBaseUrl,
    provider: GENSOKYO_LLM_PROVIDER_ID,
    reasoning: isReasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: cfg.contextWindow,
    maxTokens: cfg.maxOutputTokens,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
    },
  };
  models.setProvider(
    createProvider({
      id: GENSOKYO_LLM_PROVIDER_ID,
      name: "Configured LLM",
      baseUrl: normalizedBaseUrl,
      auth,
      models: [completionsModel],
      api: openAICompletionsApi(),
    }),
  );
  return models;
}

export function createConfiguredModels(cfg: LLMConfig): MutableModels {
  const models = createModels();
  return configureModelsProvider(models, cfg);
}

export interface LLMConnectionTestResult {
  ok: boolean;
  status: number;
  latencyMs?: number;
  model?: string;
  message?: string;
  error?: string;
}

/**
 * 使用极小请求探测当前 API Key / 接口地址 / 模型名是否可用，并返回通俗中文诊断信息。
 */
export async function testLLMConnection(
  cfg: LLMConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<LLMConnectionTestResult> {
  const apiKey = cfg.apiKey.trim();
  if (!apiKey) {
    return { ok: false, status: 400, error: "请先粘贴 API Key。" };
  }
  const base = normalizeLLMBaseUrl(cfg.baseUrl, cfg.apiMode);
  const model = cfg.model.trim() || (cfg.apiMode === "google" ? GOOGLE_DEFAULT_MODEL : "deepseek-chat");
  const isGoogle = cfg.apiMode === "google";
  const isResponses = cfg.apiMode === "responses";
  const endpoint = isGoogle
    ? `${base}/models/${encodeURIComponent(model)}:generateContent`
    : isResponses
      ? `${base}/responses`
      : `${base}/chat/completions`;
  const headers: Record<string, string> = isGoogle
    ? { "Content-Type": "application/json", "x-goog-api-key": apiKey }
    : { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };
  const body = isGoogle
    ? {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: {
          maxOutputTokens: 256,
          ...(usesGoogleThinkingLevelModel(model) ? { thinkingConfig: { thinkingLevel: "LOW" } } : {}),
        },
      }
    : isResponses
      ? { model, input: "hi", max_output_tokens: 16 }
      : { model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 };

  const started = Date.now();
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const latencyMs = Date.now() - started;
    if (res.ok) {
      return {
        ok: true,
        status: 200,
        latencyMs,
        model,
        message: `连接成功！（${latencyMs}ms）模型 ${model} 响应正常，可以开始游玩。`,
      };
    }

    const rawText = (await res.text().catch(() => "")).slice(0, 400);
    const shortDetail = rawText.replace(/\s+/g, " ").trim().slice(0, 140);
    if (res.status === 401 || (res.status === 400 && /API_KEY_INVALID|API key not valid/i.test(rawText))) {
      return {
        ok: false,
        status: 401,
        error: "API Key 无效或已过期，请检查是否复制完整（注意首尾不要有多余空格）。",
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        error: "API Key 权限不足或当前地区/账号层级受限（例如 gemini-4-neon 需要开启 Gemini API 付费层级 Paid tier）。",
      };
    }
    if (res.status === 402 || /insufficient_balance|insufficient_quota|余额不足|payment/i.test(rawText)) {
      return {
        ok: false,
        status: 402,
        error: "账户余额不足，请先到对应平台充值（DeepSeek 充 5~10 元就能玩很久）。",
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        status: 404,
        error: "接口地址或模型名称不存在，请核对平台和模型名。",
      };
    }
    if (res.status === 429) {
      return {
        ok: false,
        status: 429,
        error: "请求过于频繁或额度受限，请稍后再试或检查平台额度。",
      };
    }
    return {
      ok: false,
      status: res.status || 502,
      error: `接口返回错误 (HTTP ${res.status})${shortDetail ? `：${shortDetail}` : ""}`,
    };
  } catch {
    return {
      ok: false,
      status: 502,
      error: "连不上接口服务器，请检查网络（若使用 Gemini / OpenAI 等海外平台，请确认网络代理已开启）。",
    };
  }
}
