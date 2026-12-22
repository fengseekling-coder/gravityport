// Resident read worker (lib/sqlite-read-worker.mjs): lifecycle, queueing,
// crash recovery, the snapshot contract, byte-identical answers, and that the
// migrated HTTP routes keep the service thread free while a read runs.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { cpSync, renameSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { READ_PATH_HEADER, readStableSnapshot, readThroughWorker } from "../lib/api/read-offload.mjs";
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
  // As createAssetStore opens a new library: marked completed, which the
  // read-only connection requires.
  const store = createSqliteAssetStore({ projectRoot, libraryDir, initializeFreshLibrary: true });
  const raw = new Database(store.databasePath, { fileMustExist: true });
  seedAssets(raw, size);
  const storeOptions = {
    projectRoot,
    libraryDir,
    managerDir: store.managerDir,
    generatedImagesDir: store.generatedImagesDir,
    codexImagesDir: store.codexImagesDir,
    cowartCanvasDir: store.cowartCanvasDir,
    expectedDatabaseIdentity: store.databaseIdentity,
    readBinding: store.issueReadBinding(),
  };
  const readers = [];
  // Readers close before the writer so the writer is the last connection.
  t.after(async () => {
    for (const reader of readers) await reader.close();
    if (raw.open) raw.close();
    store.close();
  });
  // As the runtime does: the writer issues a fresh binding per worker start.
  const issueBinding = () => store.issueReadBinding();
  const startReader = (extra = {}) => {
    const reader = createSqliteReadWorker({ storeOptions, issueBinding, log: () => {}, ...extra }).start();
    readers.push(reader);
    return reader;
  };
  return { store, raw, storeOptions, issueBinding, startReader, projectRoot, libraryDir };
}

const counterOf = (revision) => Number(String(revision).split(":")[0]);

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

test("a task every caller abandoned is dropped at once, freeing its queue slot", async () => {
  const { reader, workers } = fakeReader({ maxQueue: 1 });
  reader.start();
  const [worker] = workers;
  worker.ready();
  const running = reader.call("listGroups", ["default"]);
  const controller = new AbortController();
  const abandoned = settle(reader.call("getGroupStats", ["default", "G"], { signal: controller.signal }));
  controller.abort();
  const { error } = await abandoned;
  assert.equal(error.name, "AbortError");
  // A cancel is the client's doing: a 4xx keeps it out of the error log.
  assert.equal(error.statusCode, 499);
  assert.equal(reader.stats.queued, 0, "the slot is free before the worker reaches it");
  const next = reader.call("getGroupStats", ["default", "H"]);
  worker.answer(worker.posted[0].id, {});
  await running;
  await tick();
  assert.equal(worker.posted.length, 2, "the abandoned task was never sent");
  assert.deepEqual(worker.posted[1].args, ["default", "H"]);
  worker.answer(worker.posted[1].id, { ok: 1 });
  await next;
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
  for (const result of await Promise.all(pending)) {
    assert.equal(result.error.code, "READ_WORKER_CLOSED");
    assert.equal(isReadWorkerFallback(result.error), true, "the writer answers reads cut off by close");
  }
});

test("a worker that cannot even be constructed fails reads over to the writer at once", async () => {
  let attempts = 0;
  let clock = 0;
  const reader = createSqliteReadWorker({
    storeOptions: { libraryDir: "/nonexistent-library-for-fake-worker" },
    spawnWorker: () => {
      attempts += 1;
      const error = new Error("Resource temporarily unavailable");
      error.code = "EAGAIN";
      throw error;
    },
    restartLimit: 2,
    restartWindowMs: 1000,
    now: () => clock,
    log: () => {},
  });
  reader.start();
  assert.equal(reader.state, "down");
  for (let round = 0; round < 2; round += 1) {
    const { error } = await settle(reader.call("listGroups", [String(round)]));
    assert.equal(error.code, "READ_WORKER_UNAVAILABLE");
    assert.equal(isReadWorkerFallback(error), true);
    assert.equal(reader.stats.queued, 0, "nothing waits for a worker nobody is starting");
  }
  assert.equal(attempts, 3);
  assert.equal(reader.state, "disabled", "the restart budget covers failed constructions too");
  await reader.close();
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

test("close hands queued and running reads to the writer, is idempotent, and gives up on a stuck worker", async () => {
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
    assert.equal(error.code, "READ_WORKER_CLOSED");
    assert.equal(isReadWorkerFallback(error), true);
  }
  const after = await settle(reader.call("listGroups", ["c"]));
  assert.equal(after.error.code, "READ_WORKER_CLOSED");
  assert.equal(reader.available, false);
  assert.equal(workers.length, 1, "a closed reader never spawns");
});

test("each worker start issues exactly one binding, after the worker opened the library", async () => {
  let issued = 0;
  const { reader, workers } = fakeReader({ issueBinding: () => `token-${++issued}` });
  reader.start();
  const pending = settle(reader.call("listGroups", ["default"]));
  assert.equal(issued, 0, "nothing is issued before the worker opened the library");
  workers[0].emit("message", { type: "opened" });
  workers[0].emit("message", { type: "opened" }); // a repeat must not issue a second token
  assert.equal(issued, 1);
  assert.deepEqual(workers[0].posted.filter((message) => message.type === "bind"), [{ type: "bind", token: "token-1" }]);
  assert.equal(workers[0].posted.some((message) => message.type === "call"), false, "no call before ready");
  workers[0].ready();
  workers[0].answer(workers[0].posted.find((message) => message.type === "call").id, []);
  assert.equal(text((await pending).value.bytes), "[]");
  await reader.close();
  // Without an issuer a real worker can never prove its binding.
  const { reader: unbound, workers: unboundWorkers } = fakeReader();
  unbound.start();
  const refused = settle(unbound.call("listGroups", ["default"]));
  unboundWorkers[0].emit("message", { type: "opened" });
  assert.equal(isReadWorkerFallback((await refused).error), true);
  assert.equal(unbound.state, "disabled");
});

test("calls merge only when the worker would receive the same argument values", async () => {
  const { reader, workers } = fakeReader();
  reader.start();
  workers[0].ready();
  const blocker = settle(reader.call("listGroups", ["busy"]));
  // JSON.stringify writes all three as [null]; the store reads them apart.
  const calls = [[null], [Infinity], [undefined], [null]].map((projectId) => settle(reader.call("listGalleryRowsForAssets", [{ projectId }, ["a2"]])));
  await tick();
  assert.equal(reader.stats.queued, 3, "the two [null] calls merge, the others do not");
  await reader.close();
  for (const { error } of await Promise.all(calls)) assert.equal(error.code, "READ_WORKER_CLOSED");
  await blocker;
});

// ── The revision contract of readStableSnapshot (scripted revisions) ───────

function scriptedSnapshot({ revisions, workerCounters, page = { assets: [{ id: "x" }], page: { total: 1 } } }) {
  const revisionQueue = [...revisions];
  const counterQueue = [...workerCounters];
  const calls = { revisions: 0, worker: 0, fallback: 0 };
  const store = {
    async libraryRevision() {
      calls.revisions += 1;
      return revisionQueue.length > 1 ? revisionQueue.shift() : revisionQueue[0];
    },
  };
  const reader = {
    available: true,
    async call(method, args, options) {
      assert.equal(options.snapshot, true);
      calls.worker += 1;
      const revisionCounter = counterQueue.length > 1 ? counterQueue.shift() : counterQueue[0];
      return { bytes: Buffer.from(JSON.stringify(page)), revisionCounter };
    },
  };
  const res = Object.assign(new EventEmitter(), {
    headers: {},
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[name] = value; },
  });
  const run = (context = { readWorker: reader }) => readStableSnapshot({
    store,
    context,
    res,
    projectId: "default",
    method: "listAssetPage",
    args: [{}],
    fallback: async () => { calls.fallback += 1; return structuredClone(page); },
  });
  const body = (result) => (result instanceof EncodedJson ? JSON.parse(text(result.bytes)) : result);
  return { run, calls, res, body };
}

test("a worker page carries a revision only when its own snapshot proves it", async () => {
  // Nothing changed.
  let probe = scriptedSnapshot({ revisions: ["5:1", "5:1"], workerCounters: [5] });
  assert.equal(probe.body(await probe.run()).revision, "5:1");
  assert.equal(probe.res.headers[READ_PATH_HEADER], "worker");

  // A journaled write landed before the snapshot: the page has it, label it so.
  probe = scriptedSnapshot({ revisions: ["5:1", "6:1"], workerCounters: [6] });
  assert.equal(probe.body(await probe.run()).revision, "6:1");
  assert.equal(probe.calls.worker, 1);

  // A journaled write landed after the snapshot: retry until stable.
  probe = scriptedSnapshot({ revisions: ["5:1", "6:1", "6:1", "6:1"], workerCounters: [5, 6] });
  assert.equal(probe.body(await probe.run()).revision, "6:1");
  assert.equal(probe.calls.worker, 2);

  // Another connection committed meanwhile (writer data_version moved).
  probe = scriptedSnapshot({ revisions: ["5:1", "5:2", "5:2", "5:2"], workerCounters: [5] });
  assert.equal(probe.body(await probe.run()).revision, "5:2");
  assert.equal(probe.calls.worker, 2);

  // The writer saw no change but the worker's snapshot disagrees (it read some
  // other file): never accepted; after every attempt the page has no revision.
  probe = scriptedSnapshot({ revisions: ["5:1"], workerCounters: [21] });
  const refused = probe.body(await probe.run());
  assert.equal(refused.revision, null);
  assert.equal(probe.calls.worker, 4, "three attempts and the final unlabelled read");

  // Without a worker the service-thread contract is unchanged.
  probe = scriptedSnapshot({ revisions: ["5:1", "5:1"], workerCounters: [5] });
  const main = await probe.run({});
  assert.equal(main.revision, "5:1");
  assert.equal(probe.res.headers[READ_PATH_HEADER], "main");
  probe = scriptedSnapshot({ revisions: ["1:1", "2:1", "3:1", "4:1", "5:1", "6:1", "7:1"], workerCounters: [0] });
  assert.equal((await probe.run({})).revision, null);
  assert.equal(probe.calls.fallback, 4);
});

// ── Fallback runs once per shared worker task ───────────────────────────────

function fakeResponse() {
  return Object.assign(new EventEmitter(), {
    headers: {},
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[name] = value; },
  });
}

test("callers that shared a worker task share one writer fallback when it fails over", async () => {
  const { reader, workers } = fakeReader();
  reader.start();
  workers[0].ready();
  const blocker = settle(reader.call("listGroups", ["busy"])); // keeps the others queued
  let groupsRuns = 0;
  const groups = Array.from({ length: 6 }, () => readThroughWorker({
    context: { readWorker: reader },
    res: fakeResponse(),
    method: "listGroups",
    args: ["default"],
    wrap: "groups",
    fallback: async () => { groupsRuns += 1; return [{ name: "G" }]; },
  }));
  const calls = { revisions: 0, pages: 0 };
  const store = { async libraryRevision() { calls.revisions += 1; return "7:1"; } };
  const pages = Array.from({ length: 6 }, () => readStableSnapshot({
    store,
    context: { readWorker: reader },
    res: fakeResponse(),
    projectId: "default",
    method: "listAssetPage",
    args: [{ projectId: "default" }],
    fallback: async () => { calls.pages += 1; return { assets: [{ id: "x" }], page: { total: 1 } }; },
  }));
  await tick();
  assert.equal(reader.stats.queued, 2, "each set of identical calls is one queued task");
  await reader.close();
  for (const body of await Promise.all(groups)) assert.deepEqual(body, { groups: [{ name: "G" }] });
  assert.equal(groupsRuns, 1, "one writer run for the six callers");
  const bodies = await Promise.all(pages);
  for (const body of bodies) assert.deepEqual(body, { assets: [{ id: "x" }], page: { total: 1 }, revision: "7:1" });
  assert.notEqual(bodies[0], bodies[1], "each caller gets its own body object");
  assert.equal(calls.pages, 1, "one writer snapshot for the six callers");
  // Six revision reads before the worker call, then one stable pair on the writer.
  assert.equal(calls.revisions, 6 + 2);
  assert.equal((await blocker).error.code, "READ_WORKER_CLOSED");
  // A failure that is not a failover is each caller's own.
  const { reader: other, workers: otherWorkers } = fakeReader();
  other.start();
  otherWorkers[0].ready();
  const failing = Array.from({ length: 2 }, () => settle(readThroughWorker({
    context: { readWorker: other },
    res: fakeResponse(),
    method: "getAssetStack",
    args: ["default", "missing"],
    fallback: async () => assert.fail("not a failover"),
  })));
  // The first call runs at once, so the second is a task of its own.
  for (let index = 0; index < 2; index += 1) {
    await tick();
    otherWorkers[0].fail(otherWorkers[0].posted[index].id, { message: "Stack not found", code: "STACK_NOT_FOUND", statusCode: 404 });
  }
  for (const { error } of await Promise.all(failing)) assert.equal(error.statusCode, 404);
  await other.close();
});

test("a search page cache entry never answers a search in another learning library", async (t) => {
  const { store, raw } = await libraryFixture(t, 12);
  // Learning libraries take images only; give the seeded rows an image path.
  raw.prepare("UPDATE assets SET original_path = asset").run();
  for (const id of ["a2", "a3", "a4"]) await store.updateMetadata("default", id, { prompt: `needle ${id}` });
  const first = await store.createLearningLibrary({ projectId: "default", name: "First" });
  const second = await store.createLearningLibrary({ projectId: "default", name: "Second" });
  await store.addToLearningLibrary("default", first.id, { assetIds: ["a2"] });
  await store.addToLearningLibrary("default", second.id, { assetIds: ["a3", "a4"] });
  const search = (extra) => store.listAssetPage({ projectId: "default", query: "needle", limit: 20, ...extra })
    .then((page) => page.assets.map((asset) => asset.id).sort());
  assert.deepEqual(await search({ learningLibrary: first.id }), ["a2"]);
  assert.deepEqual(await search({ learningLibrary: second.id }), ["a3", "a4"]);
  assert.deepEqual(await search({}), ["a2", "a3", "a4"]);
  assert.deepEqual(await search({ learningLibrary: first.id }), ["a2"]);
});

test("reverting a learning run drops its guide entry's sources from a cached search", async (t) => {
  const { store, raw } = await libraryFixture(t, 6);
  raw.prepare("UPDATE assets SET original_path = asset").run();
  for (const id of ["a2", "a3"]) await store.updateMetadata("default", id, { prompt: `needle ${id}` });
  const library = await store.createLearningLibrary({ projectId: "default", name: "Guide" });
  await store.addToLearningLibrary("default", library.id, { assetIds: ["a2", "a3"] });
  // A run without images goes straight to the summary.
  const run = await store.createLearningRun({
    projectId: "default", libraryId: library.id, assetIds: [], serviceId: "claude",
    analysisModel: "analysis", summaryModel: "summary", language: "zh", estimateUsd: 0.1, capUsd: 0.5,
  });
  await store.applyGeneratedGuide({
    projectId: "default", runId: run.id, language: "zh", inputTokens: 1, outputTokens: 1, costUsd: 0, droppedNoSource: 0,
    entries: [{ section: "palette", text: "deep blue", swatches: [], sourceAssetIds: ["a2"] }],
  });
  const entryId = raw.prepare("SELECT id FROM learning_guide_entries WHERE library_id = ?").get(library.id).id;
  const fromEntry = () => store.listAssetPage({ projectId: "default", query: "needle", learningLibrary: library.id, learningEntry: entryId, limit: 20 })
    .then((page) => page.assets.map((asset) => asset.id));
  assert.deepEqual(await fromEntry(), ["a2"]);
  // The cache is cleared as the write commits, not a microtask later: a read
  // issued right after the call already misses it.
  const reverting = store.revertLearningRun("default", run.id);
  const right = fromEntry();
  await reverting;
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM learning_guide_entry_sources").get().n, 0);
  assert.deepEqual(await right, [], "the writer's own change clears its search cache");
  assert.deepEqual(await fromEntry(), []);
});

test("a cached recent search expires when the recent window moves past an asset", async (t) => {
  const { store, raw } = await libraryFixture(t, 6);
  const start = Date.parse("2026-12-20T12:00:30.000Z");
  let clock = start;
  t.mock.method(Date, "now", () => clock);
  // a2 and a3 are 7 days and 30 seconds old at `start`: inside the window, which is
  // rounded down to the minute, until the clock reaches the next minute.
  const created = new Date(start - 7 * 24 * 60 * 60 * 1000 + 30_000).toISOString();
  raw.prepare("UPDATE assets SET created_at = ?, created_at_epoch = ? WHERE id IN ('a2', 'a3')")
    .run(created, Date.parse(created));
  for (const id of ["a2", "a3"]) await store.updateMetadata("default", id, { prompt: `needle ${id}` });
  const recentSearch = () => store.listAssetPage({ projectId: "default", query: "needle", recent: true, limit: 20 })
    .then((page) => page.assets.map((asset) => asset.id).sort());
  assert.deepEqual(await recentSearch(), ["a2", "a3"]);
  assert.deepEqual(await recentSearch(), ["a2", "a3"], "the same minute may answer from the cache");
  clock = start + 90_000;
  assert.deepEqual(await recentSearch(), [], "two minutes later both have left the window");
  // An explicit window is taken as given.
  const page = await store.listAssetPage({ projectId: "default", query: "needle", recent: true, recentSince: 0, limit: 20 });
  assert.equal(page.assets.length, 2);
});

// ── Real worker on a temporary library ─────────────────────────────────────

test("the worker answers every migrated method byte-for-byte like the service thread", async (t) => {
  const { store, startReader } = await libraryFixture(t, 40);
  await store.updateMetadata("default", "a1", { prompt: "first", tags: ["Zoo", "alpha", "中文"] });
  await store.updateMetadata("default", "a1", { prompt: "second" });
  const stack = await store.createAssetStack("default", ["a2", "a3", "a4"], { coverAssetId: "a3" });
  const reader = startReader();
  const pageFilters = (extra = {}) => ({ projectId: "default", limit: 7, includeTotal: true, sort: "newest", ...extra });
  const cases = [
    ["listAssetPage", [pageFilters()]],
    ["listAssetPage", [pageFilters({ group: "G" })]],
    ["listAssetPage", [pageFilters({ query: "prompt 1" })]],
    ["listAssetPage", [pageFilters({ trash: true })]],
    ["listAssetPage", [pageFilters({ sort: "oldest", collapseStacks: true })]],
    ["listAssetPage", [pageFilters({ limit: 50, collapseStacks: true })]],
    ["listAssetStackAssets", ["default", stack.id, { limit: 2 }]],
    ["listAssetStackAssets", ["default", stack.id, { limit: 10, sort: "name" }]],
    ["getAssetStack", ["default", stack.id], "stack"],
    ["listGalleryRowsForAssets", [pageFilters(), ["a1", "a3", "a7", "missing"]]],
    ["listGalleryRowsForAssets", [pageFilters({ collapseStacks: true }), ["a2", "a3", "a9"]]],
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
  let successes = 0;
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
    successes += 1;
    const body = wrap ? { [wrap]: expected.value } : expected.value;
    assert.equal(text(actual.value.bytes), JSON.stringify(body), `${method} ${JSON.stringify(args)}`);
  }
  assert.ok(successes >= cases.length - 3, `${successes} successful comparisons`);
  for (const method of READ_WORKER_METHODS) assert.ok(covered.has(method), `${method} is compared`);
  assert.equal(reader.stats.fallbacks, 0, "no migrated method wrote on the read connection");
});

test("writes are visible to the next worker read, through its search and stack caches", async (t) => {
  const { store, startReader } = await libraryFixture(t, 20);
  // Starting the worker, reading and closing it never move the revision.
  const untouched = await store.libraryRevision("default");
  const reader = startReader();
  const compare = async (label, method, args) => {
    const expected = JSON.stringify(await store[method](...structuredClone(args)));
    const result = await reader.call(method, args, { snapshot: true });
    assert.equal(text(result.bytes), expected, label);
    assert.equal(result.revisionCounter, counterOf(await store.libraryRevision("default")), `${label}: counter`);
  };
  const search = ["listAssetPage", [{ projectId: "default", query: "needle", limit: 20 }]];
  const gallery = ["listAssetPage", [{ projectId: "default", limit: 50, collapseStacks: true }]];
  await compare("search before", ...search);
  await compare("gallery before", ...gallery);
  await compare("search again (cached)", ...search);
  assert.equal(await store.libraryRevision("default"), untouched);

  await store.updateMetadata("default", "a5", { prompt: "needle in the prompt" });
  await compare("search after a match appears", ...search);
  assert.equal(JSON.parse(text((await reader.call(...search)).bytes)).page.total, 1);
  const stack = await store.createAssetStack("default", ["a6", "a8"], { coverAssetId: "a8" });
  await compare("gallery after stacking", ...gallery);
  await store.addAssetsToStack("default", stack.id, ["a9"]);
  await compare("gallery after adding to the stack", ...gallery);
  await store.updateMetadata("default", "a5", { prompt: "plain again" });
  await compare("search after the match leaves", ...search);
  await store.dissolveAssetStack("default", stack.id);
  await compare("gallery after dissolving", ...gallery);
  await reader.close();
});

test("the real worker reads each task in one snapshot: writes committed mid-task stay out", async (t) => {
  const { store, raw, startReader } = await libraryFixture(t, 30);
  // The gate holds the worker's first task inside its read transaction, after
  // the snapshot's counter was read, until the writes below are committed.
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const reader = startReader({ testGate: gate.buffer });
  const counterBefore = counterOf(await store.libraryRevision("default"));
  const totalBefore = (await store.listAssetPage({ projectId: "default", limit: 1 })).page.total;
  const pending = reader.call("listAssetPage", [{ projectId: "default", limit: 100 }], { snapshot: true });
  const held = Atomics.waitAsync(gate, 0, 0, 10_000);
  assert.equal(held.async ? await held.value : held.value, "ok", "the worker reached the gate");
  // Commit from both an outside connection and the writer, then let it go on.
  seedAssets(raw, 5, { prefix: "late", from: 1 });
  await store.updateMetadata("default", "a2", { prompt: "changed mid-read" });
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
  const result = await pending;
  const page = JSON.parse(text(result.bytes));
  assert.equal(result.revisionCounter, counterBefore, "the counter is the snapshot's");
  assert.equal(page.page.total, totalBefore, "the page total is the same snapshot's");
  assert.equal(page.assets.some((asset) => asset.id.startsWith("late")), false);
  assert.notEqual(page.assets.find((asset) => asset.id === "a2").prompt, "changed mid-read");
  const fresh = JSON.parse(text((await reader.call("listAssetPage", [{ projectId: "default", limit: 100 }])).bytes));
  assert.equal(fresh.page.total, totalBefore + 5, "the next task sees both writes");
});

test("the read-only store refuses writes", async (t) => {
  const { storeOptions } = await libraryFixture(t, 3);
  const ro = createSqliteAssetStore({ ...storeOptions, readOnly: true });
  t.after(() => ro.close());
  await assert.rejects(ro.updateMetadata("default", "a1", { prompt: "x" }), (error) => String(error.code).startsWith("SQLITE_READONLY"));
});

test("a library of another schema version is refused by the read-only store and the worker", async (t) => {
  const { raw, storeOptions, startReader } = await libraryFixture(t, 3);
  raw.prepare("UPDATE library_meta SET value = 'unmigrated' WHERE key = 'migration_state'").run();
  assert.throws(() => createSqliteAssetStore({ ...storeOptions, readOnly: true }), { code: "READ_ONLY_LIBRARY_MISMATCH" }, "an unfinished migration");
  raw.prepare("UPDATE library_meta SET value = 'completed' WHERE key = 'migration_state'").run();
  createSqliteAssetStore({ ...storeOptions, readOnly: true }).close();
  raw.prepare("UPDATE library_meta SET value = '1' WHERE key = 'schema_version'").run();
  assert.throws(() => createSqliteAssetStore({ ...storeOptions, readOnly: true }), { code: "READ_ONLY_LIBRARY_MISMATCH" });
  const reader = startReader();
  const { error } = await settle(reader.call("listGroups", ["default"]));
  assert.equal(isReadWorkerFallback(error), true);
  assert.equal(reader.state, "disabled");
  assert.equal(reader.stats.spawned, 1);
});

test("the worker refuses any database file other than the one the writer opened", { skip: process.platform === "win32" }, async (t) => {
  const { store, storeOptions, startReader, libraryDir } = await libraryFixture(t, 4);
  assert.ok(store.databaseIdentity?.ino, "the writer records the file it opened");
  assert.notEqual(store.databaseIdentity.ino, "0");
  const refused = (extra) => assert.throws(
    () => createSqliteAssetStore({ ...storeOptions, readOnly: true, ...extra }),
    { code: "READ_ONLY_LIBRARY_MISMATCH" },
  );
  refused({ expectedDatabaseIdentity: { ...store.databaseIdentity, ino: "1" } });
  // A volume without file indexes proves nothing, not even with the device.
  refused({ expectedDatabaseIdentity: { ...store.databaseIdentity, ino: "0" } });
  refused({ readBinding: "issued-by-another-runtime" });
  const readOnlyStore = createSqliteAssetStore({ ...storeOptions, readOnly: true });
  assert.throws(() => readOnlyStore.issueReadBinding(), /read-only store/);
  readOnlyStore.close();
  // A worker without the writer's identity, or without a binding issuer,
  // never serves.
  for (const [missing, extra] of [
    ["identity", { storeOptions: { ...storeOptions, expectedDatabaseIdentity: undefined } }],
    ["issuer", { issueBinding: null }],
  ]) {
    const reader = startReader(extra);
    const { error } = await settle(reader.call("listGroups", ["default"]));
    assert.equal(isReadWorkerFallback(error), true, missing);
    assert.equal(reader.state, "disabled", missing);
  }
  const reader = startReader();
  assert.equal(text((await reader.call("listGroups", ["default"])).bytes), JSON.stringify(await store.listGroups("default")));
  await reader.close();
  // Swap the library folder for a copy while the writer keeps the original
  // open, as a sync tool or a restore could. A worker (re)started now would
  // reach the copy by path.
  renameSync(libraryDir, `${libraryDir}-original`);
  cpSync(`${libraryDir}-original`, libraryDir, { recursive: true });
  const restarted = startReader();
  const { error } = await settle(restarted.call("listGroups", ["default"]));
  assert.equal(isReadWorkerFallback(error), true);
  assert.equal(restarted.state, "disabled");
});

test("a copy taken before the writer's binding is refused even where its file identity would pass", { skip: process.platform === "win32" }, async (t) => {
  const { store, storeOptions, projectRoot, libraryDir } = await libraryFixture(t, 4);
  const copyDir = join(projectRoot, "library-copy");
  cpSync(libraryDir, copyDir, { recursive: true });
  const earlierBinding = storeOptions.readBinding;
  const binding = store.issueReadBinding(); // as a runtime starting after the copy was taken
  const stat = statSync(join(copyDir, "mosa.db"), { bigint: true });
  // Stand-in for an identity check that cannot tell the copy apart.
  const copyIdentity = { dev: String(stat.dev), ino: String(stat.ino) };
  const copyOptions = { ...storeOptions, readOnly: true, libraryDir: copyDir, expectedDatabaseIdentity: copyIdentity };
  assert.throws(() => createSqliteAssetStore({ ...copyOptions, readBinding: binding }), { code: "READ_ONLY_LIBRARY_MISMATCH" });
  // Only the binding tells them apart: with the copy's own token it opens.
  createSqliteAssetStore({ ...copyOptions, readBinding: earlierBinding }).close();
});

test("a worker start binds to the writer after its open, so a copy carrying the current token is refused", { skip: process.platform === "win32" }, async (t) => {
  const { store, storeOptions, projectRoot, libraryDir, startReader } = await libraryFixture(t, 4);
  // A copy taken while this runtime runs carries its current token, and here
  // its file identity is taken as the writer's (as if the path had pointed
  // at it only while the worker opened, or the volume reused an inode).
  const copyDir = join(projectRoot, "library-copy");
  cpSync(libraryDir, copyDir, { recursive: true });
  const stat = statSync(join(copyDir, "mosa.db"), { bigint: true });
  const onCopy = {
    ...storeOptions,
    libraryDir: copyDir,
    expectedDatabaseIdentity: { dev: String(stat.dev), ino: String(stat.ino) },
  };
  createSqliteAssetStore({ ...onCopy, readOnly: true }).close(); // every check before the open passes
  let issued = 0;
  const issueBinding = () => { issued += 1; return store.issueReadBinding(); };
  const fooled = startReader({ storeOptions: { ...onCopy, readBinding: undefined }, issueBinding });
  const { error } = await settle(fooled.call("listGroups", ["default"]));
  assert.equal(isReadWorkerFallback(error), true);
  assert.equal(fooled.state, "disabled", "the copy never sees the token committed after its open");
  assert.equal(issued, 1);
  // On the writer's own file the same handshake succeeds, once per start.
  const bound = startReader({ storeOptions: { ...storeOptions, readBinding: undefined }, issueBinding });
  assert.equal(text((await bound.call("listGroups", ["default"])).bytes), JSON.stringify(await store.listGroups("default")));
  assert.equal(issued, 2);
  // A binding the writer cannot issue (its write lock taken) is a failed
  // start: reads stay on the writer, and the next read tries again.
  const blocked = startReader({ storeOptions: { ...storeOptions, readBinding: undefined }, issueBinding: () => { throw new Error("database is locked"); } });
  const refused = await settle(blocked.call("listGroups", ["default"]));
  assert.equal(isReadWorkerFallback(refused.error), true);
  assert.equal(blocked.state, "down");
  // The token is runtime state: the library's migration status leaves it out.
  assert.equal(Object.hasOwn(await store.migrationStatus(), "read_worker_binding"), false);
});

test("a real worker killed mid-task fails over, restarts on the next read, and closes cleanly", async (t) => {
  const { store, storeOptions } = await libraryFixture(t, 5);
  const instances = [];
  const tokens = [];
  // Held inside its first task until the kill, however slowly it started.
  const testGate = new SharedArrayBuffer(8);
  const gate = new Int32Array(testGate);
  const reader = createSqliteReadWorker({
    // As the runtime passes them: no token up front, one issued per start.
    storeOptions: { ...storeOptions, readBinding: undefined },
    issueBinding: () => {
      tokens.push(store.issueReadBinding());
      return tokens.at(-1);
    },
    testGate,
    log: () => {},
    spawnWorker: (options) => {
      const instance = defaultSpawnReadWorker(options);
      instances.push(instance);
      return instance;
    },
  }).start();
  t.after(() => reader.close());
  const pending = settle(reader.call("listGroups", ["default"]));
  const deadline = Date.now() + 10_000;
  while (Atomics.load(gate, 0) !== 1) {
    assert.ok(Date.now() < deadline, "the worker started its first task");
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
  assert.equal(tokens.length, 1, "the first worker was bound before it ran a task");
  await instances[0].terminate();
  Atomics.store(gate, 1, 1);
  const { error } = await pending;
  assert.equal(error.code, "READ_WORKER_UNAVAILABLE");
  const again = await reader.call("listGroups", ["default"], { wrap: "groups" });
  assert.equal(text(again.bytes), JSON.stringify({ groups: await store.listGroups("default") }));
  assert.equal(instances.length, 2);
  assert.equal(tokens.length, 2, "the restarted worker was bound anew");
  assert.notEqual(tokens[0], tokens[1]);
  const exited = new Promise((resolveExit) => instances[1].once("exit", resolveExit));
  const closeStarted = performance.now();
  await reader.close();
  await exited;
  assert.ok(performance.now() - closeStarted < 1500, "an idle worker exits on close without the timeout");
  assert.equal(reader.state, "closed");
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
  ["/api/gallery-rows", { projectId: "default", assetIds: ["a2", "a3", "a9"], request: { scope: "all", view: "gallery", sort: "newest" } }],
  ["/api/assets/canvas-state/query", { projectId: "default", assetIds: ["a1", "a2"] }],
];

const HTTP_READS = [
  "/api/assets?limit=9",
  "/api/assets?limit=50&view=gallery",
  "/api/assets?limit=9&view=gallery&sort=oldest",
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

test("stopping the runtime hands queued worker reads to the writer instead of waiting for them", async (t) => {
  const harness = await startRuntime(t, { env: { MOSA_TEST_READ_WORKER_DELAY_MS: "1200" } });
  const { runtime } = harness;
  const paths = ["/api/groups", "/api/groups/G/stats", "/api/assets?limit=3", "/api/assets?limit=4", "/api/assets?limit=5"];
  const requests = paths.map((path) => getJson(runtime, path));
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  const started = performance.now();
  await runtime.stop();
  const stopMs = performance.now() - started;
  const results = await Promise.all(requests);
  for (const [index, result] of results.entries()) assert.equal(result.status, 200, `${paths[index]}: ${result.body}`);
  assert.ok(results.some((result) => result.path === "main"), "queued reads finished on the writer");
  // Five queued 1.2 s worker tasks would hold server.close() for 6 s; the
  // close timeout (2 s) bounds the wait for a worker stuck in its task.
  assert.ok(stopMs < 3500, `stop took ${Math.round(stopMs)} ms`);
});

test("a read the client abandons is not logged as a server failure", async (t) => {
  const harness = await startRuntime(t, { env: { MOSA_TEST_READ_WORKER_DELAY_MS: "400" } });
  const { runtime } = harness;
  assert.equal((await getJson(runtime, "/api/groups")).path, "worker");
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => { logged.push(args.map(String).join(" ")); };
  t.after(() => { console.error = originalError; });
  const busy = getJson(runtime, "/api/groups/G/stats");
  const controller = new AbortController();
  const abandoned = fetch(`${runtime.url}/api/assets?limit=7`, { signal: controller.signal }).catch((error) => error);
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  controller.abort();
  await abandoned;
  assert.equal((await busy).status, 200);
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  console.error = originalError;
  assert.deepEqual(logged.filter((line) => line.includes("MOSA request failed")), []);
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
