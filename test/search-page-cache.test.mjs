import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import {
  SEARCH_PAGE_CACHE_MAX_ENTRIES,
  SEARCH_PAGE_CACHE_MAX_ROWS,
  createSearchPageCache,
} from "../lib/sqlite-store/search-page-cache.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const ONE_PIXEL_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+1CBR3wAAAABJRU5ErkJggg==", "base64");

const page = (rows, tag = "") => ({
  assets: Array.from({ length: rows }, (_, index) => ({ id: `${tag}${index}`, prompt: "p".repeat(32) })),
  page: { total: rows, nextCursor: null, limit: rows, sort: "newest" },
});

function manualTimers() {
  const timers = new Set();
  return {
    setTimer(fn) {
      const timer = { fn, unref() {} };
      timers.add(timer);
      return timer;
    },
    clearTimer(timer) {
      timers.delete(timer);
    },
    fire() {
      for (const timer of [...timers]) {
        timers.delete(timer);
        timer.fn();
      }
    },
    get pending() {
      return timers.size;
    },
  };
}

test("search page cache keeps the default bounds small", () => {
  assert.ok(SEARCH_PAGE_CACHE_MAX_ENTRIES <= 16, "entry bound");
  assert.ok(SEARCH_PAGE_CACHE_MAX_ROWS <= 400, "row bound (≈4 gallery pages of 100)");
});

test("search page cache serves private copies and evicts the least recently used page", () => {
  const cache = createSearchPageCache({ maxEntries: 3, maxRows: 1000, idleMs: 0 });
  cache.set("a", 1, 1, page(10, "a"));
  cache.set("b", 1, 1, page(10, "b"));
  cache.set("c", 1, 1, page(10, "c"));

  const hit = cache.get("a", 1, 1);
  assert.equal(hit.assets[0].id, "a0");
  hit.assets[0].id = "mutated";
  assert.equal(cache.get("a", 1, 1).assets[0].id, "a0", "a served page is a copy");

  // "a" was used last, so adding "d" evicts "b".
  cache.set("d", 1, 1, page(10, "d"));
  assert.equal(cache.size, 3);
  assert.equal(cache.get("b", 1, 1), null);
  assert.ok(cache.get("a", 1, 1));
  assert.ok(cache.get("c", 1, 1));
  assert.ok(cache.get("d", 1, 1));
});

test("search page cache bounds the total cached rows and skips oversized pages", () => {
  const cache = createSearchPageCache({ maxEntries: 16, maxRows: 250, idleMs: 0 });
  cache.set("p1", 1, 1, page(100, "p1"));
  cache.set("p2", 1, 1, page(100, "p2"));
  assert.equal(cache.rows, 200);
  cache.set("p3", 1, 1, page(100, "p3"));
  assert.equal(cache.rows, 200, "the oldest page makes room");
  assert.equal(cache.get("p1", 1, 1), null);
  assert.ok(cache.get("p3", 1, 1));

  cache.set("huge", 1, 1, page(251, "huge"));
  assert.equal(cache.get("huge", 1, 1), null, "a page above the row bound is not cached");
  assert.equal(cache.rows, 200, "and does not evict the pages that fit");

  cache.set("p3", 1, 1, page(10, "p3"));
  assert.equal(cache.rows, 110, "replacing a key releases its old rows");
});

test("search page cache drops every page as soon as the revision or data version moves", () => {
  const cache = createSearchPageCache({ idleMs: 0 });
  cache.set("q1", 4, 7, page(20));
  cache.set("q2", 4, 7, page(20));
  assert.equal(cache.size, 2);

  // Another connection wrote: data_version moved. Lookups under the new stamp
  // free the stale pages instead of leaving them until the cache fills.
  assert.equal(cache.get("q1", 4, 8), null);
  assert.equal(cache.size, 0);
  assert.equal(cache.rows, 0);

  cache.set("q1", 4, 8, page(20));
  assert.equal(cache.get("q1", 5, 8), null, "a local revision bump also invalidates");
  assert.equal(cache.size, 0);
});

test("search page cache empties itself after the idle period", () => {
  const timers = manualTimers();
  const cache = createSearchPageCache({ idleMs: 1000, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  cache.set("q", 1, 1, page(50));
  assert.equal(timers.pending, 1);
  assert.ok(cache.get("q", 1, 1));
  assert.equal(timers.pending, 1, "each lookup re-arms a single idle timer");
  timers.fire();
  assert.equal(cache.size, 0);
  assert.equal(cache.rows, 0);
  assert.equal(cache.get("q", 1, 1), null);
  assert.equal(timers.pending, 0, "an empty cache arms no timer");
});

test("search pages stay correct across many queries and writes from another connection", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-search-page-cache-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const projectRoot = join(root, "project");
  const libraryDir = join(root, "library");
  const sourcePath = join(projectRoot, "generated-images", "fixture.png");
  await mkdir(join(projectRoot, "generated-images"), { recursive: true });
  await writeFile(sourcePath, ONE_PIXEL_PNG);
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  t.after(() => store.close());

  for (let index = 0; index < 6; index += 1) {
    await store.createAsset({ assetId: `lantern-${index}`, imagePath: sourcePath, prompt: `paper lantern festival scene ${index}` });
  }
  // More distinct cached pages than the entry bound.
  for (let round = 0; round < SEARCH_PAGE_CACHE_MAX_ENTRIES + 4; round += 1) {
    const result = await store.listAssetPage({ projectId: "default", query: "lantern", sort: "newest", limit: 1 + (round % 5) });
    assert.equal(result.page.total, 6);
  }
  const before = await store.listAssetPage({ projectId: "default", query: "lantern", sort: "newest", limit: 10 });
  assert.equal(before.assets.length, 6);

  // Another process (MCP, background capture) changes a matching asset's prompt.
  const other = new Database(join(libraryDir, "mosa.db"));
  try {
    other.prepare("UPDATE assets SET deleted_at = ? WHERE project_id = 'default' AND id = 'lantern-0'").run(new Date().toISOString());
  } finally {
    other.close();
  }
  const after = await store.listAssetPage({ projectId: "default", query: "lantern", sort: "newest", limit: 10 });
  assert.deepEqual(after.assets.map((asset) => asset.id).sort(), ["lantern-1", "lantern-2", "lantern-3", "lantern-4", "lantern-5"],
    "a write from another connection is never answered from a cached page");
});
