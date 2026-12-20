import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import test, { before } from "node:test";
import Database from "better-sqlite3";
import { handleAssetRoute } from "../lib/api/asset-routes.mjs";
import { handleLibraryRoute } from "../lib/api/library-routes.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { appFragment } from "./helpers/app-fragment.mjs";

const root = resolve(import.meta.dirname, "..");
const project = "default";
const ids = rows => rows.map(row => row.id);
let createLibrarySync, parseRevisionCounter, gallery, selection, api, cardDrag;
before(async () => {
  const out = await mkdtemp(join(tmpdir(), "gp-stack-sync-js-"));
  deferTestPathRemoval(out, { recursive: true, force: true });
  execFileSync(join(root, "node_modules/.bin/tsc"), [
    join(root, "web/gravityport/src/library-sync.ts"), join(root, "web/gravityport/src/selection.ts"),
    join(root, "web/gravityport/src/card-drag.ts"), "--outDir", out,
    "--module", "commonjs", "--target", "es2022", "--skipLibCheck",
  ]);
  ({ createLibrarySync, parseRevisionCounter } = await import(join(out, "library-sync.js")));
  api = await import(join(out, "mosa-api.js"));
  cardDrag = await import(join(out, "card-drag.js"));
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
    assetId, imagePath, created_at: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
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
  const requests = [];
  const membership = [];
  const delays = {};
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input, "http://test.invalid");
    let result;
    const res = { setHeader() {}, end(body) { result = body; } };
    if (url.pathname === "/api/gallery-rows" || url.pathname === "/api/library-revision") {
      const req = Object.assign(Readable.from(init?.body ? [Buffer.from(init.body)] : []), {
        method: init?.method ?? "GET", headers: { "content-type": "application/json" },
      });
      if (url.pathname === "/api/gallery-rows") {
        const { request, assetIds } = JSON.parse(init.body);
        assert.equal(request.stackId, stackId);
        assert.equal(request.boundaryCursor, undefined);
        assert.equal(assetIds.length, 1);
        membership.push(assetIds[0]);
        if (delays.failMembership) return new Response("{}", { status: 503 });
      }
      await handleLibraryRoute({ req, res, url, context: { store } });
      if (url.pathname === "/api/gallery-rows") await delays.afterMembership?.();
      return new Response(result, { status: res.statusCode });
    }
    assert.equal(url.pathname, `/api/asset-stacks/${stackId}/assets`);
    assert.equal(url.searchParams.get("sort"), gallerySort);
    assert.equal(url.searchParams.get("mediaKind") || "all", scope.mediaKind);
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(init?.body, undefined);
    requests.push(url);
    if (delays.failPages) {
      delays.failPages--;
      return new Response(JSON.stringify({ error: "Temporarily unavailable" }), { status: 503 });
    }
    await handleAssetRoute({ req: { method: "GET" }, res, url, context: { store } });
    return new Response(result, { status: res.statusCode });
  });
  const fetchAssetPage = (query, options) => api.fetchAssetPage(query, { limit, ...options });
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
  requests.length = 0;
  const timers = new Set();
  const fallbacks = [];
  const commits = [];
  const galleryLoadingRef = { current: false };
  const stackReloadRef = { current: false };
  const shared = {
    ...scope, ...setters, gallerySort, manualStack: gallerySort === "manual", buildQuery,
    galleryLoadingRef, stackReloadRef, selectionRef, previewRef, liveScrollRef: { current: null }, pruneSelection: selection.pruneSelection,
    focusAfterRemoval: gallery.focusAfterRemoval, stackViewDead: gallery.stackViewDead,
    selectAllInFlightRef: {}, pendingSelectAllRef: { current: null }, implicitFocusRef: {},
    applySelection: (selectedIds, selected) => { selectionRef.current = { selectedIds, selected }; },
    focusAsset: id => { selectionRef.current.selected = id; },
    setPreview: open => { previewRef.current = open; },
    refreshNavigationStatsRef: { current() {} },
    textEpochRef: {}, trackDetailRequest() {}, fetchAsset: async (_, id) => ({ id }),
    staleTextKeysRef: {}, mergeDetailAnswer: item => item,
    importingRef: {}, query: "", cardsLiveNow: () => true,
  };
  const applySyncCommit = appFragment("const applySyncCommit =", "// Per-render wiring:", shared, "applySyncCommit");
  let loading, loadError;
  const syncHooksRef = {};
  appFragment("syncHooksRef.current = {", "refreshNavigationStatsRef.current =", {
    ...shared, syncHooksRef, applySyncCommit, reloadWithFreshTexts: () => { loading = reload(); },
  }, "null");
  const sync = createLibrarySync({
    setTimeoutImpl: (fn, ms) => {
      const timer = { ms, fire() { timers.delete(timer); fn(); } };
      timers.add(timer);
      return timer;
    },
    clearTimeoutImpl: timer => timers.delete(timer),
    readView, readMutationState: () => ({ pending: 0, epoch: 0 }), isPaused: () => galleryLoadingRef.current,
    fetchRevision: () => store.libraryRevision(),
    fetchChanges: (p, since) => store.listLibraryChangesSince(p, since),
    fetchRows: (q, assetIds, boundaryCursor) => store.listGalleryRowsForAssets({
      projectId: q.project, stackId: q.stackId, sort: q.sort, mediaKind: q.mediaKind, query: q.query, boundaryCursor, cardRows: true,
    }, assetIds),
    hooks: () => ({
      onCommit: commit => { commits.push(commit); applySyncCommit(commit); },
      onFallback: (reason, changes) => {
        fallbacks.push(reason);
        syncHooksRef.current.onFallback(reason, changes);
      },
    }),
  });
  shared.librarySyncRef = { current: sync };
  t.after(() => sync.dispose());
  await sync.ensureBaseline(project);
  // Run the actual same-view load effect, including the selection and revision commit.
  const reload = () => appFragment("const viewKey = galleryViewKey(", "    void run()", {
    ...shared, parseRevisionCounter, controller: new AbortController(), GALLERY_PAGE_SIZE: limit, galleryViewKey: () => "stack", learnFilterKey: "",
    selectionViewKeyRef: { current: "stack" }, committedViewKeyRef: {}, lastGoodProjectRef: { current: project },
    suppressLearnAutoFocusRef: {}, firstPageOkRef: { current: true },
    setLoading() {}, setLoadError: value => { loadError = value; }, setCardsViewKey() {},
    fetchGalleryRows: api.fetchGalleryRows, fetchLibraryRevision: api.fetchLibraryRevision,
    fetchAssetPage: async (...args) => {
      const result = await fetchAssetPage(...args);
      await delays.reload;
      await delays.afterPage?.(result);
      return result;
    },
  }, "run()");
  const page = appFragment("const loadNextPage =", "const fetchNextPage =", {
    ...shared, parseRevisionCounter,
    fetchAssetPage: async (...args) => { const result = await fetchAssetPage(...args); await delays.page; return result; },
    mergeNextPage: gallery.mergeNextPage, pageTotalIsCurrent: gallery.pageTotalIsCurrent,
    readMutationState: () => ({ epoch: 0 }), loadingMoreRef: {}, setLoadingMore() {},
    notify: assert.fail, errorMessage: error => error.message, language: "zh",
  }, "loadNextPage");
  const settle = async (expectFailure = false) => {
    for (let i = 0; i < 500 && (sync.stats().inFlight || loading); i++) {
      if (loading) {
        await loading;
        loading = null;
      }
      await new Promise(resolve => setTimeout(resolve, 4));
    }
    assert.equal(sync.stats().inFlight, undefined);
    assert.equal(sync.stats().lastError, undefined);
    assert.equal(galleryLoadingRef.current, false);
    if (expectFailure) assert.ok(loadError?.error);
    else assert.ifError(loadError?.error);
  };
  const reconcile = async () => {
    sync.schedule();
    await settle();
  };
  const view = id => {
    if (id) selectionRef.current.selected = id;
    previewRef.current = Boolean(id);
    if (!id) sync.releaseViewer();
  };
  const drag = () => appFragment("const stackReorderAllowed =", "const flushCardDragMove =", {
    ...shared, nextCursor: readView().nextCursor, pageTotal: total, assets: readView().cards,
  }, "stackReorderAllowed()");
  const next = () => appFragment("const navigateAsset =", "// The inspector's heart", {
    ...shared, selected: readView().viewedId, viewerList: readView().cards, nextCursor: readView().nextCursor,
    viewerSessionRef: {}, navigateSeqRef: { current: 0 }, crossingPageRef: {}, deletingRef: {}, permanentDeleteRef: {},
    fetchNextPage: async () => (await page()).merged,
  }, "navigateAsset(1)");
  const drop = appFragment("const runReorderDrop =", "cardDragFinishRef.current =", {
    ...shared, applySavedStackOrder: cardDrag.applySavedStackOrder, moveBlockRelative: cardDrag.moveBlockRelative,
    stackReorderAllowed: drag, cardDragMutationRef: {},
    reorderStack: (...args) => store.reorderAssetStack(...args), scheduleSync: sync.schedule,
  }, "runReorderDrop");
  return { store, stackId, add, imagePath, reconcile, readView, page, sync, requests, commits, fallbacks, delays,
    view, drag, next, drop, reload, settle, timers, membership, liveScrollRef: shared.liveScrollRef, total: () => total };
}

test("A2: lock through reload, then base the next drag on the saved order and retain it on refresh", async t => {
  const h = await fixture(t, ["A", "B", "C"]);
  const check = async expected => {
    assert.deepEqual(ids(h.readView().cards), expected);
    assert.deepEqual(ids((await h.store.listAssetStackAssets(project, h.stackId)).assets), expected);
  };
  let release;
  h.delays.reload = new Promise(resolve => { release = resolve; });
  await h.drop({ cardId: "A", placement: "before" }, { dragIds: ["C"] });
  await waitForReload(h);
  assert.equal(h.drag(), false);
  await h.drop({ cardId: "C", placement: "before" }, { dragIds: ["B"] });
  await check(["C", "A", "B"]);
  release();
  await h.reconcile();
  assert.equal(h.drag(), true);
  await check(["C", "A", "B"]);
  await h.drop({ cardId: "C", placement: "before" }, { dragIds: ["B"] });
  await h.reconcile();
  await check(["B", "C", "A"]);
  await h.reload();
  await h.reconcile();
  await check(["B", "C", "A"]);
  assert.deepEqual(h.fallbacks, ["stack-changed", "stack-changed"]);
});

async function waitForReload(h) {
  for (let i = 0; i < 200 && !h.requests.length; i++) await new Promise(resolve => setTimeout(resolve, 4));
  assert.equal(h.requests.length, 1);
  assert.equal(h.sync.stats().paused, 1);
}

test("M-R5-2: a single 503 leaves no baseline, then retries and unlocks without another sync signal", async t => {
  const h = await fixture(t, ["A", "B", "C"]);
  await h.store.removeAssetsFromStack(project, h.stackId, ["C"]);
  h.delays.failPages = 1;
  h.sync.schedule();
  await h.settle(true);
  assert.deepEqual(ids(h.readView().cards), ["A", "B", "C"]);
  assert.equal(h.sync.getBaseline(), null);
  assert.equal(h.sync.quiescent(), false);
  assert.equal(h.drag(), false);
  assert.equal(h.timers.size, 1);
  let release;
  h.delays.reload = new Promise(resolve => { release = resolve; });
  [...h.timers][0].fire();
  assert.equal(h.drag(), false);
  release();
  await h.settle();
  assert.equal(h.requests.length, 2);
  assert.deepEqual(ids(h.readView().cards), ["A", "B"]);
  assert.equal(h.sync.getBaseline(), parseRevisionCounter(await h.store.libraryRevision()));
  assert.equal(h.drag(), true);
  assert.equal(h.timers.size, 0);
});

for (const trigger of ["reconnect", "push"]) {
  test(`M-R5-2: bounded backoff still permits a fresh reload on ${trigger}`, async t => {
    const h = await fixture(t, ["A", "B", "C"]);
    await h.store.removeAssetsFromStack(project, h.stackId, ["C"]);
    h.delays.failPages = 4;
    h.sync.schedule();
    for (const ms of [250, 500, 1000]) {
      await h.settle(true);
      assert.equal(h.drag(), false);
      assert.deepEqual([...h.timers].map(timer => timer.ms), [ms]);
      [...h.timers][0].fire();
    }
    await h.settle(true);
    assert.equal(h.timers.size, 0);
    assert.equal(h.requests.length, 4);
    assert.equal(h.sync.getBaseline(), null);
    assert.equal(h.drag(), false);
    if (trigger === "push") {
      await h.store.reorderAssetStack(project, h.stackId, ["B", "A"], ["A", "B"]);
      h.sync.notePush({ revision: await h.store.libraryRevision() });
    }
    await h.reconcile();
    assert.equal(h.requests.length, 5);
    assert.deepEqual(ids(h.readView().cards), trigger === "push" ? ["B", "A"] : ["A", "B"]);
    assert.equal(h.drag(), true);
  });
}

test("M-R5-2: reset cancels retries and old cursors cannot establish a baseline while waiting", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"], false, 3);
  await h.store.removeAssetsFromStack(project, h.stackId, ["C"]);
  h.delays.failPages = 1;
  h.sync.schedule();
  await h.settle(true);
  assert.equal((await h.page()).status, "stale");
  assert.equal(h.sync.getBaseline(), null);
  assert.equal(h.timers.size, 1);
  h.sync.reset();
  assert.equal(h.timers.size, 0);
  h.sync.schedule();
  assert.equal(h.requests.length, 1);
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
  const { store, stackId, reconcile, readView, page, requests } = await fixture(t, members);
  assert.equal(readView().cards.length, 100);
  const oldCursor = readView().nextCursor;
  await store.removeAssetsFromStack(project, stackId, ["id499"]);
  await reconcile();
  assert.equal(requests.length, 1);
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

for (const pageFirst of [true, false]) {
  test(`${pageFirst ? "M-R2-1" : "M-R2-2"}: removing the viewed boundary member restores the real tail (page first: ${pageFirst})`, async t => {
    const members = Array.from({ length: 101 }, (_, i) => "id" + (500 - i));
    const h = await fixture(t, members);
    h.view("id401");
    await h.store.removeAssetsFromStack(project, h.stackId, ["id401"]);
    if (pageFirst) {
      await h.next();
      assert.equal(h.readView().viewedId, "id401");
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
    assert.deepEqual(h.fallbacks, ["stack-changed"]);
  });
}

test("M-R3-1 A: a newer insertion ahead of a filtered page keeps the viewed boundary member", async t => {
  const members = Array.from({ length: 101 }, (_, i) => "id" + (100 + i));
  const h = await fixture(t, members, false, 100, "image");
  assert.equal(h.readView().cards.at(-1).id, "id101");
  assert.equal(h.readView().cards.length, 100);
  assert.ok(h.readView().nextCursor);
  h.view("id101");
  await h.add("id201", 101);
  await h.store.addAssetsToStack(project, h.stackId, ["id201"]);
  await h.reconcile();
  assert.equal(h.readView().viewedId, "id101");
  assert.deepEqual(h.commits[0].viewer, { action: "stay" });
  assert.deepEqual(h.commits[0].removedIds, []);
  assert.equal(h.readView().cards.length, 101);
  assert.equal(h.readView().cards.at(-1).id, "id101");
  assert.equal(h.total(), 102);
  assert.ok(h.readView().nextCursor);
  h.view("");
  assert.equal((await h.page()).status, "merged");
  assert.deepEqual(ids(h.readView().cards), ["id201", ...members.reverse()]);
  assert.equal(h.readView().nextCursor, null);
  assert.deepEqual(h.fallbacks, []);
});

test("M4: another client removes Z, the old cursor is empty, and Y becomes draggable on close", async t => {
  const members = [...Array.from({ length: 99 }, (_, i) => "id" + i), "Z", "Y"];
  const h = await fixture(t, members);
  h.view("Z");
  await h.store.removeAssetsFromStack(project, h.stackId, ["Z"]);
  assert.ok(await h.store.getAsset(project, "Z"));
  await h.next();
  assert.equal(h.readView().nextCursor, null);
  assert.equal(h.readView().cards.at(-1).id, "Z");
  await h.reconcile();
  assert.equal(h.readView().viewedId, "Y");
  h.view("");
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), members.filter(id => id !== "Z"));
  assert.equal(h.readView().nextCursor, null);
  assert.equal(h.drag(), true);
});

test("manual stack changes coalesce, retain a member moved beyond page one and step back after trash", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"], false, 3);
  h.view("B");
  await h.add("E", 5);
  await h.store.addAssetsToStack(project, h.stackId, ["E"]);
  await h.store.reorderAssetStack(project, h.stackId, ["A", "C", "D", "E", "B"], ["A", "B", "C", "D", "E"]);
  h.sync.schedule();
  h.sync.schedule();
  await h.reconcile();
  assert.deepEqual(h.fallbacks, ["stack-changed"]);
  assert.equal(h.readView().viewedId, "B");
  assert.deepEqual(ids(h.readView().cards), ["A", "C", "D", "E", "B"]);
  await h.store.deleteAsset(project, "B");
  await h.reconcile();
  assert.equal(h.readView().viewedId, "E");
  assert.deepEqual(ids(h.readView().cards), ["A", "C", "D", "E"]);
  assert.equal(h.fallbacks.length, 2);
});

test("an incomplete journal uses the same neighbor rule", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  h.view("B");
  await h.store.removeAssetsFromStack(project, h.stackId, ["B"]);
  t.mock.method(h.store, "listLibraryChangesSince", async () => ({ complete: false, changes: [] }), { times: 1 });
  await h.reconcile();
  assert.deepEqual(h.fallbacks, ["incomplete"]);
  assert.equal(h.readView().viewedId, "C");
});

test("another manual stack changing does not reload the current one", async t => {
  const h = await fixture(t, ["A", "B", "C"]);
  await h.add("X", 4);
  await h.add("Y", 5);
  const other = await h.store.createAssetStack(project, ["X", "Y"]);
  await h.store.reorderAssetStack(project, other.id, ["Y", "X"], ["X", "Y"]);
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), ["A", "B", "C"]);
  assert.deepEqual(h.fallbacks, []);
  assert.equal(h.drag(), true);
});

test("filtered stacks keep the viewed card pinned until close", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"], false, 100, "image");
  h.view("A");
  await h.store.removeAssetsFromStack(project, h.stackId, ["A"]);
  await h.reconcile();
  assert.equal(h.sync.isPinned("A"), true);
  assert.equal(h.readView().viewedId, "A");
  h.view("");
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), ["D", "C", "B"]);
  assert.deepEqual(h.fallbacks, []);
  assert.equal(h.drag(), false);
});

test("closing or paging the viewer during reload cannot leave a phantom member", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  h.view("C");
  await h.store.removeAssetsFromStack(project, h.stackId, ["C"]);
  let release;
  h.delays.reload = new Promise(resolve => { release = resolve; });
  h.sync.schedule();
  await waitForReload(h);
  h.view("B");
  h.view("");
  release();
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), ["A", "B", "D"]);
  assert.equal(h.readView().viewedId, "B");
  assert.equal(h.drag(), true);
});

test("a delayed old page cannot append a removed member after reload", async t => {
  const h = await fixture(t, ["A", "B", "C", "D", "E"], false, 3);
  let release;
  h.delays.page = new Promise(resolve => { release = resolve; });
  const pending = h.page();
  await h.store.removeAssetsFromStack(project, h.stackId, ["D"]);
  await h.reconcile();
  release();
  assert.equal((await pending).status, "stale");
  assert.equal(h.drag(), false);
  assert.equal((await h.page()).status, "merged");
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), ["A", "B", "C", "E"]);
  assert.equal(h.drag(), true);
});

// Seed an already loaded stack in one transaction. All changes, subsequent
// reloads and viewer navigation go through the normal store and App paths.
async function largeStack(t, count, filtered = false) {
  const h = await fixture(t, ["id1", "id2"], false, 100, filtered ? "image" : "all");
  const db = new Database(h.store.databasePath);
  const cards = h.readView().cards;
  try {
    const add = db.prepare(`INSERT INTO assets
      (project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio, business_fields_json,
       theme, source_type, source_json, metadata_json, search_text, created_at, updated_at, media_kind)
      VALUES ('default', @id, @asset, '', '', '', '', '', '', '{}', '', 'local-file', '{}', '{}', '', @created, @created, 'image')`);
    const member = db.prepare(`INSERT INTO asset_stack_members (project_id, stack_id, asset_id, position, added_at)
      VALUES ('default', ?, ?, ?, '')`);
    db.transaction(() => {
      for (let i = 3; i <= count; i++) {
        const id = "id" + i;
        const asset = id + ".png";
        const created = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        add.run({ id, asset, created });
        member.run(h.stackId, id, i - 1);
        cards.push({ id, image_path: asset, favorite: false, stack_position: i - 1, node_sort: { createdAt: created, sortName: "", searchScore: null } });
      }
    })();
  } finally {
    db.close();
  }
  if (filtered) cards.sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)));
  return h;
}

test("stackDeep: trash past page one keeps the entire loaded stack in a single commit", async t => {
  const h = await largeStack(t, 259);
  const before = ids(h.readView().cards);
  await h.store.deleteAsset(project, "id160");
  h.delays.afterPage = () => {
    assert.equal(h.readView().generation, 1);
    assert.equal(h.drag(), false);
  };
  await h.reconcile();
  assert.equal(h.readView().cards.length, 258);
  assert.deepEqual(ids(h.readView().cards), before.filter(id => id !== "id160"));
  assert.equal(h.readView().generation, 2);
  assert.equal(h.readView().nextCursor, null);
  assert.equal(h.drag(), true);
  assert.equal(h.requests.length, 3);
});

test("stackDeep: a viewer on page one keeps the scrolled grid's return window across a revision retry", async t => {
  const h = await largeStack(t, 259);
  h.liveScrollRef.current = { key: "stack", record: { anchorId: "id150", scrollTop: 11182, loaded: 259 } };
  h.view("id50");
  const before = ids(h.readView().cards).slice(0, 258);
  const after = [...before];
  [after[149], after[210]] = [after[210], after[149]];
  await h.store.removeAssetsFromStack(project, h.stackId, ["id259"]);
  h.delays.afterPage = async () => {
    if (h.requests.length === 1) await h.store.reorderAssetStack(project, h.stackId, after, before);
  };
  await h.reconcile();
  assert.equal(h.readView().viewedId, "id50");
  assert.equal(h.readView().generation, 2);
  assert.equal(h.readView().cards.length, 258);
  assert.deepEqual(ids(h.readView().cards), after);
  assert.deepEqual(h.requests.map(url => url.searchParams.has("cursor")), [false, true, false, true, true]);
});

test("M-R5-1: discard the entire reload when id101 trades places with id50 between pages", async t => {
  const h = await largeStack(t, 102);
  h.view("id101");
  await h.store.removeAssetsFromStack(project, h.stackId, ["id102"]);
  const before = ids(h.readView().cards).slice(0, 101);
  const after = [...before];
  [after[49], after[100]] = [after[100], after[49]];
  h.delays.afterPage = async () => {
    if (h.requests.length === 1) await h.store.reorderAssetStack(project, h.stackId, after, before);
  };
  await h.reconcile();
  assert.equal(h.readView().viewedId, "id101");
  assert.equal(h.readView().cards[49].id, "id101");
  assert.equal(h.readView().generation, 2, "only the fresh snapshot committed");
  assert.deepEqual(h.requests.map(url => url.searchParams.has("cursor")), [false, true, false]);
  assert.equal((await h.page()).status, "merged");
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), after);
  assert.equal(h.readView().viewedId, "id101");
});

test("M-R5-1: even a same-revision omission needs direct proof before changing focus", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  h.view("B");
  await h.store.removeAssetsFromStack(project, h.stackId, ["D"]);
  h.delays.afterPage = page => {
    if (h.requests.length === 1) page.assets = page.assets.filter(item => item.id !== "B");
  };
  await h.reconcile();
  assert.deepEqual(h.membership, ["B"]);
  assert.equal(h.readView().viewedId, "B");
  assert.deepEqual(ids(h.readView().cards), ["A", "B", "C"]);
  assert.equal(h.readView().generation, 2);
});

test("M-R5-1: a failed membership check keeps the viewer until removal is confirmed", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  h.view("B");
  await h.store.removeAssetsFromStack(project, h.stackId, ["B"]);
  h.delays.failMembership = true;
  h.sync.schedule();
  await h.settle(true);
  assert.equal(h.readView().viewedId, "B");
  assert.equal(h.readView().generation, 1);
  h.delays.failMembership = false;
  [...h.timers][0].fire();
  await h.settle();
  assert.deepEqual(h.membership, ["B", "B"]);
  assert.equal(h.readView().viewedId, "C");
});

test("M-R5-1: rejoining during membership verification invalidates an empty answer", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"]);
  h.view("B");
  await h.store.removeAssetsFromStack(project, h.stackId, ["B"]);
  h.delays.afterMembership = () => h.store.addAssetsToStack(project, h.stackId, ["B"]);
  await h.reconcile();
  assert.deepEqual(h.membership, ["B"]);
  assert.equal(h.readView().viewedId, "B");
  assert.deepEqual(ids(h.readView().cards), ["A", "C", "D", "B"]);
  assert.equal(h.readView().generation, 2);
});

test("M-R5-1: unstable revisions are bounded, with no partial commit or viewer jump", async t => {
  const h = await fixture(t, ["A", "B", "C", "D"], false, 2);
  h.view("B");
  await h.store.reorderAssetStack(project, h.stackId, ["A", "C", "D", "B"], ["A", "B", "C", "D"]);
  h.delays.afterPage = page => {
    if (h.requests.length > 6) throw new Error("too many reads");
    if (!page.nextCursor) page.revision = parseRevisionCounter(page.revision) + ":changed";
  };
  h.sync.schedule();
  await h.settle(true);
  assert.equal(h.requests.length, 6);
  assert.equal(h.readView().generation, 1);
  assert.equal(h.readView().viewedId, "B");
  assert.equal(h.sync.getBaseline(), null);
  assert.equal(h.timers.size, 1);
  h.delays.afterPage = undefined;
  [...h.timers][0].fire();
  await h.settle();
  assert.deepEqual(ids(h.readView().cards), ["A", "C", "D", "B"]);
});

for (const count of [999, 1000, 1999, 2000, 10000]) {
  test(`M-R2-3: appending to ${count} loaded cards restores the window with ordinary pages`, async t => {
    const h = await largeStack(t, count);
    const before = ids(h.readView().cards);
    await h.add("new", count + 1);
    await h.store.addAssetsToStack(project, h.stackId, ["new"]);
    await h.reconcile();
    assert.deepEqual(h.fallbacks, ["stack-changed"]);
    assert.equal(h.requests.length, Math.ceil(count / 100));
    for (const [index, url] of h.requests.entries()) {
      assert.equal(url.searchParams.has("cursor"), index > 0);
      assert.equal(Number(url.searchParams.get("limit")), Math.min(100, count - index * 100));
    }
    assert.equal(h.total(), count + 1);
    assert.deepEqual(ids(h.readView().cards), before);
    assert.ok(h.readView().nextCursor);
    assert.equal(h.drag(), false);
    assert.equal((await h.page()).status, "merged");
    assert.deepEqual(ids(h.readView().cards), [...before, "new"]);
  });
}

test("M-R3-1 B: removing id11999 in a 12000 member stack selects id12000", async t => {
  const h = await largeStack(t, 12000);
  const before = ids(h.readView().cards);
  h.view("id11999");
  await h.store.removeAssetsFromStack(project, h.stackId, ["id11999"]);
  await h.reconcile();
  assert.equal(h.readView().viewedId, "id12000");
  assert.equal(h.total(), 11999);
  h.view("");
  await h.reconcile();
  assert.deepEqual(ids(h.readView().cards), before.filter(id => id !== "id11999"));
  assert.equal(h.readView().nextCursor, null);
  assert.equal(h.drag(), true);
  assert.deepEqual(h.fallbacks, ["stack-changed"]);
});

test("M-R4-1: next from filtered card 10000 lands on the new member, not the cached successor", async t => {
  const h = await largeStack(t, 12000, true);
  h.view("id2001");
  assert.equal(h.readView().cards[9999].id, "id2001");
  await h.add("id12001", 2000.5);
  await h.store.addAssetsToStack(project, h.stackId, ["id12001"]);
  await h.reconcile();
  assert.equal(h.readView().viewedId, "id2001");
  await h.next();
  assert.equal(h.readView().viewedId, "id12001");
  assert.deepEqual(ids(h.readView().cards.slice(9999, 10002)), ["id2001", "id12001", "id2000"]);
  assert.equal(h.total(), 12001);
  assert.deepEqual(h.fallbacks, []);
});

test("M-R4-2: a removed tail member cannot mask a same-batch favorite and media replacement", async t => {
  const h = await largeStack(t, 10003);
  assert.equal(h.readView().cards.at(-2).image_path, "id10002.png");
  assert.equal(h.readView().cards.at(-2).favorite, false);
  await h.store.removeAssetsFromStack(project, h.stackId, ["id10003"]);
  await h.store.toggleFavorite(project, "id10002");
  const updated = await h.store.replaceAssetMedia(project, "id10002", { imagePath: h.imagePath });
  await h.reconcile();
  await h.reconcile();
  assert.equal(h.total(), 10002);
  assert.equal(h.readView().nextCursor, null);
  assert.equal(h.readView().cards.some(row => row.id === "id10003"), false);
  const last = h.readView().cards.at(-1);
  assert.equal(last.id, "id10002");
  assert.equal(last.favorite, true);
  assert.notEqual(updated.asset, "id10002.png");
  assert.equal(last.image_path, updated.image_path);
  assert.equal(h.readView().cards.length, 10002);
  assert.equal(h.drag(), true);
  assert.deepEqual(h.fallbacks, ["stack-changed"]);
});

for (const [count, width] of [[70000, 74], [53000, 96]]) {
  test(`M-R4-3: ${count} loaded IDs of length ${width} never enter the page request`, async t => {
    const h = await fixture(t, ["A", "B", "C"]);
    // Only the old client list determines the size of the retired payload.
    const cards = h.readView().cards;
    cards.length = 0;
    for (let i = 0; i < count; i++) cards.push({ id: String(i).padStart(width, "a") });
    assert.ok(Buffer.byteLength(JSON.stringify({ loadedIds: ids(cards) })) > 5 * 1024 * 1024);
    await h.store.removeAssetsFromStack(project, h.stackId, ["C"]);
    await h.reconcile();
    assert.deepEqual(h.fallbacks, ["stack-changed"]);
    assert.equal(h.requests.length, 1);
    assert.ok(h.requests[0].href.length < 512);
    assert.deepEqual(ids(h.readView().cards), ["A", "B"]);
  });
}
