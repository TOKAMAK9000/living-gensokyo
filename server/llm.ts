/**
 * 基于 @earendil-works/pi-ai 的 LLM Provider 工厂与配置层。
 *
 * 支持 DeepSeek 与任意 OpenAI 兼容端点：
 * - `LLM_API=chat`（默认）：使用 `openai-completions` 协议（DeepSeek 官方原生支持 `deepseek-chat` + tool calls）
 * - `LLM_API=responses`：使用 `openai-responses` 协议
 *
 * 注意：`pi-ai@1.5.2` 内置的 `deepseekProvider()` 仅列出 `deepseek-flash` 与 `deepseek-v4-pro`，
 * 因此这里按 `cfg.model` 动态构造模型定义并注册为 `gensokyo-llm` provider。
 */

import type { Model } from "@earendil-works/pi-ai";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";

export const GENSOKYO_LLM_PROVIDER_ID = "gensokyo-llm";

export interface LLMConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  apiMode: "chat" | "responses";
  contextWindow: number;
  /** 单次回复的最大输出 token（受模型服务端上限约束，可用 LLM_MAX_OUTPUT_TOKENS 覆盖） */
  maxOutputTokens: number;
}

export function getLLMConfigFromEnv(): LLMConfig {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim() ?? "";
  const baseUrl = (process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com").replace(/\/+$/, "");
  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";
  const apiMode = process.env.LLM_API?.trim() === "responses" ? "responses" : "chat";
  const parsedWindow = Number(process.env.LLM_CONTEXT_WINDOW);
  const contextWindow = Number.isFinite(parsedWindow) && parsedWindow >= 16_000
    ? Math.floor(parsedWindow)
    : 128_000;
  const parsedOut = Number(process.env.LLM_MAX_OUTPUT_TOKENS);
  // deepseek-chat 服务端上限为 8K；reasoner 类模型上限更高。其他端点请用 LLM_MAX_OUTPUT_TOKENS 显式设置。
  const maxOutputTokens = Number.isFinite(parsedOut) && parsedOut >= 1024
    ? Math.floor(parsedOut)
    : model.includes("reasoner") ? 65_536 : 8_192;
  return { apiKey, baseUrl, model, apiMode, contextWindow, maxOutputTokens };
}

/**
 * 规范化 OpenAI 兼容端点的 baseUrl：
 * - 去除末尾斜杠及误填的 `/chat/completions` / `/responses`
 * - `https://api.deepseek.com` 与 `https://api.deepseek.com/v1` 均可直接由 OpenAI SDK 拼接端点
 * - `https://api.openai.com` 若缺少 `/v1` 则自动补齐 `/v1`
 */
export function normalizeLLMBaseUrl(rawBaseUrl: string): string {
  let url = (rawBaseUrl.trim() || "https://api.deepseek.com").replace(/\/+$/, "");
  url = url.replace(/\/chat\/completions$/i, "").replace(/\/responses$/i, "");
  if (/^https?:\/\/api\.openai\.com$/i.test(url)) {
    url = `${url}/v1`;
  }
  return url;
}

export function configureModelsProvider(models: MutableModels, cfg: LLMConfig): MutableModels {
  const normalizedBaseUrl = normalizeLLMBaseUrl(cfg.baseUrl);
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
  const base = normalizeLLMBaseUrl(cfg.baseUrl);
  const model = (cfg.model.trim() || "deepseek-chat");
  const isResponses = cfg.apiMode === "responses";
  const endpoint = isResponses ? `${base}/responses` : `${base}/chat/completions`;
  const body = isResponses
    ? { model, input: "hi", max_output_tokens: 16 }
    : { model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 };

  const started = Date.now();
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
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
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        error: "API Key 无效或已过期，请检查是否复制完整（注意首尾不要有多余空格）。",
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
      error: "连不上接口服务器，请检查网络（若使用 OpenAI 等海外平台，请确认网络代理已开启）。",
    };
  }
}
