import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

test("navigation counts stay exact across scan windows and the scan yields to the event loop", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mosa-nav-yield-"));
  deferTestPathRemoval(dir, { recursive: true, force: true });
  const projectRoot = join(dir, "project");
  const generated = join(projectRoot, "generated-images");
  await mkdir(generated, { recursive: true });
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir: join(dir, "library") });
  t.after(() => store.close());

  // More than two scan windows (256 rowids each) with every kind of row.
  const total = 560;
  const ids = [];
  for (let index = 0; index < total; index += 1) {
    const imagePath = join(generated, `n${index}.png`);
    await writeFile(imagePath, await uniquePngBytes(index + 1));
    const asset = await store.createAsset({ projectId: "default", assetId: `n${index}`, imagePath, prompt: `nav ${index}` });
    ids.push(asset.id);
  }
  for (let index = 0; index < 40; index += 1) await store.toggleFavorite("default", ids[index * 3]);
  const trashed = ids.slice(300, 390);
  await store.deleteAssets("default", trashed);

  const navigation = await store.listNavigationStats("default");
  assert.equal(navigation.total, total - trashed.length);
  assert.equal(navigation.trash, trashed.length);
  assert.equal(navigation.favorites, 40);
  assert.equal(navigation.unorganized, total - trashed.length - 40);

  // Not served from the cache: change a row, then count how many event-loop
  // turns other work gets while the scan runs.
  await store.toggleFavorite("default", ids[1]);
  let turns = 0;
  let scanning = true;
  const tick = () => { turns += 1; if (scanning) setImmediate(tick); };
  setImmediate(tick);
  const second = await store.listNavigationStats("default");
  scanning = false;
  assert.equal(second.favorites, 41);
  assert.ok(turns >= 2, `scan should yield to the event loop between windows (turns=${turns})`);

  // Concurrent callers share one scan and get independent copies.
  await store.toggleFavorite("default", ids[2]);
  const [a, b] = await Promise.all([store.listNavigationStats("default"), store.listNavigationStats("default")]);
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  assert.equal(a.favorites, 42);
});
