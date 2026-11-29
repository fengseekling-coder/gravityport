// 学习的 OpenAI 调用（11-29）：预设 OpenAI 和「OpenAI 格式」的自定义服务都走
// Chat Completions。官方对新项目推荐 Responses，但 Chat Completions 对 GPT-6 各
// 型号仍然支持看图、按 JSON Schema 输出和推理强度（不带工具调用时），而第三方
// 网关基本只实现这一个，一套实现两边都能用。
//
// 交回的结果和 claude-client.mjs 的 analyzeImage / summarizeGuide 同形，runner
// 不用分家。密钥、错误原文的边界见 provider-http.mjs。
//
// 请求里不带 temperature / top_p（GPT-6.2 会拒）；想多少用 reasoning_effort
// 控制，没有档位的模型（单价表外的、网关上的）不传，用它自己的默认。
// 推理 token 计入 max_completion_tokens、按输出价计费，所以上限给得比 Claude 宽。

import {
  ANALYSIS_NOTE_JSON_SCHEMA,
  GUIDE_OUTPUT_JSON_SCHEMA,
} from "../../lib/ai/learning-schema.mjs";
import { tokenCostUsd } from "../../lib/ai/learning-cost.mjs";
import { postJson, runStructuredAttempts } from "./provider-http.mjs";

const ANALYZE_LIMITS_BY_EFFORT = {
  none: { maxTokens: 8000, retryMaxTokens: 16000, timeoutMs: 60_000, stream: false },
  minimal: { maxTokens: 8000, retryMaxTokens: 16000, timeoutMs: 60_000, stream: false },
  low: { maxTokens: 8000, retryMaxTokens: 16000, timeoutMs: 60_000, stream: false },
  medium: { maxTokens: 16000, retryMaxTokens: 32000, timeoutMs: 120_000, stream: false },
  high: { maxTokens: 32000, retryMaxTokens: 64000, timeoutMs: 600_000, stream: true },
  xhigh: { maxTokens: 32000, retryMaxTokens: 64000, timeoutMs: 600_000, stream: true },
  max: { maxTokens: 32000, retryMaxTokens: 64000, timeoutMs: 600_000, stream: true },
};
// 没有档位的模型不知道它想多久：给中档的额度、10 分钟超时；不走流式（网关不一定
// 在流里带用量，没有用量就没法计价）。
const ANALYZE_LIMITS_NO_EFFORT = { maxTokens: 16000, retryMaxTokens: 32000, timeoutMs: 600_000, stream: false };
const SUMMARY_HIGH_EFFORTS = new Set(["high", "xhigh", "max"]);
const SUMMARY_TIMEOUT_MS = 600_000;

/**
 * preset 为真是官方 OpenAI（地址不带 /v1）；否则是自定义服务，用户填的地址已经
 * 到 /v1 这一层（同「测试连接」拼 /models 的规则）。
 */
export function createOpenAiClient({ apiKey, baseURL, outboundFetch, preset = false }) {
  const base = String(baseURL || "").replace(/\/+$/, "");
  return {
    endpoint: preset ? `${base}/v1/chat/completions` : `${base}/chat/completions`,
    headers: { authorization: `Bearer ${apiKey}` },
    outboundFetch,
  };
}

function chatBody({ model, systemPrompt, userContent, schemaName, schema, maxTokens, effort, stream }) {
  return {
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
    response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
    max_completion_tokens: maxTokens,
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
}

/** 非流式回答 → { refused, text, usage }。 */
function readCompletion(payload) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const message = choice?.message;
  const refused = (typeof message?.refusal === "string" && message.refusal !== "") || choice?.finish_reason === "content_filter";
  return { refused, text: messageText(message?.content), usage: payload?.usage || null };
}

/** 流式回答：把各块的 delta 拼起来；用量在最后一个 choices 为空的块里。 */
function readCompletionStream(events) {
  let text = "";
  let refused = false;
  let usage = null;
  for (const event of events) {
    if (event?.usage) usage = event.usage;
    const choice = Array.isArray(event?.choices) ? event.choices[0] : null;
    if (!choice) continue;
    if (typeof choice.delta?.content === "string") text += choice.delta.content;
    if (typeof choice.delta?.refusal === "string" && choice.delta.refusal !== "") refused = true;
    if (choice.finish_reason === "content_filter") refused = true;
  }
  return { refused, text, usage };
}

/** prompt_tokens 里已含缓存命中的部分；命中的按缓存读计价，其余按输入价。 */
function usageTokens(usage) {
  const prompt = Math.max(0, Number(usage?.prompt_tokens || 0));
  const cached = Math.min(prompt, Math.max(0, Number(usage?.prompt_tokens_details?.cached_tokens || 0)));
  return {
    inputTokens: prompt - cached,
    cacheReadTokens: cached,
    outputTokens: Math.max(0, Number(usage?.completion_tokens || 0)),
    promptTokens: prompt,
  };
}

/**
 * 收到的每一条回答都算钱（被拒、被截断、解析失败后重试的那几次照样收费）。
 * 一律按所选模型的单价算：回答里的 model 可能是带日期的快照名，单价表里查不到。
 */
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
    inputTokens += tokens.promptTokens;
    outputTokens += tokens.outputTokens;
  }
  return { costUsd, costKnown, usage: { input_tokens: inputTokens, output_tokens: outputTokens } };
}

async function structuredCompletion(client, { model, systemPrompt, userContent, schemaName, schema, effort, limits, signal }) {
  const attempt = async (maxTokens) => {
    const response = await postJson({
      outboundFetch: client.outboundFetch,
      url: client.endpoint,
      headers: client.headers,
      body: chatBody({ model, systemPrompt, userContent, schemaName, schema, maxTokens, effort, stream: limits.stream }),
      timeoutMs: limits.timeoutMs,
      signal,
      stream: limits.stream,
    });
    if (!response.ok) return { ok: false, code: response.code, retryAfterMs: response.retryAfterMs };
    const answer = limits.stream ? readCompletionStream(response.events) : readCompletion(response.payload);
    // 流里没带用量（中途断了，或网关不支持）：没法计价，按没收到回答处理。
    if (limits.stream && !answer.usage) return { ok: false, code: "network", retryAfterMs: null };
    return { ok: true, ...answer };
  };
  const result = await runStructuredAttempts({ attempt, maxTokens: limits.maxTokens, retryMaxTokens: limits.retryMaxTokens });
  return { ...result, ...answersCost(result.answers, model) };
}

/** 逐张分析一张图：图片块在文字块前；元数据包在 <asset_metadata>…</asset_metadata> 里。 */
export async function analyzeImage(client, { model, image, metadata, signal, systemPrompt, effort }) {
  const level = typeof effort === "string" ? effort : "";
  const limits = ANALYZE_LIMITS_BY_EFFORT[level] || ANALYZE_LIMITS_NO_EFFORT;
  const result = await structuredCompletion(client, {
    model,
    systemPrompt,
    userContent: [
      { type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.base64}` } },
      { type: "text", text: `<asset_metadata>\n${JSON.stringify(metadata)}\n</asset_metadata>` },
    ],
    schemaName: "analysis_note",
    schema: ANALYSIS_NOTE_JSON_SCHEMA,
    effort: ANALYZE_LIMITS_BY_EFFORT[level] ? level : "",
    limits,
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

/** 一次汇总（或合并）。输出长，有档位的模型走流式；解析失败原样重试一次（同 Claude）。 */
export async function summarizeGuide(client, { model, userContent, signal, systemPrompt, effort }) {
  const level = typeof effort === "string" && ANALYZE_LIMITS_BY_EFFORT[effort] ? effort : "";
  const result = await structuredCompletion(client, {
    model,
    systemPrompt,
    userContent,
    schemaName: "style_guide",
    schema: GUIDE_OUTPUT_JSON_SCHEMA,
    effort: level,
    limits: {
      maxTokens: SUMMARY_HIGH_EFFORTS.has(level) ? 64000 : 32000,
      retryMaxTokens: 0,
      timeoutMs: SUMMARY_TIMEOUT_MS,
      stream: level !== "",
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
