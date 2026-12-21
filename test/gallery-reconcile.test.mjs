// gallery-reconcile.test.mjs — unit tests for the pure reconcile logic
// (review 2-6 B): code-point ordering (against the real server's ORDER BY for
// tricky names), list merge, viewer stepping and focus fallback.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let reconcile;
let api;
let tempRoot;

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gallery-reconcile-"));
  const outDir = join(tempRoot, "out");
  await mkdir(outDir, { recursive: true });
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(uiRoot, "src", "gallery-reconcile.ts"),
    join(uiRoot, "src", "mosa-api.ts"),
    "--outDir", outDir,
    "--rootDir", join(uiRoot, "src"),
    "--module", "commonjs",
    "--moduleResolution", "node",
    "--target", "es2022",
    "--esModuleInterop",
    "--skipLibCheck",
  ], { stdio: "pipe" });
  reconcile = await import(join(outDir, "gallery-reconcile.js"));
  api = await import(join(outDir, "mosa-api.js"));
});

after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

const card = (id, { createdAt = id, sortName = id, searchScore = null, stack = null, stackPosition } = {}) => ({
  id,
  created_at: createdAt,
  name: id,
  child_asset_ids: [],
  favorite: false,
  ...(stack ? { stack } : {}),
  ...(stackPosition != null ? { stack_position: stackPosition } : {}),
  node_sort: { createdAt, sortName, searchScore },
});

describe("compareCodePointStrings", () => {
  it("orders astral characters like SQLite's UTF-8 byte order, not UTF-16", () => {
    // U+E000 (private use) must sort BEFORE U+10000 (astral): JS `<` on
    // surrogates gets this wrong.
    assert.ok(reconcile.compareCodePointStrings("\uE000", "\u{10000}") < 0);
    assert.ok("\uE000" < "\u{10000}" === false); // the JS pitfall itself
    assert.ok(reconcile.compareCodePointStrings("😀", "😆") < 0);
    assert.equal(reconcile.compareCodePointStrings("a", "a"), 0);
    assert.ok(reconcile.compareCodePointStrings("ab", "b") < 0);
  });
});

describe("compareGalleryNodes", () => {
  it("matches the real server's name order on Chinese, emoji and case", async () => {
    const { createSqliteAssetStore } = await import(join(repositoryRoot, "lib", "sqlite-asset-store.mjs"));
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const root = mkdtempSync(join(tmpdir(), "mosa-reconcile-server-"));
    const store = createSqliteAssetStore({ projectRoot: root, managerDir: root, libraryDir: root });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const names = ["zebra", "Apple", "中村", "中华", "😀 emoji", "\uE000 private", "apple", "画像", "zzz"];
    const byName = {};
    for (const name of names) {
      const file = join(root, `img-${Math.random().toString(36).slice(2)}.png`);
      writeFileSync(file, png);
      const asset = await store.createAsset({ projectId: "default", imagePath: file, theme: name });
      byName[asset.id] = name;
    }
    const serverRows = (await store.listAssetPage({ projectId: "default", sort: "name", limit: 0 })).assets
      .map(asset => ({ id: asset.id, name: byName[asset.id] }));
    const serverOrder = serverRows.map(row => row.name);
    // The server's node_sort carries the same key its ORDER BY uses:
    // assets.sort_name = assetSortName = lowercased theme (mosa_sort_name).
    // Equal keys break ties by id, so the client sort uses the rows' real ids.
    const clientOrder = [...serverRows].sort((a, b) => reconcile.compareGalleryNodes(
      card(a.id, { sortName: a.name.toLocaleLowerCase() }),
      card(b.id, { sortName: b.name.toLocaleLowerCase() }),
      { sort: "name", stackView: false },
    )).map(row => row.name);
    store.close();
    assert.deepEqual(clientOrder, serverOrder);
  });

  it("sorts newest/oldest by createdAt then id, and manual stacks by position", () => {
    const a = card("a", { createdAt: "2026-01-01T00:00:01Z" });
    const b = card("b", { createdAt: "2026-01-01T00:00:01Z" });
    const c = card("c", { createdAt: "2026-01-01T00:00:02Z" });
    const newest = [a, b, c].sort((x, y) => reconcile.compareGalleryNodes(x, y, { sort: "newest", stackView: false }));
    assert.deepEqual(newest.map(item => item.id), ["c", "b", "a"]);
    const oldest = [a, b, c].sort((x, y) => reconcile.compareGalleryNodes(x, y, { sort: "oldest", stackView: false }));
    assert.deepEqual(oldest.map(item => item.id), ["a", "b", "c"]);
    const s1 = card("s1", { stackPosition: 1 });
    const s0 = card("s0", { stackPosition: 0 });
    const manual = [s1, s0].sort((x, y) => reconcile.compareGalleryNodes(x, y, { sort: "manual", stackView: true }));
    assert.deepEqual(manual.map(item => item.id), ["s0", "s1"]);
  });

  it("ranks search scores before the secondary key, like the server's ORDER BY", () => {
    const high = card("low-key", { createdAt: "2026-01-01T00:00:01Z", searchScore: 10 });
    const low = card("high-key", { createdAt: "2026-01-01T00:00:09Z", searchScore: 1 });
    const ranked = [low, high].sort((x, y) => reconcile.compareGalleryNodes(x, y, { sort: "newest", stackView: false }));
    assert.deepEqual(ranked.map(item => item.id), ["low-key", "high-key"]);
  });
});

describe("reconcileGalleryList", () => {
  const response = (rows, extra = {}) => ({
    rows, rowByAssetId: Object.fromEntries(rows.map(row => [row.id, row.id])),
    afterCursorRowIds: [], total: null, stack: null, ...extra,
  });

  it("inserts new cards at their comparator position without touching the rest", () => {
    const list = [card("a", { createdAt: "T3" }), card("b", { createdAt: "T2" })];
    const fresh = card("c", { createdAt: "T2.5" });
    const result = reconcile.reconcileGalleryList(list, response([fresh]), {
      requestedIds: ["c"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards.map(item => item.id), ["a", "c", "b"]);
    assert.deepEqual(result.removedIds, []);
  });

  it("removes requested ids and never leaves a duplicate", () => {
    const list = [card("a", { createdAt: "T3" }), card("b", { createdAt: "T2" }), card("c", { createdAt: "T1" })];
    const updatedB = card("b", { createdAt: "T2", sortName: "b2" });
    const result = reconcile.reconcileGalleryList(list, response([updatedB]), {
      requestedIds: ["b"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards.map(item => item.id), ["a", "b", "c"]);
    // b was replaced by its fresh row: no card net-left the window.
    assert.deepEqual(result.removedIds, []);
    assert.equal(result.cards.filter(item => item.id === "b").length, 1);
    assert.equal(result.cards[1].node_sort.sortName, "b2");
  });

  it("drops rows after the loaded window's boundary cursor", () => {
    const list = [card("a", { createdAt: "T3" }), card("b", { createdAt: "T2" })];
    const beyond = card("z", { createdAt: "T0" });
    const result = reconcile.reconcileGalleryList(list, response([beyond], { afterCursorRowIds: ["z"] }), {
      requestedIds: ["z"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards.map(item => item.id), ["a", "b"]);
    // z was never in the window; nothing to remove.
    assert.deepEqual(result.removedIds, []);
  });

  it("removes cards whose requested id has no row anymore", () => {
    const list = [card("a", { createdAt: "T3" }), card("b", { createdAt: "T2" })];
    const result = reconcile.reconcileGalleryList(list, response([]), {
      requestedIds: ["b"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards.map(item => item.id), ["a"]);
    assert.deepEqual(result.removedIds, ["b"]);
  });

  it("replaces a stack's old cover card and reports the follow mapping", () => {
    const oldCover = card("cover1", { createdAt: "T3", stack: { id: "st1", count: 2, name: "S" } });
    const plain = card("p", { createdAt: "T2" });
    const newCover = card("cover2", { createdAt: "T3", stack: { id: "st1", count: 2, name: "S" } });
    const result = reconcile.reconcileGalleryList([oldCover, plain], response([newCover]), {
      requestedIds: ["cover1"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards.map(item => item.id), ["cover2", "p"]);
    assert.deepEqual(result.replacedStackCards, { cover1: "cover2" });
  });

  it("A2 review-2 H4: a new cover past the loaded window is a selection follow, not a viewer follow", () => {
    const oldCover = card("cover1", { createdAt: "T3", stack: { id: "st1", count: 2, name: "S" } });
    const plain = card("p", { createdAt: "T2" });
    const newCover = card("cover2", { createdAt: "T0", stack: { id: "st1", count: 2, name: "S" } });
    const result = reconcile.reconcileGalleryList([oldCover, plain], response([newCover], { afterCursorRowIds: ["cover2"] }), {
      requestedIds: ["cover1", "cover2"], affectedStackIds: ["st1"], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards.map(item => item.id), ["p"]);
    assert.deepEqual(result.replacedStackCards, {});
    assert.deepEqual(result.selectionFollow, { cover1: "cover2" });
  });

  it("A2 review-2 H4: inside a stack view no card follows another", () => {
    const a = card("a", { createdAt: "T3", stack: { id: "st1", count: 3, name: "S" } });
    const b = card("b", { createdAt: "T2", stack: { id: "st1", count: 3, name: "S" } });
    const result = reconcile.reconcileGalleryList([a], response([b]), {
      requestedIds: ["a", "b"], affectedStackIds: [], sort: "newest", stackView: true,
    });
    assert.deepEqual(result.replacedStackCards, {});
    assert.deepEqual(result.selectionFollow, {});
  });

  it("drops cards of stacks that appear in the response but were not requested", () => {
    const staleCover = card("cover1", { createdAt: "T3", stack: { id: "st1", count: 2, name: "S" } });
    const newCover = card("cover2", { createdAt: "T3", stack: { id: "st1", count: 2, name: "S" } });
    const result = reconcile.reconcileGalleryList([staleCover], response([newCover]), {
      requestedIds: ["member9"], // the member was requested, not the cover
      affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards.map(item => item.id), ["cover2"]);
    assert.deepEqual(result.replacedStackCards, { cover1: "cover2" });
  });

  it("keeps a pinned card without a fresh row in place, merges one with a row", () => {
    const pinned = card("p", { createdAt: "T2" });
    const other = card("a", { createdAt: "T3" });
    const tail = card("z", { createdAt: "T1" });
    // Rowless: stays exactly where it is.
    const kept = reconcile.reconcileGalleryList([other, pinned, tail], response([]), {
      requestedIds: ["p"], affectedStackIds: [], sort: "newest", stackView: false, pinnedIds: ["p"],
    });
    assert.deepEqual(kept.cards.map(item => item.id), ["a", "p", "z"]);
    assert.deepEqual(kept.removedIds, []);
    // With a fresh row it merges through the normal path (data refreshed).
    const fresh = card("p", { createdAt: "T2", sortName: "p-new" });
    const merged = reconcile.reconcileGalleryList([other, pinned], response([fresh]), {
      requestedIds: ["p"], affectedStackIds: [], sort: "newest", stackView: false, pinnedIds: ["p"],
    });
    assert.deepEqual(merged.cards.map(item => item.id), ["a", "p"]);
    assert.equal(merged.cards[1].node_sort.sortName, "p-new");
  });

  it("preserves detail-only fields from the previous card via mergeGalleryRow", () => {
    const previous = { ...card("a", { createdAt: "T2" }), child_asset_ids: ["child1"] };
    const row = card("a", { createdAt: "T2" });
    const result = reconcile.reconcileGalleryList([previous], response([row]), {
      requestedIds: ["a"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(result.cards[0].child_asset_ids, ["child1"]);
    assert.equal(api.mergeGalleryRow(undefined, row), row); // no previous → row wins
  });

  it("lets the row's stack annotation win: a moved-out cover loses its badge", () => {
    // The oracle scenario: a row without an annotation means the asset is no
    // longer a stack node in this view — keeping the old badge would turn the
    // card into a ghost that the next stack merge wrongly removes.
    const nodePrevious = { ...card("cover", { createdAt: "T2" }), stack: { id: "st9", count: 3, name: "X" } };
    const looseRow = card("cover", { createdAt: "T2" });
    const movedOut = reconcile.reconcileGalleryList([nodePrevious], response([looseRow]), {
      requestedIds: ["cover"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.equal(movedOut.cards[0].stack, undefined);
    // A fresh node row over a plain card keeps (carries) its own annotation.
    const plainPrevious = { ...card("cover", { createdAt: "T2" }) };
    const nodeRow = card("cover", { createdAt: "T2", stack: { id: "st1", count: 2, name: "S" } });
    const becameNode = reconcile.reconcileGalleryList([plainPrevious], response([nodeRow]), {
      requestedIds: ["cover"], affectedStackIds: [], sort: "newest", stackView: false,
    });
    assert.deepEqual(becameNode.cards[0].stack, { id: "st1", count: 2, name: "S" });
  });
});

describe("viewerAfterReconcile", () => {
  it("stays when the viewed card is still listed or already pinned", () => {
    assert.deepEqual(reconcile.viewerAfterReconcile({
      previousIds: ["a", "b"], nextIds: ["a", "b"], viewedId: "b", goneIds: [], pinned: [],
    }), { action: "stay" });
    assert.deepEqual(reconcile.viewerAfterReconcile({
      previousIds: ["a", "b"], nextIds: ["a"], viewedId: "b", goneIds: [], pinned: ["b"],
    }), { action: "stay" });
  });

  it("moves to the position's current card when the viewed one left the library, closes on empty", () => {
    // Deleted from the middle: the next card slides into the slot.
    assert.deepEqual(reconcile.viewerAfterReconcile({
      previousIds: ["a", "b", "c"], nextIds: ["a", "c"], viewedId: "b", goneIds: ["b"], pinned: [],
    }), { action: "move", id: "c" });
    // Deleted last: the previous card.
    assert.deepEqual(reconcile.viewerAfterReconcile({
      previousIds: ["a", "b", "c"], nextIds: ["a", "b"], viewedId: "c", goneIds: ["c"], pinned: [],
    }), { action: "move", id: "b" });
    // Empty list closes the viewer.
    assert.deepEqual(reconcile.viewerAfterReconcile({
      previousIds: ["b"], nextIds: [], viewedId: "b", goneIds: ["b"], pinned: [],
    }), { action: "close" });
  });

  it("pins a card that only left the current view (never treats it as deleted)", () => {
    assert.deepEqual(reconcile.viewerAfterReconcile({
      previousIds: ["a", "b"], nextIds: ["a"], viewedId: "b", goneIds: [], pinned: [],
    }), { action: "stay", pin: true });
  });
});

describe("focusAfterRemoval", () => {
  it("falls to the slot's current card, then the previous, then empty", () => {
    assert.equal(reconcile.focusAfterRemoval(["a", "b", "c"], ["a", "c"], "b"), "c");
    assert.equal(reconcile.focusAfterRemoval(["a", "b", "c"], ["a", "b"], "c"), "b");
    assert.equal(reconcile.focusAfterRemoval(["b"], [], "b"), "");
    assert.equal(reconcile.focusAfterRemoval(["a", "b"], ["a", "b"], "b"), "b"); // untouched
  });
});

// 355: one dead-stack verdict shared by the incremental commit path and the
// full-reload path (a sync fallback reloads a stack whose members were all
// removed — the reload succeeds with a 200 empty page, so the verdict has to
// come from the live summary instead of STACK_NOT_FOUND).
describe("stackViewDead", () => {
  it("kills a gone stack row and a surviving row without live members", () => {
    assert.equal(reconcile.stackViewDead(null), true, "the stack row itself is gone");
    assert.equal(reconcile.stackViewDead({ id: "s1", name: "", count: 0, cover_asset_id: null }), true, "0 live members = dead view");
    assert.equal(reconcile.stackViewDead({ id: "s1", name: "S", count: 2, cover_asset_id: "a1" }), false);
  });
  it("keeps the view alive without evidence (no summary in this sync)", () => {
    assert.equal(reconcile.stackViewDead(undefined), false);
  });
});

// 355 change 3: a rename inside a batch the client drops (full-refresh
// record in the same envelope) must be resolved from the dropped records
// BEFORE the fallback's reload — the reload re-fetches the current view and
// would otherwise land on the old name's empty page.
describe("followedGroupRename", () => {
  const renamed = (from, to) => ({ kind: "group-renamed", entityType: "group", entityId: from, detail: { to } });
  const deleted = (name) => ({ kind: "group-deleted", entityType: "group", entityId: name, detail: { trashed: false, ungrouped: true } });

  it("follows a single rename and multi-hop chains", () => {
    assert.equal(reconcile.followedGroupRename([renamed("A", "B")], "A"), "B");
    assert.equal(reconcile.followedGroupRename([renamed("A", "B"), renamed("B", "C")], "A"), "C");
  });
  it("returns null when the current group was not renamed", () => {
    assert.equal(reconcile.followedGroupRename([renamed("A", "B")], "X"), null);
    assert.equal(reconcile.followedGroupRename([], "A"), null);
    assert.equal(reconcile.followedGroupRename([renamed("A", "B")], ""), null);
  });
  it("returns null when the chain ends in a deletion — the liveness check exits instead", () => {
    assert.equal(reconcile.followedGroupRename([renamed("A", "B"), deleted("B")], "A"), null);
  });
  it("returns null on rename loops instead of guessing", () => {
    assert.equal(reconcile.followedGroupRename([renamed("A", "B"), renamed("B", "A")], "A"), null);
    assert.equal(reconcile.followedGroupRename([renamed("A", "B"), renamed("B", "C"), renamed("C", "B")], "A"), null);
  });
  it("ignores foreign record kinds in the dropped batch", () => {
    assert.equal(reconcile.followedGroupRename([
      { kind: "asset-deleted", entityType: "asset", entityId: "a1" },
      { kind: "library-backfilled", entityType: "stack", entityId: "", detail: { reason: "x", rowsChanged: 1 } },
      renamed("A", "B"),
    ], "A"), "B");
  });
});

// The viewer's own delete (trash, restore, permanent delete) steps to the card
// that takes the removed one's place; the page boundary is the caller's cue to
// load more before stepping back.
describe("viewerSuccessorAfterRemoval", () => {
  const gone = (...ids) => new Set(ids);
  it("picks the old next card, so the counter position stays", () => {
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a", "b", "c", "d"], "b", gone("b")), { id: "c", needsMore: false });
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a", "b", "c"], "a", gone("a")), { id: "b", needsMore: false });
  });
  it("skips every card that leaves together with the viewed one (a stack's members)", () => {
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a", "b", "c", "d"], "b", gone("b", "c")), { id: "d", needsMore: false });
  });
  it("steps back after the last loaded card and asks for more when another page may exist", () => {
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a", "b", "c"], "c", gone("c")), { id: "b", needsMore: true });
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a", "b", "c"], "c", gone("b", "c")), { id: "a", needsMore: true });
  });
  it("returns nothing when no card is left", () => {
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a"], "a", gone("a")), { id: "", needsMore: true });
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a", "b"], "a", gone("a", "b")), { id: "", needsMore: true });
  });
  it("falls back to the first surviving card when the viewed one is not in the list", () => {
    assert.deepEqual(reconcile.viewerSuccessorAfterRemoval(["a", "b"], "x", gone("x", "a")), { id: "b", needsMore: false });
  });

  it("removedCardCount drops one per loaded card, skips a card only the viewer was holding, and reaches past the loaded pages inside a stack", () => {
    const none = () => false;
    // Two loaded cards go; an id that is no card of this view (a stack member
    // behind its cover) changes nothing.
    assert.equal(reconcile.removedCardCount({ loadedIds: ["a", "b", "c"], gone: gone("a", "b", "m1"), heldOutside: none, oneCardPerId: false }), 2);
    // The viewed card had already left the view (unfavourited in 收藏): the
    // server's count dropped it then, so its removal takes nothing more.
    assert.equal(reconcile.removedCardCount({ loadedIds: ["a", "b"], gone: gone("a"), heldOutside: id => id === "a", oneCardPerId: false }), 0);
    // Inside a stack a cross-page selection removes members that are not
    // loaded: each is a card of this view (150 members, 100 loaded, 148 gone).
    const loadedIds = Array.from({ length: 100 }, (_, index) => `s${index}`);
    const removed = gone(...Array.from({ length: 148 }, (_, index) => `s${index + 2}`));
    assert.equal(reconcile.removedCardCount({ loadedIds, gone: removed, heldOutside: none, oneCardPerId: true }), 148);
    assert.equal(reconcile.removedCardCount({ loadedIds, gone: removed, heldOutside: none, oneCardPerId: false }), 98);
  });

  it("pageTotalIsCurrent takes a later page's count only when it is no older than the list and no own write moved meanwhile", () => {
    const base = { pageRevision: 12, baseline: 12, epochAtRequest: 4, epochNow: 4 };
    assert.equal(reconcile.pageTotalIsCurrent(base), true);
    // The page saw a newer library than the list has merged: its count leads.
    assert.equal(reconcile.pageTotalIsCurrent({ ...base, pageRevision: 15 }), true);
    // The live sync already merged past the page: the page's count is stale.
    assert.equal(reconcile.pageTotalIsCurrent({ ...base, pageRevision: 9 }), false);
    // This client deleted something while the page was on its way.
    assert.equal(reconcile.pageTotalIsCurrent({ ...base, epochNow: 6 }), false);
    // No revision to compare by.
    assert.equal(reconcile.pageTotalIsCurrent({ ...base, pageRevision: null }), false);
    assert.equal(reconcile.pageTotalIsCurrent({ ...base, baseline: null }), false);
  });

  it("viewCardTotal counts the whole view while pages are pending and the loaded window once they are not", () => {
    // 100 of 370 loaded: the position reads "4 / 370", not "4 / 100".
    assert.equal(reconcile.viewCardTotal(100, true, 370), 370);
    // Everything is loaded: the window is exact, whatever an older count said.
    assert.equal(reconcile.viewCardTotal(99, false, 100), 99);
    assert.equal(reconcile.viewCardTotal(5, false, null), 5);
    // A count that lags behind the window never shrinks the denominator below it.
    assert.equal(reconcile.viewCardTotal(200, true, 150), 200);
    // No count to go by: the loaded window is all there is to show.
    assert.equal(reconcile.viewCardTotal(100, true, null), 100);
    assert.equal(reconcile.viewCardTotal(100, true, undefined), 100);
    assert.equal(reconcile.viewCardTotal(100, true, Number.NaN), 100);
  });

  it("mergeNextPage appends only rows that are new and not removed since the page was asked for", () => {
    const rows = (...ids) => ids.map(id => ({ id }));
    assert.deepEqual(reconcile.mergeNextPage(rows("a", "b"), rows("b", "c", "d"), new Set(["c"])).map(row => row.id), ["a", "b", "d"]);
    assert.deepEqual(reconcile.mergeNextPage(rows("a"), rows("b"), new Set()).map(row => row.id), ["a", "b"]);
    assert.deepEqual(reconcile.mergeNextPage(rows("a"), rows("x"), new Set(["x"])).map(row => row.id), ["a"]);
  });

  it("A2 review-4 M3: a row kept past the window moves to where the next page has it", () => {
    // The viewer's A was moved past the cursor: the echo kept it, at the end
    // of the loaded list. The next page holds it between B and c121, so the
    // viewer's next card is c121, not the page's first row.
    const loaded = [card("c099"), card("c100"), card("A", { createdAt: "old" })];
    const page = [card("c101"), card("B"), card("A", { createdAt: "new" }), card("c121")];
    const fromPage = (_row, pageRow) => pageRow;
    const merged = reconcile.mergeNextPage(loaded, page, new Set(), fromPage);
    assert.deepEqual(merged.map(row => row.id), ["c099", "c100", "c101", "B", "A", "c121"]);
    assert.equal(merged[merged.indexOf(merged.find(row => row.id === "A")) + 1].id, "c121");
    assert.equal(merged.find(row => row.id === "A").created_at, "new");
    const kept = reconcile.mergeNextPage(loaded, page, new Set(), (row) => row);
    assert.equal(kept.find(row => row.id === "A").created_at, "old", "relocate picks the row object");
    // A row removed here since the page was asked for stays out, wherever it was.
    assert.deepEqual(reconcile.mergeNextPage(loaded, page, new Set(["A"]), fromPage).map(row => row.id), ["c099", "c100", "A", "c101", "B", "c121"]);
  });

  it("A2 review-5 M2: a page older than the merged window leaves a row a newer merge moved in where it is", () => {
    // The page [101..] was read before another window moved 101 to second
    // place; the live merge already put it there. Without relocate (the
    // page is older than the baseline) 101 stays second and 100 is followed
    // by 102, not by 101 again.
    const loaded = [card("c001"), card("c101"), card("c002"), card("c100")];
    const page = [card("c101"), card("c102"), card("c103")];
    const merged = reconcile.mergeNextPage(loaded, page, new Set());
    assert.deepEqual(merged.map(row => row.id), ["c001", "c101", "c002", "c100", "c102", "c103"]);
  });

  it("A2 review-6 M1: relocate decides per row — the viewer's kept card moves, a merged-in row stays", () => {
    // An unrelated write moved the baseline past the page, yet the page still
    // places A (kept past the window for the viewer) correctly; c101, moved
    // into the window by a newer merge, stays.
    const loaded = [card("c001"), card("c101"), card("c100"), card("A")];
    const page = [card("c101"), card("c102"), card("A"), card("c121")];
    const merged = reconcile.mergeNextPage(loaded, page, new Set(), (row, pageRow) => row.id === "A" ? pageRow : null);
    assert.deepEqual(merged.map(row => row.id), ["c001", "c101", "c100", "c102", "A", "c121"]);
  });
});

describe("applyStackPositions (A2 local echo)", () => {
  const stack = { id: "s1", count: 5, name: "S" };
  const member = (id, position) => card(id, { stackPosition: position, stack });
  it("re-keys the moved cards and re-sorts by the stack order, leaving the others in place", () => {
    const cards = [member("a", 1024), member("b", 2048), member("c", 3072), member("d", 4096)];
    const next = reconcile.applyStackPositions(cards, [{ id: "d", position: 1536 }]);
    assert.deepEqual(next.map(item => item.id), ["a", "d", "b", "c"]);
    assert.equal(next[1].stack_position, 1536);
    // The untouched cards are the same objects (no needless re-render).
    assert.equal(next[0], cards[0]);
    assert.equal(next[2], cards[1]);
  });
  it("A2 review-4 M2: a version-tree jump keeps the member's key, so a later echo keeps the order", () => {
    const cards = ["A", "B", "C", "D", "E", "F"].map((id, index) => member(id, 1024 * (index + 1)));
    // The detail answer for B carries no stack_position.
    const { stack_position: _dropped, ...detail } = cards[1];
    const jumped = api.mergeHistoryAsset(cards, { ...detail, prompt: "full" });
    assert.equal(jumped[1].stack_position, 2048);
    assert.equal(jumped[1].prompt, "full");
    // F dropped before D: the echo re-keys F only.
    const next = reconcile.applyStackPositions(jumped, [{ id: "F", position: 3584 }]);
    assert.deepEqual(next.map(item => item.id), ["A", "B", "C", "F", "D", "E"]);
    // A version not loaded yet joins at the end.
    const joined = api.mergeHistoryAsset(cards, card("G"));
    assert.deepEqual(joined.map(item => item.id), ["A", "B", "C", "D", "E", "F", "G"]);
  });
  it("returns null when no loaded card changes its key", () => {
    const cards = [member("a", 1024), member("b", 2048)];
    assert.equal(reconcile.applyStackPositions(cards, [{ id: "z", position: 1 }]), null);
    assert.equal(reconcile.applyStackPositions(cards, [{ id: "a", position: 1024 }]), null);
  });
  it("orders equal keys by id, the same tie-break as the server cursor", () => {
    const cards = [member("b", 2048), member("a", 4096)];
    const next = reconcile.applyStackPositions(cards, [{ id: "a", position: 2048 }]);
    assert.deepEqual(next.map(item => item.id), ["a", "b"]);
  });
  it("replaying the same answer is idempotent", () => {
    const cards = [member("a", 1024), member("b", 2048), member("c", 3072)];
    const answer = [{ id: "c", position: 512 }, { id: "a", position: 2560 }];
    const once = reconcile.applyStackPositions(cards, answer);
    assert.deepEqual(once.map(item => item.id), ["c", "b", "a"]);
    assert.equal(reconcile.applyStackPositions(once, answer), null);
  });
});

describe("applyStackPositions past the window (A2 review-1)", () => {
  const stack = { id: "s1", count: 5, name: "S" };
  const member = (id, position) => card(id, { stackPosition: position, stack });
  it("drops members the server reports past the loaded window", () => {
    const cards = [member("a", 1024), member("b", 2048), member("c", 3072)];
    const next = reconcile.applyStackPositions(cards, [{ id: "a", position: 9000 }], ["a"]);
    assert.deepEqual(next.map(item => item.id), ["b", "c"]);
  });
});
