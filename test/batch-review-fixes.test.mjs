import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { PIXEL_HASH_VERSION, safePixelDigest } from "../lib/image-pixel-hash.js";
import { LIBRARY_CHANGE_JOURNAL_LIMIT, createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import { repairTagSearchTextBatched } from "../lib/sqlite-store/derived-repair.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

// Review of perf/batch-one (docs/开发/_性能体检-2026-12/审查/第一批-codex审查.md):
// every test here reproduces one finding on the code as reviewed.

const StatementPrototype = Object.getPrototypeOf(new Database(":memory:").prepare("select 1"));

/** Runs `action` after every statement call for which `when(statement, args)` holds. */
function afterStatement(t, method, when, action) {
  const original = StatementPrototype[method];
  StatementPrototype[method] = function patched(...args) {
    const result = original.apply(this, args);
    if (when(this, args)) action(this, args);
    return result;
  };
  t.after(() => { StatementPrototype[method] = original; });
}

async function openStore(t, { count = 0, prefix = "r" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mosa-batch-review-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const generated = join(projectRoot, "generated-images");
  await mkdir(generated, { recursive: true });
  const libraryDir = join(dir, "library");
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  const raw = new Database(sqliteDatabasePath(libraryDir), { timeout: 0 });
  // EXPLAIN QUERY PLAN has to prepare the store's statements, which call these.
  raw.function("mosa_media_kind", { varargs: true }, () => "image");
  t.after(() => { try { raw.close(); } catch { /* closed by the test */ } });
  t.after(() => { try { store.close(); } catch { /* closed by the test */ } });
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = `${prefix}${index}`;
    const imagePath = join(generated, `${id}.png`);
    await writeFile(imagePath, await uniquePngBytes(index + 1));
    await store.createAsset({ projectId: "default", assetId: id, imagePath, prompt: `review ${id}` });
    ids.push(id);
  }
  return { store, raw, ids, generated, dir };
}

const trashedIds = (raw) => raw.prepare("SELECT id FROM assets WHERE deleted_at IS NOT NULL ORDER BY id").all().map((row) => row.id);
const journalRows = (raw) => raw.prepare("SELECT COUNT(*) AS n FROM library_changes").get().n;

// 1 ─────────────────────────────────────────────────────────────────────────
test("batch trash stops when SQLite rolls the whole transaction back", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 5 });
  const rows = journalRows(raw);
  raw.exec(`CREATE TRIGGER review_fail_trash BEFORE UPDATE OF deleted_at ON assets
    WHEN NEW.id = 'r2' AND NEW.deleted_at IS NOT NULL BEGIN SELECT RAISE(ROLLBACK, 'simulated disk failure'); END`);
  const outcome = await store.deleteAssets("default", ids);
  assert.deepEqual(outcome.results.map((entry) => entry.ok), ids.map(() => false), "every item of a rolled-back batch is reported failed");
  assert.deepEqual(trashedIds(raw), [], "nothing is written outside the rolled-back transaction");
  assert.equal(journalRows(raw), rows, "the journal describes nothing that did not happen");
});

test("batch restore stops when SQLite rolls the whole transaction back", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 5 });
  await store.deleteAssets("default", ids);
  const rows = journalRows(raw);
  raw.exec(`CREATE TRIGGER review_fail_restore BEFORE UPDATE OF deleted_at ON assets
    WHEN NEW.id = 'r2' AND NEW.deleted_at IS NULL BEGIN SELECT RAISE(ROLLBACK, 'simulated disk failure'); END`);
  const outcome = await store.restoreAssets("default", ids);
  assert.deepEqual(outcome.results.map((entry) => entry.ok), ids.map(() => false));
  assert.deepEqual(trashedIds(raw), [...ids].sort(), "no item was restored outside the rolled-back transaction");
  assert.equal(journalRows(raw), rows);
});

// 2 ─────────────────────────────────────────────────────────────────────────
test("a journal pruned into the middle of a batch is reported incomplete", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 41 });
  const batch = ids.slice(0, 40);
  const spare = ids[40];
  const rowsBefore = journalRows(raw);
  await store.toggleFavorite("default", spare);
  const perWrite = journalRows(raw) - rowsBefore;
  const since = (await store.libraryChangeState("default")).revision;
  const before = journalRows(raw);
  await store.deleteAssets("default", batch);
  const afterBatch = journalRows(raw);
  assert.equal(afterBatch - before, batch.length);
  // Fill the journal with another project's rows so that the next write prunes
  // the oldest `before + 20` rows: everything older than the batch plus its
  // first twenty records.
  const filler = LIBRARY_CHANGE_JOURNAL_LIMIT + before + 20 - afterBatch - perWrite;
  const revision = (await store.libraryChangeState("default")).revision;
  const insert = raw.prepare(`INSERT INTO library_changes (project_id, revision, kind, entity_type, entity_id, flags_json, asset_ids_json, detail_json, created_at)
    VALUES ('other', ?, 'asset-updated', 'asset', 'x', '[]', '[]', '{}', '2026-01-01T00:00:00.000Z')`);
  raw.transaction(() => { for (let index = 0; index < filler; index += 1) insert.run(revision); })();
  await store.toggleFavorite("default", spare);
  assert.ok(journalRows(raw) >= LIBRARY_CHANGE_JOURNAL_LIMIT && journalRows(raw) <= LIBRARY_CHANGE_JOURNAL_LIMIT + ids.length, "the journal sits at its retention limit");

  const delta = await store.listLibraryChangesSince("default", since);
  assert.equal(delta.complete, false, "records of the batch were pruned: the caller must recover instead of trusting the delta");
});

// 3 ─────────────────────────────────────────────────────────────────────────
// Another connection commits between the first read of the transaction and its
// first write. A deferred transaction then fails with SQLITE_BUSY_SNAPSHOT.
function commitFromAnotherConnection(t, raw) {
  const state = { fired: 0, blocked: 0, locked: false };
  // Only the write lock counts: a plain read snapshot lets other writers in.
  afterStatement(t, "run", (statement) => /^(BEGIN IMMEDIATE|COMMIT|ROLLBACK)/i.test(String(statement.source)), (statement) => {
    state.locked = /^BEGIN IMMEDIATE/i.test(String(statement.source));
  });
  afterStatement(
    t,
    "all",
    (statement) => state.locked && statement.database.inTransaction && state.fired === 0,
    () => {
      state.fired += 1;
      try {
        raw.prepare("INSERT OR REPLACE INTO library_meta (key, value, updated_at) VALUES ('review-probe', 'x', '2026-01-01')").run();
      } catch { state.blocked += 1; }
    },
  );
  afterStatement(
    t,
    "get",
    (statement) => state.locked && statement.database.inTransaction && state.fired === 0,
    () => {
      state.fired += 1;
      try {
        raw.prepare("INSERT OR REPLACE INTO library_meta (key, value, updated_at) VALUES ('review-probe', 'x', '2026-01-01')").run();
      } catch { state.blocked += 1; }
    },
  );
  return state;
}

test("batch trash does not fail when another connection commits mid-transaction", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 4 });
  const state = commitFromAnotherConnection(t, raw);
  const outcome = await store.deleteAssets("default", ids);
  assert.deepEqual(outcome.results.map((entry) => entry.ok === false ? entry.code : "ok"), ids.map(() => "ok"));
  assert.deepEqual(trashedIds(raw), [...ids].sort());
  assert.equal(state.fired, 1, "the other connection did try to commit inside the transaction");
  assert.equal(state.blocked, 1, "and was held out by the write lock the transaction already owned");
});

test("batch restore does not fail when another connection commits mid-transaction", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 4 });
  await store.deleteAssets("default", ids);
  const state = commitFromAnotherConnection(t, raw);
  const outcome = await store.restoreAssets("default", ids);
  assert.deepEqual(outcome.results.map((entry) => entry.ok === false ? entry.code : "ok"), ids.map(() => "ok"));
  assert.deepEqual(trashedIds(raw), []);
  assert.equal(state.fired, 1, "the other connection did try to commit inside the transaction");
  assert.equal(state.blocked, 1, "and was held out by the write lock the transaction already owned");
});

test("single trash and restore do not fail when another connection commits mid-transaction", async (t) => {
  const { store, raw } = await openStore(t, { count: 2 });
  const state = commitFromAnotherConnection(t, raw);
  await store.deleteAsset("default", "r0");
  assert.deepEqual(trashedIds(raw), ["r0"]);
  assert.deepEqual([state.fired, state.blocked], [1, 1], "trash: the other connection was held out");
  state.fired = 0;
  state.blocked = 0;
  await store.restoreAsset("default", "r0");
  assert.deepEqual(trashedIds(raw), []);
  assert.deepEqual([state.fired, state.blocked], [1, 1], "restore: the other connection was held out");
});

// 4 ─────────────────────────────────────────────────────────────────────────
test("restoring clears the legacy no-pixel suppression record even when a cached digest exists", async (t) => {
  const { store, raw, generated } = await openStore(t, { count: 2 });
  for (const id of ["r0", "r1"]) {
    const original = join(generated, `${id}.png`);
    const contentHash = createHash("sha256").update(await readFile(original)).digest("hex");
    const digest = await safePixelDigest(original);
    raw.prepare(`INSERT OR REPLACE INTO asset_perceptual_hashes (project_id, asset_id, algorithm, hash, pixel_sha256, pixel_hash_version, computed_at)
      VALUES ('default', ?, 'dhash', 'aa', ?, ?, '2026-01-01')`).run(id, digest, PIXEL_HASH_VERSION);
    // As an older build left it: trashed while the picture could not be decoded.
    raw.prepare("UPDATE assets SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    raw.prepare(`INSERT OR REPLACE INTO automatic_ingest_suppressions (project_id, content_sha256, pixel_sha256, pixel_hash_version, deleted_at, reason)
      VALUES ('default', ?, '', '', '2026-01-01T00:00:00.000Z', 'user-deleted')`).run(contentHash);
  }
  const suppressions = () => raw.prepare("SELECT COUNT(*) AS n FROM automatic_ingest_suppressions WHERE pixel_sha256 = ''").get().n;
  assert.equal(suppressions(), 2);
  await store.restoreAsset("default", "r0");
  assert.equal(suppressions(), 1, "single restore removes the record it was trashed under");
  await store.restoreAssets("default", ["r1"]);
  assert.equal(suppressions(), 0, "batch restore removes it too");
});

test("a failed item keeps its cached-digest backfill out of the database", async (t) => {
  const { store, raw, generated } = await openStore(t, { count: 1 });
  const original = join(generated, "r0.png");
  // A cached row whose digest is stale (older algorithm version): the identity
  // is recomputed and written back, but only together with the item itself.
  raw.prepare(`INSERT OR REPLACE INTO asset_perceptual_hashes (project_id, asset_id, algorithm, hash, pixel_sha256, pixel_hash_version, computed_at)
    VALUES ('default', 'r0', 'dhash', 'aa', '', '', '2026-01-01')`).run();
  raw.exec(`CREATE TRIGGER review_fail_item BEFORE UPDATE OF deleted_at ON assets
    WHEN NEW.id = 'r0' AND NEW.deleted_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'simulated item failure'); END`);
  const outcome = await store.deleteAssets("default", ["r0"]);
  assert.equal(outcome.results[0].ok, false);
  assert.equal(
    raw.prepare("SELECT pixel_sha256 FROM asset_perceptual_hashes WHERE asset_id = 'r0'").get().pixel_sha256,
    "",
    `the digest of ${original} is not backfilled for an item that failed`,
  );
});

// 5 ─────────────────────────────────────────────────────────────────────────
test("batch restore re-checks every asset inside the transaction", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 2 });
  await store.deleteAsset("default", "r0");
  // r1 is active when the batch reads it; another process trashes it while the
  // batch is still hashing r0's file.
  let fired = false;
  afterStatement(
    t,
    "get",
    (statement, args) => !fired && statement.source.includes("SELECT * FROM assets WHERE project_id = ? AND id = ?") && args[1] === "r1",
    () => {
      fired = true;
      raw.prepare("UPDATE assets SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = 'r1'").run();
    },
  );
  const outcome = await store.restoreAssets("default", ids);
  assert.equal(fired, true, "the other process did trash r1 while the batch was hashing files");
  for (const entry of outcome.results) {
    const stillTrashed = trashedIds(raw).includes(entry.id);
    assert.equal(entry.ok === false, stillTrashed, `${entry.id}: the report matches the stored state`);
  }
  assert.deepEqual(outcome.results.map((entry) => entry.restored), [true, true], "the next round restores the late arrival");
  assert.deepEqual(trashedIds(raw), []);
});

// 7 ─────────────────────────────────────────────────────────────────────────
test("navigation counts never mix two states of the library", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 560 });
  const first = ids[0];
  const last = ids[ids.length - 1];
  const scan = store.listNavigationStats("default");
  setImmediate(() => {
    raw.prepare("UPDATE assets SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(first, last);
  });
  const navigation = await scan;
  const bothActive = navigation.total === 560 && navigation.trash === 0;
  const bothTrashed = navigation.total === 558 && navigation.trash === 2;
  assert.ok(bothActive || bothTrashed, `one asset moved while the other did not: total=${navigation.total} trash=${navigation.trash}`);
});

// 8 ─────────────────────────────────────────────────────────────────────────
test("the startup derivative scan never queues an asset that was trashed or deleted while it yielded", async (t) => {
  const { store, raw } = await openStore(t, { count: 300 });
  raw.exec("DELETE FROM derivative_jobs");
  const scan = store.enqueueMissingDerivatives({ mode: "startup" });
  setImmediate(() => {
    raw.prepare("UPDATE assets SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = 'r0'").run();
    raw.prepare("DELETE FROM assets WHERE id = 'r1'").run();
  });
  await scan;
  const queued = new Set(raw.prepare("SELECT asset_id FROM derivative_jobs").all().map((row) => row.asset_id));
  assert.equal(queued.has("r0"), false, "a trashed asset gets no job");
  assert.equal(queued.has("r1"), false, "a permanently deleted asset gets no job");
  assert.equal(queued.has("r2"), true, "an untouched asset is still queued");
});

// 9 ─────────────────────────────────────────────────────────────────────────
function recordRowidQueries(t) {
  const seen = [];
  for (const method of ["get", "all"]) {
    afterStatement(t, method, (statement) => /(rowid|SUM\(CASE)/.test(statement.source) && /FROM assets/i.test(statement.source), (statement, args) => {
      seen.push({ source: statement.source, args });
    });
  }
  return seen;
}

function planOf(raw, { source, args }) {
  return raw.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...args).map((row) => row.detail).join(" | ");
}

test("scans over sparse rowids do not run one query per gap, and they search by rowid", async (t) => {
  const { store, raw } = await openStore(t, { count: 3 });
  raw.prepare("UPDATE assets SET rowid = 3000000 WHERE id = 'r2'").run();
  const seen = recordRowidQueries(t);
  await store.listNavigationStats("default");
  await store.enqueueMissingDerivatives({ mode: "startup" });
  assert.ok(seen.length < 60, `window queries on a library with three rows: ${seen.length}`);
  const navigation = seen.filter((entry) => /SUM\(CASE/.test(entry.source));
  const derivative = seen.filter((entry) => /mosa_media_kind/.test(entry.source));
  assert.ok(navigation.length >= 1 && derivative.length >= 1, "both scans were observed");
  for (const entry of navigation) assert.match(planOf(raw, entry), /SEARCH a USING (COVERING )?INDEX \w+ \(project_id=\?/);
  for (const entry of derivative) {
    const plan = planOf(raw, entry);
    assert.match(plan, /USING INTEGER PRIMARY KEY \(rowid>\?/, plan);
    assert.doesNotMatch(plan, /assets_[a-z_]*idx/, plan);
  }
});

test("the tag search probe searches the assets table by rowid range", async (t) => {
  const { raw } = await openStore(t, { count: 3 });
  const seen = [];
  afterStatement(t, "all", (statement) => /asset_tags/.test(statement.source) && /rowid/.test(statement.source), (statement, args) => {
    seen.push({ source: statement.source, args });
  });
  const helpers = { loadMetadata: () => ({}), searchableText: () => "", syncAssetFtsEntry() {}, replaceAssetShortTerms() {} };
  await repairTagSearchTextBatched(raw, helpers, {});
  assert.ok(seen.length >= 1);
  const plan = planOf(raw, seen[0]);
  assert.match(plan, /SEARCH a USING INTEGER PRIMARY KEY \(rowid>\?/, plan);
});

// 10 ────────────────────────────────────────────────────────────────────────
// Closes the store at the first yield of the long loop under test.
function closeAtFirstYield(t, store) {
  const original = globalThis.setImmediate;
  let armed = true;
  globalThis.setImmediate = (...args) => {
    if (armed) { armed = false; store.close(); }
    return original(...args);
  };
  t.after(() => { globalThis.setImmediate = original; });
}

test("a navigation scan stops quietly when the store is closed at a yield", async (t) => {
  const { store } = await openStore(t, { count: 300 });
  closeAtFirstYield(t, store);
  await assert.rejects(store.listNavigationStats("default"), { code: "STORE_CLOSED" });
});

test("the startup derivative scan stops quietly when the store is closed at a yield", async (t) => {
  const { store } = await openStore(t, { count: 300 });
  closeAtFirstYield(t, store);
  assert.equal(await store.enqueueMissingDerivatives({ mode: "startup" }), 0);
});

test("the orphan sweep stops quietly when the store is closed at a yield", async (t) => {
  const { store } = await openStore(t, { count: 450 });
  closeAtFirstYield(t, store);
  const outcome = await store.cleanupOrphanedManagedFiles({ olderThanMs: 0 });
  assert.equal(outcome.skipped, true);
});

// PR #377 CI: runtime stop waits on these two before it closes the store, so
// they must stop at a yield on its signal, not only once the store is closed
// (runtime stop went from ~40 ms to ~0.5 s locally and past 3 s on CI).
test("the startup derivative scan stops at a yield once its signal is aborted and queues nothing", async (t) => {
  const { store, raw } = await openStore(t, { count: 300 });
  const jobs = () => raw.prepare("SELECT asset_id, status, updated_at FROM derivative_jobs ORDER BY asset_id").all();
  const before = jobs();
  const abort = new AbortController();
  abort.abort();
  assert.equal(await store.enqueueMissingDerivatives({ mode: "startup", signal: abort.signal }), 0);
  assert.deepEqual(jobs(), before);
});

test("the derivative orphan sweep stops at a yield once its signal is aborted and removes nothing", async (t) => {
  const { store } = await openStore(t, { count: 450 });
  const strayDir = store.thumbnailsDir("default");
  await mkdir(strayDir, { recursive: true });
  const stray = join(strayDir, "stray-orphan.webp");
  await writeFile(stray, "orphan");
  const abort = new AbortController();
  abort.abort();
  const outcome = await store.cleanupOrphanedDerivativeFiles({ olderThanMs: 0, signal: abort.signal });
  assert.equal(outcome.skipped, true);
  assert.equal(outcome.reason, "stopped");
  assert.equal(await readFile(stray, "utf8"), "orphan");
  // Without a signal the same sweep does remove it.
  const full = await store.cleanupOrphanedDerivativeFiles({ olderThanMs: 0 });
  assert.equal(full.removed, 1);
});

test("the tag search probe stops when told the database is closed", async (t) => {
  const { raw } = await openStore(t, { count: 300 });
  const original = globalThis.setImmediate;
  let armed = true;
  globalThis.setImmediate = (...args) => {
    if (armed) { armed = false; raw.close(); }
    return original(...args);
  };
  t.after(() => { globalThis.setImmediate = original; });
  const helpers = { loadMetadata: () => ({}), searchableText: () => "", syncAssetFtsEntry() {}, replaceAssetShortTerms() {} };
  const stats = await repairTagSearchTextBatched(raw, helpers, { isStopped: () => !raw.open });
  assert.equal(stats.assetsRepaired, 0);
});
