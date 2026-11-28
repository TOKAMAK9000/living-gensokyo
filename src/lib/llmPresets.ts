/**
 * 面向普通玩家的 LLM 接口预设（选好平台即可，不需要懂 Base URL 与模型名）。
 */

export interface LLMPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  apiMode: "chat" | "responses";
  keyUrl: string;
  guide: string;
}

export const LLM_PRESETS: LLMPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek 官方（推荐 · 国内直连便宜）",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    apiMode: "chat",
    keyUrl: "https://platform.deepseek.com/api_keys",
    guide: "国内直连无需代理，充值 5~10 元即可玩很久。",
  },
  {
    id: "siliconflow",
    label: "硅基流动 SiliconFlow（国内直连）",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
    apiMode: "chat",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    guide: "国内直连，支持 DeepSeek 等多款模型。",
  },
  {
    id: "openrouter",
    label: "OpenRouter（多模型聚合）",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "deepseek/deepseek-chat-v3-0324",
    apiMode: "chat",
    keyUrl: "https://openrouter.ai/keys",
    guide: "一个 Key 可切换 DeepSeek / Claude / GPT 等多种模型。",
  },
  {
    id: "openai",
    label: "OpenAI 官方",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiMode: "chat",
    keyUrl: "https://platform.openai.com/api-keys",
    guide: "需要可访问 OpenAI 的网络环境。",
  },
  {
    id: "custom",
    label: "自定义 OpenAI 兼容接口",
    baseUrl: "",
    model: "",
    apiMode: "chat",
    keyUrl: "",
    guide: "自行填写中转站或本地服务的 Base URL 与模型名。",
  },
];

export function detectLLMPresetId(baseUrl: string): string {
  const norm = (baseUrl || "").trim().toLowerCase().replace(/\/+$/, "");
  if (!norm || norm.includes("api.deepseek.com")) return "deepseek";
  if (norm.includes("siliconflow")) return "siliconflow";
  if (norm.includes("openrouter.ai")) return "openrouter";
  if (norm.includes("api.openai.com")) return "openai";
  return "custom";
}
