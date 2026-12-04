import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import test from "node:test";

import { createLibraryBackup, restoreLibraryBackup, verifyLibraryBackup } from "../lib/library-backup.js";
import { createReferenceAttachmentStore } from "../lib/reference-attachment-store.js";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

// Two backup guarantees:
//   1. A backup is portable. Renamed, or carried to another directory or
//      disk, it still verifies and restores, although its database snapshot
//      spells every path under the directory it was first written to.
//   2. A backup holds what its database snapshot references and nothing else
//      from the media directories: no upload still waiting for the import to
//      be confirmed, no file staged for permanent deletion, no stray media.

const ONE_PIXEL_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+1CBR3wAAAABJRU5ErkJggg==", "base64");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// Distinct, recognizable bytes: the PNG plus a trailer no library file carries.
const marked = (label) => Buffer.concat([ONE_PIXEL_PNG, Buffer.from(`\n${label}\n`)]);

async function filesUnder(root, prefix = "") {
  const result = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relativePath = prefix ? join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) result.push(...await filesUnder(root, relativePath));
    else result.push(relativePath);
  }
  return result;
}

async function hashesUnder(root) {
  const hashes = new Set();
  for (const relativePath of await filesUnder(root)) hashes.add(sha256(await readFile(join(root, relativePath))));
  return hashes;
}

async function makeLibrary(t) {
  const root = await mkdtemp(join(tmpdir(), "mosa-backup-portable-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const projectRoot = join(root, "project");
  const managerDir = join(projectRoot, "mosa");
  const libraryDir = join(root, "library");
  const inputDir = join(projectRoot, "generated-images");
  await mkdir(inputDir, { recursive: true });
  const firstBytes = marked("first draft");
  const secondBytes = marked("second draft");
  await writeFile(join(inputDir, "first.png"), firstBytes);
  await writeFile(join(inputDir, "second.png"), secondBytes);

  const store = createSqliteAssetStore({ projectRoot, managerDir, libraryDir, initializeFreshLibrary: true });
  t.after(() => store.close?.());
  await store.ensureProject("default");
  const first = await store.createAsset({ assetId: "first", imagePath: join(inputDir, "first.png"), prompt: "first prompt" });
  await store.createAssetVersion("default", first.id, { assetId: "first-revised", version_change: "warmer", prompt: "revised prompt" });
  await store.createAsset({ assetId: "second", imagePath: join(inputDir, "second.png"), prompt: "second prompt" });

  const references = createReferenceAttachmentStore(libraryDir);
  await references.save({
    projectId: "default", bytes: ONE_PIXEL_PNG, extension: ".png", mimeType: "image/png", width: 1, height: 1,
    provider: "chatgpt", capturedAt: "2026-09-17T20:00:00.000Z", generationContextId: "portable-backup-reference",
  });
  return { root, projectRoot, managerDir, libraryDir, store, firstBytes, secondBytes };
}

async function assertRestoredLibrary(t, { projectRoot, managerDir, restoredDir, elsewhere, firstBytes, secondBytes }) {
  const restored = createSqliteAssetStore({ projectRoot, managerDir, libraryDir: restoredDir });
  t.after(() => restored.close?.());
  const assets = await restored.listAssets({ projectId: "default", sort: "oldest" });
  assert.deepEqual(new Set(assets.map((asset) => asset.id)), new Set(["first", "first-revised", "second"]));
  for (const asset of assets) {
    const imagePath = resolve(asset.image_path);
    assert.ok(imagePath.startsWith(`${resolve(restoredDir)}${sep}`), `restored path must live under the restored library: ${asset.image_path}`);
    for (const other of elsewhere) {
      assert.equal(imagePath.startsWith(`${resolve(other)}${sep}`), false, `restored path still names ${other}`);
    }
  }
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  assert.deepEqual(await readFile(byId.get("first").image_path), firstBytes);
  assert.deepEqual(await readFile(byId.get("second").image_path), secondBytes);
  assert.deepEqual(
    (await restored.getAssetVersionHistory("default", "first-revised")).versions.map((asset) => asset.id),
    ["first", "first-revised"],
  );
  assert.equal((await createReferenceAttachmentStore(restoredDir).list("default")).length, 1);
}

test("a backup renamed and moved to another directory still verifies and restores", async (t) => {
  const library = await makeLibrary(t);
  const { root, projectRoot, managerDir, libraryDir } = library;
  const backupDir = join(root, "backups", "nightly");
  await createLibraryBackup({ projectRoot, managerDir, libraryDir, destinationDir: backupDir });

  // Carry the backup away, and take the live library and the old backup
  // location out of the picture: nothing may be read from where things were.
  const movedBackup = join(root, "another disk", "备份 2026");
  await mkdir(join(root, "another disk"), { recursive: true });
  await rename(backupDir, movedBackup);
  library.store.close?.();
  await rename(libraryDir, join(root, "library-gone"));

  const verified = await verifyLibraryBackup({ backupDir: movedBackup, projectRoot, managerDir });
  assert.equal(verified.ok, true, JSON.stringify(verified.failures));
  assert.equal(JSON.stringify(verified).includes(backupDir), false, "the report must not print where the backup used to live");

  const restoredDir = join(root, "restored");
  const restored = await restoreLibraryBackup({ backupDir: movedBackup, destinationDir: restoredDir, projectRoot, managerDir });
  assert.equal(restored.verification.ok, true);
  await assertRestoredLibrary(t, { ...library, restoredDir, elsewhere: [backupDir, movedBackup, libraryDir] });

  // The backup itself is only read: it verifies again and restores again.
  assert.equal((await verifyLibraryBackup({ backupDir: movedBackup, projectRoot, managerDir })).ok, true);
  const secondRestore = join(root, "restored-again");
  await restoreLibraryBackup({ backupDir: movedBackup, destinationDir: secondRestore, projectRoot, managerDir });
  await assertRestoredLibrary(t, { ...library, restoredDir: secondRestore, elsewhere: [backupDir, movedBackup, libraryDir, restoredDir] });
});

test("a moved backup restores into the directory it was first written to", async (t) => {
  const library = await makeLibrary(t);
  const { root, projectRoot, managerDir, libraryDir } = library;
  const backupDir = join(root, "backup");
  await createLibraryBackup({ projectRoot, managerDir, libraryDir, destinationDir: backupDir });
  const movedBackup = join(root, "backup-moved");
  await rename(backupDir, movedBackup);

  const restored = await restoreLibraryBackup({ backupDir: movedBackup, destinationDir: backupDir, projectRoot, managerDir });
  assert.equal(restored.verification.ok, true);
  await assertRestoredLibrary(t, { ...library, restoredDir: backupDir, elsewhere: [movedBackup] });
});

test("a moved backup is still held to its hashes and to one recorded root", async (t) => {
  const library = await makeLibrary(t);
  const { root, projectRoot, managerDir, libraryDir } = library;
  const backupDir = join(root, "backup");
  await createLibraryBackup({ projectRoot, managerDir, libraryDir, destinationDir: backupDir });
  const movedBackup = join(root, "moved");
  await rename(backupDir, movedBackup);
  const manifestPath = join(movedBackup, "backup-manifest.json");
  const pristineManifest = await readFile(manifestPath, "utf8");
  const databasePath = join(movedBackup, "mosa.db");
  const pristineDatabase = await readFile(databasePath);

  // One flipped byte in an original, same size.
  const manifest = JSON.parse(pristineManifest);
  const original = manifest.files.find((entry) => entry.path.split(sep).includes("original"));
  const originalPath = join(movedBackup, original.path);
  const originalBytes = await readFile(originalPath);
  const flipped = Buffer.from(originalBytes);
  flipped[flipped.length - 2] ^= 0xff;
  await writeFile(originalPath, flipped);
  const tampered = await verifyLibraryBackup({ backupDir: movedBackup, projectRoot, managerDir });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.failures.some((failure) => failure.reason === "file-integrity" && failure.path === original.path), true);
  await assert.rejects(
    () => restoreLibraryBackup({ backupDir: movedBackup, destinationDir: join(root, "restored-tampered"), projectRoot, managerDir }),
    /Backup verification failed/,
  );
  await assert.rejects(() => stat(join(root, "restored-tampered")), { code: "ENOENT" });
  await writeFile(originalPath, originalBytes);
  assert.equal((await verifyLibraryBackup({ backupDir: movedBackup, projectRoot, managerDir })).ok, true);

  // A snapshot whose originals claim two different roots is not one library.
  // Re-sign the manifest for the edited database so that only the recorded
  // paths, not the file hashes, are what verification objects to.
  const database = new Database(databasePath);
  const row = database.prepare("SELECT original_path FROM assets WHERE id = 'second'").get();
  database.prepare("UPDATE assets SET original_path = ? WHERE id = 'second'")
    .run(row.original_path.replace(resolve(backupDir), join(root, "some-other-root")));
  database.pragma("wal_checkpoint(TRUNCATE)");
  database.close();
  const resigned = JSON.parse(pristineManifest);
  for (const entry of resigned.files) {
    if (entry.path !== "mosa.db") continue;
    const bytes = await readFile(databasePath);
    entry.size = bytes.length;
    entry.sha256 = sha256(bytes);
  }
  resigned.files = resigned.files.filter((entry) => !/^mosa\.db-(wal|shm)$/.test(entry.path));
  await writeFile(manifestPath, `${JSON.stringify(resigned, null, 2)}\n`);
  const splitRoots = await verifyLibraryBackup({ backupDir: movedBackup, projectRoot, managerDir });
  assert.equal(splitRoots.ok, false);
  assert.match(JSON.stringify(splitRoots.failures), /original-outside-backup/);

  // A recorded path whose tail names no file of this backup is outside it.
  await writeFile(databasePath, pristineDatabase);
  const outside = new Database(databasePath);
  outside.prepare("UPDATE assets SET original_path = ? WHERE id = 'second'").run(join(root, "elsewhere", "second.png"));
  outside.pragma("wal_checkpoint(TRUNCATE)");
  outside.close();
  const resignedOutside = JSON.parse(pristineManifest);
  for (const entry of resignedOutside.files) {
    if (entry.path !== "mosa.db") continue;
    const bytes = await readFile(databasePath);
    entry.size = bytes.length;
    entry.sha256 = sha256(bytes);
  }
  resignedOutside.files = resignedOutside.files.filter((entry) => !/^mosa\.db-(wal|shm)$/.test(entry.path));
  await writeFile(manifestPath, `${JSON.stringify(resignedOutside, null, 2)}\n`);
  const outsideReport = await verifyLibraryBackup({ backupDir: movedBackup, projectRoot, managerDir });
  assert.equal(outsideReport.ok, false);
  assert.match(JSON.stringify(outsideReport.failures), /original-outside-backup/);
});

test("a backup holds what its snapshot references: no pending upload, no deletion staging, no stray media", async (t) => {
  const library = await makeLibrary(t);
  const { root, projectRoot, managerDir, libraryDir, store } = library;
  const projectDir = store.projectDir("default");

  // Derived images the snapshot references travel with it and are rebased.
  const thumbnailPath = join(store.thumbnailsDir("default"), "first-thumb.png");
  const previewPath = join(store.previewsDir("default"), "first-preview.png");
  const mediumPath = join(store.mediumsDir("default"), "first-medium.png");
  for (const path of [thumbnailPath, previewPath, mediumPath]) {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, marked(`derived ${basename(path)}`));
  }
  const writer = new Database(join(libraryDir, "mosa.db"));
  writer.prepare("UPDATE assets SET thumbnail_path = ?, preview_path = ?, medium_path = ? WHERE id = 'first'")
    .run(thumbnailPath, previewPath, mediumPath);
  writer.close();

  // What must stay behind. Every one of these is unique bytes, so finding
  // its hash anywhere in the backup would be proof it leaked.
  const leftBehind = new Map();
  const leave = async (path, label) => {
    await mkdir(join(path, ".."), { recursive: true });
    const bytes = marked(label);
    await writeFile(path, bytes);
    leftBehind.set(label, sha256(bytes));
  };
  await leave(join(libraryDir, "assets", "import-staging", "import-1796369273546-caf2c7f4.png"), "upload waiting for confirmation");
  await leave(join(projectDir, ".trash-purge-staged-0f3a", "deleted.png"), "staged for permanent deletion");
  await leave(join(projectDir, ".trash-purge-committed-9b1c", "deleted.png"), "committed permanent deletion");
  await leave(join(store.imagesDir("default"), "orphan.png"), "unreferenced original");
  await leave(join(store.previewsDir("default"), "orphan.png"), "unreferenced preview");
  await leave(join(store.mediumsDir("default"), "orphan.png"), "unreferenced medium");
  await leave(join(store.thumbnailsDir("default"), "orphan.png"), "unreferenced thumbnail");
  // Anything else the library keeps under assets/ still travels.
  const keptPath = join(projectDir, "library-kept-file.json");
  const keptBytes = Buffer.from('{"kept":true}\n');
  await writeFile(keptPath, keptBytes);

  const backupDir = join(root, "backup");
  await createLibraryBackup({ projectRoot, managerDir, libraryDir, destinationDir: backupDir });
  const verified = await verifyLibraryBackup({ backupDir, projectRoot, managerDir });
  assert.equal(verified.ok, true, JSON.stringify(verified.failures));

  const restoredDir = join(root, "restored");
  await restoreLibraryBackup({ backupDir, destinationDir: restoredDir, projectRoot, managerDir });

  for (const tree of [backupDir, restoredDir]) {
    const hashes = await hashesUnder(tree);
    for (const [label, hash] of leftBehind) {
      assert.equal(hashes.has(hash), false, `${label} must not be in ${basename(tree)}`);
    }
    const names = await filesUnder(tree);
    assert.equal(names.some((name) => name.split(sep).includes("import-staging")), false, `import staging directory in ${basename(tree)}`);
    assert.equal(names.some((name) => name.split(sep).some((part) => part.startsWith(".trash-purge-"))), false, `deletion staging in ${basename(tree)}`);
    assert.deepEqual(await readFile(join(tree, "assets", "default", "library-kept-file.json")), keptBytes);
    assert.equal(hashes.has(sha256(library.firstBytes)), true);
    assert.equal(hashes.has(sha256(library.secondBytes)), true);
    for (const path of [thumbnailPath, previewPath, mediumPath]) {
      assert.equal(hashes.has(sha256(marked(`derived ${basename(path)}`))), true, `${basename(path)} missing from ${basename(tree)}`);
    }
  }

  const restored = new Database(join(restoredDir, "mosa.db"), { readonly: true });
  t.after(() => restored.close());
  const row = restored.prepare("SELECT thumbnail_path, preview_path, medium_path FROM assets WHERE id = 'first'").get();
  for (const value of Object.values(row)) {
    assert.ok(resolve(value).startsWith(`${resolve(restoredDir)}${sep}`), `derived path must be rebased: ${value}`);
    assert.ok((await stat(value)).isFile());
  }
});

test("a backup stops when a file its snapshot references has gone missing", async (t) => {
  const library = await makeLibrary(t);
  const { root, projectRoot, managerDir, libraryDir, store } = library;
  const second = await store.getAsset("default", "second");
  await rename(second.image_path, `${second.image_path}.gone`);
  const backupDir = join(root, "backup");
  await assert.rejects(() => createLibraryBackup({ projectRoot, managerDir, libraryDir, destinationDir: backupDir }));
  await assert.rejects(() => stat(backupDir), { code: "ENOENT" });
  const leftovers = (await readdir(root)).filter((name) => name.startsWith("backup.partial-"));
  assert.deepEqual(leftovers, []);
});
