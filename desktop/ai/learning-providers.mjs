// 学习的调用按服务家族分发（11-29）：Claude、OpenAI（含 OpenAI 格式的自定义
// 服务）、Gemini 各有一套「逐张分析 / 汇总手册」的调用，交回同形的结果，runner
// 只管流程。本机 Ollama 还没有实现 → null（报价时拦成 unsupported-service）。

import { aiServiceFamily } from "../../lib/ai/model-catalog.mjs";
import * as claude from "./claude-client.mjs";
import * as gemini from "./gemini-client.mjs";
import * as openai from "./openai-client.mjs";

/**
 * service 至少要有 { id, format }（预设服务或自定义服务的条目）。
 * 返回 { family, createClient({ apiKey, baseURL, outboundFetch }), analyzeImage, summarizeGuide }。
 */
export function learningProviderFor(service) {
  if (!service || service.id === "ollama" || service.format === "ollama") return null;
  const family = aiServiceFamily(service);
  if (family === "claude") {
    return {
      family,
      createClient: (options) => claude.createClaudeClient(options),
      analyzeImage: claude.analyzeImage,
      summarizeGuide: claude.summarizeGuide,
    };
  }
  if (family === "openai") {
    const preset = service.id === "openai";
    return {
      family,
      createClient: (options) => openai.createOpenAiClient({ ...options, preset }),
      analyzeImage: openai.analyzeImage,
      summarizeGuide: openai.summarizeGuide,
    };
  }
  if (family === "gemini") {
    return {
      family,
      createClient: (options) => gemini.createGeminiClient(options),
      analyzeImage: gemini.analyzeImage,
      summarizeGuide: gemini.summarizeGuide,
    };
  }
  return null;
}
