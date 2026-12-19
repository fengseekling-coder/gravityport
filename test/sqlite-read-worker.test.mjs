// Resident read worker (lib/sqlite-read-worker.mjs): lifecycle, queueing,
// crash recovery, the snapshot contract, byte-identical answers, and that the
// migrated HTTP routes keep the service thread free while a read runs.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { READ_PATH_HEADER } from "../lib/api/read-offload.mjs";
import { EncodedJson } from "../lib/http-response.mjs";
import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { createSqliteReadWorker, defaultSpawnReadWorker, isReadWorkerFallback } from "../lib/sqlite-read-worker.mjs";
import { READ_WORKER_METHODS } from "../lib/sqlite-read-worker-methods.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const StatementPrototype = (() => {
  const probe = new Database(":memory:");
  const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1"));
  probe.close();
  return prototype;
})();

function seedAssets(db, size, { prefix = "a", from = 1 } = {}) {
  db.prepare(`
    WITH RECURSIVE seq(n) AS (VALUES(CAST(@from AS INTEGER)) UNION ALL SELECT n+1 FROM seq WHERE n < CAST(@to AS INTEGER))
    INSERT INTO assets (
      project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio, business_fields_json,
      theme, source_type, source_json, metadata_json, search_text, group_name, deleted_at, archived, created_at, updated_at
    )
    SELECT 'default', @prefix||n, @prefix||n||'.png', 'fixture', 'sha', 'prompt '||n, '', '', '', '{}',
      '', 'import', '{}', '{}', '', CASE WHEN n % 8 = 1 THEN 'G' ELSE '' END,
      CASE WHEN n % 7 = 0 THEN '2026-01-01' END, n % 13 = 0, '2026-01-01', '2026-01-01'
    FROM seq
  `).run({ prefix, from, to: from + size - 1 });
  db.prepare("INSERT OR IGNORE INTO groups (project_id, name, created_at, position) VALUES ('default', 'G', '2026-01-01', 1)").run();
}

async function libraryFixture(t, size = 60) {
  const projectRoot = await mkdtemp(join(tmpdir(), "gp-read-worker-"));
  deferTestPathRemoval(projectRoot, { recursive: true, force: true });
  const libraryDir = join(projectRoot, "library");
  const store = createSqliteAssetStore({ projectRoot, libraryDir });
  const raw = new Database(store.databasePath, { fileMustExist: true });
  seedAssets(raw, size);
  const storeOptions = {
    projectRoot,
    libraryDir,
    managerDir: store.managerDir,
    generatedImagesDir: store.generatedImagesDir,
    codexImagesDir: store.codexImagesDir,
    cowartCanvasDir: store.cowartCanvasDir,
  };
  const readers = [];
  // Readers close before the writer so the writer is the last connection.
  t.after(async () => {
    for (const reader of readers) await reader.close();
    if (raw.open) raw.close();
    store.close();
  });
  const startReader = (extra = {}) => {
    const reader = createSqliteReadWorker({ storeOptions, log: () => {}, ...extra }).start();
    readers.push(reader);
    return reader;
  };
  return { store, raw, storeOptions, startReader, projectRoot, libraryDir };
}

const text = (bytes) => Buffer.from(bytes).toString("utf8");

async function settle(promise) {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

function errorShape(error) {
  return { name: error?.name, message: error?.message, code: error?.code, statusCode: error?.statusCode };
}

// ── Fake worker for the queue and lifecycle logic ──────────────────────────
class FakeWorker extends EventEmitter {
  constructor({ exitOnClose = true } = {}) {
    super();
    this.posted = [];
    this.refed = false;
    this.terminated = false;
    this.exitOnClose = exitOnClose;
  }
  postMessage(message) {
    this.posted.push(message);
    // A real worker closes its store and leaves; a stuck one never does.
    if (message?.type === "close" && this.exitOnClose) setImmediate(() => this.emit("exit", 0));
  }
  ref() { this.refed = true; }
  unref() { this.refed = false; }
  terminate() {
    this.terminated = true;
    return Promise.resolve(1);
  }
  ready() { this.emit("message", { type: "ready" }); }
  answer(id, value, revisionCounter = null) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    this.emit("message", { type: "result", id, bytes, revisionCounter, elapsedMs: 1 });
  }
  fail(id, error) { this.emit("message", { type: "error", id, error }); }
}

function fakeReader({ exitOnClose, ...options } = {}) {
  const workers = [];
  const reader = createSqliteReadWorker({
    storeOptions: { libraryDir: "/nonexistent-library-for-fake-worker" },
    spawnWorker: () => {
      const worker = new FakeWorker({ exitOnClose });
      workers.push(worker);
      return worker;
    },
    log: () => {},
    ...options,
  });
  return { reader, workers };
}

const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));

// ── Queue, merge, abort, limits (fake worker) ──────────────────────────────

test("tasks wait for the worker to be ready and run one at a time", async () => {
  const { reader, workers } = fakeReader();
  reader.start();
  assert.equal(reader.state, "starting");
  const first = reader.call("listGroups", ["default"], { wrap: "groups" });
  const second = reader.call("getGroupStats", ["default", "G"], { wrap: "stats" });
  const [worker] = workers;
  assert.equal(worker.posted.length, 0, "nothing is sent before ready");
  assert.equal(worker.refed, true, "a waiting task keeps the process alive");
  worker.ready();
  assert.equal(reader.state, "ready");
  assert.equal(worker.posted.length, 1, "one task in flight");
  assert.equal(worker.posted[0].method, "listGroups");
  assert.equal(worker.posted[0].wrap, "groups");
  worker.answer(worker.posted[0].id, { groups: { total: 1 } });
  assert.deepEqual(JSON.parse(text((await first).bytes)), { groups: { total: 1 } });
  assert.equal(worker.posted.length, 2);
  worker.answer(worker.posted[1].id, { stats: {} });
  await second;
  assert.equal(worker.refed, false, "an idle worker never holds the process open");
  await reader.close();
});

test("identical queued tasks share one run, but a task already running is never joined", async () => {
  const { reader, workers } = fakeReader();
  reader.start();
  const [worker] = workers;
  worker.ready();
  const running = reader.call("listGroups", ["default"]);
  const queuedA = reader.call("listGroups", ["default"]);
  const queuedB = reader.call("listGroups", ["default"]);
  assert.equal(worker.posted.length, 1);
  worker.answer(worker.posted[0].id, { run: 1 });
  assert.deepEqual(JSON.parse(text((await running).bytes)), { run: 1 });
  assert.equal(worker.posted.length, 2, "the two queued callers share the second run");
  worker.answer(worker.posted[1].id, { run: 2 });
  assert.deepEqual(JSON.parse(text((await queuedA).bytes)), { run: 2 });
  assert.deepEqual(JSON.parse(text((await queuedB).bytes)), { run: 2 });
  await reader.close();
});

test("a task every caller abandoned is dropped before it runs", async () => {
  const { reader, workers } = fakeReader();
  reader.start();
  const [worker] = workers;
  worker.ready();
  const running = reader.call("listGroups", ["default"]);
  const controller = new AbortController();
  const abandoned = settle(reader.call("getGroupStats", ["default", "G"], { signal: controller.signal }));
  controller.abort();
  const { error } = await abandoned;
  assert.equal(error.name, "AbortError");
  worker.answer(worker.posted[0].id, {});
  await running;
  await tick();
  assert.equal(worker.posted.length, 1, "the abandoned task was never sent");
  const already = new AbortController();
  already.abort();
  assert.equal((await settle(reader.call("listGroups", ["x"], { signal: already.signal }))).error.name, "AbortError");
  await reader.close();
});

test("a full queue answers 'run it on the writer' instead of waiting", async () => {
  const { reader } = fakeReader({ maxQueue: 2 });
  reader.start();
  const pending = [settle(reader.call("listGroups", ["a"])), settle(reader.call("listGroups", ["b"]))];
  const { error } = await settle(reader.call("listGroups", ["c"]));
  assert.equal(error.code, "READ_WORKER_UNAVAILABLE");
  assert.equal(isReadWorkerFallback(error), true);
  await reader.close();
  for (const result of await Promise.all(pending)) assert.equal(result.error.code, "STORE_CLOSED");
});

test("store errors keep their HTTP mapping; write attempts and unknown methods fall back", async () => {
  const { reader, workers } = fakeReader();
  reader.start();
  const [worker] = workers;
  worker.ready();
  const notFound = settle(reader.call("getAssetStack", ["default", "missing"]));
  worker.fail(worker.posted[0].id, { name: "Error", message: "Stack not found.", code: "ASSET_STACK_NOT_FOUND", statusCode: 404, expose: true });
  const { error: storeError } = await notFound;
  assert.deepEqual(errorShape(storeError), { name: "Error", message: "Stack not found.", code: "ASSET_STACK_NOT_FOUND", statusCode: 404 });
  assert.equal(isReadWorkerFallback(storeError), false);

  const write = settle(reader.call("listAssetPage", [{}]));
  worker.fail(worker.posted[1].id, { name: "SqliteError", message: "attempt to write a readonly database", code: "SQLITE_READONLY" });
  const { error: writeError } = await write;
  assert.equal(isReadWorkerFallback(writeError), true);
  assert.equal(writeError.readWorkerNeedsWriter, true);

  const unknown = await settle(reader.call("updateMetadata", ["default", "a1", {}]));
  assert.equal(unknown.error.code, "READ_WORKER_METHOD_UNSUPPORTED");
  assert.equal(isReadWorkerFallback(unknown.error), true);
  assert.equal(worker.posted.length, 2, "an unsupported method never reaches the worker");
  await reader.close();
});

test("a crash fails pending reads over to the writer and the next read restarts the worker", async () => {
  const { reader, workers } = fakeReader();
  reader.start();
  workers[0].ready();
  const running = settle(reader.call("listGroups", ["a"]));
  const queued = settle(reader.call("listGroups", ["b"]));
  // A thread that throws emits "error" and then "exit": one failure, not two.
  workers[0].emit("error", new Error("boom"));
  workers[0].emit("exit", 1);
  for (const { error } of [await running, await queued]) {
    assert.equal(error.code, "READ_WORKER_UNAVAILABLE");
    assert.equal(isReadWorkerFallback(error), true);
  }
  assert.equal(reader.state, "down");
  assert.equal(reader.stats.crashes, 1);
  assert.equal(workers[0].terminated, true);
  const next = reader.call("listGroups", ["c"]);
  assert.equal(workers.length, 2, "the next read respawned the worker");
  workers[1].ready();
  workers[1].answer(workers[1].posted[0].id, { ok: true });
  assert.deepEqual(JSON.parse(text((await next).bytes)), { ok: true });
  // A late event from the old instance must not touch the new one.
  workers[0].emit("exit", 1);
  assert.equal(reader.state, "ready");
  await reader.close();
});

test("crashing more than the restart budget within the window disables the worker", async () => {
  let clock = 0;
  const { reader, workers } = fakeReader({ restartLimit: 2, restartWindowMs: 1000, now: () => clock });
  for (let round = 0; round < 3; round += 1) {
    const pending = settle(reader.call("listGroups", [String(round)]));
    workers.at(-1).emit("exit", 1);
    assert.equal((await pending).error.code, "READ_WORKER_UNAVAILABLE");
    clock += 100;
  }
  assert.equal(reader.state, "disabled");
  assert.equal(reader.available, false);
  const { error } = await settle(reader.call("listGroups", ["after"]));
  assert.equal(isReadWorkerFallback(error), true);
  assert.equal(workers.length, 3, "a disabled worker is not respawned");
  assert.equal(reader.navigationScan("default"), null);
  await reader.close();

  // Spread-out failures never exhaust the budget.
  clock = 0;
  const spread = fakeReader({ restartLimit: 1, restartWindowMs: 1000, now: () => clock });
  for (let round = 0; round < 4; round += 1) {
    const pending = settle(spread.reader.call("listGroups", [String(round)]));
    spread.workers.at(-1).emit("exit", 1);
    await pending;
    clock += 5000;
  }
  assert.equal(spread.reader.available, true);
  await spread.reader.close();
});

test("a startup error for a library of another schema disables the worker at once", async () => {
  const { reader, workers } = fakeReader();
  const pending = settle(reader.call("listGroups", ["default"]));
  workers[0].emit("message", { type: "startup-error", error: { name: "Error", message: "schema 1", code: "READ_ONLY_LIBRARY_MISMATCH" } });
  workers[0].emit("exit", 0);
  assert.equal(isReadWorkerFallback((await pending).error), true);
  assert.equal(reader.state, "disabled");
  assert.equal(reader.stats.crashes, 1);
  await reader.close();
});

test("close rejects queued reads, is idempotent, and refuses later reads with STORE_CLOSED", async () => {
  const { reader, workers } = fakeReader({ closeTimeoutMs: 50, exitOnClose: false });
  // The real worker is ref'd while closing; the fake needs a handle instead.
  const keepAlive = setTimeout(() => {}, 1000);
  reader.start();
  workers[0].ready();
  const running = settle(reader.call("listGroups", ["a"]));
  const queued = settle(reader.call("listGroups", ["b"]));
  const closing = reader.close();
  assert.equal(reader.close(), closing, "a second close returns the same promise");
  await closing; // the fake never exits: close gives up after closeTimeoutMs and terminates
  clearTimeout(keepAlive);
  assert.equal(workers[0].terminated, true);
  assert.deepEqual(workers[0].posted.at(-1), { type: "close" });
  for (const { error } of [await running, await queued]) {
    assert.equal(error.code, "STORE_CLOSED");
    assert.equal(isReadWorkerFallback(error), false);
  }
  const after = await settle(reader.call("listGroups", ["c"]));
  assert.equal(after.error.code, "STORE_CLOSED");
  assert.equal(reader.navigationScan("default"), null);
  assert.equal(workers.length, 1, "a closed reader never spawns");
});

// ── Real worker on a temporary library ─────────────────────────────────────

test("the worker answers every migrated method byte-for-byte like the service thread", async (t) => {
  const { store, startReader } = await libraryFixture(t, 40);
  await store.updateMetadata("default", "a1", { prompt: "first", tags: ["Zoo", "alpha", "中文"] });
  await store.updateMetadata("default", "a1", { prompt: "second" });
  const reader = startReader();
  const pageFilters = (extra = {}) => ({ projectId: "default", limit: 7, includeTotal: true, sort: "newest", ...extra });
  const cases = [
    ["listAssetPage", [pageFilters()]],
    ["listAssetPage", [pageFilters({ group: "G" })]],
    ["listAssetPage", [pageFilters({ query: "prompt 1" })]],
    ["listAssetPage", [pageFilters({ trash: true })]],
    ["listAssetPage", [pageFilters({ sort: "oldest", collapseStacks: true })]],
    ["listGalleryRowsForAssets", [pageFilters(), ["a1", "a3", "a7", "missing"]]],
    ["listGroups", ["default"], "groups"],
    ["getGroupStats", ["default", "G"], "stats"],
    ["getAssetVersionHistory", ["default", "a1"], "history"],
    ["getRecipeSnapshotHistory", ["default", "a1"], "history"],
    ["getAssetGenerationHistory", ["default", "a1"], "history"],
    ["getAssetCanvasStates", ["default", ["a1", "a2"]], "states"],
    ["getAssetStack", ["default", "missing-stack"], "stack"],
    ["getGenerationLineage", ["default", "missing-generation"], "lineage"],
    ["getAssetVersionHistory", ["default", "missing-asset"], "history"],
  ];
  const covered = new Set();
  for (const [method, args, wrap = null] of cases) {
    covered.add(method);
    const expected = await settle(store[method](...structuredClone(args)));
    const actual = await settle(reader.call(method, args, { wrap }));
    if (expected.error) {
      assert.ok(actual.error, `${method} must fail in the worker as on the writer`);
      assert.deepEqual(errorShape(actual.error), errorShape(expected.error), method);
      assert.equal(isReadWorkerFallback(actual.error), false, `${method}: a store error is final`);
      continue;
    }
    assert.ifError(actual.error);
    const body = wrap ? { [wrap]: expected.value } : expected.value;
    assert.equal(text(actual.value.bytes), JSON.stringify(body), `${method} ${JSON.stringify(args)}`);
  }
  // listAssetStackAssets needs a stack; it is covered through HTTP below.
  for (const method of READ_WORKER_METHODS) {
    if (method !== "listAssetStackAssets") assert.ok(covered.has(method), `${method} is compared`);
  }
  assert.equal(reader.stats.fallbacks, 0, "no migrated method wrote on the read connection");
});

test("a read sent after a write sees it, with the writer's revision counter", async (t) => {
  const { store, startReader } = await libraryFixture(t, 10);
  const reader = startReader();
  await reader.call("listGroups", ["default"]); // warm: the worker is ready
  for (let round = 0; round < 5; round += 1) {
    const prompt = `after write ${round}`;
    await store.updateMetadata("default", "a3", { prompt });
    const counter = Number(String(await store.libraryRevision("default")).split(":")[0]);
    const result = await reader.call("listAssetPage", [{ projectId: "default", limit: 50 }], { snapshot: true });
    const page = JSON.parse(text(result.bytes));
    assert.equal(page.assets.find((asset) => asset.id === "a3").prompt, prompt);
    assert.equal(result.revisionCounter, counter);
  }
  // Starting, using and closing the worker never moves the library revision.
  const before = await store.libraryRevision("default");
  await reader.call("listAssetPage", [{ projectId: "default", limit: 5 }]);
  await reader.close();
  assert.equal(await store.libraryRevision("default"), before);
});

test("one read transaction: page, total and revision counter come from the same snapshot", async (t) => {
  const { store, raw, storeOptions } = await libraryFixture(t, 30);
  const ro = createSqliteAssetStore({ ...storeOptions, readOnly: true });
  t.after(() => ro.close());
  const counterBefore = Number(String(await store.libraryRevision("default")).split(":")[0]);
  const { value, revisionCounter } = await ro.runInReadSnapshot(async () => {
    const first = await ro.listAssetPage({ projectId: "default", limit: 100 });
    // Both an outside writer and the runtime's own writer commit mid-read.
    seedAssets(raw, 5, { prefix: "late", from: 1 });
    await store.updateMetadata("default", "a2", { prompt: "changed mid-read" });
    const second = await ro.listAssetPage({ projectId: "default", limit: 100 });
    return { first, second };
  });
  assert.equal(revisionCounter, counterBefore);
  assert.equal(value.second.page.total, value.first.page.total);
  assert.deepEqual(value.second.assets.map((asset) => asset.id), value.first.assets.map((asset) => asset.id));
  assert.notEqual(value.second.assets.find((asset) => asset.id === "a2").prompt, "changed mid-read");
  const fresh = await ro.listAssetPage({ projectId: "default", limit: 100 });
  assert.equal(fresh.page.total, value.first.page.total + 5, "the next snapshot sees both writes");
  // The read-only connection refuses writes; the worker maps that to a fallback.
  await assert.rejects(ro.updateMetadata("default", "a1", { prompt: "x" }), (error) => String(error.code).startsWith("SQLITE_READONLY"));
});

test("a library of another schema version is refused by the read-only store and the worker", async (t) => {
  const { raw, storeOptions, startReader } = await libraryFixture(t, 3);
  raw.prepare("UPDATE library_meta SET value = '1' WHERE key = 'schema_version'").run();
  assert.throws(() => createSqliteAssetStore({ ...storeOptions, readOnly: true }), { code: "READ_ONLY_LIBRARY_MISMATCH" });
  const reader = startReader();
  const { error } = await settle(reader.call("listGroups", ["default"]));
  assert.equal(isReadWorkerFallback(error), true);
  assert.equal(reader.state, "disabled");
  assert.equal(reader.stats.spawned, 1);
});

test("a real worker killed mid-task fails over, restarts on the next read, and closes cleanly", async (t) => {
  const { store, storeOptions } = await libraryFixture(t, 5);
  const instances = [];
  const reader = createSqliteReadWorker({
    storeOptions,
    testDelayMs: 300,
    log: () => {},
    spawnWorker: (options) => {
      const instance = defaultSpawnReadWorker(options);
      instances.push(instance);
      return instance;
    },
  }).start();
  t.after(() => reader.close());
  const pending = settle(reader.call("listGroups", ["default"]));
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  await instances[0].terminate();
  const { error } = await pending;
  assert.equal(error.code, "READ_WORKER_UNAVAILABLE");
  const again = await reader.call("listGroups", ["default"], { wrap: "groups" });
  assert.equal(text(again.bytes), JSON.stringify({ groups: await store.listGroups("default") }));
  assert.equal(instances.length, 2);
  const exited = new Promise((resolveExit) => instances[1].once("exit", resolveExit));
  await reader.close();
  await exited;
  assert.equal(reader.state, "closed");
});

test("navigation stats come from the resident worker and fall back to a one-shot scan when it is gone", async (t) => {
  const { store, startReader } = await libraryFixture(t, 25);
  const reader = startReader();
  const expected = await store.listNavigationStats("default");
  let scans = 0;
  store.attachNavigationScanner((projectId) => {
    scans += 1;
    return reader.navigationScan(projectId);
  });
  seedAssets(new Database(store.databasePath), 2, { prefix: "nav", from: 1 });
  const resident = await store.listNavigationStats("default");
  assert.equal(scans, 1);
  assert.equal(resident.total, expected.total + 2);
  assert.equal(reader.stats.served >= 1, true);
  await reader.close();
  seedAssets(new Database(store.databasePath), 1, { prefix: "nav2", from: 1 });
  const oneShot = await store.listNavigationStats("default");
  assert.equal(oneShot.total, expected.total + 3, "a closed reader leaves the one-shot scan in charge");
  store.attachNavigationScanner(null);
});

// ── HTTP: routes, read path header, service thread stays free ───────────────

async function startRuntime(t, { env = {}, readWorker } = {}) {
  const root = await mkdtemp(join(tmpdir(), "gp-read-worker-http-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const libraryDir = join(root, "library");
  const options = (extra) => ({
    port: 0,
    projectRoot: root,
    libraryDir,
    generatedImagesDir: join(root, "generated-images"),
    codexImagesDir: join(root, "codex-images"),
    codexSessionsDir: join(root, "sessions"),
    codexThreadHistoryDir: join(root, "codex-thread-history"),
    grokSessionsDir: join(root, "grok-sessions"),
    cowartCanvasDir: join(root, "cowart-data"),
    cowartRegistryPath: join(root, "state", "cowart-projects.json"),
    bridgeStartupDelayMs: 60_000,
    maintenanceStartDelayMs: 60_000,
    ...extra,
  });
  let runtime = await startMosaRuntime(options({ env: { ...process.env, ...env }, readWorker }));
  t.after(() => runtime?.stop());
  const raw = new Database(join(libraryDir, "mosa.db"), { fileMustExist: true });
  seedAssets(raw, 40);
  raw.close();
  return {
    get runtime() { return runtime; },
    async restart(extra) {
      await runtime.stop();
      runtime = await startMosaRuntime(options({ env: { ...process.env, ...(extra?.env || {}) }, readWorker: extra?.readWorker }));
      return runtime;
    },
  };
}

async function getJson(runtime, path, post = null) {
  const response = await fetch(`${runtime.url}${path}`, post ? {
    method: "POST",
    headers: { "content-type": "application/json", "x-mosa-client-token": runtime.clientToken },
    body: JSON.stringify(post),
  } : undefined);
  const body = await response.text();
  return { status: response.status, path: response.headers.get(READ_PATH_HEADER), body };
}

const HTTP_POST_READS = [
  ["/api/gallery-rows", { projectId: "default", assetIds: ["a1", "a2", "a9", "missing"], request: { scope: "all", sort: "newest" } }],
  ["/api/assets/canvas-state/query", { projectId: "default", assetIds: ["a1", "a2"] }],
];

const HTTP_READS = [
  "/api/assets?limit=9",
  "/api/assets?limit=9&group=G",
  "/api/assets?limit=5&q=prompt",
  "/api/assets?limit=9&trash=1",
  "/api/groups",
  "/api/groups/G/stats",
  "/api/assets/default/a1/versions",
  "/api/assets/default/a1/recipes",
  "/api/assets/default/a1/generation-history",
  "/api/asset-stacks/missing-stack?project=default",
  "/api/asset-stacks/missing-stack/assets?project=default&limit=5",
];

test("migrated routes answer from the worker with the same bodies the service thread produced", async (t) => {
  const harness = await startRuntime(t);
  const stacked = await getJson(harness.runtime, "/api/asset-stacks", { projectId: "default", assetIds: ["a2", "a3", "a4"], coverAssetId: "a3" });
  assert.equal(stacked.status, 201, stacked.body);
  const stackId = JSON.parse(stacked.body).stack.id;
  const reads = [
    ...HTTP_READS.map((path) => [path, null]),
    [`/api/asset-stacks/${stackId}?project=default`, null],
    [`/api/asset-stacks/${stackId}/assets?project=default&limit=2`, null],
    ["/api/gallery-rows", { projectId: "default", assetIds: ["a2"], request: { scope: "all", stackId } }],
    ...HTTP_POST_READS,
  ];
  const fromWorker = new Map();
  for (const [path, post] of reads) {
    const result = await getJson(harness.runtime, path, post);
    fromWorker.set(path + JSON.stringify(post), result);
    if (result.status === 200) assert.equal(result.path, "worker", `${path} is served by the worker`);
    if (result.status === 200 && path.startsWith("/api/assets?")) {
      assert.match(result.body, /"revision":"\d+:\d+"}$/, `${path} carries a stable revision`);
    }
  }
  const failing = [...fromWorker].filter(([, result]) => result.status !== 200).map(([key, result]) => `${result.status} ${key}`);
  assert.deepEqual(failing.map((entry) => entry.split(" ")[0]), ["404", "404"], failing.join("\n"));
  assert.ok(failing.every((entry) => entry.includes("missing-stack")), failing.join("\n"));
  const navigation = await getJson(harness.runtime, "/api/navigation");
  assert.equal(navigation.status, 200);
  await harness.restart({ readWorker: false });
  for (const [path, post] of reads) {
    const result = await getJson(harness.runtime, path, post);
    const expected = fromWorker.get(path + JSON.stringify(post));
    assert.equal(result.status, expected.status, path);
    if (result.status === 200) assert.equal(result.path, "main", `${path} without a worker`);
    // The revision embeds the writer connection's data_version, which a new
    // runtime starts afresh; everything else must match byte for byte.
    const withoutRevision = (body) => body.replace(/"revision":(null|"[^"]*")}$/, '"revision":"*"}');
    assert.equal(withoutRevision(expected.body), withoutRevision(result.body), `${path}: identical body`);
  }
  assert.equal((await getJson(harness.runtime, "/api/navigation")).body, navigation.body);
  await harness.restart({ env: { MOSA_READ_WORKER: "0" } });
  assert.equal((await getJson(harness.runtime, "/api/groups")).path, "main", "MOSA_READ_WORKER=0 keeps reads here");
});

test("while the worker runs a slow read, the service thread runs none of its SQL and keeps serving", async (t) => {
  const harness = await startRuntime(t, { env: { MOSA_TEST_READ_WORKER_DELAY_MS: "600" } });
  const { runtime } = harness;
  // Warm the worker (its first task waits for the delay too).
  assert.equal((await getJson(runtime, "/api/groups")).path, "worker");

  const migratedSql = [];
  for (const method of ["all", "get", "iterate"]) {
    const original = StatementPrototype[method];
    StatementPrototype[method] = function patched(...args) {
      if (/AS unorganized|FROM assets a\b[\s\S]*ORDER BY/i.test(this.source)) migratedSql.push(this.source.slice(0, 80));
      return original.apply(this, args);
    };
    t.after(() => { StatementPrototype[method] = original; });
  }

  const gaps = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
  }, 20);
  const started = performance.now();
  const slow = getJson(runtime, "/api/groups");
  const pageRead = getJson(runtime, "/api/assets?limit=9");
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  const healthStarted = performance.now();
  const health = await fetch(`${runtime.url}/api/health`);
  const healthMs = performance.now() - healthStarted;
  assert.equal(health.status, 200);
  const [groups, page] = await Promise.all([slow, pageRead]);
  clearInterval(timer);
  const elapsed = performance.now() - started;
  assert.equal(groups.path, "worker");
  assert.equal(page.path, "worker");
  assert.ok(elapsed >= 1000, `two queued 600 ms worker tasks took ${Math.round(elapsed)} ms`);
  assert.ok(healthMs < 300, `health answered in ${Math.round(healthMs)} ms while the worker was busy`);
  assert.ok(Math.max(...gaps) < 250, `service thread timer gaps stayed short: max ${Math.round(Math.max(...gaps))} ms`);
  assert.deepEqual(migratedSql, [], "the migrated reads ran no SQL on the service thread");
});

test("EncodedJson appends the revision field exactly as JSON.stringify would", () => {
  const encode = (value) => Buffer.from(JSON.stringify(value));
  for (const [value, field] of [
    [{ assets: [{ id: "a" }], page: { total: 1 } }, "7:3"],
    [{}, null],
    [{ nested: { "}": "}" } }, undefined],
  ]) {
    const withField = new EncodedJson(encode(value)).withField("revision", field);
    assert.equal(Buffer.from(withField.bytes).toString(), JSON.stringify({ ...value, revision: field ?? null }));
  }
});
