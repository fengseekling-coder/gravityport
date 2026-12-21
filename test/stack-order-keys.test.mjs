// A2: stack member order keys. The invariant every incremental client relies
// on: a member's order key never changes unless the same write journals that
// member. Plus the move endpoint's semantics (one transaction, relative
// placement, stale refusal), the layout primitive, legacy dense stacks, and
// the paging properties the review rounds broke (M1, M-R2-3).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import {
  applyStackOrder,
  placeBetween,
  STACK_POSITION_MAX,
  STACK_TAIL_RESERVE,
  STACK_POSITION_BASE,
  STACK_POSITION_GAP,
  STACK_POSITION_QUANTUM,
} from "../lib/sqlite-store/stack-order.mjs";
import { respaceDenseStackPositionsBatched } from "../lib/sqlite-store/derived-repair.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+1CBR3wAAAABJRU5ErkJggg==",
  "base64",
);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "mosa-stack-order-keys-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const projectRoot = join(root, "project");
  const libraryDir = join(root, "library");
  const generatedDir = join(projectRoot, "generated-images");
  await mkdir(generatedDir, { recursive: true });
  const sourcePath = join(generatedDir, "fixture.png");
  await writeFile(sourcePath, ONE_PIXEL_PNG);
  const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  const raw = new Database(sqliteDatabasePath(libraryDir));
  t.after(() => {
    raw.close();
    store.close();
  });
  let counter = 0;
  const newAsset = async (extra = {}) => {
    counter += 1;
    const assetId = extra.assetId || `a${String(counter).padStart(4, "0")}`;
    await store.createAsset({
      assetId,
      imagePath: sourcePath,
      prompt: `fixture ${assetId}`,
      created_at: extra.createdAt || new Date(Date.UTC(2026, 0, 1, 0, 0, counter)).toISOString(),
      source: extra.source || { type: "local-file" },
    });
    return assetId;
  };
  const keys = (stackId) => new Map(raw.prepare(
    "SELECT asset_id, position FROM asset_stack_members WHERE project_id = 'default' AND stack_id = ? ORDER BY position, asset_id",
  ).all(stackId).map((row) => [row.asset_id, Number(row.position)]));
  const order = async (stackId) => (await store.listAssetStackAssets("default", stackId)).assets.map((asset) => asset.id);
  const revision = () => Number(raw.prepare("SELECT value FROM library_meta WHERE key = 'library_revision'").get()?.value || 0);
  const journalSince = async (since) => (await store.listLibraryChangesSince("default", since)).changes;
  return { store, raw, newAsset, keys, order, revision, journalSince, sourcePath };
}

/** Every member whose key changed between two snapshots — or that joined or
 * left the stack — must be listed by a journal record written in between. */
function assertKeyChangesJournaled(before, after, changes, label) {
  const listed = new Set(changes.flatMap((change) => change.assetIds || []));
  for (const [id, key] of after) {
    if (before.has(id) && before.get(id) !== key) {
      assert.ok(listed.has(id), `${label}: ${id} changed key ${before.get(id)} → ${key} without a journal record`);
    }
    if (!before.has(id)) assert.ok(listed.has(id), `${label}: ${id} joined at ${key} without a journal record`);
  }
  for (const id of before.keys()) {
    if (!after.has(id)) assert.ok(listed.has(id), `${label}: ${id} left the stack without a journal record`);
  }
}

test("A2 review-2 M1: two 700-member moves into one tight gap re-key the movers and a neighbour or two", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE asset_stack_members (project_id TEXT, stack_id TEXT, asset_id TEXT, position INTEGER, UNIQUE (project_id, stack_id, position))");
  const insert = db.prepare("INSERT INTO asset_stack_members VALUES ('p', 's', ?, ?)");
  const ids = Array.from({ length: 5000 }, (_, index) => `m${String(index).padStart(4, "0")}`);
  ids.forEach((id, index) => insert.run(id, STACK_POSITION_BASE + STACK_POSITION_GAP * index));
  const read = () => db.prepare("SELECT asset_id, position FROM asset_stack_members ORDER BY position").all();
  const move = (order, block, anchorId, placement) => {
    const moving = new Set(block);
    const rest = order.filter((id) => !moving.has(id));
    const at = rest.indexOf(anchorId) + (placement === "after" ? 1 : 0);
    rest.splice(at, 0, ...block);
    return rest;
  };
  const [a, b] = [ids[1500], ids[1501]];
  let order = move(ids, ids.slice(-700), b, "before");
  const first = applyStackOrder(db, "p", "s", order);
  assert.equal(first.length, 700);
  order = move(order, order.slice(-700), a, "after");
  const second = applyStackOrder(db, "p", "s", order);
  assert.ok(second.length <= 703, `the second move re-keyed ${second.length} members`);
  const rows = read();
  assert.deepEqual(rows.map((row) => row.asset_id), order);
  assert.ok(rows.every((row, index) => row.position % STACK_POSITION_QUANTUM === 0 && (index === 0 || row.position > rows[index - 1].position)));
  db.close();
});

test("A2 review-2 M5: the top member keeps the older builds' append band clear, after moves and removals", async (t) => {
  const { store, raw, newAsset, keys, revision, journalSince } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 12; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const topGap = () => {
    const values = [...keys(stack.id).values()].sort((a, b) => a - b);
    return values[values.length - 1] - values[values.length - 2];
  };
  // Bisect the gap below B (the second member) again and again, then move a
  // member to just before the last one: both crowd keys together.
  let order = (await store.listAssetStackAssets("default", stack.id)).assets.map((asset) => asset.id);
  const b = order[1];
  for (let round = 0; round < 6; round += 1) {
    order = (await store.listAssetStackAssets("default", stack.id)).assets.map((asset) => asset.id);
    await store.moveAssetStackMembers("default", stack.id, [order[order.length - 1]], b, "before");
  }
  for (let round = 0; round < 6; round += 1) {
    order = (await store.listAssetStackAssets("default", stack.id)).assets.map((asset) => asset.id);
    await store.moveAssetStackMembers("default", stack.id, [order[2]], order[order.length - 1], "before");
  }
  assert.ok(topGap() > STACK_TAIL_RESERVE, `after moves the top gap is ${topGap()}`);
  // Remove every member after B: B becomes the top, right above a crowd.
  order = (await store.listAssetStackAssets("default", stack.id)).assets.map((asset) => asset.id);
  const before = keys(stack.id);
  const since = revision();
  await store.removeAssetsFromStack("default", stack.id, order.slice(order.indexOf(b) + 1));
  assert.ok(topGap() > STACK_TAIL_RESERVE, `after the removal the top gap is ${topGap()}`);
  assertKeyChangesJournaled(before, keys(stack.id), await journalSince(since), "tail clear");
  // An older build appends at MAX + k and, on reorder, shifts the visible
  // members by +1000000 while a trashed one keeps its key. The trashed
  // appended member most likely to collide sits 1000000 above the second key.
  const values = [...keys(stack.id).values()].sort((x, y) => x - y);
  const top = values[values.length - 1];
  const k = Math.max(1, values[values.length - 2] + 1_000_000 - top);
  const hidden = await newAsset();
  raw.prepare("INSERT INTO asset_stack_members (project_id, stack_id, asset_id, position, added_at) VALUES ('default', ?, ?, ?, '2026-01-01T00:00:00.000Z')")
    .run(stack.id, hidden, top + k);
  raw.prepare("UPDATE assets SET deleted_at = '2026-01-02T00:00:00.000Z' WHERE project_id = 'default' AND id = ?").run(hidden);
  assert.doesNotThrow(() => raw.prepare(`
    UPDATE asset_stack_members SET position = position + 1000000
    WHERE project_id = 'default' AND stack_id = ?
      AND asset_id IN (SELECT id FROM assets WHERE project_id = 'default' AND archived = 0 AND deleted_at IS NULL)
  `).run(stack.id), "the older build's reorder shift collides with nothing");
});

test("A2 review-3 M7: an empty removal writes no key and no revision", async (t) => {
  const { store, raw, newAsset, keys, revision } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 3; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  // Legacy dense keys: the tail clear would re-key the top member.
  ids.forEach((id, index) => raw.prepare("UPDATE asset_stack_members SET position = ? WHERE project_id = 'default' AND asset_id = ?").run(index, id));
  const before = keys(stack.id);
  const since = revision();
  await store.removeAssetsFromStack("default", stack.id, []);
  assert.deepEqual(keys(stack.id), before);
  assert.equal(revision(), since);
});

test("A2 review-3 M6: widening picks the side with the fewest members, not always the left", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE asset_stack_members (project_id TEXT, stack_id TEXT, asset_id TEXT, position INTEGER, UNIQUE (project_id, stack_id, position))");
  const insert = db.prepare("INSERT INTO asset_stack_members VALUES ('p', 's', ?, ?)");
  const ids = Array.from({ length: 10000 }, (_, index) => `m${String(index).padStart(5, "0")}`);
  ids.forEach((id, index) => insert.run(id, STACK_POSITION_BASE + STACK_POSITION_GAP * index));
  const move = (order, block, anchorId, placement) => {
    const moving = new Set(block);
    const rest = order.filter((id) => !moving.has(id));
    rest.splice(rest.indexOf(anchorId) + (placement === "after" ? 1 : 0), 0, ...block);
    return rest;
  };
  // The review's construction: a dense run of single grid slots, then 100
  // members dropped near its right end.
  let order = move(ids, ids.slice(-1023), ids[1501], "before");
  const block1 = order.slice(1501, 1501 + 1023);
  applyStackOrder(db, "p", "s", order);
  const block2 = order.slice(-1905);
  order = move(order, block2, block1[512], "before");
  applyStackOrder(db, "p", "s", order);
  order = move(order, order.slice(-100), block2[1890], "after");
  const changed = applyStackOrder(db, "p", "s", order);
  assert.ok(changed.length <= 200, `100 dropped members re-keyed ${changed.length}`);
  const rows = db.prepare("SELECT asset_id, position FROM asset_stack_members ORDER BY position").all();
  assert.deepEqual(rows.map((row) => row.asset_id), order);
  assert.ok(rows.every((row) => row.position % STACK_POSITION_QUANTUM === 0));
  db.close();
});

/** Keys BASE + 128·k for the review-4 M1 shape: two dense runs of `m` single
 * grid slots, with X far left and Y, Z far right. Dragging [X, 1, 3, Y, Z]
 * after 0 leaves two dirty runs; widening the first one past 3 drags in Y
 * and Z and loses room, which the old one-pointer search assumed never
 * happens. */
function review4M1Keys(m) {
  const steps = [-200000, -(m + 3), -(m + 1)];
  for (let k = -(m - 1); k <= 0; k += 1) steps.push(k);
  steps.push(1, 3);
  for (let k = 4; k <= m + 5; k += 1) steps.push(k);
  steps.push(m + 8, 200000, 400000, 600000);
  const name = (k) => (k === -200000 ? "X" : k === 400000 ? "Y" : k === 600000 ? "Z" : `k${k}`);
  return steps.map((k) => [name(k), STACK_POSITION_BASE + STACK_POSITION_QUANTUM * k]);
}

function dropAfter(order, block, anchorId) {
  const moving = new Set(block);
  const rest = order.filter((id) => !moving.has(id));
  rest.splice(rest.indexOf(anchorId) + 1, 0, ...block);
  return rest;
}

test("A2 review-4 M1: five members dropped across two dense runs re-key one run's worth, not both", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE asset_stack_members (project_id TEXT, stack_id TEXT, asset_id TEXT, position INTEGER, UNIQUE (project_id, stack_id, position))");
  const insert = db.prepare("INSERT INTO asset_stack_members VALUES ('p', 's', ?, ?)");
  const members = review4M1Keys(1000);
  for (const [id, key] of members) insert.run(id, key);
  const order = dropAfter(members.map(([id]) => id), ["X", "k1", "k3", "Y", "Z"], "k0");
  const changed = applyStackOrder(db, "p", "s", order);
  // One dense run has to open up (~1000 members); the old search opened both.
  assert.ok(changed.length <= 1010, `5 dragged members re-keyed ${changed.length}`);
  const rows = db.prepare("SELECT asset_id, position FROM asset_stack_members ORDER BY position").all();
  assert.deepEqual(rows.map((row) => row.asset_id), order);
  assert.ok(rows.every((row) => row.position % STACK_POSITION_QUANTUM === 0));
  db.close();
});

test("A2 review-5 M1: six members over two dense runs re-key one run's worth, not each run's", () => {
  // Two dirty runs (X W, Y Z); the cheapest fix for each alone opens a
  // different dense run, together 2007 keys. One run's worth (~1008) holds both.
  const db = new Database(":memory:");
  db.exec("CREATE TABLE asset_stack_members (project_id TEXT, stack_id TEXT, asset_id TEXT, position INTEGER, UNIQUE (project_id, stack_id, position))");
  const insert = db.prepare("INSERT INTO asset_stack_members VALUES ('p', 's', ?, ?)");
  const steps = [-200001, -200000];
  for (let k = -1010; k <= -1001; k += 1) steps.push(k);
  for (let k = -999; k <= 0; k += 1) steps.push(k);
  steps.push(1, 3);
  for (let k = 4; k <= 1005; k += 1) steps.push(k);
  steps.push(1009, 200000, 400000, 600000);
  const names = { [-200001]: "X", [-200000]: "W", 400000: "Y", 600000: "Z" };
  const members = steps.map((k) => [names[k] || `k${k}`, STACK_POSITION_BASE + STACK_POSITION_QUANTUM * k]);
  for (const [id, key] of members) insert.run(id, key);
  const order = dropAfter(members.map(([id]) => id), ["X", "W", "k1", "k3", "Y", "Z"], "k0");
  const changed = applyStackOrder(db, "p", "s", order);
  assert.ok(changed.length <= 1010, `6 dragged members re-keyed ${changed.length}`);
  const rows = db.prepare("SELECT asset_id FROM asset_stack_members ORDER BY position").all();
  assert.deepEqual(rows.map((row) => row.asset_id), order);
  db.close();
});

test("A2 review-5 M1: random stacks keep exactly as many keys as an exhaustive search allows", () => {
  // Small stacks with dense clusters, shuffled so gaps overflow. The
  // reference tries every subset of members that could keep their keys,
  // judging room with placeBetween itself, and takes the largest feasible.
  let seed = 11;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const Q = STACK_POSITION_QUANTUM;
  let overflowing = 0;
  for (let round = 0; round < 600; round += 1) {
    const length = 3 + Math.floor(random() * 8);
    const keys = [];
    let key = Math.floor(random() * 3) * Q;
    for (let index = 0; index < length; index += 1) {
      key += Q * (1 + (random() < 0.75 ? 0 : Math.floor(random() * 3)));
      keys.push(key);
    }
    const ids = keys.map((_, index) => `m${index}`);
    // A far top member keeps the tail band out of the comparison.
    ids.push("top");
    keys.push(key + 400000 * Q);
    const desired = ids.slice(0, -1);
    for (let index = desired.length - 1; index > 0; index -= 1) {
      if (random() < 0.5) continue;
      const other = Math.floor(random() * (index + 1));
      [desired[index], desired[other]] = [desired[other], desired[index]];
    }
    desired.push("top");
    const keyOf = new Map(ids.map((id, index) => [id, keys[index]]));
    let best = 0;
    for (let mask = 0; mask < 1 << desired.length; mask += 1) {
      const chosen = [];
      for (let index = 0; index < desired.length; index += 1) if (mask & (1 << index)) chosen.push(index);
      if (chosen.length <= best) continue;
      let feasible = true;
      let previous = -1;
      let previousKey = -1;
      for (const index of [...chosen, desired.length]) {
        const hi = index < desired.length ? keyOf.get(desired[index]) : Infinity;
        if (hi <= previousKey) { feasible = false; break; }
        const count = index - previous - 1;
        if (count > 0 && !placeBetween(previousKey, hi, count)) { feasible = false; break; }
        previous = index;
        previousKey = hi;
      }
      if (feasible) best = chosen.length;
    }
    const db = new Database(":memory:");
    db.exec("CREATE TABLE asset_stack_members (project_id TEXT, stack_id TEXT, asset_id TEXT, position INTEGER, UNIQUE (project_id, stack_id, position))");
    const insert = db.prepare("INSERT INTO asset_stack_members VALUES ('p', 's', ?, ?)");
    for (const id of ids) insert.run(id, keyOf.get(id));
    const changed = applyStackOrder(db, "p", "s", desired);
    const rows = db.prepare("SELECT asset_id FROM asset_stack_members ORDER BY position").all();
    db.close();
    assert.deepEqual(rows.map((row) => row.asset_id), desired, `round ${round}`);
    assert.equal(desired.length - changed.length, best, `round ${round}: keys ${keys} order ${desired}`);
    // Rounds where the longest increasing run of current keys does not fit
    // its gaps: the case a keys-only choice gets wrong.
    const lis = new Array(desired.length).fill(1);
    for (let j = 0; j < desired.length; j += 1) {
      for (let i = 0; i < j; i += 1) if (keyOf.get(desired[i]) < keyOf.get(desired[j])) lis[j] = Math.max(lis[j], lis[i] + 1);
    }
    if (Math.max(...lis) > best) overflowing += 1;
  }
  assert.ok(overflowing > 50, `only ${overflowing} rounds had gaps too small for the longest run of keys`);
});

test("A2 review-4 M1: a real move of the five members journals exactly the re-keyed members", async (t) => {
  const { store, raw, newAsset, keys, order, revision, journalSince } = await fixture(t);
  const shape = review4M1Keys(40);
  const ids = [];
  for (let index = 0; index < shape.length; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const byName = new Map(shape.map(([name], index) => [name, ids[index]]));
  const setKey = raw.prepare("UPDATE asset_stack_members SET position = ? WHERE project_id = 'default' AND stack_id = ? AND asset_id = ?");
  raw.transaction(() => {
    ids.forEach((id, index) => setKey.run(3 * STACK_POSITION_BASE + index, stack.id, id));
    shape.forEach(([, key], index) => setKey.run(key, stack.id, ids[index]));
  })();
  const before = keys(stack.id);
  const since = revision();
  const block = ["X", "k1", "k3", "Y", "Z"].map((name) => byName.get(name));
  const result = await store.moveAssetStackMembers("default", stack.id, block, byName.get("k0"), "after");
  assert.deepEqual(await order(stack.id), dropAfter(ids, block, byName.get("k0")));
  const after = keys(stack.id);
  const changed = [...after].filter(([id, key]) => before.get(id) !== key).map(([id]) => id);
  assert.ok(changed.length <= 40 + 10, `5 dragged members re-keyed ${changed.length} of ${ids.length}`);
  const changes = await journalSince(since);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].revision, result.revision);
  assertKeyChangesJournaled(before, after, changes, "move");
  assert.deepEqual(result.positions.map((entry) => entry.id).sort(), [...changed].sort());
});

test("A2 review-4 L1: appending past keys near the maximum widens instead of looping", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE asset_stack_members (project_id TEXT, stack_id TEXT, asset_id TEXT, position INTEGER, UNIQUE (project_id, stack_id, position))");
  const insert = db.prepare("INSERT INTO asset_stack_members VALUES ('p', 's', ?, ?)");
  insert.run("a", STACK_POSITION_BASE);
  insert.run("b", STACK_POSITION_MAX - 2 * STACK_POSITION_GAP);
  insert.run("c", STACK_POSITION_MAX);
  insert.run("d", 5);
  applyStackOrder(db, "p", "s", ["a", "b", "c", "d"], { freshIds: ["d"] });
  const rows = db.prepare("SELECT asset_id, position FROM asset_stack_members ORDER BY position").all();
  assert.deepEqual(rows.map((row) => row.asset_id), ["a", "b", "c", "d"]);
  assert.ok(rows.every((row) => row.position <= STACK_POSITION_MAX && row.position % STACK_POSITION_QUANTUM === 0));
  db.close();
});

test("placeBetween keeps keys aligned, ordered and inside the gap", () => {
  assert.deepEqual(placeBetween(-1, Infinity, 3), [STACK_POSITION_BASE, STACK_POSITION_BASE + STACK_POSITION_GAP, STACK_POSITION_BASE + 2 * STACK_POSITION_GAP]);
  const between = placeBetween(1000 * STACK_POSITION_QUANTUM, 1010 * STACK_POSITION_QUANTUM, 3);
  assert.equal(between.length, 3);
  for (const key of between) {
    assert.equal(key % STACK_POSITION_QUANTUM, 0);
    assert.ok(key > 1000 * STACK_POSITION_QUANTUM && key < 1010 * STACK_POSITION_QUANTUM);
  }
  assert.ok(between[0] < between[1] && between[1] < between[2]);
  assert.equal(placeBetween(0, STACK_POSITION_QUANTUM, 1), null, "no aligned slot strictly between");
  // Dense legacy neighbours leave no room.
  assert.equal(placeBetween(3, 4, 1), null);
  // The front keeps a full gap below the first member while it can.
  assert.deepEqual(placeBetween(-1, STACK_POSITION_BASE, 1), [STACK_POSITION_BASE - STACK_POSITION_GAP]);
});

test("a move re-keys only the dragged block, in one journal record", async (t) => {
  const { store, newAsset, keys, order, revision, journalSince } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 8; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  assert.deepEqual(await order(stack.id), ids);
  const before = keys(stack.id);
  const since = revision();
  const result = await store.moveAssetStackMembers("default", stack.id, [ids[6], ids[1]], ids[4], "before");
  // The block keeps its stack order (ids[1] before ids[6]) and lands before ids[4].
  assert.deepEqual(await order(stack.id), [ids[0], ids[2], ids[3], ids[1], ids[6], ids[4], ids[5], ids[7]]);
  const after = keys(stack.id);
  const changed = [...after].filter(([id, key]) => before.get(id) !== key).map(([id]) => id).sort();
  assert.deepEqual(changed, [ids[1], ids[6]].sort(), "only the dragged members move");
  assert.deepEqual(result.positions.map((entry) => entry.id).sort(), changed);
  for (const entry of result.positions) assert.equal(entry.position, after.get(entry.id));
  const changes = await journalSince(since);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, "stack-order-changed");
  assert.equal(changes[0].revision, result.revision);
  assertKeyChangesJournaled(before, after, changes, "move");
  for (const key of after.values()) assert.equal(key % STACK_POSITION_QUANTUM, 0);
});

test("a move is relative: a concurrent change elsewhere in the stack survives it", async (t) => {
  const { store, newAsset, order } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 6; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  // Client A planned its move from [0..5]; client B moves 5 to the front first.
  await store.moveAssetStackMembers("default", stack.id, [ids[5]], ids[0], "before");
  await store.moveAssetStackMembers("default", stack.id, [ids[1]], ids[3], "after");
  assert.deepEqual(await order(stack.id), [ids[5], ids[0], ids[2], ids[3], ids[1], ids[4]],
    "B's move is kept; A's member lands right after its anchor");
});

test("a move naming a non-member, a trashed member or the anchor itself is refused as stale", async (t) => {
  const { store, newAsset, order } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 4; index += 1) ids.push(await newAsset());
  const outsider = await newAsset();
  const stack = await store.createAssetStack("default", ids);
  const original = await order(stack.id);
  await assert.rejects(store.moveAssetStackMembers("default", stack.id, [outsider], ids[0], "before"), { code: "STACK_MOVE_STALE" });
  await assert.rejects(store.moveAssetStackMembers("default", stack.id, [ids[1]], outsider, "before"), { code: "STACK_MOVE_STALE" });
  await assert.rejects(store.moveAssetStackMembers("default", stack.id, [ids[1], ids[2]], ids[2], "after"), { code: "STACK_MOVE_STALE" });
  await store.deleteAsset("default", ids[3]);
  await assert.rejects(store.moveAssetStackMembers("default", stack.id, [ids[3]], ids[0], "before"), { code: "STACK_MOVE_STALE" });
  await assert.rejects(store.moveAssetStackMembers("default", stack.id, [ids[1]], ids[3], "before"), { code: "STACK_MOVE_STALE" });
  assert.deepEqual(await order(stack.id), original.filter((id) => id !== ids[3]));
});

test("removing members never re-keys the rest (H1/M1): an old page cursor still reaches every member", async (t) => {
  const { store, newAsset, keys, revision, journalSince } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 102; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const first = await store.listAssetStackAssets("default", stack.id, { limit: 100 });
  assert.equal(first.assets.length, 100);
  assert.ok(first.page.nextCursor);
  const before = keys(stack.id);
  const since = revision();
  await store.removeAssetsFromStack("default", stack.id, [ids[1]]);
  const after = keys(stack.id);
  for (const [id, key] of after) assert.equal(before.get(id), key, `${id} kept its key`);
  assertKeyChangesJournaled(before, after, await journalSince(since), "remove");
  const second = await store.listAssetStackAssets("default", stack.id, { limit: 100, cursor: first.page.nextCursor });
  assert.deepEqual(second.assets.map((asset) => asset.id), [ids[100], ids[101]], "the old cursor skips nobody");
});

test("an unlocked auto stack files a new capture at the front, re-keying only it", async (t) => {
  const { store, newAsset, keys, order, revision, journalSince } = await fixture(t);
  const source = { type: "web-chatgpt", conversation_id: "conv-a2" };
  await newAsset({ assetId: "s1", source, createdAt: "2026-10-01T10:00:00.000Z" });
  await newAsset({ assetId: "s2", source, createdAt: "2026-10-01T10:05:00.000Z" });
  await newAsset({ assetId: "s3", source, createdAt: "2026-10-01T10:10:00.000Z" });
  const stackId = (await store.listAssetStacks("default")).stacks[0].id;
  assert.deepEqual(await order(stackId), ["s3", "s2", "s1"]);
  const before = keys(stackId);
  const since = revision();
  await newAsset({ assetId: "s4", source, createdAt: "2026-10-01T10:15:00.000Z" });
  assert.deepEqual(await order(stackId), ["s4", "s3", "s2", "s1"]);
  const after = keys(stackId);
  for (const id of ["s1", "s2", "s3"]) assert.equal(after.get(id), before.get(id), `${id} kept its key`);
  // An out-of-order capture lands between its neighbours, still alone.
  const middle = keys(stackId);
  await newAsset({ assetId: "s5", source, createdAt: "2026-10-01T10:07:00.000Z" });
  assert.deepEqual(await order(stackId), ["s4", "s3", "s5", "s2", "s1"]);
  const last = keys(stackId);
  for (const id of ["s1", "s2", "s3", "s4"]) assert.equal(last.get(id), middle.get(id));
  assertKeyChangesJournaled(before, last, await journalSince(since), "auto append");
});

test("a legacy dense stack still moves correctly, and every re-keyed member is journaled", async (t) => {
  const { store, raw, newAsset, keys, order, revision, journalSince } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 6; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  // Rewrite to the pre-A2 dense layout 0…n-1.
  const update = raw.prepare("UPDATE asset_stack_members SET position = ? WHERE project_id = 'default' AND stack_id = ? AND asset_id = ?");
  ids.forEach((id, index) => update.run(index + 1_000_000, stack.id, id));
  ids.forEach((id, index) => update.run(index, stack.id, id));
  const before = keys(stack.id);
  const since = revision();
  await store.moveAssetStackMembers("default", stack.id, [ids[4]], ids[1], "before");
  assert.deepEqual(await order(stack.id), [ids[0], ids[4], ids[1], ids[2], ids[3], ids[5]]);
  assertKeyChangesJournaled(before, keys(stack.id), await journalSince(since), "legacy move");
  // The first write lands the whole stack on the 128 grid (no legacy key is
  // kept as an anchor).
  for (const key of keys(stack.id).values()) assert.equal(key % STACK_POSITION_QUANTUM, 0);
});

test("review-1 M7: a stack mixing legacy and new keys never ends up with a pair 1000000 apart", async (t) => {
  const { store, raw, newAsset, keys, order } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 70; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  // An older build wrote the first 65 members densely (0…64) after a
  // downgrade; the rest kept new aligned keys.
  const update = raw.prepare("UPDATE asset_stack_members SET position = ? WHERE project_id = 'default' AND stack_id = ? AND asset_id = ?");
  ids.slice(0, 65).forEach((id, index) => update.run(index, stack.id, id));
  // The review's sequence: the tail moves in front of the first new member,
  // twice, into the gap next to the legacy key 64.
  let current = await order(stack.id);
  await store.moveAssetStackMembers("default", stack.id, current.slice(-2), ids[65], "before");
  current = await order(stack.id);
  await store.moveAssetStackMembers("default", stack.id, current.slice(-3), current[66], "before");
  const values = [...keys(stack.id).values()];
  const set = new Set(values);
  for (const value of values) {
    assert.equal(value % STACK_POSITION_QUANTUM, 0, "every key on the grid");
    assert.ok(!set.has(value + 1_000_000), "no pair 1000000 apart");
  }
});

test("review-1 M6: renaming the cover re-sorts the stack by name with sparse keys, after a move and with the first member trashed", async (t) => {
  const { store, newAsset, revision, journalSince } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 3; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const coverOf = async () => (await store.getAssetStack("default", stack.id))?.cover_asset_id;
  const renameAndCheck = async (id, label) => {
    const since = revision();
    await store.updateMetadata("default", id, { theme: `Renamed ${label}` });
    const records = await journalSince(since);
    assert.ok(records.some((change) => change.kind === "stack-updated" && change.entityId === stack.id),
      `${label}: renaming the cover journals stack-updated`);
  };
  assert.equal(await coverOf(), ids[0]);
  await renameAndCheck(ids[0], "initial cover");
  await store.moveAssetStackMembers("default", stack.id, [ids[2]], ids[0], "before");
  assert.equal(await coverOf(), ids[2]);
  await renameAndCheck(ids[2], "moved cover");
  await store.deleteAsset("default", ids[2]);
  assert.equal(await coverOf(), ids[0]);
  await renameAndCheck(ids[0], "cover after the first member is trashed");
  // A non-cover member's rename is not a stack rename.
  const since = revision();
  await store.updateMetadata("default", ids[1], { theme: "Not the cover" });
  assert.ok(!(await journalSince(since)).some((change) => change.kind === "stack-updated" && change.entityId === stack.id));
});

test("review-1 M1: the cursor does not advance over a block holding a member past the loaded window", async (t) => {
  const { store, newAsset, order } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 5; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const first = await store.listAssetStackAssets("default", stack.id, { limit: 4 });
  assert.deepEqual(first.assets.map((asset) => asset.id), ids.slice(0, 4));
  // B (loaded) and E (never loaded) go right after D, the cursor row.
  const moved = await store.moveAssetStackMembers("default", stack.id, [ids[1], ids[4]], ids[3], "after", { cursor: first.page.nextCursor });
  assert.equal(moved.nextCursor, null, "E was never loaded: the cursor stays on D");
  assert.deepEqual(await order(stack.id), [ids[0], ids[2], ids[3], ids[1], ids[4]]);
  // Paging on from the old cursor still reaches every member past D.
  const rest = await store.listAssetStackAssets("default", stack.id, { limit: 4, cursor: first.page.nextCursor });
  assert.deepEqual(rest.assets.map((asset) => asset.id), [ids[1], ids[4]]);
  // The echo learns that B now sits past the window.
  assert.ok(moved.afterCursorIds.includes(ids[1]), "B now sits past the window");
});

test("the move answer lists the re-keyed members past the caller's window", async (t) => {
  const { store, newAsset } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 8; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const first = await store.listAssetStackAssets("default", stack.id, { limit: 4 });
  // ids[0] (loaded) goes after ids[6] (not loaded): it leaves the window.
  const moved = await store.moveAssetStackMembers("default", stack.id, [ids[0]], ids[6], "after", { cursor: first.page.nextCursor });
  assert.equal(moved.nextCursor, null);
  assert.deepEqual(moved.afterCursorIds, [ids[0]]);
  // Without a cursor (everything loaded) nothing is past the window.
  const all = await store.moveAssetStackMembers("default", stack.id, [ids[0]], ids[1], "before");
  assert.deepEqual(all.afterCursorIds, []);
});

test("review-1 L4: a move into a stack dissolved meanwhile is refused as stale", async (t) => {
  const { store, newAsset } = await fixture(t);
  const ids = [await newAsset(), await newAsset()];
  const stack = await store.createAssetStack("default", ids);
  await store.removeAssetsFromStack("default", stack.id, [ids[1]]);
  await assert.rejects(store.moveAssetStackMembers("default", stack.id, [ids[1]], ids[0], "before"), (error) => error.code === "STACK_MOVE_STALE");
});

test("the maintenance pass lays dense stacks out once and announces a backfill", async (t) => {
  const { store, raw, newAsset, keys, order, revision, journalSince } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 5; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const update = raw.prepare("UPDATE asset_stack_members SET position = ? WHERE project_id = 'default' AND stack_id = ? AND asset_id = ?");
  ids.forEach((id, index) => update.run(index + 1_000_000, stack.id, id));
  ids.forEach((id, index) => update.run(index, stack.id, id));
  const since = revision();
  const announced = [];
  await respaceDenseStackPositionsBatched(raw, { journal: (projects) => announced.push(...projects) });
  assert.deepEqual(announced, ["default"]);
  assert.deepEqual([...keys(stack.id).values()], ids.map((_, index) => STACK_POSITION_BASE + index * STACK_POSITION_GAP));
  assert.deepEqual(await order(stack.id), ids);
  // Marker written: a second pass is a no-op.
  announced.length = 0;
  await respaceDenseStackPositionsBatched(raw, { journal: (projects) => announced.push(...projects) });
  assert.deepEqual(announced, []);
  assert.equal(revision(), since, "the pass itself writes no journal rows without its caller");
  assert.deepEqual(await journalSince(since), []);
});

test("the maintenance pass leaves a new stack alone even when moves to the front put every key below BASE", async (t) => {
  const { store, raw, newAsset, keys } = await fixture(t);
  const ids = [await newAsset(), await newAsset()];
  const stack = await store.createAssetStack("default", ids);
  await store.moveAssetStackMembers("default", stack.id, [ids[1]], ids[0], "before");
  await store.moveAssetStackMembers("default", stack.id, [ids[0]], ids[1], "before");
  const before = keys(stack.id);
  assert.ok([...before.values()].every((key) => key < STACK_POSITION_BASE), "both keys are below BASE");
  const announced = [];
  await respaceDenseStackPositionsBatched(raw, { journal: (projects) => announced.push(...projects) });
  assert.deepEqual(announced, [], "no backfill announced for a stack this build laid out");
  assert.deepEqual(keys(stack.id), before);
});

test("keys written by moves never sit exactly 1000000 apart (older builds shift by that much)", async (t) => {
  const { store, newAsset, keys } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 12; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let step = 0; step < 200; step += 1) {
    const current = (await store.listAssetStackAssets("default", stack.id)).assets.map((asset) => asset.id);
    const moving = current[Math.floor(random() * current.length)];
    const anchors = current.filter((id) => id !== moving);
    // Hammer one gap so it is exhausted and re-laid out repeatedly.
    const anchor = step % 3 === 0 ? anchors[Math.floor(random() * anchors.length)] : anchors[2];
    await store.moveAssetStackMembers("default", stack.id, [moving], anchor, random() < 0.5 ? "before" : "after");
  }
  const values = [...keys(stack.id).values()];
  const set = new Set(values);
  for (const value of values) {
    assert.equal(value % STACK_POSITION_QUANTUM, 0);
    assert.ok(!set.has(value + 1_000_000), "no pair 1000000 apart");
  }
});

test("random stack writes: every key change is journaled in the same revision range", async (t) => {
  const { store, newAsset, keys, revision, journalSince } = await fixture(t);
  let seed = 20261220;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const ids = [];
  for (let index = 0; index < 10; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const loose = [];
  for (let step = 0; step < 150; step += 1) {
    const before = keys(stack.id);
    const since = revision();
    const live = (await store.listAssetStackAssets("default", stack.id)).assets.map((asset) => asset.id);
    const roll = random();
    try {
      if (roll < 0.4 && live.length > 2) {
        const block = live.filter(() => random() < 0.3);
        const anchors = live.filter((id) => !block.includes(id));
        if (block.length && anchors.length) {
          await store.moveAssetStackMembers("default", stack.id, block, pick(anchors), random() < 0.5 ? "before" : "after");
        }
      } else if (roll < 0.55) {
        const fresh = loose.length ? loose.pop() : await newAsset();
        await store.addAssetsToStack("default", stack.id, [fresh]);
      } else if (roll < 0.7 && live.length > 3) {
        const leaving = pick(live);
        await store.removeAssetsFromStack("default", stack.id, [leaving]);
        loose.push(leaving);
      } else if (roll < 0.8 && live.length > 3) {
        await store.deleteAsset("default", pick(live));
      } else if (roll < 0.9) {
        const trashed = [...before.keys()].filter((id) => !live.includes(id));
        if (trashed.length) await store.restoreAsset("default", pick(trashed));
      } else if (live.length > 1) {
        const shuffled = [...live].sort(() => random() - 0.5);
        await store.reorderAssetStack("default", stack.id, shuffled);
      }
    } catch (error) {
      if (error?.code !== "STACK_MOVE_STALE") throw error;
    }
    assertKeyChangesJournaled(before, keys(stack.id), await journalSince(since), `step ${step}`);
  }
});

test("a move right after the page cursor's row hands back a cursor that keeps the block loaded", async (t) => {
  const { store, newAsset, order } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 8; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  const first = await store.listAssetStackAssets("default", stack.id, { limit: 4 });
  assert.deepEqual(first.assets.map((asset) => asset.id), ids.slice(0, 4));
  // Drag ids[1] to just after ids[3], the last loaded member.
  const moved = await store.moveAssetStackMembers("default", stack.id, [ids[1]], ids[3], "after", { cursor: first.page.nextCursor });
  assert.ok(moved.nextCursor, "the cursor advances over the block");
  const second = await store.listAssetStackAssets("default", stack.id, { limit: 4, cursor: moved.nextCursor });
  assert.deepEqual(second.assets.map((asset) => asset.id), ids.slice(4, 8), "the next page starts after the block");
  assert.deepEqual(await order(stack.id), [ids[0], ids[2], ids[3], ids[1], ...ids.slice(4)]);
  // Not after the cursor row: no cursor comes back.
  const other = await store.moveAssetStackMembers("default", stack.id, [ids[5]], ids[0], "after", { cursor: moved.nextCursor });
  assert.equal(other.nextCursor, null);
});

test("the full-order PATCH journals exactly the members it re-keys", async (t) => {
  const { store, newAsset, keys, order, revision, journalSince } = await fixture(t);
  const ids = [];
  for (let index = 0; index < 6; index += 1) ids.push(await newAsset());
  const stack = await store.createAssetStack("default", ids);
  await store.deleteAsset("default", ids[2]);
  const live = ids.filter((id) => id !== ids[2]);
  const before = keys(stack.id);
  const since = revision();
  await store.reorderAssetStack("default", stack.id, [live[4], ...live.slice(0, 4)]);
  assert.deepEqual(await order(stack.id), [live[4], ...live.slice(0, 4)]);
  const changes = await journalSince(since);
  assertKeyChangesJournaled(before, keys(stack.id), changes, "patch");
  await store.restoreAsset("default", ids[2]);
  const restored = await order(stack.id);
  assert.ok(restored.includes(ids[2]), "restore brings the trashed member back into the stack");
});
