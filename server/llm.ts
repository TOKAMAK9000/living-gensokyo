/**
 * DeepSeek / OpenAI 兼容 LLM 适配层。
 *
 * 同时支持：
 * 1) OpenAI Chat Completions API（`/v1/chat/completions`，DeepSeek 官方原生支持，`deepseek-chat` 带 tool_calls）
 * 2) OpenAI Responses API（`/v1/responses`，若用户在 `.env` 或网关中设置 `LLM_API=responses` 或请求报错自动切换）
 */

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
}

export interface LLMConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  apiMode: "chat" | "responses";
}

export function getLLMConfigFromEnv(): LLMConfig {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim() ?? "";
  const baseUrl = (process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com").replace(/\/+$/, "");
  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";
  const apiMode = (process.env.LLM_API?.trim() === "responses") ? "responses" : "chat";
  return { apiKey, baseUrl, model, apiMode };
}

export async function callLLMWithTools(
  cfg: LLMConfig,
  messages: ChatMessage[],
  tools: unknown[],
  timeoutMs = 38_000,
): Promise<{ content: string; toolCalls: ToolCall[] }> {
  if (!cfg.apiKey) {
    throw new Error("未配置 DEEPSEEK_API_KEY");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    if (cfg.apiMode === "responses") {
      try {
        return await callResponsesEndpoint(cfg, messages, tools, ctrl.signal);
      } catch {
        // 自动回退到标准的 /chat/completions
        return await callChatCompletionsEndpoint(cfg, messages, tools, ctrl.signal);
      }
    }
    return await callChatCompletionsEndpoint(cfg, messages, tools, ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function callChatCompletionsEndpoint(
  cfg: LLMConfig,
  messages: ChatMessage[],
  tools: unknown[],
  signal: AbortSignal,
): Promise<{ content: string; toolCalls: ToolCall[] }> {
  const url = cfg.baseUrl.endsWith("/v1") ? `${cfg.baseUrl}/chat/completions` : `${cfg.baseUrl}/v1/chat/completions`;
  // DeepSeek 支持 /chat/completions 与 /v1/chat/completions，这里用标准 /chat/completions
  const endpoint = cfg.baseUrl.includes("deepseek.com") && !cfg.baseUrl.endsWith("/v1")
    ? `${cfg.baseUrl}/chat/completions`
    : url;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages,
      tools,
      tool_choice: "auto",
      temperature: 0.6,
      max_tokens: 3000,
    }),
    signal,
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`LLM HTTP ${res.status}: ${txt.slice(0, 240)}`);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
  };
  const msg = data.choices?.[0]?.message;
  const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    arguments: tc.function.arguments,
  }));
  return { content: msg?.content ?? "", toolCalls };
}

async function callResponsesEndpoint(
  cfg: LLMConfig,
  messages: ChatMessage[],
  tools: unknown[],
  signal: AbortSignal,
): Promise<{ content: string; toolCalls: ToolCall[] }> {
  const endpoint = cfg.baseUrl.endsWith("/v1") ? `${cfg.baseUrl}/responses` : `${cfg.baseUrl}/v1/responses`;
  const flatTools = (tools as { function: { name: string; description: string; parameters: unknown } }[]).map((t) => ({
    type: "function",
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
  }));
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      input: messages.map((m) => ({ role: m.role === "tool" ? "user" : m.role, content: m.content })),
      tools: flatTools,
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Responses HTTP ${res.status}`);
  const data = (await res.json()) as {
    output_text?: string;
    output?: { type: string; id?: string; call_id?: string; name?: string; arguments?: string; content?: { text?: string }[] }[];
  };
  const toolCalls: ToolCall[] = [];
  let text = data.output_text ?? "";
  for (const item of data.output ?? []) {
    if (item.type === "function_call" && item.name) {
      toolCalls.push({ id: item.call_id ?? item.id ?? "call_1", name: item.name, arguments: item.arguments ?? "{}" });
    } else if (item.type === "message" && item.content) {
      text += item.content.map((c) => c.text ?? "").join("");
    }
  }
  return { content: text, toolCalls };
}
