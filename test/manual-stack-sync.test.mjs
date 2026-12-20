import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import test, { before } from "node:test";
import Database from "better-sqlite3";
import { handleAssetRoute } from "../lib/api/asset-routes.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { appFragment } from "./helpers/app-fragment.mjs";

const root = resolve(import.meta.dirname, "..");
const project = "default";
const ids = rows => rows.map(row => row.id);
let createLibrarySync, parseRevisionCounter, gallery, selection;
before(async () => {
  const out = await mkdtemp(join(tmpdir(), "gp-stack-sync-js-"));
  deferTestPathRemoval(out, { recursive: true, force: true });
  execFileSync(join(root, "node_modules/.bin/tsc"), [
    join(root, "web/gravityport/src/library-sync.ts"), join(root, "web/gravityport/src/selection.ts"), "--outDir", out,
    "--module", "commonjs", "--target", "es2022", "--skipLibCheck",
  ]);
  ({ createLibrarySync, parseRevisionCounter } = await import(join(out, "library-sync.js")));
  gallery = await import(join(out, "gallery-reconcile.js"));
  selection = await import(join(out, "selection.js"));
});

async function fixture(t, members, auto = false, limit = 100, assetType = "all") {
  const dir = await mkdtemp(join(tmpdir(), "gp-stack-sync-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const imagePath = join(projectRoot, "generated-images", "fixture.png");
  await mkdir(join(projectRoot, "generated-images"), { recursive: true });
  await writeFile(imagePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+1CBR3wAAAABJRU5ErkJggg==", "base64"));
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(dir, "data"), libraryDir: join(dir, "library") });
  t.after(() => store.close());
  const add = (assetId, index) => store.createAsset({
    assetId, imagePath, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    source: auto ? { type: "web-chatgpt", conversation_id: "conv-auto" } : { type: "local-file" },
  });
  for (const [index, id] of members.entries()) await add(id, index);
  const stackId = auto
    ? (await store.listAssetPage({ projectId: project, collapseStacks: true })).assets[0].stack.id
    : (await store.createAssetStack(project, members)).id;
  const scope = {
    project, stackId, active: "所有素材", debouncedQuery: "", assetType, sortOrder: "newest",
    scope: "all", mediaKind: assetType === "image" ? "img" : "all", source: "", group: "", learningLibraryId: "",
    assetsRef: { current: [] }, nextCursorRef: { current: null }, viewKeyRef: { current: "stack" },
    loadGenerationRef: { current: 1 }, syncViewProviderRef: {}, selected: "", preview: false,
  };
  const start = "const manualStack =";
  const buildQuery = appFragment(start, "// ── Review 2-6:", scope, "buildQuery");
  const gallerySort = buildQuery().sort;
  appFragment("syncViewProviderRef.current = ():", "syncHooksRef.current =", { ...scope, gallerySort }, "null");
  const selectionRef = { current: { selected: "", selectedIds: [] } };
  const previewRef = { current: false };
  const readView = () => ({
    ...scope.syncViewProviderRef.current(), viewedId: selectionRef.current.selected, viewerOpen: previewRef.current,
  });
  const fetchAssetPage = async (query, { cursor, limit: count = limit, loadedIds } = {}) => {
    assert.equal(query.sort, assetType === "image" ? "newest" : "manual");
    assert.equal(query.mediaKind, scope.mediaKind);
    assert.equal(query.cursor, cursor);
    const params = new URLSearchParams({ fields: "card", sort: query.sort, limit: count, mediaKind: query.mediaKind, q: query.q });
    if (cursor) params.set("cursor", cursor);
    const result = await stackRequest(store, query.stackId, params, loadedIds);
    return { assets: result.assets, ...result.page, revision: result.revision, stack: result.stack };
  };
  const initial = await fetchAssetPage(buildQuery());
  scope.assetsRef.current = initial.assets;
  scope.nextCursorRef.current = initial.nextCursor;
  let total = initial.total;
  const paginationAbortRef = {};
  const setters = {
    setAssets: update => { scope.assetsRef.current = update(scope.assetsRef.current); },
    setNextCursor: cursor => { scope.nextCursorRef.current = cursor; },
    setPageTotal: count => { total = count; },
    keepLoadedTexts: (_, cards) => cards, paginationAbortRef, removedLocallyRef: { current: new Set() },
  };
  const details = [];
  const applySyncCommit = appFragment("const applySyncCommit =", "// Per-render wiring:", {
    ...scope, ...setters, selectionRef, previewRef, pruneSelection: selection.pruneSelection,
    focusAfterRemoval: gallery.focusAfterRemoval, stackViewDead: gallery.stackViewDead,
    selectAllInFlightRef: {}, pendingSelectAllRef: { current: null }, implicitFocusRef: {},
    applySelection: (selectedIds, selected) => { selectionRef.current = { selectedIds, selected }; },
    focusAsset: id => { selectionRef.current.selected = id; },
    setPreview: open => { previewRef.current = open; },
    refreshNavigationStatsRef: { current() {} },
    textEpochRef: {}, trackDetailRequest() {}, fetchAsset: async (_, id) => { details.push(id); return { id }; },
    staleTextKeysRef: {}, mergeDetailAnswer: item => item,
  }, "applySyncCommit");
  const fallbacks = [];
  const commits = [];
  const reorderDuringRead = [];
  const windows = [];
  const delays = {};
  const sync = createLibrarySync({
    readView, readMutationState: () => ({ pending: 0, epoch: 0 }), isPaused: () => false,
    fetchRevision: () => store.libraryRevision(),
    fetchChanges: (p, since) => store.listLibraryChangesSince(p, since),
    fetchStackWindow: async (query, options) => {
      windows.push(options.limit);
      reorderDuringRead.push(sync.canReorderStack());
      const result = await fetchAssetPage(query, options);
      await delays.window;
      return result;
    },
    fetchRows: (q, assetIds, boundaryCursor) => {
      reorderDuringRead.push(sync.canReorderStack());
      return store.listGalleryRowsForAssets({
        projectId: q.project, stackId: q.stackId, sort: q.sort, boundaryCursor, cardRows: true,
      }, assetIds);
    },
    hooks: () => ({
      onCommit: commit => { commits.push(commit); applySyncCommit(commit); },
      onFallback: reason => fallbacks.push(reason),
    }),
  });
  t.after(() => sync.dispose());
  await sync.ensureBaseline(project);
  const page = appFragment("const loadNextPage =", "const fetchNextPage =", {
    ...scope, ...setters, buildQuery, parseRevisionCounter,
    fetchAssetPage: async (...args) => { const result = await fetchAssetPage(...args); await delays.page; return result; },
    mergeNextPage: gallery.mergeNextPage, pageTotalIsCurrent: gallery.pageTotalIsCurrent,
    librarySyncRef: { current: sync }, readMutationState: () => ({ epoch: 0 }),
    loadingMoreRef: {}, galleryLoadingRef: {}, setLoadingMore() {},
    notify: assert.fail, errorMessage: error => error.message, language: "zh",
  }, "loadNextPage");
  const reconcile = async () => {
    assert.equal(readView().query.sort, assetType === "image" ? "newest" : "manual");
    sync.schedule();
    for (let i = 0; sync.stats().inFlight && i < 500; i++) await new Promise(resolve => setTimeout(resolve, 4));
    assert.equal(sync.stats().inFlight, undefined);
    assert.equal(sync.stats().lastError, undefined);
    assert.deepEqual(fallbacks, [], "must commit the window directly without a fallback reload");
  };
  const view = id => {
    if (id) selectionRef.current.selected = id;
    previewRef.current = Boolean(id);
    if (!id) sync.releaseViewer();
  };
  const drag = () => appFragment("const stackReorderAllowed =", "const flushCardDragMove =", {
    manualStack: assetType === "all", query: "", cardsLiveNow: () => true, librarySyncRef: { current: sync },
    importingRef: {}, galleryLoadingRef: {}, previewRef, nextCursor: readView().nextCursor,
    pageTotal: total, assets: readView().cards,
  }, "stackReorderAllowed()");
  return { store, stackId, add, reconcile, readView, page, reorderDuringRead, sync, windows, commits, details, delays, view, drag, total: () => total };
}

test("membership sync blocks writes but a confirmed drag need not wait for the matching rows", async t => {
  const { store, stackId, reconcile, readView, reorderDuringRead, sync } = await fixture(t, ["A", "M", "Z", "B"]);
  await store.removeAssetsFromStack(project, stackId, ["M"]);
  await reconcile();
  assert.deepEqual(reorderDuringRead, [false]);
  assert.equal(sync.canReorderStack(), true);
  await store.reorderAssetStack(project, stackId, ["B", "A", "Z"], ["A", "Z", "B"]);
  // Simulate the already acknowledged order being displayed before the push.
  const { cards } = readView();
  cards.unshift(cards.pop());
  await reconcile();
  assert.deepEqual(reorderDuringRead, [false, true]);
});

test("manual stack re-reads compacted positions before a later metadata update", async t => {
  const { store, stackId, reconcile, readView } = await fixture(t, ["A", "M", "Z", "B"]);
  await store.removeAssetsFromStack(project, stackId, ["M"]);
  await reconcile();
  await store.updateMetadata(project, "B", { curation_note: "updated" });
  await reconcile();
  assert.deepEqual(ids(readView().cards), ["A", "Z", "B"]);
  assert.deepEqual(readView().cards.map(row => row.stack_position), [0, 1, 2]);
});

test("an insertion into an unlocked automatic stack shifts existing positions", async t => {
  const { add, reconcile, readView } = await fixture(t, ["B", "A", "Z"], true);
  assert.deepEqual(ids(readView().cards), ["Z", "A", "B"]);
  await add("X", 3);
  await reconcile();
  assert.deepEqual(ids(readView().cards), ["X", "Z", "A", "B"]);
});

test("a stale permutation cannot overwrite a newer order with the very same members", async t => {
  const { store, stackId } = await fixture(t, ["A", "Z", "B"]);
  const body = { projectId: project, assetIds: ["B", "A", "Z"], expectedIds: ["A", "B", "Z"] };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: "PATCH", headers: { "content-type": "application/json" },
  });
  await assert.rejects(handleAssetRoute({
    req, res: {}, url: new URL(`http://test.invalid/api/asset-stacks/${stackId}/order`), context: { store },
  }), { code: "STACK_ORDER_MISMATCH" });
  assert.deepEqual(ids((await store.listAssetStackAssets(project, stackId)).assets), ["A", "Z", "B"]);
});

test("manual pagination refreshes the cursor when the next row moves onto its boundary", async t => {
  const members = Array.from({ length: 102 }, (_, i) => "id" + (500 - i));
  const { store, stackId, reconcile, readView, page, reorderDuringRead } = await fixture(t, members);
  assert.equal(readView().cards.length, 100);
  const oldCursor = readView().nextCursor;
  await store.removeAssetsFromStack(project, stackId, ["id499"]);
  await reconcile();
  assert.deepEqual(reorderDuringRead, [false], "one guarded window read");
  assert.notEqual(readView().nextCursor, oldCursor);
  assert.ok(readView().nextCursor);
  assert.equal((await page()).status, "merged");
  assert.equal(readView().nextCursor, null);
  assert.deepEqual(ids(readView().cards), members.filter(id => id !== "id499"));
});

test("reconcile also repairs an exhausted stale cursor if pagination won the race", async t => {
  const members = ["id500", "id499", "id498", "id497", "id496"];
  const { store, stackId, reconcile, readView, page } = await fixture(t, members, false, 3);
  await store.removeAssetsFromStack(project, stackId, ["id499"]);
  assert.equal((await page()).status, "merged");
  assert.equal(readView().nextCursor, null);
  await reconcile();
  if (readView().nextCursor) assert.equal((await page()).status, "merged");
  assert.deepEqual(ids(readView().cards), members.filter(id => id !== "id499"));
});

async function stackRequest(store, stackId, params, loadedIds) {
  let result;
  const res = { setHeader() {}, end(body) { result = JSON.parse(body); } };
  await handleAssetRoute({
    req: loadedIds ? Object.assign(Readable.from([Buffer.from(JSON.stringify({ loadedIds }))]), {
      method: "POST", headers: { "content-type": "application/json" },
    }) : { method: "GET" }, res, context: { store },
    url: new URL(`http://test.invalid/api/asset-stacks/${stackId}/assets${loadedIds ? "/window" : ""}?${params}`),
  });
  assert.equal(res.statusCode, 200);
  return result;
}

test("one bounded stack card window can exceed 250 without raising ordinary page limits", async t => {
  const members = Array.from({ length: 251 }, (_, i) => "id" + (500 - i));
  const { store, stackId } = await fixture(t, members);
  const page = await stackRequest(store, stackId, "fields=card&sort=manual&limit=99999");
  assert.equal(page.assets.length, 251);
  assert.equal(page.page.limit, 10000);
  assert.equal(page.page.nextCursor, null);
  assert.deepEqual(ids(page.assets), members);
  const full = await stackRequest(store, stackId, "sort=manual&limit=99999");
  assert.equal(full.assets.length, 250);
  assert.ok(full.page.nextCursor);
  const tail = await stackRequest(store, stackId, "fields=card&sort=manual&limit=99999&cursor=" + encodeURIComponent(full.page.nextCursor));
  assert.equal(tail.page.limit, 250);
});

for (const pageFirst of [true, false]) {
  test(`removing the viewed boundary member restores the real tail (page first: ${pageFirst})`, async t => {
    const members = Array.from({ length: 101 }, (_, i) => "id" + (500 - i));
    const h = await fixture(t, members);
    h.view("id401");
    await h.store.removeAssetsFromStack(project, h.stackId, ["id401"]);
    if (pageFirst) {
      assert.equal((await h.page()).status, "merged");
      assert.equal(h.readView().nextCursor, null);
    }
    await h.reconcile();
    assert.equal(h.readView().viewerOpen, true);
    const neighbor = h.readView().viewedId;
    assert.equal(h.drag(), false);
    h.view("");
    await h.reconcile();
    assert.deepEqual(ids(h.readView().cards), members.filter(id => id !== "id401"));
    assert.equal(neighbor, "id400");
    assert.equal(h.total(), 100);
    assert.equal(h.readView().nextCursor, null);
    assert.equal(h.drag(), true);
    assert.deepEqual(h.windows, [100]);
    assert.deepEqual(h.reorderDuringRead, [false]);
  });
}

test("a newer insertion ahead of a filtered page keeps the viewed boundary member", async t => {
  const members = Array.from({ length: 101 }, (_, i) => "id" + (100 + i));
  const h = await fixture(t, members, false, 100, "image");
  assert.equal(h.readView().cards.at(-1).id, "id101");
  assert.ok(h.readView().nextCursor);
  h.view("id101");
  await h.add("id201", 101);
  await h.store.addAssetsToStack(project, h.stackId, ["id201"]);
  await h.reconcile();
  assert.equal(h.readView().viewedId, "id101");
  assert.deepEqual(h.commits[0].viewer, { action: "stay" });
  assert.deepEqual(h.commits[0].removedIds, []);
  assert.equal(h.readView().cards.at(-1).id, "id101");
  assert.equal(h.total(), 102);
  assert.ok(h.readView().nextCursor);
  h.view("");
  assert.equal((await h.page()).status, "merged");
  assert.deepEqual(ids(h.readView().cards), ["id201", ...members.reverse()]);
  assert.equal(h.readView().nextCursor, null);
  assert.equal(h.windows.length, 1);
});

test("a same-stack reload retains off-window members and stops its cursor at the first gap", async t => {
  const h = await fixture(t, ["A", "B", "C", "D", "E", "F", "G"]);
  const old = h.readView().cards.filter(card => card.id !== "E" && card.id !== "G");
  await h.store.removeAssetsFromStack(project, h.stackId, ["B"]);
  const result = await stackRequest(h.store, h.stackId, "fields=card&sort=manual&limit=2", ids(old));
  const page = { assets: result.assets, ...result.page };
  assert.deepEqual(ids(page.assets), ["A", "C"]);
  assert.deepEqual(page.window.removedIds, ["B"]);
  h.readView().cards.splice(0, h.readView().cards.length, ...old);
  const restored = appFragment("const previousIds = new Set(assetsRef.current.map", "// The displayed view", {
    stackId: h.stackId, isViewSwitch: false, assetsRef: { current: old }, librarySyncRef: { current: h.sync },
    page, collected: page.assets,
  }, "collected");
  assert.deepEqual(ids(restored), ["A", "C", "D", "F"]);
  assert.equal(gallery.focusAfterRemoval(ids(old), ids(restored), "F"), "F");
  const tail = await stackRequest(h.store, h.stackId, "fields=card&sort=manual&cursor=" + encodeURIComponent(page.nextCursor));
  assert.deepEqual(ids(tail.assets), ["E", "F", "G"]);
  const merged = gallery.mergeNextPage(restored, tail.assets, new Set(), "manual");
  assert.deepEqual(ids(merged), ["A", "C", "D", "E", "F", "G"]);
  assert.deepEqual(merged.map(row => row.stack_position), [0, 1, 2, 3, 4, 5]);
  const focused = [];
  const navigate = appFragment("const navigateAsset =", "// The inspector's heart", {
    viewerList: restored, selected: "F", nextCursor: page.nextCursor, viewerSessionRef: { current: 1 },
    navigateSeqRef: { current: 0 }, crossingPageRef: {}, fetchNextPage: async () => merged,
    previewRef: { current: true }, selectionRef: { current: { selected: "F" } },
    deletingRef: {}, permanentDeleteRef: {}, focusAsset: id => focused.push(id),
  }, "navigateAsset");
  await navigate(1);
  assert.deepEqual(focused, ["G"]);
});

test("a stack reload distinguishes filtered members from actual removals", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  await h.store.removeAssetsFromStack(project, h.stackId, ["B"]);
  const result = await stackRequest(h.store, h.stackId, "fields=card&favorite=1", ["A", "B", "C", "D"]);
  const page = { assets: result.assets, ...result.page };
  assert.deepEqual(page.window.removedIds, ["B"]);
  assert.deepEqual(page.window.filteredIds, ["A", "C", "D"]);
  assert.deepEqual(h.sync.restoreStackWindow(page), []);
  h.view("C");
  assert.deepEqual(ids(h.sync.restoreStackWindow(page)), ["C"]);
  assert.equal(h.sync.isPinned("C"), true);
});

test("removing the viewed member beyond 10000 keeps its actual neighbor and the surviving tail", async t => {
  const h = await fixture(t, ["id1", "id2"]);
  const { cards } = h.readView();
  // Bulk seed the rest of the loaded stack without 11,998 individual imports.
  const db = new Database(h.store.databasePath);
  try {
    const add = db.prepare(`INSERT INTO assets
      (project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio, business_fields_json,
       theme, source_type, source_json, metadata_json, search_text, created_at, updated_at)
      VALUES ('default', @id, @id, '', '', '', '', '', '', '{}', '', 'local-file', '{}', '{}', '', '', '')`);
    const member = db.prepare(`INSERT INTO asset_stack_members (project_id, stack_id, asset_id, position, added_at)
      VALUES ('default', ?, ?, ?, '')`);
    db.transaction(() => {
      for (let i = 3; i <= 12000; i++) {
        const id = "id" + i;
        add.run({ id });
        member.run(h.stackId, id, i - 1);
        cards.push({ id, stack_position: i - 1 });
      }
    })();
  } finally {
    db.close();
  }
  const before = ids(h.readView().cards);
  h.view("id11999");
  await h.store.removeAssetsFromStack(project, h.stackId, ["id11999"]);
  await h.reconcile();
  assert.deepEqual(h.windows, [10000]);
  assert.equal(h.readView().viewedId, "id12000");
  assert.deepEqual(h.commits[0].viewer, { action: "move", id: "id12000" });
  assert.deepEqual(h.commits[0].removedIds, ["id11999"]);
  assert.equal(h.total(), 11999);
  h.view("");
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), before.filter(id => id !== "id11999"));
  assert.equal(h.readView().nextCursor, null);
  assert.deepEqual(h.windows, [10000]);
});

test("a membership-only cover change does not refetch the surviving viewer's detail", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  h.view("B");
  await h.store.removeAssetsFromStack(project, h.stackId, ["A"]);
  await h.reconcile();
  h.view("");
  await h.reconcile();
  assert.deepEqual(h.windows, [100]);
  assert.deepEqual(h.details, []);
  assert.equal(h.readView().viewedId, "B");
});

test("a filtered stack preserves its sort and filter while stepping back from the removed last member", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"], false, 100, "image");
  assert.deepEqual(ids(h.readView().cards), ["D", "C", "B", "A"]);
  h.view("A");
  await h.store.removeAssetsFromStack(project, h.stackId, ["A"]);
  await h.reconcile();
  assert.equal(h.readView().viewedId, "B");
  h.view("");
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), ["D", "C", "B"]);
  assert.equal(h.drag(), false);
  assert.deepEqual(h.windows, [100]);
});

test("closing or paging the viewer during a membership read cannot leave a phantom member", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  h.view("C");
  assert.equal(h.drag(), false);
  await h.store.removeAssetsFromStack(project, h.stackId, ["C"]);
  let release;
  h.delays.window = new Promise(resolve => { release = resolve; });
  h.sync.schedule();
  for (let i = 0; i < 200 && !h.windows.length && h.sync.stats().inFlight; ++i) await new Promise(resolve => setTimeout(resolve, 4));
  h.view("B");
  h.view("");
  release();
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), ["A", "B", "D"]);
  assert.equal(h.readView().viewedId, "B");
  assert.equal(h.drag(), true);
  assert.equal(h.windows.length, 1);
});

test("a delayed old page cannot append its removed tail member after a stack window commit", async t => {
  const h = await fixture(t, ["A", "B", "C", "D", "E"], false, 3);
  let release;
  h.delays.page = new Promise(resolve => { release = resolve; });
  const pending = h.page();
  await h.store.removeAssetsFromStack(project, h.stackId, ["D"]);
  await h.reconcile();
  release();
  assert.equal((await pending).status, "stale");
  assert.deepEqual(ids(h.readView().cards), ["A", "B", "C", "E"]);
  assert.equal(h.readView().nextCursor, null);
  assert.equal(h.drag(), true);
});

test("one change in a large manual stack performs exactly one bounded page read", async () => {
  for (const count of [1000, 2000, 10000, 12000]) {
    const cards = Array.from({ length: count }, (_, i) => ({ id: String(i) }));
    const view = {
      cards, loadedCardIds: ids(cards), viewerOpen: false, viewedId: "", project, generation: 0, viewKey: "s",
      nextCursor: null, query: { sort: "manual", stackId: "s", project, query: "", mediaKind: "all", scope: "all" },
    };
    const requests = [];
    const commits = [];
    const sync = createLibrarySync({
      readView: () => view, readMutationState: () => ({ pending: 0, epoch: 0 }), isPaused: () => false,
      fetchRevision: async () => "1",
      fetchChanges: async () => ({
        complete: true, currentRevision: 2,
        changes: [{ revision: 2, kind: "stack-members-changed", entityType: "stack", entityId: "s", assetIds: ["new"] }],
      }),
      fetchStackWindow: async (query, { limit }) => {
        requests.push([query.stackId, query.sort, query.cursor, limit]);
        const assets = [...cards, { id: "new" }].slice(0, limit);
        return { assets, total: count + 1, nextCursor: assets.length <= count ? "more" : null, stack: { count: count + 1 } };
      },
      fetchRows: async () => { requests.push("rows"); return { rows: [] }; },
      hooks: () => ({ onCommit: value => commits.push(value), onFallback: reason => requests.push(reason) }),
    });
    await sync.ensureBaseline(project);
    sync.schedule();
    for (let i = 0; i < 200 && sync.stats().inFlight; ++i) await new Promise(resolve => setTimeout(resolve, 4));
    sync.dispose();
    assert.deepEqual(requests, [["s", "manual", undefined, Math.min(count + 1, 10000)]]);
    assert.equal(commits[0].pageTotal, count + 1);
    assert.equal(commits[0].nextCursor, count >= 10000 ? "more" : null);
  }
});

test("a same-stack full reload also keeps the viewer adjacent when the journal is incomplete", () => {
  const previousIds = new Set(["A", "B", "C", "D"]);
  const focused = [];
  for (const selected of ["B", "D"]) {
    appFragment("const validIds = new Set(collected.map", "lastGoodProjectRef.current = project", {
      previousIds, collected: [...previousIds].filter(id => id !== selected).map(id => ({ id })),
      stackId: "s", isViewSwitch: false, previewRef: { current: true },
      selectionRef: { current: { selected, selectedIds: [] } }, implicitFocusRef: {},
      selectAllInFlightRef: {}, pendingSelectAllRef: { current: null },
      learnFilterKey: "", suppressLearnAutoFocusRef: {},
      pruneSelection: selection.pruneSelection, focusAfterRemoval: gallery.focusAfterRemoval,
      applySelection: (_, id) => focused.push(id),
    }, "null");
  }
  assert.deepEqual(focused, ["C", "C"]);
});
