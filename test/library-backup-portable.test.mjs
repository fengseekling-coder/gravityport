import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import fsPromises, { copyFile, cp, lstat, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import sharp from "sharp";

import { createLibraryBackup, restoreLibraryBackup, verifyLibraryBackup } from "../lib/library-backup.js";
import { createReferenceAttachmentStore } from "../lib/reference-attachment-store.js";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

// Two backup guarantees:
//   1. A backup is portable. Renamed, or carried to another directory or
//      disk, it still verifies and restores, although its database snapshot
//      spells every path under the directory it was first written to.
//   2. A backup holds the database snapshot and the media and attachments it
//      references. Pending imports, deletion staging and stray files stay out.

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
  const root = await mkdtemp(join(await realpath(tmpdir()), "mosa-backup-portable-"));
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
  const { attachment } = await references.save({
    projectId: "default", bytes: ONE_PIXEL_PNG, extension: ".png", mimeType: "image/png", width: 1, height: 1,
    provider: "chatgpt", capturedAt: "2026-09-17T20:00:00.000Z", generationContextId: "portable-backup-reference",
  });
  return { root, projectRoot, managerDir, libraryDir, store, firstBytes, secondBytes, attachment };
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
  // The attachment was captured but never referenced by the snapshot.
  assert.deepEqual(await createReferenceAttachmentStore(restoredDir).list("default"), []);
}

test("a backup verifies and restores after moving to the parent of its recorded location", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir } = library;
  const movedBackup = join(root, "backups");
  const backupDir = join(movedBackup, "nightly");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  await rename(backupDir, join(root, "in-transit"));
  await rm(movedBackup, { recursive: true });
  await rename(join(root, "in-transit"), movedBackup);
  const verified = await verifyLibraryBackup({ backupDir: movedBackup });
  assert.equal(verified.ok, true, JSON.stringify(verified.failures));
  const restoredDir = join(root, "restored");
  await restoreLibraryBackup({ backupDir: movedBackup, destinationDir: restoredDir });
  await assertRestoredLibrary(t, { ...library, restoredDir, elsewhere: [backupDir, movedBackup, libraryDir] });
  const nestedBackup = join(backupDir, "nested", "renamed");
  await rename(movedBackup, join(root, "in-transit"));
  await mkdir(join(nestedBackup, ".."), { recursive: true });
  await rename(join(root, "in-transit"), nestedBackup);
  assert.equal((await verifyLibraryBackup({ backupDir: nestedBackup })).ok, true);
  const nestedRestore = join(root, "restored-nested");
  await restoreLibraryBackup({ backupDir: nestedBackup, destinationDir: nestedRestore });
  await assertRestoredLibrary(t, { ...library, restoredDir: nestedRestore, elsewhere: [backupDir, nestedBackup, libraryDir] });
});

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

test("a v1 backup with an empty WAL and an unlisted SQLite shared-memory file still verifies and restores", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const databasePath = join(backupDir, "mosa.db");
  const database = new Database(databasePath);
  database.pragma("journal_mode = WAL");
  database.close();
  const dbBytes = await readFile(databasePath);
  const manifestPath = join(backupDir, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const dbEntry = manifest.files.find((entry) => entry.path === "mosa.db");
  dbEntry.size = dbBytes.length;
  dbEntry.sha256 = sha256(dbBytes);
  await writeFile(manifestPath, JSON.stringify(manifest));

  // Older verification opened the WAL-mode database read-only after writing
  // the manifest. SQLite leaves these two auxiliary files behind.
  const reader = new Database(databasePath, { readonly: true, fileMustExist: true });
  reader.pragma("integrity_check");
  reader.close();
  assert.equal((await stat(`${databasePath}-wal`)).size, 0);
  assert.ok((await stat(`${databasePath}-shm`)).size > 0);
  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  const restoredDir = join(library.root, "restored");
  await restoreLibraryBackup({ backupDir, destinationDir: restoredDir });
  const restoredDb = new Database(join(restoredDir, "mosa.db"), { readonly: true, fileMustExist: true });
  try {
    assert.equal(restoredDb.pragma("journal_mode", { simple: true }), "delete");
  } finally {
    restoredDb.close();
  }
  await assertRestoredLibrary(t, { ...library, restoredDir, elsewhere: [backupDir, library.libraryDir] });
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
  const original = manifest.files.find((entry) => entry.path.split(/[\\/]/).includes("original"));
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
    .run(row.original_path.replace(resolve(backupDir), join(root, "moved2")));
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

test("a backup includes only snapshot media, referenced attachments and library metadata", async (t) => {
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
  // Eligibility comes from the snapshot, even in a legacy media directory.
  const referencedLegacy = join(projectDir, "images", "still-referenced.png");
  await mkdir(join(referencedLegacy, ".."), { recursive: true });
  await writeFile(referencedLegacy, library.secondBytes);
  writer.prepare("UPDATE assets SET original_path = ? WHERE id = 'second'").run(referencedLegacy);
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
  await leave(join(projectDir, "images", "old.png"), "left over from JSON migration");
  await leave(join(projectDir, "metadata", "old.json"), "superseded project metadata");

  const references = createReferenceAttachmentStore(libraryDir);
  const { attachment: used } = await references.save({
    projectId: "default", bytes: marked("referenced attachment"), extension: ".png", mimeType: "image/png",
  });
  // The reference appears only in generation history, not on the asset.
  await library.store.recordGenerationEvent({
    project_id: "default", output_asset_id: "first", provider: "chatgpt",
    capture_context_id: "backup-scoped-reference",
    references: [{ asset_id: used.id, attachment_url: used.attachment_url, sha256: used.content_sha256 }],
  });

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
    assert.ok(names.includes("mosa.db"));
    assert.ok(names.includes(".sqlite-migration-completed"));
    assert.deepEqual((await createReferenceAttachmentStore(tree).list("default")).map((item) => item.id), [used.id]);
    assert.deepEqual(await readFile(join(tree, "reference-attachments", "default", "files", used.file_name)), marked("referenced attachment"));
    assert.equal(names.includes(join("reference-attachments", "default", "files", library.attachment.file_name)), false);
    assert.deepEqual(await readFile(join(tree, "assets", "default", "images", "still-referenced.png")), library.secondBytes);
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

function mockFs(t, name, replacement) {
  const original = fsPromises[name];
  const mocked = t.mock.method(fsPromises, name, (...args) => replacement(original, ...args));
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

async function assertNoPartialDirectory(root, name) {
  const siblings = await readdir(root);
  assert.equal(siblings.includes(name), false);
  assert.deepEqual(siblings.filter((entry) => entry.startsWith(`${name}.partial-`)), []);
}

test("backup fails if a snapshot reference is pruned after the SQLite backup completes", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  const writer = new Database(join(libraryDir, "mosa.db"));
  t.after(() => writer.close());
  const update = writer.prepare("UPDATE assets SET metadata_json = json_set(metadata_json, '$.references', json(?)) WHERE id = 'first'");
  update.run(JSON.stringify([{ reference_id: attachment.id, sha256: attachment.content_sha256 }]));
  const originalBackup = Database.prototype.backup;
  let pruned = false;
  t.mock.method(Database.prototype, "backup", async function (...args) {
    const result = await originalBackup.apply(this, args);
    update.run("[]");
    const projectDir = join(libraryDir, "reference-attachments", "default");
    await rm(join(projectDir, "files", attachment.file_name));
    await writeFile(join(projectDir, "index.json"), "[]\n");
    pruned = true;
    return result;
  });
  await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(root, "backup") }), /reference attachment/i);
  assert.equal(pruned, true);
  await assertNoPartialDirectory(root, "backup");
});

test("verifying a backup rejects a snapshot reference missing from both its index and manifest", async (t) => {
  const library = await makeLibrary(t);
  const { root, store, attachment } = library;
  await store.recordGenerationEvent({
    project_id: "default", output_asset_id: "first", provider: "chatgpt",
    capture_context_id: "backup-lost-reference",
    references: [{ asset_id: attachment.id, attachment_url: attachment.attachment_url, sha256: attachment.content_sha256 }],
  });
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const manifestPath = join(backupDir, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.deepEqual(manifest.missingAtSource, []);
  await rm(join(backupDir, "reference-attachments"), { recursive: true });
  manifest.files = manifest.files.filter((entry) => !entry.path.startsWith("reference-attachments"));
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.equal((await verifyLibraryBackup({ backupDir })).ok, false);
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: join(root, "restore") }), /Backup verification failed/);
  await assertNoPartialDirectory(root, "restore");
});

test("manifest rejects dot segments, empty segments, absolute paths and duplicate entries", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const manifestPath = join(backupDir, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const entry = manifest.files.find((item) => item.path === "mosa.db");
  const destinationDir = join(library.root, "restore");
  for (const path of ["./mosa.db", "assets/../mosa.db", "assets//../mosa.db", "/mosa.db", "mosa.db/.", "mosa.db"]) {
    await t.test(path, async () => {
      await writeFile(manifestPath, JSON.stringify({ ...manifest, files: [...manifest.files, { ...entry, path }] }));
      assert.equal((await verifyLibraryBackup({ backupDir })).ok, false);
      await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir }), /Backup verification failed/);
      await assertNoPartialDirectory(library.root, "restore");
    });
  }
});

test("verification and restore refuse a symlink in a source file's parent chain", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const outside = join(library.root, "outside");
  await rename(join(backupDir, "assets"), outside);
  await symlink(outside, join(backupDir, "assets"), "dir");
  assert.equal((await verifyLibraryBackup({ backupDir })).ok, false);
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: join(library.root, "restore") }), /Backup verification failed/);
  await assertNoPartialDirectory(library.root, "restore");
});

test("restore copies only entries from the one manifest it verified", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const manifestPath = join(backupDir, "backup-manifest.json");
  const extraPath = join(backupDir, "unverified.txt");
  await writeFile(extraPath, "unverified");
  let reads = 0;
  mockFs(t, "readFile", async (original, path, ...args) => {
    const result = await original(path, ...args);
    if (path !== manifestPath || ++reads === 1) return result;
    const manifest = JSON.parse(result);
    manifest.files.push({ path: basename(extraPath), size: 10, sha256: sha256("unverified") });
    return JSON.stringify(manifest);
  });
  const restoredDir = join(library.root, "restore");
  await restoreLibraryBackup({ backupDir, destinationDir: restoredDir });
  assert.equal(reads, 1);
  await assert.rejects(stat(join(restoredDir, basename(extraPath))), { code: "ENOENT" });
});

test("restore refuses to overwrite a file that appears before the exclusive copy", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  const restoredDir = join(library.root, "restore");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  let injected = false;
  mockFs(t, "copyFile", async (original, from, to, ...args) => {
    if (!injected && to.startsWith(`${restoredDir}.partial-`)) {
      await writeFile(to, "occupied");
      injected = true;
    }
    return original(from, to, ...args);
  });
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: restoredDir }), { code: "EEXIST" });
  assert.equal(injected, true);
  await assertNoPartialDirectory(library.root, "restore");
});

test("restoring to the recorded location refuses a missing video cover even if its manifest entry is gone", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, store } = library;
  const videoSource = join(library.projectRoot, "generated-images", "video.mp4");
  await copyFile(join(import.meta.dirname, "fixtures", "video-poster", "black-intro.mp4"), videoSource);
  const created = await store.createAsset({ assetId: "video", imagePath: videoSource });
  const poster = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#127ac0" } }).png().toBuffer();
  const video = await store.saveVideoPoster("default", "video", poster, {
    contentVersion: new URL(created.image_url, "http://localhost").searchParams.get("v"),
  });
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const moved = join(root, "moved");
  await rename(backupDir, moved);
  const relativeCover = relative(libraryDir, video.thumbnail_path).split(sep).join("/");
  const manifestPath = join(moved, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(manifest.files.some((entry) => entry.path === relativeCover));
  manifest.files = manifest.files.filter((entry) => entry.path !== relativeCover);
  await rm(join(moved, relativeCover));
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(restoreLibraryBackup({ backupDir: moved, destinationDir: backupDir }));
  await assertNoPartialDirectory(root, "backup");
});

test("restore rejects same-size corruption introduced during the staging copy", async (t) => {
  const library = await makeLibrary(t);
  const { root } = library;
  const backupDir = join(root, "backup");
  const restoredDir = join(root, "restore");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  let corrupted = false;
  mockFs(t, "copyFile", async (original, from, to, ...args) => {
    await original(from, to, ...args);
    if (to.startsWith(`${restoredDir}.partial-`) && basename(to) === ".sqlite-migration-completed") {
      const bytes = await readFile(to);
      bytes[0] ^= 0xff;
      await writeFile(to, bytes);
      corrupted = true;
    }
  });
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: restoredDir }), /integrity|sha256/i);
  assert.equal(corrupted, true);
  await assertNoPartialDirectory(root, "restore");
});

test("restore publishes only after the staged database names the final library", async (t) => {
  const library = await makeLibrary(t);
  const { root } = library;
  const backupDir = join(root, "backup");
  const restoredDir = join(root, "restore");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  let recordedPath;
  mockFs(t, "rename", async (original, from, to) => {
    if (to === restoredDir) {
      const database = new Database(join(from, "mosa.db"), { readonly: true, fileMustExist: true });
      try {
        recordedPath = database.prepare("SELECT original_path FROM assets WHERE id = 'first'").get().original_path;
      } finally {
        database.close();
      }
    }
    return original(from, to);
  });
  await restoreLibraryBackup({ backupDir, destinationDir: restoredDir });
  assert.ok(recordedPath?.startsWith(`${restoredDir}${sep}`), recordedPath);
});

test("an in-progress restore copy failure leaves no destination or staging directory", async (t) => {
  const library = await makeLibrary(t);
  const { root } = library;
  const backupDir = join(root, "backup");
  const restoredDir = join(root, "restore");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  let copies = 0;
  mockFs(t, "copyFile", async (original, from, to, ...args) => {
    if (to.startsWith(`${restoredDir}.partial-`) && ++copies === 2) {
      throw Object.assign(new Error("simulated copy failure"), { code: "ENOSPC" });
    }
    return original(from, to, ...args);
  });
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: restoredDir }), { code: "ENOSPC" });
  assert.equal(copies, 2);
  await assertNoPartialDirectory(root, "restore");
});

test("restore reports both copy and staging cleanup failures", async (t) => {
  const library = await makeLibrary(t);
  const { root } = library;
  const backupDir = join(root, "backup");
  const restoredDir = join(root, "restore");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  mockFs(t, "copyFile", async () => { throw new Error("simulated copy failure"); });
  mockFs(t, "rm", async (original, path, options) => {
    if (path.startsWith(`${restoredDir}.partial-`)) throw new Error("simulated cleanup failure");
    return original(path, options);
  });
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: restoredDir }), (error) => {
    assert.match(error.message, /simulated copy failure/);
    assert.match(error.message, /simulated cleanup failure/);
    return true;
  });
  await assert.rejects(stat(restoredDir), { code: "ENOENT" });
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

function editDatabase(root, edit) {
  const database = new Database(join(root, "mosa.db"), { fileMustExist: true });
  try {
    return edit(database);
  } finally {
    database.close();
  }
}

function attachmentReference(attachment) {
  return { reference_id: attachment.id, attachment_url: attachment.attachment_url, sha256: attachment.content_sha256 };
}

function setAssetReferences(root, references) {
  editDatabase(root, (database) => database.prepare(
    "UPDATE assets SET metadata_json = json_set(metadata_json, '$.references', json(?)) WHERE id = 'first'",
  ).run(JSON.stringify(references)));
}

function updateRecipeReferences(database, references) {
  const result = database.prepare(
    "UPDATE recipe_snapshots SET references_json = ? WHERE rowid = (SELECT MIN(rowid) FROM recipe_snapshots)",
  ).run(references);
  assert.equal(result.changes, 1);
}

async function describeFile(root, path) {
  const bytes = await readFile(join(root, path));
  return { path, size: bytes.length, sha256: sha256(bytes) };
}

async function updateManifest(backupDir, update) {
  const path = join(backupDir, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  await update(manifest);
  await writeFile(path, JSON.stringify(manifest));
}

async function refreshManifestEntry(backupDir, path) {
  await updateManifest(backupDir, async (manifest) => {
    Object.assign(manifest.files.find((entry) => entry.path === path), await describeFile(backupDir, path));
  });
}

test("backup and restore preserve the original destination and migration errors", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const occupied = join(library.root, "occupied");
  await writeFile(occupied, "keep");
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: occupied }), {
    message: "destination already exists and is not a normal directory",
  });
  assert.equal(await readFile(occupied, "utf8"), "keep");
  editDatabase(library.libraryDir, (database) => database.prepare(
    "UPDATE library_meta SET value = 'unmigrated' WHERE key = 'migration_state'",
  ).run());
  await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(library.root, "unmigrated") }), {
    message: "Source library migration is not complete (migration_state: unmigrated). Run `gravityport migrate` on this library before backing it up.",
  });
});

test("a symlink to a moved backup root works for verification and restoration", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  const moved = join(library.root, "moved");
  const link = join(library.root, "backup-link");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  await rename(backupDir, moved);
  await symlink(moved, link, "dir");
  const report = await verifyLibraryBackup({ backupDir: link });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.equal(report.backupDir, link);
  const restoredDir = join(library.root, "restore");
  await restoreLibraryBackup({ backupDir: link, destinationDir: restoredDir });
  await assertRestoredLibrary(t, { ...library, restoredDir, elsewhere: [backupDir, moved, link] });
});

test("backup records references whose index entries or files were absent at the start", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment, store } = library;
  const references = createReferenceAttachmentStore(libraryDir);
  const { attachment: kept } = await references.save({
    projectId: "default", bytes: marked("kept"), extension: ".png", mimeType: "image/png",
  });
  const absentId = "ref-" + "a".repeat(24);
  await store.recordGenerationEvent({
    project_id: "default", output_asset_id: "first", provider: "chatgpt",
    capture_context_id: "missing-at-source", references: [{ reference_id: absentId }],
  });
  setAssetReferences(libraryDir, [attachmentReference(attachment), attachmentReference(kept)]);
  await rm(join(libraryDir, "reference-attachments", "default", "files", attachment.file_name));
  const backupDir = join(root, "backup");
  const created = await createLibraryBackup({ ...library, destinationDir: backupDir });
  const missing = created.missingAtSource;
  assert.deepEqual(new Set(missing.map((entry) => entry.id)), new Set([absentId, attachment.id]));
  assert.deepEqual(missing.find((entry) => entry.id === attachment.id).sources, [
    { table: "assets", rowId: "first", column: "metadata_json" },
  ]);
  assert.equal(missing.find((entry) => entry.id === absentId).sources[0].table, "generation_events");
  const manifest = JSON.parse(await readFile(join(backupDir, "backup-manifest.json"), "utf8"));
  assert.deepEqual(manifest.missingAtSource, missing);
  assert.deepEqual((await createReferenceAttachmentStore(backupDir).list("default")).map(({ id }) => id), [kept.id]);
  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.deepEqual(report.missingAtSource, missing);
  const restoredDir = join(root, "restore");
  const restored = await restoreLibraryBackup({ backupDir, destinationDir: restoredDir });
  assert.deepEqual(restored.missingAtSource, missing);
  assert.deepEqual((await createReferenceAttachmentStore(restoredDir).list("default")).map(({ id }) => id), [kept.id]);

  for (const entries of [[], missing.slice(1), [...missing, { ...missing[0], id: kept.id }]]) {
    await updateManifest(backupDir, (manifest) => { manifest.missingAtSource = entries; });
    assert.equal((await verifyLibraryBackup({ backupDir })).ok, false);
  }
});

test("legacy backups without a missing attachment declaration verify and restore with warnings", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  const reference = attachmentReference(attachment);
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  setAssetReferences(backupDir, [reference]);
  await refreshManifestEntry(backupDir, "mosa.db");
  await updateManifest(backupDir, (manifest) => { delete manifest.missingAtSource; });

  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  const restored = await restoreLibraryBackup({ backupDir, destinationDir: join(root, "restored") });
  const expected = [{
    reason: "legacy-missing-reference-attachment", projectId: "default",
    id: attachment.id, url: attachment.attachment_url, hash: attachment.content_sha256,
    sources: [{ table: "assets", rowId: "first", column: "metadata_json" }],
  }];
  for (const result of [report, restored]) {
    assert.deepEqual(result.warnings, expected);
    assert.deepEqual(result.missingAtSource, []);
  }
});

test("backup binds attachment enumeration and database copying to the same read view", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  setAssetReferences(libraryDir, [attachmentReference(attachment)]);
  const original = Database.prototype.backup;
  let updated = false;
  t.mock.method(Database.prototype, "backup", async function (...args) {
    setAssetReferences(libraryDir, []);
    updated = true;
    return original.apply(this, args);
  });
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  assert.equal(updated, true);
  assert.deepEqual((await createReferenceAttachmentStore(backupDir).list("default")).map(({ id }) => id), [attachment.id]);
  editDatabase(backupDir, (database) => assert.deepEqual(
    JSON.parse(database.prepare("SELECT metadata_json FROM assets WHERE id = 'first'").get().metadata_json).references,
    [attachmentReference(attachment)],
  ));
});

test("invalid reference JSON produces per-row warnings and does not hide valid rows", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, store, attachment } = library;
  await store.recordGenerationEvent({
    project_id: "default", output_asset_id: "first", provider: "chatgpt", capture_context_id: "malformed",
    references: [],
  });
  editDatabase(libraryDir, (database) => {
    database.prepare("UPDATE assets SET metadata_json = ?, business_fields_json = ?, source_json = ? WHERE id = 'first'")
      .run('{"references":"not an array"}', '{"references":[42]}', "not JSON");
    database.prepare("UPDATE assets SET metadata_json = ? WHERE id = 'second'")
      .run(JSON.stringify({ references: [attachmentReference(attachment)] }));
    database.prepare("UPDATE generation_events SET references_json = ?").run("[");
    updateRecipeReferences(database, "{}");
  });
  const backupDir = join(root, "backup");
  const created = await createLibraryBackup({ ...library, destinationDir: backupDir });
  assert.deepEqual(created.warnings.map(({ table, column }) => [table, column]).sort(), [
    ["assets", "business_fields_json"], ["assets", "metadata_json"], ["assets", "source_json"],
    ["generation_events", "references_json"], ["recipe_snapshots", "references_json"],
  ]);
  assert.ok(created.warnings.every(({ projectId, rowId }) => projectId === "default" && rowId));
  assert.deepEqual((await createReferenceAttachmentStore(backupDir).list("default")).map(({ id }) => id), [attachment.id]);
  const verified = await verifyLibraryBackup({ backupDir });
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.warnings, created.warnings);
  const restored = await restoreLibraryBackup({ backupDir, destinationDir: join(root, "restore") });
  assert.deepEqual(restored.warnings, created.warnings);
});

test("new backups leave external preview, medium and thumbnail paths untouched", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir } = library;
  const outside = join(root, "outside.png");
  await writeFile(outside, marked("external derivative"));
  editDatabase(libraryDir, (database) => database.prepare(
    "UPDATE assets SET preview_path = ?, medium_path = ?, thumbnail_path = ? WHERE id = 'first'",
  ).run(outside, outside, outside));
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  assert.equal((await hashesUnder(backupDir)).has(sha256(marked("external derivative"))), false);
  await rm(outside);
  const restoredDir = join(root, "restore");
  await restoreLibraryBackup({ backupDir, destinationDir: restoredDir });
  editDatabase(restoredDir, (database) => assert.deepEqual(
    database.prepare("SELECT preview_path, medium_path, thumbnail_path FROM assets WHERE id = 'first'").get(),
    { preview_path: outside, medium_path: outside, thumbnail_path: outside },
  ));
});

test("old backups restore with unused attachments, legacy images, external derived paths and legacy filenames", async (t) => {
  const { root, libraryDir, attachment } = await makeLibrary(t);
  const recordedRoot = join(root, "recorded");
  const backupDir = join(root, "carried");
  await mkdir(backupDir);
  const source = new Database(join(libraryDir, "mosa.db"), { readonly: true, fileMustExist: true });
  try {
    await source.backup(join(backupDir, "mosa.db"));
  } finally {
    source.close();
  }
  const media = editDatabase(backupDir, (database) => {
    const rows = database.prepare("SELECT id, original_path FROM assets ORDER BY id").all();
    const external = join(root, "unavailable-preview.png");
    database.pragma("journal_mode = DELETE");
    database.prepare("UPDATE assets SET preview_path = ?, medium_path = ?, thumbnail_path = ? WHERE id = 'first'")
      .run(external, external, external);
    const update = database.prepare("UPDATE assets SET original_path = ? WHERE id = ?");
    return rows.map(({ id, original_path: path }) => {
      const filename = id === "second" && sep !== "\\" ? "old\\name.png" : basename(path);
      const entry = `assets/default/original/${filename}`;
      update.run(join(recordedRoot, entry), id);
      return [entry, path];
    });
  });
  const indexPath = "reference-attachments/default/index.json";
  const attachmentPath = `reference-attachments/default/files/${attachment.file_name}`;
  const entries = new Map([...media, [indexPath, join(libraryDir, indexPath)], [attachmentPath, join(libraryDir, attachmentPath)]]);
  for (const [entry, sourcePath] of entries) {
    await mkdir(dirname(join(backupDir, entry)), { recursive: true });
    await copyFile(sourcePath, join(backupDir, entry));
  }
  const legacyImage = "assets/default/images/old.png";
  await mkdir(dirname(join(backupDir, legacyImage)), { recursive: true });
  await writeFile(join(backupDir, legacyImage), marked("migration remnant"));
  const marker = ".sqlite-migration-completed";
  await writeFile(join(backupDir, marker), "completed\n");
  const paths = ["mosa.db", marker, legacyImage, ...entries.keys()];
  await writeFile(join(backupDir, "backup-manifest.json"), JSON.stringify({
    format: "mosa-library-backup-v1", createdAt: new Date().toISOString(),
    files: await Promise.all(paths.map((path) => describeFile(backupDir, path))),
  }));
  const verified = await verifyLibraryBackup({ backupDir });
  assert.equal(verified.ok, true, JSON.stringify(verified.failures));
  const restoredDir = join(root, "restore");
  await restoreLibraryBackup({ backupDir, destinationDir: restoredDir });
  assert.deepEqual(await readFile(join(restoredDir, legacyImage)), marked("migration remnant"));
  assert.deepEqual((await createReferenceAttachmentStore(restoredDir).list("default")).map(({ id }) => id), [attachment.id]);
  for (const [entry, sourcePath] of media) assert.deepEqual(await readFile(join(restoredDir, entry)), await readFile(sourcePath));
  editDatabase(restoredDir, (database) => {
    const stored = database.prepare("SELECT original_path FROM assets WHERE id = 'second'").get().original_path;
    assert.equal(stored, join(restoredDir, media.at(-1)[0]));
  });
});

test("verification warns about case aliases while restore refuses collisions on insensitive volumes", async (t) => {
  const library = await makeLibrary(t);
  const { root } = library;
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const path = "mosa.db";
  const alias = "MOSA.DB";
  const insensitive = await stat(join(backupDir, alias)).then(() => true, () => false);
  if (!insensitive) await copyFile(join(backupDir, path), join(backupDir, alias));
  await updateManifest(backupDir, async (manifest) => { manifest.files.push(await describeFile(backupDir, alias)); });
  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some((warning) => warning.reason === "case-insensitive-path-conflict"
    && warning.paths.includes(path) && warning.paths.includes(alias)));
  const restore = restoreLibraryBackup({ backupDir, destinationDir: join(root, "restore") });
  if (insensitive) {
    await assert.rejects(restore, { code: "EEXIST" });
    await assertNoPartialDirectory(root, "restore");
  } else {
    await restore;
  }
});

test("verification rejects duplicate attachment index entries even when the index hash matches", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  setAssetReferences(libraryDir, [attachmentReference(attachment)]);
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const indexPath = "reference-attachments/default/index.json";
  const items = JSON.parse(await readFile(join(backupDir, indexPath), "utf8"));
  await writeFile(join(backupDir, indexPath), JSON.stringify([items[0], items[0]]));
  await refreshManifestEntry(backupDir, indexPath);
  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, false);
  assert.match(JSON.stringify(report.failures), /Duplicate reference attachment index entry/);
});

test("verification rejects an attachment ID paired with another indexed attachment URL", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  const { attachment: other } = await createReferenceAttachmentStore(libraryDir).save({
    projectId: "default", bytes: marked("other attachment"), extension: ".png", mimeType: "image/png",
  });
  const reference = attachmentReference(attachment);
  const otherReference = attachmentReference(other);
  setAssetReferences(libraryDir, [reference, otherReference]);
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  setAssetReferences(backupDir, [{ ...reference, attachment_url: otherReference.attachment_url }, otherReference]);
  await refreshManifestEntry(backupDir, "mosa.db");
  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, false);
  assert.match(JSON.stringify(report.failures), /Snapshot reference attachment ID and URL disagree/);
});

test("attachment digest must agree with both its reference and its manifest entry", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  const backupDir = join(root, "backup");
  const reference = attachmentReference(attachment);
  setAssetReferences(libraryDir, [reference]);
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  setAssetReferences(backupDir, [{ ...reference, sha256: "f".repeat(64) }]);
  await refreshManifestEntry(backupDir, "mosa.db");
  const disagreement = await verifyLibraryBackup({ backupDir });
  assert.equal(disagreement.ok, false);
  assert.match(JSON.stringify(disagreement.failures), /reference attachment digest mismatch/i);
  setAssetReferences(backupDir, [reference]);
  await refreshManifestEntry(backupDir, "mosa.db");
  const attachmentPath = `reference-attachments/default/files/${attachment.file_name}`;
  await writeFile(join(backupDir, attachmentPath), marked("changed attachment"));
  await refreshManifestEntry(backupDir, attachmentPath);
  const altered = await verifyLibraryBackup({ backupDir });
  assert.equal(altered.ok, false);
  assert.match(JSON.stringify(altered.failures), /Reference attachment hash mismatch|digest mismatch/);
});

test("an original rehashed in the manifest must still agree with its database record", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const path = (await filesUnder(backupDir)).find((path) => path.split(sep).includes("original")).split(sep).join("/");
  await writeFile(join(backupDir, path), marked("changed original"));
  await refreshManifestEntry(backupDir, path);
  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, false);
  assert.ok(report.failures.some(({ reason }) => reason === "content-hash-mismatch"));
});

test("backup rejects a source modified during copying even when the copied bytes match", async (t) => {
  const library = await makeLibrary(t);
  await mkdir(library.store.thumbnailsDir("default"), { recursive: true });
  const thumbnail = join(library.store.thumbnailsDir("default"), "thumb.png");
  await writeFile(thumbnail, "original");
  editDatabase(library.libraryDir, (database) => database.prepare(
    "UPDATE assets SET thumbnail_path = ? WHERE id = 'first'",
  ).run(thumbnail));
  let changed = false;
  mockFs(t, "copyFile", async (copy, from, to, ...args) => {
    await copy(from, to, ...args);
    if (from === thumbnail) {
      await writeFile(from, "mutated!");
      changed = true;
    }
  });
  await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(library.root, "backup") }), /changed while copying/);
  assert.equal(changed, true);
  await assertNoPartialDirectory(library.root, "backup");
});

test("restore rehashes the database copy before applying any path rewrites", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  let changed = false;
  mockFs(t, "copyFile", async (copy, from, to, ...args) => {
    await copy(from, to, ...args);
    if (basename(to) === "mosa.db") {
      // Offset 60 is SQLite user_version, which does not affect integrity_check.
      const bytes = await readFile(to);
      bytes[63] ^= 1;
      await writeFile(to, bytes);
      changed = true;
    }
  });
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: join(library.root, "restore") }), /sha256 mismatch/);
  assert.equal(changed, true);
  await assertNoPartialDirectory(library.root, "restore");
});

test("restore refuses the backup root as the destination and rejects unlisted WAL data", async (t) => {
  const library = await makeLibrary(t);
  const backupDir = join(library.root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir: backupDir }), /must not contain one another/);
  await writeFile(join(backupDir, "mosa.db-wal"), "unexpected WAL data");
  const report = await verifyLibraryBackup({ backupDir });
  assert.equal(report.ok, false);
  assert.match(JSON.stringify(report.failures), /Unlisted SQLite sidecar: mosa\.db-wal/);
});

test("new backups reject case aliases and literal backslashes in file paths", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir } = library;
  const original = editDatabase(libraryDir, (database) => database.prepare(
    "SELECT original_path, content_sha256 FROM assets WHERE id = 'first'",
  ).get());
  const alias = join(dirname(original.original_path), basename(original.original_path).toUpperCase());
  if (!(await stat(alias).then(() => true, () => false))) await copyFile(original.original_path, alias);
  const assign = (path) => editDatabase(libraryDir, (database) => database.prepare(
    "UPDATE assets SET original_path = ?, content_sha256 = ? WHERE id = 'second'",
  ).run(path, original.content_sha256));
  assign(alias);
  const destinationDir = join(root, "backup");
  await assert.rejects(createLibraryBackup({ ...library, destinationDir }), /Non-portable backup path/);
  await assertNoPartialDirectory(root, "backup");
  if (sep !== "\\") {
    const backslash = join(dirname(original.original_path), "literal\\char.png");
    await copyFile(original.original_path, backslash);
    assign(backslash);
    await assert.rejects(createLibraryBackup({ ...library, destinationDir }), /Non-portable backup path/);
    await assertNoPartialDirectory(root, "backup");
  }
});

test("verification rejects symlink files and symlinks in the final parent directory", async (t) => {
  const library = await makeLibrary(t);
  const { root } = library;
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const original = join(backupDir, (await filesUnder(backupDir)).find((path) => path.split(sep).includes("original")));
  const destinationDir = join(root, "restore");
  for (const [path, type] of [[original, "file"], [dirname(original), "dir"]]) {
    let target = join(root, "outside-directory");
    if (type === "file") {
      // Match the symlink's lstat size to the target file size so neither the
      // size nor the hash check can stand in for the regular-file check.
      const prefix = relative(dirname(path), root) + sep;
      target = prefix + "x".repeat((await stat(path)).size - Buffer.byteLength(prefix));
    }
    const outside = resolve(dirname(path), target);
    const originalInfo = await stat(path);
    await rename(path, outside);
    await symlink(target, path, type);
    if (type === "file" && sep !== "\\") assert.equal((await lstat(path)).size, originalInfo.size);
    assert.equal((await verifyLibraryBackup({ backupDir })).ok, false);
    await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir }), /Backup verification failed/);
    await assertNoPartialDirectory(root, "restore");
    await rm(path);
    await rename(outside, path);
  }
});

test("attachments referenced exclusively by each asset JSON field or recipe snapshot enter the backup", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  const references = createReferenceAttachmentStore(libraryDir);
  const attachments = [attachment];
  for (const label of ["business fields", "source", "recipe"]) {
    const { attachment } = await references.save({
      projectId: "default", bytes: marked(label), extension: ".png", mimeType: "image/png",
    });
    attachments.push(attachment);
  }
  editDatabase(libraryDir, (database) => {
    const columns = ["metadata_json", "business_fields_json", "source_json"];
    for (const [index, column] of columns.entries()) {
      database.prepare(`UPDATE assets SET ${column} = json_set(${column}, '$.references', json(?)) WHERE id = 'first'`)
        .run(JSON.stringify([attachmentReference(attachments[index])]));
    }
    updateRecipeReferences(database, JSON.stringify([attachmentReference(attachments.at(-1))]));
  });
  const backupDir = join(root, "backup");
  await createLibraryBackup({ ...library, destinationDir: backupDir });
  const carried = await createReferenceAttachmentStore(backupDir).list("default");
  assert.deepEqual(new Set(carried.map(({ id }) => id)), new Set(attachments.map(({ id }) => id)));
});

test("publication refuses a destination that appeared as an empty directory during backup", async (t) => {
  const library = await makeLibrary(t);
  const { root } = library;
  const destinationDir = join(root, "backup");
  const original = Database.prototype.backup;
  let occupied;
  t.mock.method(Database.prototype, "backup", async function (...args) {
    const result = await original.apply(this, args);
    await mkdir(destinationDir);
    occupied = await stat(destinationDir);
    return result;
  });
  await assert.rejects(createLibraryBackup({ ...library, destinationDir }), /Destination appeared/);
  assert.equal((await stat(destinationDir)).ino, occupied.ino);
  assert.deepEqual(await readdir(destinationDir), []);
  assert.ok((await readdir(root)).every((name) => !name.startsWith("backup.partial-")));
});

for (const location of ["parent", "root"]) {
  test(`restore refuses a replaced staging ${location} even if it is still a directory`, async (t) => {
    const library = await makeLibrary(t);
    const { root } = library;
    const backupDir = join(root, "backup");
    const destinationDir = join(root, "restore");
    await createLibraryBackup({ ...library, destinationDir: backupDir });
    let injected = false;
    mockFs(t, "copyFile", async (copy, from, to, ...args) => {
      await copy(from, to, ...args);
      if (injected || !from.split(sep).includes("original")) return;
      let path = dirname(to);
      if (location === "root") while (!basename(path).startsWith("restore.partial-")) path = dirname(path);
      const moved = join(root, "replaced");
      await rename(path, moved);
      await cp(moved, path, { recursive: true });
      injected = true;
    });
    await assert.rejects(restoreLibraryBackup({ backupDir, destinationDir }), new RegExp(`staging ${location === "root" ? "directory" : "parent"} changed`));
    assert.equal(injected, true);
    await assertNoPartialDirectory(root, "restore");
  });
}

for (const change of ["file removed", "index pruned", "file rewritten"]) {
  test(`backup fails when an initially present attachment is ${change} after the database snapshot`, async (t) => {
    const library = await makeLibrary(t);
    const { root, libraryDir, attachment } = library;
    setAssetReferences(libraryDir, [attachmentReference(attachment)]);
    const original = Database.prototype.backup;
    let changed = false;
    t.mock.method(Database.prototype, "backup", async function (...args) {
      const result = await original.apply(this, args);
      const project = join(libraryDir, "reference-attachments", "default");
      const attachmentPath = join(project, "files", attachment.file_name);
      if (change === "file removed") await rm(attachmentPath);
      if (change === "index pruned") await writeFile(join(project, "index.json"), "[]\n");
      if (change === "file rewritten") {
        const bytes = await readFile(attachmentPath);
        bytes[bytes.length - 1] ^= 1;
        await writeFile(attachmentPath, bytes);
      }
      changed = true;
      return result;
    });
    await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(root, "backup") }),
      /reference attachment|ENOENT/i);
    assert.equal(changed, true);
    await assertNoPartialDirectory(root, "backup");
  });
}

test("backup rejects a prune that finishes while the initial attachment state is read", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  setAssetReferences(libraryDir, [attachmentReference(attachment)]);
  const project = join(libraryDir, "reference-attachments", "default");
  const path = join(project, "files", attachment.file_name);
  let pruned = false;
  mockFs(t, "lstat", async (inspect, candidate, ...args) => {
    if (!pruned && candidate === path) {
      await rm(path);
      await writeFile(join(project, "index.json"), "[]\n");
      pruned = true;
    }
    return inspect(candidate, ...args);
  });
  await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(root, "backup") }), /index changed during backup/i);
  assert.equal(pruned, true);
  await assertNoPartialDirectory(root, "backup");
});

test("backup rejects a prune between SQLite BEGIN and attachment planning", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  setAssetReferences(libraryDir, [attachmentReference(attachment)]);
  const project = join(libraryDir, "reference-attachments", "default");
  const execute = Database.prototype.exec;
  let pruned = false;
  t.mock.method(Database.prototype, "exec", function (sql) {
    const result = execute.call(this, sql);
    if (sql === "BEGIN" && !pruned) {
      rmSync(join(project, "files", attachment.file_name));
      writeFileSync(join(project, "index.json"), "[]");
      pruned = true;
    }
    return result;
  });
  await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(root, "backup") }), /reference attachment/i);
  assert.equal(pruned, true);
  await assertNoPartialDirectory(root, "backup");
});

test("backup rejects a prune that deletes the attachment before updating its index", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  setAssetReferences(libraryDir, [attachmentReference(attachment)]);
  const project = join(libraryDir, "reference-attachments", "default");
  const path = join(project, "files", attachment.file_name);
  let deleted = false;
  let indexReads = 0;
  mockFs(t, "lstat", async (inspect, candidate, ...args) => {
    if (!deleted && candidate === path) {
      await rm(path);
      deleted = true;
    }
    const result = await inspect(candidate, ...args);
    if (candidate === join(project, "index.json") && ++indexReads === 2) {
      await writeFile(candidate, "[]");
    }
    return result;
  });
  await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(root, "backup") }), /reference attachment/i);
  assert.equal(deleted, true);
  await assertNoPartialDirectory(root, "backup");
});

test("backup rechecks the attachment index baseline before copying attachment bytes", async (t) => {
  const library = await makeLibrary(t);
  const { root, libraryDir, attachment } = library;
  setAssetReferences(libraryDir, [attachmentReference(attachment)]);
  const project = join(libraryDir, "reference-attachments", "default");
  const indexPath = join(project, "index.json");
  const attachmentPath = join(project, "files", attachment.file_name);
  const backup = Database.prototype.backup;
  let changed = false;
  t.mock.method(Database.prototype, "backup", async function (...args) {
    const result = await backup.apply(this, args);
    await writeFile(indexPath, (await readFile(indexPath, "utf8")) + "\n");
    changed = true;
    return result;
  });
  let copied = false;
  mockFs(t, "copyFile", async (copy, from, ...args) => {
    if (from === attachmentPath) copied = true;
    return copy(from, ...args);
  });
  await assert.rejects(createLibraryBackup({ ...library, destinationDir: join(root, "backup") }), /index changed during backup/i);
  assert.equal(changed, true);
  assert.equal(copied, false);
  await assertNoPartialDirectory(root, "backup");
});
