/**
 * 自由输入即时 NPC 回应服务（遵循 seed/SEED_SCOPE.md §3：支持玩家自由输入并将对话回流给 Agent 驱动动态剧情）。
 *
 * 使用轻量单轮模型调用（不阻塞主 Pi Durable 建造会话），结合角色人设、当前区块、
 * 幻想乡规划区域、玩家实时状态与本段对话历史，返回贴合角色的自然回应与可选安全 WorldEffect[]。
 */

import { CompiledWorld } from "./compiler";
import { getLLMConfigFromEnv, normalizeLLMBaseUrl, usesGoogleThinkingLevelModel } from "./llm";
import { WorldRuntimeState } from "./worldRuntime";
import { PLAYER_CHARACTERS, WorldEffect, WorldEntity, chunkKey } from "../shared/world/types";

export interface FreeDialogueTurn {
  role: "player" | "npc";
  text: string;
}

export interface FreeDialogueReply {
  ok: boolean;
  reply?: string;
  effects?: WorldEffect[];
  wakeDirector?: boolean;
  error?: string;
}

export async function generateLiveNpcReply(opts: {
  entity: WorldEntity;
  cx: number;
  cy: number;
  message: string;
  history?: FreeDialogueTurn[];
  compiled: CompiledWorld;
  runtime: WorldRuntimeState;
  signal?: AbortSignal;
}): Promise<FreeDialogueReply> {
  const cfg = getLLMConfigFromEnv();
  if (!cfg.apiKey) {
    return { ok: false, error: "未配置 API Key，无法生成即时回应" };
  }

  const hero = PLAYER_CHARACTERS[opts.runtime.player.character];
  const chunk = opts.compiled.chunks[chunkKey(opts.cx, opts.cy)];
  const regionsSummary = (opts.compiled.regions?.regions ?? [])
    .map((r) => `${r.id}(${r.name}, 坐标[${r.center[0]},${r.center[1]}])`)
    .join("；");
  const generatedChunksSummary = Object.values(opts.compiled.chunks)
    .map((c) => `(${c.cx},${c.cy})${c.title ? `「${c.title}」` : ""}`)
    .join("、");
  const baseDialogue = opts.entity.dialogue
    .slice(0, 5)
    .map((d) => `${d.speaker}: ${d.text}`)
    .join("\n");

  const systemPrompt = `你是《东方幻想乡生长谭》中正在与玩家面对面交谈的角色「${opts.entity.name}」${opts.entity.title ? `（${opts.entity.title}）` : ""}。
当前来访者是玩家操控的「${hero.name}」（${hero.title}）。
所在位置：区块 (${opts.cx},${opts.cy})「${chunk?.title ?? chunk?.region ?? "幻想乡"}」。
当前世界已实际生成且可步行抵达的区块：${generatedChunksSummary || "(0,0)「博丽神社」"}。
【严格真实性铁律】：你只能指引玩家前往上述“已实际生成”的区块或当前所在区块里的地点与人物；**绝不要催促或指引玩家立刻往尚未生成的方向/区块走**（若玩家主动问到远方未生成区域，可诚实说明前路仍笼罩在结界迷雾中尚未显形，仅填入 prioritizeRegion 通知后台优先生成，绝不让玩家现在立刻动身撞墙）。
已知世界区域（方位：北=cy减小，南=cy增大，西=cx减小，东=cx增大）：${regionsSummary || "博丽神社周边"}。
玩家当前状态：flags=[${opts.runtime.player.flags.join(", ") || "无"}]，持有=[${opts.runtime.player.inventory.map((i) => i.name).join("、") || "无"}]。
你原本的台词与人设参考：
${baseDialogue}

请严格以 JSON 输出（不要输出任何额外说明或 Markdown 代码块之外的文字）：
{
  "reply": "1~3句完全符合角色性格的中文回应，必须直接针对玩家刚才说的话作出自然、有来有往的回答；若涉及方位或去向，请与上述世界坐标一致",
  "clue": { "id": "clue_可选", "title": "若你透露了重要新情报才填，否则省略", "region": "区域名", "summary": "一句话记录" },
  "prioritizeRegion": "若对话中提到了值得玩家去探查的某个已知 region id 才填，否则省略",
  "wakeDirector": false
}`;

  const historyMessages = (opts.history ?? []).slice(-6).map((h) => ({
    role: h.role === "player" ? ("user" as const) : ("assistant" as const),
    content: h.text,
  }));

  try {
    let raw = "";
    if (cfg.apiMode === "google") {
      const baseUrl = normalizeLLMBaseUrl(cfg.baseUrl, "google");
      const endpoint = `${baseUrl}/models/${encodeURIComponent(cfg.model)}:generateContent`;
      const contents = [
        ...historyMessages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        { role: "user", parts: [{ text: `${hero.name}说：${opts.message}` }] },
      ];
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": cfg.apiKey,
        },
        signal: opts.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: {
            temperature: 0.8,
            maxOutputTokens: 1024,
            responseMimeType: "application/json",
            ...(usesGoogleThinkingLevelModel(cfg.model) ? { thinkingConfig: { thinkingLevel: "LOW" } } : {}),
          },
        }),
      });
      if (!resp.ok) {
        const txt = await resp.text().catch(() => "");
        return { ok: false, error: `模型接口返回 ${resp.status}: ${txt.slice(0, 120)}` };
      }
      const json = (await resp.json()) as {
        candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      raw = parts
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text)
        .join("")
        .trim();
    } else {
      const baseUrl = normalizeLLMBaseUrl(cfg.baseUrl, cfg.apiMode);
      const endpoint = `${baseUrl}/chat/completions`;
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        signal: opts.signal,
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.8,
          max_tokens: 420,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            ...historyMessages,
            { role: "user", content: `${hero.name}说：${opts.message}` },
          ],
        }),
      });
      if (!resp.ok) {
        const txt = await resp.text().catch(() => "");
        return { ok: false, error: `模型接口返回 ${resp.status}: ${txt.slice(0, 120)}` };
      }
      const json = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
      raw = json.choices?.[0]?.message?.content?.trim() ?? "";
    }
    if (!raw) return { ok: false, error: "模型未返回回应内容" };

    let parsed: {
      reply?: string;
      clue?: { id?: string; title?: string; region?: string; summary?: string };
      prioritizeRegion?: string;
      wakeDirector?: boolean;
    } = {};
    try {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      parsed = JSON.parse(cleaned);
    } catch {
      parsed = { reply: raw.slice(0, 240) };
    }

    const replyText = (parsed.reply ?? "").trim();
    if (!replyText) return { ok: false, error: "未能解析角色回应" };

    const effects: WorldEffect[] = [];
    if (parsed.clue?.title && parsed.clue?.summary) {
      effects.push({
        type: "add_clue",
        clue: {
          id: parsed.clue.id || `clue_live_${Date.now().toString(36)}`,
          title: parsed.clue.title,
          region: parsed.clue.region || chunk?.title || "幻想乡",
          summary: parsed.clue.summary,
        },
      });
    }
    if (parsed.prioritizeRegion && opts.compiled.regions?.regions.some((r) => r.id === parsed.prioritizeRegion)) {
      effects.push({
        type: "prioritize_destination",
        regionId: parsed.prioritizeRegion,
        reason: `与「${opts.entity.name}」自由对话提及此区域`,
      });
    }

    return {
      ok: true,
      reply: replyText,
      effects,
      wakeDirector: Boolean(parsed.wakeDirector),
    };
  } catch (err) {
    if (opts.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { ok: false, error: "对话请求已中止" };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
