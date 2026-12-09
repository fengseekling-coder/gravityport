import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CURATION_NOTE_MAX_LENGTH, normalizeAssetCuration } from "../lib/asset-curation.mjs";
import { createAssetStore } from "../lib/asset-store.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+1CBR3wAAAABJRU5ErkJggg==", "base64");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "mosa-curation-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const projectRoot = join(root, "project");
  const sourceDir = join(projectRoot, "generated-images");
  await mkdir(sourceDir, { recursive: true });
  const sourcePath = join(sourceDir, "asset.png");
  await writeFile(sourcePath, PIXEL);
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir: join(root, "library") });
  t.after(() => store.close());
  const asset = await store.createAsset({ assetId: "curated-asset", imagePath: sourcePath, prompt: "original generation prompt", source: { type: "local-file" } });
  return { store, asset };
}

test("curation normalization is explicit and bounded", () => {
  const normalized = normalizeAssetCuration({ curated: 1, note: `  ${"x".repeat(CURATION_NOTE_MAX_LENGTH + 20)}  ` });
  assert.equal(normalized.curated, false);
  assert.equal(normalized.curation_note.length, CURATION_NOTE_MAX_LENGTH);
});

test("SQLite curation persists, is searchable, and does not create a recipe snapshot", async (t) => {
  const { store, asset } = await fixture(t);
  const before = await store.getRecipeSnapshotHistory(asset.project_id, asset.id);
  const updated = await store.updateCuration(asset.project_id, asset.id, {
    curated: true,
    curation_note: "Excellent silhouette; reuse composition, avoid the lettering.",
  });
  assert.equal(updated.curated, true);
  assert.equal(updated.curation_note, "Excellent silhouette; reuse composition, avoid the lettering.");

  const after = await store.getRecipeSnapshotHistory(asset.project_id, asset.id);
  assert.equal(after.snapshots.length, before.snapshots.length, "curation must not be recorded as a recipe edit");

  const search = await store.listAssetPage({ projectId: asset.project_id, query: "excellent silhouette", limit: 20 });
  assert.deepEqual(search.assets.map((item) => item.id), [asset.id]);
});

test("SQLite curation PATCH keeps fields the caller leaves out", async (t) => {
  const { store, asset } = await fixture(t);
  await store.updateCuration(asset.project_id, asset.id, { curated: true, curation_note: "first" });
  const noteOnly = await store.updateCuration(asset.project_id, asset.id, { curation_note: "second" });
  assert.equal(noteOnly.curated, true, "saving a note alone must not clear 整理好");
  assert.equal(noteOnly.curation_note, "second");
  const flagOnly = await store.updateCuration(asset.project_id, asset.id, { curated: false });
  assert.equal(flagOnly.curated, false);
  assert.equal(flagOnly.curation_note, "second", "toggling 整理好 must not clear the note");
  const cleared = await store.updateCuration(asset.project_id, asset.id, { curation_note: "" });
  assert.equal(cleared.curation_note, "");
});

test("a note over the limit is refused by the store and the stored note stays, a padded one at the limit is saved", async (t) => {
  const { store, asset } = await fixture(t);
  await store.updateCuration(asset.project_id, asset.id, { curation_note: "kept" });
  for (const field of ["curation_note", "note"]) {
    await assert.rejects(
      store.updateCuration(asset.project_id, asset.id, { [field]: `${"x".repeat(CURATION_NOTE_MAX_LENGTH)}!` }),
      (error) => error.code === "NOTE_TOO_LONG" && error.statusCode === 400,
      field,
    );
  }
  assert.equal((await store.getAsset(asset.project_id, asset.id)).curation_note, "kept");
  const exact = await store.updateCuration(asset.project_id, asset.id, { curation_note: `  ${"x".repeat(CURATION_NOTE_MAX_LENGTH)}\n ` });
  assert.equal(exact.curation_note.length, CURATION_NOTE_MAX_LENGTH);
  const flagOnly = await store.updateCuration(asset.project_id, asset.id, { curated: true });
  assert.equal(flagOnly.curation_note.length, CURATION_NOTE_MAX_LENGTH, "a write without a note keeps a note at the limit");
});

test("the JSON backend refuses an over-long note too", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-curation-json-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  await mkdir(join(root, "generated-images"), { recursive: true });
  const sourcePath = join(root, "generated-images", "asset.png");
  await writeFile(sourcePath, PIXEL);
  const store = createAssetStore({ projectRoot: root, managerDir: join(root, "mosa") });
  t.after(() => store.close?.());
  const asset = await store.createAsset({ assetId: "json-note", imagePath: sourcePath, prompt: "json" });
  // The JSON backend does not keep notes at all (its metadata has no such field); it only has to refuse like the other backend.
  await assert.rejects(
    store.updateCuration(asset.project_id, asset.id, { curation_note: "x".repeat(CURATION_NOTE_MAX_LENGTH + 1) }),
    (error) => error.code === "NOTE_TOO_LONG" && error.statusCode === 400,
  );
  await store.updateCuration(asset.project_id, asset.id, { curation_note: "x".repeat(CURATION_NOTE_MAX_LENGTH) });
});

test("the general metadata update refuses an over-long note too, and the stored note stays", async (t) => {
  const { store, asset } = await fixture(t);
  await store.updateCuration(asset.project_id, asset.id, { curation_note: "kept" });
  await assert.rejects(
    store.updateMetadata(asset.project_id, asset.id, { curation_note: "x".repeat(CURATION_NOTE_MAX_LENGTH + 1), rating: 4 }),
    (error) => error.code === "NOTE_TOO_LONG" && error.statusCode === 400,
  );
  const after = await store.getAsset(asset.project_id, asset.id);
  assert.equal(after.curation_note, "kept");
  assert.equal(after.rating, 0, "nothing else of the refused write was applied");
  const fits = await store.updateMetadata(asset.project_id, asset.id, { curation_note: "y".repeat(CURATION_NOTE_MAX_LENGTH) });
  assert.equal(fits.curation_note.length, CURATION_NOTE_MAX_LENGTH);
});
