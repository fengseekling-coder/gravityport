// 任务 463：估价纯函数的行为测试（真模块，期望值全部手算写死，不许用被测
// 函数算期望）。核对单子 B.2 的 200 张例子和四、测试 10 的每一条。
import assert from "node:assert/strict";
import test from "node:test";

import {
  ANALYSIS_FIXED_INPUT_TOKENS,
  ANALYSIS_IMAGE_LONG_EDGE,
  ANALYSIS_OUTPUT_TOKENS,
  SUMMARY_CHUNK_SIZE,
  estimateLearningCost,
  fallbackTokenCostUsd,
  imageTokens,
  tokenCostUsd,
} from "../lib/ai/learning-cost.mjs";
import { aiFallbackBillingModel, aiModelById } from "../lib/ai/model-catalog.mjs";

test("imageTokens：960×960 → 1176；1920×1080 缩到 960×540 → 662；尺寸未知按 960×960；不放大", () => {
  assert.equal(imageTokens(960, 960), 1176); // 921600 / 784 = 1175.51 → ceil 1176
  assert.equal(imageTokens(1920, 1080), 662); // 960×540 → 518400 / 784 = 661.2 → ceil 662
  assert.equal(imageTokens(null, null), 1176);
  assert.equal(imageTokens(undefined, undefined), 1176);
  assert.equal(imageTokens(480, 480), Math.ceil(230400 / 784)); // 294，不放大（本来就小于 960）
  assert.equal(imageTokens(3840, 2160), 662); // 长边 3840 缩到 960 → 960×540 同 1920×1080
  assert.equal(imageTokens(2000, 1000), Math.ceil((960 * 480) / 784)); // 588
});

test("tokenCostUsd：单价从 model-catalog 取；缓存写 ×1.25、读 ×0.1；单次输入超 10 万用高档；不在表里按这家最贵一档估算；非 token 计价 → null", () => {
  // Haiku $0.10/$0.50 每百万：(1000 × 0.10 + 100 × 0.50) / 1e6 = 0.00015
  assert.ok(Math.abs(tokenCostUsd("claude-haiku-5-5", { inputTokens: 1000, outputTokens: 100 }) - 0.00015) < 1e-15);
  // 缓存写 ×1.25、读 ×0.1（都按输入单价）：
  // (1000 × 0.10 + 200 × 0.10 × 1.25 + 400 × 0.10 × 0.1 + 100 × 0.50) / 1e6 = 0.000179
  assert.ok(Math.abs(tokenCostUsd("claude-haiku-5-5", { inputTokens: 1000, outputTokens: 100, cacheWriteTokens: 200, cacheReadTokens: 400 }) - 0.000179) < 1e-15);
  // Haiku 高档：单次输入 100001 > 100000 → $0.50/$2.50：
  // (100001 × 0.5 + 0) / 1e6 = 0.0500005
  assert.equal(tokenCostUsd("claude-haiku-5-5", { inputTokens: 100_001, outputTokens: 0 }), 0.0500005);
  // 恰好在阈值上不换档：(100000 × 0.1) / 1e6 = 0.01
  assert.equal(tokenCostUsd("claude-haiku-5-5", { inputTokens: 100_000, outputTokens: 0 }), 0.01);
  // Sonnet 5.5 $2/$10：(2000 × 2 + 100 × 10) / 1e6 = 0.005
  assert.equal(tokenCostUsd("claude-sonnet-5-5", { inputTokens: 2000, outputTokens: 100 }), 0.005);
  // 出图模型（按张计价）→ null。
  assert.equal(tokenCostUsd("gpt-image-2", { inputTokens: 10, outputTokens: 10 }), null);
  assert.equal(tokenCostUsd("gemini-nano-banana-2.1", { inputTokens: 10, outputTokens: 10 }), null);
  // 11-28：不在表里的按这家最贵一档估算（宁可多算）。10 万入 + 10 万出（都在长上下文档以下）：
  //   Claude → Fable (0.1 × 8 + 0.1 × 40) = 4.8；OpenAI → GPT-6 Astra (0.1 × 10 + 0.1 × 50) = 6（11-29 补进表）；
  //   Gemini → Gemini 4 Argon / Carbon (0.1 × 4 + 0.1 × 20) = 2.4；认不出家族 → 全表最贵，也是 GPT-6 Astra 6。
  const sample = { inputTokens: 100_000, outputTokens: 100_000 };
  const near = (actual, expected) => Math.abs(actual - expected) < 1e-12;
  assert.ok(near(tokenCostUsd("claude-sonnet-7", sample), 4.8));
  assert.ok(near(tokenCostUsd("gpt-7-nova", sample), 6));
  assert.ok(near(tokenCostUsd("gemini-5-pro", sample), 2.4));
  assert.ok(near(tokenCostUsd("mystery-model", sample), 6));
  assert.equal(tokenCostUsd("", sample), null, "no model, no price");
});

test("B.2 的 200 张例子（默认中档）：分析每张 $0.0010276，200 张 $0.20552；汇总 1 次 $0.162；合计 $0.36752；上限进到分 $0.61", () => {
  // 11-29 起不带档位按默认的中档算。手算：每张输入 1176 + 1100 = 2276、输出 1600。
  //   Haiku 每张 (2276 × 0.10 + 1600 × 0.50) / 1e6 = 0.0010276，200 张 = 0.20552。
  //   汇总输入 200 × 240 + 3000 = 51000、输出 6000：
  //   Sonnet (51000 × 2 + 6000 × 10) / 1e6 = 0.162。
  //   合计 0.36752；cap = ceil(0.36752 × 1.5 + 0.05)到分 = 0.61。
  const quote = estimateLearningCost({
    analysisModel: "claude-haiku-5-5",
    summaryModel: "claude-sonnet-5-5",
    newImages: Array.from({ length: 200 }, () => ({ width: 960, height: 960 })),
    existingNoteCount: 0,
    summarize: true,
  });
  assert.ok(Math.abs(quote.analysisUsd - 0.20552) < 1e-12);
  assert.ok(Math.abs(quote.summaryUsd - 0.162) < 1e-12);
  assert.equal(quote.summaryCalls, 1);
  assert.ok(Math.abs(quote.estimateUsd - 0.36752) < 1e-12);
  assert.equal(quote.capUsd, 0.61);
  // 明写低档还是原来的数：每张 (2276 × 0.10 + 800 × 0.50) / 1e6 = 0.0006276，200 张 = 0.12552。
  const lowQuote = estimateLearningCost({
    analysisModel: "claude-haiku-5-5",
    summaryModel: "claude-sonnet-5-5",
    analysisEffort: "low",
    newImages: Array.from({ length: 200 }, () => ({ width: 960, height: 960 })),
    existingNoteCount: 0,
    summarize: true,
  });
  assert.ok(Math.abs(lowQuote.analysisUsd - 0.12552) < 1e-12);
  assert.equal(lowQuote.capUsd, 0.49);
});

test("301 条笔记分 2 批、调用 3 次（2 批 + 1 次合并，合并输入另加 批数×2500）", () => {
  // 批次输入：300 × 240 + 3000 = 75000；1 × 240 + 3000 = 3240。
  //   Sonnet (75000×2 + 6000×10)/1e6 = 0.21；(3240×2 + 6000×10)/1e6 = 0.06648。
  //   合并输入 3000 + 2×2500 = 8000：(8000×2 + 6000×10)/1e6 = 0.076。
  //   合计 0.21 + 0.06648 + 0.076 = 0.35248。
  const quote = estimateLearningCost({
    analysisModel: "claude-haiku-5-5",
    summaryModel: "claude-sonnet-5-5",
    newImages: [],
    existingNoteCount: 301,
    summarize: true,
  });
  assert.equal(quote.summaryCalls, 3);
  assert.ok(Math.abs(quote.summaryUsd - 0.35248) < 1e-12);
  assert.ok(Math.abs(quote.estimateUsd - 0.35248) < 1e-12);
  assert.equal(quote.capUsd, Math.ceil(0.35248 * 1.5 * 100 + 0.05 * 100) / 100); // ceil 到分 = 0.58
  assert.equal(quote.analysisUsd, 0);
});

test("表外模型按最贵一档报价、出图模型报不了价；summarize=false 只算分析；300 条整不拆批", () => {
  // 11-28：表外的 Claude 型号按 Fable $8/$40 估（默认中档，输出 1600）：每张 (2276 × 8 + 1600 × 40) / 1e6 = 0.082208。
  const unknownAnalysis = estimateLearningCost({
    analysisModel: "claude-mystery-9", summaryModel: "claude-sonnet-5-5",
    newImages: [{ width: 960, height: 960 }], existingNoteCount: 0, summarize: true,
  });
  assert.ok(Math.abs(unknownAnalysis.analysisUsd - 0.082208) < 1e-12);
  assert.equal(estimateLearningCost({
    analysisModel: "claude-haiku-5-5", summaryModel: "gpt-image-2",
    newImages: [{ width: 960, height: 960 }], existingNoteCount: 0, summarize: true,
  }), null, "an image model cannot be quoted for text");
  const noSummary = estimateLearningCost({
    analysisModel: "claude-haiku-5-5", summaryModel: "claude-sonnet-5-5",
    newImages: [{ width: 960, height: 960 }], existingNoteCount: 5, summarize: false,
  });
  assert.equal(noSummary.summaryUsd, 0);
  assert.equal(noSummary.summaryCalls, 0);
  assert.ok(Math.abs(noSummary.estimateUsd - 0.0010276) < 1e-12);
  const exactChunk = estimateLearningCost({
    analysisModel: "claude-haiku-5-5", summaryModel: "claude-sonnet-5-5",
    newImages: [], existingNoteCount: SUMMARY_CHUNK_SIZE, summarize: true,
  });
  assert.equal(exactChunk.summaryCalls, 1, "300 条整恰好一批，不拆");
  assert.ok(Math.abs(exactChunk.summaryUsd - ((300 * 240 + 3000) * 2 + 6000 * 10) / 1e6) < 1e-12);
});

test("估算参数常量与单子一致（宽高、固定输入/输出、分批大小）", () => {
  assert.equal(ANALYSIS_IMAGE_LONG_EDGE, 960);
  assert.equal(ANALYSIS_FIXED_INPUT_TOKENS, 1100);
  assert.equal(ANALYSIS_OUTPUT_TOKENS, 1600);
  assert.equal(SUMMARY_CHUNK_SIZE, 300);
});

// 任务 480：Opus 5.5 进单价表；汇总的服务端兜底按兜底目标计价，但兜底计价表
// 不让表外模型变成「单价已知」（学习照样拦表外模型）。期望值手算写死。
test("480：Opus 5.5 在单价表里（$4 / $20，三个用途，不当默认）", () => {
  const opus = aiModelById("claude-opus-5-5");
  assert.equal(opus.label, "Claude Opus 5.5");
  assert.equal(opus.service, "claude");
  assert.deepEqual(opus.slots, ["analysis", "summary", "brain"]);
  assert.deepEqual(opus.defaults, []);
  assert.deepEqual(opus.pricing, { kind: "tokens", input: 4, output: 20 });
  assert.equal(opus.source, "https://platform.claude.com/docs/en/about-claude/pricing");
  assert.equal(tokenCostUsd("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 24);
  assert.notEqual(estimateLearningCost({
    analysisModel: "claude-haiku-5-5",
    summaryModel: "claude-opus-5-5",
    newImages: [{ width: 960, height: 960 }],
  }), null, "a summary on Opus 5.5 can be quoted");
});

test("480 / 11-28：Fable 5.2 在单价表里（$8 / $40，三个用途都能选、标为慢模型，不当默认）", () => {
  const fable = aiModelById("claude-fable-5-2");
  assert.equal(fable.label, "Claude Fable 5.2");
  assert.equal(fable.service, "claude");
  assert.deepEqual(fable.slots, ["analysis", "summary", "brain"]);
  assert.equal(fable.slow, true);
  assert.deepEqual(fable.defaults, []);
  assert.deepEqual(fable.pricing, { kind: "tokens", input: 8, output: 40 });
  assert.equal(tokenCostUsd("claude-fable-5-2", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 48);
  assert.equal(fallbackTokenCostUsd("claude-fable-5-2", { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 48);
});

test("480：兜底计价——表里的照单价，兜底目标照兜底表，认不出的按最贵一档；兜底表不进可选模型", () => {
  const million = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  assert.equal(fallbackTokenCostUsd("claude-sonnet-5-5", million), 12);
  assert.equal(fallbackTokenCostUsd("claude-sonnet-5", million), 12);
  assert.equal(fallbackTokenCostUsd("claude-opus-5", million), 30);
  assert.equal(fallbackTokenCostUsd("claude-opus-4-8", million), 30);
  assert.equal(fallbackTokenCostUsd("claude-future-9", million), 30);
  assert.equal(fallbackTokenCostUsd(undefined, million), 30);
  assert.deepEqual(aiFallbackBillingModel("claude-future-9"), { id: "claude-opus-5", pricing: { kind: "tokens", input: 5, output: 25 } });
  assert.equal(aiFallbackBillingModel("claude-sonnet-5").id, "claude-sonnet-5");

  // 兜底计价表不进单价表（不是默认列出的模型）；11-28 起它们若出现在测试清单里被选来学习，
  // 照兜底表里的官方单价计价，而不是按最贵一档。
  for (const [billingOnly, cost] of [["claude-sonnet-5", 12], ["claude-opus-5", 30], ["claude-opus-4-8", 30]]) {
    assert.equal(aiModelById(billingOnly), null, `${billingOnly} must not become a catalog model`);
    assert.equal(tokenCostUsd(billingOnly, million), cost, `${billingOnly} is priced from the fallback table`);
  }
});
