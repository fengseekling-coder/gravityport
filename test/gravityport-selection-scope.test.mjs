// Scoped requests run against mock fetch without loading the server.
import { execFileSync } from "node:child_process";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

// Save the true native fetch once before any test can touch it.
const ORIGINAL_FETCH = globalThis.fetch;

// ---------------------------------------------------------------------------
// TypeScript compilation (shared across mock tests)
// ---------------------------------------------------------------------------
let la, api;
let batches;
let planStackDropUndo;

before(async () => {
  const compileRoot = await mkdtemp(join(tmpdir(), "mosa-gp-la-"));
  const sources = [
    join(uiRoot, "src", "mosa-api.ts"),
    join(uiRoot, "src", "library-actions.ts"),
    join(uiRoot, "src", "stack-drop-undo.ts"),
  ];
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    ...sources,
    "--outDir", compileRoot,
    "--module", "esnext",
    "--target", "es2022",
    "--moduleResolution", "bundler",
    "--skipLibCheck",
  ], { stdio: "pipe" });
  la = await import(join(compileRoot, "library-actions.js"));
  api = await import(join(compileRoot, "mosa-api.js"));
  batches = await import(join(compileRoot, "selection-batches.js"));
  ({ planStackDropUndo } = await import(join(compileRoot, "stack-drop-undo.js")));
  after(async () => {
    await rm(compileRoot, { recursive: true, force: true });
  });
});

describe("gallery scope — mock fetch", () => {
  it("removes and restores only confirmed ids, even with duplicate and missing results", async () => {
    const scope = { request: { view: "gallery", scope: "favorite" } };
    const sent = [];
    globalThis.fetch = async (_, opts) => {
      const body = JSON.parse(opts.body);
      sent.push(body);
      if (body.action === "restore") return Response.json({ results: [{ id: "a", restored: true }] });
      return Response.json({ results: [
        { id: "a", trashed: true }, { id: "b", code: "TARGET_OUT_OF_SCOPE", ok: false },
        { id: "c", trashed: false }, { id: "d" }, { id: "e", trashed: true },
        { id: "e", trashed: true }, { id: "extra", trashed: true },
      ] }, { status: 207 });
    };
    try {
      const ids = ["a", "b", "c", "d", "e", "f"];
      const result = await api.moveAssetsToTrash("p", ids, scope);
      assert.deepEqual(result.outOfScopeIds, ["b"]);
      assert.deepEqual(result.failedIds, ["c", "d", "e", "f"]);
      const confirmed = batches.confirmedIds(ids, result);
      assert.deepEqual(confirmed, ["a"]);
      assert.equal((await la.restoreAssets("p", confirmed)).succeeded, 1);
      assert.deepEqual(sent[0].scope, scope);
      assert.deepEqual(sent[1], { projectId: "p", action: "restore", assetIds: ["a"] });
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("sends the frozen scope on stack mutations and keeps the loaded boundary only on reorder", async () => {
    const scope = { request: { view: "gallery", scope: "all" } };
    const frozen = { ...scope, coverOf: { s: "a" } };
    const calls = [];
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return Response.json({ stack: { id: "s" }, movedAssetIds: ["a"], outOfScopeIds: ["b"] });
    };
    try {
      await la.createStack("p", ["a", "b"], "a", frozen);
      await la.assignStackToGroup("p", "s", "group", frozen);
      const dropped = await la.dropAssetsOnCard("p", ["a", "b"], "c", frozen);
      assert.deepEqual(dropped.outOfScopeIds, ["b"]);
      assert.deepEqual(calls.map(call => call.body.scope), [scope, scope, scope]);
      const inside = { request: { ...scope.request, stackId: "s" } };
      const removed = await la.removeAssetsFromStack("p", "s", ["a", "b"], inside);
      assert.deepEqual(calls[3].body.scope, inside);
      assert.deepEqual(removed.outOfScopeIds, ["b"]);
      assert.equal(removed.succeeded, 1);
      assert.equal(removed.failed, 0);
      for (const cursor of ["boundary", null]) {
        const reorder = { ...inside, loadedThrough: cursor };
        await la.moveStackMembers("p", "s", ["a"], "b", "before", cursor, reorder);
        assert.deepEqual(calls.at(-1).body.scope, reorder);
      }
      globalThis.fetch = async () => Response.json({ code: "TARGET_OUT_OF_SCOPE" }, { status: 409 });
      await assert.rejects(la.createStack("p", ["a", "b"], "a", frozen), { code: "TARGET_OUT_OF_SCOPE" });
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("counts a rejected permanent delete separately and sends no scope for viewer actions", async () => {
    const scope = { request: { view: "gallery", scope: "trash" } };
    const calls = [];
    globalThis.fetch = async (url, opts) => {
      calls.push(opts.body ? JSON.parse(opts.body) : null);
      if (url.includes("/a/")) return Response.json({ code: "TARGET_OUT_OF_SCOPE" }, { status: 409 });
      if (url.includes("/b/")) return Response.json({ code: "ASSET_IN_USE", error: "locked" }, { status: 409 });
      return Response.json({});
    };
    try {
      const outcome = await la.permanentlyDeleteAssets("p", ["a", "b", "c"], scope);
      assert.deepEqual(outcome, {
        total: 3, succeeded: 1, failed: 1, failedIds: ["b"], outOfScopeIds: ["a"], firstError: "locked",
      });
      await la.permanentlyDeleteAssets("p", ["viewer"]);
      assert.deepEqual(calls, [{ scope }, { scope }, { scope }, null]);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });
});

describe("dropAssetsOnCard — mock fetch", () => {
  it("sends a drop in one request however many cards were dragged", async () => {
    const ids = Array.from({ length: 5001 }, (_, i) => "m" + i);
    const scope = {
      request: { view: "gallery", scope: "favorite" },
      stackOf: Object.fromEntries([...ids.map(id => [id, "src"]), ["target", "dest"]]), coverOf: { src: "m0" },
    };
    const calls = [];
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, ...JSON.parse(opts.body) });
      return Response.json({
        mode: "created", stack: { id: "dest" }, movedAssetIds: ids, previouslyLooseAssetIds: [], outOfScopeIds: [],
        sources: [{ stackId: "src", name: "Original", memberIdsBefore: ids, movedAssetIds: ids, dissolved: true, remainingAssetId: null }],
      });
    };
    try {
      const result = await la.dropAssetsOnCard("p", ids, "target", scope);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/asset-stacks/drop");
      assert.deepEqual(calls[0].assetIds, ids);
      assert.deepEqual(calls[0].scope, { request: scope.request, stackOf: scope.stackOf });
      assert.deepEqual(planStackDropUndo("p", result, "target"), {
        projectId: "p", stackId: "dest", created: true, targetAssetId: "target", looseAssetIds: [],
        sources: [{ stackId: "src", name: "Original", memberIds: ids, movedAssetIds: ids, dissolved: true, remainingAssetId: null }],
      });
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });
});

describe("selection batch boundaries", () => {
  const members = (size, prefix = "m") => Array.from({ length: size }, (_, i) => prefix + i);
  it("packs entire stacks even when the next one cannot fit the current chunk", () => {
    const ids = ["plain", ...members(600), ...members(401, "n")];
    const stackOf = Object.fromEntries(ids.slice(1).map(id => [id, id[0]]));
    const chunks = batches.selectionBatches(ids, 1000, { request: {}, stackOf });
    assert.deepEqual(chunks.map(chunk => chunk.ids.length), [601, 401]);
    assert.deepEqual(chunks.flatMap(chunk => chunk.ids), ids);
    assert.deepEqual(Object.keys(chunks[0].scope.stackOf), members(600));
    assert.deepEqual(Object.keys(chunks[1].scope.stackOf), members(401, "n"));
  });
  it("keeps the matching member in the last chunk, including after multiple full chunks", () => {
    for (const limit of [1000, 2000]) {
      const ids = members(limit * 2 + 1);
      const stackOf = Object.fromEntries(ids.map(id => [id, "s"]));
      const chunks = batches.selectionBatches(ids, limit, { request: { mediaKind: "img" }, stackOf, coverOf: { s: "m0" } });
      assert.deepEqual(chunks.map(chunk => chunk.ids.length), [limit, limit - 1, 2]);
      assert.ok(chunks.at(-1).ids.includes("m0"));
      assert.deepEqual(new Set(chunks.flatMap(chunk => chunk.ids)), new Set(ids));
      assert.equal(ids[0], "m0");
      // Nothing narrows the view: every member keeps the stack in it.
      const whole = batches.selectionBatches(ids, limit, { request: { scope: "all", facets: { group: "" } }, stackOf, coverOf: { s: "m0" } });
      assert.deepEqual(whole.flatMap(chunk => chunk.ids), ids);
      const inside = batches.selectionBatches(ids, limit, { request: { stackId: "s" } });
      assert.deepEqual(inside.map(chunk => chunk.ids.length), [limit, limit - 1, 2]);
      assert.deepEqual(inside.flatMap(chunk => chunk.ids), ids);
    }
  });
  it("excludes failed and out-of-scope ids from local removal and undo", () => {
    assert.deepEqual(batches.confirmedIds(["a", "b", "c"], { failedIds: ["a"], outOfScopeIds: ["c"] }), ["b"]);
  });
});
