import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { warmMcpSearchPath } from "../lib/mcp-server/search-warmup.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

async function openStore(t) {
  const dir = await mkdtemp(join(tmpdir(), "mosa-mcp-warm-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const generated = join(projectRoot, "generated-images");
  await mkdir(generated, { recursive: true });
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir: join(dir, "library") });
  t.after(() => store.close());
  return { store, generated };
}

function spyOnPages(store) {
  const queries = [];
  const original = store.listAssetPage.bind(store);
  store.listAssetPage = async (options) => {
    queries.push(options);
    return original(options);
  };
  return queries;
}

test("warm-up searches with a word taken from the newest asset", async (t) => {
  const { store, generated } = await openStore(t);
  const imagePath = join(generated, "w.png");
  await writeFile(imagePath, await uniquePngBytes(7));
  await store.createAsset({ projectId: "default", assetId: "w", imagePath, prompt: "sunrise over quiet harbor" });
  const queries = spyOnPages(store);

  assert.equal(await warmMcpSearchPath({ store }), true);
  const searched = queries.filter((entry) => entry.query);
  assert.equal(searched.length, 1, "exactly one search runs");
  assert.equal(searched[0].query, "sunrise");
  assert.equal(searched[0].includeTotal, true, "same shape as an asset_search call");
});

test("warm-up is skipped for an empty library, a closed store and a failing store", async (t) => {
  const { store } = await openStore(t);
  const queries = spyOnPages(store);
  assert.equal(await warmMcpSearchPath({ store }), false, "empty library");
  assert.equal(queries.filter((entry) => entry.query).length, 0);

  assert.equal(await warmMcpSearchPath({ store, isClosed: () => true }), false, "closed store");
  assert.equal(await warmMcpSearchPath({ store: null }), false, "no library open");
  assert.equal(await warmMcpSearchPath({ store: { storageKind: "json", listAssetPage: async () => ({ assets: [] }) } }), false, "legacy JSON store");
  const failing = { storageKind: "sqlite", listAssetPage: async () => { throw new Error("database connection is not open"); } };
  assert.equal(await warmMcpSearchPath({ store: failing }), false, "errors never escape");
});
