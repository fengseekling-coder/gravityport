import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { PIXEL_HASH_VERSION } from "../lib/image-pixel-hash.js";
import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import { createGalleryQueries } from "../lib/sqlite-store/gallery-queries.mjs";
import { openDatabase } from "../lib/sqlite-store/schema.mjs";
import { createTargetScope } from "../lib/sqlite-store/target-scope.mjs";
import { syncAssetFtsEntry } from "../lib/sqlite-store/search-index.mjs";
import { isolatedSourceOptions } from "./helpers/isolated-sources.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const gallery = { view: "gallery", scope: "all" };
const favorites = { ...gallery, scope: "favorite" };
const trash = { ...gallery, scope: "trash" };

async function fixture(t, ids = ["a", "b", "c", "d", "e"]) {
  const root = await mkdtemp(join(tmpdir(), "gp-scope-batch-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const libraryDir = join(root, "library");
  const runtime = await startMosaRuntime({
    port: 0,
    projectRoot: root,
    libraryDir,
    generatedImagesDir: join(root, "generated-images"),
    ...isolatedSourceOptions(root),
  });
  t.after(() => runtime.stop());
  assert.equal(runtime.storage, "sqlite");
  const db = new Database(sqliteDatabasePath(libraryDir), { fileMustExist: true });
  t.after(() => db.close());
  const originals = join(libraryDir, "assets", "default", "original");
  await mkdir(originals, { recursive: true });
  // Seed without derivative jobs so unrelated writes cannot advance the revision.
  const insert = db.prepare(`
    INSERT INTO assets (
      project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio, business_fields_json,
      theme, source_type, source_json, metadata_json, search_text, media_kind, category, created_at, updated_at
    ) VALUES (
      'default', @id, @id || '.png', @path, @hash, @prompt, '', '', '', '{}',
      '', 'local-file', @source, '{}', @prompt, 'image', @category, '2026-01-01', '2026-01-01'
    )
  `);
  db.transaction(() => {
    for (const [index, id] of ids.entries()) {
      const hash = (index + 1).toString(16).padStart(64, "0");
      const source = JSON.stringify({ content_sha256: hash, pixel_sha256: hash, pixel_hash_version: PIXEL_HASH_VERSION });
      const prompt = ["a", "b", "c", "e"].includes(id) ? "harbor" : "";
      const category = id === "e" ? "Still life" : "Landscape";
      insert.run({ id, path: join(originals, `${id}.png`), hash, source, prompt, category });
      if (prompt) syncAssetFtsEntry(db, "default", id, prompt, null);
    }
  })();

  async function send(path, body, status = 200, method = "POST") {
    const response = await fetch(runtime.url + path, {
      method,
      headers: { "content-type": "application/json", "x-mosa-client-token": runtime.clientToken },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(json).slice(0, 500)}`);
    return json;
  }
  async function batch(action, assetIds, scope, rejected = [], extra = {}) {
    const body = await send("/api/assets/batch", { action, assetIds, scope, ...extra }, rejected.length ? 207 : 200);
    assert.equal(body.partial, rejected.length > 0);
    assert.deepEqual(body.results.map((item) => item.id), assetIds);
    const failures = body.results.filter((item) => item.ok === false);
    assert.deepEqual(failures.map((item) => item.id), rejected);
    for (const failure of failures) {
      assert.equal(failure.code, "TARGET_OUT_OF_SCOPE");
      assert.ok(typeof failure.error === "string" && failure.error.length > 0);
    }
    return body.results;
  }
  const stack = async (assetIds) => (await send("/api/asset-stacks", { assetIds }, 201)).stack.id;
  const changes = (since = 0) => send(`/api/library-changes?since=${since}`, undefined, 200, "GET");
  const row = (id) => db.prepare("SELECT * FROM assets WHERE id = ?").get(id);
  function writer() {
    const store = createSqliteAssetStore({ projectRoot: root, libraryDir, ...isolatedSourceOptions(root) });
    t.after(() => store.close());
    return store;
  }
  return { db, send, batch, stack, changes, row, writer };
}

test("inside a stack, trash skips a moved member, a non-match and a stack target", async (t) => {
  const { send, batch, stack, row, changes } = await fixture(t);
  const stackId = await stack(["a", "b", "c", "d", "e"]);
  await send(`/api/asset-stacks/${stackId}/assets`, { assetIds: ["b"] }, 200, "DELETE");
  const scope = { request: { ...gallery, stackId, query: "harbor", facets: { category: "Landscape" } }, stackOf: { c: stackId } };
  const before = (await changes()).currentRevision;
  const results = await batch("trash", ["b", "a", "c", "d", "e", "missing"], scope, ["b", "c", "d", "e", "missing"]);
  assert.equal(results[1].trashed, true);
  assert.ok(row("a").deleted_at);
  for (const id of ["b", "c", "d", "e"]) assert.equal(row(id).deleted_at, null);
  const delta = await changes(before);
  assert.deepEqual(delta.changes.filter((c) => c.kind === "asset-deleted").map((c) => c.entityId), ["a"]);
  assert.ok(delta.changes.every((c) => c.assetIds.every((id) => id === "a")));
  await send(`/api/asset-stacks/${stackId}`, {}, 200, "DELETE");
  await batch("trash", ["c"], { request: { ...gallery, stackId } }, ["c"]);
  assert.equal(row("c").deleted_at, null);
});

test("a new stack cover loses its standalone identity, while the selected stack survives a cover change", async (t) => {
  const { db, send, batch, stack, row, changes } = await fixture(t);
  const stackId = await stack(["a", "b", "c"]);
  const before = (await changes()).currentRevision;
  const ids = ["a", "b", "d"];
  const scope = { request: gallery, stackOf: { b: "other", d: stackId } };
  for (const action of ["group", "favorite", "curate", "trash", "archive", "restore"]) {
    await batch(action, ids, scope, ids, { group: "Never created" });
  }
  const delta = await changes(before);
  assert.equal(delta.currentRevision, before);
  assert.deepEqual(delta.changes, []);
  assert.equal(db.prepare("SELECT 1 FROM groups WHERE name = 'Never created'").get(), undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM automatic_ingest_suppressions").get().n, 0);

  const selected = { request: gallery, stackOf: { a: stackId, b: stackId, c: stackId } };
  const reordered = await send(`/api/asset-stacks/${stackId}/order`, { assetIds: ["c", "a", "b"] }, 200, "PATCH");
  assert.equal(reordered.stack.cover_asset_id, "c");
  await batch("trash", ["a", "b", "c", "d"], selected);
  for (const id of ["a", "b", "c", "d"]) assert.ok(row(id).deleted_at);
});

test("flat search and learning-library operations accept only matching asset targets", async (t) => {
  const { batch, stack, row, send, changes } = await fixture(t);
  const stackId = await stack(["a", "b", "c"]);
  const before = (await changes()).currentRevision;
  const search = { request: { ...gallery, query: "harbor" }, stackOf: { b: stackId } };
  const grouped = await batch("group", ["a", "b", "d"], search, ["b", "d"], { group: "Harbors" });
  assert.equal(grouped[0].group, "Harbors");
  assert.deepEqual(["a", "b", "d"].map((id) => row(id).group_name), ["Harbors", "", ""]);
  assert.deepEqual((await changes(before)).changes.map((c) => c.assetIds), [["a"]]);

  const { library } = await send("/api/learning-libraries", { name: "Study" }, 201);
  await send(`/api/learning-libraries/${library.id}/members`, { assetIds: ["a", "b"] });
  const study = { request: { ...gallery, learningLibrary: library.id }, stackOf: { a: stackId } };
  const curated = await batch("curate", ["a", "b", "c"], study, ["a", "c"]);
  assert.equal(curated[1].curated, true);
  assert.deepEqual(["a", "b", "c"].map((id) => Boolean(JSON.parse(row(id).metadata_json).curated)), [false, true, false]);
});

test("the recent window and a stack opened from a learning library are valid scopes", async (t) => {
  const { batch, stack, row, send } = await fixture(t);
  // Every fixture row dates from January: nothing is recent.
  await batch("trash", ["a"], { request: { ...gallery, scope: "recent", recent: true } }, ["a"]);
  await batch("trash", ["a"], { request: { ...gallery, recent: true } }, ["a"]);
  const stackId = await stack(["a", "b", "c"]);
  const { library } = await send("/api/learning-libraries", { name: "Study" }, 201);
  await send(`/api/learning-libraries/${library.id}/members`, { assetIds: ["a"] });
  await batch("favorite", ["a", "b"], { request: { ...gallery, stackId, learningLibrary: library.id } }, ["b"]);
  // The list a scope is picked from applies the very same filters.
  const list = async (params) => (await send(`/api/asset-stacks/${stackId}/assets?project=default${params}`, undefined, 200, "GET")).assets.map((asset) => asset.id);
  assert.deepEqual(await list(`&learningLibrary=${library.id}`), ["a"]);
  assert.deepEqual((await list("")).sort(), ["a", "b", "c"]);
  assert.deepEqual(await list("&createdAfter=2100-01-01"), []);
  assert.deepEqual(["a", "b"].map((id) => [row(id).favorite, row(id).deleted_at]), [[1, null], [0, null]]);
});

test("with no stacks, gallery filters still apply and expanded members cannot become loose targets", async (t) => {
  const { batch, row, changes } = await fixture(t);
  const legacy = await batch("favorite", ["a", "b"]);
  assert.deepEqual(legacy, [{ id: "a", favorite: true }, { id: "b", favorite: true }]);
  const before = (await changes()).currentRevision;
  const scope = { request: favorites, stackOf: { b: "gone" } };
  await batch("favorite", ["a", "b", "c"], scope, ["b", "c"], { favorite: false });
  assert.deepEqual(["a", "b", "c"].map((id) => row(id).favorite), [0, 1, 0]);
  assert.deepEqual((await changes(before)).changes.map((c) => c.entityId), ["a"]);
});

test("unfavoriting a whole stack verifies all members before its last match disappears", async (t) => {
  const { batch, stack, row, changes } = await fixture(t);
  const stackId = await stack(["a", "b", "c"]);
  await batch("favorite", ["a", "b"]);
  const scope = { request: favorites, stackOf: { a: stackId, b: stackId, c: stackId } };
  const before = (await changes()).currentRevision;
  const results = await batch("favorite", ["a", "b", "c"], scope, [], { favorite: false });
  assert.deepEqual(results, ["a", "b", "c"].map((id) => ({ id, favorite: false })));
  for (const id of ["a", "b", "c"]) {
    assert.equal(row(id).favorite, 0);
    assert.equal(row(id).updated_at, "2026-01-01");
  }
  const delta = await changes(before);
  assert.deepEqual(delta.changes.map((c) => [c.kind, c.entityId, c.flags, c.detail]), [
    ["asset-updated", "a", ["favorite"], { favorite: false }],
    ["asset-updated", "b", ["favorite"], { favorite: false }],
  ]);
  await batch("favorite", ["a", "b", "c"], scope, ["a", "b", "c"]);
});

test("archive preserves the batch reason and scoped restore accepts only plain trash targets", async (t) => {
  const { batch, row, stack } = await fixture(t);
  const stackId = await stack(["a", "b", "c", "d"]);
  await batch("archive", ["a", "b", "d"], { request: { ...gallery, query: "harbor" } }, ["d"]);
  assert.equal(row("d").deleted_at, null);
  assert.equal(JSON.parse(row("a").metadata_json).trash_reason.code, "batch");
  // Trash keeps membership rows so restore can put the asset back in place.
  await batch("favorite", ["a"], { request: gallery, stackOf: { a: stackId } }, ["a"]);
  assert.equal(row("a").favorite, 0);
  const restored = await batch("restore", ["a", "b", "c"], { request: trash, stackOf: { b: stackId } }, ["b", "c"]);
  assert.equal(restored[0].restored, true);
  assert.equal(row("a").deleted_at, null);
  assert.ok(row("b").deleted_at);
});

test("permanent deletion verifies the trash view and preserves bytes on rejection", async (t) => {
  const { send, batch, row, changes } = await fixture(t);
  const path = "/api/assets/default/a/permanent";
  const file = row("a").original_path;
  await writeFile(file, "original");
  await batch("trash", ["a"], { request: gallery });
  const before = (await changes()).currentRevision;
  const denied = await send(path, { scope: { request: gallery } }, 409, "DELETE");
  assert.equal(denied.code, "TARGET_OUT_OF_SCOPE");
  assert.equal((await changes(before)).currentRevision, before);
  assert.equal(await readFile(file, "utf8"), "original");
  assert.ok(row("a").deleted_at);
  await send(path, { scope: { request: trash } }, 200, "DELETE");
  assert.equal(row("a"), undefined);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await send(path, undefined, 200, "DELETE");
});

test("a 1001-member filtered stack stays selectable across 999 + 2 trash batches", async (t) => {
  const ids = Array.from({ length: 1001 }, (_, i) => `item-${i}`);
  const { db, batch, stack } = await fixture(t, ids);
  const stackId = await stack(ids);
  await batch("favorite", [ids.at(-1)]);
  const active = db.prepare("SELECT id FROM assets WHERE deleted_at IS NULL ORDER BY id");
  for (const chunk of [ids.slice(0, 999), ids.slice(999)]) {
    const stackOf = Object.fromEntries(chunk.map((id) => [id, stackId]));
    const results = await batch("trash", chunk, { request: favorites, stackOf });
    assert.ok(results.every((result) => result.trashed));
    assert.deepEqual(active.all().map((item) => item.id), chunk.length === 999 ? ids.slice(999).sort() : []);
  }
});

test("a scoped drop of more than 2000 cards is one write, in order, and one undo", async (t) => {
  const ids = Array.from({ length: 2003 }, (_, i) => `m${i}`);
  const { db, send, changes, stack } = await fixture(t, ["t", "u", ...ids]);
  const source = await stack(ids.slice(0, 2000));
  await send(`/api/asset-stacks/${source}/assets`, { assetIds: ids.slice(2000) });
  const target = await stack(["t", "u"]);
  const members = (id) => db.prepare("SELECT asset_id FROM asset_stack_members WHERE stack_id = ? ORDER BY position, asset_id").pluck().all(id);
  const drop = "/api/asset-stacks/drop";
  // Without a scope a request keeps its size limit.
  assert.equal((await send(drop, { assetIds: ids, targetAssetId: "t" }, 400)).code, "STACK_MOVE_BATCH_SIZE_INVALID");
  const before = (await changes()).currentRevision;
  const stackOf = { ...Object.fromEntries(ids.map((id) => [id, source])), t: target };
  const result = await send(drop, { assetIds: ids, targetAssetId: "t", scope: { request: gallery, stackOf } });
  assert.deepEqual(result.outOfScopeIds, []);
  assert.equal((await changes()).currentRevision, before + 1);
  assert.deepEqual(members(target), ["t", "u", ...ids]);
  await send("/api/asset-stacks/undo-drop", {
    projectId: "default", stackId: target, created: false, targetAssetId: "t", looseAssetIds: [],
    sources: result.sources.map(({ memberIdsBefore, ...entry }) => ({ ...entry, memberIds: memberIdsBefore })),
  });
  assert.equal((await changes()).currentRevision, before + 2);
  assert.deepEqual(members(target), ["t", "u"]);
  const rebuilt = db.prepare("SELECT stack_id FROM asset_stack_members WHERE asset_id = 'm0'").pluck().get();
  assert.deepEqual(members(rebuilt), ids);
});

test("a scope check answers for every target, past the select-all page size", async (t) => {
  const { db } = await fixture(t, ["a"]);
  const extra = 20_003;
  db.transaction(() => {
    const copy = db.prepare(`
      INSERT INTO assets (project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio, business_fields_json,
        theme, source_type, source_json, metadata_json, search_text, media_kind, category, created_at, updated_at)
      SELECT project_id, @id, @id || '.png', original_path, @id, prompt, skill, style, ratio, business_fields_json,
        theme, source_type, source_json, metadata_json, search_text, media_kind, category, created_at, updated_at
      FROM assets WHERE id = 'a'
    `);
    for (let i = 0; i < extra; i += 1) copy.run({ id: `x${i}` });
    db.prepare("INSERT INTO asset_stacks (project_id, id, created_at, updated_at, sort_created_at, sort_name) VALUES ('default', 's', '2026-01-01', '2026-01-01', '2026-01-01', '')").run();
    const join = db.prepare("INSERT INTO asset_stack_members (project_id, stack_id, asset_id, position, added_at) VALUES ('default', 's', ?, ?, '2026-01-01')");
    ["x0", "x20002"].forEach((id, index) => join.run(id, index + 1));
  })();
  const { verify } = createTargetScope({
    database: db, membership: (filters, ids) => createGalleryQueries(db).membership(filters, ids),
  });
  const ids = Array.from({ length: extra }, (_, i) => `x${i}`);
  assert.deepEqual([...verify("default", { request: gallery }, ids).rejected].sort(), ["x0", "x20002"]);
  // A flat view lists members of a stack as cards of their own.
  db.exec("UPDATE assets SET deleted_at = '2026-01-02' WHERE id <> 'a'");
  const flat = verify("default", { request: trash }, ids);
  assert.equal(flat.allowed.size, extra);
  assert.equal(flat.rejected.size, 0);
});

test("invalid scopes cannot fall through to legacy writes", async (t) => {
  const { send, changes, row } = await fixture(t);
  const before = (await changes()).currentRevision;
  for (const scope of [
    null, false, "", [], {}, { request: {} }, { request: null }, { request: [] }, { request: "gallery" },
    { request: gallery, stackOf: null }, { request: gallery, stackOf: [] },
    { request: gallery, stackOf: { a: 42 } }, { request: gallery, stackOf: { b: "s" } },
    { request: gallery, loadedThrough: false }, { request: { ...gallery, stackId: 5 } },
    { request: { ...gallery, facets: "bad" } }, { request: { ...gallery, createdAfter: "bad" } },
  ]) {
    const result = await send("/api/assets/batch", { action: "trash", assetIds: ["a"], scope }, 400);
    assert.equal(result.code, "TARGET_SCOPE_INVALID");
  }
  const invalid = await send("/api/assets/default/a/permanent", { scope: null }, 400, "DELETE");
  assert.equal(invalid.code, "TARGET_SCOPE_INVALID");
  assert.equal((await changes()).currentRevision, before);
  assert.equal(row("a").deleted_at, null);
});

test("scoped aliases write once, return original spellings and never retarget a stack member", async (t) => {
  const { batch, stack, row, changes } = await fixture(t);
  const stackId = await stack(["a", "b"]);
  const ids = [" a ", "b ", " c ", "c"];
  const scope = { request: gallery, stackOf: { "b ": stackId } };
  const before = (await changes()).currentRevision;
  await batch("favorite", ids, scope, [" a "]);
  assert.deepEqual((await changes(before)).changes.map((change) => change.entityId), ["b", "c"]);
  await batch("group", ids, scope, [" a "], { group: "assigned" });
  await batch("curate", ids, scope, [" a "]);
  assert.deepEqual(["a", "b", "c"].map((id) => row(id).group_name), ["", "assigned", "assigned"]);
  await batch("trash", ids, scope, [" a "]);
  await batch("restore", ids, { request: trash }, [" a "]);
  assert.equal(row("a").favorite, 0);
  assert.equal(row("c").deleted_at, null);
});

test("a second connection can commit during trash preparation but cannot change the verified selection during writes", async (t) => {
  const { writer, db, changes, row } = await fixture(t, ["a", "b", "c"]);
  const store = writer();
  const scope = { request: { ...favorites, query: "harbor" } };
  db.exec("UPDATE assets SET favorite = 1");
  const page = await store.listAssetPage({ query: "harbor", favorite: true, limit: 100 });
  assert.deepEqual(page.assets.map((asset) => asset.id).sort(), ["a", "b", "c"]);
  const before = (await changes()).currentRevision;
  const lock = store.withAssetLifecycleLocks.bind(store);
  store.withAssetLifecycleLocks = (pid, ids, task) => lock(pid, ids, () => {
    // The async callback has read the rows and yielded to collectIdentities.
    const pending = task();
    db.exec("UPDATE assets SET favorite = 0 WHERE id = 'a'");
    return pending;
  });
  const result = await store.deleteAssets("default", ["a", "b"], { scope });
  assert.equal(result.results[0].code, "TARGET_OUT_OF_SCOPE");
  assert.equal(result.results[1].trashed, true);
  assert.equal(row("a").deleted_at, null);
  assert.ok(row("b").deleted_at);
  assert.deepEqual((await changes(before)).changes.map((change) => change.entityId), ["b"]);

  // Attempt a real competing write between membership and the first UPDATE.
  db.pragma("busy_timeout = 0");
  const prepare = Database.prototype.prepare;
  let blocked = false;
  t.mock.method(Database.prototype, "prepare", function (sql) {
    if (this !== db && /UPDATE assets SET favorite = @value/.test(sql)) {
      assert.equal(this.inTransaction, true);
      assert.throws(() => db.exec("UPDATE assets SET favorite = 0 WHERE id = 'c'"), { code: "SQLITE_BUSY" });
      blocked = true;
    }
    return prepare.call(this, sql);
  });
  await store.setAssetsFavorite("default", ["c"], false, { scope });
  assert.equal(blocked, true);
  assert.equal(row("c").favorite, 0);
});

test("scoped requests on a legacy JSON library fail explicitly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gp-scope-json-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const libraryDir = join(root, "library");
  const project = join(libraryDir, "assets", "default");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "groups.json"), "[]");
  const runtime = await startMosaRuntime({ port: 0, projectRoot: root, libraryDir, ...isolatedSourceOptions(root) });
  t.after(() => runtime.stop());
  assert.equal(runtime.storage, "json");
  for (const action of ["group", "favorite", "trash", "archive", "curate", "restore", "permanent"]) {
    const permanent = action === "permanent";
    const response = await fetch(runtime.url + (permanent ? "/api/assets/default/a/permanent" : "/api/assets/batch"), {
      method: permanent ? "DELETE" : "POST",
      headers: { "content-type": "application/json", "x-mosa-client-token": runtime.clientToken },
      body: JSON.stringify({ action, assetIds: ["a"], scope: { request: gallery } }),
    });
    assert.equal(response.status, 501);
    assert.equal((await response.json()).code, "TARGET_SCOPE_UNAVAILABLE");
  }
});

test("permanent deletion rolls back staged files when a second writer restores the asset during preparation", async (t) => {
  const { writer, db, row, changes } = await fixture(t, ["a"]);
  const store = writer();
  const file = row("a").original_path;
  await writeFile(file, "original");
  db.exec("UPDATE assets SET deleted_at = '2026-01-02' WHERE id = 'a'");
  const lock = store.withAssetLifecycleLock.bind(store);
  store.withAssetLifecycleLock = (pid, id, task) => lock(pid, id, () => {
    const pending = task();
    db.exec("UPDATE assets SET deleted_at = NULL WHERE id = 'a'");
    return pending;
  });
  const before = (await changes()).currentRevision;
  await assert.rejects(store.permanentlyDeleteAsset("default", "a", { scope: { request: trash } }), {
    code: "TARGET_OUT_OF_SCOPE",
  });
  assert.equal(row("a").deleted_at, null);
  assert.equal(await readFile(file, "utf8"), "original");
  assert.equal((await changes()).currentRevision, before);
});

test("a stack down to one live member is a plain card and is acted on as one", async (t) => {
  const { batch, stack, row } = await fixture(t);
  const id = await stack(["a", "b"]);
  await batch("trash", ["b"], { request: { ...gallery, stackId: id } });
  // The stack card the user had picked is gone; the plain card is not.
  await batch("trash", ["a"], { request: gallery, stackOf: { a: id } }, ["a"]);
  assert.equal(row("a").deleted_at, null);
  await batch("trash", ["a"], { request: gallery });
  assert.ok(row("a").deleted_at);
});

test("a filtered removal keeps the refused cover and still journals it for other windows", async (t) => {
  const { batch, send, stack, changes } = await fixture(t);
  const stackId = await stack(["a", "b", "c"]);
  await batch("favorite", ["b"]);
  const before = (await changes()).currentRevision;
  const result = await send(`/api/asset-stacks/${stackId}/assets`, {
    assetIds: ["a", "b"], scope: { request: { ...favorites, stackId } },
  }, 200, "DELETE");
  assert.deepEqual(result.outOfScopeIds, ["a"]);
  assert.equal(result.stack.cover_asset_id, "a");
  const [change] = (await changes(before)).changes;
  assert.deepEqual([...change.assetIds].sort(), ["a", "b"]);
});

test("verification reads current FTS membership without consulting a cached page or counting the view", async (t) => {
  const { db, stack } = await fixture(t);
  const stackId = await stack(["a", "b"]);
  const database = openDatabase(db.name);
  t.after(() => database.close());
  const queries = createGalleryQueries(database);
  const targets = createTargetScope({ database, membership: queries.membership.bind(queries) });
  const ids = ["a", "b"];
  const request = { ...favorites, query: "harbor" };
  database.exec("UPDATE assets SET favorite = 1");
  const filters = { query: request.query, favorite: true, includeTotal: false, assetIds: ids, stackCoverAnnotations: false, limit: 20000 };
  assert.equal(queries.listAssetPage(filters).assets.length, 2);
  const prepare = database.prepare.bind(database);
  t.mock.method(database, "prepare", (sql) => {
    assert.doesNotMatch(sql, /SELECT\s+COUNT\(\*\)\s+AS\s+(?:total|count)\b/i);
    return prepare(sql);
  });
  database.transaction(() => {
    // A write on this connection leaves PRAGMA data_version unchanged.
    database.exec("UPDATE assets SET favorite = 0 WHERE id = 'a'");
    assert.deepEqual([...targets.verify("default", { request }, ids).allowed], ["b"]);
    assert.deepEqual([...targets.verify("default", { request: { ...request, stackId } }, ids).allowed], ["b"]);
    const whole = { request: favorites, stackOf: { a: stackId, b: stackId } };
    assert.deepEqual([...targets.verify("default", whole, ids).allowed], ids);
  }).immediate();
});

test("a scoped removal may re-key a refused member as upkeep, and journals it", async (t) => {
  const { send, db, batch, stack, changes } = await fixture(t);
  const stackId = await stack(["a", "b", "c"]);
  // Removing c leaves b too close to a under the A2 tail rule.
  db.exec("UPDATE asset_stack_members SET position = 128 WHERE asset_id = 'a'");
  db.exec("UPDATE asset_stack_members SET position = 256 WHERE asset_id = 'b'");
  await batch("favorite", ["c"]);
  const before = (await changes()).currentRevision;
  const result = await send(`/api/asset-stacks/${stackId}/assets`, {
    assetIds: ["b", "c"], scope: { request: { ...favorites, stackId } },
  }, 200, "DELETE");
  assert.deepEqual(result.outOfScopeIds, ["b"]);
  assert.deepEqual(db.prepare("SELECT asset_id FROM asset_stack_members ORDER BY position").pluck().all(), ["a", "b"]);
  assert.notEqual(db.prepare("SELECT position FROM asset_stack_members WHERE asset_id = 'b'").pluck().get(), 256);
  assert.ok((await changes(before)).changes.some((change) => change.assetIds.includes("b")));
});
