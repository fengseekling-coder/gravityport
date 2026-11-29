// 学习用的 OpenAI / Gemini 调用共用的 HTTP 小件：发一次 JSON 请求、读 JSON 或
// SSE 回答、按状态码归类、读重试等待时间。
//
// 和 Claude 客户端同一条边界：密钥只活在主进程；带密钥的请求一律
// redirect: "error"、credentials: "omit"（跟着跳转走可能把密钥带到别的站点）。
// 服务返回的错误原文可能带半截密钥或提示词，这里只交回归类、状态码和解析后
// 的结构（给调用方按字段判断），原文不进日志、不进任何返回给界面的值。

const MAX_ERROR_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BODY_BYTES = 32 * 1024 * 1024;

/**
 * 解析响应头里的 retry-after-ms / retry-after（与 Anthropic SDK client.mjs 887–904 行
 * 一致）。先看 retry-after-ms（浮点毫秒），没有/无效/为 0 再看 retry-after（浮点秒数
 * 或 HTTP 日期）。结果为有限正数时返回毫秒数，否则返回 null；不设上限（上限由
 * runner 决定）。
 */
export function retryAfterMsFromHeaders(headers, nowMs = Date.now()) {
  if (!headers || typeof headers.get !== "function") return null;
  let timeoutMs;
  const retryAfterMsHeader = headers.get("retry-after-ms");
  if (retryAfterMsHeader) {
    const parsedMs = parseFloat(retryAfterMsHeader);
    if (Number.isFinite(parsedMs) && parsedMs > 0) timeoutMs = parsedMs;
  }
  if (timeoutMs === undefined) {
    const retryAfterHeader = headers.get("retry-after");
    if (retryAfterHeader) {
      const parsedSeconds = parseFloat(retryAfterHeader);
      if (!Number.isNaN(parsedSeconds)) {
        timeoutMs = parsedSeconds * 1000;
      } else {
        timeoutMs = Date.parse(retryAfterHeader) - nowMs;
      }
    }
  }
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null;
}

/** 只按状态码归类（永不按错误文字判断）。调用方可以再按错误体里的字段细分。 */
export function classifyHttpStatus(status) {
  const code = Number(status);
  if (code === 401 || code === 403) return "auth";
  if (code === 429) return "rate-limit";
  if (code >= 500) return "server";
  if (code === 400 || code === 404 || code === 413 || code === 422) return "rejected";
  return "unknown";
}

async function readCappedText(response, maxBytes) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    try {
      const text = await response.text();
      return text.length > maxBytes ? null : text;
    } catch {
      return null;
    }
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch {
    return null;
  }
}

function parseJsonObject(text) {
  if (typeof text !== "string" || !text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** 读 SSE：逐个交出 `data:` 行里的 JSON（`[DONE]` 和解析不了的行跳过）。 */
async function* sseJsonEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let total = 0;
  const flush = function* (final) {
    for (;;) {
      const match = /\r?\n/.exec(buffer);
      if (!match) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      const parsed = parseJsonObject(data);
      if (parsed) yield parsed;
    }
    if (final && buffer.startsWith("data:")) {
      const parsed = parseJsonObject(buffer.slice(5).trim());
      buffer = "";
      if (parsed) yield parsed;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("response too large");
    }
    buffer += decoder.decode(value, { stream: true });
    yield* flush(false);
  }
  buffer += decoder.decode();
  yield* flush(true);
}

/**
 * 发一次 POST JSON。返回：
 *   { ok: true, payload }            非流式：解析后的 JSON
 *   { ok: true, events }             流式：按顺序收到的 SSE JSON 事件
 *   { ok: false, code, status, retryAfterMs, errorPayload }
 * 连不上、超时、被取消、回答读不完整 → code "network"（没有回答，不计价）。
 */
export async function postJson({ outboundFetch, url, headers = {}, body, timeoutMs, signal, stream = false }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await outboundFetch(url, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch {
    return { ok: false, code: "network", status: 0, retryAfterMs: null, errorPayload: null };
  }
  if (!response.ok) {
    const errorPayload = parseJsonObject(await readCappedText(response, MAX_ERROR_BODY_BYTES));
    return {
      ok: false,
      code: classifyHttpStatus(response.status),
      status: response.status,
      retryAfterMs: retryAfterMsFromHeaders(response.headers),
      errorPayload,
    };
  }
  if (stream) {
    if (!response.body || typeof response.body.getReader !== "function") {
      return { ok: false, code: "network", status: response.status, retryAfterMs: null, errorPayload: null };
    }
    const events = [];
    try {
      for await (const event of sseJsonEvents(response)) events.push(event);
    } catch {
      // 流断在半路：已经收到的不完整，不当回答用（没有用量就没法计价）。
      return { ok: false, code: "network", status: response.status, retryAfterMs: null, errorPayload: null };
    }
    return { ok: true, events };
  }
  const payload = parseJsonObject(await readCappedText(response, MAX_RESPONSE_BODY_BYTES));
  if (!payload) return { ok: false, code: "network", status: response.status, retryAfterMs: null, errorPayload: null };
  return { ok: true, payload };
}

/** 模型交回的文字按 JSON 解析成对象；不是对象 → null。 */
export function parseStructuredText(text) {
  return parseJsonObject(typeof text === "string" ? text.trim() : "");
}

/**
 * 一次结构化补全的公共骨架（同 Claude 客户端的 createStructuredMessage）：
 * 被拒 → refusal；解析失败或被截断 → 用 retryMaxTokens 重试一次，还不行 →
 * bad-output。attempt(maxTokens) 交回 { ok:false, code, retryAfterMs } 或
 * { ok:true, refused, text, usage }；收到的每一条回答的 usage 都记进 answers
 * （被拒、被截断的那几次服务端照样收费）。
 */
export async function runStructuredAttempts({ attempt, maxTokens, retryMaxTokens }) {
  const answers = [];
  let limit = maxTokens;
  let retried = false;
  for (;;) {
    const result = await attempt(limit);
    if (!result.ok) return { ok: false, code: result.code, retryAfterMs: result.retryAfterMs ?? null, answers };
    answers.push(result.usage);
    if (result.refused) return { ok: false, code: "refusal", retryAfterMs: null, answers };
    const parsed = parseStructuredText(result.text);
    if (parsed) return { ok: true, value: parsed, answers };
    if (!retried) {
      retried = true;
      if (retryMaxTokens) limit = retryMaxTokens;
      continue;
    }
    return { ok: false, code: "bad-output", retryAfterMs: null, answers };
  }
}
