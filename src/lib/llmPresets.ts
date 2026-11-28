/**
 * 面向普通玩家的 LLM 接口预设（选好平台即可，不需要懂 Base URL 与模型名）。
 */

export interface LLMModelOption {
  id: string;
  label: string;
}

export interface LLMPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  models: LLMModelOption[];
  apiMode: "chat" | "responses" | "google";
  keyUrl: string;
  guide: string;
}

export const LLM_PRESETS: LLMPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek 官方（推荐 · 国内直连便宜）",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    models: [
      { id: "deepseek-chat", label: "deepseek-chat（推荐 · 速度快）" },
      { id: "deepseek-reasoner", label: "deepseek-reasoner（深度思考）" },
    ],
    apiMode: "chat",
    keyUrl: "https://platform.deepseek.com/api_keys",
    guide: "国内直连无需代理，充值 5~10 元即可玩很久。",
  },
  {
    id: "google",
    label: "Google Gemini 官方（原生 API）",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-4-neon",
    models: [
      { id: "gemini-4-neon", label: "gemini-4-neon（均衡主力）" },
      { id: "gemini-4-hydrogen", label: "gemini-4-hydrogen（高速性价比）" },
      { id: "gemini-4-carbon", label: "gemini-4-carbon（旗舰深度思考）" },
      { id: "gemini-4-argon", label: "gemini-4-argon" },
      { id: "gemini-3.5-flash", label: "gemini-3.5-flash" },
      { id: "gemini-2.5-flash", label: "gemini-2.5-flash（免费层级可用）" },
    ],
    apiMode: "google",
    keyUrl: "https://aistudio.google.com/apikey",
    guide: "需要可访问 Google 的网络环境；Gemini 4 系列（Neon / Hydrogen / Carbon）需付费层级，2.5 Flash 可用免费层级。",
  },
  {
    id: "siliconflow",
    label: "硅基流动 SiliconFlow（国内直连）",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
    models: [
      { id: "deepseek-ai/DeepSeek-V3", label: "DeepSeek-V3（推荐）" },
      { id: "deepseek-ai/DeepSeek-R1", label: "DeepSeek-R1（深度思考）" },
      { id: "Qwen/Qwen2.5-Coder-32B-Instruct", label: "Qwen2.5-Coder-32B" },
    ],
    apiMode: "chat",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    guide: "国内直连，支持 DeepSeek 等多款模型。",
  },
  {
    id: "openrouter",
    label: "OpenRouter（多模型聚合）",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "deepseek/deepseek-chat-v3-0324",
    models: [
      { id: "deepseek/deepseek-chat-v3-0324", label: "DeepSeek V3" },
      { id: "google/gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4" },
      { id: "openai/gpt-4o-mini", label: "GPT-4o mini" },
    ],
    apiMode: "chat",
    keyUrl: "https://openrouter.ai/keys",
    guide: "一个 Key 可切换 DeepSeek / Claude / GPT 等多种模型。",
  },
  {
    id: "openai",
    label: "OpenAI 官方",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    models: [
      { id: "gpt-4o-mini", label: "gpt-4o-mini（性价比）" },
      { id: "gpt-4o", label: "gpt-4o" },
      { id: "o4-mini", label: "o4-mini（推理）" },
    ],
    apiMode: "chat",
    keyUrl: "https://platform.openai.com/api-keys",
    guide: "需要可访问 OpenAI 的网络环境。",
  },
  {
    id: "custom",
    label: "自定义 OpenAI 兼容接口",
    baseUrl: "",
    model: "",
    models: [],
    apiMode: "chat",
    keyUrl: "",
    guide: "自行填写中转站或本地服务的 Base URL 与模型名。",
  },
];

export function detectLLMPresetId(baseUrl: string, apiMode?: string): string {
  const norm = (baseUrl || "").trim().toLowerCase().replace(/\/+$/, "");
  if (apiMode === "google" || (norm.includes("generativelanguage.googleapis.com") && !norm.includes("/openai"))) {
    return "google";
  }
  if (!norm || norm.includes("api.deepseek.com")) return "deepseek";
  if (norm.includes("siliconflow")) return "siliconflow";
  if (norm.includes("openrouter.ai")) return "openrouter";
  if (norm.includes("api.openai.com")) return "openai";
  return "custom";
}
