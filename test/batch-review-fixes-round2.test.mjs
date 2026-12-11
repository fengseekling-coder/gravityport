import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { LIBRARY_CHANGE_JOURNAL_LIMIT, createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { createMcpWorkspace, startMcpServer } from "./helpers/mcp-server-harness.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

// Second review round of perf/batch-one
// (docs/开发/_性能体检-2026-12/审查/第一批-第二轮返修条文.md). Each test names
// the item of that document it reproduces.

const StatementPrototype = Object.getPrototypeOf(new Database(":memory:").prepare("select 1"));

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
  const dir = await mkdtemp(join(tmpdir(), "mosa-batch-review2-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const generated = join(projectRoot, "generated-images");
  await mkdir(generated, { recursive: true });
  const libraryDir = join(dir, "library");
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  const raw = new Database(sqliteDatabasePath(libraryDir), { timeout: 0 });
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
  return { store, raw, ids, generated, dir, libraryDir, projectRoot };
}

const journalRows = (raw) => raw.prepare("SELECT COUNT(*) AS n FROM library_changes").get().n;
const trashedIds = (raw) => raw.prepare("SELECT id FROM assets WHERE deleted_at IS NOT NULL ORDER BY id").all().map((row) => row.id);

function fillJournal(raw, { rows, revision }) {
  const insert = raw.prepare(`INSERT INTO library_changes (project_id, revision, kind, entity_type, entity_id, flags_json, asset_ids_json, detail_json, created_at)
    VALUES ('other', ?, 'asset-updated', 'asset', 'x', '[]', '[]', '{}', '2026-01-01T00:00:00.000Z')`);
  raw.transaction(() => { for (let index = 0; index < rows; index += 1) insert.run(revision); })();
}

// 1 ─────────────────────────────────────────────────────────────────────────
test("A1: a stack member trashed in one revision is never half-pruned into a complete-looking delta", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 4 });
  await store.createAssetStack("default", [ids[0], ids[1]]);
  const target = ids[0];
  const spare = ids[3];
  const perWrite = (() => {
    const before = journalRows(raw);
    return before;
  })();
  await store.toggleFavorite("default", spare);
  const rowsPerToggle = journalRows(raw) - perWrite;
  const since = (await store.libraryChangeState("default")).revision;
  const before = journalRows(raw);
  await store.deleteAssets("default", [target]);
  const afterBatch = journalRows(raw);
  assert.equal(afterBatch - before, 2, "the stack member writes two records under one revision");
  // Prune exactly `before + 1` rows: everything older, and the first of the two records.
  const filler = LIBRARY_CHANGE_JOURNAL_LIMIT + before + 1 - afterBatch - rowsPerToggle;
  fillJournal(raw, { rows: filler, revision: since + 1 });
  await store.toggleFavorite("default", spare);

  const delta = await store.listLibraryChangesSince("default", since);
  const keptDelete = delta.changes.some((change) => change.kind === "asset-deleted" && change.entityId === target);
  assert.ok(delta.complete === false || keptDelete, `complete=${delta.complete} but the asset-deleted record of the trashed member is gone`);
  // Whole revisions only: both rows of the boundary revision are still there.
  const boundary = raw.prepare("SELECT revision FROM library_changes WHERE entity_id = ? AND kind = 'asset-deleted'").get(target);
  if (boundary) {
    const rowsOfRevision = raw.prepare("SELECT COUNT(*) AS n FROM library_changes WHERE revision = ?").get(boundary.revision).n;
    assert.equal(rowsOfRevision >= 2, true, "both records of the boundary revision are kept");
  }
  assert.equal(delta.complete, keptDelete, "complete tells whether the boundary revision survived");
});

test("A1: a project whose whole journal was pruned is reported incomplete", async (t) => {
  const { store, raw, ids, generated } = await openStore(t, { count: 5 });
  const since = (await store.libraryChangeState("default")).revision;
  await store.deleteAssets("default", ids.slice(0, 3));
  const revision = (await store.libraryChangeState("default")).revision;
  fillJournal(raw, { rows: LIBRARY_CHANGE_JOURNAL_LIMIT + 5, revision: revision + 1 });
  // The write that prunes belongs to another project, so no row of the default
  // project is left to show that anything is missing.
  const otherImage = join(generated, "other.png");
  await writeFile(otherImage, await uniquePngBytes(99));
  await store.createAsset({ projectId: "other", assetId: "o1", imagePath: otherImage, prompt: "other" });
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM library_changes WHERE project_id = 'default'").get().n, 0, "fixture: the default project's journal is empty");
  const delta = await store.listLibraryChangesSince("default", since);
  assert.equal(delta.complete, false, "pruned history can not be reported complete");
});

test("A1: a library from before the trim watermark starts it at its oldest journal revision", async (t) => {
  const { store, raw, ids, libraryDir, projectRoot } = await openStore(t, { count: 3 });
  await store.toggleFavorite("default", ids[0]);
  const oldest = raw.prepare("SELECT MIN(revision) AS r FROM library_changes").get().r;
  raw.prepare("DELETE FROM library_meta WHERE key = 'library_changes_trimmed_through'").run();
  store.close();
  const reopened = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  t.after(() => reopened.close());
  const below = await reopened.listLibraryChangesSince("default", oldest - 1);
  assert.equal(below.complete, false, "the oldest revision may have been cut by an older build");
  const at = await reopened.listLibraryChangesSince("default", oldest);
  assert.equal(at.complete, true);
});

// 2 + 6 ─────────────────────────────────────────────────────────────────────
async function startRuntime(t, ids) {
  const root = await mkdtemp(join(tmpdir(), "mosa-batch-review2-rt-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const generated = join(root, "generated-images");
  await mkdir(generated, { recursive: true });
  for (let index = 0; index < ids.length; index += 1) await writeFile(join(generated, `${ids[index]}.png`), await uniquePngBytes(index + 1));
  const runtime = await startMosaRuntime({
    port: 0,
    projectRoot: root,
    libraryDir: join(root, "library"),
    generatedImagesDir: generated,
    codexImagesDir: join(root, "codex-images"),
    codexSessionsDir: join(root, "sessions"),
    codexThreadHistoryDir: join(root, "codex-thread-history"),
    grokSessionsDir: join(root, "grok-sessions"),
    cowartCanvasDir: join(root, "cowart-data"),
    cowartRegistryPath: join(root, "state", "cowart-projects.json"),
  });
  t.after(() => runtime.stop());
  const headers = { "content-type": "application/json", "x-mosa-client-token": runtime.clientToken };
  const post = async (path, rawBody) => {
    const response = await fetch(`${runtime.url}${path}`, { method: "POST", headers, body: rawBody });
    return { status: response.status, json: await response.json() };
  };
  for (const id of ids) {
    const created = await post("/api/assets/create", JSON.stringify({ projectId: "default", assetId: id, imagePath: join(generated, `${id}.png`), prompt: `p ${id}` }));
    assert.equal(created.status, 200);
  }
  return { post };
}

test("A2: a restore chunk with a non-string id answers per item instead of failing after the write", async (t) => {
  const { post } = await startRuntime(t, ["a", "b"]);
  await post("/api/assets/batch", JSON.stringify({ action: "trash", projectId: "default", assetIds: ["a", "b"] }));
  const body = '{"action":"restore","projectId":"default","assetIds":["a",{"toString":null},"b",7]}';
  const restored = await post("/api/assets/batch", body);
  assert.equal(restored.status, 207);
  assert.deepEqual(restored.json.results.map((item) => item.restored === true), [true, false, true, false]);
  assert.ok(restored.json.results.every((item) => typeof item.id === "string"), "every entry carries a printable id");
});

// 3 ─────────────────────────────────────────────────────────────────────────
test("A3: ids that normalize to the same asset all get the same successful result", async (t) => {
  const { store, raw } = await openStore(t, { count: 2 });
  await store.deleteAssets("default", ["r0"]);
  const outcome = await store.restoreAssets("default", ["r0", " r0 "]);
  assert.deepEqual(outcome.results.map((entry) => [entry.id, entry.restored === true]), [["r0", true], [" r0 ", true]]);
  assert.deepEqual(trashedIds(raw), []);
  const again = await store.deleteAssets("default", ["r1", " r1 "]);
  assert.deepEqual(again.results.map((entry) => entry.trashed === true), [true, true]);
});

// 4 ─────────────────────────────────────────────────────────────────────────
test("A4: restoring assets that are already in the library never takes the write lock", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 3 });
  raw.exec("BEGIN IMMEDIATE");
  t.after(() => { try { raw.exec("ROLLBACK"); } catch { /* already ended */ } });
  const started = performance.now();
  const outcome = await store.restoreAssets("default", ids);
  const took = performance.now() - started;
  assert.deepEqual(outcome.results.map((entry) => entry.restored), [true, true, true]);
  assert.ok(took < 1000, `the restore waited ${Math.round(took)} ms for a lock it did not need`);
});

// 5 ─────────────────────────────────────────────────────────────────────────
test("A5: a batch prunes the journal and refreshes each stack once, inside the same transaction", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 8 });
  await store.createAssetStack("default", [ids[0], ids[1], ids[2], ids[3]]);
  const seen = { prune: 0, stackSort: 0 };
  // The prune starts from this probe (it deletes only once the limit is passed).
  afterStatement(t, "get", (statement) => /FROM library_changes\s+WHERE seq <=/.test(statement.source), () => { seen.prune += 1; });
  afterStatement(t, "run", (statement) => /UPDATE asset_stacks SET sort_created_at/.test(statement.source), () => { seen.stackSort += 1; });
  await store.deleteAssets("default", ids.slice(0, 6));
  assert.equal(seen.prune, 1, "one prune for six trashed assets");
  assert.equal(seen.stackSort, 1, "one refresh for the one stack they belong to");
  assert.equal(journalRows(raw) > 0, true);
});

// 6 ─────────────────────────────────────────────────────────────────────────
function recordQueries(t, pattern) {
  const seen = [];
  for (const method of ["get", "all"]) {
    afterStatement(t, method, (statement) => pattern.test(statement.source) && !/^\s*EXPLAIN/.test(statement.source), (statement, args) => {
      seen.push({ source: statement.source, args });
    });
  }
  return seen;
}
const planOf = (raw, { source, args }) => raw.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...args).map((row) => row.detail).join(" | ");

test("A6: navigation windows are located inside the project, not in the whole table", async (t) => {
  const { store, raw } = await openStore(t, { count: 5 });
  const seen = recordQueries(t, /FROM assets/);
  await store.listNavigationStats("default");
  const windows = seen.filter((entry) => /SUM\(CASE/.test(entry.source));
  assert.ok(windows.length >= 1);
  for (const entry of windows) {
    const plan = planOf(raw, entry);
    assert.match(plan, /SEARCH a USING (COVERING )?INDEX \w+ \(project_id=\?/, plan);
  }
  const bounds = seen.filter((entry) => !/SUM\(CASE/.test(entry.source) && /project_id/.test(entry.source) && /LIMIT/.test(entry.source));
  assert.ok(bounds.length >= 1, "the window boundary query reads only the project's rows");
});

test("A6: the last attempt reads every number from one snapshot even when another connection keeps committing", async (t) => {
  const { store, raw, ids } = await openStore(t, { count: 560 });
  const first = ids[0];
  const last = ids[ids.length - 1];
  raw.prepare("UPDATE assets SET group_name = 'g', favorite = 1, source_group = 'src' WHERE id IN (?, ?)").run(first, last);
  raw.prepare("INSERT OR IGNORE INTO groups (project_id, name, created_at) VALUES ('default', 'g', '2026-01-01')").run();
  raw.prepare("INSERT INTO learning_libraries (project_id, id, name, created_at, updated_at) VALUES ('default', 'L', 'L', '2026-01-01', '2026-01-01')").run();
  raw.prepare("INSERT INTO learning_library_members (project_id, library_id, asset_id, added_at) VALUES ('default', 'L', ?, '2026-01-01'), ('default', 'L', ?, '2026-01-01')").run(first, last);
  // After every window of the scan another connection moves both assets between
  // the library and the trash, so every yielding attempt is invalidated.
  let trashed = false;
  afterStatement(t, "get", (statement) => /SUM\(CASE/.test(statement.source), () => {
    trashed = !trashed;
    raw.prepare("UPDATE assets SET deleted_at = ? WHERE id IN (?, ?)").run(trashed ? "2026-01-01T00:00:00.000Z" : null, first, last);
  });
  const navigation = await store.listNavigationStats("default");
  const inLibrary = navigation.total === 560;
  assert.ok(inLibrary || navigation.total === 558, `total=${navigation.total}`);
  assert.equal(navigation.trash, inLibrary ? 0 : 2, "trash agrees with total");
  assert.equal(navigation.groups.find((group) => group.name === "g")?.count, inLibrary ? 2 : 0, "the group count agrees with total");
  assert.equal(navigation.favorites, inLibrary ? 2 : 0, "favorites agree with total");
  assert.equal(navigation.unorganized, 558, "unorganized agrees with total (the two moving assets are in a group)");
  assert.equal(navigation.sourceTypes.find(([name]) => name === "src")?.[1] ?? 0, inLibrary ? 2 : 0, "the source count agrees with total");
  assert.equal(navigation.learningLibraries.find((library) => library.id === "L")?.count, navigation.learningLibraries.find((library) => library.id === "L")?.count);
  assert.equal(navigation.learningLibraries.find((library) => library.id === "L")?.count, inLibrary ? 2 : 0, "the learning library count agrees with total");
});

// 7 + 8 ─────────────────────────────────────────────────────────────────────
test("A7: a scan stops at the last row that existed when it started", async (t) => {
  const { store, raw } = await openStore(t, { count: 300 });
  raw.exec("DELETE FROM derivative_jobs");
  const scan = store.enqueueMissingDerivatives({ mode: "startup" });
  setImmediate(() => {
    raw.exec(`CREATE TEMP TABLE late AS SELECT * FROM assets WHERE id = 'r5'`);
    for (let index = 0; index < 5; index += 1) {
      raw.prepare("UPDATE late SET id = ?, asset = ?").run(`late${index}`, `late${index}.png`);
      raw.exec("INSERT INTO assets SELECT * FROM late");
    }
    raw.exec("DROP TABLE late");
  });
  await scan;
  const queued = new Set(raw.prepare("SELECT asset_id FROM derivative_jobs").all().map((row) => row.asset_id));
  assert.equal([...queued].filter((id) => id.startsWith("late")).length, 0, "rows added after the scan began wait for the next scan");
  assert.equal(queued.has("r5"), true);
});

test("A8: rowids beyond 2^53 and below -2^53 are scanned and the scan ends", async (t) => {
  const { store, raw } = await openStore(t, { count: 3 });
  raw.prepare("UPDATE assets SET rowid = 9007199254740993 WHERE id = 'r1'").run();
  raw.prepare("UPDATE assets SET rowid = -9223372036854775807 WHERE id = 'r0'").run();
  raw.exec("DELETE FROM derivative_jobs");
  const finished = await Promise.race([
    store.enqueueMissingDerivatives({ mode: "startup" }).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 8000)),
  ]);
  assert.equal(finished, true, "the scan terminates");
  const queued = new Set(raw.prepare("SELECT asset_id FROM derivative_jobs").all().map((row) => row.asset_id));
  assert.deepEqual([...queued].sort(), ["r0", "r1", "r2"], "every row is reached");
});

// 9 ─────────────────────────────────────────────────────────────────────────
test("A9: an image that became a video while the scan yielded is not queued", async (t) => {
  const { store, raw } = await openStore(t, { count: 300 });
  // The scan answers the media-kind question through this connection's own SQL function.
  raw.exec("DELETE FROM derivative_jobs");
  const scan = store.enqueueMissingDerivatives({ mode: "startup" });
  setImmediate(() => {
    raw.prepare(`UPDATE assets SET source_json = json_set(COALESCE(source_json, '{}'), '$.media_kind', 'video'),
      business_fields_json = json_set(COALESCE(business_fields_json, '{}'), '$.media_kind', 'video') WHERE id = 'r0'`).run();
  });
  await scan;
  const queued = new Set(raw.prepare("SELECT asset_id FROM derivative_jobs").all().map((row) => row.asset_id));
  assert.equal(queued.has("r0"), false, "the recheck uses the same eligibility as the scan, video exclusion included");
  assert.equal(queued.has("r1"), true);
});

// 10 ────────────────────────────────────────────────────────────────────────
test("A10: closing the store while the tag repair yields stops before the backfill announcement", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mosa-batch-review2-tags-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const generated = join(projectRoot, "generated-images");
  await mkdir(generated, { recursive: true });
  const libraryDir = join(dir, "library");
  const open = () => createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir, initializeFreshLibrary: true });
  const first = open();
  const file = join(generated, "tag.png");
  await writeFile(file, await uniquePngBytes(41));
  const asset = await first.createAsset({ imagePath: file, fileName: "harbor.png" });
  await first.updateMetadata("default", asset.id, { tags: ["zqtagmark"] });
  await first.startDeferredMaintenance();
  first.close();
  const raw = new Database(sqliteDatabasePath(libraryDir));
  raw.prepare("UPDATE assets SET search_text = replace(search_text, 'zqtagmark', '') WHERE id = ?").run(asset.id);
  raw.close();

  const store = open();
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(" ")); };
  t.after(() => { console.warn = originalWarn; });
  let armed = false;
  afterStatement(t, "all", (statement) => /asset_tags/.test(statement.source) && /instr\(/.test(statement.source), () => { armed = true; });
  const realSetImmediate = globalThis.setImmediate;
  globalThis.setImmediate = (...args) => {
    if (armed) { armed = false; store.close(); }
    return realSetImmediate(...args);
  };
  t.after(() => { globalThis.setImmediate = realSetImmediate; });
  await store.startDeferredMaintenance();
  assert.ok(warnings.some((line) => /tag search text: restored 1/.test(line)), `the repair did run: ${warnings.join(" / ")}`);
  assert.equal(warnings.filter((line) => /not open/i.test(line)).length, 0, `no write reached the closed connection: ${warnings.join(" / ")}`);
});

// 11 ────────────────────────────────────────────────────────────────────────
function spawnWarmupServer(t, workspace, extraEnv = {}) {
  const server = startMcpServer(t, workspace, { env: { MOSA_MCP_SEARCH_WARMUP_IDLE_MS: "200", MOSA_MCP_SEARCH_WARMUP_LOG: "1", ...extraEnv } });
  const initialized = () => server.sendRaw(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return { server, initialized, stderr: () => server.stderr };
}

async function seededWorkspace(t) {
  const workspace = await createMcpWorkspace(t, { prefix: "mosa-mcp-warm2-" });
  const { createAssetStore } = await import("../lib/asset-store.mjs");
  const store = createAssetStore({
    projectRoot: workspace.root,
    managerDir: workspace.root,
    libraryDir: workspace.libraryDir,
    explicitLibraryDir: workspace.libraryDir,
    assetsRoot: join(workspace.libraryDir, "assets"),
    generatedImagesDir: join(workspace.libraryDir, "imports"),
  });
  for (let index = 0; index < 5; index += 1) {
    const imagePath = join(workspace.imagesDir, `m${index}.png`);
    await writeFile(imagePath, await uniquePngBytes(index + 1));
    await store.createAsset({ projectId: "default", assetId: `m${index}`, imagePath, prompt: `harbor sunrise ${index}` });
  }
  store.close();
  return workspace;
}

test("A11: the warm-up runs after the handshake once the process is idle, and not before it", async (t) => {
  const workspace = await seededWorkspace(t);
  const quiet = spawnWarmupServer(t, workspace);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(/warm-up/.test(quiet.stderr()), false, "no handshake yet: no warm-up");
  await quiet.server.terminateIfRunning();

  const shaken = spawnWarmupServer(t, workspace);
  await shaken.server.request("initialize", { protocolVersion: "2025-11-25" });
  shaken.initialized();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.match(shaken.stderr(), /warm-up done in \d+ ms/, "idle after the handshake: the minimal warm-up ran");
});

test("A11: no warm-up once a search has been served", async (t) => {
  const workspace = await seededWorkspace(t);
  const run = spawnWarmupServer(t, workspace);
  await run.server.request("initialize", { protocolVersion: "2025-11-25" });
  run.initialized();
  const reply = await run.server.request("tools/call", { name: "asset_search", arguments: { query: "harbor", limit: 3 } });
  assert.ok(!reply.error);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(/warm-up/.test(run.stderr()), false, "the first real search already warmed the pages itself");
});

test("B7 (round 3): a search that failed on its arguments does not cancel the warm-up", async (t) => {
  const workspace = await seededWorkspace(t);
  const run = spawnWarmupServer(t, workspace);
  await run.server.request("initialize", { protocolVersion: "2025-11-25" });
  run.initialized();
  const reply = await run.server.request("tools/call", { name: "asset_search", arguments: { limit: "many", projectId: 42, query: {} } });
  const failed = Boolean(reply.error) || reply.result?.isError === true;
  assert.equal(failed, true, "fixture: the search failed on its arguments");
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.match(run.stderr(), /warm-up done in \d+ ms/, "the failed search did not count as served");
});
