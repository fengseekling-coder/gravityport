// Operation targets (operation-target.ts): view identity of a card batch,
// the target a right-click menu freezes, and the subject a delete
// confirmation names. The module is pure logic; the real file is compiled
// with tsc into a temp directory and imported from there, nothing is copied.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const srcRoot = join(repositoryRoot, "web", "gravityport", "src");

let mod;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-operation-target-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(srcRoot, "operation-target.ts"), "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  mod = await import(join(tempRoot, "operation-target.js"));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

const baseParts = {
  project: "default", active: "所有素材", query: "", sortOrder: "newest", assetType: "all", stackId: "", learnFilterKey: "",
};

describe("galleryViewKey", () => {
  it("keeps the field order the load effect always used", () => {
    assert.equal(mod.galleryViewKey(baseParts),
      JSON.stringify(["default", "所有素材", "", "newest", "all", "", ""]));
  });

  it("changes for every condition that decides the list", () => {
    const base = mod.galleryViewKey(baseParts);
    const variants = [
      { project: "other" }, { active: "收藏" }, { active: "group:样本组" }, { query: "海报" },
      { sortOrder: "name" }, { assetType: "video" }, { stackId: "stack-1" }, { learnFilterKey: "entry:1" },
    ];
    for (const change of variants) {
      assert.notEqual(mod.galleryViewKey({ ...baseParts, ...change }), base, `${JSON.stringify(change)} must change the key`);
    }
  });
});

describe("cardsBelongToView / galleryViewState", () => {
  const all = () => mod.galleryViewKey(baseParts);

  it("cards belong to the view they were loaded for", () => {
    assert.equal(mod.cardsBelongToView(all(), all()), true);
    assert.equal(mod.galleryViewState({ cardsViewKey: all(), requestedViewKey: all(), loadFailed: false }), "live");
  });

  it("a switch that has not returned leaves the old cards in the loading state", () => {
    const favorites = mod.galleryViewKey({ ...baseParts, active: "收藏" });
    assert.equal(mod.cardsBelongToView(all(), favorites), false);
    assert.equal(mod.galleryViewState({ cardsViewKey: all(), requestedViewKey: favorites, loadFailed: false }), "loading");
  });

  it("a failed read leaves the old cards in the failed state, not live", () => {
    const favorites = mod.galleryViewKey({ ...baseParts, active: "收藏" });
    assert.equal(mod.galleryViewState({ cardsViewKey: all(), requestedViewKey: favorites, loadFailed: true }), "failed");
  });

  it("a view that was never committed owns no cards", () => {
    assert.equal(mod.cardsBelongToView("", ""), false);
    assert.equal(mod.galleryViewState({ cardsViewKey: "", requestedViewKey: all(), loadFailed: false }), "loading");
  });

  it("a same-view reload keeps the cards live even while loading", () => {
    // The key only moves with the view's conditions, never with the loading flag.
    assert.equal(mod.galleryViewState({ cardsViewKey: all(), requestedViewKey: all(), loadFailed: false }), "live");
  });

  it("the search text counts: cards loaded for another query are not live", () => {
    const searched = mod.galleryViewKey({ ...baseParts, query: "needle" });
    assert.equal(mod.cardsBelongToView(all(), searched), false);
  });
});

describe("captureMenuTarget", () => {
  const capture = (overrides) => mod.captureMenuTarget({
    project: "default", viewKey: "view-a", selectionRevision: 7, clickedId: "B", clickedKey: "a:B", keys: ["a:B"], ...overrides,
  });

  it("freezes the clicked card, the view and the revision", () => {
    assert.deepEqual(capture({}), {
      project: "default", viewKey: "view-a", selectionRevision: 7, assetId: "B", scope: undefined, keys: ["a:B"],
    });
  });

  it("acts on the whole selection when the clicked card is part of it", () => {
    assert.deepEqual(capture({ clickedId: "B", clickedKey: "a:B", keys: ["a:A", "a:B", "a:C"] }).keys, ["a:A", "a:B", "a:C"]);
  });

  it("acts on the clicked card alone when it is outside the selection", () => {
    assert.deepEqual(capture({ clickedId: "D", clickedKey: "a:D", keys: ["a:A", "a:B"] }).keys, ["a:D"]);
  });

  it("freezes a stack with the view that supplied its cover", () => {
    const scope = { request: { query: "poster" }, coverOf: { s: "B" } };
    const target = capture({ clickedKey: "s:s", keys: ["s:s", "a:D"], scope });
    assert.deepEqual(target.keys, ["s:s", "a:D"]);
    assert.equal(target.assetId, "B");
    assert.deepEqual(target.scope, scope);
  });

  it("copies the selection, so later edits to it cannot move the target", () => {
    const selection = ["a:A", "a:B"];
    const target = capture({ clickedId: "A", clickedKey: "a:A", keys: selection });
    selection.push("a:Z");
    assert.deepEqual(target.keys, ["a:A", "a:B"]);
  });
});

describe("menuTargetStillValid", () => {
  const target = { viewKey: "view-a", selectionRevision: 7 };

  it("holds while the view and the selection are what the menu was opened for", () => {
    assert.equal(mod.menuTargetStillValid(target, { viewKey: "view-a", selectionRevision: 7 }), true);
  });

  it("is void once another card was selected (right-click A, then pick B)", () => {
    assert.equal(mod.menuTargetStillValid(target, { viewKey: "view-a", selectionRevision: 8 }), false);
  });

  it("is void once the view changed", () => {
    assert.equal(mod.menuTargetStillValid(target, { viewKey: "view-b", selectionRevision: 7 }), false);
  });
});

describe("deleteSubject", () => {
  const cards = new Map([
    ["A", { name: "同名稿.jpg" }],
    ["B", { name: "同名稿.jpg" }],
    ["S", { name: "整组稿", stackCount: 4 }],
    ["N", { name: "" }],
  ]);

  it("names the file for one plain card", () => {
    assert.deepEqual(mod.deleteSubject(["A"], cards), { kind: "name", name: "同名稿.jpg" });
  });

  it("counts for several cards", () => {
    assert.deepEqual(mod.deleteSubject(["A", "B"], cards), { kind: "count", count: 2 });
  });

  it("counts every asset a stack card holds, not the card", () => {
    assert.deepEqual(mod.deleteSubject(["S"], cards), { kind: "count", count: 4 });
    assert.deepEqual(mod.deleteSubject(["A", "S"], cards), { kind: "count", count: 5 });
  });

  it("falls back to a count when the card has no name or is not loaded", () => {
    assert.deepEqual(mod.deleteSubject(["N"], cards), { kind: "count", count: 1 });
    assert.deepEqual(mod.deleteSubject(["unloaded"], cards), { kind: "count", count: 1 });
  });
});

describe("expandTargets", () => {
  const members = new Map([
    ["stack-1", ["S1", "S2", "S3"]],
    ["stack-2", ["T1", "T2"]],
  ]);

  it("keeps plain cards as they are", () => {
    assert.deepEqual(mod.expandTargets(["a:A", "a:B"], members).ids, ["A", "B"]);
  });

  it("replaces a stack card by every member the server lists", () => {
    assert.deepEqual(mod.expandTargets(["s:stack-1"], members).ids, ["S1", "S2", "S3"]);
  });

  it("counts plain cards and members together, in selection order", () => {
    const { ids, scope } = mod.expandTargets(["a:A", "s:stack-1", "a:B", "s:stack-2"], members, { request: { scope: "favorite" } });
    assert.deepEqual(scope, { request: { scope: "favorite" }, stackOf: {
      S1: "stack-1", S2: "stack-1", S3: "stack-1", T1: "stack-2", T2: "stack-2",
    } });
    assert.equal(ids.length, 7);
    assert.deepEqual(ids, ["A", "S1", "S2", "S3", "B", "T1", "T2"]);
  });

  it("collapses duplicates, e.g. a cover card that is also a member", () => {
    const target = mod.expandTargets(["a:S1", "a:A", "s:stack-1"], members, { request: {} });
    assert.deepEqual(target.ids, ["S1", "A", "S2", "S3"]);
    assert.deepEqual(target.scope.stackOf, { S2: "stack-1", S3: "stack-1" });
  });

  it("a stack the server lists nothing for adds nothing", () => {
    assert.deepEqual(mod.expandTargets(["a:A", "s:gone"], members).ids, ["A"]);
  });
});
