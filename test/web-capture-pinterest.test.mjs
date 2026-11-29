// 2026-11-28: saving images from Pinterest's website by hand. The extension
// adds a manual right-click save on Pinterest pages (never automatic), fetches
// the /originals/ file from i.pinimg.com, and GravityPort files it as a
// web-pinterest asset that is not treated as an AI generation.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import sharp from "sharp";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { ingestWebCapture } from "../lib/web-capture-ingest.js";
import { generationSessionKey } from "../lib/generation-session.mjs";
import { sourceSearchDisplayName } from "../lib/asset-search-scope.mjs";
import { inferDigitalSourceType } from "../lib/c2pa-export.mjs";
import { WEB_CAPTURE_RUNTIME_FILES } from "../scripts/web-capture-runtime-files.mjs";
import { createBackgroundHarness, senderFor, CHATGPT_TAB_URL } from "./helpers/background-harness.mjs";

const extensionRoot = new URL("../extensions/chatgpt-web-capture/", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("manifest.json", extensionRoot), "utf8"));
const providerPolicySource = await readFile(new URL("provider-policy.js", extensionRoot), "utf8");
const providerPinterestSource = await readFile(new URL("provider-pinterest.js", extensionRoot), "utf8");

const HASH = "0123456789abcdef0123456789abcdef";
const THUMB = `https://i.pinimg.com/236x/01/23/45/${HASH}.jpg`;
const PIN_TAB_URL = "https://www.pinterest.com/pin/987654321/";

function policy() {
  const sandbox = { URL };
  vm.runInNewContext(providerPolicySource, sandbox, { filename: "provider-policy.js" });
  return sandbox.MosaProviderPolicy;
}

test("Pinterest pages (main site and country domains) are recognized; lookalikes and the image CDN are not", () => {
  const { providerForPageUrl, PINTEREST_DOCUMENT_PATTERNS } = policy();
  for (const url of [
    "https://www.pinterest.com/pin/1/", "https://pinterest.com/", "https://jp.pinterest.com/search/pins/?q=a",
    "https://www.pinterest.co.uk/board/x/", "https://www.pinterest.de/", "https://pinterest.com.au/",
  ]) assert.equal(providerForPageUrl(url), "pinterest", url);
  for (const url of [
    "http://www.pinterest.com/", "https://pinterest.com.evil.example/", "https://evilpinterest.com/",
    "https://i.pinimg.com/originals/a.jpg", "https://www.pinterest.xyz/",
  ]) assert.equal(providerForPageUrl(url), "", url);
  assert.ok(PINTEREST_DOCUMENT_PATTERNS.includes("https://*.pinterest.com/*"));
});

test("the manifest injects only the manual-save adapter on Pinterest and asks for the image CDN, not page access beyond it", () => {
  const { PINTEREST_DOCUMENT_PATTERNS } = policy();
  const entries = manifest.content_scripts.filter((entry) => entry.js?.includes("provider-pinterest.js"));
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].js, ["provider-policy.js", "provider-pinterest.js"]);
  assert.deepEqual(entries[0].matches, [...PINTEREST_DOCUMENT_PATTERNS], "manifest and provider-policy list the same domains");
  assert.equal(entries[0].world, undefined, "no MAIN-world hook on Pinterest");
  assert.ok(manifest.host_permissions.includes("https://i.pinimg.com/*"));
  assert.equal(manifest.host_permissions.some((pattern) => /pinterest\./.test(pattern)), false);
  assert.ok(WEB_CAPTURE_RUNTIME_FILES.includes("provider-pinterest.js"), "packaged with the desktop and store builds");
  assert.doesNotMatch(providerPinterestSource, /MutationObserver|setInterval|autoCapture/, "the adapter never captures on its own");
});

test("background: save-image covers Pinterest, save-video does not, and only Pinterest tabs may fetch Pin originals", async () => {
  const harness = await createBackgroundHarness({ appOnline: true });
  await harness.triggerInstalled({ reason: "install" });
  const saveImage = harness.createdContextMenus.find((menu) => menu.id === "mosa-save-image");
  const saveVideo = harness.createdContextMenus.find((menu) => menu.id === "mosa-save-video");
  assert.ok(saveImage.documentUrlPatterns.includes("https://*.pinterest.com/*"));
  assert.ok(saveImage.documentUrlPatterns.includes("https://*.pinterest.co.uk/*"));
  assert.equal(saveVideo.documentUrlPatterns.some((pattern) => /pinterest/.test(pattern)), false);

  harness.fetchHarness.setMediaHandler(() => new Response(new Uint8Array(256), { status: 200, headers: { "content-type": "image/jpeg" } }));
  const allowed = await harness.dispatchMessage({ type: "mosa.fetchPinterestOriginal", imageUrl: THUMB }, senderFor(PIN_TAB_URL));
  assert.equal(allowed.ok, true);
  const refused = await harness.dispatchMessage({ type: "mosa.fetchPinterestOriginal", imageUrl: THUMB }, senderFor(CHATGPT_TAB_URL));
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "GravityPort rejected a message from an unsupported sender.");
});

test("background fetches /originals/ without cookies, tries other extensions, then falls back to /736x/ as a preview", async () => {
  const harness = await createBackgroundHarness();
  const fetched = [];
  harness.fetchHarness.setMediaHandler((url, init) => {
    fetched.push({ url: String(url), credentials: init.credentials });
    const ok = String(url).endsWith(".png") && String(url).includes("/originals/");
    return new Response(ok ? new Uint8Array(512) : "no", { status: ok ? 200 : 403, headers: { "content-type": ok ? "image/png" : "text/plain" } });
  });
  const original = await harness.context.fetchPinterestOriginal(THUMB);
  assert.deepEqual(fetched.map((entry) => entry.url), [
    `https://i.pinimg.com/originals/01/23/45/${HASH}.jpg`,
    `https://i.pinimg.com/originals/01/23/45/${HASH}.png`,
  ]);
  assert.ok(fetched.every((entry) => entry.credentials === "omit"));
  assert.equal(original.variant, "original");
  assert.equal(original.mimeType, "image/png");

  fetched.length = 0;
  harness.fetchHarness.setMediaHandler((url) => {
    fetched.push({ url: String(url) });
    const ok = String(url).includes("/736x/");
    return new Response(ok ? new Uint8Array(512) : "no", { status: ok ? 200 : 404, headers: { "content-type": ok ? "image/jpeg" : "text/plain" } });
  });
  const fallback = await harness.context.fetchPinterestOriginal(`https://i.pinimg.com/474x/01/23/45/${HASH}.webp`);
  assert.equal(fetched.length, 5, "four original extensions, then the 736x rendition");
  assert.equal(fetched[0].url, `https://i.pinimg.com/originals/01/23/45/${HASH}.webp`);
  assert.equal(fallback.variant, "preview");
  assert.equal(fallback.finalUrl, `https://i.pinimg.com/736x/01/23/45/${HASH}.jpg`);

  for (const bad of [
    "https://evil.example/236x/01/23/45/x.jpg", `http://i.pinimg.com/236x/01/23/45/${HASH}.jpg`,
    `https://i.pinimg.com/236x/${HASH}.jpg`, "https://i.pinimg.com/236x/01/23/45/not-a-hash.jpg",
  ]) {
    await assert.rejects(harness.context.fetchPinterestOriginal(bad), /Unsupported Pinterest image URL|Invalid Pinterest image URL/, bad);
  }
});

// A minimal Pinterest page: one grid image inside a Pin link, right-clicked.
function pinterestPage({ pathname = "/", respond }) {
  const sent = [];
  let messageListener = null;
  const documentListeners = new Map();
  class FakeImage {
    constructor(src, pinHref) {
      this.src = src;
      this.currentSrc = src;
      this.srcset = "";
      this.pinHref = pinHref;
    }
    closest(selector) {
      return selector.includes("/pin/") && this.pinHref ? { getAttribute: () => this.pinHref } : null;
    }
  }
  const image = new FakeImage(THUMB, "/pin/123456789/");
  const toastNode = { style: {}, setAttribute() {}, replaceChildren(node) { this.text = node.text; }, hidden: true };
  const document = {
    images: [image],
    body: { appendChild() {} },
    documentElement: {},
    getElementById: () => toastNode,
    createElement: () => toastNode,
    createTextNode: (text) => ({ text }),
    addEventListener: (type, fn) => {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
  };
  const chrome = {
    runtime: {
      id: "test",
      sendMessage: async (message) => { sent.push(message); return respond(message); },
      onMessage: { addListener: (fn) => { messageListener = fn; } },
    },
  };
  const sandbox = {
    URL, Date, Promise, chrome, document,
    location: { href: `https://www.pinterest.com${pathname}`, origin: "https://www.pinterest.com", pathname },
    HTMLImageElement: FakeImage,
    setTimeout, clearTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(providerPolicySource, sandbox, { filename: "provider-policy.js" });
  vm.runInContext(providerPinterestSource, sandbox, { filename: "provider-pinterest.js" });
  return {
    sent,
    toast: () => toastNode.text,
    rightClick: () => { for (const fn of documentListeners.get("contextmenu") || []) fn({ target: image }); },
    save: (imageUrl) => new Promise((resolve) => {
      messageListener({ type: "mosa.capture.saveImageWithPrompt", imageUrl }, {}, resolve);
    }),
  };
}

test("right-click save on a board grid sends the original with the Pin page as source, no prompt, no generation", async () => {
  const page = pinterestPage({
    respond: (message) => (message.type === "mosa.fetchPinterestOriginal"
      ? { ok: true, imageBase64: "AAAA", mimeType: "image/png", finalUrl: `https://i.pinimg.com/originals/01/23/45/${HASH}.png`, variant: "original" }
      : { ok: true, result: { status: "imported" } }),
  });
  page.rightClick();
  const response = await page.save(THUMB);
  assert.equal(response.ok, true);
  assert.equal(page.toast(), "已保存到 GravityPort");
  const ingest = page.sent.find((message) => message.type === "mosa.ingest");
  assert.equal(ingest.payload.provider, "pinterest");
  assert.equal(ingest.payload.captureMode, "manual");
  assert.equal(ingest.payload.pageUrl, "https://www.pinterest.com/pin/123456789/");
  assert.equal(ingest.payload.providerAssetId, HASH);
  assert.equal(ingest.payload.mediaVariant, "original");
  assert.equal(ingest.payload.promptStatus, "not-available");
  assert.equal(ingest.payload.prompt, undefined);
  assert.equal(ingest.payload.sourceMediaUrl, THUMB);
});

test("a non-Pin image or a failed original download shows a reason and sends nothing", async () => {
  const page = pinterestPage({ pathname: "/pin/55/", respond: (message) => (message.type === "mosa.fetchPinterestOriginal" ? { ok: false, error: "Pinterest original download failed (403)" } : { ok: true }) });
  const notPin = await page.save("https://s.pinimg.com/images/logo.png");
  assert.equal(notPin.ok, false);
  assert.equal(page.toast(), "无法保存：请在 Pin 的图片上右键");
  const failed = await page.save(THUMB);
  assert.equal(failed.ok, false);
  assert.equal(page.toast(), "无法保存：未获取到这张图的原图，请稍后重试");
  assert.equal(page.sent.some((message) => message.type === "mosa.ingest"), false);
});

async function noiseImage(seed, width = 640, height = 900) {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * (31 + seed) + (i % 249)) & 255;
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 88 }).toBuffer();
}

test("GravityPort files a Pinterest save as web-pinterest without a generation event or AI-generated label", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-web-pinterest-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const events = [];
  const store = {
    createAsset: async (input) => ({ id: input.assetId, project_id: "default", ...input, source: { ...input.source } }),
    listAssets: async () => [],
    findAssetByContentHash: async () => null,
    recordGenerationEvent: async (input) => { events.push(input); return input; },
  };
  const result = await ingestWebCapture({
    store,
    tempRoot: join(root, "pinterest"),
    input: {
      provider: "pinterest",
      imageBytes: await noiseImage(5),
      mimeType: "image/jpeg",
      providerAssetId: HASH,
      pageUrl: "https://www.pinterest.com/pin/123456789/",
      mediaVariant: "original",
      captureMode: "manual",
      promptStatus: "not-available",
    },
  });
  assert.equal(result.status, "imported");
  assert.equal(result.asset.sourceType, "web-pinterest");
  assert.equal(result.asset.source.provider, "pinterest");
  assert.match(result.asset.assetId, /^web-pinterest-[a-f0-9]{12}$/);
  assert.equal(events.length, 0, "a Pinterest save is not a generation");
  assert.equal(sourceSearchDisplayName("web-pinterest"), "Pinterest");
  assert.equal(generationSessionKey({ source: { type: "web-pinterest", conversation_id: "x" } }), "", "never stacked by session");
  assert.notEqual(inferDigitalSourceType({ asset: { source_type: "web-pinterest" } }),
    inferDigitalSourceType({ asset: { source_type: "web-midjourney" } }), "not labeled as trained algorithmic media");
});
