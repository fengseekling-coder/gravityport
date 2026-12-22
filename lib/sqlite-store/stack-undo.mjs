import { randomUUID } from "node:crypto";
import { assetStoreError } from "../asset-version-history.mjs";
import { applyStackOrder, initialStackPositions, stackMembersInOrder } from "./stack-order.mjs";
import { appendStackMembers, stackSummary, syncAssetStackCoverSortName } from "./stacks.mjs";
import { now } from "./util.mjs";

const isAuto = (stack) => stack.origin === "auto" && !stack.order_locked;

/** Writes `desired` and returns the journal record for it. */
function reorder(database, projectId, stackId, desired, touched = []) {
  const previousCoverAssetId = stackSummary(database, projectId, stackId)?.cover_asset_id || "";
  const rekeyed = applyStackOrder(database, projectId, stackId, desired);
  syncAssetStackCoverSortName(database, projectId, stackId);
  const coverAssetId = stackSummary(database, projectId, stackId)?.cover_asset_id || "";
  return {
    projectId, kind: "stack-order-changed", entityType: "stack", entityId: stackId,
    assetIds: [...new Set([...touched, ...rekeyed, previousCoverAssetId, coverAssetId].filter(Boolean))],
    detail: { coverAssetId, previousCoverAssetId },
  };
}

/** A drag split over several writes sends the member that keeps its stack in
 * view last. Puts it back before the first of `anchorIds` that is still in the
 * target. Returns the journal record, or null when there is nothing to do. */
export function placeBeforeAnchor(database, projectId, stackId, assetId, anchorIds) {
  const stack = stackSummary(database, projectId, stackId);
  if (!stack || isAuto(stack)) return null;
  const order = stackMembersInOrder(database, projectId, stackId).map((member) => member.id);
  const members = new Set(order);
  const anchor = anchorIds.find((id) => id !== assetId && members.has(id));
  if (!anchor || !members.has(assetId)) return null;
  const rest = order.filter((id) => id !== assetId);
  rest.splice(rest.indexOf(anchor), 0, assetId);
  return reorder(database, projectId, stackId, rest);
}

/** Takes one drop onto a card back, inside the caller's write transaction.
 * It moves only what that drop moved and what still sits where the drop left
 * it: members other windows added, or have moved on since, are not touched.
 * `sources[].memberIds` is each source's full order before the drop, members
 * in the Trash included, so a later Restore finds its old place. */
export function undoStackDrop(database, projectId, plan, { removeStackMembers, commitLibraryChanges }) {
  const membership = database.prepare("SELECT stack_id FROM asset_stack_members WHERE project_id = ? AND asset_id = ?");
  const assetRow = database.prepare("SELECT created_at FROM assets WHERE project_id = ? AND id = ? AND archived = 0");
  const stackOf = (id) => membership.get(projectId, id)?.stack_id || "";
  const timestamp = now();
  const changes = [];

  const moved = [...plan.looseAssetIds, ...plan.sources.flatMap((source) => source.movedAssetIds)];
  const leaving = [...new Set(plan.created ? [plan.targetAssetId, ...moved] : moved)].filter((id) => stackOf(id) === plan.stackId);
  if (leaving.length) {
    const before = stackSummary(database, projectId, plan.stackId);
    changes.push(removeStackMembers(projectId, plan.stackId, leaving, before?.cover_asset_id || "").change);
  }

  const free = (id) => !stackOf(id) && Boolean(assetRow.get(projectId, id));
  for (const source of plan.sources) {
    const returning = source.movedAssetIds.filter(free);
    if (!returning.length) continue;
    const stack = stackSummary(database, projectId, source.stackId);
    if (stack) {
      const rekeyed = appendStackMembers(database, projectId, source.stackId, returning, timestamp);
      const order = stackMembersInOrder(database, projectId, source.stackId).map((member) => member.id);
      const members = new Set(order);
      const known = new Set(source.memberIds);
      const desired = isAuto(stack) ? order
        : [...source.memberIds.filter((id) => members.has(id)), ...order.filter((id) => !known.has(id))];
      const change = reorder(database, projectId, source.stackId, desired, [...returning, ...rekeyed]);
      // The record also names the cover the stack had while the cards were away.
      if (stack.cover_asset_id) change.assetIds = [...new Set([...change.assetIds, stack.cover_asset_id])];
      changes.push({
        ...change,
        kind: change.detail.coverAssetId === stack.cover_asset_id ? "stack-members-changed" : "stack-cover-changed",
        detail: { ...change.detail, previousCoverAssetId: stack.cover_asset_id || "" },
      });
      continue;
    }
    // A stack another window dissolved stays dissolved. One this drop emptied
    // is rebuilt with the card it had left over.
    if (!source.dissolved) continue;
    const back = new Set(returning);
    if (source.remainingAssetId && free(source.remainingAssetId)) back.add(source.remainingAssetId);
    const members = source.memberIds.filter((id) => back.has(id));
    if (members.length < 2) continue;
    const stackId = `stack-${randomUUID()}`;
    database.prepare(`
      INSERT INTO asset_stacks (project_id, id, name, name_locked, created_at, updated_at, sort_created_at, sort_name, order_locked)
      VALUES (?, ?, ?, ?, ?, ?, ?, '', 1)
    `).run(projectId, stackId, source.name, source.name ? 1 : 0, timestamp, timestamp,
      String(assetRow.get(projectId, members[0]).created_at || timestamp));
    const insert = database.prepare("INSERT INTO asset_stack_members (project_id, stack_id, asset_id, position, added_at) VALUES (?, ?, ?, ?, ?)");
    const positions = initialStackPositions(members.length);
    members.forEach((id, index) => insert.run(projectId, stackId, id, positions[index], timestamp));
    syncAssetStackCoverSortName(database, projectId, stackId, timestamp);
    changes.push({
      projectId, kind: "stack-created", entityType: "stack", entityId: stackId, assetIds: members,
      detail: { coverAssetId: stackSummary(database, projectId, stackId)?.cover_asset_id || members[0] },
    });
  }
  if (!changes.length) throw assetStoreError("STACK_MOVE_STALE", "The stack changed since this drop.");
  commitLibraryChanges(changes);
  return { undone: true };
}
