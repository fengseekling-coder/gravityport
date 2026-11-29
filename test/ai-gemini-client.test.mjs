// 学习的 Gemini 调用（desktop/ai/gemini-client.mjs，11-29）：真模块 + 假 fetch，
// 不向任何真实地址发请求。请求形状、被安全策略拦下 / 截断重试 / 解析失败、
// 错误归类（密钥无效是 400）、流式、含思考的计价逐条核对；期望的美元数手算写死。
import assert from "node:assert/strict";
import test from "node:test";

import { analyzeImage, createGeminiClient, summarizeGuide } from "../desktop/ai/gemini-client.mjs";
import { ANALYSIS_NOTE_JSON_SCHEMA, GUIDE_OUTPUT_JSON_SCHEMA } from "../lib/ai/learning-schema.mjs";

const FAKE_KEY = `AIzaTEST${"0".repeat(30)}1234`;
const BASE = "https://generativelanguage.googleapis.com";
const IMAGE = { mediaType: "image/jpeg", base64: "AAAA" };
const METADATA = { id: "a1" };
const GOOD_NOTE = { subject: "一张测试图", style_keywords: ["flat"] };
const GOOD_GUIDE = { entries: [{ section: "positioning", text: "扁平插画", swatches: [], sources: [1] }] };

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function generation(text, {
  finishReason = "STOP",
  usageMetadata = { promptTokenCount: 2276, candidatesTokenCount: 500, thoughtsTokenCount: 300, totalTokenCount: 3076 },
  parts,
} = {}) {
  return {
    candidates: [{ content: { role: "model", parts: parts || [{ text }] }, finishReason, index: 0 }],
    usageMetadata,
    modelVersion: "gemini-4-hydrogen",
  };
}

function sseResponse(chunks) {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join(""), {
    status: 200, headers: { "content-type": "text/event-stream" },
  });
}

function makeClient(respond) {
  const calls = [];
  const outboundFetch = async (url, init) => {
    const call = {
      url: String(url),
      init,
      headers: Object.fromEntries(new Headers(init.headers || {}).entries()),
      body: JSON.parse(init.body),
    };
    calls.push(call);
    return respond(call, calls.length);
  };
  return { calls, client: createGeminiClient({ apiKey: FAKE_KEY, baseURL: `${BASE}/`, outboundFetch }) };
}

const analyze = (client, extra = {}) => analyzeImage(client, {
  model: "gemini-4-hydrogen", image: IMAGE, metadata: METADATA, systemPrompt: "SYS_A", effort: "medium", ...extra,
});

test("请求形状：原生 generateContent、x-goog-api-key（不放网址里）、钉死 redirect/credentials；系统提示、图在文字前；responseJsonSchema；思考档位小写", async () => {
  const { calls, client } = makeClient(() => jsonResponse(200, generation(JSON.stringify(GOOD_NOTE))));
  const outcome = await analyze(client);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.note, GOOD_NOTE);
  assert.equal(outcome.model, "gemini-4-hydrogen");
  const [call] = calls;
  assert.equal(call.url, `${BASE}/v1beta/models/gemini-4-hydrogen:generateContent`);
  assert.equal(call.url.includes(FAKE_KEY), false, "the key never goes into the URL");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "error");
  assert.equal(call.init.credentials, "omit");
  assert.equal(call.headers["x-goog-api-key"], FAKE_KEY);
  assert.equal(call.headers.authorization, undefined);
  assert.deepEqual(Object.keys(call.body), ["systemInstruction", "contents", "generationConfig"]);
  assert.deepEqual(call.body.systemInstruction, { parts: [{ text: "SYS_A" }] });
  assert.deepEqual(call.body.contents, [{
    role: "user",
    parts: [
      { inlineData: { mimeType: "image/jpeg", data: "AAAA" } },
      { text: "<asset_metadata>\n{\"id\":\"a1\"}\n</asset_metadata>" },
    ],
  }]);
  assert.deepEqual(call.body.generationConfig, {
    responseMimeType: "application/json",
    responseJsonSchema: JSON.parse(JSON.stringify(ANALYSIS_NOTE_JSON_SCHEMA)),
    maxOutputTokens: 16384,
    thinkingConfig: { thinkingLevel: "medium" },
  });
});

test("各档上限：最低 / 低 8192、中 16384、高与很高 32768 且走流式；没有档位的模型不传 thinkingConfig", async () => {
  for (const [effort, maxTokens, stream] of [["minimal", 8192, false], ["low", 8192, false], ["medium", 16384, false], ["high", 32768, true], ["xhigh", 32768, true]]) {
    const { calls, client } = makeClient(() => (stream
      ? sseResponse([generation(JSON.stringify(GOOD_NOTE))])
      : jsonResponse(200, generation(JSON.stringify(GOOD_NOTE)))));
    const outcome = await analyze(client, { effort });
    assert.equal(outcome.ok, true, effort);
    assert.equal(calls[0].body.generationConfig.maxOutputTokens, maxTokens, effort);
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: effort });
    assert.equal(calls[0].url.endsWith(stream ? ":streamGenerateContent?alt=sse" : ":generateContent"), true, effort);
  }
  // Gemini 2.5 Flash-Lite 没有档位（它用 thinkingBudget、默认不思考）；OpenAI 才有的 none / max 也不传。
  for (const effort of ["", "none", "max"]) {
    const { calls, client } = makeClient(() => jsonResponse(200, generation(JSON.stringify(GOOD_NOTE))));
    const outcome = await analyze(client, { model: "gemini-2.5-flash-lite", effort });
    assert.equal(outcome.ok, true);
    assert.equal("thinkingConfig" in calls[0].body.generationConfig, false, `effort ${JSON.stringify(effort)}`);
    assert.equal(calls[0].body.generationConfig.maxOutputTokens, 8192);
    assert.equal(calls[0].url, `${BASE}/v1beta/models/gemini-2.5-flash-lite:generateContent`);
  }
});

test("计价：输出 = 正文 + 思考（用 totalTokenCount 减提示词算，不依赖 candidatesTokenCount 含不含思考）；思考块不进正文", async () => {
  const withThoughtPart = makeClient(() => jsonResponse(200, generation("", {
    parts: [{ text: "let me think", thought: true }, { text: JSON.stringify(GOOD_NOTE) }],
    usageMetadata: { promptTokenCount: 2276, candidatesTokenCount: 500, thoughtsTokenCount: 300, totalTokenCount: 3076 },
  })));
  const outcome = await analyze(withThoughtPart.client);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.note, GOOD_NOTE);
  // gemini-4-hydrogen $1.50 / $7.50：(2276 × 1.5 + 800 × 7.5) / 1e6 = 0.009414
  assert.ok(Math.abs(outcome.costUsd - 0.009414) < 1e-12, `cost ${outcome.costUsd}`);
  assert.deepEqual(outcome.usage, { input_tokens: 2276, output_tokens: 800 });

  // candidatesTokenCount 已经含思考的写法：total 仍是 3076，输出还是 800，不重复算。
  const inclusive = makeClient(() => jsonResponse(200, generation(JSON.stringify(GOOD_NOTE), {
    usageMetadata: { promptTokenCount: 2276, candidatesTokenCount: 800, thoughtsTokenCount: 300, totalTokenCount: 3076 },
  })));
  assert.equal((await analyze(inclusive.client)).usage.output_tokens, 800);

  // 没给 totalTokenCount：两项相加。
  const noTotal = makeClient(() => jsonResponse(200, generation(JSON.stringify(GOOD_NOTE), {
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50 },
  })));
  assert.equal((await analyze(noTotal.client)).usage.output_tokens, 250);
});

test("被拦下：finishReason SAFETY / RECITATION / PROHIBITED_CONTENT，或提示词被拦（promptFeedback.blockReason、没有候选）→ refusal，不重试、照样计价", async () => {
  const replies = [
    generation("", { finishReason: "SAFETY", parts: [], usageMetadata: { promptTokenCount: 2000, totalTokenCount: 2000 } }),
    generation("", { finishReason: "RECITATION", parts: [], usageMetadata: { promptTokenCount: 2000, totalTokenCount: 2000 } }),
    generation("", { finishReason: "PROHIBITED_CONTENT", parts: [], usageMetadata: { promptTokenCount: 2000, totalTokenCount: 2000 } }),
    { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 2000, totalTokenCount: 2000 } },
  ];
  for (const reply of replies) {
    const { calls, client } = makeClient(() => jsonResponse(200, reply));
    const outcome = await analyze(client);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "refusal");
    assert.equal(calls.length, 1);
    assert.ok(Math.abs(outcome.costUsd - (2000 * 1.5) / 1e6) < 1e-12);
  }
});

test("截断（MAX_TOKENS）或解析失败：用放大的上限重试一次，两条回答都计价；两次都坏 → bad-output", async () => {
  const retried = makeClient((_call, index) => jsonResponse(200, index === 1
    ? generation("{\"subject\": \"cut", { finishReason: "MAX_TOKENS", usageMetadata: { promptTokenCount: 2276, totalTokenCount: 2276 + 16384 } })
    : generation(JSON.stringify(GOOD_NOTE), { usageMetadata: { promptTokenCount: 2276, totalTokenCount: 2276 + 900 } })));
  const outcome = await analyze(retried.client);
  assert.equal(outcome.ok, true);
  assert.equal(retried.calls[0].body.generationConfig.maxOutputTokens, 16384);
  assert.equal(retried.calls[1].body.generationConfig.maxOutputTokens, 32768);
  const expected = (2276 * 1.5 + 16384 * 7.5) / 1e6 + (2276 * 1.5 + 900 * 7.5) / 1e6;
  assert.ok(Math.abs(outcome.costUsd - expected) < 1e-12, `both attempts billed, got ${outcome.costUsd}`);

  const bad = makeClient(() => jsonResponse(200, generation("not json")));
  const failed = await analyze(bad.client);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "bad-output");
  assert.equal(bad.calls.length, 2);
});

test("错误归类：密钥无效是 400 + API_KEY_INVALID → auth；403 auth、429 rate-limit（RetryInfo 或 retry-after）、5xx server、其它 400 / 404 rejected、连不上 network", async () => {
  const cases = [
    [() => jsonResponse(400, { error: { code: 400, message: `API key not valid: ${FAKE_KEY}`, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }] } }), "auth", null],
    [() => jsonResponse(401, { error: { code: 401, status: "UNAUTHENTICATED" } }), "auth", null],
    [() => jsonResponse(403, { error: { code: 403, status: "PERMISSION_DENIED" } }), "auth", null],
    [() => jsonResponse(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }] } }), "rate-limit", 12000],
    [() => jsonResponse(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "3" }), "rate-limit", 3000],
    [() => jsonResponse(503, { error: { code: 503, status: "UNAVAILABLE" } }), "server", null],
    [() => jsonResponse(400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "schema too complex" } }), "rejected", null],
    [() => jsonResponse(404, { error: { code: 404, status: "NOT_FOUND" } }), "rejected", null],
    [() => { throw new TypeError("fetch failed"); }, "network", null],
  ];
  for (const [respond, code, retryAfterMs] of cases) {
    const { calls, client } = makeClient(respond);
    const outcome = await analyze(client);
    assert.equal(outcome.ok, false, code);
    assert.equal(outcome.code, code);
    assert.equal(outcome.retryAfterMs, retryAfterMs, code);
    assert.equal(outcome.costUsd, 0, code);
    assert.equal(calls.length, 1);
    assert.equal(JSON.stringify(outcome).includes(FAKE_KEY), false, "the outcome never carries the key or the server's text");
  }
});

test("汇总：一律走流式（streamGenerateContent?alt=sse）、32768（高及以上 65536）；各块正文拼起来、用量取最后一块；流里没有用量 → network", async () => {
  const text = JSON.stringify(GOOD_GUIDE);
  const ok = makeClient(() => sseResponse([
    { candidates: [{ content: { role: "model", parts: [{ text: text.slice(0, 20) }] }, index: 0 }] },
    { candidates: [{ content: { role: "model", parts: [{ text: text.slice(20) }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 51000, candidatesTokenCount: 5000, thoughtsTokenCount: 1000, totalTokenCount: 57000 } },
  ]));
  const outcome = await summarizeGuide(ok.client, { model: "gemini-4-hydrogen", userContent: "USER_S", systemPrompt: "SYS_S", effort: "medium" });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.guide, GOOD_GUIDE);
  assert.equal(outcome.billedModel, "gemini-4-hydrogen");
  assert.equal(outcome.fallbackUsed, false);
  // (51000 × 1.5 + 6000 × 7.5) / 1e6 = 0.1215
  assert.ok(Math.abs(outcome.costUsd - 0.1215) < 1e-12, `cost ${outcome.costUsd}`);
  const [call] = ok.calls;
  assert.equal(call.url, `${BASE}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`);
  assert.deepEqual(call.body.contents, [{ role: "user", parts: [{ text: "USER_S" }] }]);
  assert.deepEqual(call.body.generationConfig, {
    responseMimeType: "application/json",
    responseJsonSchema: JSON.parse(JSON.stringify(GUIDE_OUTPUT_JSON_SCHEMA)),
    maxOutputTokens: 32768,
    thinkingConfig: { thinkingLevel: "medium" },
  });

  const high = makeClient(() => sseResponse([generation(text)]));
  await summarizeGuide(high.client, { model: "gemini-4-hydrogen", userContent: "U", systemPrompt: "S", effort: "xhigh" });
  assert.equal(high.calls[0].body.generationConfig.maxOutputTokens, 65536);

  const cut = makeClient(() => sseResponse([{ candidates: [{ content: { parts: [{ text: text.slice(0, 20) }] }, index: 0 }] }]));
  const failed = await summarizeGuide(cut.client, { model: "gemini-4-hydrogen", userContent: "U", systemPrompt: "S", effort: "medium" });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "network");

  const bad = makeClient(() => sseResponse([generation("still not json", { usageMetadata: { promptTokenCount: 100, totalTokenCount: 200 } })]));
  const badOutcome = await summarizeGuide(bad.client, { model: "gemini-4-hydrogen", userContent: "U", systemPrompt: "S", effort: "medium" });
  assert.equal(badOutcome.code, "summary-error");
  assert.equal(bad.calls.length, 2);
});
