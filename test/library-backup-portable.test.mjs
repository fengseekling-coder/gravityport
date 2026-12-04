import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fsPromises, { copyFile, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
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
  await store.createAsset({ assetId: "video", imagePath: videoSource });
  const poster = await sharp({ create: { width: 10, height: 10, channels: 3, background: "#127ac0" } }).png().toBuffer();
  const video = await store.saveVideoPoster("default", "video", poster);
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
