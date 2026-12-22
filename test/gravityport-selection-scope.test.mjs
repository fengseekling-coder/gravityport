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
let dropSelection;
let planStackDropUndo, runStackDropUndo;

before(async () => {
  const compileRoot = await mkdtemp(join(tmpdir(), "mosa-gp-la-"));
  const sources = [
    join(uiRoot, "src", "mosa-api.ts"),
    join(uiRoot, "src", "library-actions.ts"),
    join(uiRoot, "src", "selection-drop.ts"),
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
  ({ dropSelection } = await import(join(compileRoot, "selection-drop.js")));
  ({ planStackDropUndo, runStackDropUndo } = await import(join(compileRoot, "stack-drop-undo.js")));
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

describe("dropSelection — mock fetch", () => {
  const request = { view: "gallery", scope: "all", query: "" };
  const stack = { id: "dest", name: "", count: 2 };
  const makeIds = n => Array.from({ length: n }, (_, i) => "m" + i);

  it("pins the newly created stack for later batches and merges the source's original order and final state", async () => {
    const ids = makeIds(2001);
    const scope = { request: { ...request, mediaKind: "img" }, stackOf: Object.fromEntries(ids.map(id => [id, "src"])), coverOf: { src: "m0" } };
    const calls = [];
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ url, ...body });
      const first = calls.length === 1;
      return Response.json({
        mode: first ? "created" : "joined", stack,
        movedAssetIds: body.assetIds, previouslyLooseAssetIds: first ? [] : ["m0"],
        outOfScopeIds: first ? [] : ["m0"],
        sources: [{
          stackId: "src", name: "Original", memberIdsBefore: first ? ids : ["m2000"],
          movedAssetIds: body.assetIds, dissolved: !first, remainingAssetId: null,
        }],
      });
    };
    try {
      const outcome = await dropSelection("p", ids, "target", undefined, scope);
      assert.deepEqual(calls.map(c => c.assetIds.length), [1999, 2]);
      assert.equal(calls[0].scope.stackOf.target, undefined);
      assert.equal(calls[1].scope.stackOf.target, "dest");
      assert.deepEqual(calls.map(c => c.targetStackId), [undefined, "dest"]);
      assert.equal(scope.stackOf.target, undefined);
      for (const call of calls) {
        assert.equal(call.url, "/api/asset-stacks/drop");
        assert.equal(call.targetAssetId, "target");
        assert.ok(call.assetIds.every(id => call.scope.stackOf[id] === "src"));
        assert.equal("coverOf" in call.scope, false);
      }
      assert.equal(outcome.failed, 0);
      assert.deepEqual(outcome.outOfScopeIds, ["m0"]);
      assert.deepEqual(outcome.movedAssetIds, ids.slice(1));
      const undo = planStackDropUndo("p", outcome, "target");
      assert.equal(undo.mode, "created");
      assert.equal(undo.createdStackId, "dest");
      assert.deepEqual(undo.createdMemberIds, ["target", ...ids.slice(1)]);
      assert.deepEqual(undo.previouslyLooseAssetIds, []);
      assert.deepEqual(undo.sources, [{
        stackId: "src", name: "Original", memberIdsBefore: ids.slice(1),
        movedAssetIds: ids.slice(1), dissolved: true, remainingAssetId: null,
      }]);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("checks the original stack target every time and continues past a rejected chunk", async () => {
    const calls = [];
    const ids = makeIds(4001);
    globalThis.fetch = async (_, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      if (calls.length === 2) return Response.json({ code: "TARGET_OUT_OF_SCOPE" }, { status: 409 });
      return Response.json({
        mode: "joined", stack, movedAssetIds: body.assetIds, previouslyLooseAssetIds: body.assetIds, sources: [],
      });
    };
    try {
      const outcome = await dropSelection("p", ids, "target", "dest", { request });
      assert.equal(calls.length, 3);
      for (const body of calls) assert.deepEqual(body.scope, { request, stackOf: { target: "dest" } });
      assert.equal(outcome.failed, 0);
      assert.deepEqual(outcome.outOfScopeIds, ids.slice(2000, 4000));
      assert.deepEqual(outcome.movedAssetIds, [...ids.slice(0, 2000), "m4000"]);
      assert.deepEqual(planStackDropUndo("p", outcome, "target").previouslyLooseAssetIds, outcome.movedAssetIds);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("keeps a flat target flat after creating a stack and preserves the first batch on transport failure", async () => {
    const calls = [];
    const ids = makeIds(2001);
    const scope = { request: { ...request, query: "needle" } };
    globalThis.fetch = async (_, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      if (calls.length === 2) throw new Error("connection closed");
      return Response.json({
        mode: "created", stack, movedAssetIds: body.assetIds, previouslyLooseAssetIds: body.assetIds, sources: [],
      });
    };
    try {
      const outcome = await dropSelection("p", ids, "target", undefined, scope);
      assert.deepEqual(calls.map(c => c.scope), [scope, scope]);
      assert.deepEqual(calls.map(c => c.targetStackId), [undefined, "dest"]);
      assert.deepEqual(outcome.movedAssetIds, ids.slice(0, 2000));
      assert.equal(outcome.failed, 1);
      assert.deepEqual(outcome.outOfScopeIds, []);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("stops at the stack the first write settled when a flat target is moved between two writes", async () => {
    const ids = makeIds(4001);
    const calls = [];
    globalThis.fetch = async (_, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      // The server refuses a target that is no longer in the named stack.
      if (body.targetStackId) return Response.json({ code: "TARGET_OUT_OF_SCOPE" }, { status: 409 });
      return Response.json({
        mode: "created", stack, movedAssetIds: body.assetIds, previouslyLooseAssetIds: body.assetIds, sources: [],
      });
    };
    try {
      const result = await dropSelection("p", ids, "target", undefined, { request: { ...request, query: "flat" } });
      assert.deepEqual(calls.map(c => c.targetStackId), [undefined, "dest", "dest"]);
      assert.deepEqual(result.movedAssetIds, ids.slice(0, 2000));
      assert.deepEqual(result.outOfScopeIds, ids.slice(2000));
      assert.equal(result.undoUnsafe, undefined);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("names the stack a plain target turned into after joining the stack it was still filed in", async () => {
    const calls = [];
    globalThis.fetch = async (_, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      return Response.json({
        mode: "joined", stack, movedAssetIds: body.assetIds, previouslyLooseAssetIds: body.assetIds, sources: [],
      });
    };
    try {
      const result = await dropSelection("p", makeIds(2001), "target", undefined, { request });
      assert.deepEqual(calls.map(c => c.scope.stackOf), [undefined, { target: "dest" }]);
      assert.equal(result.movedAssetIds.length, 2001);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("rebuilds a dissolved source with the refused card it left loose", async () => {
    const drop = { mode: "created", stack, movedAssetIds: ["a"], previouslyLooseAssetIds: [], outOfScopeIds: ["b"], sources: [{
      stackId: "src", name: "Original", memberIdsBefore: ["a", "b"], movedAssetIds: ["a"], dissolved: true, remainingAssetId: "b",
    }] };
    globalThis.fetch = async () => Response.json(drop);
    try {
      const result = await dropSelection("p", ["a", "b"], "target", undefined, { request: { ...request, query: "flat" } });
      assert.deepEqual(result.outOfScopeIds, ["b"]);
      const plan = planStackDropUndo("p", result, "target");
      assert.deepEqual(plan.sources[0].memberIdsBefore, ["a", "b"]);
      const log = [];
      const op = name => async (...args) => { log.push([name, ...args.slice(1)]); return { id: "new" }; };
      await runStackDropUndo(plan, {
        dissolveStack: op("dissolve"), createStack: op("create"), renameStack: op("rename"),
        listStackMemberIds: async () => ["target", "a"],
      });
      assert.deepEqual(log, [["dissolve", "dest"], ["create", ["a", "b"], "a"], ["rename", "new", "Original"]]);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("offers no undo when the surviving source is too large to put back in order", async () => {
    const before = makeIds(2001);
    globalThis.fetch = async () => Response.json({
      mode: "created", stack, movedAssetIds: ["m0"], previouslyLooseAssetIds: [],
      sources: [{ stackId: "src", name: "", memberIdsBefore: before, movedAssetIds: ["m0"], dissolved: false, remainingAssetId: null }],
    });
    try {
      const result = await dropSelection("p", ["m0"], "target", undefined, { request: { ...request, query: "flat" } });
      assert.equal(result.undoUnsafe, true);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
    }
  });

  it("puts a cover that had to be sent last back in front, except in a stack that sorts itself", async () => {
    const ids = makeIds(2001);
    const scope = {
      request: { ...request, scope: "favorite" },
      stackOf: Object.fromEntries(ids.map(id => [id, "src"])), coverOf: { src: "m0" },
    };
    for (const auto of [false, true]) {
      const moves = [];
      const sent = [];
      globalThis.fetch = async (url, opts) => {
        const body = JSON.parse(opts.body);
        if (url.endsWith("/move")) { moves.push(body); return Response.json({ revision: 1 }); }
        sent.push(...body.assetIds);
        return Response.json({
          mode: "joined", stack: { ...stack, origin: auto ? "auto" : "manual", order_locked: false },
          movedAssetIds: body.assetIds, previouslyLooseAssetIds: [], sources: [],
        });
      };
      try {
        await dropSelection("p", ids, "target", "dest", scope);
        assert.equal(sent.at(-1), "m0");
        assert.deepEqual(moves.map(m => [m.assetIds, m.anchorId, m.placement]), auto ? [] : [[["m0"], "m1", "before"]]);
      } finally {
        globalThis.fetch = ORIGINAL_FETCH;
      }
    }
  });

  it("does not offer to rebuild a dissolved source larger than the create limit", async () => {
    const ids = makeIds(2001);
    const scope = { request, stackOf: Object.fromEntries(ids.map(id => [id, "src"])) };
    globalThis.fetch = async (_, opts) => {
      const { assetIds } = JSON.parse(opts.body);
      return Response.json({
        mode: "joined", stack, movedAssetIds: assetIds, previouslyLooseAssetIds: [],
        sources: [{
          stackId: "src", memberIdsBefore: ids, movedAssetIds: assetIds, dissolved: assetIds.length === 2,
        }],
      });
    };
    try {
      const result = await dropSelection("p", ids, "target", "dest", scope);
      assert.equal(result.undoUnsafe, true);
      assert.deepEqual(result.movedAssetIds, ids);
      assert.equal(result.failed, 0);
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
