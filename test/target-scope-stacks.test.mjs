import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { isolatedSourceOptions } from "./helpers/isolated-sources.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const stacks = "/api/asset-stacks";
const gallery = { request: { view: "gallery", scope: "all" } };
const favorites = { request: { view: "gallery", scope: "favorite" } };
const inside = (stackId) => ({ request: { ...gallery.request, stackId, sort: "manual" } });

async function fixture(t, ids, favoriteIds = []) {
  const root = await mkdtemp(join(tmpdir(), "mosa-target-scope-stacks-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const generatedImagesDir = join(root, "generated-images");
  await mkdir(generatedImagesDir);
  const runtime = await startMosaRuntime({
    port: 0, projectRoot: root, libraryDir: join(root, "library"), generatedImagesDir,
    ...isolatedSourceOptions(root),
  });
  t.after(() => runtime.stop());
  assert.equal(runtime.storage, "sqlite");
  async function request(path, body, expected = 200, method = body ? "POST" : "GET") {
    const response = await fetch(runtime.url + path, {
      method,
      headers: { "content-type": "application/json", "x-mosa-client-token": runtime.clientToken },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result)}`);
    return result;
  }
  for (const [index, assetId] of ids.entries()) {
    const imagePath = join(generatedImagesDir, `${assetId}.png`);
    await writeFile(imagePath, await uniquePngBytes(index + 1));
    await request("/api/assets/create", {
      projectId: "default", assetId, imagePath, prompt: `fixture ${assetId}`, favorite: favoriteIds.includes(assetId),
    });
  }
  const create = async (assetIds) => (await request(stacks, { assetIds, scope: gallery }, 201)).stack.id;
  const members = async (id) => (await request(`${stacks}/${id}/assets`)).assets.map((asset) => asset.id);
  async function reject(path, body, method = "POST", code = "TARGET_OUT_OF_SCOPE") {
    assert.equal((await request(path, body, 409, method)).code, code);
  }
  return { request, create, members, reject };
}

test("scoped creation requires every card and whole-stack grouping requires a visible stack node", async (t) => {
  const { request, create, reject } = await fixture(t, ["a", "b", "c", "d"], ["b"]);
  const id = await create(["a", "b"]);
  await reject(stacks, { assetIds: ["c", "d", "a"], scope: gallery });
  const other = await create(["c", "d"]);
  await request("/api/groups", { name: "Work" }, 201);
  const assign = { group: "Work", scope: favorites };
  await reject(`${stacks}/${other}/group`, assign);
  await reject(`${stacks}/missing/group`, assign);
  await reject(`${stacks}/${id}/group`, { ...assign, scope: inside(id) });
  await reject(`${stacks}/${id}/group`, { ...assign, scope: { request: { ...gallery.request, query: "fixture" } } });
  assert.deepEqual((await request("/api/assets?group=Work")).assets, []);
  // Only b matches the filter, but its card represents the whole stack.
  const { stack } = await request(`${stacks}/${id}/group`, assign);
  assert.deepEqual(stack.assetIds, ["a", "b"]);
  assert.deepEqual((await request("/api/assets?group=Work")).assets.map((asset) => asset.id).sort(), ["a", "b"]);
});

test("scoped move and removal report only stale ids and reject an entirely stale selection", async (t) => {
  const { create, request, reject, members } = await fixture(t, ["a", "b", "c", "d", "e", "f"]);
  const source = await create(["a", "b", "c", "d"]);
  const target = await create(["e", "f"]);
  const scope = inside(source);
  const move = { assetIds: ["b", "f"], targetStackId: target, scope };
  const result = await request(`${stacks}/move`, move);
  assert.deepEqual(result.outOfScopeIds, ["f"]);
  assert.deepEqual(result.movedAssetIds, ["b"]);
  assert.deepEqual(result.sources[0].movedAssetIds, ["b"]);
  assert.deepEqual(await members(target), ["e", "f", "b"]);
  await reject(`${stacks}/move`, { ...move, targetStackId: null });
  const remove = { assetIds: ["b", "c"], scope };
  const path = `${stacks}/${source}/assets`;
  const removed = await request(path, remove, 200, "DELETE");
  assert.deepEqual(removed.outOfScopeIds, ["b"]);
  assert.equal(removed.stack.count, 2);
  await reject(path, remove, "DELETE");
  assert.deepEqual(await members(source), ["a", "d"]);
  assert.deepEqual(await members(target), ["e", "f", "b"]);
  const unstack = await request(`${stacks}/move`, {
    assetIds: ["f"], targetStackId: null, scope: { ...gallery, stackOf: { f: target } },
  });
  assert.deepEqual(unstack.outOfScopeIds, []);
  assert.deepEqual(unstack.movedAssetIds, ["f"]);
  const legacy = await request(`${stacks}/move`, { assetIds: ["f"], targetStackId: target });
  assert.equal(Object.hasOwn(legacy, "outOfScopeIds"), false);
  assert.deepEqual(legacy.movedAssetIds, ["f"]);
});

test("drop validates the landing card and the dragged set independently, both on creation and join", async (t) => {
  const { request, reject, members } = await fixture(t, ["a", "b", "c", "d"], ["a", "b", "c"]);
  const path = `${stacks}/drop`;
  const drop = { assetIds: ["b", "d"], targetAssetId: "a", scope: favorites };
  const invalid = await request(path, { ...drop, scope: { ...favorites, stackOf: { c: "missing" } } }, 400);
  assert.equal(invalid.code, "TARGET_SCOPE_INVALID");
  await reject(path, { ...drop, assetIds: ["d"] });
  await reject(path, { ...drop, assetIds: ["b"], targetAssetId: "d" });
  const created = await request(path, drop);
  assert.equal(created.mode, "created");
  assert.deepEqual(created.outOfScopeIds, ["d"]);
  assert.deepEqual(created.movedAssetIds, ["b"]);
  const id = created.stack.id;
  assert.deepEqual(await members(id), ["a", "b"]);
  await reject(path, { ...drop, assetIds: ["c"], targetAssetId: "b" });
  // The loose card this drag aimed at is a stack by now: not the same target.
  await reject(path, { ...drop, assetIds: ["c"] });
  await reject(path, { ...drop, assetIds: ["c"], scope: { ...favorites, stackOf: { a: "missing" } } });
  await reject(path, { ...drop, assetIds: ["d"], targetAssetId: "c", scope: { ...favorites, stackOf: { c: id } } });
  assert.deepEqual(await members(id), ["a", "b"]);
  const joined = await request(path, { ...drop, assetIds: ["d", "c"], scope: { ...favorites, stackOf: { a: id } } });
  assert.equal(joined.mode, "joined");
  assert.deepEqual(joined.outOfScopeIds, ["d"]);
  assert.deepEqual(joined.movedAssetIds, ["c"]);
  assert.deepEqual(joined.previouslyLooseAssetIds, ["c"]);
  assert.deepEqual(await members(id), ["a", "b", "c"]);
});

test("scoped manual move bounds both sides by the actual page cursor and retains A2 stale errors", async (t) => {
  const { request, create, reject, members } = await fixture(t, ["a", "b", "c", "d"], ["a", "b"]);
  const id = await create(["a", "b", "c", "d"]);
  const path = `${stacks}/${id}/move`;
  const { page } = await request(`${stacks}/${id}/assets?limit=3&sort=manual`);
  assert.ok(page.nextCursor);
  const scope = { ...inside(id), loadedThrough: page.nextCursor };
  const move = { assetIds: ["a"], anchorId: "c", placement: "after", scope };
  await reject(path, { ...move, assetIds: ["a", "d"] });
  await reject(path, { ...move, anchorId: "d" });
  await reject(path, { ...move, scope: { request: { ...scope.request, scope: "favorite" }, loadedThrough: null } });
  await reject(path, { ...move, assetIds: ["missing"] }, "POST", "STACK_MOVE_STALE");
  await reject(path, { ...move, anchorId: "missing" }, "POST", "STACK_MOVE_STALE");
  assert.deepEqual(await members(id), ["a", "b", "c", "d"]);
  const result = await request(path, { ...move, cursor: page.nextCursor });
  assert.ok(result.nextCursor);
  assert.deepEqual(await members(id), ["b", "c", "a", "d"]);
  await request(path, { ...move, anchorId: "d", scope: { ...inside(id), loadedThrough: null } });
  assert.deepEqual(await members(id), ["b", "c", "d", "a"]);
});

test("move and drop echo requested spellings for accepted and rejected ids", async (t) => {
  const { request, create, members } = await fixture(t, ["a", "b", "c", "d", "e"]);
  const target = await create(["a", "b"]);
  const moved = await request(stacks + "/move", { targetStackId: target, assetIds: [" c ", "a "], scope: gallery });
  assert.deepEqual(moved.movedAssetIds, [" c "]);
  assert.deepEqual(moved.previouslyLooseAssetIds, [" c "]);
  assert.deepEqual(moved.outOfScopeIds, ["a "]);
  assert.deepEqual(await members(target), ["a", "b", "c"]);
  const dropped = await request(stacks + "/drop", { targetAssetId: "d", assetIds: [" e ", " b"], scope: gallery });
  assert.deepEqual(dropped.movedAssetIds, [" e "]);
  assert.deepEqual(dropped.outOfScopeIds, [" b"]);
  assert.deepEqual(await members(dropped.stack.id), ["d", "e"]);
});

test("a drag sent in several writes is refused once its target sits in another stack", async (t) => {
  const { request, create, members, reject } = await fixture(t, ["t", "a", "b", "u1", "u2"]);
  const flat = { request: { view: "gallery", scope: "all", query: "fixture" } };
  const drop = (assetIds, targetStackId) => ({ assetIds, targetAssetId: "t", targetStackId, scope: flat });
  const first = await request(`${stacks}/drop`, drop(["a"]));
  assert.equal(first.mode, "created");
  const other = await create(["u1", "u2"]);
  await request(`${stacks}/move`, { assetIds: ["t"], targetStackId: other });
  await reject(`${stacks}/drop`, drop(["b"], first.stack.id));
  assert.deepEqual(await members(other), ["u1", "u2", "t"]);
  assert.equal((await request(`${stacks}/drop`, drop(["b"], other))).stack.id, other);
});

test("a member sent late lands before the first of its followers still in the target, in the same write", async (t) => {
  const { request, create, members } = await fixture(t, ["t", "u", "a", "b", "c", "d"]);
  const target = await create(["t", "u"]);
  const drop = (assetIds, placeBefore) => request(`${stacks}/drop`, {
    assetIds, targetAssetId: "t", placeBefore, scope: { ...gallery, stackOf: { t: target } },
  });
  await drop(["b", "c", "d"]);
  await request(`${stacks}/move`, { assetIds: ["b"], targetStackId: null });
  await drop(["a"], { assetId: "a", anchorIds: ["b", "c", "d"] });
  assert.deepEqual(await members(target), ["t", "u", "a", "c", "d"]);
});

test("undo-drop takes a drop back over HTTP and refuses a malformed plan", async (t) => {
  const { request, create, members } = await fixture(t, ["t", "a", "b", "c"]);
  const source = await create(["a", "b", "c"]);
  const result = await request(`${stacks}/drop`, { assetIds: ["a"], targetAssetId: "t", scope: { request: { ...gallery.request, query: "fixture" } } });
  const plan = {
    projectId: "default", stackId: result.stack.id, created: true, targetAssetId: "t", looseAssetIds: [],
    sources: result.sources.map(({ memberIdsBefore, ...entry }) => ({ ...entry, memberIds: memberIdsBefore })),
  };
  await request(`${stacks}/undo-drop`, { ...plan, sources: [{ stackId: source }] }, 400);
  await request(`${stacks}/undo-drop`, plan);
  assert.deepEqual(await members(source), ["a", "b", "c"]);
  await request(`${stacks}/${result.stack.id}/assets`, undefined, 404, "GET");
});
