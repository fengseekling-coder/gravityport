import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase, SQLITE_PAGE_CACHE_KIB } from "../lib/sqlite-store/schema.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

// 2026-12 memory audit: the launch-time statistics scan fills any page cache,
// so its size is paid in full by the App, the background runtime and every
// MCP process. 8 MB measured the same page latencies as 20 MB.
test("every library connection uses an 8 MB page cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-page-cache-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  assert.equal(SQLITE_PAGE_CACHE_KIB, 8000);
  const database = openDatabase(join(root, "mosa.db"));
  try {
    assert.equal(database.pragma("cache_size", { simple: true }), -8000);
    assert.equal(database.pragma("temp_store", { simple: true }), 2, "temp tables stay in memory");
  } finally {
    database.close();
  }
});
