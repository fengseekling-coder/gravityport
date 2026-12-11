import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAssetStore } from "../lib/asset-store.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { createSearchWarmup, warmMcpSearchPath } from "../lib/mcp-server/search-warmup.mjs";
import { createMcpWorkspace, startMcpServer } from "./helpers/mcp-server-harness.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

async function openStore(t) {
  const dir = await mkdtemp(join(tmpdir(), "mosa-mcp-warm-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const generated = join(projectRoot, "generated-images");
  await mkdir(generated, { recursive: true });
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir: join(dir, "library") });
  t.after(() => store.close());
  return { store, generated };
}

function spyOnPages(store) {
  const queries = [];
  const original = store.listAssetPage.bind(store);
  store.listAssetPage = async (options) => {
    queries.push(options);
    return original(options);
  };
  return queries;
}

test("warm-up probes with one row and a word taken from the newest asset, and never counts a total", async (t) => {
  const { store, generated } = await openStore(t);
  const imagePath = join(generated, "w.png");
  await writeFile(imagePath, await uniquePngBytes(7));
  await store.createAsset({ projectId: "default", assetId: "w", imagePath, prompt: "sunrise over quiet harbor" });
  const queries = spyOnPages(store);

  assert.equal(await warmMcpSearchPath({ store }), true);
  assert.equal(queries.length, 2, "the newest asset, then one probe");
  const searched = queries.filter((entry) => entry.query);
  assert.equal(searched.length, 1);
  assert.equal(searched[0].query, "sunrise");
  assert.equal(searched[0].limit, 1);
  assert.ok(queries.every((entry) => entry.includeTotal === false), "no exact total is ever counted");
});

test("warm-up stops as soon as the client sends anything", async (t) => {
  const { store, generated } = await openStore(t);
  const imagePath = join(generated, "w.png");
  await writeFile(imagePath, await uniquePngBytes(8));
  await store.createAsset({ projectId: "default", assetId: "w", imagePath, prompt: "sunrise over quiet harbor" });

  let queries = spyOnPages(store);
  assert.equal(await warmMcpSearchPath({ store, hasTraffic: () => true }), false);
  assert.equal(queries.length, 0, "traffic before the start: nothing is read");

  // Traffic arrives while the first read runs: the probe is not started.
  let traffic = false;
  const original = store.listAssetPage.bind(store);
  queries = [];
  store.listAssetPage = async (options) => {
    queries.push(options);
    const page = await original(options);
    traffic = true;
    return page;
  };
  assert.equal(await warmMcpSearchPath({ store, hasTraffic: () => traffic }), false);
  assert.equal(queries.length, 1, "only the first read ran");
});

test("the warm-up controller runs once after the handshake, only while idle", async () => {
  const timers = [];
  const cleared = [];
  const setTimer = (callback, ms) => { const handle = { callback, ms, unref() {} }; timers.push(handle); return handle; };
  const clearTimer = (handle) => { cleared.push(handle); };
  let ran = 0;
  const warmup = createSearchWarmup({ run: () => { ran += 1; }, idleMs: 250, setTimer, clearTimer });

  warmup.onRequestStart();
  warmup.onRequestEnd();
  assert.equal(timers.length, 0, "before the handshake nothing is scheduled");

  warmup.onInitialized();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 250);
  warmup.onRequestStart();
  assert.equal(cleared.includes(timers[0]), true, "a request in flight cancels it");
  assert.equal(warmup.busy(), true);
  timers[0].callback();
  assert.equal(ran, 0, "a stale timer firing during a request does nothing");
  warmup.onRequestEnd();
  assert.equal(timers.length, 2, "idle again: scheduled again");
  timers[1].callback();
  assert.equal(ran, 1, "runs once in the idle gap");
  warmup.onRequestStart();
  warmup.onRequestEnd();
  assert.equal(timers.length, 2, "never again once it ran");
});

test("the warm-up controller gives up once a search was served", async () => {
  const timers = [];
  const setTimer = (callback, ms) => { const handle = { callback, ms, unref() {} }; timers.push(handle); return handle; };
  let ran = 0;
  const warmup = createSearchWarmup({ run: () => { ran += 1; }, setTimer, clearTimer() {} });
  warmup.onInitialized();
  warmup.onRequestStart();
  warmup.onRequestEnd({ searchServed: true });
  for (const timer of timers) timer.callback();
  assert.equal(ran, 0);
});

test("warm-up is skipped for an empty library, a closed store and a failing store", async (t) => {
  const { store } = await openStore(t);
  const queries = spyOnPages(store);
  assert.equal(await warmMcpSearchPath({ store }), false, "empty library");
  assert.equal(queries.filter((entry) => entry.query).length, 0);

  assert.equal(await warmMcpSearchPath({ store, isClosed: () => true }), false, "closed store");
  assert.equal(await warmMcpSearchPath({ store: null }), false, "no library open");
  assert.equal(await warmMcpSearchPath({ store: { storageKind: "json", listAssetPage: async () => ({ assets: [] }) } }), false, "legacy JSON store");
  const failing = { storageKind: "sqlite", listAssetPage: async () => { throw new Error("database connection is not open"); } };
  assert.equal(await warmMcpSearchPath({ store: failing }), false, "errors never escape");
});

// ── the server process ────────────────────────────────────────────────────────

async function seededWorkspace(t, count) {
  const workspace = await createMcpWorkspace(t, { prefix: "mosa-mcp-warm-latency-" });
  const store = createAssetStore({
    projectRoot: workspace.root,
    managerDir: workspace.root,
    libraryDir: workspace.libraryDir,
    explicitLibraryDir: workspace.libraryDir,
    assetsRoot: join(workspace.libraryDir, "assets"),
    generatedImagesDir: join(workspace.libraryDir, "imports"),
  });
  for (let index = 0; index < count; index += 1) {
    const imagePath = join(workspace.imagesDir, `m${index}.png`);
    await writeFile(imagePath, await uniquePngBytes(index + 1));
    await store.createAsset({ projectId: "default", assetId: `m${index}`, imagePath, prompt: `harbor sunrise ${index}` });
  }
  store.close();
  return workspace;
}

async function firstCalls(t, workspace, { warmup, quietMs }) {
  const server = startMcpServer(t, workspace, {
    env: { MOSA_MCP_SEARCH_WARMUP: warmup ? "1" : "0", MOSA_MCP_SEARCH_WARMUP_IDLE_MS: "150" },
  });
  if (quietMs) await new Promise((resolve) => setTimeout(resolve, quietMs));
  const startedInit = performance.now();
  await server.request("initialize", { protocolVersion: "2025-11-25" });
  const initialize = performance.now() - startedInit;
  server.sendRaw(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  if (quietMs) await new Promise((resolve) => setTimeout(resolve, quietMs));
  const startedCall = performance.now();
  const reply = await server.request("tools/call", { name: "asset_search", arguments: { query: "harbor", limit: 5 } });
  const firstCall = performance.now() - startedCall;
  assert.ok(!reply.error && !reply.result?.isError, JSON.stringify(reply).slice(0, 200));
  await server.terminateIfRunning();
  return { initialize, firstCall };
}

test("initialize and the first tools/call are not slower with the warm-up, silent or immediate client", async (t) => {
  const workspace = await seededWorkspace(t, 120);
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  for (const quietMs of [0, 700]) {
    const control = [];
    const warmed = [];
    for (let round = 0; round < 3; round += 1) {
      control.push(await firstCalls(t, workspace, { warmup: false, quietMs }));
      warmed.push(await firstCalls(t, workspace, { warmup: true, quietMs }));
    }
    const slack = 150;
    assert.ok(
      median(warmed.map((run) => run.initialize)) <= median(control.map((run) => run.initialize)) + slack,
      `initialize (quiet ${quietMs} ms): warmed ${median(warmed.map((run) => run.initialize))} ms, control ${median(control.map((run) => run.initialize))} ms`,
    );
    assert.ok(
      median(warmed.map((run) => run.firstCall)) <= median(control.map((run) => run.firstCall)) + slack,
      `first call (quiet ${quietMs} ms): warmed ${median(warmed.map((run) => run.firstCall))} ms, control ${median(control.map((run) => run.firstCall))} ms`,
    );
  }
});
