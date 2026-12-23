// GravityPort interaction-model contract tests: selection unity, keyboard
// edit-surface guarding, prompt draft binding and gallery window geometry.
// The modules ship as TypeScript inside web/gravityport, so they are bundled
// to a temporary ESM module with the project's own tsc before import (same
// approach as gravityport-ui.test.mjs).
import { execFileSync } from "node:child_process";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let modules;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-interaction-"));
  const sources = ["selection.ts", "prompt-edit.ts", "keyboard.ts", "gallery-window.ts", "version-tree.ts", "feature-parity.ts"]
    .map(name => join(uiRoot, "src", name));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    ...sources, "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  modules = {
    selection: await import(join(tempRoot, "selection.js")),
    promptEdit: await import(join(tempRoot, "prompt-edit.js")),
    keyboard: await import(join(tempRoot, "keyboard.js")),
    galleryWindow: await import(join(tempRoot, "gallery-window.js")),
    versionTree: await import(join(tempRoot, "version-tree.js")),
    featureParity: await import(join(tempRoot, "feature-parity.js")),
  };
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("selection unity", () => {
  let logicalSelection, toggleModifierSelection, replaceSelection;
  before(() => { ({ logicalSelection, toggleModifierSelection, replaceSelection } = modules.selection); });

  it("falls back to the inspected asset when no multi-selection exists", () => {
    assert.deepEqual(logicalSelection({ keys: [], focus: "a:a" }), ["a:a"]);
    assert.deepEqual(logicalSelection({ keys: ["a:a", "a:b"], focus: "a:a" }), ["a:a", "a:b"]);
    assert.deepEqual(logicalSelection({ keys: [], focus: "" }), []);
  });

  it("keeps ctrl/cmd selection and inspector focus in the same set", () => {
    // Automatically focused A, then ctrl-click B: the modifier click re-targets the
    // selection onto B and the inspector follows — the logical selection and
    // the highlighted cards can never drift apart.
    let state = toggleModifierSelection([], "a:a", "a:b");
    assert.deepEqual(state.keys, ["a:b"]);
    assert.equal(state.focus, "a:b");
    assert.deepEqual(logicalSelection(state), ["a:b"]);

    // Ctrl-clicking another card accumulates it.
    state = toggleModifierSelection(["a:b"], "a:b", "a:a");
    assert.deepEqual(state.keys, ["a:b", "a:a"]);
    assert.equal(state.focus, "a:a");

    // Ctrl-click B again removes it and moves the inspector to the survivor.
    state = toggleModifierSelection(["a:a", "a:b"], "a:b", "a:b");
    assert.deepEqual(state.keys, ["a:a"]);
    assert.equal(state.focus, "a:a");

    // Removing a non-inspected member keeps the inspector.
    state = toggleModifierSelection(["a:a", "a:b"], "a:a", "a:b");
    assert.deepEqual(state.keys, ["a:a"]);
    assert.equal(state.focus, "a:a");

    // Removing the last member clears the selection entirely.
    state = toggleModifierSelection(["a:a"], "a:a", "a:a");
    assert.deepEqual(state.keys, []);
    assert.equal(state.focus, "");
  });

  it("keeps the inspector inside a replaced (marquee / select-all) set", () => {
    assert.equal(replaceSelection(["a:a", "a:b"], "a:a").focus, "a:a");
    assert.equal(replaceSelection(["a:a", "a:b"], "a:z").focus, "a:a");
    assert.equal(replaceSelection(["a:a", "a:b"], "").focus, "a:a");
    assert.equal(replaceSelection([], "a:a").focus, "");
    assert.equal(replaceSelection([], "").focus, "");
  });
});

describe("explicit focus switch selection unity", () => {
  let focusSelection, logicalSelection;
  before(() => { ({ focusSelection, logicalSelection } = modules.selection); });

  it("collapses a multi-selection onto a focus outside it", () => {
    // Multi-select A/B, then the inspector moves to C (version row, related
    // recommendation, viewer arrow): the batch target becomes the visible C —
    // never the out-of-sight A/B.
    const next = focusSelection(["a:a", "a:b"], "a:c");
    assert.deepEqual(next.keys, []);
    assert.equal(next.focus, "a:c");
    assert.deepEqual(logicalSelection(next), ["a:c"]);
  });

  it("keeps the multi-selection when the focus stays inside it", () => {
    // Right-clicking a member of the selection refocuses the inspector while
    // the whole selection stays the batch target.
    const next = focusSelection(["a:a", "a:b"], "a:b");
    assert.deepEqual(next.keys, ["a:a", "a:b"]);
    assert.equal(next.focus, "a:b");
  });

  it("lands a single focus without inventing a set", () => {
    const next = focusSelection([], "a:d");
    assert.deepEqual(next.keys, []);
    assert.equal(next.focus, "a:d");
    assert.deepEqual(logicalSelection(next), ["a:d"]);
  });
});

describe("stable selection across window replacements", () => {
  let model;
  before(() => { model = modules.selection; });
  const cards = (...ids) => model.indexCards(ids.map(id => ({ id })), false);
  const empty = { keys: [], focus: "" };

  it("keeps stack and asset identities distinct, including ids with colons", () => {
    const card = { id: "x:y", stack: { id: "x:y" } };
    assert.equal(model.keyOfCard(card, false), "s:x:y");
    assert.equal(model.keyOfCard(card, true), "a:x:y");
    assert.deepEqual(model.parseKey(model.assetKey("x:y")), { kind: "asset", id: "x:y" });
    assert.deepEqual(model.parseKey(model.stackKey("x:y")), { kind: "stack", stackId: "x:y" });
    assert.throws(() => model.parseKey("x:y"));
    assert.deepEqual(model.splitSelectionStacks(["a:x", "s:x", "s:x"]), { plainIds: ["x"], stackIds: ["x"] });
  });

  it("drops previously loaded missing keys, including past-window rows, and keeps never-loaded keys", () => {
    const state = { keys: ["a:a", "a:b", "a:d", "a:x", "a:y"], focus: "a:b" };
    const result = model.pruneSelection(state, cards("a", "b", "c", "d"), cards("a", "c"));
    assert.deepEqual(result, { keys: ["a:a", "a:x", "a:y"], focus: "a:a" });
    assert.deepEqual(model.displaySelection(result, cards("a", "c")), { selected: "a", selectedIds: ["a"] });
    assert.equal(model.sameSelection(state, result), false);
  });

  it("a single target must be the loaded, displayed focus, even between renders", () => {
    const index = cards("a", "c");
    for (const keys of [[], ["a:b"]]) {
      assert.deepEqual(model.normalizeSelection({ keys, focus: "a:b" }, index.idByKey, "a:b"), empty);
    }
    const state = { keys: ["a:a"], focus: "a:a" };
    assert.deepEqual(model.normalizeSelection(state, index.idByKey, "a:c"), empty);
    assert.deepEqual(model.operationKeys(state, index, "c", new Set()), []);
    assert.deepEqual(model.operationKeys(state, index, "a", new Set()), ["a:a"]);
    assert.deepEqual(model.operationKeys(state, index, "a", new Set(["a"])), []);
    // The inspector may show the first card with nothing picked: not a target.
    assert.deepEqual(model.operationKeys({ keys: [], focus: "" }, index, "a", new Set()), []);
    assert.deepEqual(model.operationKeys({ keys: [], focus: "a:gone" }, index, "a", new Set()), []);
    assert.deepEqual(model.pruneSelection({ keys: [], focus: "a:b" }, cards("b"), index), empty);
    assert.deepEqual(model.pruneSelection({ keys: ["a:b", "a:z"], focus: "a:b" }, cards("b"), index), empty);
  });

  it("neither rings nor targets a card the app focused by itself", () => {
    const index = cards("a", "b");
    const seated = { keys: [], focus: "a:a" };
    // The inspector and the arrow keys still start from it.
    assert.deepEqual(model.displaySelection(seated, index, "a:a"), { selected: "a", selectedIds: [] });
    assert.deepEqual(model.pickedSelection(seated, "a:a"), empty);
    assert.deepEqual(model.operationKeys(model.pickedSelection(seated, "a:a"), index, "a", new Set()), []);
    // The same card once the user picked it, and a batch that starts with it.
    assert.deepEqual(model.displaySelection(seated, index, ""), { selected: "a", selectedIds: ["a"] });
    assert.equal(model.pickedSelection(seated, ""), seated);
    const batch = { keys: ["a:a", "a:b"], focus: "a:a" };
    assert.deepEqual(model.displaySelection(batch, index, "a:a"), { selected: "a", selectedIds: ["a", "b"] });
    assert.deepEqual(model.operationKeys(model.pickedSelection(batch, "a:a"), index, "a", new Set()), batch.keys);
    // Nothing focused at all is nothing picked.
    assert.deepEqual(model.displaySelection(empty, index, ""), { selected: "", selectedIds: [] });
  });

  it("repairs focus inside a batch and allows a fully off-page batch without a hidden single target", () => {
    const keys = ["a:b", "a:c", "a:d"];
    const state = { keys, focus: "a:a" };
    const index = cards("a", "c");
    assert.deepEqual(model.normalizeSelection(state, index.idByKey, "a:a"), { keys, focus: "a:c" });
    const offPage = model.normalizeSelection(state, cards("a").idByKey, "");
    assert.deepEqual(offPage, { keys, focus: "" });
    assert.deepEqual(model.operationKeys(offPage, cards("a"), "", new Set()), keys);
    const pair = model.toggleModifierSelection(keys, "", "a:b");
    const single = model.toggleModifierSelection(pair.keys, pair.focus, "a:c");
    assert.deepEqual(model.normalizeSelection(single, cards("a").idByKey, single.focus), empty);
  });

  it("follows a changed stack cover without changing keys or expanding a newly folded asset", () => {
    const stack = id => ({ id, stack: { id: "s" } });
    const old = model.indexCards([stack("A"), { id: "B" }, { id: "D" }], false);
    const next = model.indexCards([stack("B"), { id: "A" }, { id: "D" }], false);
    const state = model.selectionFromCards(["A", "B", "D"], "A", old);
    const pruned = model.pruneSelection(state, old, next);
    assert.deepEqual(pruned, { keys: ["s:s", "a:D"], focus: "s:s" });
    assert.deepEqual(model.displaySelection(pruned, next), { selected: "B", selectedIds: ["B", "D"] });
    assert.deepEqual(model.pruneSelection({ keys: [], focus: "a:B" }, old, next), empty);
    assert.deepEqual(model.pruneSelection({ keys: [], focus: "s:s" }, old, cards("A")), empty);
    assert.equal(model.coverHints(pruned.keys, next, new Map([["s", "A"]])).s, "B");
  });

  it("restores a stack by key and never replaces a hidden last member with automatic focus", () => {
    const opts = { fallback: "a", excluded: new Set() };
    const old = cards("b");
    const next = model.indexCards([{ id: "a" }, { id: "new", stack: { id: "s" } }], false);
    const restore = { keys: [], focus: "s:s" };
    assert.deepEqual(model.windowSelection(empty, old, next, { ...opts, restore }), { selection: restore, automatic: false });
    assert.deepEqual(model.windowSelection(empty, old, next, opts), { selection: { keys: [], focus: "a:a" }, automatic: true });
    const pair = { keys: ["a:b", "a:z"], focus: "a:b" };
    assert.deepEqual(model.windowSelection(pair, old, next, opts), { selection: empty, automatic: false });
  });

  it("removes an already selected viewer pin even while its card stays loaded", () => {
    const index = cards("a", "b");
    const held = new Set(["a"]);
    assert.deepEqual(model.pruneSelection({ keys: [], focus: "a:a" }, index, index, held), empty);
    assert.deepEqual(model.pruneSelection({ keys: ["a:a", "a:b", "a:z"], focus: "a:a" }, index, index, held),
      { keys: ["a:b", "a:z"], focus: "a:b" });
  });
  it("keeps the viewer's picture what it was when opened, and never takes a newer selection away", () => {
    const loose = cards("a", "b");
    const merged = model.indexCards([{ id: "a", stack: { id: "s" } }], false);
    const calm = { held: false, busy: false, selection: empty, intent: 1 };
    const own = { id: "a", key: "a:a", intent: 1, byApp: false };
    const back = { key: "a:a", byApp: false };
    const view = (pinned, previous, next, options) => model.viewerPicture("a", pinned, previous, next, { ...calm, ...options });
    // A plain picture that became a stack's cover stays only itself, sync after sync.
    assert.deepEqual(view(null, loose, merged), { pinned: own });
    assert.deepEqual(view(own, merged, merged), { pinned: own });
    assert.deepEqual(view(own, merged, loose), { pinned: null, restore: back });
    // An unchanged card, stack or not, needs no pin; one stack never turns into another.
    assert.deepEqual(view(null, merged, merged), { pinned: null });
    const other = model.indexCards([{ id: "a", stack: { id: "t" } }], false);
    assert.deepEqual(view(null, merged, other), { pinned: { ...own, key: "s:s" } });
    // Held outside the view, then back: focused again unless the user picked something since.
    const batch = { keys: ["a:a", "a:b"], focus: "a:a" };
    assert.deepEqual(view(null, loose, loose, { held: true }), { pinned: own });
    assert.deepEqual(view(null, loose, loose, { held: true, selection: batch }), { pinned: { ...own, intent: -1 } });
    assert.deepEqual(view(own, loose, loose), { pinned: null, restore: back });
    for (const since of [{ selection: { keys: [], focus: "a:b" } }, { busy: true }, { intent: 2 }]) {
      assert.deepEqual(view(own, loose, loose, since), { pinned: own });
    }
    assert.deepEqual(view(own, loose, cards("b")), { pinned: null });
    // Whose picture it was survives the round trip: one the app moved the viewer
    // to comes back as the app's, one the user picked as the user's.
    const seated = { selection: { keys: [], focus: "a:a" }, held: true };
    assert.deepEqual(view(null, loose, loose, { ...seated, implicitFocus: "a:a" }), { pinned: { ...own, byApp: true } });
    assert.deepEqual(view(null, loose, loose, { ...seated, implicitFocus: "" }), { pinned: own });
    assert.deepEqual(view({ ...own, byApp: true }, loose, loose), { pinned: null, restore: { ...back, byApp: true } });
  });

  it("does not blacklist returned select-all rows, but excludes viewer-only pins and duplicate keys", () => {
    assert.deepEqual(model.selectAllKeys(["a:back", "s:s", "s:s", "a:held"], new Set(["held"])), ["a:back", "s:s"]);
  });

  it("keeps surviving entries, re-lands a lone loaded focus and reports unchanged selections", () => {
    const before = cards("a", "b", "c");
    const next = cards("a", "c");
    const state = { keys: ["a:a", "a:b", "a:c"], focus: "a:a" };
    assert.deepEqual(model.pruneSelection(state, before, next), { keys: ["a:a", "a:c"], focus: "a:a" });
    assert.deepEqual(model.pruneSelection({ keys: ["a:a"], focus: "a:gone" }, before, next), { keys: ["a:a"], focus: "a:a" });
    assert.ok(model.sameSelection(state, model.pruneSelection(state, before, before)));
    assert.deepEqual(model.pruneSelection(empty, before, next), empty);
  });
});

describe("keyboard edit-surface guard", () => {
  let isEditableTarget;
  before(() => { ({ isEditableTarget } = modules.keyboard); });

  // The module resolves HTMLElement from the global scope at call time, so a
  // minimal DOM stand-in is enough to exercise both branches.
  class FakeElement {
    constructor({ editable = false, matches = null } = {}) {
      this.isContentEditable = editable;
      this.closest = () => matches;
    }
  }
  const withGlobalHTMLElement = (run) => {
    const previous = globalThis.HTMLElement;
    globalThis.HTMLElement = FakeElement;
    try { return run(); } finally {
      if (previous === undefined) delete globalThis.HTMLElement;
      else globalThis.HTMLElement = previous;
    }
  };

  it("treats inputs, textareas, selects and contenteditables as editable", () => {
    withGlobalHTMLElement(() => {
      assert.equal(isEditableTarget(new FakeElement({ matches: {} })), true, "input via closest");
      assert.equal(isEditableTarget(new FakeElement({ editable: true })), true, "contenteditable");
    });
  });

  it("leaves plain grid surfaces to the gallery shortcuts", () => {
    withGlobalHTMLElement(() => {
      assert.equal(isEditableTarget(new FakeElement()), false);
      assert.equal(isEditableTarget({}), false);
      assert.equal(isEditableTarget(null), false);
    });
  });
});

describe("prompt draft binding", () => {
  let promptEditorActive, resolvePromptSaveTarget;
  before(() => { ({ promptEditorActive, resolvePromptSaveTarget } = modules.promptEdit); });

  const assets = [
    { id: "a", project_id: "default", prompt: "alpha" },
    { id: "b", project_id: "default", prompt: "beta" },
    { id: "c", project_id: "other", prompt: "gamma" },
  ];

  it("is only active while the bound project+asset is on screen", () => {
    const edit = { project: "default", assetId: "a" };
    assert.equal(promptEditorActive(edit, "default", "a"), true);
    assert.equal(promptEditorActive(edit, "default", "b"), false, "asset switched");
    assert.equal(promptEditorActive(edit, "other", "a"), false, "project switched");
    assert.equal(promptEditorActive(edit, "default", undefined), false);
    assert.equal(promptEditorActive(null, "default", "a"), false);
  });

  it("resolves the save target to the bound asset and nothing else", () => {
    assert.equal(resolvePromptSaveTarget({ project: "default", assetId: "b" }, assets), assets[1]);
    assert.equal(resolvePromptSaveTarget({ project: "other", assetId: "c" }, assets), assets[2]);
    assert.equal(resolvePromptSaveTarget({ project: "default", assetId: "missing" }, assets), null);
    assert.equal(resolvePromptSaveTarget({ project: "other", assetId: "a" }, assets), null, "cross-project id must never match");
    assert.equal(resolvePromptSaveTarget(null, assets), null);
  });
});

describe("gallery window geometry", () => {
  let buildGalleryRowModel, rowsIntersecting, locateGalleryWindow, gallerySpacerHeights, galleryModelSignature;
  before(() => { ({ buildGalleryRowModel, rowsIntersecting, locateGalleryWindow, gallerySpacerHeights, galleryModelSignature } = modules.galleryWindow); });

  it("sizes rows by the tallest ratio and accumulates offsets with the gap", () => {
    const model = buildGalleryRowModel([1, 1, 1, 1, 1, 1], 2, 100, 10);
    assert.deepEqual(model.rowHeight, [100, 100, 100]);
    assert.deepEqual(model.rowOffset, [0, 110, 220, 330]);
    assert.equal(model.totalHeight, 320);
    const mixed = buildGalleryRowModel([2, 1], 2, 100, 0);
    assert.deepEqual(mixed.rowHeight, [200]);
    assert.equal(mixed.totalHeight, 200);
  });

  it("finds the rows intersecting a viewport range", () => {
    const model = buildGalleryRowModel([1, 1, 1, 1], 1, 100, 10);
    assert.deepEqual(rowsIntersecting(model, 0, 100), { startRow: 0, endRow: 0 });
    assert.deepEqual(rowsIntersecting(model, 110, 220), { startRow: 1, endRow: 1 });
    assert.deepEqual(rowsIntersecting(model, 50, 250), { startRow: 0, endRow: 2 });
    assert.deepEqual(rowsIntersecting(model, 400, 2000), { startRow: 3, endRow: 3 }, "clamps past the end");
    assert.equal(rowsIntersecting(buildGalleryRowModel([], 2, 100, 0), 0, 500), null, "empty grid has no rows");
  });

  it("keeps the viewport rows mounted and caps the window budget", () => {
    const model = buildGalleryRowModel(Array.from({ length: 100 }, () => 1), 1, 100, 0);
    const viewport = { scrollTop: 5000, height: 100 };
    const wide = locateGalleryWindow(model, viewport.scrollTop, viewport.height, 1200, 1000);
    assert.ok(wide.startRow <= 50 && wide.endRow >= 50, "viewport row 50 stays mounted");
    assert.ok(wide.endRow - wide.startRow + 1 <= 62, "warm zone stays bounded");
    const tight = locateGalleryWindow(model, viewport.scrollTop, viewport.height, 1200, 6);
    assert.equal(tight.endRow - tight.startRow + 1, 6, "budget clamps the window");
    assert.ok(tight.startRow <= 50 && tight.endRow >= 50, "clamping keeps the viewport");
  });

  it("reconstructs the full scroll extent from spacers plus the window", () => {
    const model = buildGalleryRowModel(Array.from({ length: 40 }, () => 1), 2, 100, 8);
    const window = locateGalleryWindow(model, 400, 200, 300, 1000);
    const spacers = gallerySpacerHeights(model, window.startRow, window.endRow);
    const windowContent = model.rowHeight
      .slice(window.startRow, window.endRow + 1)
      .reduce((sum, height) => sum + height, 0)
      + (window.endRow - window.startRow) * model.gap;
    const extent = spacers.top + model.gap + windowContent + model.gap + spacers.bottom;
    assert.equal(extent, model.totalHeight);
    assert.deepEqual(gallerySpacerHeights(model, 0, model.rowHeight.length - 1), { top: 0, bottom: 0 });
  });

  it("cache signature reacts to reorder and ratio changes a plain sum would miss", () => {
    const signatureOf = (ratios, columns = 5, colWidth = 200) => galleryModelSignature(ratios, columns, colWidth);
    const base = [1, 2, 0.5, 1.5];
    assert.equal(signatureOf([...base]), signatureOf([...base]), "identical ratios keep the cache");
    // Same multiset, swapped order: a plain sum sees no difference, the
    // positional checksum must.
    assert.notEqual(signatureOf(base), signatureOf([2, 1, 0.5, 1.5]), "swap changes the signature");
    assert.notEqual(signatureOf(base), signatureOf([0.5, 2, 1, 1.5]), "rotation changes the signature");
    // A single ratio change with an equal total (above the 1/1000 rounding).
    assert.notEqual(signatureOf([1, 1, 1, 1]), signatureOf([1, 1, 1, 1.02]));
    // Column count and column width are part of the key.
    assert.notEqual(signatureOf(base, 5), signatureOf(base, 4));
    assert.notEqual(signatureOf(base, 5, 200), signatureOf(base, 5, 210));
  });

  it("keeps [3,1,2,1] and [2,3,1,1] apart — the pair the weighted checksum folded into one number", () => {
    // Σ(i+1)·r = 15000 for BOTH rows, so the old positional checksum served
    // the second layout's cache hit from the first one's row model.
    const left = [3, 1, 2, 1];
    const right = [2, 3, 1, 1];
    assert.notEqual(
      galleryModelSignature(left, 2, 200),
      galleryModelSignature(right, 2, 200),
      "a cache hit across these two arrays silently served the wrong row heights",
    );
    // With the key distinct, the rebuild must produce the real geometry of
    // each layout: in two columns the tall card leads row 0 either way, but
    // the trailing pair differs — so do the row heights and scroll extent.
    const modelLeft = buildGalleryRowModel(left, 2, 200, 4);
    const modelRight = buildGalleryRowModel(right, 2, 200, 4);
    assert.deepEqual(modelLeft.rowHeight, [600, 400]);
    assert.deepEqual(modelRight.rowHeight, [600, 200]);
    assert.deepEqual(modelLeft.rowOffset, [0, 604, 1008]);
    assert.deepEqual(modelRight.rowOffset, [0, 604, 808]);
    assert.notEqual(modelLeft.totalHeight, modelRight.totalHeight);
    // ...and the spacers of the same window follow the rebuilt model.
    const spacersLeft = gallerySpacerHeights(modelLeft, 0, 0);
    const spacersRight = gallerySpacerHeights(modelRight, 0, 0);
    assert.deepEqual(spacersLeft, { top: 0, bottom: 400 });
    assert.deepEqual(spacersRight, { top: 0, bottom: 200 });
  });
});

describe("production masonry geometry", () => {
  it("preserves every source ratio and places into the shortest column", () => {
    const { buildMasonryModel } = modules.galleryWindow;
    const model = buildMasonryModel([2, 0.5, 1, 0.8, 3], 2, 100, 4);
    assert.deepEqual(model.placements.map(item => item.column), [0, 1, 1, 1, 0]);
    assert.deepEqual(model.placements.map(item => item.height), [200, 50, 100, 80, 300]);
    assert.deepEqual(model.placements.map(item => item.top), [0, 0, 54, 158, 204]);
    assert.equal(model.totalHeight, 504);
  });

  it("has no overlap or unfilled gap inside each column", () => {
    const { buildMasonryModel } = modules.galleryWindow;
    const model = buildMasonryModel([1.8, 0.5, 1, 2.3, 0.6, 0.75, 1.5, 0.4, 1.9], 3, 240, 5);
    for (let column = 0; column < 3; column++) {
      const cards = model.placements.filter(item => item.column === column);
      for (let i = 1; i < cards.length; i++)
        assert.ok(Math.abs(cards[i].top - cards[i - 1].top - cards[i - 1].height - 5) < 0.001);
    }
  });

  it("retains viewport cards in bounded 4249-item virtual windows", () => {
    const { buildMasonryModel, locateMasonryWindow } = modules.galleryWindow;
    const model = buildMasonryModel(Array.from({ length: 4249 }, (_, i) => 0.5 + (i % 7) / 3), 5, 200, 4);
    for (const scroll of [0, 1500, 12000, model.totalHeight - 900]) {
      const ids = locateMasonryWindow(model, scroll, 900, 1200, 380);
      assert.ok(ids.length > 0 && ids.length <= 380);
      const visible = model.placements.flatMap((p, i) => p.top < scroll + 900 && p.top + p.height > scroll ? [i] : []);
      for (const id of visible) assert.ok(ids.includes(id), `missing visible card ${id}`);
    }
  });
});

describe("generation relationship tree parity", () => {
  it("orders proven relationships by depth without treating context as ancestry", () => {
    const events = [{ id: "child" }, { id: "root" }, { id: "sibling" }];
    const rows = modules.versionTree.generationTreeRows({
      events, context_events: [{ id: "candidate" }],
      relations: [
        { parent_generation_id: "root", child_generation_id: "child", relation_type: "edited_from" },
        { parent_generation_id: "root", child_generation_id: "sibling", relation_type: "derived_from" },
      ],
    });
    assert.deepEqual(rows.map(row => [row.event.id, row.depth]), [["root", 0], ["child", 1], ["sibling", 1]]);
    assert.equal(rows[1].relationTypes[0], "edited_from");
    assert.ok(!rows.some(row => row.event.id === "candidate"));
  });

  it("bounds cyclic data and shows multi-parent events only once", () => {
    const events = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const rows = modules.versionTree.generationTreeRows({ events, relations: [
      { parent_generation_id: "a", child_generation_id: "b" },
      { parent_generation_id: "b", child_generation_id: "a" },
      { parent_generation_id: "c", child_generation_id: "b" },
    ] });
    assert.deepEqual(new Set(rows.map(row => row.event.id)), new Set(["a", "b", "c"]));
    assert.equal(rows.length, 3);
  });
});

// Task 148: the expanded version view resolves every generation id into a
// thumbnail row (no gen- id may reach the screen), with rounds taken from the
// validated conversation-round rows only.
describe("generation display resolution", () => {
  let generationDisplay, relatedChoices;
  before(() => { ({ generationDisplay, relatedChoices } = modules.versionTree); });

  // One 4-turn conversation. Turn 3 belongs to the inspected asset and its
  // stored turn_synced_at matches the snapshot; turn 4 carries a stale
  // turn_synced_at, so its row must not show a turn.
  const asset = (id, extras = {}) => ({ id, name: `${id}.png`, thumbnail_url: `/thumb/${id}`, deleted_at: null, ...extras });
  const assets = {
    one: asset("asset-1"),
    two: asset("asset-2"),
    three: asset("asset-3"),
    four: asset("asset-4", { deleted_at: "2026-10-15T08:00:00.000Z" }),
    gone: asset("asset-gone"),
  };
  const event = (id, outputAssetId, turnIndex, createdAt, syncedAt = "snapshot-1") => ({
    id, output_asset_id: outputAssetId, provider: "chatgpt", conversation_id: "conv-1",
    turn_index: turnIndex, turn_synced_at: syncedAt, created_at: createdAt,
    effective_prompt: `prompt for ${outputAssetId}`, user_prompt: "",
  });
  const history = {
    events: [event("gen-3", "asset-3", 3, "2026-10-15T10:01:00Z")],
    context_events: [
      event("gen-1", "asset-1", 1, "2026-10-15T08:00:00Z"),
      event("gen-2", "asset-2", 2, "2026-10-15T09:31:00Z"),
      event("gen-4", "asset-4", 4, "2026-10-15T10:29:00Z", "stale-snapshot"),
      event("gen-5", "asset-nothing", 5, "2026-10-15T10:05:00Z"), // no output asset anywhere
    ],
    output_assets: [assets.one, assets.two, assets.three, assets.four, assets.gone],
    conversations: [{ provider: "chatgpt", conversation_id: "conv-1", turn_count: 4, synced_at: "snapshot-1" }],
    context_truncated: false,
  };
  const current = assets.three; // the inspected asset

  const assertNoGenerationId = (value) => {
    assert.ok(!JSON.stringify(value).includes("gen-"), `generation id leaked: ${JSON.stringify(value).slice(0, 200)}`);
  };

  it("resolves events, context events and unknown ids", () => {
    const self = generationDisplay(history, "gen-3", current);
    assert.equal(self.known, true);
    assert.equal(self.asset, current);
    assert.equal(self.prompt, "prompt for asset-3");
    assert.equal(self.turnIndex, 3);
    assert.equal(self.isCurrent, true);
    assertNoGenerationId(self);

    const context = generationDisplay(history, "gen-2", current);
    assert.equal(context.known, true);
    assert.equal(context.asset, assets.two);
    assert.equal(context.turnIndex, 2);
    assert.equal(context.isCurrent, false);
    assertNoGenerationId(context);

    const missing = generationDisplay(history, "gen-404", current);
    assert.deepEqual(missing, { known: false, asset: null, prompt: "", turnIndex: null, isCurrent: false });
    assertNoGenerationId(missing);
  });

  it("falls back to the passed current asset when output_assets omits it", () => {
    // Production shape (144): the inspector passes the live asset, so the row
    // still resolves. The conversation rows cannot validate without the
    // record's asset entry, so the turn drops — 宁可不显示.
    const incomplete = { ...history, output_assets: [assets.one, assets.two] };
    const display = generationDisplay(incomplete, "gen-3", current);
    assert.equal(display.known, true);
    assert.equal(display.asset, current);
    assert.equal(display.turnIndex, null, "no validated conversation rows without the asset entry");
    assert.equal(display.isCurrent, true);
    assertNoGenerationId(display);
  });

  it("marks a record without an output asset as unknown but keeps its prompt", () => {
    const display = generationDisplay(history, "gen-5", current);
    assert.equal(display.known, false);
    assert.equal(display.asset, null);
    assert.equal(display.prompt, "prompt for asset-nothing");
    assert.equal(display.turnIndex, null);
    assert.equal(display.isCurrent, false);
    assertNoGenerationId(display);
  });

  it("never trusts event.turn_index — the validated conversation rows decide", () => {
    // Same conversation, but the stored turn index cannot be reconciled with
    // the snapshot (stale turn_synced_at): the row drops the turn entirely.
    assert.equal(generationDisplay(history, "gen-4", current).turnIndex, null);
    // A plain (non-conversation) history has no validated rows at all.
    const plain = { events: [event("gen-9", "asset-9", 2, "2026-10-15T10:00:00Z")], output_assets: [asset("asset-9")] };
    const display = generationDisplay(plain, "gen-9", current);
    assert.equal(display.known, true);
    assert.equal(display.turnIndex, null);
  });

  it("handles a missing history or empty id without throwing", () => {
    assert.deepEqual(generationDisplay(null, "gen-3", current), { known: false, asset: null, prompt: "", turnIndex: null, isCurrent: false });
    assert.deepEqual(generationDisplay(history, "", current), { known: false, asset: null, prompt: "", turnIndex: null, isCurrent: false });
  });

  it("relatedChoices drops the anchor, duplicates, asset-less, current and trashed records", () => {
    const duplicated = {
      ...history,
      context_events: [...history.context_events, history.events[0]], // gen-3 twice
    };
    // Rows are asset-keyed: the anchor record AND the whole current asset stay
    // out, so the picker can never offer the inspected image itself.
    const choices = relatedChoices(duplicated, "gen-3", current);
    assert.deepEqual(choices.map(choice => choice.asset.id), ["asset-1", "asset-2"],
      "anchor/current gone, duplicate gone, asset-less gen-5 gone, trashed gen-4 gone; turns ascending");
    assert.deepEqual(choices.map(choice => choice.turnIndex), [1, 2]);
    for (const choice of choices) {
      assert.equal(choice.asset.deleted_at, null);
      assertNoGenerationId(choice);
    }
  });

  it("relatedChoices orders unvalidated records after turned ones, by time", () => {
    // gen-1 keeps a stale snapshot (no validated turn), gen-2 keeps turn 2:
    // the turned row leads even though gen-1 is older.
    const mixed = {
      ...history,
      context_events: [
        event("gen-1", "asset-1", 1, "2026-10-15T08:00:00Z", "stale-snapshot"),
        event("gen-2", "asset-2", 2, "2026-10-15T09:31:00Z"),
      ],
    };
    const choices = relatedChoices(mixed, "gen-3", current);
    assert.deepEqual(choices.map(choice => choice.asset.id), ["asset-2", "asset-1"]);
    assert.deepEqual(choices.map(choice => choice.turnIndex), [2, null]);
    assertNoGenerationId(choices);
  });

  it("relatedChoices tolerates missing history and an anchor that covers everything", () => {
    assert.deepEqual(relatedChoices(null, "", current), []);
    assert.deepEqual(relatedChoices(history, "gen-1", current).map(choice => choice.asset.id), ["asset-2"],
      "the current asset never comes back, whatever the anchor is");
    assert.deepEqual(relatedChoices(history, "gen-1", current).map(choice => choice.turnIndex), [2]);
  });
});

describe("legacy feature parity helpers", () => {
  it("preserves Unicode, spaces and punctuation in group manifest names", () => {
    const { groupExportFilename } = modules.featureParity;
    assert.equal(groupExportFilename("中文 分组・🎵-1.2"), "gravityport-group-中文 分组・🎵-1.2.json");
    assert.equal(groupExportFilename('A<>:"/\\|?*\u0000\u001fB'), "gravityport-group-AB.json");
    assert.equal(groupExportFilename("/"), "gravityport-group-group.json");
  });

  it("fits the whole manifest filename in 255 UTF-8 bytes without splitting a grapheme", () => {
    const { groupExportFilename } = modules.featureParity;
    const longName = groupExportFilename("图".repeat(80));
    assert.ok(Buffer.byteLength(longName) <= 255, String(Buffer.byteLength(longName)));
    assert.equal(longName, `gravityport-group-${"图".repeat(77)}.json`);
    const full = groupExportFilename("图".repeat(76) + "🎵尾");
    assert.equal(Buffer.byteLength(full), 255);
    assert.equal(full, `gravityport-group-${"图".repeat(76)}🎵.json`);
    assert.equal(groupExportFilename("图".repeat(75) + "👩‍🎨"), `gravityport-group-${"图".repeat(75)}.json`);
  });

  it("group export removes local paths and media URLs without rewriting authored text", () => {
    const input = {
      id: "asset-1", prompt: "/Users/this-is-user-authored-text",
      image_path: "/Users/test/private.png", image_url: "/library/default/images/private.png",
      business_fields: { note: "https://example.com/keep-as-text", cowart_project_dir: "/Users/me/secret" },
      source: { path: "/Users/me/private", prompt_file: "/Users/me/prompt.txt", user_message: "Keep this" },
      references: [{ attachment_url: "/library/default/attachments/private", rights: { attribution: "Artist" } }],
    };
    const exported = modules.featureParity.sanitizeAssetForExport(input);
    assert.deepEqual(exported, {
      id: "asset-1", prompt: input.prompt,
      business_fields: { note: "https://example.com/keep-as-text" },
      source: { user_message: "Keep this" },
      references: [{ rights: { attribution: "Artist" } }],
    });
    assert.equal(input.image_path, "/Users/test/private.png", "must not mutate the input");
  });

});
