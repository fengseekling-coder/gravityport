/**
 * Behavior tests for Flow's new Angular grid tiles (task 402).
 *
 * The real page (flow.google.com/project/<uuid>, probed 2026-11-13) renders
 * generated images as flow-* components: flow-grid-tile-container >
 * flow-tile-container > div > flow-image-tile > div > img, where the img
 * points at a same-origin /asb/… thumbnail and carries a UUID in
 * data-media-id. Every test boots the REAL extension sources through
 * test/helpers/provider-sites-harness.mjs with that structure as the fixture;
 * nothing here matches on source text or copies functions into the tests.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createProviderSitesHarness,
  FakeProviderImage,
  textNode,
} from "./helpers/provider-sites-harness.mjs";

const FLOW = { host: "flow.google.com", pathname: "/project/p1" };
const MEDIA_ID = "0f2c7a9e-5b1d-4c8a-9e2f-6a3b7c1d5e9f";
const asbThumbnailUrl = (token) => `https://flow.google.com/asb/${token}`;
// 11-29 real page (flow.google.com): a grid tile is /asb/<token>=s512-rw
// (286×512), the edit view's enlarged image /asb/<token>=s0 (768×1376, the
// original), and the edit view's rail and history thumbnails reuse the
// tile's =s512-rw address. The media-id redirect endpoint answers with the
// site's HTML shell there.
const asbTileUrl = (token) => `${asbThumbnailUrl(token)}=s512-rw`;
const asbOriginalUrl = (token) => `${asbThumbnailUrl(token)}=s0`;
const flowRedirectUrl = (name) => `https://flow.google.com/api/trpc/media.getMediaUrlRedirect?name=${name}`;
const flowFxRedirectUrl = (name) => `https://flow.google.com/fx/api/trpc/media.getMediaUrlRedirect?name=${name}`;
const messagesOf = (harness, type) => harness.sentMessages.filter((entry) => entry.message?.type === type);

const visibleRect = (width = 800, height = 600) => ({
  x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height,
});

/** A new-page grid tile: the exact outer path observed on the real page. */
function newGridTileImage(overrides = {}) {
  return new FakeProviderImage({
    src: asbTileUrl("ANqvLO-token-1"),
    alt: "显示用户图片的图块",
    attrs: { "data-media-id": MEDIA_ID, draggable: "true" },
    naturalWidth: 286,
    naturalHeight: 512,
    rect: visibleRect(286, 512),
    ...overrides,
  });
}

/** Mount an img in the real new-page chain and register it with the page. */
function mountGridTile(harness, img) {
  const imageTileInner = harness.document.createElement("div");
  imageTileInner.appendChild(img);
  const imageTile = harness.document.createElement("flow-image-tile");
  imageTile.appendChild(imageTileInner);
  const tileInner = harness.document.createElement("div");
  tileInner.appendChild(imageTile);
  const tileContainer = harness.document.createElement("flow-tile-container");
  tileContainer.appendChild(tileInner);
  const grid = harness.document.createElement("flow-grid-tile-container");
  grid.appendChild(tileContainer);
  harness.document.body.appendChild(grid);
  harness.document.images.push(img);
  return grid;
}

/**
 * A media-id tile that is not rendered by flow-image-tile. No such tile was
 * seen on the real page; it stands for whatever else (a video) Flow renders,
 * which keeps the probe that tells an image from a video.
 */
function mountOtherMediaTile(harness, img) {
  const inner = harness.document.createElement("div");
  inner.appendChild(img);
  const tileContainer = harness.document.createElement("flow-tile-container");
  tileContainer.appendChild(inner);
  harness.document.body.appendChild(tileContainer);
  harness.document.images.push(img);
  return tileContainer;
}

/** A new-page failure tile: a sibling tile component holding error text. */
function mountFailureTile(harness, grid, text) {
  const imageTile = harness.document.createElement("flow-image-tile");
  const tileText = harness.document.createElement("div");
  tileText.appendChild(textNode(text));
  imageTile.appendChild(tileText);
  const tileContainer = harness.document.createElement("flow-tile-container");
  tileContainer.appendChild(imageTile);
  grid.appendChild(tileContainer);
  return tileContainer;
}

const runScan = async (harness) => {
  harness.runScheduledScan();
  await harness.flush();
};

test("new-page image tiles are captured as the =s0 original of their /asb/ token, without a probe", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const tile = mountGridTile(harness, newGridTileImage());
  await harness.flush();
  await runScan(harness);

  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0, "the dead redirect endpoint is not probed");
  const ingest = messagesOf(harness, "mosa.ingest")[0];
  assert.ok(ingest, "the tile is archived");
  assert.equal(ingest.message.payload.provider, "flow");
  assert.equal(ingest.message.payload.imageUrl, asbOriginalUrl("ANqvLO-token-1"), "the original, not the 512px tile");
  assert.equal(ingest.message.payload.localMediaIdentity, asbOriginalUrl("ANqvLO-token-1"));
  assert.equal(ingest.message.payload.width, 0, "the tile's 286×512 is not the original's size");
  assert.equal(ingest.message.payload.height, 0);
  assert.equal(ingest.message.payload.promptStatus, "not-available", "a tile without cards has no Prompt");
  assert.equal(ingest.message.payload.prompt, undefined, "the Prompt stays empty instead of guessing");

  assert.deepEqual([...harness.state.seen], [`flow-media:${MEDIA_ID}`], "the dedupe key stays flow-media:<id>");
  assert.equal(harness.state.seen.has(tile.src), false, "the thumbnail URL is not a seen key");
});

test("a media-id tile outside flow-image-tile is still probed through the redirect endpoint", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  mountOtherMediaTile(harness, newGridTileImage());
  await harness.flush();
  await runScan(harness);

  const probe = messagesOf(harness, "mosa.probeFlowMedia")[0];
  assert.equal(probe?.message?.url, flowFxRedirectUrl(MEDIA_ID), "the probe tells an image from a video");
  assert.equal(messagesOf(harness, "mosa.ingest")[0]?.message?.payload?.imageUrl, flowFxRedirectUrl(MEDIA_ID));
});

test("new-page tiles without a canonical data-media-id are never captured", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const invalidIds = ["../x", "", "abc123?extra", "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz"];
  for (const [index, mediaId] of invalidIds.entries()) {
    mountGridTile(harness, newGridTileImage({
      src: asbThumbnailUrl(`token-${index}`),
      attrs: { "data-media-id": mediaId },
    }));
  }
  await harness.flush();
  await runScan(harness);

  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0, "no invalid id is probed");
  assert.equal(messagesOf(harness, "mosa.ingest").length, 0, "no invalid id is captured");
  assert.equal(harness.state.seen.size, 0, "invalid tiles leave no seen key");
});

test("valid ids on non-/asb/ sources are never captured", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  mountGridTile(harness, newGridTileImage({ src: "https://cdn.example.com/asb/token-1" }));
  mountGridTile(harness, newGridTileImage({ src: "https://flow.google.com/other/token-2.png" }));
  await harness.flush();
  await runScan(harness);

  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0, "a foreign-host /asb/ twin is not probed");
  assert.equal(messagesOf(harness, "mosa.ingest").length, 0, "a same-origin non-/asb/ path is not captured");
  assert.equal(harness.state.seen.size, 0);
});

test("old redirect-src tiles keep their exact probe and capture URL", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const tile = new FakeProviderImage({
    src: flowRedirectUrl("legacy-media-1"),
    naturalWidth: 200,
    naturalHeight: 200,
    rect: visibleRect(200, 200),
  });
  harness.document.body.appendChild(tile);
  harness.document.images.push(tile);
  await harness.flush();
  await runScan(harness);

  const probe = messagesOf(harness, "mosa.probeFlowMedia")[0];
  assert.ok(probe, "the legacy tile is still scanned");
  assert.equal(probe.message.url, flowRedirectUrl("legacy-media-1"), "the old rule is untouched");
  assert.equal(messagesOf(harness, "mosa.ingest")[0]?.message?.payload?.imageUrl, flowRedirectUrl("legacy-media-1"));
  assert.deepEqual([...harness.state.seen], ["flow-media:legacy-media-1"]);
});

test("the user-visible failure copy never becomes the Prompt", async () => {
  const failureText = "失败 我们发现了一些异常活动。请注意，修改页面的浏览器扩展程序可能会导致问题。如需了解详情，请访问 。 本次生成不计费。";

  // (a) The exact screenshot copy on a plain sibling card is dropped by text.
  const exact = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const exactGrid = mountGridTile(exact, newGridTileImage());
  const exactCard = exact.document.createElement("div");
  exactCard.appendChild(textNode(failureText));
  exactGrid.appendChild(exactCard);
  await exact.flush();
  await runScan(exact);
  const exactPayload = messagesOf(exact, "mosa.ingest")[0]?.message?.payload;
  assert.ok(exactPayload, "the image itself is still captured");
  assert.equal(exactPayload.prompt, undefined, "the failure copy is never attached as the Prompt");
  assert.equal(exactPayload.promptStatus, "not-available");

  // (b) The failure word followed by whitespace is dropped even without the
  // two hint sentences.
  const prefix = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const prefixGrid = mountGridTile(prefix, newGridTileImage());
  const prefixCard = prefix.document.createElement("div");
  prefixCard.appendChild(textNode("失败 请稍后再试。"));
  prefixGrid.appendChild(prefixCard);
  await runScan(prefix);
  const prefixPayload = messagesOf(prefix, "mosa.ingest")[0]?.message?.payload;
  assert.ok(prefixPayload, "the image itself is still captured");
  assert.equal(prefixPayload.prompt, undefined);

  // (b2) A user's own prompt that merely starts with 失败 is still the Prompt.
  const userPrompt = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const userGrid = mountGridTile(userPrompt, newGridTileImage());
  const userCard = userPrompt.document.createElement("div");
  userCard.appendChild(textNode("失败的蛋糕，暖色调"));
  userGrid.appendChild(userCard);
  await runScan(userPrompt);
  const userPayload = messagesOf(userPrompt, "mosa.ingest")[0]?.message?.payload;
  assert.ok(userPayload, "the image itself is still captured");
  assert.equal(userPayload.prompt, "失败的蛋糕，暖色调", "a prompt that only starts with 失败 is not a failure notice");

  // (c) A tile component holding prose is dropped by structure, not by text.
  const structural = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const structuralGrid = mountGridTile(structural, newGridTileImage());
  mountFailureTile(structural, structuralGrid, "普通文字，不是失败文案");
  await runScan(structural);
  const structuralPayload = messagesOf(structural, "mosa.ingest")[0]?.message?.payload;
  assert.ok(structuralPayload, "the image itself is still captured");
  assert.equal(structuralPayload.prompt, undefined, "tile components are never Prompt cards");
  assert.equal(structuralPayload.promptStatus, "not-available");
});

test("a plain non-tile text card beside the tile still becomes the Prompt", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const grid = mountGridTile(harness, newGridTileImage());
  const card = harness.document.createElement("div");
  card.appendChild(textNode("A cabin in the woods"));
  grid.appendChild(card);
  await harness.flush();
  await runScan(harness);

  const payload = messagesOf(harness, "mosa.ingest")[0]?.message?.payload;
  assert.ok(payload, "the tile is captured");
  assert.equal(payload.prompt, "A cabin in the woods", "the old one-card association is preserved");
  assert.equal(payload.promptStatus, "provider-visible-prompt");
  assert.equal(payload.promptSource, "flow-visible-prompt");
});

test("the same media id as /asb/ and as a redirect URL is captured once", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const tile = mountGridTile(harness, newGridTileImage());
  await harness.flush();
  await runScan(harness);
  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0);
  assert.equal(messagesOf(harness, "mosa.ingest").length, 1);

  // Flow rerenders the same generation with the redirect-src markup.
  tile.src = flowRedirectUrl(MEDIA_ID);
  tile.currentSrc = flowRedirectUrl(MEDIA_ID);
  tile.setAttribute("src", flowRedirectUrl(MEDIA_ID));
  await runScan(harness);

  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0, "the redirect markup is not probed for a captured id");
  assert.equal(messagesOf(harness, "mosa.ingest").length, 1, "the media is not captured twice");
  assert.deepEqual([...harness.state.seen], [`flow-media:${MEDIA_ID}`]);
});

// ---- Manual save (right-click) on the new grid: issue #363 ----
// The context menu hands over the rendered src, which on the new page is a
// same-origin /asb/… address. Whatever rendition was clicked, a manual save
// archives the =s0 original of its token.

const manualSave = (harness, imageUrl) => harness.dispatchRuntimeMessage({
  type: "mosa.capture.saveImageWithPrompt",
  imageUrl,
});

test("manual save of a grid tile archives the =s0 original of its token", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: false, ...FLOW });
  const tile = newGridTileImage();
  mountGridTile(harness, tile);
  await harness.flush();

  const response = await manualSave(harness, tile.src);
  assert.equal(response?.ok, true, "the save is accepted");
  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0, "no media-id lookup");
  const payload = messagesOf(harness, "mosa.ingest")[0]?.message?.payload;
  assert.ok(payload, "the tile is archived");
  assert.equal(payload.captureMode, "manual");
  assert.equal(payload.mediaKind, "image");
  assert.equal(payload.imageUrl, asbOriginalUrl("ANqvLO-token-1"), "the archived bytes are the original, not the thumbnail");
  assert.equal(payload.localMediaIdentity, asbOriginalUrl("ANqvLO-token-1"), "the identity matches automatic capture");
});

test("manual save of a grid tile keeps its visible Prompt card", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: false, ...FLOW });
  const tile = newGridTileImage();
  const grid = mountGridTile(harness, tile);
  const card = harness.document.createElement("div");
  card.appendChild(textNode("A cabin in the woods"));
  grid.appendChild(card);
  await harness.flush();

  await manualSave(harness, tile.src);
  const payload = messagesOf(harness, "mosa.ingest")[0]?.message?.payload;
  assert.equal(payload?.prompt, "A cabin in the woods");
  assert.equal(payload?.promptSource, "flow-visible-prompt");
});

test("manual save of a media-id tile outside flow-image-tile archives the video it stands for", async () => {
  const videoUrl = "https://flow-content.google/video/generated-1.mp4";
  const harness = await createProviderSitesHarness({
    autoCapture: false,
    ...FLOW,
    probeFlowMedia: { ok: true, result: { mediaKind: "video", mediaUrl: videoUrl, mimeType: "video/mp4" } },
  });
  const tile = newGridTileImage();
  mountOtherMediaTile(harness, tile);
  await harness.flush();

  const response = await manualSave(harness, tile.src);
  assert.equal(response?.ok, true);
  const payload = messagesOf(harness, "mosa.ingest")[0]?.message?.payload;
  assert.equal(payload?.mediaKind, "video");
  assert.equal(payload?.mediaUrl, videoUrl);
  assert.equal(payload?.captureMode, "manual");
  assert.equal(payload?.imageUrl, undefined, "the poster thumbnail is not archived as an image");
});

test("manual save of a probed tile whose original cannot be reached saves nothing", async () => {
  const harness = await createProviderSitesHarness({
    autoCapture: false,
    ...FLOW,
    probeFlowMedia: { ok: false, error: "Flow media probe failed (503)" },
  });
  const tile = newGridTileImage();
  mountOtherMediaTile(harness, tile);
  await harness.flush();

  const response = await manualSave(harness, tile.src);
  assert.equal(response?.ok, false);
  assert.equal(response?.error, "无法保存：未获取到原图，请稍后重试");
  assert.equal(messagesOf(harness, "mosa.ingest").length, 0, "the thumbnail never stands in for the original");
});

test("manual save of the edit view's enlarged image archives its =s0 original", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: false, ...FLOW });
  const previewUrl = asbOriginalUrl("ANqvLO-token-preview");
  const preview = new FakeProviderImage({
    src: previewUrl,
    naturalWidth: 768,
    naturalHeight: 1376,
    rect: visibleRect(305, 546),
  });
  harness.document.body.appendChild(preview);
  harness.document.images.push(preview);
  await harness.flush();

  const response = await manualSave(harness, previewUrl);
  assert.equal(response?.ok, true);
  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0, "there is no media id to look up");
  const payload = messagesOf(harness, "mosa.ingest")[0]?.message?.payload;
  assert.equal(payload?.imageUrl, previewUrl);
  assert.equal(payload?.localMediaIdentity, previewUrl);
  assert.equal(payload?.captureMode, "manual");
});

test("manual save of an edit-view rail or history thumbnail archives the =s0 original, prompted from the enlarged image", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: false, ...FLOW });
  const token = "ANqvLO-token-edit";
  // The rail thumbnail: the 512px rendition shown at 25px, no media id.
  const rail = new FakeProviderImage({ src: asbTileUrl(token), naturalWidth: 286, naturalHeight: 512, rect: visibleRect(25, 25) });
  // The enlarged image of the same token.
  const enlarged = new FakeProviderImage({ src: asbOriginalUrl(token), naturalWidth: 768, naturalHeight: 1376, rect: visibleRect(305, 546) });
  // The history thumbnail: the same 512px rendition shown at 108px.
  const history = new FakeProviderImage({ src: asbTileUrl(token), naturalWidth: 286, naturalHeight: 512, rect: visibleRect(108, 193) });
  for (const img of [rail, enlarged, history]) {
    harness.document.body.appendChild(img);
    harness.document.images.push(img);
  }
  await harness.flush();

  const response = await manualSave(harness, asbTileUrl(token));
  assert.equal(response?.ok, true, "a thumbnail of a generated image is saved, not refused");
  const payload = messagesOf(harness, "mosa.ingest")[0]?.message?.payload;
  assert.equal(payload?.imageUrl, asbOriginalUrl(token), "the original, not the 512px rendition");
  assert.equal(payload?.width, 0, "the size comes from the downloaded original");
  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0);
});

test("manual save refuses /asb/ addresses that are icons, off-origin, malformed, or not on the page", async () => {
  const rejection = "无法保存：请在支持的网站上选择生成的图片";
  const harness = await createProviderSitesHarness({ autoCapture: false, ...FLOW });
  // An /asb/ image below the 128px edge (an icon or avatar).
  const icon = new FakeProviderImage({ src: asbTileUrl("token-icon"), naturalWidth: 96, naturalHeight: 96, rect: visibleRect(32, 32) });
  // A foreign host that merely copies the path shape.
  const foreign = new FakeProviderImage({ src: "https://cdn.example.com/asb/token-foreign=s0", naturalWidth: 2048, naturalHeight: 2048, rect: visibleRect() });
  // A same-origin /asb/ path that is not a single token.
  const nested = new FakeProviderImage({ src: "https://flow.google.com/asb/token-a/token-b=s0", naturalWidth: 2048, naturalHeight: 2048, rect: visibleRect() });
  for (const img of [icon, foreign, nested]) {
    harness.document.body.appendChild(img);
    harness.document.images.push(img);
  }
  await harness.flush();

  for (const imageUrl of [icon.src, foreign.src, nested.src, asbOriginalUrl("token-not-rendered"), "https://flow.google.com/asb/"]) {
    const response = await manualSave(harness, imageUrl);
    assert.equal(response?.ok, false, imageUrl);
    assert.equal(response?.error, rejection, imageUrl);
  }
  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0);
  assert.equal(messagesOf(harness, "mosa.ingest").length, 0);
});

test("automatic capture still ignores an enlarged /asb/ preview without a media id", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const grid = mountGridTile(harness, newGridTileImage());
  const preview = new FakeProviderImage({
    src: `${asbThumbnailUrl("ANqvLO-token-preview")}=s0`,
    naturalWidth: 1478,
    naturalHeight: 3200,
    rect: visibleRect(370, 800),
  });
  grid.appendChild(preview);
  harness.document.images.push(preview);
  const card = harness.document.createElement("div");
  card.appendChild(textNode("A cabin in the woods"));
  grid.appendChild(card);
  await harness.flush();
  await runScan(harness);

  const ingests = messagesOf(harness, "mosa.ingest");
  assert.equal(ingests.length, 1, "only the tile is captured; its preview would store the same image twice");
  assert.equal(ingests[0].message.payload.imageUrl, asbOriginalUrl("ANqvLO-token-1"));
});

// 2026-12-08 real project page (flow.google.com/project/<uuid>): a batch row
// is div.batch-container > [div.batch-tiles-section (the tiles),
// flow-batch-info]. flow-batch-info holds flow-expandable-prompt >
// div.expandable-prompt-container (the Prompt, 22k–24k characters there),
// then div.batch-toolbar (buttons), a chip, and div.below-toolbar >
// div.metadata > div.metadata-row (model, date, a glyph, the aspect ratio).
function mountBatch(harness, img, { promptChildren = [], promptElements = 1 } = {}) {
  const doc = harness.document;
  const element = (tag, className, children = []) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    for (const child of children) node.appendChild(child);
    return node;
  };
  const grid = element("flow-grid-tile-container", "", [element("flow-tile-container", "", [element("div", "", [
    element("flow-image-tile", "", [element("div", "", [img])]),
  ])])]);
  doc.images.push(img);
  const tiles = element("div", "batch-tiles-section", [grid]);
  const info = element("flow-batch-info");
  for (let index = 0; index < promptElements; index += 1) {
    info.appendChild(element("flow-expandable-prompt", "", [
      element("div", "expandable-prompt-container", index === 0 ? promptChildren : [textNode("Another batch prompt")]),
    ]));
  }
  const reuse = element("button", "", [textNode("Reuse prompt")]);
  const more = element("button", "", [element("mat-icon", "", [textNode("more_vert")])]);
  info.appendChild(element("div", "batch-toolbar", [reuse, more]));
  info.appendChild(element("div", "chip", [textNode("Image")]));
  const icon = element("mat-icon", "", [textNode("crop_9_16")]);
  info.appendChild(element("div", "below-toolbar", [element("div", "metadata", [element("div", "metadata-row", [
    element("span", "", [textNode("Nano Banana Pro")]),
    element("span", "", [textNode("Dec 8, 2026 4:12 PM")]),
    icon,
    element("span", "", [textNode("9:16")]),
  ])])]));
  const row = element("div", "batch-container", [tiles, info]);
  doc.body.appendChild(row);
  return row;
}

const paragraph = (harness, text) => {
  const node = harness.document.createElement("p");
  node.appendChild(textNode(text));
  return node;
};

const capturedPayload = async (harness) => {
  await harness.flush();
  await runScan(harness);
  return messagesOf(harness, "mosa.ingest")[0]?.message?.payload;
};

test("a batch card yields only its Prompt element, not the toolbar, chip or metadata row", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  mountBatch(harness, newGridTileImage(), { promptChildren: [textNode("A cabin in the woods")] });
  const payload = await capturedPayload(harness);
  assert.ok(payload, "the tile is captured");
  assert.equal(payload.prompt, "A cabin in the woods");
  assert.equal(payload.promptStatus, "provider-visible-prompt");
  assert.equal(payload.promptSource, "flow-visible-prompt");
});

test("a 24k-character Prompt in a batch card is captured whole", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const sections = Array.from({ length: 16 }, (_, index) => `Section ${index}: ${"detail ".repeat(215).trim()}`);
  mountBatch(harness, newGridTileImage(), { promptChildren: sections.map((text) => paragraph(harness, text)) });
  const payload = await capturedPayload(harness);
  const expected = sections.join(" ");
  assert.ok(expected.length > 24_000, "the fixture is longer than the old 20k bound");
  assert.equal(payload?.prompt, expected);
});

test("a Prompt element that cannot be read to the end is left out rather than cut", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  const parts = Array.from({ length: 2_100 }, (_, index) => paragraph(harness, `line ${index}`));
  mountBatch(harness, newGridTileImage(), { promptChildren: parts });
  const payload = await capturedPayload(harness);
  assert.ok(payload, "the tile itself is still captured");
  assert.equal(payload.prompt, undefined, "a partial Prompt is never recorded");
  assert.equal(payload.promptStatus, "not-available");
});

test("an empty Prompt element does not fall back to the card's metadata row", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  mountBatch(harness, newGridTileImage(), { promptChildren: [] });
  const payload = await capturedPayload(harness);
  assert.ok(payload, "the tile itself is still captured");
  assert.equal(payload.prompt, undefined, "model, date and aspect ratio are never the Prompt");
  assert.equal(payload.promptStatus, "not-available");
});

test("a card holding two Prompt elements yields no Prompt", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: true, ...FLOW });
  mountBatch(harness, newGridTileImage(), { promptChildren: [textNode("A cabin in the woods")], promptElements: 2 });
  const payload = await capturedPayload(harness);
  assert.ok(payload, "the tile itself is still captured");
  assert.equal(payload.prompt, undefined, "two batches in one card are never guessed between");
});

// 2026-12-09 real editor page (flow.google.com/project/<uuid>/edit/<uuid>):
// the picture is painted on a Konva canvas under the segment overlay, so the
// page holds no <img> for it and Chrome offers no image menu there. The
// history panel holds one flow-editor-history-step-image per step:
// div.history-step > [flow-tile-container(.selected) > div.container >
// flow-image-tile > div.container > img(data-media-id, /asb/<token>=s512-rw),
// flow-expandable-prompt > div.expandable-prompt-container > div.prompt-text >
// span.text-part]. The address's last id is not the image's media id.
const FLOW_EDITOR = { host: "flow.google.com", pathname: "/project/p1/edit/e1" };

function mountEditorHistory(harness, steps) {
  const doc = harness.document;
  const element = (tag, className, children = []) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    for (const child of children) node.appendChild(child);
    return node;
  };
  const panel = element("flow-editor-history-panel");
  for (const { token, mediaId, selected, prompt } of steps) {
    const img = new FakeProviderImage({
      src: asbTileUrl(token),
      attrs: { "data-media-id": mediaId, draggable: "false" },
      naturalWidth: 286,
      naturalHeight: 512,
      rect: visibleRect(108, 192),
    });
    doc.images.push(img);
    const tile = element("flow-tile-container", selected ? "selected" : "", [element("div", "container", [
      element("flow-image-tile", "", [element("div", "container", [img])]),
    ])]);
    const promptCard = element("flow-expandable-prompt", "expandable-prompt", [
      element("div", "expandable-prompt-container", [element("div", "prompt-text", [element("span", "text-part", [textNode(prompt)])])]),
    ]);
    panel.appendChild(element("flow-editor-history-step-image", "", [element("div", "history-step", [tile, promptCard])]));
  }
  const stage = element("flow-image-stage-editor", "image-editor", [element("div", "stage-container", [element("canvas")])]);
  doc.body.appendChild(element("flow-editor-page", "", [stage, panel]));
}

const editorSave = (harness) => harness.dispatchRuntimeMessage({ type: "mosa.capture.saveFlowEditorImage" });
const OTHER_MEDIA_ID = "7d4e1c2b-9a8f-4e6d-b5c3-2f1a0e9d8c7b";

test("the editor page's menu saves the selected history step as its =s0 original, with that step's Prompt", async () => {
  const harness = await createProviderSitesHarness({ autoCapture: false, ...FLOW_EDITOR });
  mountEditorHistory(harness, [
    { token: "ANqvLO-token-step1", mediaId: MEDIA_ID, selected: false, prompt: "The first step" },
    { token: "ANqvLO-token-step2", mediaId: OTHER_MEDIA_ID, selected: true, prompt: "The step on the stage" },
  ]);
  await harness.flush();

  const response = await editorSave(harness);
  assert.equal(response?.ok, true);
  assert.equal(messagesOf(harness, "mosa.probeFlowMedia").length, 0, "an image tile needs no probe");
  const ingests = messagesOf(harness, "mosa.ingest");
  assert.equal(ingests.length, 1);
  const payload = ingests[0].message.payload;
  assert.equal(payload.imageUrl, asbOriginalUrl("ANqvLO-token-step2"), "the selected step's original, not the 512px rendition");
  assert.equal(payload.captureMode, "manual");
  assert.equal(payload.prompt, "The step on the stage");
  assert.equal(payload.promptSource, "flow-visible-prompt");
});

test("the editor page's menu takes a lone unselected step, and refuses rather than guess or act off the editor", async () => {
  const rejection = "无法保存：未找到当前显示的图片";

  const lone = await createProviderSitesHarness({ autoCapture: false, ...FLOW_EDITOR });
  mountEditorHistory(lone, [{ token: "ANqvLO-token-lone", mediaId: MEDIA_ID, selected: false, prompt: "Only step" }]);
  await lone.flush();
  assert.equal((await editorSave(lone))?.ok, true);
  assert.equal(messagesOf(lone, "mosa.ingest")[0]?.message?.payload?.imageUrl, asbOriginalUrl("ANqvLO-token-lone"));

  const unmarked = await createProviderSitesHarness({ autoCapture: false, ...FLOW_EDITOR });
  mountEditorHistory(unmarked, [
    { token: "ANqvLO-token-a", mediaId: MEDIA_ID, selected: false, prompt: "A" },
    { token: "ANqvLO-token-b", mediaId: OTHER_MEDIA_ID, selected: false, prompt: "B" },
  ]);
  await unmarked.flush();
  const unmarkedResponse = await editorSave(unmarked);
  assert.equal(unmarkedResponse?.ok, false, "two steps and none selected: the shown picture is not known");
  assert.equal(unmarkedResponse?.error, rejection);
  assert.equal(messagesOf(unmarked, "mosa.ingest").length, 0);

  const projectPage = await createProviderSitesHarness({ autoCapture: false, ...FLOW });
  mountEditorHistory(projectPage, [{ token: "ANqvLO-token-p", mediaId: MEDIA_ID, selected: true, prompt: "P" }]);
  await projectPage.flush();
  const projectResponse = await editorSave(projectPage);
  assert.equal(projectResponse?.ok, false, "only the editor page answers the editor item");
  assert.equal(projectResponse?.error, rejection);
  assert.equal(messagesOf(projectPage, "mosa.ingest").length, 0);
});
