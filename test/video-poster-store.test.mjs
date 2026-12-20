// video-poster-store.test.mjs — backend contract for renderer-extracted
// video posters (task 248): saveVideoPoster validation and thumbnail-tier
// encoding, the poster API route, derivative-style bookkeeping (no user-edit
// library change), and the poster file following deletion and relocation.
import assert from "node:assert/strict";
import fsPromises, { copyFile, cp, mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import sharp from "sharp";
import Database from "better-sqlite3";
import { imageDecoder } from "../lib/image-decode-client.js";
import { createJsonAssetStore } from "../lib/asset-store.mjs";
import { createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { finalizeCopiedSqliteLibrary } from "../lib/library-relocation.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const FIXTURE_VIDEO = join(import.meta.dirname, "fixtures", "video-poster", "black-intro.mp4");

async function makePosterJpeg(width = 640, height = 360) {
  // Distinct colour quadrants: textured enough for any real frame picker.
  const quadrant = (colour) => sharp({ create: { width: width / 2, height: height / 2, channels: 3, background: colour } }).png().toBuffer();
  return sharp({ create: { width, height, channels: 3, background: { r: 20, g: 20, b: 20 } } })
    .composite([
      { input: await quadrant({ r: 220, g: 60, b: 40 }), left: 0, top: 0 },
      { input: await quadrant({ r: 40, g: 200, b: 90 }), left: width / 2, top: 0 },
      { input: await quadrant({ r: 60, g: 90, b: 230 }), left: 0, top: height / 2 },
      { input: await quadrant({ r: 240, g: 210, b: 50 }), left: width / 2, top: height / 2 },
    ])
    .jpeg()
    .toBuffer();
}

async function createStore(t, name) {
  const root = await mkdtemp(join(tmpdir(), name));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const generated = join(root, "generated-images");
  await mkdir(generated, { recursive: true });
  const store = createSqliteAssetStore({
    projectRoot: root,
    managerDir: join(root, "manager"),
    libraryDir: join(root, "library"),
    initializeFreshLibrary: true,
  });
  t.after(() => { try { store.close(); } catch {} });
  return { root, generated, store };
}

async function createVideoAsset(store, generated, assetId) {
  const videoPath = join(generated, `${assetId}.mp4`);
  await copyFile(FIXTURE_VIDEO, videoPath);
  return store.createAsset({ assetId, imagePath: videoPath, prompt: `poster fixture ${assetId}` });
}

function versionOf(asset) {
  const version = new URL(asset.image_url, "http://localhost").searchParams.get("v");
  assert.ok(version, "the video URL must identify the decoded content");
  return version;
}

function assertPosterError(error, code) {
  assert.equal(error.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
}

test("saveVideoPoster stores a thumbnail-tier webp and records it like derivative backfill", async (t) => {
  const { root, generated, store } = await createStore(t, "mosa-video-poster-store-");
  const created = await createVideoAsset(store, generated, "poster-store-1");
  assert.equal(created.thumbnail_path, null, "imported video starts without a poster");
  assert.equal(created.thumbnail_url, created.image_url);
  assert.equal(versionOf(created), created.content_sha256.slice(0, 12));
  const { assets: [card] } = await store.listAssetPage({ projectId: "default", cardRows: true });
  assert.equal(card.thumbnail_url, created.image_url);
  assert.equal(card.content_sha256, undefined);

  const updated = await store.saveVideoPoster("default", "poster-store-1", await makePosterJpeg(), {
    contentVersion: versionOf(created), videoWidth: 800, videoHeight: 600, duration: 999,
  });
  assert.equal(updated.thumbnail_ready, true);
  assert.match(updated.thumbnail_url, /^\/library\/default\/thumbnails\/poster-store-1\.webp\?v=[0-9a-f]{12}$/);
  assert.equal(updated.thumbnail_path, join(store.thumbnailsDir("default"), "poster-store-1.webp"));
  assert.ok(existsSync(updated.thumbnail_path), "poster file must exist on disk");

  const metadata = await sharp(updated.thumbnail_path).metadata();
  assert.equal(metadata.format, "webp");
  assert.equal(metadata.width, 400, "poster is re-encoded to the 400px thumbnail tier");
  assert.equal(metadata.height, 225, "16:9 fixture keeps its aspect ratio");
  // Video metadata from ingest (task 244) must survive the poster write.
  assert.equal(updated.business_fields.width, 640);
  assert.equal(updated.business_fields.height, 360);
  assert.ok(Number(updated.business_fields.duration_seconds) > 0);
  assert.equal(updated.business_fields.duration_seconds, created.business_fields.duration_seconds);

  // Poster storage is maintenance, not a user edit: the only journal entry it
  // may produce is the derivative flush (assets-updated flagged derivatives).
  await store.libraryRevision("default"); // flush pending derivative changes now
  const delta = await store.listLibraryChangesSince("default", 0);
  const nonDerivative = delta.changes.filter((change) => !(change.kind === "assets-updated" && (change.flags || []).includes("derivatives")));
  assert.deepEqual(nonDerivative.map((change) => change.kind), ["asset-added"], "no user-edit change records beyond the import itself");
});

test("saving a Matroska poster fills only missing fields and preserves earlier edits", async (t) => {
  const { generated, store } = await createStore(t, "mosa-video-poster-mkv-");
  const imagePath = join(generated, "video.mkv");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.mkv"), imagePath);
  const created = await store.createAsset({
    imagePath, prompt: "Matroska", business_fields: { height: 720, width: 0, note: "keep" },
  });
  const poster = await makePosterJpeg();
  for (const metadata of [
    { videoWidth: -1 }, { videoHeight: 1.25 }, { videoWidth: 65536 },
    { duration: 0 }, { duration: 7 * 86400 + 1 }, { duration: Infinity },
  ]) {
    await assert.rejects(store.saveVideoPoster("default", created.id, poster, metadata), {
      code: "VIDEO_POSTER_INVALID_METADATA", statusCode: 400,
    });
  }
  await store.saveVideoPoster("default", created.id, poster, { contentVersion: versionOf(created), videoWidth: 1280, videoHeight: 360, duration: 2.75 });
  const { business_fields: fields } = await store.getAsset("default", created.id);
  assert.equal(fields.width, 1280);
  assert.equal(fields.height, 720);
  assert.equal(fields.duration_seconds, 2.75);
  assert.equal(fields.note, "keep");
});

test("saveVideoPoster rejects non-video assets, undecodable bytes, repeats and trashed videos", async (t) => {
  const { root, generated, store } = await createStore(t, "mosa-video-poster-reject-");
  const stillPath = join(generated, "still.png");
  await sharp({ create: { width: 40, height: 30, channels: 4, background: { r: 10, g: 120, b: 200, alpha: 1 } } }).png().toFile(stillPath);
  const still = await store.createAsset({ assetId: "poster-still", imagePath: stillPath, prompt: "not a video" });
  const smallJpeg = await makePosterJpeg(40, 30);
  await assert.rejects(() => store.saveVideoPoster("default", "poster-still", smallJpeg), (error) => {
    assertPosterError(error, "VIDEO_POSTER_NOT_VIDEO");
    return true;
  });

  const created = await createVideoAsset(store, generated, "poster-reject-1");
  const posterJpeg = await makePosterJpeg();
  await assert.rejects(() => store.saveVideoPoster("default", "poster-reject-1", Buffer.alloc(0)), (error) => {
    assertPosterError(error, "VIDEO_POSTER_INVALID_IMAGE");
    return true;
  });
  await assert.rejects(() => store.saveVideoPoster("default", "poster-reject-1", Buffer.from("not an image at all"), { contentVersion: versionOf(created) }), (error) => {
    assertPosterError(error, "VIDEO_POSTER_INVALID_IMAGE");
    return true;
  });
  assert.equal((await store.getAsset("default", "poster-reject-1")).thumbnail_path, null, "failed saves must not occupy the poster slot");

  await store.saveVideoPoster("default", "poster-reject-1", posterJpeg, { contentVersion: versionOf(created) });
  await assert.rejects(() => store.saveVideoPoster("default", "poster-reject-1", posterJpeg, { contentVersion: versionOf(created) }), (error) => {
    assertPosterError(error, "VIDEO_POSTER_EXISTS");
    return true;
  });

  const trashed = await createVideoAsset(store, generated, "poster-reject-2");
  await store.deleteAsset("default", trashed.id);
  await assert.rejects(() => store.saveVideoPoster("default", "poster-reject-2", posterJpeg), (error) => {
    assertPosterError(error, "VIDEO_POSTER_ASSET_DELETED");
    return true;
  });

  await assert.rejects(() => store.saveVideoPoster("default", "asset-missing", posterJpeg), (error) => {
    assert.equal(error.code, "ASSET_NOT_FOUND");
    return true;
  });
});

test("poster API route validates content type and size, and serves the stored poster", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-video-poster-api-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const generated = join(root, "generated-images");
  await mkdir(generated, { recursive: true });
  const runtime = await startMosaRuntime({
    port: 0,
    projectRoot: root,
    libraryDir: join(root, "library"),
    assetsRoot: join(root, "assets"),
    generatedImagesDir: generated,
    codexImagesDir: join(root, "codex-images"),
    codexSessionsDir: join(root, "sessions"),
    codexThreadHistoryDir: join(root, "codex-thread-history"),
    grokSessionsDir: join(root, "grok-sessions"),
    cowartCanvasDir: join(root, "cowart-data"),
    cowartRegistryPath: join(root, "state", "cowart-projects.json"),
  });
  t.after(() => runtime.stop());
  const headers = { "x-mosa-client-token": runtime.clientToken };

  // Asset creation goes through the API too (generatedImagesDir is a trusted
  // source root), which is exactly how the e2e flow seeds the fixture.
  const videoPath = join(generated, "api-clip.webm");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.webm"), videoPath);
  const createdResponse = await fetch(`${runtime.url}/api/assets/create`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ projectId: "default", imagePath: videoPath, prompt: "api poster clip" }),
  });
  assert.equal(createdResponse.status, 200);
  const created = (await createdResponse.json()).asset;
  const posterUrl = `${runtime.url}/api/assets/default/${created.id}/poster`;

  const badType = await fetch(posterUrl, { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: "hello" });
  assert.equal(badType.status, 400);
  assert.equal((await badType.json()).code, "VIDEO_POSTER_BAD_TYPE");

  const oversize = await fetch(posterUrl, {
    method: "POST",
    headers: { ...headers, "content-type": "image/jpeg", "content-length": String(9 * 1024 * 1024) },
    body: Buffer.alloc(9 * 1024 * 1024, 1),
  });
  assert.equal(oversize.status, 413);
  assert.equal((await oversize.json()).code, "VIDEO_POSTER_TOO_LARGE");

  const versionedUrl = `${posterUrl}?contentVersion=${encodeURIComponent(versionOf(created))}`;
  const garbage = await fetch(versionedUrl, { method: "POST", headers: { ...headers, "content-type": "image/jpeg" }, body: Buffer.from("junk") });
  assert.equal(garbage.status, 400);
  assert.equal((await garbage.json()).code, "VIDEO_POSTER_INVALID_IMAGE");

  const upload = { method: "POST", headers: { ...headers, "content-type": "image/jpeg" }, body: await makePosterJpeg() };
  const invalid = await fetch(`${posterUrl}?duration=NaN`, upload);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "VIDEO_POSTER_INVALID_METADATA");
  for (const url of [posterUrl, `${posterUrl}?videoWidth=1920`]) {
    const missing = await fetch(url, upload);
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).code, "VIDEO_POSTER_MISSING_VERSION");
  }
  const stale = await fetch(`${posterUrl}?contentVersion=stale&videoWidth=1920`, upload);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "VIDEO_POSTER_STALE");
  const ok = await fetch(`${versionedUrl}&videoWidth=1920&videoHeight=1080&duration=1.25`, upload);
  assert.equal(ok.status, 201);
  const payload = await ok.json();
  assert.equal(payload.asset.business_fields.width, 1920);
  assert.equal(payload.asset.business_fields.height, 1080);
  assert.equal(payload.asset.business_fields.duration_seconds, 1.25);
  assert.match(payload.asset.thumbnail_url, new RegExp(`^/library/default/thumbnails/${created.id}\\.webp\\?v=[0-9a-f]{12}$`));

  const repeat = await fetch(versionedUrl, { method: "POST", headers: { ...headers, "content-type": "image/jpeg" }, body: await makePosterJpeg() });
  assert.equal(repeat.status, 409);
  assert.equal((await repeat.json()).code, "VIDEO_POSTER_EXISTS");

  // Explicit empty token: npm test's clean-test-env fetch wrapper injects the
  // shared test token into loopback mutations unless the caller sets the
  // header itself — this row must exercise the real unauthenticated path.
  const unauthed = await fetch(posterUrl, { method: "POST", headers: { "content-type": "image/jpeg", "x-mosa-client-token": "" }, body: await makePosterJpeg() });
  assert.equal(unauthed.status, 401, "poster uploads must require the client token like every other mutation");

  // The derivative stream serves the stored poster with image content type.
  const served = await fetch(`${runtime.url}${payload.asset.thumbnail_url}`);
  assert.equal(served.status, 200);
  assert.match(served.headers.get("content-type") || "", /image\/webp/);
});

test("poster file follows permanent deletion and library relocation", async (t) => {
  const { root, generated, store } = await createStore(t, "mosa-video-poster-follow-");
  const created = await createVideoAsset(store, generated, "poster-follow-1");
  const updated = await store.saveVideoPoster("default", "poster-follow-1", await makePosterJpeg(), { contentVersion: versionOf(created) });
  const posterPath = updated.thumbnail_path;
  assert.ok(existsSync(posterPath));

  // Soft delete (trash) keeps files; permanent deletion removes them with the
  // rest of the asset's managed files, exactly like image thumbnails.
  await store.deleteAsset("default", created.id);
  assert.ok(existsSync(posterPath), "trash keeps the poster file");
  await store.permanentlyDeleteAsset("default", created.id);
  assert.equal(existsSync(posterPath), false, "permanent deletion removes the poster file");

  // Relocation rebases the poster path into the copied library.
  const second = await createVideoAsset(store, generated, "poster-follow-2");
  const secondUpdated = await store.saveVideoPoster("default", "poster-follow-2", await makePosterJpeg(), { contentVersion: versionOf(second) });
  store.close();

  const sourceLibraryDir = join(root, "library");
  const destinationLibraryDir = join(root, "destination-library");
  await cp(sourceLibraryDir, destinationLibraryDir, { recursive: true });
  const finalized = await finalizeCopiedSqliteLibrary({ sourceLibraryDir, destinationLibraryDir });
  assert.ok(finalized.updatedAssets >= 1, "relocation must rebase the video row too");

  const destinationStore = createSqliteAssetStore({
    projectRoot: destinationLibraryDir,
    managerDir: join(destinationLibraryDir, "manager"),
    libraryDir: destinationLibraryDir,
  });
  t.after(() => { try { destinationStore.close(); } catch {} });
  const relocated = await destinationStore.getAsset("default", "poster-follow-2");
  assert.equal(relocated.thumbnail_ready, true);
  assert.ok(relocated.thumbnail_path.startsWith(resolve(destinationLibraryDir)), `poster path rebased into destination, got ${relocated.thumbnail_path}`);
  assert.ok(existsSync(relocated.thumbnail_path), "poster file must exist at the rebased path");
  assert.match(relocated.thumbnail_url, /^\/library\/default\/thumbnails\/poster-follow-2\.webp\?v=[0-9a-f]{12}$/);
});

async function createMatroska(t) {
  const context = await createStore(t, "mosa-poster-concurrent-");
  const imagePath = join(context.generated, "source.mkv");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.mkv"), imagePath);
  const asset = await context.store.createAsset({ imagePath, prompt: "poster" });
  return { ...context, asset };
}

for (const sweep of ["cleanupOrphanedDerivativeFiles", "cleanupOrphanedManagedFiles"]) {
  test(`${sweep} rechecks a poster published after its database snapshot`, async (t) => {
    const { store, asset } = await createMatroska(t);
    const jpeg = await makePosterJpeg();
    const dir = store.thumbnailsDir("default");
    const old = new Date(Date.now() - 60_000);
    const orphan = join(dir, "old.webp");
    await writeFile(orphan, "old");
    await utimes(orphan, old, old);
    const read = fsPromises.readdir;
    const hook = t.mock.method(fsPromises, "readdir", async (path, ...args) => {
      if (path === dir) {
        const saved = await store.saveVideoPoster("default", asset.id, jpeg, { contentVersion: versionOf(asset) });
        // Even a file with an old timestamp (e.g. a rename) is now referenced.
        await utimes(saved.thumbnail_path, old, old);
      }
      return read(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      const result = await store[sweep]({ olderThanMs: 0 });
      const live = await store.getAsset("default", asset.id);
      assert.ok(live.thumbnail_path);
      assert.ok(existsSync(live.thumbnail_path), "the committed poster must survive cleanup");
      assert.equal(existsSync(orphan), false);
      assert.deepEqual(result, { removed: 1, failed: 0 });
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("startup cleanup uses the start time even when reading the reference list takes time", async (t) => {
  const { store } = await createMatroska(t);
  const path = join(store.thumbnailsDir("default"), "updated.webp");
  await writeFile(path, "updated");
  const start = Date.now() - 10_000;
  const updated = new Date(start + 1000);
  await utimes(path, updated, updated);
  let clock = start;
  t.mock.method(Date, "now", () => clock);
  const previewsDir = store.previewsDir.bind(store);
  t.mock.method(store, "previewsDir", (...args) => {
    clock = start + 2000;
    return previewsDir(...args);
  });
  const result = await store.cleanupOrphanedDerivativeFiles();
  assert.ok(existsSync(path));
  assert.equal(result.removed, 0);
});

// Pause one real encode deterministically, leaving subsequent requests free
// to finish. No timer ordering assumptions or fake database transactions.
function pauseFirstEncode(t) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const encode = imageDecoder.encodeVideoPoster.bind(imageDecoder);
  t.mock.method(imageDecoder, "encodeVideoPoster", async (...args) => {
    entered.resolve();
    await resume.promise;
    return encode(...args);
  }, { times: 1 });
  return { entered: entered.promise, resume: resume.resolve };
}

test("concurrent poster uploads keep the winning frame and its own metadata together", async (t) => {
  const { store, asset } = await createMatroska(t);
  const gate = pauseFirstEncode(t);
  const first = store.saveVideoPoster("default", asset.id, await makePosterJpeg(200, 100), {
    contentVersion: versionOf(asset), videoWidth: 333, duration: 2,
  });
  await gate.entered;
  const winner = await store.saveVideoPoster("default", asset.id, await makePosterJpeg(300, 200), {
    contentVersion: versionOf(asset), videoWidth: 555, duration: 3,
  });
  gate.resume();
  await assert.rejects(first, { code: "VIDEO_POSTER_EXISTS", statusCode: 409 });
  const saved = await store.getAsset("default", asset.id);
  assert.equal(saved.business_fields.width, 555);
  assert.equal(saved.business_fields.duration_seconds, 3);
  assert.equal((await sharp(winner.thumbnail_path).metadata()).width, 300);
});

// Interleave another SQLite writer after the lifecycle check but before
// BEGIN IMMEDIATE. Restore the hook before that writer can stage its own file.
function onPosterStaged(t, run) {
  const open = fsPromises.open;
  const hook = t.mock.method(fsPromises, "open", async (path, flags, ...args) => {
    const handle = await open(path, flags, ...args);
    if (flags === "wx" && String(path).endsWith(".tmp")) {
      hook.mock.restore();
      syncBuiltinESMExports();
      try {
        await run();
      } catch (error) {
        await handle.close();
        throw error;
      }
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });
}

test("another store can win after staging begins but before the poster transaction", async (t) => {
  const { store, root, asset } = await createMatroska(t);
  const other = createSqliteAssetStore({ projectRoot: root, managerDir: join(root, "manager"), libraryDir: join(root, "library") });
  t.after(() => other.close());
  const first = await makePosterJpeg(200, 100);
  const second = await makePosterJpeg(300, 200);
  onPosterStaged(t, () => other.saveVideoPoster("default", asset.id, second, {
    contentVersion: versionOf(asset), videoWidth: 555,
  }));
  await assert.rejects(store.saveVideoPoster("default", asset.id, first, {
    contentVersion: versionOf(asset), videoWidth: 333,
  }), { code: "VIDEO_POSTER_EXISTS", statusCode: 409 });
  const saved = await store.getAsset("default", asset.id);
  assert.equal(saved.business_fields.width, 555);
  assert.equal((await sharp(saved.thumbnail_path).metadata()).width, 300);
  assert.deepEqual(await fsPromises.readdir(store.thumbnailsDir("default")), [`${asset.id}.webp`]);
});

test("the publish transaction rejects a replacement by another store after staging", async (t) => {
  const { store, root, generated, asset } = await createMatroska(t);
  const other = createSqliteAssetStore({ projectRoot: root, managerDir: join(root, "manager"), libraryDir: join(root, "library") });
  t.after(() => other.close());
  const imagePath = join(generated, "replacement.webm");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.webm"), imagePath);
  onPosterStaged(t, () => other.replaceAssetMedia("default", asset.id, { imagePath }));
  await assert.rejects(store.saveVideoPoster("default", asset.id, await makePosterJpeg(), {
    contentVersion: versionOf(asset), videoWidth: 333, videoHeight: 222, duration: 2,
  }), { code: "VIDEO_POSTER_STALE", statusCode: 409 });
  const fresh = await store.getAsset("default", asset.id);
  assert.notEqual(versionOf(fresh), versionOf(asset));
  assert.equal(fresh.thumbnail_path, null);
  assert.deepEqual(await fsPromises.readdir(store.thumbnailsDir("default")), []);
  for (const key of ["width", "height", "duration_seconds"]) assert.equal(fresh.business_fields[key], undefined, key);
});

test("poster upload preserves edits made during encoding", async (t) => {
  const { root, store, asset } = await createMatroska(t);
  const gate = pauseFirstEncode(t);
  const pending = store.saveVideoPoster("default", asset.id, await makePosterJpeg(), {
    contentVersion: versionOf(asset), videoWidth: 123, duration: 4,
  });
  await gate.entered;
  const db = new Database(sqliteDatabasePath(join(root, "library")));
  try {
    db.prepare("UPDATE assets SET business_fields_json = ? WHERE id = ?")
      .run(JSON.stringify({ width: 987, note: "edited" }), asset.id);
  } finally {
    db.close();
    gate.resume();
  }
  const updated = await pending;
  assert.equal(updated.business_fields.width, 987);
  assert.equal(updated.business_fields.note, "edited");
  assert.equal(updated.business_fields.duration_seconds, 4);
});

test("replacement after a published poster leaves the frame and its dimensions only on the trash snapshot", async (t) => {
  const { root, store, generated, asset } = await createMatroska(t);
  const jpeg = await makePosterJpeg();
  await store.updateMetadata("default", asset.id, { business_fields: { note: "keep" } });
  const old = await store.saveVideoPoster("default", asset.id, jpeg, {
    contentVersion: versionOf(asset), videoWidth: 333, videoHeight: 222, duration: 2,
  });
  const imagePath = join(generated, "replacement.webm");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.webm"), imagePath);
  const fresh = await store.replaceAssetMedia("default", asset.id, { imagePath });
  assert.equal(fresh.thumbnail_path, null);
  assert.equal(fresh.thumbnail_url, fresh.image_url);
  assert.equal(existsSync(old.thumbnail_path), false);
  assert.equal(fresh.business_fields.note, "keep");
  for (const key of ["width", "height", "duration_seconds"]) assert.equal(fresh.business_fields[key], undefined, key);
  const saved = await store.saveVideoPoster("default", asset.id, jpeg, {
    contentVersion: versionOf(fresh), videoWidth: 555, videoHeight: 444, duration: 3,
  });
  assert.equal(saved.business_fields.width, 555);
  assert.equal(saved.business_fields.height, 444);
  assert.equal(saved.business_fields.duration_seconds, 3);
  const db = new Database(sqliteDatabasePath(join(root, "library")), { readonly: true });
  try {
    const snapshot = db.prepare("SELECT thumbnail_path, business_fields_json FROM assets WHERE deleted_at IS NOT NULL").get();
    assert.notEqual(snapshot.thumbnail_path, saved.thumbnail_path);
    assert.ok(existsSync(snapshot.thumbnail_path));
    assert.deepEqual(JSON.parse(snapshot.business_fields_json), old.business_fields);
  } finally {
    db.close();
  }
});

test("a version with its own video starts without the parent poster or its measurements", async (t) => {
  const { store, generated, asset } = await createMatroska(t);
  await store.saveVideoPoster("default", asset.id, await makePosterJpeg(), {
    contentVersion: versionOf(asset), videoWidth: 333, videoHeight: 222, duration: 2,
  });
  const imagePath = join(generated, "version.webm");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.webm"), imagePath);
  const child = await store.createAssetVersion("default", asset.id, { imagePath, version_change: "new video" });
  assert.equal(child.thumbnail_path, null);
  for (const key of ["width", "height", "duration_seconds"]) assert.equal(child.business_fields[key], undefined, key);
  const saved = await store.saveVideoPoster("default", child.id, await makePosterJpeg(), {
    contentVersion: versionOf(child), videoWidth: 555, videoHeight: 444, duration: 3,
  });
  assert.equal(saved.business_fields.width, 555);
  assert.equal((await store.getAsset("default", asset.id)).business_fields.width, 333);
});

test("JSON video replacement retains only the incoming media dimensions and unrelated fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-json-video-replace-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const generated = join(root, "generated-images");
  await mkdir(generated);
  const store = createJsonAssetStore({ projectRoot: root, managerDir: join(root, "manager") });
  const first = join(generated, "a.mkv");
  const second = join(generated, "b.webm");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.mkv"), first);
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.webm"), second);
  const asset = await store.createAsset({ imagePath: first, business_fields: { width: 333, height: 222, duration_seconds: 2, note: "keep" } });
  const version = await store.createAssetVersion("default", asset.id, { imagePath: second, version_change: "new video" });
  for (const key of ["width", "height", "duration_seconds"]) assert.equal(version.business_fields[key], undefined, key);
  const fresh = await store.replaceAssetMedia("default", asset.id, { imagePath: second, business_fields: { width: 555 } });
  assert.equal(fresh.business_fields.width, 555);
  assert.equal(fresh.business_fields.height, undefined);
  assert.equal(fresh.business_fields.duration_seconds, undefined);
  assert.equal(fresh.business_fields.note, "keep");
});

test("replacement rejects both in-flight and late posters for the old original", async (t) => {
  const { store, generated, asset } = await createMatroska(t);
  const gate = pauseFirstEncode(t);
  const jpeg = await makePosterJpeg();
  const stale = { contentVersion: versionOf(asset), videoWidth: 333, videoHeight: 333, duration: 2 };
  const pending = store.saveVideoPoster("default", asset.id, jpeg, stale);
  await gate.entered;
  const imagePath = join(generated, "replacement.webm");
  await copyFile(join(import.meta.dirname, "fixtures", "media-signature", "sample.webm"), imagePath);
  await store.replaceAssetMedia("default", asset.id, { imagePath });
  gate.resume();
  const conflict = { code: "VIDEO_POSTER_STALE", statusCode: 409 };
  await assert.rejects(pending, conflict);
  await assert.rejects(store.saveVideoPoster("default", asset.id, jpeg, stale), conflict);
  const fresh = await store.getAsset("default", asset.id);
  assert.notEqual(versionOf(fresh), versionOf(asset));
  assert.equal(fresh.thumbnail_path, null);
  assert.equal(existsSync(join(store.thumbnailsDir("default"), asset.id + ".webp")), false);
  assert.equal(fresh.business_fields.width, undefined);
  assert.equal(fresh.business_fields.height, undefined);
  assert.equal(fresh.business_fields.duration_seconds, undefined);
  const saved = await store.saveVideoPoster("default", asset.id, jpeg, {
    contentVersion: versionOf(fresh), videoWidth: 555, videoHeight: 444, duration: 3,
  });
  assert.equal(saved.business_fields.width, 555);
  assert.equal(saved.business_fields.height, 444);
  assert.equal(saved.business_fields.duration_seconds, 3);
});

test("a reused ID and identical path cannot accept the previous video's frame", async (t) => {
  const { store, generated } = await createStore(t, "mosa-poster-id-reuse-");
  const first = await createVideoAsset(store, generated, "reused");
  await store.deleteAsset("default", first.id);
  await store.permanentlyDeleteAsset("default", first.id);
  const imagePath = join(generated, "reused.mp4");
  await copyFile(join(import.meta.dirname, "fixtures", "video-metadata", "capture-72x128.mp4"), imagePath);
  const next = await store.createAsset({ imagePath, assetId: first.id });
  assert.equal(next.image_path, first.image_path);
  assert.notEqual(versionOf(first), versionOf(next));
  assert.notEqual(next.thumbnail_url, first.thumbnail_url);
  const jpeg = await makePosterJpeg();
  await assert.rejects(store.saveVideoPoster("default", next.id, jpeg, {
    contentVersion: versionOf(first),
  }), { code: "VIDEO_POSTER_STALE", statusCode: 409 });
  const saved = await store.saveVideoPoster("default", next.id, jpeg, { contentVersion: versionOf(next) });
  assert.ok(existsSync(saved.thumbnail_path));
});

test("a legacy video without a hash versions the frame by size, mtime and update time", async (t) => {
  const { root, store, asset } = await createMatroska(t);
  const db = new Database(sqliteDatabasePath(join(root, "library")));
  t.after(() => db.close());
  db.prepare("UPDATE assets SET content_sha256 = '' WHERE id = ?").run(asset.id);
  const legacy = await store.getAsset("default", asset.id);
  const info = await fsPromises.stat(legacy.image_path);
  assert.equal(versionOf(legacy), `${info.size}-${info.mtimeMs}-${legacy.updated_at}`);
  await utimes(legacy.image_path, 1000, 1000);
  const jpeg = await makePosterJpeg();
  await assert.rejects(store.saveVideoPoster("default", asset.id, jpeg, {
    contentVersion: versionOf(legacy), videoWidth: 333,
  }), { code: "VIDEO_POSTER_STALE", statusCode: 409 });
  const fresh = await store.getAsset("default", asset.id);
  assert.equal(fresh.business_fields.width, undefined);
  const saved = await store.saveVideoPoster("default", asset.id, jpeg, { contentVersion: versionOf(fresh) });
  assert.ok(existsSync(saved.thumbnail_path));
});

test("poster publication retries cleanup of its own busy temp file and preserves the original error", async (t) => {
  const { store, asset } = await createMatroska(t);
  const jpeg = await makePosterJpeg();
  const dir = store.thumbnailsDir("default");
  const other = join(dir, `.${asset.id}.webp.123.0123456789ab.tmp`);
  await writeFile(other, "other writer");
  const busy = Object.assign(new Error("busy publisher"), { code: "EBUSY" });
  let pending;
  const publish = t.mock.method(fs, "renameSync", (path) => {
    pending = path;
    throw busy;
  });
  const unlink = fsPromises.unlink;
  let attempts = 0;
  const cleanup = t.mock.method(fsPromises, "unlink", async (path) => {
    if (path === pending && ++attempts === 1) throw Object.assign(new Error("still locked"), { code: "EPERM" });
    return unlink(path);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.saveVideoPoster("default", asset.id, jpeg, { contentVersion: versionOf(asset) }), (error) => error === busy);
    assert.equal(publish.mock.callCount(), 5);
    assert.equal(existsSync(pending), false, "the transiently locked temp file was left behind");
    assert.equal(attempts, 2);
    assert.ok(existsSync(other));
    assert.equal((await store.getAsset("default", asset.id)).thumbnail_path, null);
  } finally {
    publish.mock.restore();
    cleanup.mock.restore();
    syncBuiltinESMExports();
  }
  const saved = await store.saveVideoPoster("default", asset.id, jpeg, { contentVersion: versionOf(asset) });
  assert.ok(existsSync(saved.thumbnail_path));
});

test("poster upload handles a legacy JSON null business record", async (t) => {
  const { root, store, asset } = await createMatroska(t);
  const db = new Database(sqliteDatabasePath(join(root, "library")));
  try {
    db.prepare("UPDATE assets SET business_fields_json = 'null' WHERE id = ?").run(asset.id);
  } finally {
    db.close();
  }
  const saved = await store.saveVideoPoster("default", asset.id, await makePosterJpeg(), {
    contentVersion: versionOf(asset), videoWidth: 640, duration: 10,
  });
  assert.equal(saved.business_fields.width, 640);
  assert.equal(saved.business_fields.duration_seconds, 10);
  assert.ok(existsSync(saved.thumbnail_path));
});
