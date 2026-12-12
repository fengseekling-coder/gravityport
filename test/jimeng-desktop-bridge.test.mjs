import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, watch } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { mp4Bytes } from "./helpers/managed-media.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { ingestWebCapture } from "../lib/web-capture-ingest.js";
import { generationSessionKey } from "../lib/generation-session.mjs";
import { createJimengDesktopBridge, createJimengDesktopScanState, reconcileJimengDesktop } from "../lib/jimeng-desktop-bridge.js";
import { reconcileNow } from "./helpers/reconcile-now.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const ACCOUNT_A = sha256("account-a");
const ACCOUNT_B = sha256("account-b");
const HOUR = 60 * 60 * 1000;

async function noisePng(seed = 0, width = 96, height = 64) {
  const raw = randomBytes(width * height * 3);
  raw[0] = seed & 255;
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** A receipt files key the way the desktop app writes it. */
function creationKey(session, record, item, rendition = "main", provider = "creation") {
  return JSON.stringify([provider, JSON.stringify([session, record, item]), rendition]);
}
function canvasKey(project, resource, rendition = "main") {
  return JSON.stringify(["canvas", JSON.stringify(["resource", project, resource]), rendition]);
}

async function setup(t, prefix = "mosa-jimeng-desktop-") {
  const root = await mkdtemp(join(tmpdir(), prefix));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const libraryDir = join(root, "library");
  await mkdir(libraryDir, { recursive: true });
  const store = createSqliteAssetStore({ projectRoot: root, managerDir: root, libraryDir });
  t.after(() => store.close?.());
  await store.ensureProject("default");
  const registryDir = join(root, "local-outputs");
  const saveRoot = join(root, "Downloads");
  await mkdir(saveRoot, { recursive: true });
  const saveRootReal = await realpath(saveRoot);
  const env = {
    registryDir,
    saveRoot,
    saveRootReal,
    root,
    store,
    libraryDir,
    /** The desktop app's order: the file lands first, the receipt is replaced atomically afterwards. */
    async writeReceipt(document, account = ACCOUNT_A) {
      await mkdir(registryDir, { recursive: true });
      const target = join(registryDir, `${account}.json`);
      const temporary = `${target}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(document), { mode: 0o600 });
      await rename(temporary, target);
      return target;
    },
    receipt(files, extra = {}) {
      return { version: 1, enabled: true, roots: [{ id: "root-1", path: saveRootReal, device: 1, since: 1 }], files, ...extra };
    },
    async saveFile(relativePath, bytes, { ageMs = HOUR } = {}) {
      const path = join(saveRootReal, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      const at = new Date(Date.now() - ageMs);
      await utimes(path, at, at);
      return path;
    },
    entry(path, size, extra = {}) {
      return { path, root: saveRootReal, name: basename(path), size, mtimeMs: Date.now() - HOUR, ...extra };
    },
    /** A saved image with its receipt entry. */
    async image(relativePath, seed, extra = {}) {
      const bytes = await noisePng(seed);
      const path = await env.saveFile(relativePath, bytes);
      return { path, bytes, entry: env.entry(path, bytes.length, extra) };
    },
    bridge(options = {}) {
      const bridge = createJimengDesktopBridge({ store, registryDir, stableWindowMs: 0, debounceMs: 10, pollIntervalMs: 60_000, ...options });
      t.after(() => bridge.stop());
      return bridge;
    },
    async assets() { return store.listAssets({ projectId: "default" }); },
  };
  return env;
}

test("imports an image and a video the receipt names, as jimeng desktop captures without a prompt", async (t) => {
  const env = await setup(t);
  const image = await env.image("即梦/创作/风景/a.png", 1);
  const videoBytes = mp4Bytes(3);
  const videoPath = await env.saveFile("即梦/创作/风景/b.mp4", videoBytes);
  await env.writeReceipt(env.receipt({
    [creationKey("2029", "rec-1", "item-1")]: image.entry,
    [creationKey("2029", "rec-1", "item-2")]: env.entry(videoPath, videoBytes.length),
  }));
  const bridge = env.bridge();
  const status = await bridge.start();
  assert.equal(status.sourceFound, true);
  assert.equal(status.totalImported, 2);
  const assets = await env.assets();
  assert.equal(assets.length, 2);
  const imageAsset = assets.find((asset) => asset.source.provider_asset_id === "item-1");
  const videoAsset = assets.find((asset) => asset.source.provider_asset_id === "item-2");
  assert.equal(imageAsset.source.type, "web-jimeng");
  assert.equal(imageAsset.source.provider, "jimeng");
  assert.equal(imageAsset.source.capture_channel, "jimeng-desktop");
  assert.equal(imageAsset.business_fields.capture_channel, "jimeng-desktop");
  assert.equal(imageAsset.source.conversation_id, "rec-1");
  assert.equal(imageAsset.source.generation_context_id, "rec-1");
  assert.equal(imageAsset.source.generation_session_id, "2029");
  assert.equal(imageAsset.source.prompt_status, "not-available");
  assert.equal(imageAsset.prompt, "");
  assert.equal(imageAsset.source.content_sha256, sha256(image.bytes));
  assert.equal(videoAsset.business_fields.media_kind, "video");
  assert.equal(videoAsset.source.media_kind, "video");
  assert.equal(generationSessionKey(imageAsset), "web-jimeng:2029");
});

test("the file lands before the receipt: nothing is read until the receipt names it, and the receipt is never written", async (t) => {
  const env = await setup(t);
  const image = await env.image("即梦/创作/会话/a.png", 2);
  // Neither the folder nor a receipt exist: the bridge must not create them.
  const bridge = env.bridge();
  const first = await bridge.start();
  assert.equal(first.sourceFound, false);
  assert.equal(first.totalImported, 0);
  assert.equal(existsSync(env.registryDir), false, "the app's own folder is never created");

  const receiptPath = await env.writeReceipt(env.receipt({ [creationKey("7", "rec", "item-a")]: image.entry }));
  const receiptBefore = await readFile(receiptPath);
  const modifiedBefore = (await stat(receiptPath)).mtimeMs;
  await reconcileNow(bridge);
  assert.equal((await env.assets()).length, 1);
  assert.deepEqual(await readFile(receiptPath), receiptBefore);
  assert.equal((await stat(receiptPath)).mtimeMs, modifiedBefore);
});

test("only 64-hex .json receipts count: temporary files, deliveries, hidden and other names are skipped", async (t) => {
  const env = await setup(t);
  const real = await env.image("即梦/创作/s/real.png", 10);
  const decoys = [];
  for (const [index, name] of [`${ACCOUNT_B}.json.${randomUUID()}.tmp`, "deliveries/abc.json", `.${ACCOUNT_B}.json`, "notes.json", `${ACCOUNT_B.toUpperCase()}.json`, `${"a".repeat(63)}.json`].entries()) {
    const decoy = await env.image(`decoy-${index}.png`, 20 + index);
    const target = join(env.registryDir, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(env.receipt({ [creationKey("1", "r", `decoy-${index}`)]: decoy.entry })));
    decoys.push(decoy);
  }
  await env.writeReceipt(env.receipt({ [creationKey("1", "r", "real")]: real.entry }));
  const bridge = env.bridge();
  await bridge.start();
  const assets = await env.assets();
  assert.deepEqual(assets.map((asset) => asset.source.provider_asset_id), ["real"]);
});

test("a receipt version other than 1 stops capture, says so, and recovers when it is readable again", async (t) => {
  const env = await setup(t);
  const image = await env.image("即梦/创作/s/a.png", 30);
  await env.writeReceipt({ ...env.receipt({ [creationKey("1", "r", "i")]: image.entry }), version: 2 });
  const bridge = env.bridge();
  const status = await bridge.start();
  assert.equal(status.unsupportedVersion, true);
  assert.equal(status.totalImported, 0);
  assert.equal(status.lastError, null);
  assert.equal((await env.assets()).length, 0);

  // Unknown extra keys are tolerated once the version is understood again.
  await env.writeReceipt({ ...env.receipt({ [creationKey("1", "r", "i")]: { ...image.entry, futureField: { nested: true } } }), futureTopLevel: [1, 2], backupSetup: "pending" });
  await reconcileNow(bridge);
  assert.equal(bridge.status().unsupportedVersion, false);
  assert.equal((await env.assets()).length, 1);
  // A receipt without a version is not version 1 either.
  const { version: _version, ...unversioned } = env.receipt({});
  await env.writeReceipt(unversioned, ACCOUNT_B);
  await reconcileNow(bridge);
  assert.equal(bridge.status().unsupportedVersion, true);
});

test("removed entries, audio and other non-media files, and manualFiles are never captured", async (t) => {
  const env = await setup(t);
  const removed = await env.image("即梦/创作/s/removed.png", 40);
  const kept = await env.image("即梦/创作/s/kept.png", 41);
  const manual = await env.image("manual/manual.png", 42);
  const audioPath = await env.saveFile("即梦/创作/s/voice.mp3", randomBytes(2048));
  const textPath = await env.saveFile("即梦/创作/s/notes.txt", Buffer.from("hello world"));
  const svgPath = await env.saveFile("即梦/创作/s/vector.svg", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"));
  await env.writeReceipt(env.receipt({
    [creationKey("1", "r", "removed")]: { ...removed.entry, removed: true },
    [creationKey("1", "r", "kept")]: kept.entry,
    [creationKey("1", "r", "audio")]: env.entry(audioPath, 2048),
    [creationKey("1", "r", "text")]: env.entry(textPath, 11),
    [creationKey("1", "r", "svg")]: env.entry(svgPath, 40),
  }, { manualFiles: { [creationKey("1", "r", "manual")]: manual.entry }, exportedFiles: { [creationKey("1", "r", "exported")]: manual.entry } }));
  const bridge = env.bridge();
  await bridge.start();
  assert.deepEqual((await env.assets()).map((asset) => asset.source.provider_asset_id), ["kept"]);
});

test("a size that does not match the receipt waits; once it matches the file is captured", async (t) => {
  const env = await setup(t);
  const bytes = await noisePng(50, 128, 96);
  const path = await env.saveFile("即梦/画布/项目/partial.png", bytes.subarray(0, 40));
  const entry = env.entry(path, bytes.length);
  await env.writeReceipt(env.receipt({ [canvasKey("proj", "res-1")]: entry }));
  const bridge = env.bridge();
  await bridge.start();
  assert.equal((await env.assets()).length, 0, "a half-copied file is never read");
  assert.equal(bridge.status().lastError, null);

  await writeFile(path, bytes);
  const at = new Date(Date.now() - HOUR);
  await utimes(path, at, at);
  await reconcileNow(bridge);
  const assets = await env.assets();
  assert.equal(assets.length, 1);
  assert.equal(assets[0].source.content_sha256, sha256(bytes));
});

test("a receipt entry for a file that is not there yet is retried on the next scan", async (t) => {
  const env = await setup(t);
  const bytes = await noisePng(51);
  const path = join(env.saveRootReal, "即梦", "创作", "s", "later.png");
  await env.writeReceipt(env.receipt({ [creationKey("1", "r", "later")]: env.entry(path, bytes.length) }));
  const bridge = env.bridge();
  await bridge.start();
  assert.equal((await env.assets()).length, 0);
  await env.saveFile("即梦/创作/s/later.png", bytes);
  await reconcileNow(bridge);
  assert.equal((await env.assets()).length, 1);
});

test("a file written inside the stability window waits one window, then is captured", async (t) => {
  const env = await setup(t);
  const bytes = await noisePng(52);
  const path = await env.saveFile("即梦/画布/p/fresh.png", bytes, { ageMs: 0 });
  await env.writeReceipt(env.receipt({ [canvasKey("p", "r-fresh")]: env.entry(path, bytes.length) }));
  let now = Date.now();
  const scanState = createJimengDesktopScanState();
  const run = () => reconcileJimengDesktop({ store: env.store, registryDir: env.registryDir, scanState, stableWindowMs: 2000, nowMs: () => now });
  const first = await run();
  assert.equal(first.imported.length, 0);
  assert.equal(first.deferred, 1);
  now += 1000;
  assert.equal((await run()).imported.length, 0);
  now += 1500;
  const third = await run();
  assert.equal(third.imported.length, 1);
  assert.equal(third.deferred, 0);
});

test("a restart captures nothing twice and does not read the files again", async (t) => {
  const env = await setup(t);
  const one = await env.image("即梦/创作/s/1.png", 60);
  const two = await env.image("即梦/创作/s/2.png", 61);
  await env.writeReceipt(env.receipt({ [creationKey("9", "r", "i1")]: one.entry, [creationKey("9", "r", "i2")]: two.entry }));
  const first = createJimengDesktopBridge({ store: env.store, registryDir: env.registryDir, stableWindowMs: 0 });
  await first.start();
  await first.stop();
  assert.equal((await env.assets()).length, 2);

  let hashed = 0;
  const second = await reconcileJimengDesktop({
    store: env.store,
    registryDir: env.registryDir,
    scanState: createJimengDesktopScanState(),
    stableWindowMs: 0,
    sha256FileImpl: async () => { hashed += 1; return "0".repeat(64); },
  });
  assert.equal(second.imported.length, 0);
  assert.equal(hashed, 0);
  const third = createJimengDesktopBridge({ store: env.store, registryDir: env.registryDir, stableWindowMs: 0 });
  await third.start();
  await third.stop();
  assert.equal((await env.assets()).length, 2);
  const stored = (await env.assets()).find((asset) => asset.source.provider_asset_id === "i1");
  assert.equal(stored.source.capture_occurrences.length, 1, "the same observation is recorded once");
});

test("an unchanged receipt entry is not examined again within one running bridge", async (t) => {
  const env = await setup(t);
  const one = await env.image("即梦/创作/s/1.png", 62);
  await env.writeReceipt(env.receipt({ [creationKey("9", "r", "i1")]: one.entry }));
  const scanState = createJimengDesktopScanState();
  const first = await reconcileJimengDesktop({ store: env.store, registryDir: env.registryDir, scanState, stableWindowMs: 0 });
  assert.equal(first.imported.length, 1);
  await rm(one.path);
  const second = await reconcileJimengDesktop({ store: env.store, registryDir: env.registryDir, scanState, stableWindowMs: 0 });
  assert.equal(second.candidates, 0);
  assert.equal(second.skipped.length, 0);
});

test("the same site id already archived by the extension only gains an occurrence", async (t) => {
  const env = await setup(t);
  const bytes = await noisePng(70, 512, 512);
  const web = await ingestWebCapture({
    store: env.store,
    tempRoot: join(env.libraryDir, ".web-capture-tmp"),
    projectId: "default",
    input: {
      provider: "jimeng",
      imageBase64: (await sharp(randomBytes(512 * 512 * 3), { raw: { width: 512, height: 512, channels: 3 } }).png().toBuffer()).toString("base64"),
      mimeType: "image/png",
      providerAssetId: "item-shared",
      conversationId: "rec-shared",
      generationContextId: "rec-shared",
      pageUrl: "https://jimeng.jianying.com/ai-tool/generate?workspace=555&type=image",
      prompt: "一只在雨中的猫",
      prompt_status: "provider-visible-prompt",
      promptSource: "jimeng-submitted-prompt",
      generationStatus: "completed",
    },
  });
  assert.equal(web.status, "imported");
  const path = await env.saveFile("即梦/创作/555/shared.png", bytes);
  await env.writeReceipt(env.receipt({ [creationKey("555", "rec-shared", "item-shared")]: env.entry(path, bytes.length) }));
  const bridge = env.bridge();
  await bridge.start();
  const assets = await env.assets();
  assert.equal(assets.length, 1, "no second asset");
  const stored = await env.store.getAsset("default", web.asset.id);
  assert.equal(stored.prompt, "一只在雨中的猫");
  assert.equal(stored.source.prompt_status, "provider-visible-prompt");
  const desktop = stored.source.capture_occurrences.filter((entry) => entry.capture_channel === "jimeng-desktop");
  assert.equal(desktop.length, 1);
  assert.equal(desktop[0].conversation_id, "rec-shared");
  assert.equal(bridge.status().totalImported, 0);
});

test("the extension that arrives later fills in the prompt the desktop capture could not carry", async (t) => {
  const env = await setup(t);
  const bytes = await noisePng(71, 512, 512);
  const path = await env.saveFile("即梦/创作/777/first.png", bytes);
  const image = { bytes, path, entry: env.entry(path, bytes.length) };
  await env.writeReceipt(env.receipt({ [creationKey("777", "rec-late", "item-late")]: image.entry }));
  const bridge = env.bridge();
  await bridge.start();
  const [desktop] = await env.assets();
  assert.equal(desktop.prompt, "");
  const upgraded = await ingestWebCapture({
    store: env.store,
    tempRoot: join(env.libraryDir, ".web-capture-tmp"),
    projectId: "default",
    input: {
      provider: "jimeng",
      imageBase64: image.bytes.toString("base64"),
      mimeType: "image/png",
      providerAssetId: "item-late",
      conversationId: "rec-late",
      pageUrl: "https://jimeng.jianying.com/ai-tool/generate?workspace=777&type=image",
      prompt: "海边的灯塔，黄昏",
      prompt_status: "provider-visible-prompt",
      promptSource: "jimeng-submitted-prompt",
      generationStatus: "completed",
    },
  });
  assert.equal(upgraded.status, "skipped");
  assert.equal(upgraded.reason, "already-archived-prompt-upgraded");
  const stored = await env.store.getAsset("default", desktop.id);
  assert.equal(stored.prompt, "海边的灯塔，黄昏");
  assert.equal((await env.assets()).length, 1);
});

test("a deleted capture is not captured again, by id or by bytes", async (t) => {
  const env = await setup(t);
  const image = await env.image("即梦/创作/s/del.png", 80);
  await env.writeReceipt(env.receipt({ [creationKey("3", "r", "del-item")]: image.entry }));
  await env.bridge().start();
  const [asset] = await env.assets();
  await env.store.deleteAsset("default", asset.id);

  // A new bridge run (restart) and a re-saved copy under a new id.
  const copy = await env.image("即梦/创作/s/del-copy.png", 81);
  await writeFile(copy.path, image.bytes);
  const again = await reconcileJimengDesktop({ store: env.store, registryDir: env.registryDir, scanState: createJimengDesktopScanState(), stableWindowMs: 0 });
  assert.equal(again.imported.length, 0);
  assert.equal(again.skipped.some((item) => item.reason === "suppressed-after-delete"), true);
  assert.equal((await env.assets()).length, 0);

  await env.writeReceipt(env.receipt({
    [creationKey("3", "r", "del-item")]: image.entry,
    [creationKey("3", "r", "other-id")]: env.entry(copy.path, image.bytes.length),
  }));
  const third = await reconcileJimengDesktop({ store: env.store, registryDir: env.registryDir, scanState: createJimengDesktopScanState(), stableWindowMs: 0 });
  assert.equal(third.imported.length, 0);
  assert.equal((await env.assets()).length, 0);
});

test("two works of one session stack automatically under the session folder name", async (t) => {
  const env = await setup(t);
  const one = await env.image("即梦/创作/雨夜街头/1.png", 90);
  const two = await env.image("即梦/创作/雨夜街头/2.png", 91);
  const other = await env.image("即梦/创作/别的会话/3.png", 92);
  await env.writeReceipt(env.receipt({
    [creationKey("8001", "rec-a", "i1")]: one.entry,
    [creationKey("8001", "rec-b", "i2")]: two.entry,
    [creationKey("8002", "rec-c", "i3")]: other.entry,
  }));
  await env.bridge().start();
  const stacks = await env.store.listAssetStacks("default");
  const list = stacks.stacks || stacks;
  assert.equal(list.length, 1, "the lone work of another session does not stack");
  assert.equal(list[0].name, "雨夜街头");
  assert.equal(list[0].session_key ?? list[0].sessionKey, "web-jimeng:8001");
});

test("canvas works stack by project and take the project title from the receipt groups", async (t) => {
  const env = await setup(t);
  const one = await env.image("即梦/画布/未命名画布-20261210/a.png", 100);
  const two = await env.image("即梦/画布/未命名画布-20261210/b.png", 101);
  await env.writeReceipt(env.receipt({
    [canvasKey("proj-77", "res-1")]: one.entry,
    [canvasKey("proj-77", "res-2")]: two.entry,
  }, { groups: { [JSON.stringify(["canvas", "root-1", "proj-77"])]: { path: dirname(one.path), title: "春季海报", createdAt: 1, device: 1, inode: 1 } } }));
  await env.bridge().start();
  const assets = await env.assets();
  assert.deepEqual(assets.map((asset) => asset.source.provider_asset_id).sort(), ["canvas:res-1", "canvas:res-2"]);
  assert.equal(assets[0].source.generation_session_id, "canvas:proj-77");
  assert.equal(assets[0].source.conversation_id, null);
  const list = (await env.store.listAssetStacks("default")).stacks;
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "春季海报");
  assert.equal(list[0].session_key ?? list[0].sessionKey, "web-jimeng:canvas:proj-77");
});

test("flat scene folders (motion, marketing) stack by session but carry no folder title", async (t) => {
  const env = await setup(t);
  const one = await env.image("即梦/动效工作室/1.png", 110);
  const two = await env.image("即梦/动效工作室/2.png", 111);
  await env.writeReceipt(env.receipt({
    [creationKey("ws-1", "rec-a", "m1", "main", "motion")]: one.entry,
    [creationKey("ws-1", "rec-b", "m2", "main", "motion")]: two.entry,
  }));
  await env.bridge().start();
  const assets = await env.assets();
  assert.equal(assets.length, 2);
  assert.ok(assets.every((asset) => !asset.source.generation_session_title));
  const list = (await env.store.listAssetStacks("default")).stacks;
  assert.equal(list.length, 1);
});

test("symlinks and paths outside the receipt root are refused", async (t) => {
  const env = await setup(t);
  const outside = join(env.root, "outside");
  await mkdir(outside, { recursive: true });
  const secretBytes = await noisePng(120);
  const secret = join(outside, "secret.png");
  await writeFile(secret, secretBytes);
  const link = join(env.saveRootReal, "即梦", "创作", "s", "link.png");
  await mkdir(dirname(link), { recursive: true });
  await symlink(secret, link);
  const strayBytes = await noisePng(121);
  const stray = join(outside, "stray.png");
  await writeFile(stray, strayBytes);
  const folderLink = join(env.saveRootReal, "即梦", "创作", "dir-link");
  await symlink(outside, folderLink);
  await env.writeReceipt(env.receipt({
    [creationKey("1", "r", "link")]: env.entry(link, secretBytes.length),
    [creationKey("1", "r", "stray")]: env.entry(stray, strayBytes.length),
    [creationKey("1", "r", "via-dir-link")]: env.entry(join(folderLink, "stray.png"), strayBytes.length),
  }));
  const result = await reconcileJimengDesktop({ store: env.store, registryDir: env.registryDir, scanState: createJimengDesktopScanState(), stableWindowMs: 0 });
  assert.equal(result.imported.length, 0);
  assert.deepEqual(result.skipped.map((item) => item.reason).sort(), ["out-of-root", "out-of-root", "symlink-rejected"]);
  assert.equal((await env.assets()).length, 0);
});

test("an entry whose root the receipt does not declare is refused; a group-bound folder is a declared root", async (t) => {
  const env = await setup(t);
  const outside = await realpath(await (async () => { const dir = join(env.root, "elsewhere"); await mkdir(dir, { recursive: true }); return dir; })());
  const strayBytes = await noisePng(130);
  const stray = join(outside, "stray.png");
  await writeFile(stray, strayBytes);
  const boundDir = join(env.root, "bound");
  await mkdir(boundDir, { recursive: true });
  const boundReal = await realpath(boundDir);
  const boundBytes = await noisePng(131);
  const bound = join(boundReal, "bound.png");
  await writeFile(bound, boundBytes);
  const old = new Date(Date.now() - HOUR);
  await utimes(stray, old, old);
  await utimes(bound, old, old);
  await env.writeReceipt(env.receipt({
    // The entry names its own root around the file, but no receipt root or
    // group binding declares that folder.
    [creationKey("1", "r", "stray")]: { ...env.entry(stray, strayBytes.length), root: outside },
    [creationKey("2", "r2", "bound")]: { ...env.entry(bound, boundBytes.length), root: boundReal },
  }, { groupBindings: { [JSON.stringify(["creation", "2"])]: { path: boundReal } } }));
  const result = await reconcileJimengDesktop({ store: env.store, registryDir: env.registryDir, scanState: createJimengDesktopScanState(), stableWindowMs: 0 });
  assert.equal(result.imported.length, 1);
  assert.deepEqual(result.skipped.map((item) => item.reason), ["undeclared-root"]);
  const assets = await env.assets();
  assert.equal(assets.length, 1);
  assert.equal(assets[0].source.provider_asset_id, "bound");
});

test("an entry whose key has the wrong shape is still captured by content, without an id", async (t) => {
  const env = await setup(t);
  const image = await env.image("即梦/创作/s/odd.png", 130);
  const twin = await env.image("即梦/创作/s/odd-copy.png", 131);
  await writeFile(twin.path, image.bytes);
  await env.writeReceipt(env.receipt({
    "this is not json": image.entry,
    [JSON.stringify(["creation", JSON.stringify(["only", "two"]), "main"])]: env.entry(twin.path, image.bytes.length),
  }));
  await env.bridge().start();
  const assets = await env.assets();
  assert.equal(assets.length, 1, "identical bytes under two unreadable keys are one asset");
  assert.equal(assets[0].source.provider_asset_id, null);
  assert.equal(assets[0].source.generation_session_id, null);
  assert.equal(assets[0].source.type, "web-jimeng");
});

test("a receipt folder that appears later is picked up, and the watcher follows it", async (t) => {
  const env = await setup(t);
  const watched = [];
  const watchImpl = (root, options, listener) => {
    watched.push(root);
    if (existsSync(root)) return watch(root, options, listener);
    return Object.assign(new EventEmitter(), { close() {} });
  };
  const bridge = env.bridge({ watchImpl });
  const started = await bridge.start();
  assert.equal(started.sourceFound, false);
  assert.equal(started.watching, false);
  assert.deepEqual(watched, []);

  const image = await env.image("即梦/创作/s/late.png", 140);
  await env.writeReceipt(env.receipt({ [creationKey("1", "r", "late")]: image.entry }));
  await reconcileNow(bridge);
  assert.equal(bridge.status().sourceFound, true);
  assert.equal(bridge.status().watching, true);
  assert.equal(bridge.status().totalImported, 1);
  assert.deepEqual(watched, [env.registryDir]);

  await rm(env.registryDir, { recursive: true, force: true });
  await reconcileNow(bridge);
  assert.equal(bridge.status().sourceFound, false);
  assert.equal(bridge.status().watching, false);
  assert.equal(bridge.status().lastError, null);
});

test("a receipt of an account that never enabled auto-save reports no records found", async (t) => {
  const env = await setup(t);
  await env.writeReceipt({ version: 1, enabled: false, roots: [], files: {}, backupSetup: "pending" });
  const bridge = env.bridge();
  const status = await bridge.start();
  assert.equal(status.sourceFound, false);
  assert.equal(status.lastError, null);
  assert.equal(status.unsupportedVersion, false);
});

test("several account receipts are all read", async (t) => {
  const env = await setup(t);
  const one = await env.image("即梦/创作/a/1.png", 150);
  const two = await env.image("即梦/创作/b/2.png", 151);
  await env.writeReceipt(env.receipt({ [creationKey("1", "r1", "ia")]: one.entry }), ACCOUNT_A);
  await env.writeReceipt(env.receipt({ [creationKey("2", "r2", "ib")]: two.entry }), ACCOUNT_B);
  await env.bridge().start();
  assert.deepEqual((await env.assets()).map((asset) => asset.source.provider_asset_id).sort(), ["ia", "ib"]);
});

test("a receipt that is not valid JSON is a warning, not a crash, and earlier results stay", async (t) => {
  const env = await setup(t);
  const image = await env.image("即梦/创作/s/a.png", 160);
  const target = await env.writeReceipt(env.receipt({ [creationKey("1", "r", "ok")]: image.entry }));
  const bridge = env.bridge();
  await bridge.start();
  await writeFile(target, "{ not json");
  const later = new Date(Date.now() + 5000);
  await utimes(target, later, later);
  await reconcileNow(bridge);
  assert.equal(bridge.status().lastError, null);
  assert.match(bridge.status().lastWarning || "", /not readable JSON/);
  assert.equal((await env.assets()).length, 1);
});

test("a permission failure is reported with its folder, the bridge stays up, and it recovers", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const env = await setup(t);
  const image = await env.image("即梦/创作/locked/a.png", 170);
  const other = await env.image("即梦/创作/open/b.png", 171);
  await env.writeReceipt(env.receipt({ [creationKey("1", "r", "locked")]: image.entry, [creationKey("2", "r2", "open")]: other.entry }));
  const lockedDir = dirname(image.path);
  await chmod(lockedDir, 0o000);
  t.after(() => chmod(lockedDir, 0o755).catch(() => {}));
  const bridge = env.bridge();
  const status = await bridge.start();
  assert.equal(status.enabled, true);
  assert.equal(status.lastErrorCode, "EACCES");
  assert.equal(status.lastErrorDir, lockedDir);
  assert.equal(status.totalImported, 1, "the readable folder is still captured");
  await chmod(lockedDir, 0o755);
  await reconcileNow(bridge);
  const healed = bridge.status();
  assert.equal(healed.lastError, null);
  assert.equal(healed.lastErrorDir, null);
  assert.equal(healed.totalImported, 2);
});

test("a failed first scan does not disable the bridge", async (t) => {
  const env = await setup(t);
  const failing = { ...env.store, async listAssets() { return env.store.listAssets(); }, async findAssetByProviderIdentity() { throw Object.assign(new Error("db locked"), { code: "SQLITE_BUSY" }); } };
  const image = await env.image("即梦/创作/s/a.png", 180);
  await env.writeReceipt(env.receipt({ [creationKey("1", "r", "x")]: image.entry }));
  const bridge = createJimengDesktopBridge({ store: failing, registryDir: env.registryDir, stableWindowMs: 0, pollIntervalMs: 60_000 });
  t.after(() => bridge.stop());
  const status = await bridge.start();
  assert.equal(status.enabled, true);
  assert.equal(status.polling, true);
  assert.equal(status.lastErrorCode, null, "an item failure is a skip, retried next scan");
  await bridge.stop();
  assert.equal(bridge.status().enabled, false);
});

test("a receipt change schedules a scan, but the app's temporary and delivery files do not", async (t) => {
  const env = await setup(t);
  await mkdir(env.registryDir, { recursive: true });
  const emitter = new EventEmitter();
  let listener = null;
  Object.assign(emitter, { close() {} });
  const watchImpl = (_root, _options, handler) => { listener = handler; return emitter; };
  const bridge = env.bridge({ watchImpl, debounceMs: 5 });
  await bridge.start();
  assert.equal(typeof listener, "function");
  const before = bridge.status().lastScanAt;
  listener("rename", `${ACCOUNT_A}.json.${randomUUID()}.tmp`);
  listener("rename", "deliveries/x.json");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(bridge.status().lastScanAt, before);
  const image = await env.image("即梦/创作/s/w.png", 190);
  await env.writeReceipt(env.receipt({ [creationKey("1", "r", "w")]: image.entry }));
  listener("rename", `${ACCOUNT_A}.json`);
  const deadline = Date.now() + 3000;
  while ((await env.assets()).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await env.assets()).length, 1);
});

test("a creation work and a canvas work with the same numeric ids stay separate assets", async (t) => {
  const env = await setup(t);
  const one = await env.image("即梦/创作/s/1.png", 200);
  const two = await env.image("即梦/画布/p/2.png", 201);
  await env.writeReceipt(env.receipt({
    [creationKey("5", "r", "42")]: one.entry,
    [canvasKey("p", "42")]: two.entry,
  }));
  await env.bridge().start();
  assert.deepEqual((await env.assets()).map((asset) => asset.source.provider_asset_id).sort(), ["42", "canvas:42"]);
});
