import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

const headers = (runtime) => ({ "content-type": "application/json", "x-mosa-client-token": runtime.clientToken });

async function startRuntime(t, ids) {
  const root = await mkdtemp(join(tmpdir(), "mosa-batch-trash-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const generated = join(root, "generated-images");
  await mkdir(generated, { recursive: true });
  for (let index = 0; index < ids.length; index += 1) {
    await writeFile(join(generated, `${ids[index]}.png`), await uniquePngBytes(index + 1));
  }
  const runtime = await startMosaRuntime({
    port: 0,
    projectRoot: root,
    libraryDir: join(root, "library"),
    generatedImagesDir: generated,
    codexImagesDir: join(root, "codex-images"),
    codexSessionsDir: join(root, "sessions"),
    codexThreadHistoryDir: join(root, "codex-thread-history"),
    grokSessionsDir: join(root, "grok-sessions"),
    cowartCanvasDir: join(root, "cowart-data"),
    cowartRegistryPath: join(root, "state", "cowart-projects.json"),
  });
  t.after(() => runtime.stop());
  const post = async (path, body) => {
    const response = await fetch(`${runtime.url}${path}`, { method: "POST", headers: headers(runtime), body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() };
  };
  const create = async (id, extra = {}) => {
    const { status, json } = await post("/api/assets/create", {
      projectId: "default", assetId: id, imagePath: join(generated, `${id}.png`), prompt: `batch prompt ${id}`, ...extra,
    });
    assert.equal(status, 200);
    return json.asset;
  };
  const changes = async (since) => (await (await fetch(`${runtime.url}/api/library-changes?project=default&since=${since}`)).json());
  const list = async (query) => (await (await fetch(`${runtime.url}/api/assets?project=default&limit=100${query}`)).json()).assets.map((asset) => asset.id).sort();
  return { runtime, post, create, list, generated, changes };
}

test("batch restore brings trashed assets back in one request and keeps them searchable", async (t) => {
  const ids = ["a", "b", "c", "d"];
  const { post, create, list, changes } = await startRuntime(t, ids);
  for (const id of ids) await create(id);

  const trashed = await post("/api/assets/batch", { action: "trash", projectId: "default", assetIds: ids });
  assert.equal(trashed.status, 200);
  assert.deepEqual(trashed.json.results.map((item) => [item.id, item.trashed]), ids.map((id) => [id, true]));
  assert.deepEqual(await list(""), []);
  assert.deepEqual(await list("&trash=1"), ids);
  assert.deepEqual(await list("&q=batch"), []);

  const before = (await changes(0)).currentRevision;
  const restored = await post("/api/assets/batch", { action: "restore", projectId: "default", assetIds: [...ids, "a"] });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.partial, false);
  assert.deepEqual(restored.json.results.map((item) => [item.id, item.restored]), ids.map((id) => [id, true]));
  assert.deepEqual(await list(""), ids);
  assert.deepEqual(await list("&trash=1"), []);
  assert.deepEqual(await list("&q=batch"), ids, "the search index is rebuilt for every restored asset");

  // Every asset has its own revision and change record, as when restored one
  // by one: a journal pruned into the middle of a batch is then detectable.
  const delta = await changes(before);
  assert.equal(delta.currentRevision, before + ids.length);
  assert.equal(new Set(delta.changes.map((change) => change.revision)).size, ids.length);
  assert.deepEqual(delta.changes.filter((change) => change.kind === "asset-restored").map((change) => change.entityId).sort(), ids);
});

test("batch restore reports a missing asset without blocking the others and accepts active ones", async (t) => {
  const { post, create, list } = await startRuntime(t, ["a", "b", "c"]);
  for (const id of ["a", "b", "c"]) await create(id);
  await post("/api/assets/batch", { action: "trash", projectId: "default", assetIds: ["a", "b"] });

  const restored = await post("/api/assets/batch", { action: "restore", projectId: "default", assetIds: ["a", "ghost", "b", "c"] });
  assert.equal(restored.status, 207);
  assert.equal(restored.json.partial, true);
  const byId = new Map(restored.json.results.map((item) => [item.id, item]));
  assert.equal(byId.get("a").restored, true);
  assert.equal(byId.get("b").restored, true);
  assert.equal(byId.get("c").restored, true, "an asset that is not in Trash counts as restored");
  assert.equal(byId.get("ghost").ok, false);
  assert.equal(typeof byId.get("ghost").code, "string");
  assert.deepEqual(await list(""), ["a", "b", "c"]);
});

test("batch restore returns stack members to their stack and clears the trash reason", async (t) => {
  const { runtime, post, create, list } = await startRuntime(t, ["a", "b", "c", "d"]);
  for (const id of ["a", "b", "c", "d"]) await create(id);
  const stack = (await post("/api/asset-stacks", { projectId: "default", assetIds: ["a", "b", "c"], coverAssetId: "a" })).json.stack;

  await post("/api/assets/batch", { action: "trash", projectId: "default", assetIds: ["b", "c"] });
  const members = async () => (await (await fetch(`${runtime.url}/api/asset-stacks/${encodeURIComponent(stack.id)}/assets?project=default&limit=50`)).json());
  assert.equal((await list("")).includes("b"), false);

  await post("/api/assets/batch", { action: "restore", projectId: "default", assetIds: ["b", "c"] });
  assert.deepEqual((await members()).assets.map((asset) => asset.id).sort(), ["a", "b", "c"]);
  assert.deepEqual(await list(""), ["a", "b", "c", "d"]);

  // The archive action records a reason; restoring clears it.
  await post("/api/assets/batch", { action: "archive", projectId: "default", assetIds: ["d"] });
  const trashedD = (await (await fetch(`${runtime.url}/api/assets?project=default&trash=1&limit=10`)).json()).assets.find((asset) => asset.id === "d");
  assert.equal(trashedD.trash_reason?.code, "batch");
  await post("/api/assets/batch", { action: "restore", projectId: "default", assetIds: ["d"] });
  const restoredD = await (await fetch(`${runtime.url}/api/assets/default/d`)).json();
  assert.equal(restoredD.asset?.trash_reason ?? restoredD.trash_reason, undefined);
});

test("batch trash isolates a failing version parent and commits the rest, one revision per asset", async (t) => {
  const { post, create, list, generated, changes } = await startRuntime(t, ["p", "q", "r"]);
  const parent = await create("p");
  await create("q");
  await create("r");
  const child = await post(`/api/assets/default/${encodeURIComponent(parent.id)}/versions`, {
    assetId: "p-child", imagePath: join(generated, "p.png"), version_change: "child",
  });
  assert.ok([200, 201].includes(child.status), `child created (${child.status})`);

  const before = (await changes(0)).currentRevision;
  // Parent alone while its child is active: only that item fails.
  const trashed = await post("/api/assets/batch", { action: "trash", projectId: "default", assetIds: ["p", "q", "r"] });
  assert.equal(trashed.status, 207);
  const byId = new Map(trashed.json.results.map((item) => [item.id, item]));
  assert.equal(byId.get("p").ok, false);
  assert.equal(byId.get("p").code, "VERSION_PARENT_HAS_CHILDREN");
  assert.equal(byId.get("q").trashed, true);
  assert.equal(byId.get("r").trashed, true);
  assert.equal((await changes(before)).currentRevision, before + 2, "one revision per trashed asset, none for the failed one");
  assert.equal((await list("")).includes("p"), true);
  assert.equal((await list("")).includes("q"), false);
});

test("a blank id fails alone in a batch restore and does not block the valid ones", async (t) => {
  const { post, create, list } = await startRuntime(t, ["a", "b"]);
  for (const id of ["a", "b"]) await create(id);
  await post("/api/assets/batch", { action: "trash", projectId: "default", assetIds: ["a", "b"] });
  const restored = await post("/api/assets/batch", { action: "restore", projectId: "default", assetIds: ["a", " ", "b", ""] });
  assert.equal(restored.status, 207);
  assert.equal(restored.json.partial, true);
  assert.deepEqual(restored.json.results.map((item) => [item.id, item.restored === true]), [["a", true], [" ", false], ["b", true], ["", false]]);
  assert.deepEqual(await list(""), ["a", "b"]);
});
