// 学习的 Gemini 调用（11-29）：走原生的 generateContent（官方标为 legacy 但写明
// 继续完整支持、没有停用日期）。不走 OpenAI 兼容入口：官方把它标为 beta，按
// JSON Schema 输出和用量字段的细节文档没写清；原生接口的思考 token 有单独的
// 字段，算钱更准。
//
// 交回的结果和 claude-client.mjs 的 analyzeImage / summarizeGuide 同形。密钥、
// 错误原文的边界见 provider-http.mjs。
//
// 思考档位用 generationConfig.thinkingConfig.thinkingLevel（REST 里是小写的
// minimal / low / medium / high / xhigh）；没有档位的模型（Gemini 2.5 用的是
// thinkingBudget）不传，用它自己的默认。思考 token 计入 maxOutputTokens、按输出
// 价计费。

import {
  ANALYSIS_NOTE_JSON_SCHEMA,
  GUIDE_OUTPUT_JSON_SCHEMA,
} from "../../lib/ai/learning-schema.mjs";
import { tokenCostUsd } from "../../lib/ai/learning-cost.mjs";
import { postJson, runStructuredAttempts } from "./provider-http.mjs";

// Gemini 各型号的输出上限是 65,536（含思考）。
const ANALYZE_LIMITS_BY_EFFORT = {
  minimal: { maxTokens: 8192, retryMaxTokens: 16384, timeoutMs: 60_000, stream: false },
  low: { maxTokens: 8192, retryMaxTokens: 16384, timeoutMs: 60_000, stream: false },
  medium: { maxTokens: 16384, retryMaxTokens: 32768, timeoutMs: 120_000, stream: false },
  high: { maxTokens: 32768, retryMaxTokens: 65536, timeoutMs: 600_000, stream: true },
  xhigh: { maxTokens: 32768, retryMaxTokens: 65536, timeoutMs: 600_000, stream: true },
};
const ANALYZE_LIMITS_NO_EFFORT = { maxTokens: 8192, retryMaxTokens: 16384, timeoutMs: 120_000, stream: false };
const SUMMARY_HIGH_EFFORTS = new Set(["high", "xhigh"]);
const SUMMARY_TIMEOUT_MS = 600_000;

// 被安全策略、引用检查之类拦下的结束原因：这一条当「被拒」，不重试。
const BLOCKED_FINISH_REASONS = new Set([
  "SAFETY", "RECITATION", "LANGUAGE", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "IMAGE_OTHER",
]);

export function createGeminiClient({ apiKey, baseURL, outboundFetch }) {
  return {
    base: String(baseURL || "").replace(/\/+$/, ""),
    headers: { "x-goog-api-key": apiKey },
    outboundFetch,
  };
}

function endpoint(client, model, stream) {
  const path = `${client.base}/v1beta/models/${encodeURIComponent(model)}`;
  return stream ? `${path}:streamGenerateContent?alt=sse` : `${path}:generateContent`;
}

function requestBody({ systemPrompt, parts, schema, maxTokens, effort }) {
  return {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: schema,
      maxOutputTokens: maxTokens,
      ...(effort ? { thinkingConfig: { thinkingLevel: effort } } : {}),
    },
  };
}

/** 一块或多块回答 → { refused, text, usage }。思考内容的块（thought: true）不算正文。 */
function readChunks(chunks) {
  let text = "";
  let refused = false;
  let usage = null;
  for (const chunk of chunks) {
    if (chunk?.usageMetadata) usage = chunk.usageMetadata;
    const blockReason = chunk?.promptFeedback?.blockReason;
    if (typeof blockReason === "string" && blockReason !== "" && blockReason !== "BLOCK_REASON_UNSPECIFIED") refused = true;
    const candidate = Array.isArray(chunk?.candidates) ? chunk.candidates[0] : null;
    if (!candidate) continue;
    if (BLOCKED_FINISH_REASONS.has(candidate.finishReason)) refused = true;
    for (const part of Array.isArray(candidate.content?.parts) ? candidate.content.parts : []) {
      if (typeof part?.text === "string" && part.thought !== true) text += part.text;
    }
  }
  return { refused, text, usage };
}

/**
 * 输出 token = 正文 + 思考。totalTokenCount 的定义是 提示 + 工具提示 + 思考 + 正文，
 * 有它就用减法（不依赖 candidatesTokenCount 里含不含思考）；没有就两项相加。
 */
function usageTokens(usage) {
  const prompt = Math.max(0, Number(usage?.promptTokenCount || 0));
  const toolUse = Math.max(0, Number(usage?.toolUsePromptTokenCount || 0));
  const total = Number(usage?.totalTokenCount);
  const summed = Math.max(0, Number(usage?.candidatesTokenCount || 0)) + Math.max(0, Number(usage?.thoughtsTokenCount || 0));
  const output = Number.isFinite(total) && total >= prompt + toolUse ? total - prompt - toolUse : summed;
  return { inputTokens: prompt + toolUse, outputTokens: output };
}

function answersCost(answers, model) {
  let costUsd = 0;
  let costKnown = true;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const usage of answers) {
    const tokens = usageTokens(usage);
    const cost = tokenCostUsd(model, tokens);
    if (cost === null) costKnown = false;
    else costUsd += cost;
    inputTokens += tokens.inputTokens;
    outputTokens += tokens.outputTokens;
  }
  return { costUsd, costKnown, usage: { input_tokens: inputTokens, output_tokens: outputTokens } };
}

/**
 * Gemini 的密钥无效是 400（错误体 details 里 reason: API_KEY_INVALID），不是
 * 401；只看结构化字段，不看 message 文字。限流的等待时间可能在 RetryInfo 里。
 */
function refineError(response) {
  const error = response.errorPayload?.error;
  const details = Array.isArray(error?.details) ? error.details : [];
  let code = response.code;
  if (error?.status === "UNAUTHENTICATED" || details.some((detail) => detail?.reason === "API_KEY_INVALID")) code = "auth";
  let retryAfterMs = response.retryAfterMs;
  if (retryAfterMs === null) {
    const delay = details.map((detail) => detail?.retryDelay).find((value) => typeof value === "string" && /^\d+(\.\d+)?s$/.test(value));
    if (delay) retryAfterMs = Math.round(parseFloat(delay) * 1000) || null;
  }
  return { ok: false, code, retryAfterMs };
}

async function structuredGeneration(client, { model, systemPrompt, parts, schema, effort, limits, signal }) {
  const attempt = async (maxTokens) => {
    const response = await postJson({
      outboundFetch: client.outboundFetch,
      url: endpoint(client, model, limits.stream),
      headers: client.headers,
      body: requestBody({ systemPrompt, parts, schema, maxTokens, effort }),
      timeoutMs: limits.timeoutMs,
      signal,
      stream: limits.stream,
    });
    if (!response.ok) return refineError(response);
    const answer = readChunks(limits.stream ? response.events : [response.payload]);
    // 流里一块用量都没有（中途断了）：没法计价，按没收到回答处理。
    if (limits.stream && !answer.usage) return { ok: false, code: "network", retryAfterMs: null };
    return { ok: true, ...answer };
  };
  const result = await runStructuredAttempts({ attempt, maxTokens: limits.maxTokens, retryMaxTokens: limits.retryMaxTokens });
  return { ...result, ...answersCost(result.answers, model) };
}

/** 逐张分析一张图：图片块在文字块前；元数据包在 <asset_metadata>…</asset_metadata> 里。 */
export async function analyzeImage(client, { model, image, metadata, signal, systemPrompt, effort }) {
  const level = typeof effort === "string" && ANALYZE_LIMITS_BY_EFFORT[effort] ? effort : "";
  const result = await structuredGeneration(client, {
    model,
    systemPrompt,
    parts: [
      { inlineData: { mimeType: image.mediaType, data: image.base64 } },
      { text: `<asset_metadata>\n${JSON.stringify(metadata)}\n</asset_metadata>` },
    ],
    schema: ANALYSIS_NOTE_JSON_SCHEMA,
    effort: level,
    limits: level ? ANALYZE_LIMITS_BY_EFFORT[level] : ANALYZE_LIMITS_NO_EFFORT,
    signal,
  });
  if (!result.ok) {
    return {
      ok: false,
      code: result.code,
      retryAfterMs: result.retryAfterMs,
      costUsd: result.costUsd,
      costKnown: result.costKnown,
      usage: result.usage,
      model,
    };
  }
  return { ok: true, note: result.value, usage: result.usage, costUsd: result.costUsd, costKnown: result.costKnown, model };
}

/** 一次汇总（或合并）。输出长，一律走流式；解析失败原样重试一次（同 Claude）。 */
export async function summarizeGuide(client, { model, userContent, signal, systemPrompt, effort }) {
  const level = typeof effort === "string" && ANALYZE_LIMITS_BY_EFFORT[effort] ? effort : "";
  const result = await structuredGeneration(client, {
    model,
    systemPrompt,
    parts: [{ text: userContent }],
    schema: GUIDE_OUTPUT_JSON_SCHEMA,
    effort: level,
    limits: {
      maxTokens: SUMMARY_HIGH_EFFORTS.has(level) ? 65536 : 32768,
      retryMaxTokens: 0,
      timeoutMs: SUMMARY_TIMEOUT_MS,
      stream: true,
    },
    signal,
  });
  if (!result.ok) {
    return {
      ok: false,
      code: result.code === "bad-output" ? "summary-error" : result.code,
      retryAfterMs: result.retryAfterMs,
      usage: result.usage,
      costUsd: result.costUsd,
      costKnown: result.costKnown,
    };
  }
  return {
    ok: true,
    guide: result.value,
    usage: result.usage,
    costUsd: result.costUsd,
    costKnown: result.costKnown,
    billedModel: model,
    costModel: model,
    fallbackUsed: false,
  };
}
