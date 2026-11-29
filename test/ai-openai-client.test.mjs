// 学习的 OpenAI 调用（desktop/ai/openai-client.mjs，11-29）：真模块 + 假 fetch，
// 不向任何真实地址发请求。请求形状、被拒 / 截断重试 / 解析失败、错误归类、
// 流式、计价逐条核对；期望的美元数手算写死。
import assert from "node:assert/strict";
import test from "node:test";

import { analyzeImage, createOpenAiClient, summarizeGuide } from "../desktop/ai/openai-client.mjs";
import { learningProviderFor } from "../desktop/ai/learning-providers.mjs";
import { classifyHttpStatus, retryAfterMsFromHeaders } from "../desktop/ai/provider-http.mjs";
import { ANALYSIS_NOTE_JSON_SCHEMA, GUIDE_OUTPUT_JSON_SCHEMA } from "../lib/ai/learning-schema.mjs";

const FAKE_KEY = `sk-test-${"0".repeat(30)}5678`;
const IMAGE = { mediaType: "image/jpeg", base64: "AAAA" };
const METADATA = { id: "a1" };
const GOOD_NOTE = { subject: "一张测试图", style_keywords: ["flat"] };
const GOOD_GUIDE = { entries: [{ section: "positioning", text: "扁平插画", swatches: [], sources: [1] }] };

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function completion(content, { finish = "stop", refusal = null, usage = { prompt_tokens: 2276, completion_tokens: 800 } } = {}) {
  return {
    id: "chatcmpl_1", object: "chat.completion", model: "gpt-6-luna-2026-05-01",
    choices: [{ index: 0, message: { role: "assistant", content, refusal }, finish_reason: finish }],
    usage,
  };
}

function sseResponse(chunks) {
  const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** 记下每次请求；respond(call, index) 给回答，index 从 1 起。 */
function makeClient(respond, { preset = true, baseURL = "https://api.openai.com" } = {}) {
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
  return { calls, client: createOpenAiClient({ apiKey: FAKE_KEY, baseURL, outboundFetch, preset }) };
}

const analyze = (client, extra = {}) => analyzeImage(client, {
  model: "gpt-6-luna", image: IMAGE, metadata: METADATA, systemPrompt: "SYS_A", effort: "medium", ...extra,
});

test("请求形状（官方 OpenAI）：/v1/chat/completions、Bearer、钉死 redirect/credentials；system + 图在文字前；严格 json_schema；中档 16000；不带 temperature / stream", async () => {
  const { calls, client } = makeClient(() => jsonResponse(200, completion(JSON.stringify(GOOD_NOTE))));
  const outcome = await analyze(client);
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.note, GOOD_NOTE);
  assert.equal(outcome.model, "gpt-6-luna", "reports the chosen model, not the dated snapshot in the answer");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "error");
  assert.equal(call.init.credentials, "omit");
  assert.equal(call.headers.authorization, `Bearer ${FAKE_KEY}`);
  assert.equal(call.headers["x-api-key"], undefined);
  assert.deepEqual(Object.keys(call.body), ["model", "messages", "response_format", "max_completion_tokens", "reasoning_effort"]);
  assert.equal(call.body.model, "gpt-6-luna");
  assert.deepEqual(call.body.messages[0], { role: "system", content: "SYS_A" });
  assert.deepEqual(call.body.messages[1], {
    role: "user",
    content: [
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
      { type: "text", text: "<asset_metadata>\n{\"id\":\"a1\"}\n</asset_metadata>" },
    ],
  });
  assert.deepEqual(call.body.response_format, {
    type: "json_schema",
    json_schema: { name: "analysis_note", strict: true, schema: JSON.parse(JSON.stringify(ANALYSIS_NOTE_JSON_SCHEMA)) },
  });
  assert.equal(call.body.max_completion_tokens, 16000);
  assert.equal(call.body.reasoning_effort, "medium");
});

test("自定义服务：地址已到 /v1 这一层，只拼 /chat/completions；没有档位的模型不传 reasoning_effort、不走流式", async () => {
  const { calls, client } = makeClient(
    () => jsonResponse(200, completion(JSON.stringify(GOOD_NOTE))),
    { preset: false, baseURL: "http://127.0.0.1:9100/v1/" },
  );
  const outcome = await analyze(client, { model: "flow-model-a", effort: "" });
  assert.equal(outcome.ok, true);
  assert.equal(calls[0].url, "http://127.0.0.1:9100/v1/chat/completions");
  assert.equal("reasoning_effort" in calls[0].body, false);
  assert.equal("stream" in calls[0].body, false);
  assert.equal(calls[0].body.max_completion_tokens, 16000);
  // 认不出的档位（别家的 minimal 以外的怪值）同样不传。
  const again = await analyze(client, { model: "flow-model-a", effort: "turbo" });
  assert.equal(again.ok, true);
  assert.equal("reasoning_effort" in calls[1].body, false);
});

test("各档上限：不推理 / 低 8000（重试 16000）、中 16000、高及以上 32000 且走流式", async () => {
  for (const [effort, maxTokens, stream] of [["none", 8000, false], ["low", 8000, false], ["medium", 16000, false], ["high", 32000, true], ["max", 32000, true]]) {
    const { calls, client } = makeClient(() => (stream
      ? sseResponse([
        { choices: [{ index: 0, delta: { content: JSON.stringify(GOOD_NOTE) }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 20 } },
      ])
      : jsonResponse(200, completion(JSON.stringify(GOOD_NOTE)))));
    const outcome = await analyze(client, { effort });
    assert.equal(outcome.ok, true, effort);
    assert.equal(calls[0].body.max_completion_tokens, maxTokens, effort);
    assert.equal(calls[0].body.reasoning_effort, effort);
    assert.equal(calls[0].body.stream === true, stream, effort);
    if (stream) assert.deepEqual(calls[0].body.stream_options, { include_usage: true });
  }
});

test("计价：缓存命中的输入按 0.1 倍、其余按输入价、输出含推理；用量报的是完整的 prompt_tokens", async () => {
  const { client } = makeClient(() => jsonResponse(200, completion(JSON.stringify(GOOD_NOTE), {
    usage: { prompt_tokens: 2276, completion_tokens: 800, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens_details: { reasoning_tokens: 300 } },
  })));
  const outcome = await analyze(client);
  // gpt-6-luna $0.10 / $0.50：(1276 × 0.10 + 1000 × 0.10 × 0.1 + 800 × 0.50) / 1e6 = 0.0005376
  assert.ok(Math.abs(outcome.costUsd - 0.0005376) < 1e-12, `cost ${outcome.costUsd}`);
  assert.equal(outcome.costKnown, true);
  assert.deepEqual(outcome.usage, { input_tokens: 2276, output_tokens: 800 });
});

test("单价表外的模型按这家最贵的一档估算（GPT-6 Astra $10 / $50），不当成不要钱", async () => {
  const { client } = makeClient(() => jsonResponse(200, completion(JSON.stringify(GOOD_NOTE), { usage: { prompt_tokens: 1000, completion_tokens: 100 } })));
  const outcome = await analyze(client, { model: "gpt-9-preview", effort: "" });
  assert.ok(Math.abs(outcome.costUsd - (1000 * 10 + 100 * 50) / 1e6) < 1e-12, `cost ${outcome.costUsd}`);
});

test("被拒：message.refusal 或 finish_reason content_filter → refusal，不重试，那条回答照样计价", async () => {
  for (const reply of [
    completion(null, { refusal: "I can't help with that.", usage: { prompt_tokens: 2000, completion_tokens: 100 } }),
    completion("", { finish: "content_filter", usage: { prompt_tokens: 2000, completion_tokens: 100 } }),
  ]) {
    const { calls, client } = makeClient(() => jsonResponse(200, reply));
    const outcome = await analyze(client);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "refusal");
    assert.equal(calls.length, 1);
    assert.ok(Math.abs(outcome.costUsd - (2000 * 0.1 + 100 * 0.5) / 1e6) < 1e-12);
  }
});

test("截断或解析失败：用放大的上限重试一次，两条回答都计价；两次都坏 → bad-output", async () => {
  const truncated = completion("{\"subject\": \"cut", { finish: "length", usage: { prompt_tokens: 2276, completion_tokens: 16000 } });
  const retried = makeClient((_call, index) => jsonResponse(200, index === 1
    ? truncated
    : completion(JSON.stringify(GOOD_NOTE), { usage: { prompt_tokens: 2276, completion_tokens: 900 } })));
  const outcome = await analyze(retried.client);
  assert.equal(outcome.ok, true);
  assert.equal(retried.calls.length, 2);
  assert.equal(retried.calls[0].body.max_completion_tokens, 16000);
  assert.equal(retried.calls[1].body.max_completion_tokens, 32000);
  const expected = (2276 * 0.1 + 16000 * 0.5) / 1e6 + (2276 * 0.1 + 900 * 0.5) / 1e6;
  assert.ok(Math.abs(outcome.costUsd - expected) < 1e-12, `both attempts billed, got ${outcome.costUsd}`);
  assert.deepEqual(outcome.usage, { input_tokens: 4552, output_tokens: 16900 });

  const bad = makeClient(() => jsonResponse(200, completion("not json at all")));
  const failed = await analyze(bad.client);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "bad-output");
  assert.equal(bad.calls.length, 2);
  assert.ok(failed.costUsd > 0);
});

test("错误归类只看状态码：401/403 auth、429 rate-limit（带 retry-after）、5xx server、400/404 rejected、连不上 network；都没有回答、不计价", async () => {
  const cases = [
    [() => jsonResponse(401, { error: { message: `Incorrect API key provided: ${FAKE_KEY}`, type: "invalid_request_error", code: "invalid_api_key" } }), "auth", null],
    [() => jsonResponse(403, { error: { message: "Country not supported" } }), "auth", null],
    [() => jsonResponse(429, { error: { message: "Rate limit reached", type: "rate_limit_error" } }, { "retry-after": "7" }), "rate-limit", 7000],
    [() => jsonResponse(503, { error: { type: "service_unavailable_error", code: "server_is_overloaded" } }), "server", null],
    [() => jsonResponse(400, { error: { message: "Unsupported value: 'reasoning_effort'" } }), "rejected", null],
    [() => jsonResponse(404, { error: { code: "model_not_found" } }), "rejected", null],
    [() => { throw new TypeError("fetch failed"); }, "network", null],
    [() => new Response("<html>gateway</html>", { status: 200, headers: { "content-type": "text/html" } }), "network", null],
  ];
  for (const [respond, code, retryAfterMs] of cases) {
    const { calls, client } = makeClient(respond);
    const outcome = await analyze(client);
    assert.equal(outcome.ok, false, code);
    assert.equal(outcome.code, code);
    assert.equal(outcome.retryAfterMs, retryAfterMs, code);
    assert.equal(outcome.costUsd, 0, code);
    assert.equal(calls.length, 1, `${code}: errors are not retried here (the runner decides)`);
    // 返回值里搜不到密钥和服务原文。
    const dumped = JSON.stringify(outcome);
    assert.equal(dumped.includes(FAKE_KEY), false);
    assert.equal(dumped.includes("Incorrect API key"), false);
  }
});

test("流式：各块 delta 拼成正文、用量在最后一块；流里没有用量（中途断了）→ network，不当回答用", async () => {
  const half = JSON.stringify(GOOD_NOTE).slice(0, 12);
  const rest = JSON.stringify(GOOD_NOTE).slice(12);
  const ok = makeClient(() => sseResponse([
    { choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: half }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: rest }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 2276, completion_tokens: 5000 } },
  ]));
  const outcome = await analyze(ok.client, { effort: "high" });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.note, GOOD_NOTE);
  assert.ok(Math.abs(outcome.costUsd - (2276 * 0.1 + 5000 * 0.5) / 1e6) < 1e-12);

  const cut = makeClient(() => sseResponse([{ choices: [{ index: 0, delta: { content: half }, finish_reason: null }] }]));
  const failed = await analyze(cut.client, { effort: "high" });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "network");
  assert.equal(failed.costUsd, 0);

  const refused = makeClient(() => sseResponse([
    { choices: [{ index: 0, delta: { refusal: "no" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } },
  ]));
  assert.equal((await analyze(refused.client, { effort: "high" })).code, "refusal");
});

test("汇总：有档位走流式、32000（高及以上 64000）；解析失败原样重试一次 → summary-error；成功交回 guide 和计价模型", async () => {
  const stream = (text, usage = { prompt_tokens: 51000, completion_tokens: 6000 }) => sseResponse([
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage },
  ]);
  const ok = makeClient(() => stream(JSON.stringify(GOOD_GUIDE)));
  const outcome = await summarizeGuide(ok.client, { model: "gpt-6.2-sol", userContent: "USER_S", systemPrompt: "SYS_S", effort: "medium" });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.guide, GOOD_GUIDE);
  assert.equal(outcome.billedModel, "gpt-6.2-sol");
  assert.equal(outcome.costModel, "gpt-6.2-sol");
  assert.equal(outcome.fallbackUsed, false);
  // gpt-6.2-sol $2 / $10：(51000 × 2 + 6000 × 10) / 1e6 = 0.162
  assert.ok(Math.abs(outcome.costUsd - 0.162) < 1e-12);
  const body = ok.calls[0].body;
  assert.deepEqual(body.messages, [{ role: "system", content: "SYS_S" }, { role: "user", content: "USER_S" }]);
  assert.equal(body.max_completion_tokens, 32000);
  assert.equal(body.reasoning_effort, "medium");
  assert.equal(body.stream, true);
  assert.deepEqual(body.response_format.json_schema, { name: "style_guide", strict: true, schema: JSON.parse(JSON.stringify(GUIDE_OUTPUT_JSON_SCHEMA)) });

  const high = makeClient(() => stream(JSON.stringify(GOOD_GUIDE)));
  await summarizeGuide(high.client, { model: "gpt-6.2-sol", userContent: "U", systemPrompt: "S", effort: "high" });
  assert.equal(high.calls[0].body.max_completion_tokens, 64000);

  // 没有档位的模型（网关上的）不走流式，用量在回答体里。
  const plain = makeClient(() => jsonResponse(200, completion(JSON.stringify(GOOD_GUIDE))), { preset: false, baseURL: "http://127.0.0.1:9100/v1" });
  const plainOutcome = await summarizeGuide(plain.client, { model: "flow-model-a", userContent: "U", systemPrompt: "S", effort: "" });
  assert.equal(plainOutcome.ok, true);
  assert.equal("stream" in plain.calls[0].body, false);
  assert.equal("reasoning_effort" in plain.calls[0].body, false);

  const bad = makeClient(() => stream("still not json"));
  const failed = await summarizeGuide(bad.client, { model: "gpt-6.2-sol", userContent: "U", systemPrompt: "S", effort: "medium" });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "summary-error");
  assert.equal(bad.calls.length, 2);
  assert.equal(bad.calls[1].body.max_completion_tokens, 32000, "the summary retry keeps the same limit");
  assert.ok(Math.abs(failed.costUsd - 2 * 0.162) < 1e-12, "both failed answers are billed");
});

test("共用小件：状态码归类、retry-after 解析", () => {
  assert.equal(classifyHttpStatus(401), "auth");
  assert.equal(classifyHttpStatus(403), "auth");
  assert.equal(classifyHttpStatus(429), "rate-limit");
  assert.equal(classifyHttpStatus(500), "server");
  assert.equal(classifyHttpStatus(529), "server");
  assert.equal(classifyHttpStatus(400), "rejected");
  assert.equal(classifyHttpStatus(404), "rejected");
  assert.equal(classifyHttpStatus(418), "unknown");
  assert.equal(retryAfterMsFromHeaders(new Headers({ "retry-after": "4" })), 4000);
  assert.equal(retryAfterMsFromHeaders(new Headers({ "retry-after-ms": "250", "retry-after": "4" })), 250);
  assert.equal(retryAfterMsFromHeaders(new Headers({})), null);
});

test("按家族取调用：Claude / OpenAI / Gemini 和两种自定义服务各有实现；本机 Ollama 没有", () => {
  const families = [
    [{ id: "claude", format: "claude" }, "claude"],
    [{ id: "openai", format: "openai" }, "openai"],
    [{ id: "gemini", format: "gemini" }, "gemini"],
    [{ id: "custom-0a1b2c3d", format: "claude" }, "claude"],
    [{ id: "custom-0a1b2c3d", format: "openai" }, "openai"],
  ];
  for (const [service, family] of families) {
    const provider = learningProviderFor(service);
    assert.equal(provider?.family, family, service.id);
    assert.equal(typeof provider.createClient, "function");
    assert.equal(typeof provider.analyzeImage, "function");
    assert.equal(typeof provider.summarizeGuide, "function");
  }
  assert.equal(learningProviderFor({ id: "ollama", format: "ollama" }), null);
  assert.equal(learningProviderFor(null), null);
  // 预设 OpenAI 的地址补 /v1，自定义服务不补。
  const fetchStub = async () => new Response("{}", { status: 500 });
  const preset = learningProviderFor({ id: "openai", format: "openai" }).createClient({ apiKey: "k", baseURL: "https://api.openai.com", outboundFetch: fetchStub });
  const custom = learningProviderFor({ id: "custom-0a1b2c3d", format: "openai" }).createClient({ apiKey: "k", baseURL: "https://gw.example/v1", outboundFetch: fetchStub });
  assert.equal(preset.endpoint, "https://api.openai.com/v1/chat/completions");
  assert.equal(custom.endpoint, "https://gw.example/v1/chat/completions");
});
