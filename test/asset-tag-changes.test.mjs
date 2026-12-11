// Tag edits from two entry points at once (an open window and an AI assistant,
// two windows) must all survive. The old way — send the whole list that was
// read plus one edit — lets the later write erase the earlier one's addition.
// These tests pin the replacement: callers send the change (add / remove, or
// the list they want together with the list they read), and the store applies
// it to the list it holds under the write lock.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { createAssetStore } from "../lib/asset-store.mjs";
import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import { createMcpWorkspace, startMcpServer, writePngFixture } from "./helpers/mcp-server-harness.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const PROJECT = "default";
const sorted = (tags) => [...tags].sort();

// ---------------------------------------------------------------------------
// Store level: two store instances = two SQLite connections on one library.
// ---------------------------------------------------------------------------

function openStore(t, root, libraryDir, { fresh = false } = {}) {
  const store = createSqliteAssetStore({
    projectRoot: root,
    managerDir: join(root, "mosa"),
    libraryDir,
    ...(fresh ? { initializeFreshLibrary: true } : {}),
  });
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  return store;
}

async function makeLibrary(t, assetCount = 1) {
  const root = await mkdtemp(join(tmpdir(), "mosa-tag-changes-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const libraryDir = join(root, "library");
  const sources = join(root, "generated-images");
  await mkdir(sources, { recursive: true });
  const store = openStore(t, root, libraryDir, { fresh: true });
  const assetIds = [];
  for (let index = 0; index < assetCount; index += 1) {
    const file = join(sources, `source-${index}.png`);
    await writeFile(file, await uniquePngBytes(60 + index));
    const asset = await store.createAsset({ assetId: `tag-asset-${index}`, imagePath: file, prompt: `prompt ${index}` });
    assetIds.push(asset.id);
  }
  return { root, libraryDir, assetIds, store };
}

async function hits(store, query) {
  const page = await store.listAssetPage({ projectId: PROJECT, query, limit: 20 });
  return page.assets.map((asset) => asset.id);
}

function storedSearchText(libraryDir, assetId) {
  const database = new Database(sqliteDatabasePath(libraryDir), { readonly: true });
  try {
    return database.prepare("SELECT search_text, tags_text FROM assets WHERE id = ?").get(assetId);
  } finally {
    database.close();
  }
}

test("two store instances adding different tags from the same snapshot keep both, in either commit order", async (t) => {
  const { root, libraryDir, assetIds, store: first } = await makeLibrary(t);
  const second = openStore(t, root, libraryDir);
  const [id] = assetIds;
  for (let round = 0; round < 4; round += 1) {
    const common = `common${round}`;
    const x = `xray${round}`;
    const y = `蓝稿${round}`;
    await first.updateMetadata(PROJECT, id, { tags: [common] });
    // Both callers have read the same list before either one writes.
    assert.deepEqual((await first.getAsset(PROJECT, id)).tags, [common]);
    assert.deepEqual((await second.getAsset(PROJECT, id)).tags, [common]);
    const writes = [
      () => first.updateAssetTags(PROJECT, id, { add: [x] }),
      () => second.updateAssetTags(PROJECT, id, { add: [y] }),
    ];
    if (round % 2 === 1) writes.reverse();
    await Promise.all(writes.map((write) => write()));
    const merged = await first.getAsset(PROJECT, id);
    assert.deepEqual(sorted(merged.tags), sorted([common, x, y]), `round ${round}: both additions and the shared tag survive`);
    assert.deepEqual(await hits(first, x), [id], `round ${round}: the first addition is searchable`);
    assert.deepEqual(await hits(second, y), [id], `round ${round}: the second addition is searchable`);
  }
  const text = storedSearchText(libraryDir, id);
  assert.ok(text.search_text.includes("xray3") && text.search_text.includes("蓝稿3"), "the stored search text carries both added tags");
});

test("tag changes persist across reopening the library and stay searchable", async (t) => {
  const { root, libraryDir, assetIds, store } = await makeLibrary(t);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["keepme"] });
  await store.updateAssetTags(PROJECT, id, { add: ["firsttag"] });
  await store.updateAssetTags(PROJECT, id, { add: ["secondtag", "晨雾港口"], remove: ["keepme"] });
  store.close();
  const reopened = openStore(t, root, libraryDir);
  assert.deepEqual(sorted((await reopened.getAsset(PROJECT, id)).tags), sorted(["firsttag", "secondtag", "晨雾港口"]));
  for (const query of ["firsttag", "secondtag", "晨雾港口"]) {
    assert.deepEqual(await hits(reopened, query), [id], `${query} is found after reopening`);
  }
  assert.deepEqual(await hits(reopened, "keepme"), [], "the removed tag is gone from search");
});

test("tag changes from separate processes writing at once are never lost", async (t) => {
  const { root, libraryDir, assetIds, store } = await makeLibrary(t);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["shared"] });
  const prefixes = ["alpha", "bravo", "charlie", "delta"];
  const count = 30;
  const startAt = Date.now() + 1500;
  const children = prefixes.map((prefix) => {
    const child = spawn(
      process.execPath,
      ["test/helpers/tag-change-worker.mjs", root, libraryDir, id, prefix, String(count), String(startAt)],
      { cwd: process.cwd(), env: process.env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    return once(child, "exit").then(([code]) => ({ prefix, code, stderr }));
  });
  for (const result of await Promise.all(children)) {
    assert.equal(result.code, 0, `${result.prefix} worker finished: ${result.stderr.slice(-400)}`);
  }
  const expected = ["shared"];
  for (const prefix of prefixes) {
    for (let index = 0; index < count; index += 1) {
      const takenBack = index % 3 === 0 && index + 2 < count;
      if (!takenBack) expected.push(`${prefix}-${index}`);
    }
  }
  assert.deepEqual(sorted((await store.getAsset(PROJECT, id)).tags), sorted(expected));
});

test("adding a tag that is there and removing one that is not change nothing and write nothing", async (t) => {
  const { assetIds, store } = await makeLibrary(t);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["Cat", "dog"] });
  const before = await store.getAsset(PROJECT, id);
  const revision = (await store.listLibraryChangesSince(PROJECT, 0)).currentRevision;

  const same = await store.updateAssetTags(PROJECT, id, { add: ["Cat", "  dog  ", "cat", "DOG"], remove: ["bird", " "] });
  assert.deepEqual(sorted(same.tags), sorted(["Cat", "dog"]));
  assert.equal(same.updated_at, before.updated_at, "a no-op leaves the update time alone");
  assert.equal((await store.listLibraryChangesSince(PROJECT, 0)).currentRevision, revision, "a no-op emits no sync event");

  const twice = await store.updateAssetTags(PROJECT, id, { add: ["fish", "FISH", " fish "] });
  assert.deepEqual(sorted(twice.tags), sorted(["Cat", "dog", "fish"]), "the same new tag in one request is added once");
  const again = await store.updateAssetTags(PROJECT, id, { add: ["fish"] });
  assert.deepEqual(sorted(again.tags), sorted(["Cat", "dog", "fish"]), "adding it again is harmless");
  assert.equal(again.updated_at, twice.updated_at);
});

test("tags are identified by trimmed, case-folded text, as the whole-list write does", async (t) => {
  const { assetIds, store } = await makeLibrary(t);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["Poster"] });
  const added = await store.updateAssetTags(PROJECT, id, { add: ["  Fresh  ", "poster"] });
  assert.deepEqual(sorted(added.tags), sorted(["Fresh", "Poster"]), "spacing is trimmed and a case variant is not a second tag");
  const removed = await store.updateAssetTags(PROJECT, id, { remove: ["POSTER"] });
  assert.deepEqual(removed.tags, ["Fresh"], "removal ignores case");
  const wholeList = await store.updateMetadata(PROJECT, id, { tags: [" Fresh ", "fresh", "Extra"] });
  assert.deepEqual(sorted(wholeList.tags), sorted(["Extra", "Fresh"]), "the whole-list write folds identity the same way");
});

test("a tag added and removed in one change is refused and the asset stays as it was", async (t) => {
  const { assetIds, store } = await makeLibrary(t);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["base"] });
  const before = await store.getAsset(PROJECT, id);
  const revision = (await store.listLibraryChangesSince(PROJECT, 0)).currentRevision;
  for (const change of [{ add: ["x"], remove: ["x"] }, { add: ["X"], remove: [" x "] }]) {
    await assert.rejects(
      store.updateAssetTags(PROJECT, id, change),
      (error) => error.code === "TAG_CHANGE_CONFLICT" && error.statusCode === 400,
    );
  }
  await assert.rejects(
    store.updateAssetTags(PROJECT, id, { add: "x" }),
    (error) => error.code === "TAG_CHANGE_INVALID" && error.statusCode === 400,
  );
  await assert.rejects(
    store.updateMetadata(PROJECT, id, { tags: ["a"] }, { tagChange: { add: ["b"] } }),
    (error) => error.code === "TAG_CHANGE_INVALID" && error.statusCode === 400,
    "a whole list and a change in one write have no single meaning",
  );
  await assert.rejects(store.updateAssetTags(PROJECT, "ghost", { add: ["x"] }), (error) => error.code === "ASSET_NOT_FOUND");
  const after = await store.getAsset(PROJECT, id);
  assert.deepEqual(after.tags, before.tags);
  assert.equal(after.updated_at, before.updated_at);
  assert.equal((await store.listLibraryChangesSince(PROJECT, 0)).currentRevision, revision);
});

test("a tag change can ride with other fields in one write and is announced as a tag update", async (t) => {
  const { assetIds, store } = await makeLibrary(t);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["base"] });
  const since = (await store.listLibraryChangesSince(PROJECT, 0)).currentRevision;
  const updated = await store.updateMetadata(PROJECT, id, { rating: 4, favorite: true }, { tagChange: { add: ["extra"], remove: ["base"] } });
  assert.deepEqual(updated.tags, ["extra"]);
  assert.equal(updated.rating, 4);
  assert.equal(updated.favorite, true);
  const delta = await store.listLibraryChangesSince(PROJECT, since);
  assert.deepEqual(delta.changes.map((change) => change.kind), ["asset-updated"]);
  assert.deepEqual(delta.changes[0].assetIds?.length ? delta.changes[0].assetIds : [delta.changes[0].entityId], [id]);
  assert.ok(delta.changes[0].flags.includes("tags"), "subscribers see that tags changed");
  assert.ok(delta.changes[0].flags.includes("rating"));

  const only = await store.updateAssetTags(PROJECT, id, { add: ["lone"] });
  assert.deepEqual(sorted(only.tags), sorted(["extra", "lone"]));
  const lone = await store.listLibraryChangesSince(PROJECT, delta.currentRevision);
  assert.deepEqual(lone.changes.map((change) => change.kind), ["asset-updated"]);
  assert.deepEqual(lone.changes[0].flags, ["tags"]);
});

test("search follows tag changes: added tags are found, removed tags are not", async (t) => {
  const { assetIds, store, libraryDir } = await makeLibrary(t, 2);
  const [id, other] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["oldtagword"] });
  await store.updateAssetTags(PROJECT, id, { add: ["newtagword", "晨雾港口"], remove: ["oldtagword"] });
  assert.deepEqual(await hits(store, "newtagword"), [id]);
  assert.deepEqual(await hits(store, "晨雾港口"), [id]);
  assert.deepEqual(await hits(store, "oldtagword"), []);
  await store.updateAssetTags(PROJECT, other, { add: ["newtagword"] });
  assert.deepEqual(sorted(await hits(store, "newtagword")), sorted([id, other]));
  const text = storedSearchText(libraryDir, id);
  assert.ok(text.search_text.includes("newtagword") && text.search_text.includes("晨雾港口"));
  assert.ok(!text.search_text.includes("oldtagword"), "the removed tag leaves the search text");
  assert.ok(text.tags_text.includes("newtagword") && !text.tags_text.includes("oldtagword"));
  // The fix for notes that dropped tags from the search text must stay in place.
  await store.updateCuration(PROJECT, id, { curation_note: "keep this note" });
  assert.ok((await hits(store, "newtagword")).includes(id), "the tag still finds the asset after a note is written");
});

test("a removal made by one caller is not undone by another caller who only adds", async (t) => {
  const { root, libraryDir, assetIds, store: first } = await makeLibrary(t);
  const second = openStore(t, root, libraryDir);
  const [id] = assetIds;
  for (const [round, order] of [[0, "remove first"], [1, "add first"]]) {
    const gone = `gone${round}`;
    const fresh = `fresh${round}`;
    await first.updateMetadata(PROJECT, id, { tags: ["steady", gone] });
    assert.deepEqual(sorted((await second.getAsset(PROJECT, id)).tags), sorted(["steady", gone]));
    const writes = [
      () => first.updateAssetTags(PROJECT, id, { remove: [gone] }),
      () => second.updateAssetTags(PROJECT, id, { add: [fresh] }),
    ];
    if (order === "add first") writes.reverse();
    await Promise.all(writes.map((write) => write()));
    assert.deepEqual(sorted((await first.getAsset(PROJECT, id)).tags), sorted(["steady", fresh]), order);
  }
});

test("when one caller adds a tag and the other removes it, the later commit decides", async (t) => {
  const { root, libraryDir, assetIds, store: first } = await makeLibrary(t);
  const second = openStore(t, root, libraryDir);
  const [id] = assetIds;
  await first.updateMetadata(PROJECT, id, { tags: ["steady"] });
  await first.updateAssetTags(PROJECT, id, { add: ["flip"] });
  await second.updateAssetTags(PROJECT, id, { remove: ["flip"] });
  assert.deepEqual((await first.getAsset(PROJECT, id)).tags, ["steady"], "removal committed last");
  await second.updateAssetTags(PROJECT, id, { remove: ["flip"] });
  await first.updateAssetTags(PROJECT, id, { add: ["flip"] });
  assert.deepEqual(sorted((await second.getAsset(PROJECT, id)).tags), sorted(["steady", "flip"]), "addition committed last");
});

test("writing only a whole tag list still replaces the list exactly", async (t) => {
  const { root, libraryDir, assetIds, store } = await makeLibrary(t);
  const second = openStore(t, root, libraryDir);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["one", "two", "three"] });
  const replaced = await store.updateMetadata(PROJECT, id, { tags: ["two", "four"] });
  assert.deepEqual(sorted(replaced.tags), sorted(["two", "four"]));
  // Two whole-list writers from one snapshot: the later list wins outright.
  // This is the lost update the change fields exist to avoid; replacing the
  // list deliberately (older clients, a reset) keeps working exactly this way.
  const snapshot = (await store.getAsset(PROJECT, id)).tags;
  await store.updateMetadata(PROJECT, id, { tags: [...snapshot, "from-first"] });
  const stale = await second.updateMetadata(PROJECT, id, { tags: [...snapshot, "from-second"] });
  assert.deepEqual(sorted(stale.tags), sorted(["two", "four", "from-second"]), "a whole-list write is still a full replacement");
  const indexed = await store.updateMetadata(PROJECT, id, { tags: ["sixtag", "two"] });
  assert.deepEqual(sorted(indexed.tags), sorted(["sixtag", "two"]));
  assert.deepEqual(await hits(store, "sixtag"), [id], "a tag that was written is found before the list is cleared");
  const cleared = await store.updateMetadata(PROJECT, id, { tags: [] });
  assert.deepEqual(cleared.tags, []);
  assert.deepEqual(await hits(store, "sixtag"), [], "the same word is gone from the index once the tags are cleared");
});

// ---------------------------------------------------------------------------
// One validation for every entry point: limits and "nothing changed" checks.
// ---------------------------------------------------------------------------

// Older builds let a tag of any length and any number of tags in; this writes them the way the store lays them out.
function insertLegacyTags(libraryDir, assetId, names) {
  const database = new Database(sqliteDatabasePath(libraryDir));
  try {
    for (const name of names) {
      const normalized = name.trim().toLocaleLowerCase();
      const tagId = `tag-${createHash("sha256").update(normalized).digest("hex").slice(0, 20)}`;
      database.prepare("INSERT OR IGNORE INTO tags (id, normalized_name, name) VALUES (?, ?, ?)").run(tagId, normalized, name);
      database.prepare("INSERT OR IGNORE INTO asset_tags (project_id, asset_id, tag_id) VALUES (?, ?, ?)").run(PROJECT, assetId, tagId);
    }
  } finally {
    database.close();
  }
}

const numbered = (count, prefix = "t") => Array.from({ length: count }, (_, index) => `${prefix}${index}`);

async function snapshotCount(store, id) {
  return (await store.getRecipeSnapshotHistory(PROJECT, id)).snapshots.length;
}

test("a whole-list write that equals the stored list writes nothing and records no version", async (t) => {
  const { assetIds, store } = await makeLibrary(t);
  const [id] = assetIds;
  await store.updateMetadata(PROJECT, id, { tags: ["Cat", "dog"] });
  const before = await store.getAsset(PROJECT, id);
  const revision = (await store.listLibraryChangesSince(PROJECT, 0)).currentRevision;
  const snapshots = await snapshotCount(store, id);
  for (const same of [["Cat", "dog"], [" Cat ", "dog", "CAT", " "], ["Cat", "dog", "dog"]]) {
    const result = await store.updateMetadata(PROJECT, id, { tags: same });
    assert.deepEqual(result.tags, before.tags);
    assert.equal(result.updated_at, before.updated_at, `no write for ${JSON.stringify(same)}`);
  }
  assert.equal((await store.listLibraryChangesSince(PROJECT, 0)).currentRevision, revision, "no sync event");
  assert.equal(await snapshotCount(store, id), snapshots, "no recipe snapshot");
  // A different spelling is not "the same list": it is written (the stored spelling of a tag wins, as before).
  const changed = await store.updateMetadata(PROJECT, id, { tags: ["Cat", "dog", "bird"] });
  assert.deepEqual(sorted(changed.tags), sorted(["Cat", "dog", "bird"]));
  assert.notEqual(changed.updated_at, before.updated_at, "a real change is written");
  // Other fields in the same write still go through when the tags are unchanged.
  const withRating = await store.updateMetadata(PROJECT, id, { tags: changed.tags, rating: 3 });
  assert.equal(withRating.rating, 3);
  assert.deepEqual(withRating.tags, changed.tags);
});

test("a new tag longer than 64 characters is refused everywhere in the store, an existing long one is kept", async (t) => {
  const { assetIds, store, libraryDir } = await makeLibrary(t, 2);
  const [id, longId] = assetIds;
  const tooLong = "x".repeat(65);
  const atLimit = "y".repeat(64);
  const refused = (error) => error.code === "TAG_TOO_LONG" && error.statusCode === 400;
  await assert.rejects(store.updateMetadata(PROJECT, id, { tags: [tooLong] }), refused);
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["ok", tooLong] }), refused);
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: [`  ${tooLong}  `] }), refused, "the limit counts the trimmed text");
  assert.deepEqual((await store.getAsset(PROJECT, id)).tags, [], "a refused write leaves no part of it behind");
  const accepted = await store.updateMetadata(PROJECT, id, { tags: [atLimit, `  ${"z".repeat(64)}  `, "😀".repeat(64)] });
  assert.equal(accepted.tags.length, 3, "64 characters (trimmed, counting emoji as one) fit");
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["😀".repeat(65)] }), refused);

  // An asset that already carries a longer tag (imported earlier) can keep it, write the whole list back, or drop it.
  const legacy = "L".repeat(90);
  insertLegacyTags(libraryDir, longId, [legacy, "short"]);
  assert.ok((await store.getAsset(PROJECT, longId)).tags.includes(legacy), "fixture: the asset holds a 90-character tag");
  const kept = await store.updateAssetTags(PROJECT, longId, { add: ["fresh"] });
  assert.ok(kept.tags.includes(legacy) && kept.tags.includes("fresh"), "an unrelated change keeps the long tag");
  const rewritten = await store.updateMetadata(PROJECT, longId, { tags: [...kept.tags, "another"] });
  assert.ok(rewritten.tags.includes(legacy), "writing the whole list back keeps it");
  const dropped = await store.updateAssetTags(PROJECT, longId, { remove: [legacy] });
  assert.ok(!dropped.tags.includes(legacy), "it can be removed");
});

test("a tag list never grows past 200, but removing is always allowed", async (t) => {
  const { assetIds, store, libraryDir } = await makeLibrary(t);
  const [id] = assetIds;
  const refused = (error) => error.code === "TAG_LIMIT_EXCEEDED" && error.statusCode === 400;
  await store.updateMetadata(PROJECT, id, { tags: numbered(199) });
  assert.equal((await store.updateAssetTags(PROJECT, id, { add: ["t199"] })).tags.length, 200, "200 fit");
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["one-too-many"] }), refused);
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["one-too-many", "t0"] }), refused, "a repeat of an existing tag does not make room");
  assert.equal((await store.updateAssetTags(PROJECT, id, { add: ["t0", "T1"] })).tags.length, 200, "adding tags it already has is a no-op, not a refusal");
  // Swapping one for another stays at 200.
  const swapped = await store.updateAssetTags(PROJECT, id, { add: ["swap-in"], remove: ["t0"] });
  assert.equal(swapped.tags.length, 200);
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["a", "b"], remove: ["t1"] }), refused);
  await assert.rejects(store.updateMetadata(PROJECT, id, { tags: [...numbered(200, "w"), "extra"] }), refused, "a whole list that brings in tags and ends over 200 is refused");
  assert.equal((await store.getAsset(PROJECT, id)).tags.length, 200, "nothing was written by the refused requests");

  // A library that already holds more than 200 on one asset (older builds had no limit) can only shrink.
  insertLegacyTags(libraryDir, id, numbered(10, "legacy-"));
  assert.equal((await store.getAsset(PROJECT, id)).tags.length, 210);
  assert.equal((await store.updateAssetTags(PROJECT, id, { remove: ["legacy-0"] })).tags.length, 209, "removal is allowed above the limit");
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["more"] }), refused);
  assert.equal((await store.updateAssetTags(PROJECT, id, { add: ["legacy-1"], remove: ["legacy-2"] })).tags.length, 208, "a change that adds nothing new is allowed");
});

test("an asset that already holds more than 200 tags can be trimmed and written back as it is", async (t) => {
  const { assetIds, store, libraryDir } = await makeLibrary(t);
  const [id] = assetIds;
  insertLegacyTags(libraryDir, id, numbered(210, "old"));
  const before = await store.getAsset(PROJECT, id);
  assert.equal(before.tags.length, 210);
  const revision = (await store.listLibraryChangesSince(PROJECT, 0)).currentRevision;
  const same = await store.updateMetadata(PROJECT, id, { tags: before.tags });
  assert.equal(same.updated_at, before.updated_at, "writing the 210 back as they are changes nothing");
  assert.equal((await store.listLibraryChangesSince(PROJECT, 0)).currentRevision, revision);
  const dropFirst = await store.updateMetadata(PROJECT, id, { tags: before.tags.slice(1) });
  assert.deepEqual(sorted(dropFirst.tags), sorted(before.tags.slice(1)), "a whole list with only removals keeps exactly the rest");
  assert.ok(!dropFirst.tags.includes(before.tags[0]));
  const removed = await store.updateAssetTags(PROJECT, id, { remove: numbered(201, "old") });
  assert.deepEqual(sorted(removed.tags), sorted(numbered(210, "old").slice(201)), "201 removals in one request leave old201..old209");
  await assert.rejects(store.updateAssetTags(PROJECT, id, { remove: numbered(1001, "x") }), (error) => error.code === "TAG_CHANGE_INVALID", "the request-size guard is 1000");
});

test("legacy JSON backend: whole-list writes fold whitespace and case like SQLite, no-ops write nothing, limits apply", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-tag-json-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const image = join(root, "generated-images", "json.png");
  await mkdir(join(root, "generated-images"), { recursive: true });
  await writeFile(image, await uniquePngBytes(90));
  const store = createAssetStore({ projectRoot: root, managerDir: join(root, "mosa") });
  t.after(() => store.close?.());
  const { id } = await store.createAsset({ assetId: "json-fold", imagePath: image, prompt: "json" });
  const folded = await store.updateMetadata(PROJECT, id, { tags: [" Poster ", "poster", "POSTER", "  ", "Fresh"] });
  assert.deepEqual(folded.tags, ["Poster", "Fresh"], "trimmed, case variants collapsed to the first spelling, blanks dropped");
  const before = await store.getAsset(PROJECT, id);
  const snapshotsBefore = (await store.getRecipeSnapshotHistory(PROJECT, id)).snapshots.length;
  const same = await store.updateMetadata(PROJECT, id, { tags: ["Poster", " Fresh ", "fresh"] });
  assert.equal(same.updated_at, before.updated_at, "an unchanged list is not written");
  assert.equal((await store.getRecipeSnapshotHistory(PROJECT, id)).snapshots.length, snapshotsBefore, "and records no recipe snapshot");
  await assert.rejects(store.updateMetadata(PROJECT, id, { tags: ["x".repeat(65)] }), (error) => error.code === "TAG_TOO_LONG");
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["x".repeat(65)] }), (error) => error.code === "TAG_TOO_LONG");
  await store.updateMetadata(PROJECT, id, { tags: numbered(200) });
  await assert.rejects(store.updateAssetTags(PROJECT, id, { add: ["extra"] }), (error) => error.code === "TAG_LIMIT_EXCEEDED");
  assert.equal((await store.updateAssetTags(PROJECT, id, { remove: ["t0"] })).tags.length, 199);
});

// ---------------------------------------------------------------------------
// HTTP and MCP against one library (the App's server plus an assistant).
// ---------------------------------------------------------------------------

async function startHttpAndMcp(t, assetCount) {
  // The workspace folder is removed after the runtime and the MCP child have
  // stopped (deferred removal), not by a hook registered before them.
  const workspace = await createMcpWorkspace({ after() {} }, { prefix: "mosa-tag-http-" });
  deferTestPathRemoval(workspace.root, { recursive: true, force: true });
  const seed = createAssetStore({
    projectRoot: workspace.root,
    managerDir: workspace.root,
    libraryDir: workspace.libraryDir,
    explicitLibraryDir: workspace.libraryDir,
    assetsRoot: join(workspace.libraryDir, "assets"),
    generatedImagesDir: workspace.imagesDir,
  });
  const assetIds = [];
  for (let index = 0; index < assetCount; index += 1) {
    const imagePath = await writePngFixture(join(workspace.imagesDir, `tag-${index}.png`), { color: `#${(0x203040 + index * 0x050505).toString(16)}` });
    assetIds.push((await seed.createAsset({ assetId: `tag-http-${index}`, imagePath, prompt: `prompt ${index}` })).id);
  }
  seed.close();

  const runtime = await startMosaRuntime({
    port: 0,
    projectRoot: workspace.root,
    libraryDir: workspace.libraryDir,
    assetsRoot: join(workspace.libraryDir, "assets"),
    generatedImagesDir: workspace.imagesDir,
    codexImagesDir: join(workspace.root, "codex-images"),
    codexSessionsDir: join(workspace.root, "sessions"),
    codexThreadHistoryDir: join(workspace.root, "codex-thread-history"),
    grokSessionsDir: join(workspace.root, "grok-sessions"),
    cowartCanvasDir: join(workspace.root, "cowart-data"),
    cowartRegistryPath: join(workspace.root, "state", "cowart-projects.json"),
  });
  t.after(() => runtime.stop());
  const mcp = startMcpServer(t, workspace);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const headers = { "content-type": "application/json", "x-mosa-client-token": runtime.clientToken };
  const url = (id) => `${runtime.url}/api/assets/${PROJECT}/${encodeURIComponent(id)}`;
  // A finished derivative job moves the asset's updated_at. The seeded assets
  // get theirs after the runtime starts, so the "changes nothing, touches
  // nothing" checks could see one land between two reads (PR #377 CI). Every
  // subtest starts once all of them are done.
  const deadline = Date.now() + 60000;
  for (const id of assetIds) {
    for (;;) {
      const response = await fetch(url(id), { headers });
      if ((await response.json())?.asset?.thumbnail_ready === true) break;
      if (Date.now() > deadline) throw new Error(`seeded asset ${id} never got a thumbnail`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }
  const http = {
    async patch(id, body) {
      const response = await fetch(url(id), { method: "PATCH", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    },
    async tags(id) {
      const response = await fetch(url(id));
      return (await response.json()).asset.tags;
    },
    async asset(id) {
      const response = await fetch(url(id));
      return (await response.json()).asset;
    },
    async revision() {
      const response = await fetch(`${runtime.url}/api/library-revision?project=${PROJECT}`, { headers });
      return (await response.json()).revision;
    },
    async recipeCount(id) {
      const response = await fetch(`${url(id)}/recipes`, { headers });
      return (await response.json()).history.snapshots.length;
    },
    async curation(id, body) {
      const response = await fetch(`${url(id)}/curation`, { method: "PATCH", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    },
  };
  const assistant = {
    update: (id, args) => mcp.callToolStrict("asset_update_metadata", { assetId: id, ...args }),
    async tags(id) {
      return (await mcp.callToolStrict("asset_get", { assetId: id })).structuredContent.asset.tags;
    },
  };
  return { workspace, runtime, mcp, http, assistant, assetIds };
}

function expectedTags(...lists) {
  return sorted(lists.flat());
}

test("HTTP and MCP tag changes", async (t) => {
  const env = await startHttpAndMcp(t, 24);
  const { http, assistant, mcp, workspace } = env;
  const ids = [...env.assetIds];
  const nextId = () => ids.shift();

  await t.test("two HTTP callers adding from the same snapshot keep both additions in either order (addTags)", async () => {
    const id = nextId();
    for (let round = 0; round < 4; round += 1) {
      const common = `shared${round}`;
      const x = `blue${round}`;
      const y = `蓝稿${round}`;
      assert.equal((await http.patch(id, { tags: [common] })).status, 200);
      const staleA = await http.tags(id);
      const staleB = await http.tags(id);
      assert.deepEqual(staleA, [common]);
      assert.deepEqual(staleB, [common]);
      const sends = [() => http.patch(id, { addTags: [x] }), () => http.patch(id, { addTags: [y] })];
      if (round % 2 === 1) sends.reverse();
      const replies = [];
      for (const send of sends) replies.push(await send());
      assert.deepEqual(replies.map((reply) => reply.status), [200, 200]);
      assert.deepEqual(sorted(replies[1].body.asset.tags), expectedTags([common, x, y]), "the answer to the later write shows the merged list");
      assert.deepEqual(sorted(await http.tags(id)), expectedTags([common, x, y]), `round ${round}`);
    }
  });

  await t.test("two HTTP callers sending tags with the list they read keep both changes in either order (baseTags)", async () => {
    const id = nextId();
    for (let round = 0; round < 4; round += 1) {
      const common = `shared${round}`;
      const x = `blue${round}`;
      const y = `orange${round}`;
      await http.patch(id, { tags: [common] });
      const base = await http.tags(id);
      const sends = [
        () => http.patch(id, { tags: [...base, x], baseTags: base }),
        () => http.patch(id, { tags: [...base, y], baseTags: base }),
      ];
      if (round % 2 === 1) sends.reverse();
      for (const send of sends) assert.equal((await send()).status, 200);
      assert.deepEqual(sorted(await http.tags(id)), expectedTags([common, x, y]), `round ${round}`);
    }
    // A removal by one caller and an addition by the other, from one snapshot.
    await http.patch(id, { tags: ["keep", "old"] });
    const base = await http.tags(id);
    await http.patch(id, { tags: ["keep", "old", "added"], baseTags: base });
    await http.patch(id, { tags: ["keep"], baseTags: base });
    assert.deepEqual(sorted(await http.tags(id)), sorted(["keep", "added"]), "the stale list does not bring the removed tag back");
    // Saving a list that equals the one that was read changes nothing.
    const unchanged = await http.patch(id, { tags: ["keep", "added"], baseTags: ["added", "keep"] });
    assert.equal(unchanged.status, 200);
    assert.deepEqual(sorted(unchanged.body.asset.tags), sorted(["keep", "added"]));
  });

  await t.test("an HTTP caller and an MCP caller changing the same asset at once keep both changes", async () => {
    const id = nextId();
    for (let round = 0; round < 6; round += 1) {
      const common = `shared${round}`;
      const x = `window${round}`;
      const y = `assistant${round}`;
      await http.patch(id, { tags: [common] });
      assert.deepEqual(await http.tags(id), [common]);
      assert.deepEqual(await assistant.tags(id), [common], "both sides hold the same list");
      const viaHttp = () => (round % 3 === 1
        ? http.patch(id, { tags: [common, x], baseTags: [common] })
        : http.patch(id, { addTags: [x] }));
      const viaMcp = () => assistant.update(id, { add_tags: [y] });
      const results = await Promise.all(round % 2 === 0 ? [viaHttp(), viaMcp()] : [viaMcp(), viaHttp()]);
      assert.ok(results.every(Boolean));
      assert.deepEqual(sorted(await http.tags(id)), expectedTags([common, x, y]), `round ${round}`);
      assert.deepEqual(sorted(await assistant.tags(id)), expectedTags([common, x, y]), `round ${round} as the assistant sees it`);
    }
    // Same tag, one adds and the other removes: the later commit decides, nothing else moves.
    await http.patch(id, { tags: ["steady"] });
    await http.patch(id, { addTags: ["flip"] });
    await assistant.update(id, { remove_tags: ["flip"] });
    assert.deepEqual(await http.tags(id), ["steady"]);
    await assistant.update(id, { add_tags: ["flip"] });
    await http.patch(id, { removeTags: ["flip"] });
    assert.deepEqual(await assistant.tags(id), ["steady"]);
  });

  await t.test("what both entry points added is on disk and searchable by a fresh connection", async () => {
    const id = nextId();
    await http.patch(id, { tags: ["origin"] });
    await Promise.all([http.patch(id, { addTags: ["aaaxray"] }), assistant.update(id, { add_tags: ["bbbyankee"] })]);
    const reopened = createSqliteAssetStore({ projectRoot: workspace.root, managerDir: join(workspace.root, "mosa"), libraryDir: workspace.libraryDir });
    try {
      assert.deepEqual(sorted((await reopened.getAsset(PROJECT, id)).tags), sorted(["origin", "aaaxray", "bbbyankee"]));
      assert.deepEqual(await hits(reopened, "aaaxray"), [id]);
      assert.deepEqual(await hits(reopened, "bbbyankee"), [id]);
    } finally {
      reopened.close();
    }
  });

  await t.test("HTTP validation: mixed or malformed tag fields are 400 and change nothing", async () => {
    const id = nextId();
    await http.patch(id, { tags: ["stay"] });
    const bad = [
      [{ tags: ["a"], addTags: ["b"] }, "TAG_CHANGE_INVALID"],
      [{ tags: ["a"], removeTags: ["b"] }, "TAG_CHANGE_INVALID"],
      [{ baseTags: ["a"] }, "TAG_CHANGE_INVALID"],
      [{ addTags: ["a"], baseTags: ["a"] }, "TAG_CHANGE_INVALID"],
      [{ addTags: ["x"], removeTags: ["x"] }, "TAG_CHANGE_CONFLICT"],
      [{ addTags: ["X"], removeTags: [" x "] }, "TAG_CHANGE_CONFLICT"],
      [{ addTags: "x" }, "TAG_CHANGE_INVALID"],
      [{ removeTags: [1] }, "TAG_CHANGE_INVALID"],
      [{ tags: ["a"], baseTags: "a" }, "TAG_CHANGE_INVALID"],
      [{ addTags: numbered(1001) }, "TAG_CHANGE_INVALID"],
      [{ removeTags: numbered(1001) }, "TAG_CHANGE_INVALID"],
      [{ tags: ["a"], baseTags: numbered(1001) }, "TAG_CHANGE_INVALID"],
      [{ addTags: numbered(201) }, "TAG_LIMIT_EXCEEDED"],
    ];
    for (const [body, code] of bad) {
      const reply = await http.patch(id, body);
      assert.equal(reply.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(reply.body.code, code, JSON.stringify(body).slice(0, 80));
    }
    assert.deepEqual(await http.tags(id), ["stay"], "no rejected request changed the asset");
    assert.equal((await http.patch("ghost-asset", { addTags: ["x"] })).status, 404);
  });

  await t.test("HTTP: an explicit null or non-array tag field is a 400, never read as an absent field", async () => {
    const id = nextId();
    await http.patch(id, { tags: ["stay", "keep"] });
    const bad = [
      { tags: null },
      { baseTags: null },
      { addTags: null },
      { removeTags: null },
      { tags: ["a"], baseTags: null }, // used to be taken as a whole-list replace
      { tags: [], baseTags: null },
      { tags: null, baseTags: ["stay"] },
      { tags: null, addTags: ["x"] },
      { tags: ["a"], addTags: null },
      { tags: ["a"], removeTags: null },
      { baseTags: null, addTags: ["x"] },
      { removeTags: null, addTags: ["x"] },
      { baseTags: ["stay"] },
      { baseTags: ["stay"], addTags: ["x"] },
      { baseTags: ["stay"], removeTags: ["keep"] },
      { tags: ["a"], baseTags: ["stay"], addTags: ["x"] },
      { tags: "a" },
      { tags: {} },
      { tags: [1] },
      { tags: [null] },
      { addTags: [["x"]] },
    ];
    for (const body of bad) {
      const reply = await http.patch(id, body);
      assert.equal(reply.status, 400, JSON.stringify(body));
      assert.equal(reply.body.code, "TAG_CHANGE_INVALID", JSON.stringify(body));
    }
    assert.deepEqual(sorted(await http.tags(id)), ["keep", "stay"], "no rejected request changed the asset");
    // Fields left out entirely are still fine, and a null in an unrelated field is not a tag error.
    assert.equal((await http.patch(id, { rating: 2 })).status, 200);
  });

  await t.test("HTTP: new tags over 64 characters and lists over 200 are refused, shorter ones are accepted", async () => {
    const id = nextId();
    await http.patch(id, { tags: ["seed"] });
    const tooLong = "q".repeat(65);
    for (const body of [{ addTags: [tooLong] }, { tags: [tooLong] }, { tags: ["seed", tooLong], baseTags: ["seed"] }]) {
      const reply = await http.patch(id, body);
      assert.equal(reply.status, 400, JSON.stringify(body).slice(0, 60));
      assert.equal(reply.body.code, "TAG_TOO_LONG");
    }
    assert.deepEqual(await http.tags(id), ["seed"]);
    const fits = await http.patch(id, { addTags: [` ${"q".repeat(64)} `] });
    assert.equal(fits.status, 200);
    assert.ok(fits.body.asset.tags.includes("q".repeat(64)));
    await http.patch(id, { tags: numbered(200, "h") });
    const full = await http.patch(id, { addTags: ["one-more"] });
    assert.equal(full.status, 400);
    assert.equal(full.body.code, "TAG_LIMIT_EXCEEDED");
    const base = await http.tags(id);
    assert.equal(base.length, 200);
    const swap = await http.patch(id, { tags: [...base.slice(1), "swapped-in"], baseTags: base });
    assert.equal(swap.status, 200, "swapping one tag for another stays within 200");
    assert.equal(swap.body.asset.tags.length, 200);
    const concurrent = await http.patch(id, { tags: [...base, "grows"], baseTags: base });
    assert.equal(concurrent.status, 400, "a request that sends 201 tags in one list is refused");
    assert.equal(concurrent.body.code, "TAG_LIMIT_EXCEEDED");
    const shrink = await http.patch(id, { removeTags: [base[1]] });
    assert.equal(shrink.status, 200);
    assert.equal(shrink.body.asset.tags.length, 199);
  });

  await t.test("HTTP: a whole-list write equal to the stored list does not touch the asset", async () => {
    const id = nextId();
    const first = await http.patch(id, { tags: ["Cat", "dog"] });
    const again = await http.patch(id, { tags: [" Cat ", "dog", "CAT"] });
    assert.equal(again.status, 200);
    assert.equal(again.body.asset.updated_at, first.body.asset.updated_at);
    const count = await http.recipeCount(id);
    const revision = await http.revision();
    for (const same of [["Cat", "dog"], [" Cat ", "dog", "CAT"]]) {
      assert.equal((await http.patch(id, { tags: same })).status, 200);
    }
    assert.equal(await http.recipeCount(id), count, "no recipe snapshot for an unchanged list");
    assert.equal(await http.revision(), revision, "no sync revision, so no change event, for an unchanged list");
    const changed = await http.patch(id, { tags: ["Cat", "dog", "bird"] });
    assert.notEqual(changed.body.asset.updated_at, first.body.asset.updated_at, "a real change is still written");
  });

  await t.test("HTTP: a note over 4000 characters is refused, never cut", async () => {
    const id = nextId();
    assert.equal((await http.curation(id, { curation_note: "kept note" })).status, 200);
    for (const field of ["curation_note", "note"]) {
      const reply = await http.curation(id, { [field]: `${"n".repeat(4001)}` });
      assert.equal(reply.status, 400, field);
      assert.equal(reply.body.code, "NOTE_TOO_LONG", field);
    }
    assert.equal((await http.asset(id)).curation_note, "kept note", "the stored note is untouched by a refused write");
    const exact = await http.curation(id, { curation_note: `  ${"n".repeat(4000)}  ` });
    assert.equal(exact.status, 200, "surrounding whitespace does not count");
    assert.equal(exact.body.asset.curation_note.length, 4000);
    assert.equal((await http.curation(id, { curated: true })).status, 200, "a write without a note is not affected");
    // The general metadata PATCH must not be a way around the limit.
    const stored = (await http.asset(id)).curation_note;
    const viaPatch = await http.patch(id, { curation_note: "p".repeat(4001) });
    assert.equal(viaPatch.status, 400);
    assert.equal(viaPatch.body.code, "NOTE_TOO_LONG");
    assert.equal((await http.asset(id)).curation_note, stored, "the stored note is untouched");
  });

  await t.test("HTTP and MCP: an asset with more than 200 tags can be trimmed by base list, by removal or rewritten as it is", async () => {
    const id = nextId();
    insertLegacyTags(workspace.libraryDir, id, numbered(210, "old"));
    const base = await http.tags(id);
    assert.equal(base.length, 210);
    const revision = await http.revision();
    const same = await http.patch(id, { tags: base, baseTags: base });
    assert.equal(same.status, 200, "the full list with the full base list");
    assert.equal(await http.revision(), revision, "nothing changed, no revision");
    const trimmed = await http.patch(id, { tags: base.slice(0, 200), baseTags: base });
    assert.equal(trimmed.status, 200, "by base list, removing ten");
    assert.deepEqual(sorted(trimmed.body.asset.tags), sorted(base.slice(0, 200)), "exactly the first 200 stay");
    const grow = await http.patch(id, { addTags: ["fresh"] });
    assert.equal(grow.status, 400);
    assert.equal(grow.body.code, "TAG_LIMIT_EXCEEDED");
    assert.deepEqual(sorted(await http.tags(id)), sorted(base.slice(0, 200)), "nothing was added");
    const viaMcp = await assistant.update(id, { remove_tags: numbered(210, "old") });
    assert.equal(viaMcp.structuredContent.asset.tags.length, 0, "201 removals through MCP are not stopped by the schema");
    insertLegacyTags(workspace.libraryDir, id, numbered(205, "again"));
    const rewritten = await assistant.update(id, { tags: await assistant.tags(id) });
    assert.equal(rewritten.structuredContent.asset.tags.length, 205, "a whole list as it is, over 200, is accepted over MCP");
  });

  await t.test("HTTP: the whole-list write is unchanged, and change fields never leak into metadata", async () => {
    const id = nextId();
    const replaced = await http.patch(id, { tags: ["one", "two"] });
    assert.deepEqual(sorted(replaced.body.asset.tags), ["one", "two"]);
    await http.patch(id, { addTags: ["three"] });
    const stale = await http.patch(id, { tags: ["one", "two", "four"] });
    assert.deepEqual(sorted(stale.body.asset.tags), sorted(["one", "two", "four"]), "a list without baseTags still replaces everything");
    const combined = await http.patch(id, { rating: 3, removeTags: ["one"], addTags: ["five"] });
    assert.equal(combined.status, 200);
    assert.equal(combined.body.asset.rating, 3);
    assert.deepEqual(sorted(combined.body.asset.tags), sorted(["two", "four", "five"]));
    for (const key of ["addTags", "removeTags", "baseTags"]) {
      assert.equal(Object.hasOwn(combined.body.asset, key), false, `${key} is not stored on the asset`);
    }
    const noop = await http.patch(id, { addTags: ["five"], removeTags: ["nothere"] });
    assert.equal(noop.status, 200);
    assert.equal(noop.body.asset.updated_at, combined.body.asset.updated_at, "a request that changes nothing does not touch the asset");
  });

  await t.test("MCP: add_tags and remove_tags are exact, idempotent changes; tags still replaces the list", async () => {
    const id = nextId();
    const first = await assistant.update(id, { tags: ["alpha", "beta"] });
    assert.deepEqual(sorted(first.structuredContent.asset.tags), ["alpha", "beta"]);
    const added = await assistant.update(id, { add_tags: ["gamma", "Alpha", " gamma "] });
    assert.deepEqual(sorted(added.structuredContent.asset.tags), ["alpha", "beta", "gamma"], "a repeated or case-variant tag is added once");
    const removed = await assistant.update(id, { remove_tags: ["BETA", "missing"], favorite: true });
    assert.deepEqual(sorted(removed.structuredContent.asset.tags), ["alpha", "gamma"]);
    assert.equal(removed.structuredContent.asset.favorite, true, "other fields in the same call are written too");
    const unchanged = await assistant.update(id, { add_tags: ["alpha"], remove_tags: ["missing"] });
    assert.equal(unchanged.structuredContent.asset.updated_at, removed.structuredContent.asset.updated_at);
    const replaced = await assistant.update(id, { tags: ["only"] });
    assert.deepEqual(replaced.structuredContent.asset.tags, ["only"], "tags is still a whole-list replacement");
    assert.deepEqual(await http.tags(id), ["only"]);
  });

  await t.test("MCP: mixed or conflicting tag arguments are refused with a stable code", async () => {
    const id = nextId();
    await assistant.update(id, { tags: ["stay"] });
    const mixed = await mcp.callTool("asset_update_metadata", { assetId: id, tags: ["a"], add_tags: ["b"] });
    assert.equal(mixed.isError, true);
    assert.equal(mixed.structuredContent.error.code, "TAG_CHANGE_INVALID");
    const conflict = await mcp.callTool("asset_update_metadata", { assetId: id, add_tags: ["x"], remove_tags: ["x"] });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.error.code, "TAG_CHANGE_CONFLICT");
    assert.match(conflict.structuredContent.error.message, /add_tags/);
    const wrongType = await mcp.request("tools/call", { name: "asset_update_metadata", arguments: { assetId: id, add_tags: "x" } });
    assert.ok(wrongType.error, "a non-array add_tags fails schema validation");
    const tooMany = await mcp.request("tools/call", {
      name: "asset_update_metadata",
      arguments: { assetId: id, remove_tags: numbered(1001) },
    });
    assert.ok(tooMany.error, "more than 1000 entries fail schema validation, like the HTTP field");
    assert.deepEqual(await assistant.tags(id), ["stay"]);
  });

  await t.test("MCP: the same limits apply to add_tags and to the whole tags list", async () => {
    const id = nextId();
    await assistant.update(id, { tags: ["stay"] });
    const long = await mcp.callTool("asset_update_metadata", { assetId: id, add_tags: ["m".repeat(65)] });
    assert.equal(long.isError, true);
    assert.equal(long.structuredContent.error.code, "TAG_TOO_LONG");
    const longList = await mcp.callTool("asset_update_metadata", { assetId: id, tags: ["m".repeat(65)] });
    assert.equal(longList.isError, true);
    assert.equal(longList.structuredContent.error.code, "TAG_TOO_LONG");
    const many = await mcp.request("tools/call", { name: "asset_update_metadata", arguments: { assetId: id, tags: numbered(201) } });
    assert.ok(many.error || many.result?.isError, "a whole list of 201 new tags is refused");
    assert.equal(many.result?.structuredContent?.error?.code, "TAG_LIMIT_EXCEEDED", "by the shared check, not by the schema");
    assert.deepEqual(await assistant.tags(id), ["stay"]);
    await assistant.update(id, { tags: numbered(200) });
    const full = await mcp.callTool("asset_update_metadata", { assetId: id, add_tags: ["extra"] });
    assert.equal(full.isError, true);
    assert.equal(full.structuredContent.error.code, "TAG_LIMIT_EXCEEDED");
    const same = await assistant.update(id, { tags: await assistant.tags(id) });
    assert.equal(same.structuredContent.asset.tags.length, 200, "writing the same whole list back is accepted");
  });

  await t.test("MCP: the tool description tells assistants which parameter to use", async () => {
    const listed = await mcp.request("tools/list");
    const tool = listed.result.tools.find((entry) => entry.name === "asset_update_metadata");
    const properties = tool.inputSchema.properties;
    assert.equal(properties.add_tags.type, "array");
    assert.equal(properties.remove_tags.type, "array");
    assert.match(tool.description, /add_tags/);
    assert.match(tool.description, /remove_tags/);
    assert.match(properties.tags.description, /replace/i, "tags is documented as a whole-list replacement");
    assert.match(properties.tags.description, /add_tags/);
    assert.match(properties.tags.description, /overwrit|dropping|erase/i, "the whole-list form warns that it overwrites other writers");
    assert.match(tool.description, /64/, "the per-tag length limit is stated");
    assert.match(tool.description, /200/, "the list-size limit is stated");
    assert.match(tool.description, /adds new tags/, "the 200 limit is stated as a result limit for writes that add tags");
    assert.match(tool.description, /1000 items/, "the per-array size is stated");
    assert.match(tool.description, /several removals/, "an asset over that size is trimmed in steps");
    for (const field of ["tags", "add_tags", "remove_tags"]) {
      assert.equal(properties[field].maxItems, 1000, `${field} is only bounded against abuse; the 200-tag result limit is checked by the store`);
    }
  });
});

test("MCP add_tags and remove_tags also work on the legacy JSON backend", async (t) => {
  const workspace = await createMcpWorkspace({ after() {} }, { jsonLibrary: true });
  deferTestPathRemoval(workspace.root, { recursive: true, force: true });
  const server = startMcpServer(t, workspace);
  await server.request("initialize", { protocolVersion: "2025-11-25" });
  await server.callToolStrict("asset_create", {
    assetId: "json-tags",
    imagePath: await writePngFixture(join(workspace.imagesDir, "json-tags.png")),
    prompt: "json backend",
    tags: ["base"],
  });
  const added = await server.callToolStrict("asset_update_metadata", { assetId: "json-tags", add_tags: ["one", "Two", "BASE"] });
  assert.deepEqual(sorted(added.structuredContent.asset.tags), sorted(["base", "one", "Two"]));
  const removed = await server.callToolStrict("asset_update_metadata", { assetId: "json-tags", remove_tags: ["BASE", "none"], rating: 2 });
  assert.deepEqual(sorted(removed.structuredContent.asset.tags), sorted(["one", "Two"]));
  assert.equal(removed.structuredContent.asset.rating, 2);
  const conflict = await server.callTool("asset_update_metadata", { assetId: "json-tags", add_tags: ["x"], remove_tags: ["x"] });
  assert.equal(conflict.structuredContent.error.code, "TAG_CHANGE_CONFLICT");
  const fetched = await server.callToolStrict("asset_get", { assetId: "json-tags" });
  assert.deepEqual(sorted(fetched.structuredContent.asset.tags), sorted(["one", "Two"]));
});
