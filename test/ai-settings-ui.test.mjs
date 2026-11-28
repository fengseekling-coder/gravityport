// AI settings UI pure functions (task 468): visibleServiceIds, addableServices,
// connectedServiceIds, modelGroups, analysisCostMultiple, priceWithoutMonth,
// formatMonthUsd, testPurposeFor, and rowNoteFor. The real TypeScript module
// (web/gravityport/src/ai-settings-model.ts) is compiled with tsc and imported
// directly — nothing is hand-copied.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { AI_MODELS, AI_PRESET_SERVICES } from "../lib/ai/model-catalog.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let ADD_CUSTOM_SERVICE_VALUE;
let visibleServiceIds;
let addableServices;
let connectedServiceIds;
let modelGroups;
let analysisCostMultiple;
let priceWithoutMonth;
let formatMonthUsd;
let testPurposeFor;
let rowNoteFor;
let testedModelsForRole;
let slotChoiceFor;

before(async () => {
  const compileRoot = await mkdtemp(join(tmpdir(), "mosa-ai-settings-ui-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(uiRoot, "src", "ai-settings-model.ts"),
    "--outDir", compileRoot,
    "--module", "esnext",
    "--target", "es2022",
    "--moduleResolution", "bundler",
    "--skipLibCheck",
  ], { stdio: "pipe" });
  const mod = await import(join(compileRoot, "ai-settings-model.js"));
  ({
    ADD_CUSTOM_SERVICE_VALUE,
    visibleServiceIds,
    addableServices,
    connectedServiceIds,
    modelGroups,
    analysisCostMultiple,
    priceWithoutMonth,
    formatMonthUsd,
    testPurposeFor,
    rowNoteFor,
    slotChoiceFor,
    testedModelsForRole,
  } = mod);
  after(async () => {
    await rm(compileRoot, { recursive: true, force: true });
  });
});

function makeState(overrides = {}) {
  const baseServices = AI_PRESET_SERVICES.map((service) => ({
    id: service.id,
    label: service.label,
    format: service.format,
    baseUrl: service.baseUrl,
    ...(service.keyUrl ? { keyUrl: service.keyUrl } : {}),
    hasKey: false,
    last4: "",
    lastTest: null,
  }));
  const servicePatches = overrides.servicePatches || {};
  const customServices = overrides.customServices || [];
  const services = [
    ...baseServices.map((service) => ({ ...service, ...(servicePatches[service.id] || {}) })),
    ...customServices.map((custom) => ({
      hasKey: false,
      last4: "",
      lastTest: null,
      ...custom,
    })),
  ];
  return {
    available: overrides.available ?? true,
    services,
    slots: {
      analysis: { serviceId: "", model: "", summaryModel: "", ...(overrides.slots?.analysis || {}) },
      brain: { serviceId: "", model: "", ...(overrides.slots?.brain || {}) },
      image: { serviceId: "", model: "", ...(overrides.slots?.image || {}) },
    },
    catalog: {
      services: AI_PRESET_SERVICES,
      models: overrides.models || AI_MODELS,
    },
    priceLines: { analysis: [], brain: [], image: [], ...(overrides.priceLines || {}) },
    monthTotals: { analysis: 0, brain: 0, image: 0, ...(overrides.monthTotals || {}) },
  };
}

describe("ai-settings-model: visibleServiceIds", () => {
  it("shows only Claude when only Claude has a key", () => {
    const state = makeState({
      servicePatches: { claude: { hasKey: true, last4: "7Q2F" } },
    });
    assert.deepEqual(visibleServiceIds(state), ["claude"]);
  });

  it("shows Claude, OpenAI, Gemini in preset order when all three have keys", () => {
    const state = makeState({
      servicePatches: {
        gemini: { hasKey: true, last4: "4hTe" },
        claude: { hasKey: true, last4: "7Q2F" },
        openai: { hasKey: true, last4: "x9Lm" },
      },
    });
    assert.deepEqual(visibleServiceIds(state), ["claude", "openai", "gemini"]);
  });

  it("shows custom services even without a key, in state.services order after presets", () => {
    const state = makeState({
      servicePatches: { claude: { hasKey: true, last4: "7Q2F" } },
      customServices: [
        { id: "custom-a", label: "网关 A", format: "claude", baseUrl: "http://127.0.0.1:9001" },
        { id: "custom-b", label: "网关 B", format: "openai", baseUrl: "http://127.0.0.1:9002" },
      ],
    });
    assert.deepEqual(visibleServiceIds(state), ["claude", "custom-a", "custom-b"]);
  });

  it("hides Ollama when untested and unselected, shows it when tested or selected", () => {
    const untested = makeState();
    assert.deepEqual(visibleServiceIds(untested), []);

    const tested = makeState({
      servicePatches: {
        ollama: { lastTest: { ok: false, code: "ollama-offline", at: "2026-11-24T00:00:00Z", models: [] } },
      },
    });
    assert.deepEqual(visibleServiceIds(tested), ["ollama"]);

    const selected = makeState({
      slots: { brain: { serviceId: "ollama", model: "llama3" } },
    });
    assert.deepEqual(visibleServiceIds(selected), ["ollama"]);
  });

  it("shows a preset without a key when selected by learning or present in opened", () => {
    const selectedPreset = makeState({
      slots: { analysis: { serviceId: "claude", model: "claude-haiku-5-5", summaryModel: "claude-sonnet-5-5" } },
    });
    assert.deepEqual(visibleServiceIds(selectedPreset), ["claude"]);

    const openedPreset = makeState();
    assert.deepEqual(visibleServiceIds(openedPreset, { opened: ["openai", "gemini"] }), ["openai", "gemini"]);
  });
});

describe("ai-settings-model: addableServices", () => {
  it("lists only Ollama and Other service when the three cloud presets are visible", () => {
    const state = makeState();
    assert.deepEqual(addableServices(state, ["claude", "openai", "gemini"]), [
      { value: "ollama", label: "本机 Ollama" },
      { value: ADD_CUSTOM_SERVICE_VALUE, label: "其它服务…" },
    ]);
  });

  it("lists all five options in preset order when nothing is visible", () => {
    const state = makeState();
    assert.deepEqual(addableServices(state, []), [
      { value: "claude", label: "Claude" },
      { value: "openai", label: "OpenAI" },
      { value: "gemini", label: "Gemini" },
      { value: "ollama", label: "本机 Ollama" },
      { value: ADD_CUSTOM_SERVICE_VALUE, label: "其它服务…" },
    ]);
  });
});

describe("ai-settings-model: modelGroups", () => {
  it("keeps OpenAI preset analysis group to catalog models only even with 60 tested ids", () => {
    const sixtyIds = Array.from({ length: 60 }, (_, index) => `openai-raw-${index + 1}`);
    const state = makeState({
      servicePatches: {
        openai: {
          hasKey: true,
          last4: "x9Lm",
          lastTest: { ok: true, code: "ok", at: "2026-11-24T00:00:00Z", models: sixtyIds },
        },
      },
    });
    const groups = modelGroups(state, "analysis");
    assert.equal(groups.length, 1);
    assert.equal(groups[0].serviceId, "openai");
    assert.equal(groups[0].heading, "OpenAI · 暂不支持学习");
    assert.deepEqual(groups[0].options, [
      { value: "gpt-6-luna", label: "GPT-6 Luna", hint: "默认" },
      { value: "gpt-6.1-terra", label: "GPT-6.1 Terra", hint: "单价 10 倍" },
      { value: "gpt-6.2-sol", label: "GPT-6.2 Sol", hint: "单价 20 倍" },
      { value: "gpt-5-nano", label: "GPT-5 nano" },
    ]);
  });

  it("builds Claude-format custom, OpenAI-format custom, and Ollama groups with accurate hints", () => {
    const state = makeState({
      servicePatches: {
        claude: { hasKey: true, last4: "7Q2F" },
        gemini: { hasKey: true, last4: "4hTe" },
        ollama: {
          lastTest: { ok: true, code: "ok", at: "2026-11-24T00:00:00Z", models: ["llama3.2", "qwen2.5"] },
        },
      },
      customServices: [
        {
          id: "custom-claude",
          label: "公司网关",
          format: "claude",
          baseUrl: "http://127.0.0.1:9001",
          hasKey: true,
          last4: "1111",
          lastTest: {
            ok: true,
            code: "ok",
            at: "2026-11-24T00:00:00Z",
            // claude-opus-4-8 stands for a model the gateway lists but the catalog does not.
            models: ["claude-haiku-5-5", "claude-opus-4-8"],
          },
        },
        {
          id: "custom-openai",
          label: "OpenAI 网关",
          format: "openai",
          baseUrl: "http://127.0.0.1:9002",
          hasKey: true,
          last4: "2222",
          lastTest: {
            ok: true,
            code: "ok",
            at: "2026-11-24T00:00:00Z",
            // gpt-image-2 is a catalog image model: it must not show up under analysis.
            models: ["flow-model-a", "flow-model-b", "gpt-image-2"],
          },
        },
      ],
    });

    assert.deepEqual(connectedServiceIds(state), ["claude", "gemini", "ollama", "custom-claude", "custom-openai"]);

    const analysisGroups = modelGroups(state, "analysis");
    assert.deepEqual(
      analysisGroups.map((group) => [group.serviceId, group.heading]),
      [
        ["claude", "Claude"],
        ["gemini", "Gemini · 暂不支持学习"],
        ["ollama", "本机 Ollama · 暂不支持学习"],
        ["custom-claude", "公司网关"],
        ["custom-openai", "OpenAI 网关 · 暂不支持学习"],
      ],
    );

    const claudePreset = analysisGroups.find((group) => group.serviceId === "claude");
    assert.deepEqual(claudePreset.options, [
      { value: "claude-haiku-5-5", label: "Claude Haiku 5.5", hint: "默认" },
      { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", hint: "单价 20 倍" },
      { value: "claude-opus-5-5", label: "Claude Opus 5.5", hint: "单价 40 倍" },
    ]);

    const claudeCustom = analysisGroups.find((group) => group.serviceId === "custom-claude");
    assert.deepEqual(claudeCustom.options, [
      { value: "claude-haiku-5-5", label: "Claude Haiku 5.5", hint: "默认" },
      { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", hint: "单价 20 倍" },
      { value: "claude-opus-5-5", label: "Claude Opus 5.5", hint: "单价 40 倍" },
      { value: "claude-opus-4-8", label: "claude-opus-4-8", hint: "单价未知" },
    ]);

    const openaiCustom = analysisGroups.find((group) => group.serviceId === "custom-openai");
    assert.deepEqual(openaiCustom.options, [
      { value: "gpt-6-luna", label: "GPT-6 Luna", hint: "默认" },
      { value: "gpt-6.1-terra", label: "GPT-6.1 Terra", hint: "单价 10 倍" },
      { value: "gpt-6.2-sol", label: "GPT-6.2 Sol", hint: "单价 20 倍" },
      { value: "gpt-5-nano", label: "GPT-5 nano" },
      { value: "flow-model-a", label: "flow-model-a", hint: "单价未知" },
      { value: "flow-model-b", label: "flow-model-b", hint: "单价未知" },
    ]);

    const ollamaGroup = analysisGroups.find((group) => group.serviceId === "ollama");
    assert.deepEqual(ollamaGroup.options, [
      { value: "llama3.2", label: "llama3.2" },
      { value: "qwen2.5", label: "qwen2.5" },
    ]);

    // Image excludes Claude, Ollama, and Claude-format custom services.
    const imageGroups = modelGroups(state, "image");
    assert.deepEqual(
      imageGroups.map((group) => group.serviceId),
      ["gemini", "custom-openai"],
    );
  });

  it("restricts summary group to the analysis service (empty when unset) and marks unsupported heading", () => {
    const emptySummary = makeState({
      servicePatches: { claude: { hasKey: true, last4: "7Q2F" } },
    });
    assert.deepEqual(modelGroups(emptySummary, "summary"), []);

    const claudeSelected = makeState({
      servicePatches: {
        claude: { hasKey: true, last4: "7Q2F" },
        openai: { hasKey: true, last4: "x9Lm" },
      },
      slots: { analysis: { serviceId: "claude", model: "claude-haiku-5-5", summaryModel: "claude-sonnet-5-5" } },
    });
    const claudeSummary = modelGroups(claudeSelected, "summary");
    assert.equal(claudeSummary.length, 1);
    assert.equal(claudeSummary[0].serviceId, "claude");
    assert.equal(claudeSummary[0].heading, "Claude");
    assert.deepEqual(claudeSummary[0].options, [
      { value: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", hint: "默认" },
      { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { value: "claude-fable-5-2", label: "Claude Fable 5.2" },
    ]);

    const openaiSelected = makeState({
      servicePatches: { openai: { hasKey: true, last4: "x9Lm" } },
      slots: { analysis: { serviceId: "openai", model: "gpt-5-nano", summaryModel: "gpt-5-mini" } },
    });
    const openaiSummary = modelGroups(openaiSelected, "summary");
    assert.equal(openaiSummary.length, 1);
    assert.equal(openaiSummary[0].heading, "OpenAI · 暂不支持学习");
  });
});

describe("ai-settings-model: analysisCostMultiple", () => {
  it("computes 20x for Sonnet vs Haiku and returns null for defaults or unknown models", () => {
    const state = makeState({
      servicePatches: {
        claude: { hasKey: true, last4: "7Q2F" },
        openai: { hasKey: true, last4: "x9Lm" },
      },
    });
    assert.deepEqual(analysisCostMultiple(state, "claude", "claude-sonnet-5-5"), {
      multiple: 20,
      referenceId: "claude-haiku-5-5",
      referenceLabel: "Claude Haiku 5.5",
    });
    assert.equal(analysisCostMultiple(state, "claude", "claude-haiku-5-5"), null);
    assert.equal(analysisCostMultiple(state, "claude", "unknown-model-id"), null);
    assert.equal(analysisCostMultiple(state, "openai", "gpt-5-nano"), null);
  });
});

describe("ai-settings-model: priceWithoutMonth, formatMonthUsd, testPurposeFor", () => {
  it("strips the trailing month segment from all four templates and leaves others unchanged", () => {
    const cases = [
      [
        { template: "单价 输入 {input} · 输出 {output}（每百万 token）· 本月 {month}", params: { input: "$0.10", output: "$0.50", month: "$0.00" } },
        { template: "单价 输入 {input} · 输出 {output}（每百万 token）", params: { input: "$0.10", output: "$0.50", month: "$0.00" } },
      ],
      [
        { template: "单价 图像输出 {output}（每百万 token）· 本月 {month}", params: { output: "$30.00", month: "$1.20" } },
        { template: "单价 图像输出 {output}（每百万 token）", params: { output: "$30.00", month: "$1.20" } },
      ],
      [
        { template: "单价 约 {price} 一张（1K）· 本月 {month}", params: { price: "$0.034", month: "$0.34" } },
        { template: "单价 约 {price} 一张（1K）", params: { price: "$0.034", month: "$0.34" } },
      ],
      [
        { template: "单价未知 · 本月 {month}", params: { month: "$0.00" } },
        { template: "单价未知", params: { month: "$0.00" } },
      ],
    ];
    for (const [input, expected] of cases) {
      assert.deepEqual(priceWithoutMonth(input), expected);
    }

    const plain = { template: "本机运行，不收费", params: {} };
    assert.deepEqual(priceWithoutMonth(plain), plain);
    const noMonth = { template: "单价 输入 {input} · 输出 {output}（每百万 token）", params: { input: "$2.00", output: "$10.00" } };
    assert.deepEqual(priceWithoutMonth(noMonth), noMonth);
  });

  it("formats monthly USD with cent rounding", () => {
    assert.equal(formatMonthUsd(0), "$0.00");
    assert.equal(formatMonthUsd(0.004), "$0.00");
    assert.equal(formatMonthUsd(0.005), "$0.01");
    assert.equal(formatMonthUsd(0.63), "$0.63");
    assert.equal(formatMonthUsd(12.345), "$12.35");
  });

  it("picks image purpose only when the service is used exclusively by image", () => {
    const onlyImage = makeState({
      slots: { image: { serviceId: "gemini", model: "gemini-nano-banana-2.1" } },
    });
    assert.equal(testPurposeFor(onlyImage, "gemini"), "image");

    const learningAndImage = makeState({
      slots: {
        analysis: { serviceId: "gemini", model: "gemini-2.5-flash-lite", summaryModel: "gemini-3.5-flash-lite" },
        image: { serviceId: "gemini", model: "gemini-nano-banana-2.1" },
      },
    });
    assert.equal(testPurposeFor(learningAndImage, "gemini"), "text");

    const unused = makeState();
    assert.equal(testPurposeFor(unused, "gemini"), "text");
  });
});

describe("ai-settings-model: rowNoteFor", () => {
  it("returns each of the seven note kinds with expected tone and params", () => {
    // 1. no-key
    const noKeyState = makeState({
      slots: { brain: { serviceId: "claude", model: "claude-haiku-5-5" } },
    });
    assert.deepEqual(rowNoteFor(noKeyState, "brain"), {
      kind: "no-key",
      tone: "danger",
      params: { serviceId: "claude", service: "Claude" },
    });

    // 2. test-failed
    const testFailedState = makeState({
      servicePatches: {
        openai: {
          hasKey: true,
          last4: "x9Lm",
          lastTest: { ok: false, code: "auth", at: "2026-11-24T00:00:00Z", models: [] },
        },
      },
      slots: { image: { serviceId: "openai", model: "gpt-image-2" } },
    });
    assert.deepEqual(rowNoteFor(testFailedState, "image"), {
      kind: "test-failed",
      tone: "danger",
      params: { serviceId: "openai", service: "OpenAI" },
    });

    // 3. learning-unsupported (analysis only, not summary)
    const unsupportedState = makeState({
      servicePatches: { openai: { hasKey: true, last4: "x9Lm" } },
      slots: { analysis: { serviceId: "openai", model: "gpt-5-nano", summaryModel: "gpt-5-mini" } },
    });
    assert.deepEqual(rowNoteFor(unsupportedState, "analysis"), {
      kind: "learning-unsupported",
      tone: "danger",
      params: { service: "OpenAI" },
    });
    assert.equal(rowNoteFor(unsupportedState, "summary"), null);

    // 4. analysis-expensive
    const expensiveState = makeState({
      servicePatches: { claude: { hasKey: true, last4: "7Q2F" } },
      slots: { analysis: { serviceId: "claude", model: "claude-sonnet-5-5", summaryModel: "claude-sonnet-5-5" } },
    });
    assert.deepEqual(rowNoteFor(expensiveState, "analysis"), {
      kind: "analysis-expensive",
      tone: "danger",
      params: { n: "20", reference: "Claude Haiku 5.5", referenceId: "claude-haiku-5-5" },
    });

    // 5. learning-unknown-price
    const learningUnknownState = makeState({
      customServices: [
        { id: "custom-c", label: "公司网关", format: "claude", baseUrl: "http://127.0.0.1:9001", hasKey: true, last4: "1111" },
      ],
      slots: { analysis: { serviceId: "custom-c", model: "claude-haiku-5-5", summaryModel: "claude-opus-4-8" } },
    });
    assert.deepEqual(rowNoteFor(learningUnknownState, "summary"), {
      kind: "learning-unknown-price",
      tone: "danger",
      params: { model: "claude-opus-4-8" },
    });

    // 6. unknown-price (brain / image)
    const brainUnknownState = makeState({
      customServices: [
        { id: "custom-c", label: "公司网关", format: "claude", baseUrl: "http://127.0.0.1:9001", hasKey: true, last4: "1111" },
      ],
      slots: { brain: { serviceId: "custom-c", model: "claude-opus-4-8" } },
    });
    assert.deepEqual(rowNoteFor(brainUnknownState, "brain"), {
      kind: "unknown-price",
      tone: "info",
      params: { model: "claude-opus-4-8" },
    });

    // 7. image-needs-service
    const claudeOnlyState = makeState({
      servicePatches: { claude: { hasKey: true, last4: "7Q2F" } },
      slots: { analysis: { serviceId: "claude", model: "claude-haiku-5-5", summaryModel: "claude-sonnet-5-5" } },
    });
    assert.deepEqual(rowNoteFor(claudeOnlyState, "image"), {
      kind: "image-needs-service",
      tone: "info",
      params: {},
    });
  });

  it("enforces priority: no-key beats analysis-expensive; learning-unsupported beats learning-unknown-price", () => {
    const noKeyAndExpensive = makeState({
      slots: { analysis: { serviceId: "claude", model: "claude-sonnet-5-5", summaryModel: "claude-sonnet-5-5" } },
    });
    assert.equal(rowNoteFor(noKeyAndExpensive, "analysis")?.kind, "no-key");

    const unsupportedAndUnknown = makeState({
      customServices: [
        { id: "custom-o", label: "OpenAI 网关", format: "openai", baseUrl: "http://127.0.0.1:9002", hasKey: true, last4: "2222" },
      ],
      slots: { analysis: { serviceId: "custom-o", model: "flow-model-a", summaryModel: "flow-model-b" } },
    });
    assert.equal(rowNoteFor(unsupportedAndUnknown, "analysis")?.kind, "learning-unsupported");
  });
});

describe("ai-settings-model: slotChoiceFor", () => {
  it("switching analysis to another service also switches the summary model to that service's default", () => {
    const state = makeState({
      slots: { analysis: { serviceId: "gemini", model: "gemini-2.5-flash-lite", summaryModel: "gemini-3.5-flash-lite" } },
    });
    assert.deepEqual(slotChoiceFor(state, "analysis", "claude", "claude-sonnet-5-5"), {
      slot: "analysis",
      patch: { serviceId: "claude", model: "claude-sonnet-5-5", summaryModel: "claude-sonnet-5-5" },
    });
    assert.deepEqual(slotChoiceFor(state, "analysis", "gemini", "gemini-3.5-flash-lite"), {
      slot: "analysis",
      patch: { model: "gemini-3.5-flash-lite" },
    });
    assert.deepEqual(slotChoiceFor(state, "summary", "gemini", "gemini-3.5-flash-lite"), {
      slot: "analysis",
      patch: { summaryModel: "gemini-3.5-flash-lite" },
    });
    assert.deepEqual(slotChoiceFor(state, "image", "openai", "gpt-image-2"), {
      slot: "image",
      patch: { serviceId: "openai", model: "gpt-image-2" },
    });
  });
});

describe("ai-settings-model: tested models beyond the price table (11-28)", () => {
  const OPENAI_LIST = [
    "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-sol-2026-10-01",
    "gpt-5.4-mini", "o3", "gpt-4o", "gpt-4o-2024-08-06", "gpt-image-2", "gpt-image-3", "dall-e-3",
    "text-embedding-3-large", "gpt-4o-realtime-preview", "gpt-4o-mini-tts", "gpt-4o-transcribe",
    "omni-moderation-latest", "gpt-3.5-turbo-instruct", "whisper-1", "sora-2",
  ];
  const GEMINI_LIST = [
    "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.1-pro-preview",
    "gemini-3.8-live", "gemini-3.5-transcribe", "gemini-embedding-001", "gemini-3.1-flash-image",
    "gemini-3.2-flash-image", "gemini-nano-banana-2.1", "imagen-4.0-generate-001", "veo-3.1-generate", "gemini-omni-1.2-flash",
  ];

  it("keeps chat models for 对话大脑, newest first, without dated duplicates or non-chat models", () => {
    assert.deepEqual(testedModelsForRole("openai", "brain", OPENAI_LIST), [
      "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.4-mini", "gpt-4o", "o3",
    ]);
    assert.deepEqual(testedModelsForRole("gemini", "brain", GEMINI_LIST), [
      "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.1-pro-preview",
    ]);
    assert.deepEqual(testedModelsForRole("claude", "brain", ["claude-opus-4-8", "claude-sonnet-5", "claude-sonnet-5-20260101", "claude-haiku-5-5"]),
      ["claude-haiku-5-5", "claude-sonnet-5", "claude-opus-4-8"]);
  });

  it("keeps only generateable image models for 出图", () => {
    assert.deepEqual(testedModelsForRole("openai", "image", OPENAI_LIST), ["gpt-image-3", "gpt-image-2"]);
    assert.deepEqual(testedModelsForRole("gemini", "image", GEMINI_LIST), [
      "gemini-3.2-flash-image", "gemini-3.1-flash-image", "gemini-nano-banana-2.1",
    ]);
    assert.deepEqual(testedModelsForRole("claude", "image", ["claude-haiku-5-5"]), []);
  });

  it("adds nothing to the learning rows: learning is priced from the table", () => {
    assert.deepEqual(testedModelsForRole("openai", "analysis", OPENAI_LIST), []);
    assert.deepEqual(testedModelsForRole("openai", "summary", OPENAI_LIST), []);
  });

  it("preset groups append tested models after the table in 对话大脑 and 出图, marked 单价未知", () => {
    const state = makeState({
      servicePatches: {
        openai: { hasKey: true, last4: "x9Lm", lastTest: { ok: true, code: "ok", at: "2026-11-28T00:00:00Z", models: OPENAI_LIST } },
      },
    });
    const brain = modelGroups(state, "brain").find((group) => group.serviceId === "openai");
    const brainIds = brain.options.map((option) => option.value);
    assert.deepEqual(brainIds.slice(0, 5), ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-5-mini"]);
    assert.deepEqual(brainIds.slice(5), ["gpt-5.6-sol", "gpt-5.4-mini", "gpt-4o", "o3"]);
    assert.ok(brain.options.slice(5).every((option) => option.hint === "单价未知" && option.label === option.value));
    const image = modelGroups(state, "image").find((group) => group.serviceId === "openai");
    assert.deepEqual(image.options.map((option) => option.value).filter((id) => !AI_MODELS.some((model) => model.id === id)), ["gpt-image-3"]);
    const analysis = modelGroups(state, "analysis").find((group) => group.serviceId === "openai");
    assert.ok(analysis.options.every((option) => AI_MODELS.some((model) => model.id === option.value)));
  });
});
