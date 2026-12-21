// Gallery card rows (filters.cardRows / GET /api/assets?fields=card): the
// gallery's pages carry what a card shows and cut long texts, so a library of
// long prompts no longer sits whole in the renderer or in the main process's
// page building. These tests pin the card row itself, and that asking for
// cards never changes which rows a page holds, in what order, with which
// cursors and totals — on every page path the gallery uses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { before } from "node:test";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { CARD_TEXT_LIMIT, cutCardText } from "../lib/sqlite-store/asset-records.mjs";
import { appFragment } from "./helpers/app-fragment.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const ONE_PIXEL_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+1CBR3wAAAABJRU5ErkJggg==", "base64");
const PROJECT = "default";
// CJK, an astral emoji (a surrogate pair in JavaScript) and spaces, long
// enough that the cut lands inside the text many times over.
const LONG_PROMPT = "晨雾漫过松林小径 lantern 😀 ".repeat(90);
const LONG_CAPTION = "A harbor at dusk, 雾气 😀 ".repeat(80);
const SHORT_PROMPT = "paper lantern harbor";

const codePoints = (text) => [...text].length;

// The renderer's own reading of a row (web/gravityport/src/mosa-api.ts), so
// what a card shows is checked against what its full row shows, not against
// a copy of the rule.
let adapter;
before(async () => {
  const repositoryRoot = resolve(import.meta.dirname, "..");
  const out = await mkdtemp(join(tmpdir(), "mosa-gallery-card-rows-adapter-"));
  deferTestPathRemoval(out, { recursive: true, force: true });
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(repositoryRoot, "web", "gravityport", "src", "mosa-api.ts"), "--outDir", out, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  adapter = await import(join(out, "mosa-api.js"));
});

async function seededStore(t) {
  const root = await mkdtemp(join(tmpdir(), "mosa-gallery-card-rows-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const projectRoot = join(root, "project");
  const libraryDir = join(root, "library");
  const sourcePath = join(projectRoot, "generated-images", "fixture.png");
  await mkdir(join(projectRoot, "generated-images"), { recursive: true });
  await writeFile(sourcePath, ONE_PIXEL_PNG);
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  t.after(() => store.close());
  await store.createAsset({
    assetId: "long-1",
    imagePath: sourcePath,
    prompt: LONG_PROMPT,
    source: {
      type: "web-chatgpt",
      provider: "chatgpt",
      capture_channel: "extension",
      prompt_status: "provider-visible-prompt",
      prompt_source: "page",
      model_caption: LONG_CAPTION,
      generation_request_prompt: LONG_CAPTION,
      user_message: LONG_CAPTION,
      page_url: `https://example.invalid/c/${"q".repeat(3000)}`,
      capture_occurrences: [{ at: "2026-12-01T00:00:00.000Z", page_url: "https://example.invalid/a" }],
    },
    business_fields: { width: 640, height: 480, note: "n".repeat(9000), introduction: LONG_CAPTION },
    user_prompt: LONG_CAPTION,
    negative_prompt: LONG_CAPTION,
    curation_note: `我的备注 ${"记".repeat(1200)}`,
    references: [{ reference_id: "ref-1", role: "style" }],
    tags: ["夜景", "lantern"],
  });
  await store.createAsset({ assetId: "short-2", imagePath: sourcePath, prompt: SHORT_PROMPT, business_fields: { width: 320, height: 200 } });
  await store.createAsset({ assetId: "stack-a", imagePath: sourcePath, prompt: `stack cover ${LONG_PROMPT}` });
  await store.createAsset({ assetId: "stack-b", imagePath: sourcePath, prompt: "stack member lantern" });
  await store.createAsset({ assetId: "plain-3", imagePath: sourcePath, prompt: "lantern quay at night" });
  await store.createAsset({ assetId: "trashed-4", imagePath: sourcePath, prompt: `trashed ${LONG_PROMPT}` });
  const stackId = (await store.createAssetStack(PROJECT, ["stack-a", "stack-b"])).id;
  await store.deleteAsset(PROJECT, "trashed-4");
  return { store, stackId, sourcePath };
}

/** Pages a list call to the end and returns every page (cursor, total, rows). */
async function collectPages(list, filters) {
  const pages = [];
  let cursor;
  for (let guard = 0; guard < 20; guard += 1) {
    const result = await list({ ...filters, ...(cursor ? { cursor } : {}) });
    pages.push(result);
    cursor = result.page.nextCursor;
    if (!cursor) return pages;
  }
  throw new Error("pagination did not end");
}

function assertSamePages(fullPages, cardPages, label) {
  assert.equal(cardPages.length, fullPages.length, `${label}: page count`);
  fullPages.forEach((fullPage, index) => {
    const cardPage = cardPages[index];
    assert.deepEqual(cardPage.page, fullPage.page, `${label}: page ${index} envelope (cursor, total, limit, sort)`);
    assert.deepEqual(cardPage.assets.map((asset) => asset.id), fullPage.assets.map((asset) => asset.id), `${label}: page ${index} ids and order`);
    fullPage.assets.forEach((full, row) => assertCardOf(cardPage.assets[row], full, `${label}: ${full.id}`));
  });
}

/** A card row is the full row with long texts cut and detail-only keys left out. */
function assertCardOf(card, full, label) {
  assert.equal(card.fields, "card", `${label}: marked as a card row`);
  assert.equal(full.fields, undefined, `${label}: full rows carry no card marker`);
  for (const key of ["id", "project_id", "asset", "image_path", "display_name", "image_url", "thumbnail_url", "preview_url", "medium_url",
    "thumbnail_ready", "preview_ready", "medium_ready", "favorite", "deleted_at", "group", "theme", "created_at", "updated_at", "curation_note", "trash_reason"]) {
    assert.deepEqual(card[key], full[key], `${label}: ${key}`);
  }
  for (const key of ["tags", "palette", "child_asset_ids", "stack", "node_sort", "stack_position"]) {
    assert.deepEqual(card[key], full[key], `${label}: ${key}`);
  }
  assert.ok(full.prompt.startsWith(card.prompt), `${label}: the card prompt is the full prompt's opening`);
  assert.equal(card.prompt, cutCardText(full.prompt), `${label}: cut at CARD_TEXT_LIMIT characters`);
  for (const key of ["width", "height", "media_kind", "animated", "file_bytes", "size_bytes", "duration_seconds"]) {
    assert.deepEqual(card.business_fields[key], full.business_fields[key], `${label}: business_fields.${key}`);
  }
  for (const key of ["type", "provider", "media_kind", "capture_channel", "prompt_status", "prompt_source"]) {
    assert.deepEqual(card.source[key], full.source[key], `${label}: source.${key}`);
  }
  for (const key of ["model_caption", "generation_request_prompt", "user_message"]) {
    const value = full.source[key];
    assert.deepEqual(card.source[key], typeof value === "string" ? cutCardText(value) : value, `${label}: source.${key} cut`);
  }
  for (const key of ["references", "recipe_snapshots", "negative_prompt", "prompt_path", "prompt_file", "preview_path", "content_sha256", "skill", "rating"]) {
    assert.equal(key in card, false, `${label}: ${key} is detail-only`);
  }
  assert.equal(card.request_prompt_differs === true, requestPromptDiffers(full), `${label}: 提示词2 verdict on the whole texts`);
  if (!requestPromptDiffers(full)) assert.equal("request_prompt_differs" in card, false, `${label}: no verdict key when they do not differ`);
  const shownFull = adapter.normalizeAsset(full, full.project_id);
  const shownCard = adapter.normalizeAsset(card, card.project_id, { cardList: true });
  assert.equal(shownCard.prompt2, cutCardText(shownFull.prompt2), `${label}: the card shows the full row's 提示词2, cut`);
}

/** Whether the full row's 提示词2 is its request prompt: the first non-empty
 * text of source, then business fields, while it differs from the prompt. */
function requestPromptDiffers(full) {
  const request = [full.source?.generation_request_prompt, full.business_fields?.generation_request_prompt]
    .find((value) => typeof value === "string" && value !== "") ?? "";
  return Boolean(request) && request.trim() !== String(full.prompt || "").trim();
}

test("cutCardText cuts by characters, never inside a surrogate pair, and copies the cut", () => {
  assert.equal(cutCardText("short"), "short");
  assert.equal(cutCardText(""), "");
  assert.equal(cutCardText(null), "");
  assert.equal(cutCardText(42), "42");
  const astral = "😀".repeat(CARD_TEXT_LIMIT + 5);
  const cut = cutCardText(astral);
  assert.equal(codePoints(cut), CARD_TEXT_LIMIT);
  assert.equal(cut, "😀".repeat(CARD_TEXT_LIMIT), "every pair stays whole");
  assert.equal(cutCardText("a😀b", 2), "a😀");
  assert.equal(cutCardText("abc", 3), "abc");
  // Exactly at the limit in characters but longer in UTF-16 units: unchanged.
  const atLimit = "😀".repeat(CARD_TEXT_LIMIT);
  assert.equal(cutCardText(atLimit), atLimit);
});

test("the renderer cuts texts exactly as the card query does, so it can tell a card row from the texts it holds", async (t) => {
  assert.equal(adapter.CARD_TEXT_LIMIT, CARD_TEXT_LIMIT, "the renderer's limit is the server's");
  for (const text of [LONG_PROMPT, LONG_CAPTION, SHORT_PROMPT, "😀".repeat(CARD_TEXT_LIMIT + 5), "😀".repeat(CARD_TEXT_LIMIT), `${"a".repeat(CARD_TEXT_LIMIT - 1)}😀tail`, ""]) {
    assert.equal(adapter.cutCardText(text), cutCardText(text), `cut of ${text.slice(0, 12)}…`);
  }
  // A card row of a newer version of an asset (a finished thumbnail moves
  // updated_at) agrees with the texts of the complete row the window holds,
  // as the server cuts them: the inspector keeps showing those texts.
  const { store } = await seededStore(t);
  const fullRow = (await store.listAssetPage({ projectId: PROJECT, limit: 100 })).assets.find((asset) => asset.id === "long-1");
  const cardRow = (await store.listAssetPage({ projectId: PROJECT, limit: 100, cardRows: true })).assets.find((asset) => asset.id === "long-1");
  const held = adapter.normalizeAsset(fullRow, PROJECT);
  const later = new Date(Date.parse(cardRow.updated_at) + 1000).toISOString();
  const card = adapter.normalizeAsset({ ...cardRow, updated_at: later }, PROJECT, { cardList: true });
  assert.equal(card.complete, false);
  const bridged = adapter.mergeGalleryRow(held, card);
  assert.equal(bridged.prompt, held.prompt, "the held prompt stays");
  assert.equal(bridged.prompt2, held.prompt2);
  assert.equal(bridged.user_instruction, held.user_instruction);
  assert.equal(bridged.introduction, held.introduction);
  assert.equal(bridged.source, held.source);
  assert.deepEqual(bridged.references, held.references);
  assert.equal(bridged.updated_at, later);
  assert.equal(bridged.complete, false);
  const rewritten = adapter.normalizeAsset({ ...cardRow, updated_at: later, prompt: `Another beginning ${cardRow.prompt}`.slice(0, 300) }, PROJECT, { cardList: true });
  assert.equal(adapter.mergeGalleryRow(held, rewritten), rewritten, "a card row whose opening differs shows as it is");
});

test("a card row keeps what a card shows and cuts every long text", async (t) => {
  const { store } = await seededStore(t);
  const full = (await store.listAssetPage({ projectId: PROJECT, limit: 100 })).assets.find((asset) => asset.id === "long-1");
  const card = (await store.listAssetPage({ projectId: PROJECT, limit: 100, cardRows: true })).assets.find((asset) => asset.id === "long-1");
  assertCardOf(card, full, "long-1");
  assert.equal(codePoints(card.prompt), CARD_TEXT_LIMIT);
  assert.doesNotMatch(card.prompt, /[\uD800-\uDBFF]$/, "no lone high surrogate at the cut");
  assert.ok(full.prompt === LONG_PROMPT.trim(), "full rows keep the whole prompt");
  assert.equal(codePoints(card.source.model_caption), CARD_TEXT_LIMIT);
  assert.equal(codePoints(card.user_prompt), CARD_TEXT_LIMIT);
  assert.equal(codePoints(card.business_fields.introduction), CARD_TEXT_LIMIT);
  assert.equal("note" in card.business_fields, false, "business fields the card never reads stay out");
  assert.equal("page_url" in card.source, false);
  assert.equal("capture_occurrences" in card.source, false);
  assert.equal(card.curation_note, full.curation_note, "the user's own note stays whole (the note editor drafts from it)");
  assert.deepEqual(card.tags, ["lantern", "夜景"]);
  const fullBytes = JSON.stringify(full).length;
  const cardBytes = JSON.stringify(card).length;
  assert.ok(cardBytes * 4 < fullBytes, `card ${cardBytes} B vs full ${fullBytes} B`);

  const short = (await store.listAssetPage({ projectId: PROJECT, limit: 100, cardRows: true })).assets.find((asset) => asset.id === "short-2");
  assert.equal(short.prompt, SHORT_PROMPT, "a short prompt arrives whole");
  assert.deepEqual(short.source, { type: "local-file" }, "a plain import's source is just its type");
});

test("card pages hold the same rows, order, cursors and totals as full pages", async (t) => {
  const { store, stackId } = await seededStore(t);
  const list = (filters) => store.listAssetPage(filters);
  for (const [label, filters] of [
    ["flat", { projectId: PROJECT, limit: 2 }],
    ["flat by name", { projectId: PROJECT, limit: 2, sort: "name" }],
    ["gallery (stacks collapsed)", { projectId: PROJECT, limit: 2, collapseStacks: true }],
    ["gallery, oldest first", { projectId: PROJECT, limit: 2, collapseStacks: true, sort: "oldest" }],
    ["trash", { projectId: PROJECT, limit: 2, trash: true }],
    ["search (FTS)", { projectId: PROJECT, limit: 2, query: "lantern", stackCoverAnnotations: false }],
    ["search (CJK)", { projectId: PROJECT, limit: 2, query: "松林" }],
    ["search (short term)", { projectId: PROJECT, limit: 2, query: "雾" }],
  ]) {
    const fullPages = await collectPages(list, filters);
    const cardPages = await collectPages(list, { ...filters, cardRows: true });
    assert.ok(fullPages.flatMap((page) => page.assets).length > 0, `${label}: the fixture must match something`);
    assertSamePages(fullPages, cardPages, label);
  }
  const stackPages = (filters) => store.listAssetStackAssets(PROJECT, stackId, filters);
  for (const sort of ["manual", "newest", "name"]) {
    const fullPages = await collectPages(stackPages, { limit: 1, sort });
    const cardPages = await collectPages(stackPages, { limit: 1, sort, cardRows: true });
    assertSamePages(fullPages, cardPages, `stack page (${sort})`);
    assert.deepEqual(cardPages[0].stack, fullPages[0].stack, `stack page (${sort}): stack summary`);
  }
});

test("cached search pages never answer a card request with full rows, or the other way round", async (t) => {
  const { store } = await seededStore(t);
  const filters = { projectId: PROJECT, query: "lantern", sort: "newest", limit: 10 };
  const fullFirst = await store.listAssetPage(filters);
  const card = await store.listAssetPage({ ...filters, cardRows: true });
  const fullAgain = await store.listAssetPage(filters);
  assert.ok(card.assets.length > 0);
  assert.ok(card.assets.every((asset) => asset.fields === "card"));
  assert.ok(fullAgain.assets.every((asset) => asset.fields === undefined));
  assert.ok(fullAgain.assets.find((asset) => asset.id === "long-1").prompt === LONG_PROMPT.trim(), "the full answer keeps the whole prompt");
  assert.deepEqual(fullAgain, fullFirst);
});

test("a card says whether the request prompt differs, judged on the whole texts", async (t) => {
  const { store, sourcePath: imagePath } = await seededStore(t);
  // Older captures (no model_caption): 提示词2 is the request prompt while it
  // differs from the prompt. Each case below cuts to the same card prefix.
  const prompt = `${"同一个开头 same opening ".repeat(30)}结尾 A`;
  const cases = {
    "req-late": { source: { type: "web-chatgpt", generation_request_prompt: `${prompt} 之后不同` } },
    "req-padded": { source: { type: "web-chatgpt", generation_request_prompt: `\u3000 ${prompt}\n\t` } },
    "req-early": { source: { type: "web-chatgpt", generation_request_prompt: `Another start ${prompt}` } },
    "req-business": { source: { type: "web-chatgpt" }, business_fields: { generation_request_prompt: `${prompt} 业务字段里的不同结尾` } },
    "req-empty-source": { source: { type: "web-chatgpt", generation_request_prompt: "" }, business_fields: { generation_request_prompt: prompt } },
    "req-none": { source: { type: "web-chatgpt" } },
    "req-false-source": { source: { type: "web-chatgpt", generation_request_prompt: false }, business_fields: { generation_request_prompt: prompt } },
    "req-zero-source": { source: { type: "web-chatgpt", generation_request_prompt: 0 }, business_fields: { generation_request_prompt: "B" } },
    // Stray non-text values (older API writers): only a text is a prompt, on
    // the card and on the full row alike.
    "req-true-source": { source: { type: "web-chatgpt", generation_request_prompt: true }, business_fields: { generation_request_prompt: prompt } },
    "req-true-only": { source: { type: "web-chatgpt", generation_request_prompt: true } },
    "req-number-source": { source: { type: "web-chatgpt", generation_request_prompt: 5 }, business_fields: { generation_request_prompt: `${prompt} 数字之后不同` } },
    "req-real-only": { source: { type: "web-chatgpt", generation_request_prompt: 1.5 } },
    "req-object-source": { source: { type: "web-chatgpt", generation_request_prompt: { text: "x" } }, business_fields: { generation_request_prompt: prompt } },
    "req-array-business": { source: { type: "web-chatgpt" }, business_fields: { generation_request_prompt: ["x"] } },
    "req-blank-source": { source: { type: "web-chatgpt", generation_request_prompt: " \u3000 " }, business_fields: { generation_request_prompt: prompt } },
  };
  for (const [assetId, extra] of Object.entries(cases)) {
    await store.createAsset({ assetId, imagePath, prompt, ...extra });
  }
  const ids = Object.keys(cases);
  const fullRows = (await store.listAssetPage({ projectId: PROJECT, limit: 100 })).assets.filter((asset) => ids.includes(asset.id));
  const cardRows = (await store.listAssetPage({ projectId: PROJECT, limit: 100, cardRows: true })).assets.filter((asset) => ids.includes(asset.id));
  assert.equal(fullRows.length, ids.length);
  const verdicts = Object.fromEntries(cardRows.map((card) => [card.id, card.request_prompt_differs === true]));
  assert.deepEqual(verdicts, {
    "req-late": true, "req-padded": false, "req-early": true, "req-business": true, "req-empty-source": false, "req-none": false,
    "req-false-source": false, "req-zero-source": true,
    "req-true-source": false, "req-true-only": false, "req-number-source": true, "req-real-only": false,
    "req-object-source": false, "req-array-business": false, "req-blank-source": true,
  });
  const zero = cardRows.find((card) => card.id === "req-zero-source");
  assert.equal(zero.source.generation_request_prompt, 0, "a stray non-text value stays as the full row has it");
  fullRows.forEach((full) => assertCardOf(cardRows.find((card) => card.id === full.id), full, full.id));
  const reconcile = await store.listGalleryRowsForAssets({ projectId: PROJECT, collapseStacks: true, cardRows: true }, ids);
  assert.deepEqual(Object.fromEntries(reconcile.rows.map((card) => [card.id, card.request_prompt_differs === true])), verdicts, "reconciliation rows carry the same verdict");
});

// Invoke the same command the viewer and the gallery menu dispatch. Let the
// real store resolve flat hits, then observe the destination and pending card.
async function reveal(store, hit, { query = "", active = "所有素材", assetType = "all" } = {}) {
  const pendingInspectRef = { current: "" };
  let destination;
  const show = appFragment("const showInLibrary =", "const addToActiveGroup =", {
    project: PROJECT, active, assetType, debouncedQuery: query, sortOrder: "newest",
    stackId: "", stackName: "", learningLibraryId: "", pendingInspectRef,
    currentMenuMoment: () => ({}), menuTargetStillValid: () => true, menuRequestRef: { current: 0 },
    fetchGalleryRows: async (params, ids) => {
      assert.equal(params.scope, "all");
      assert.equal(params.query, "");
      assert.equal(params.mediaKind, "all");
      return store.listGalleryRowsForAssets({ projectId: params.project, collapseStacks: true, cardRows: true }, ids);
    },
    goTo: next => { destination = next; },
  }, "showInLibrary");
  await show(adapter.normalizeAsset(hit, PROJECT, { cardList: true }));
  return { ...destination, pending: pendingInspectRef.current };
}

test("show in library resolves a flat search hit and keeps a loose hit in the root gallery", async t => {
  const { store, stackId } = await seededStore(t);
  const search = await store.listAssetPage({ projectId: PROJECT, query: "lantern", stackCoverAnnotations: false, cardRows: true });
  for (const [id, expected] of [["stack-b", stackId], ["stack-a", stackId], ["plain-3", ""]]) {
    const hit = search.assets.find(row => row.id === id);
    assert.ok(hit && !hit.stack);
    const destination = await reveal(store, hit, { query: "lantern" });
    assert.equal(destination.stackId, expected);
    assert.equal(destination.pending, id);
    assert.equal(destination.query, "");
  }
});

test("show in library opens the stack of a filtered viewer representative even without a search", async t => {
  const { store, stackId } = await seededStore(t);
  await store.assignAssetsToGroup(PROJECT, ["stack-b"], "subset");
  const { assets } = await store.listAssetPage({ projectId: PROJECT, group: "subset", collapseStacks: true, cardRows: true });
  assert.equal(assets[0].id, "stack-b");
  assert.equal(assets[0].stack.id, stackId);
  const destination = await reveal(store, assets[0], { active: "group:subset", assetType: "image" });
  assert.equal(destination.stackId, stackId);
  assert.equal(destination.pending, "stack-b");
  assert.equal(destination.active, "所有素材");
  assert.equal(destination.assetType, "all");
});

test("show in library keeps the menu asset but follows its membership at click time", async t => {
  const { store, stackId } = await seededStore(t);
  await store.addAssetsToStack(PROJECT, stackId, ["plain-3"]);
  await store.assignAssetsToGroup(PROJECT, ["stack-b"], "subset");
  const group = { projectId: PROJECT, group: "subset", collapseStacks: true, cardRows: true };
  const [frozen] = (await store.listAssetPage(group)).assets;
  assert.equal(frozen.id, "stack-b");
  assert.equal(frozen.stack.id, stackId);

  await store.removeAssetsFromStack(PROJECT, stackId, [frozen.id]);
  const [live] = (await store.listAssetPage(group)).assets;
  assert.equal(live.id, frozen.id);
  assert.ok(!live.stack);
  const options = { active: "group:subset" };
  const loose = await reveal(store, frozen, options);
  assert.equal(loose.stackId, "");
  assert.equal(loose.pending, "stack-b");

  const next = await store.createAssetStack(PROJECT, ["short-2", frozen.id]);
  for (const hit of [frozen, live]) {
    const moved = await reveal(store, hit, options);
    assert.equal(moved.stackId, next.id);
    assert.equal(moved.pending, "stack-b");
  }
});

test("show in library avoids pruning the newly loose asset against a stale collapsed gallery", () => {
  const returning = { revision: 4, assets: [{ id: "stack-a", stack: { id: "S" } }] };
  const reuse = (revealId, baselineAtStart) => appFragment("const reuse = returning", "let page: AssetPage =", {
    revealId, returning, baselineAtStart,
  }, "reuse");
  assert.equal(reuse("stack-b", 5), null, "a newer library may have moved B out of S");
  assert.equal(reuse("", 5), returning, "ordinary navigation still replays changes");
  assert.equal(reuse("stack-a", 4), returning, "a current snapshot is reusable");
});

test("reconciliation rows are card rows when the gallery asks for cards", async (t) => {
  const { store, stackId } = await seededStore(t);
  const ids = ["long-1", "short-2", "stack-a", "stack-b", "plain-3"];
  for (const [label, filters] of [
    ["flat", { projectId: PROJECT }],
    ["gallery (stacks collapsed)", { projectId: PROJECT, collapseStacks: true }],
    ["search", { projectId: PROJECT, query: "lantern" }],
    ["stack view", { projectId: PROJECT, stackId, sort: "manual" }],
  ]) {
    const full = await store.listGalleryRowsForAssets(filters, ids);
    const card = await store.listGalleryRowsForAssets({ ...filters, cardRows: true }, ids);
    assert.ok(full.rows.length > 0, `${label}: rows`);
    assert.deepEqual(card.rows.map((row) => row.id), full.rows.map((row) => row.id), `${label}: same rows`);
    assert.deepEqual(card.rowByAssetId, full.rowByAssetId, `${label}: same node mapping`);
    assert.equal(card.total, full.total, `${label}: same total`);
    full.rows.forEach((row, index) => assertCardOf(card.rows[index], row, `${label}: ${row.id}`));
  }
});
