import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import { replaceAssetShortTerms, syncAssetFtsEntry } from "../lib/sqlite-store/search-index.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

const TAG = "zqtagmark";
const CJK_TAG = "晨雾港口";

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), "mosa-search-text-tags-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sources = join(root, "generated-images");
  await mkdir(sources, { recursive: true });
  const files = [];
  for (const seed of [31, 32, 33, 34]) {
    const file = join(sources, `source-${seed}.png`);
    await writeFile(file, await uniquePngBytes(seed));
    files.push(file);
  }
  return { root, files };
}

function openStore(t, root) {
  const store = createSqliteAssetStore({
    projectRoot: root,
    managerDir: join(root, "mosa"),
    libraryDir: join(root, "library"),
    initializeFreshLibrary: true,
  });
  t.after(() => store.close());
  return store;
}

async function hits(store, query) {
  const page = await store.listAssetPage({ projectId: "default", query, limit: 20 });
  return page.assets.map((asset) => asset.id);
}

function withRawDatabase(root, task) {
  const database = new Database(sqliteDatabasePath(join(root, "library")));
  try {
    return task(database);
  } finally {
    database.close();
  }
}

async function taggedFixture(t) {
  const { root, files } = await makeRoot();
  const store = openStore(t, root);
  const tagged = await store.createAsset({ imagePath: files[0], fileName: "harbor.png" });
  const other = await store.createAsset({ imagePath: files[1], fileName: "other.png" });
  await store.updateMetadata("default", tagged.id, { tags: [TAG, CJK_TAG] });
  assert.deepEqual(await hits(store, TAG), [tagged.id], "tag search works right after tagging");
  return { root, files, store, tagged, other };
}

function assertStoredTags(root, assetId) {
  withRawDatabase(root, (database) => {
    const row = database.prepare("SELECT search_text FROM assets WHERE id = ?").get(assetId);
    assert.ok(row.search_text.includes(TAG) && row.search_text.includes(CJK_TAG), "stored search_text carries both tags");
  });
}

test("updateCuration keeps a tagged asset searchable by tag", async (t) => {
  const { root, store, tagged } = await taggedFixture(t);
  await store.updateCuration("default", tagged.id, { curation_note: "keep this composition" });
  assert.deepEqual(await hits(store, TAG), [tagged.id], "tag survives writing a note");
  assert.deepEqual(await hits(store, CJK_TAG), [tagged.id], "CJK tag survives writing a note");
  assert.deepEqual(await hits(store, "keep this composition"), [tagged.id], "the note itself is searchable");
  await store.updateCuration("default", tagged.id, { curated: true });
  assert.deepEqual(await hits(store, TAG), [tagged.id], "tag survives toggling the organized flag through updateCuration");
  assertStoredTags(root, tagged.id);
});

test("setAssetsCurated keeps tagged assets searchable by tag", async (t) => {
  const { root, store, tagged, other } = await taggedFixture(t);
  await store.setAssetsCurated("default", [tagged.id, other.id], true);
  assert.deepEqual(await hits(store, TAG), [tagged.id], "tag survives marking as organized");
  assert.deepEqual(await hits(store, CJK_TAG), [tagged.id], "CJK tag survives marking as organized");
  await store.setAssetsCurated("default", [tagged.id], false);
  assert.deepEqual(await hits(store, TAG), [tagged.id], "tag survives clearing organized");
  assertStoredTags(root, tagged.id);
});

test("replaceAssetMedia keeps a tagged asset searchable by tag", async (t) => {
  const { root, files, store, tagged } = await taggedFixture(t);
  await store.updateCuration("default", tagged.id, { curation_note: "keep this composition" });
  const replaced = await store.replaceAssetMedia("default", tagged.id, { imagePath: files[2] });
  assert.deepEqual([...replaced.tags].sort(), [TAG, CJK_TAG].sort(), "replacement keeps the tags on the asset");
  assert.deepEqual(await hits(store, TAG), [tagged.id], "tag survives replacing the media");
  assert.deepEqual(await hits(store, CJK_TAG), [tagged.id], "CJK tag survives replacing the media");
  assert.deepEqual(await hits(store, "keep this composition"), [tagged.id], "the note survives replacing the media");
  assertStoredTags(root, tagged.id);
});

test("opening a library repairs search text that lost its tags, only for the rows that differ", async (t) => {
  const { root, files } = await makeRoot();
  const first = openStore(t, root);
  const broken = await first.createAsset({ imagePath: files[0], fileName: "harbor.png" });
  const healthy = await first.createAsset({ imagePath: files[1], fileName: "healthy.png" });
  const plain = await first.createAsset({ imagePath: files[2], fileName: "plain.png" });
  await first.updateMetadata("default", broken.id, { tags: [TAG, CJK_TAG] });
  await first.updateMetadata("default", healthy.id, { tags: ["healthytag"] });
  // Finish the one-time passes first so the damaged state below is not
  // repaired by the older search-scope rebuild.
  await first.startDeferredMaintenance();
  first.close();

  // Reproduce what the old writers left behind: search_text, FTS and short
  // terms rebuilt without the tags.
  let healthyBefore;
  withRawDatabase(root, (database) => {
    database.transaction(() => {
      const row = database.prepare("SELECT search_text FROM assets WHERE id = ?").get(broken.id);
      const stale = row.search_text.replace(TAG, "").replace(CJK_TAG, "").replace(/\s+/g, " ").trim();
      assert.notEqual(stale, row.search_text, "fixture: the tags were part of the text");
      database.prepare("UPDATE assets SET search_text = ? WHERE id = ?").run(stale, broken.id);
      syncAssetFtsEntry(database, "default", broken.id, stale, null);
      replaceAssetShortTerms(database, "default", broken.id, row.search_text, stale, null);
      healthyBefore = database.prepare("SELECT search_text, updated_at FROM assets WHERE id = ?").get(healthy.id);
    })();
  });
  const brokenUpdatedAt = withRawDatabase(root, (database) =>
    database.prepare("SELECT updated_at FROM assets WHERE id = ?").get(broken.id).updated_at);

  const reopened = openStore(t, root);
  assert.deepEqual(await hits(reopened, TAG), [], "fixture: the damaged row is unsearchable before maintenance");
  await reopened.startDeferredMaintenance();
  assert.deepEqual(await hits(reopened, TAG), [broken.id], "maintenance restores tag search");
  assert.deepEqual(await hits(reopened, CJK_TAG), [broken.id], "maintenance restores CJK tag search");
  assert.deepEqual(await hits(reopened, "healthytag"), [healthy.id]);
  assert.deepEqual(await hits(reopened, "plain"), [plain.id]);

  withRawDatabase(root, (database) => {
    const fixed = database.prepare("SELECT search_text, updated_at FROM assets WHERE id = ?").get(broken.id);
    assert.ok(fixed.search_text.includes(TAG) && fixed.search_text.includes(CJK_TAG));
    assert.equal(fixed.updated_at, brokenUpdatedAt, "repair never touches updated_at");
    const same = database.prepare("SELECT search_text, updated_at FROM assets WHERE id = ?").get(healthy.id);
    assert.deepEqual(same, healthyBefore, "rows that already match are not written");
  });
  reopened.close();

  // Repeatable and idempotent: a second open finds nothing to do.
  const again = openStore(t, root);
  await again.startDeferredMaintenance();
  assert.deepEqual(await hits(again, TAG), [broken.id]);
  withRawDatabase(root, (database) => {
    const meta = database.prepare("SELECT key FROM library_meta WHERE key LIKE '%tag%'").all();
    assert.deepEqual(meta, [], "the repair leaves no one-time marker: it re-checks on every open");
  });
});
