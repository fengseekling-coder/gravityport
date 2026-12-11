import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

// Third review round of perf/batch-one
// (docs/开发/_性能体检-2026-12/审查/第一批-第三轮返修条文.md).

const StatementPrototype = Object.getPrototypeOf(new Database(":memory:").prepare("select 1"));
const KEY = "library_changes_trimmed_through";

function afterStatement(t, method, when, action) {
  const original = StatementPrototype[method];
  StatementPrototype[method] = function patched(...args) {
    const result = original.apply(this, args);
    if (when(this, args)) action(this, args);
    return result;
  };
  t.after(() => { StatementPrototype[method] = original; });
}

async function openStore(t, count = 4) {
  const dir = await mkdtemp(join(tmpdir(), "mosa-batch-review3-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const generated = join(projectRoot, "generated-images");
  await mkdir(generated, { recursive: true });
  const libraryDir = join(dir, "library");
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  const raw = new Database(sqliteDatabasePath(libraryDir), { timeout: 0 });
  t.after(() => { try { raw.close(); } catch { /* closed */ } });
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = `c${index}`;
    const imagePath = join(generated, `${id}.png`);
    await writeFile(imagePath, await uniquePngBytes(index + 1));
    await store.createAsset({ projectId: "default", assetId: id, imagePath, prompt: `review ${id}` });
    ids.push(id);
  }
  return { store, raw, ids, libraryDir, projectRoot };
}

// 1 ─────────────────────────────────────────────────────────────────────────
test("B1: the watermark, the oldest row and the rows come from one snapshot", async (t) => {
  const { store, raw, ids } = await openStore(t);
  const since = (await store.libraryChangeState("default")).revision;
  for (const id of ids) await store.toggleFavorite("default", id);
  const newest = (await store.libraryChangeState("default")).revision;
  let pruned = false;
  afterStatement(t, "get", (statement, args) => !pruned && /library_meta/.test(statement.source) && args[0] === KEY, () => {
    pruned = true;
    raw.prepare("DELETE FROM library_changes WHERE revision <= ?").run(newest - 1);
    raw.prepare("INSERT INTO library_meta (key, value, updated_at) VALUES (?, ?, 'x') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(KEY, String(newest - 1));
  });
  const delta = await store.listLibraryChangesSince("default", since);
  assert.equal(pruned, true, "the other connection pruned between the two reads");
  const revisions = new Set(delta.changes.map((change) => change.revision));
  const gapless = [...Array(newest - since).keys()].every((index) => revisions.has(since + 1 + index));
  assert.ok(delta.complete === false || gapless, `complete=${delta.complete} with a gap in the returned changes`);
});

// 2 ─────────────────────────────────────────────────────────────────────────
test("B2: an older build that pruned by seq without the watermark is noticed", async (t) => {
  const { store, raw, ids } = await openStore(t);
  for (const id of ids) await store.toggleFavorite("default", id);
  const oldest = raw.prepare("SELECT MIN(revision) AS r FROM library_changes").get().r;
  const second = raw.prepare("SELECT revision FROM library_changes ORDER BY seq LIMIT 1 OFFSET 3").get().revision;
  // The older build's pruning: by seq, the watermark untouched.
  const cutSeq = raw.prepare("SELECT seq FROM library_changes ORDER BY seq LIMIT 1 OFFSET 3").get().seq;
  raw.prepare("DELETE FROM library_changes WHERE seq < ?").run(cutSeq);
  const newOldest = raw.prepare("SELECT revision FROM library_changes ORDER BY seq LIMIT 1").get().revision;
  assert.ok(newOldest > oldest && newOldest === second, "fixture: the journal now starts later");
  const below = await store.listLibraryChangesSince("default", newOldest - 1);
  assert.equal(below.complete, false, "a baseline below the new oldest revision can not be served");
  const far = await store.listLibraryChangesSince("default", oldest - 1);
  assert.equal(far.complete, false);
  const at = await store.listLibraryChangesSince("default", newOldest);
  assert.equal(at.complete, true, "from the oldest revision itself nothing is missing");
  await store.toggleFavorite("default", ids[0]);
  assert.ok(Number(raw.prepare("SELECT value FROM library_meta WHERE key = ?").get(KEY).value) >= newOldest, "a write lifts the stored watermark");
});

test("B2: a cut made exactly at a revision boundary by an older build is also noticed", async (t) => {
  const { store, raw, ids } = await openStore(t);
  for (const id of ids) await store.toggleFavorite("default", id);
  const revisions = raw.prepare("SELECT DISTINCT revision FROM library_changes ORDER BY revision").all().map((row) => row.revision);
  const keepFrom = revisions[revisions.length - 2];
  raw.prepare("DELETE FROM library_changes WHERE revision < ?").run(keepFrom);
  const delta = await store.listLibraryChangesSince("default", keepFrom - 1);
  assert.equal(delta.complete, false);
});

// 3 ─────────────────────────────────────────────────────────────────────────
test("B5: a restore with nothing to write reads everything in one read snapshot", async (t) => {
  const { store, ids } = await openStore(t, 3);
  const begins = [];
  afterStatement(t, "run", (statement) => /^BEGIN/i.test(String(statement.source)), (statement) => begins.push(String(statement.source)));
  const outcome = await store.restoreAssets("default", ids);
  assert.deepEqual(outcome.results.map((entry) => entry.ok ?? entry.restored), [true, true, true]);
  assert.equal(begins.some((sql) => /IMMEDIATE/i.test(sql)), false, "no write lock");
  assert.equal(begins.length >= 1, true, "the reads ran inside a transaction");
});
