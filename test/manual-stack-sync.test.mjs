import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import test, { before } from "node:test";
import { handleAssetRoute } from "../lib/api/asset-routes.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { appFragment } from "./helpers/app-fragment.mjs";

const root = resolve(import.meta.dirname, "..");
const project = "default";
const ids = rows => rows.map(row => row.id);
let createLibrarySync, parseRevisionCounter, gallery;
before(async () => {
  const out = await mkdtemp(join(tmpdir(), "gp-stack-sync-js-"));
  deferTestPathRemoval(out, { recursive: true, force: true });
  execFileSync(join(root, "node_modules/.bin/tsc"), [
    join(root, "web/gravityport/src/library-sync.ts"), "--outDir", out,
    "--module", "commonjs", "--target", "es2022", "--skipLibCheck",
  ]);
  ({ createLibrarySync, parseRevisionCounter } = await import(join(out, "library-sync.js")));
  gallery = await import(join(out, "gallery-reconcile.js"));
});

async function fixture(t, members, auto = false, limit = 100) {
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
    project, stackId, active: "所有素材", debouncedQuery: "", assetType: "all", sortOrder: "newest",
    scope: "all", mediaKind: "all", source: "", group: "", learningLibraryId: "",
    assetsRef: { current: [] }, nextCursorRef: { current: null }, viewKeyRef: { current: "stack" },
    loadGenerationRef: { current: 1 }, syncViewProviderRef: {}, selected: "", preview: false,
  };
  const start = "const manualStack =";
  const buildQuery = appFragment(start, "// ── Review 2-6:", scope, "buildQuery");
  const gallerySort = buildQuery().sort;
  appFragment("syncViewProviderRef.current = ():", "syncHooksRef.current =", { ...scope, gallerySort }, "null");
  const readView = scope.syncViewProviderRef.current;
  const fetchAssetPage = async (query, { cursor } = {}) => {
    assert.equal(query.sort, "manual");
    assert.equal(query.cursor, cursor);
    const result = await store.listAssetStackAssets(query.project, query.stackId, { sort: query.sort, cursor, limit, cardRows: true });
    return { assets: result.assets, ...result.page, revision: await store.libraryRevision() };
  };
  const firstPage = async () => {
    const result = await fetchAssetPage(buildQuery());
    scope.assetsRef.current = result.assets;
    scope.nextCursorRef.current = result.nextCursor;
  };
  await firstPage();
  const fallbacks = [];
  const reorderDuringRead = [];
  const sync = createLibrarySync({
    readView, readMutationState: () => ({ pending: 0, epoch: 0 }), isPaused: () => false,
    fetchRevision: () => store.libraryRevision(),
    fetchChanges: (p, since) => store.listLibraryChangesSince(p, since),
    fetchRows: (q, assetIds, boundaryCursor) => {
      reorderDuringRead.push(sync.canReorderStack());
      return store.listGalleryRowsForAssets({
        projectId: q.project, stackId: q.stackId, sort: q.sort, boundaryCursor, cardRows: true,
      }, assetIds);
    },
    hooks: () => ({
      onCommit: commit => { scope.assetsRef.current = commit.cards; },
      onFallback: reason => fallbacks.push(reason),
    }),
  });
  t.after(() => sync.dispose());
  await sync.ensureBaseline(project);
  const page = appFragment("const loadNextPage =", "const fetchNextPage =", {
    ...scope, buildQuery, fetchAssetPage, parseRevisionCounter,
    mergeNextPage: gallery.mergeNextPage, pageTotalIsCurrent: gallery.pageTotalIsCurrent,
    librarySyncRef: { current: sync }, readMutationState: () => ({ epoch: 0 }),
    loadingMoreRef: {}, galleryLoadingRef: {}, paginationAbortRef: {}, removedLocallyRef: { current: new Set() },
    setLoadingMore() {}, setAssets() {}, setNextCursor() {}, setPageTotal() {},
    notify: assert.fail, errorMessage: error => error.message, language: "zh",
  }, "loadNextPage");
  const reconcile = async () => {
    assert.equal(readView().query.sort, "manual");
    sync.schedule();
    for (let i = 0; sync.stats().inFlight && i < 500; i++) await new Promise(resolve => setTimeout(resolve, 4));
    assert.equal(sync.stats().inFlight, undefined);
    assert.equal(sync.stats().lastError, undefined);
    if (fallbacks.length) {
      assert.deepEqual(fallbacks.splice(0), ["stack-window"]);
      await sync.ensureBaseline(project);
      await firstPage();
    }
  };
  return { store, stackId, add, reconcile, readView, page, reorderDuringRead, sync };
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
  assert.equal(reorderDuringRead.length, 0, "never send a rows request bounded by the stale cursor");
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

async function stackRequest(store, stackId, params) {
  let result;
  const res = { setHeader() {}, end(body) { result = JSON.parse(body); } };
  await handleAssetRoute({
    req: { method: "GET" }, res, context: { store },
    url: new URL(`http://test.invalid/api/asset-stacks/${stackId}/assets?${params}`),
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
