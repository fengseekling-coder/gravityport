// Inspector info module contract tests: reference resolution, source description,
// and prompt notice logic. The module ships as TypeScript inside web/gravityport,
// so it is bundled to a temporary ESM module with the project's own tsc before import.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let inspectorInfoModule;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-inspector-info-"));
  const entry = join(uiRoot, "src", "inspector-info.ts");
  // Compile TypeScript to ESM with dependencies
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    entry, "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  inspectorInfoModule = await import(join(tempRoot, "inspector-info.js"));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("resolveReferences", () => {
  it("uses active snapshot references when recipe history is loaded", () => {
    const asset = {
      id: "a1",
      project_id: "default",
      references: [{ role: "asset-reference", attachment_url: "/asset-ref.jpg" }],
    };
    const recipeHistory = {
      asset_id: "a1",
      project_id: "default",
      active_snapshot_id: "snap1",
      snapshots: [
        { snapshot_id: "snap1", references: [{ role: "snapshot-ref", attachment_url: "/snap-ref.jpg" }] },
      ],
    };
    const result = inspectorInfoModule.resolveReferences(asset, recipeHistory, []);
    assert.notEqual(result, null);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].label, "snapshot-ref");
    assert.equal(result.total, 1);
  });

  it("uses last snapshot when active_snapshot_id is missing", () => {
    const asset = {
      id: "a1",
      project_id: "default",
      references: [],
    };
    const recipeHistory = {
      asset_id: "a1",
      project_id: "default",
      snapshots: [
        { snapshot_id: "snap1", references: [{ role: "first" }] },
        { snapshot_id: "snap2", references: [{ role: "last" }] },
      ],
    };
    const result = inspectorInfoModule.resolveReferences(asset, recipeHistory, []);
    assert.notEqual(result, null);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].label, "last");
  });

  it("returns null when recipeHistory is undefined and source is web-*", () => {
    const asset = {
      id: "a1",
      project_id: "default",
      source: { type: "web-chatgpt" },
      references: [],
    };
    const result = inspectorInfoModule.resolveReferences(asset, undefined, []);
    assert.equal(result, null);
  });

  it("ignores a history that belongs to another asset in the same project", () => {
    const asset = { id: "b1", project_id: "default", source: { type: "web-chatgpt" }, references: [] };
    const otherHistory = {
      asset_id: "a1",
      project_id: "default",
      active_snapshot_id: "snap1",
      snapshots: [{ snapshot_id: "snap1", references: [{ role: "other-asset-ref" }] }],
    };
    assert.equal(inspectorInfoModule.resolveReferences(asset, otherHistory, []), null);
    const local = { ...asset, source: { type: "local-file" } };
    assert.deepEqual(inspectorInfoModule.resolveReferences(local, otherHistory, []), { items: [], total: 0 });
  });

  it("returns empty array when recipeHistory is null and asset has no references", () => {
    const asset = {
      id: "a1",
      project_id: "default",
      references: [],
    };
    const result = inspectorInfoModule.resolveReferences(asset, null, []);
    assert.notEqual(result, null);
    assert.equal(result.items.length, 0);
    assert.equal(result.total, 0);
  });

  it("prioritizes thumbnail URLs: linked asset thumbnail > attachment_url > linked asset image_url > empty", () => {
    const asset = {
      id: "a1",
      project_id: "default",
      references: [
        { asset_id: "linked1", role: "ref1" },
        { attachment_url: "/attach.jpg", role: "ref2" },
        { asset_id: "linked3", role: "ref3" },
        { role: "ref4" },
      ],
    };
    const libraryAssets = [
      { id: "linked1", thumbnail_url: "/thumb1.jpg", image_url: "/img1.jpg" },
      { id: "linked3", image_url: "/img3.jpg" },
    ];
    const result = inspectorInfoModule.resolveReferences(asset, null, libraryAssets);
    assert.equal(result.items[0].thumbnailUrl, "/thumb1.jpg");
    assert.equal(result.items[1].thumbnailUrl, "/attach.jpg");
    assert.equal(result.items[2].thumbnailUrl, "/img3.jpg");
    assert.equal(result.items[3].thumbnailUrl, "");
    // Ensure empty thumbnail item is still in results
    assert.equal(result.items.length, 4);
  });

  it("limits to 8 items but reports total count", () => {
    const asset = {
      id: "a1",
      project_id: "default",
      references: Array.from({ length: 12 }, (_, i) => ({ role: `ref${i + 1}` })),
    };
    const result = inspectorInfoModule.resolveReferences(asset, null, []);
    assert.equal(result.items.length, 8);
    assert.equal(result.total, 12);
  });

  // The recipe snapshot keeps references sorted by content (so the digest does
  // not depend on the order they were added in); the inspector numbers them in
  // the order the asset lists them.
  describe("order of snapshot references", () => {
    const history = (...refs) => ({
      asset_id: "a1",
      project_id: "default",
      active_snapshot_id: "snap1",
      snapshots: [{ snapshot_id: "snap1", references: refs }],
    });
    const snapshotRef = (id, extra = {}) => ({ asset_id: id, sha256: "", role: "", scope: [], applied: true, attachment_url: `/${id}.jpg`, ...extra });
    const labels = (result) => result.items.map(item => item.label);
    const keys = (result) => result.items.map(item => item.thumbnailUrl);

    it("numbers by the asset's own order when the snapshot holds them in another one", () => {
      const asset = {
        id: "a1", project_id: "default", complete: true,
        references: [{ asset_id: "zeta" }, { asset_id: "alpha" }, { asset_id: "mid" }],
      };
      // The snapshot's content order: alpha, mid, zeta.
      const result = inspectorInfoModule.resolveReferences(
        asset, history(snapshotRef("alpha"), snapshotRef("mid"), snapshotRef("zeta")), []);
      assert.deepEqual(keys(result), ["/zeta.jpg", "/alpha.jpg", "/mid.jpg"]);
      assert.deepEqual(labels(result), ["参考图 1", "参考图 2", "参考图 3"]);
      assert.deepEqual(result.items.map(item => item.index), [1, 2, 3]);
    });

    it("keeps the snapshot's order when the asset lists no references of its own", () => {
      const asset = { id: "a1", project_id: "default", complete: true, references: [] };
      const result = inspectorInfoModule.resolveReferences(
        asset, history(snapshotRef("alpha"), snapshotRef("zeta")), []);
      assert.deepEqual(keys(result), ["/alpha.jpg", "/zeta.jpg"]);
    });

    it("puts snapshot references the asset does not list after the listed ones, in snapshot order, and drops listed ones the snapshot lacks", () => {
      const asset = {
        id: "a1", project_id: "default", complete: true,
        references: [{ asset_id: "zeta" }, { asset_id: "gone" }, { asset_id: "mid" }],
      };
      const result = inspectorInfoModule.resolveReferences(
        asset, history(snapshotRef("alpha"), snapshotRef("mid"), snapshotRef("omega"), snapshotRef("zeta")), []);
      assert.deepEqual(keys(result), ["/zeta.jpg", "/mid.jpg", "/alpha.jpg", "/omega.jpg"]);
      assert.equal(result.total, 4);
    });

    it("tells references apart by the digest fields, read through the same aliases the snapshot uses", () => {
      const asset = {
        id: "a1", project_id: "default", complete: true,
        references: [
          "text-form",
          { assetId: "same", role: "sketch" },
          { id: "same" },
          { asset_id: "same", scope: ["face", "face", " "], applied: false },
        ],
      };
      const result = inspectorInfoModule.resolveReferences(asset, history(
        snapshotRef("same"),
        snapshotRef("same", { role: "sketch", attachment_url: "/sketch.jpg" }),
        snapshotRef("same", { scope: ["face"], applied: false, attachment_url: "/face.jpg" }),
        snapshotRef("text-form", { attachment_url: "/text.jpg" }),
      ), []);
      assert.deepEqual(keys(result), ["/text.jpg", "/sketch.jpg", "/same.jpg", "/face.jpg"]);
    });

    it("takes equal references in turn, a matching reference_id first", () => {
      const asset = {
        id: "a1", project_id: "default", complete: true,
        references: [
          { reference_id: "second", asset_id: "twin" },
          { reference_id: "first", asset_id: "twin" },
          { asset_id: "twin" },
        ],
      };
      const result = inspectorInfoModule.resolveReferences(asset, history(
        snapshotRef("twin", { reference_id: "first", attachment_url: "/first.jpg" }),
        snapshotRef("twin", { reference_id: "second", attachment_url: "/second.jpg" }),
        snapshotRef("twin", { reference_id: "third", attachment_url: "/third.jpg" }),
      ), []);
      assert.deepEqual(keys(result), ["/second.jpg", "/first.jpg", "/third.jpg"]);
    });

    it("waits for the complete row instead of numbering a card row by the snapshot's order", () => {
      const snapshot = history(snapshotRef("alpha"), snapshotRef("zeta"));
      const card = { id: "a1", project_id: "default", complete: false, references: [] };
      assert.equal(inspectorInfoModule.resolveReferences(card, snapshot, []), null);
      // Once its complete read has failed the snapshot's order has to do.
      const failed = inspectorInfoModule.resolveReferences(card, snapshot, [], { completeFailed: true });
      assert.deepEqual(keys(failed), ["/alpha.jpg", "/zeta.jpg"]);
      // One reference has no order to get wrong.
      const single = inspectorInfoModule.resolveReferences(card, history(snapshotRef("alpha")), []);
      assert.deepEqual(keys(single), ["/alpha.jpg"]);
      // A card whose references an earlier read left in place follows them.
      const kept = { ...card, references: [{ asset_id: "zeta" }, { asset_id: "alpha" }] };
      assert.deepEqual(keys(inspectorInfoModule.resolveReferences(kept, snapshot, [])), ["/zeta.jpg", "/alpha.jpg"]);
    });

    it("gives the same numbers before and after the snapshot arrives", () => {
      const asset = {
        id: "a1", project_id: "default", complete: true,
        references: [{ asset_id: "zeta", attachment_url: "/zeta.jpg" }, { asset_id: "alpha", attachment_url: "/alpha.jpg" }],
      };
      const before = inspectorInfoModule.resolveReferences(asset, null, []);
      const after = inspectorInfoModule.resolveReferences(
        asset, history(snapshotRef("alpha"), snapshotRef("zeta")), []);
      assert.deepEqual(keys(after), keys(before));
      assert.deepEqual(labels(after), labels(before));
    });
  });

  it("generates fallback labels for references without role", () => {
    const asset = {
      id: "a1",
      project_id: "default",
      references: [{ attachment_url: "/ref1.jpg" }, { attachment_url: "/ref2.jpg" }],
    };
    const result = inspectorInfoModule.resolveReferences(asset, null, []);
    assert.equal(result.items[0].label, "参考图 1");
    assert.equal(result.items[1].label, "参考图 2");
  });
});

describe("describeSource", () => {
  it("describes local image with date and group", () => {
    const asset = {
      mediaKind: "image",
      source: { type: "local-file" },
      created_at: "2024-03-15T10:30:00Z",
      group: "MyGroup",
    };
    const result = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(result.kindLabel, "图片");
    assert.equal(result.sourceLabel, "手动导入");
    assert.match(result.dateLabel, /2024/);
    assert.equal(result.groupLabel, "MyGroup");
  });

  it("describes web-collected image", () => {
    const asset = {
      mediaKind: "image",
      source: { type: "web-gemini" },
      created_at: "2024-03-15T10:30:00Z",
      group: "",
    };
    const result = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(result.kindLabel, "图片");
    assert.equal(result.sourceLabel, "Gemini 网页版");
    assert.equal(result.groupLabel, "");
  });

  it("describes video asset", () => {
    const asset = {
      mediaKind: "video",
      source: { type: "codex-generated" },
      created_at: "2024-03-15T10:30:00Z",
      group: "",
    };
    const result = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(result.kindLabel, "视频");
    assert.equal(result.sourceLabel, "Codex");
  });

  // 任务 377：AI 存进来的图（MCP 默认 mcp-agent）显示「AI 助手」，
  // 不再落进「手动导入」。
  it("labels mcp-agent saves as AI 助手 (task 377)", () => {
    assert.equal(inspectorInfoModule.SOURCE_LABEL_MAP["mcp-agent"], "AI 助手");
    const asset = {
      mediaKind: "image",
      source: { type: "mcp-agent" },
      created_at: "2026-11-08T10:30:00Z",
      group: "",
    };
    const zh = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(zh.sourceLabel, "AI 助手");
    // describeSource hands back the map value verbatim; the App's tr() turns
    // "AI 助手" into "AI assistant" for English UI (i18n.ts already has the key).
    const en = inspectorInfoModule.describeSource(asset, "en");
    assert.equal(en.sourceLabel, "AI 助手");
  });

  it("handles invalid date", () => {
    const asset = {
      mediaKind: "image",
      source: { type: "local-file" },
      created_at: "invalid-date",
      group: "",
    };
    const result = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(result.dateLabel, "");
  });

  it("handles missing group", () => {
    const asset = {
      mediaKind: "image",
      source: { type: "local-file" },
      created_at: "2024-03-15T10:30:00Z",
      group: "",
    };
    const result = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(result.groupLabel, "");
  });

  it("falls back to unknown source when source type is empty", () => {
    const asset = {
      mediaKind: "image",
      source: {},
      created_at: "2024-03-15T10:30:00Z",
      group: "",
    };
    const result = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(result.sourceLabel, "未知来源");
  });

  it("returns unrecognized source types verbatim", () => {
    const asset = {
      mediaKind: "image",
      source: { type: "web-sora" },
      created_at: "2024-03-15T10:30:00Z",
      group: "",
    };
    const result = inspectorInfoModule.describeSource(asset, "zh");
    assert.equal(result.sourceLabel, "web-sora");
  });

  it("formats the date label in English for language en", () => {
    const asset = {
      mediaKind: "image",
      source: { type: "local-file" },
      created_at: "2024-03-15T10:30:00Z",
      group: "",
    };
    const result = inspectorInfoModule.describeSource(asset, "en");
    assert.equal(result.dateLabel, "Mar 15, 2024");
  });
});

describe("promptNotice", () => {
  it("labels Jimeng submitted and agent prompts while preserving the legacy notice", () => {
    const asset = (promptSource, promptStatus = "provider-visible-prompt") => ({
      prompt: "prompt",
      source: { type: "web-jimeng", provider: "jimeng", prompt_source: promptSource, prompt_status: promptStatus },
    });
    assert.deepEqual(inspectorInfoModule.promptNotice(asset("jimeng-submitted-prompt")), {
      key: "jimengSubmittedPrompt", text: "即梦按输入原文提交，未返回改写版本",
    });
    assert.deepEqual(inspectorInfoModule.promptNotice(asset("jimeng-agent-prompt", "generation-tool-prompt")), {
      key: "jimengAgentPrompt", text: "即梦智能体提交给模型的提示词",
    });
    assert.deepEqual(inspectorInfoModule.promptNotice(asset("")), {
      key: "jimengVisiblePromptUnverified", text: "即梦页面显示的提示词，未验证为实际生成所用",
    });
    assert.equal(inspectorInfoModule.promptNotice({
      ...asset("jimeng-agent-prompt", "generation-tool-prompt"),
      source: { type: "web-chatgpt", provider: "chatgpt", prompt_status: "generation-tool-prompt" },
    }), null);
  });
  it("returns webPromptUnavailable when web source has no prompt", () => {
    const asset = {
      prompt: "",
      source: { type: "web-chatgpt", prompt_status: "not-available" },
    };
    const result = inspectorInfoModule.promptNotice(asset);
    assert.notEqual(result, null);
    assert.equal(result.key, "webPromptUnavailable");
    assert.equal(result.text, "该网页未提供原始提示词");
  });

  it("names Jimeng desktop captures and explains the missing prompt", () => {
    const desktop = {
      prompt: "",
      created_at: "2026-12-10T10:00:00.000Z",
      source: { type: "web-jimeng", provider: "jimeng", capture_channel: "jimeng-desktop", prompt_status: "not-available" },
    };
    assert.equal(inspectorInfoModule.describeSource(desktop, "zh").sourceLabel, "即梦桌面版");
    assert.deepEqual(inspectorInfoModule.promptNotice(desktop), {
      key: "webPromptUnavailable", text: "即梦桌面版不提供提示词；在网页版使用扩展时会自动补上",
    });
    const web = { ...desktop, source: { ...desktop.source, capture_channel: "chrome-extension" } };
    assert.equal(inspectorInfoModule.describeSource(web, "zh").sourceLabel, "即梦网页版");
    assert.equal(inspectorInfoModule.promptNotice(web).text, "该网页未提供原始提示词");
    assert.equal(inspectorInfoModule.describeSource({ ...desktop, source: { type: "web-jimeng", provider: "jimeng" } }, "zh").sourceLabel, "即梦网页版");
  });

  it("returns geminiVisibleUserPromptUnverified for Gemini provider-visible prompt", () => {
    const asset = {
      prompt: "user prompt",
      source: { type: "web-gemini", prompt_status: "provider-visible-prompt", provider: "gemini" },
    };
    const result = inspectorInfoModule.promptNotice(asset);
    assert.notEqual(result, null);
    assert.equal(result.key, "geminiVisibleUserPromptUnverified");
    assert.match(result.text, /Gemini/);
  });

  it("returns googleAiStudioVisibleUserPromptUnverified for Google AI Studio", () => {
    const asset = {
      prompt: "user prompt",
      source: { type: "web-google-ai-studio", prompt_status: "provider-visible-prompt", provider: "google-ai-studio" },
    };
    const result = inspectorInfoModule.promptNotice(asset);
    assert.notEqual(result, null);
    assert.equal(result.key, "googleAiStudioVisibleUserPromptUnverified");
    assert.match(result.text, /Google AI Studio/);
  });

  it("returns flowProviderVisiblePromptUnverified for Flow", () => {
    const asset = {
      prompt: "user prompt",
      source: { type: "web-flow", prompt_status: "provider-visible-prompt", provider: "flow" },
    };
    const result = inspectorInfoModule.promptNotice(asset);
    assert.notEqual(result, null);
    assert.equal(result.key, "flowProviderVisiblePromptUnverified");
    assert.match(result.text, /Flow/);
  });

  it("returns null when asset has normal prompt", () => {
    const asset = {
      prompt: "normal prompt",
      source: { type: "codex-generated" },
    };
    const result = inspectorInfoModule.promptNotice(asset);
    assert.equal(result, null);
  });

  it("returns null when asset has no prompt but is not web source", () => {
    const asset = {
      prompt: "",
      source: { type: "local-file" },
    };
    const result = inspectorInfoModule.promptNotice(asset);
    assert.equal(result, null);
  });
});

describe("aspectRatioLabel", () => {
  const label = (w, h) => inspectorInfoModule.aspectRatioLabel(w, h);
  it("names common ratios width first, within 1%", () => {
    assert.equal(label(941, 1672), "9:16");
    assert.equal(label(1080, 1920), "9:16");
    assert.equal(label(1920, 1080), "16:9");
    assert.equal(label(1024, 1024), "1:1");
    assert.equal(label(1024, 1536), "2:3");
    assert.equal(label(1536, 1024), "3:2");
    assert.equal(label(1200, 1600), "3:4");
    assert.equal(label(32, 24), "4:3");
    assert.equal(label(1080, 1350), "4:5");
    assert.equal(label(1456, 624), "21:9");
    // "ultrawide" 2560×1080 is 2.37, 1.6% off 21:9: stays numeric.
    assert.equal(label(2560, 1080), "2.37:1");
  });
  it("falls back to the shorter side normalized to 1 off the named ratios", () => {
    assert.equal(label(1000, 1520), "1:1.52");
    assert.equal(label(1560, 1000), "1.56:1");
    assert.equal(label(3000, 1000), "3:1");
  });
  it("does not stretch a name past the tolerance", () => {
    // 0.5 vs 9:16 (0.5625) is 11% off; 1:2 is exact.
    assert.equal(label(500, 1000), "1:2");
    // 1.5% off 16:9 stays numeric.
    assert.equal(label(1804, 1000), "1.8:1");
  });
  it("shows a dash for missing or placeholder sizes", () => {
    assert.equal(label(0, 100), "—");
    assert.equal(label(1, 1), "—");
    assert.equal(label(Number.NaN, 100), "—");
  });
});

describe("formatVideoDuration", () => {
  const format = (seconds) => inspectorInfoModule.formatVideoDuration(seconds);
  it("rounds to seconds and shows M:SS below one hour", () => {
    assert.equal(format(6.08), "0:06");
    assert.equal(format(65), "1:05");
    assert.equal(format(9.5), "0:10");
    assert.equal(format(3599.6), "1:00:00");
  });
  it("shows H:MM:SS from one hour on", () => {
    assert.equal(format(3600), "1:00:00");
    assert.equal(format(3723), "1:02:03");
    assert.equal(format(7325), "2:02:05");
  });
  it("shows a dash for missing or invalid values", () => {
    assert.equal(format(0), "—");
    assert.equal(format(-3), "—");
    assert.equal(format(Number.NaN), "—");
  });
});
