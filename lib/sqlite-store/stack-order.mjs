// Stack member order keys (A2). `asset_stack_members.position` is a sparse
// sort key, not a dense index: members sit BASE + i·GAP apart when a stack is
// laid out, and a write that moves or inserts members only re-keys those
// members (bisecting the gap between their new neighbours). Every key change
// goes through applyStackOrder, which returns the ids whose key changed; the
// caller journals exactly those ids in the same transaction. That invariant —
// a key never changes without its member appearing in library_changes — is
// what lets clients merge stack order incrementally (position is just another
// sort key to gallery-reconcile) without re-reading windows.
//
// Keys written here are multiples of QUANTUM (128). Older builds shift every
// visible member by +1000000 before re-writing a stack, and 1000000 is not a
// multiple of 128, so no two keys written here can collide under that shift:
// a library opened by an older build after this one keeps working. An older
// build also appends at MAX(position) + k, off the grid; such a key can only
// collide with a grid key exactly 1000000 - k below the top. The top member
// therefore always sits more than TAIL_RESERVE (> 1000000) above the next
// one, which leaves that band empty.

export const STACK_POSITION_BASE = 2 ** 40;
export const STACK_POSITION_GAP = 2 ** 24;
export const STACK_POSITION_QUANTUM = 128;
// Keys stay well inside Number.MAX_SAFE_INTEGER, with room for the temporary
// keys of the two-phase write above them.
export const STACK_POSITION_MAX = 2 ** 52;
// Free band below the top key (see above): a grid multiple above 1000000.
export const STACK_TAIL_RESERVE = 2 ** 20;

const Q = STACK_POSITION_QUANTUM;

function alignUp(value) {
  return Math.ceil(value / Q) * Q;
}

function alignDown(value) {
  return Math.floor(value / Q) * Q;
}

/** All retained members (trashed and archived included), in stack order. */
export function stackMembersInOrder(database, projectId, stackId) {
  return database.prepare(`
    SELECT sm.asset_id, sm.position,
      CASE WHEN a.archived = 0 AND a.deleted_at IS NULL THEN 1 ELSE 0 END AS active,
      COALESCE(a.created_at, '') AS created_at
    FROM asset_stack_members sm
    LEFT JOIN assets a ON a.project_id = sm.project_id AND a.id = sm.asset_id
    WHERE sm.project_id = ? AND sm.stack_id = ?
    ORDER BY sm.position, sm.asset_id
  `).all(projectId, stackId).map((row) => ({
    id: row.asset_id,
    position: Number(row.position),
    active: Number(row.active) === 1,
    createdAt: String(row.created_at || ""),
  }));
}

// The end of the stack is bounded by STACK_POSITION_MAX (inclusive).
const TAIL_BOUND = STACK_POSITION_MAX + 1;

/** Grid index of the first key strictly above `lo` (-1 = stack front). */
function lowerSlot(lo) {
  return alignUp(lo + 1) / Q;
}

/** Grid index of the last key strictly below `hi` (Infinity = stack end). */
function upperSlot(hi) {
  return alignDown((hi === Infinity ? TAIL_BOUND : hi) - 1) / Q;
}

/** Keys for `count` members placed strictly between `lo` and `hi`.
 * `lo = -1` stands for the front of the stack (keys may start at 0);
 * `hi = Infinity` for its end (keys stay at or below STACK_POSITION_MAX).
 * Returns null exactly when fewer than `count` grid keys lie in between. */
export function placeBetween(lo, hi, count) {
  if (count <= 0) return [];
  if (hi === Infinity) {
    const start = lo < 0 ? STACK_POSITION_BASE : alignUp(lo + STACK_POSITION_GAP);
    const keys = Array.from({ length: count }, (_, index) => start + STACK_POSITION_GAP * index);
    if (keys[keys.length - 1] <= STACK_POSITION_MAX) return keys;
    hi = TAIL_BOUND;
  }
  const first = lowerSlot(lo) * Q;
  const last = upperSlot(hi) * Q;
  if (last < first) return null;
  const slots = (last - first) / Q + 1;
  if (slots < count) return null;
  // At the front, keep the usual spacing below the first member while there
  // is room, so the next front insert does not bisect.
  if (lo < 0 && hi - STACK_POSITION_GAP * count >= first) {
    return Array.from({ length: count }, (_, index) => alignDown(hi - STACK_POSITION_GAP * (count - index)));
  }
  return Array.from({ length: count }, (_, index) => {
    const slot = Math.floor(((index + 1) * (slots + 1)) / (count + 1)) - 1;
    return first + Q * slot;
  });
}

/** Indices of one longest non-decreasing subsequence of `values`; null
 * entries never take part. O(n log n). Among equally long ones it ends on the
 * latest entries, so a member dragged to the front is the one re-keyed. */
function longestNonDecreasingIndices(values) {
  const tailIndex = [];
  const previous = new Array(values.length).fill(-1);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value == null) continue;
    let low = 0;
    let high = tailIndex.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (values[tailIndex[mid]] <= value) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous[index] = tailIndex[low - 1];
    tailIndex[low] = index;
  }
  const kept = new Set();
  let cursor = tailIndex.length ? tailIndex[tailIndex.length - 1] : -1;
  while (cursor >= 0) {
    kept.add(cursor);
    cursor = previous[cursor];
  }
  return kept;
}

/** The key for a new top member above `lo`: the usual spacing when it fits
 * under the maximum with the tail band clear, else the highest grid key when
 * that clears the band, else the best that fits. */
function topKeyAbove(lo) {
  const spaced = placeBetween(lo, Infinity, 1)?.[0] ?? null;
  if (spaced != null && spaced - lo > STACK_TAIL_RESERVE) return spaced;
  const highest = alignDown(STACK_POSITION_MAX);
  return highest - lo > STACK_TAIL_RESERVE ? highest : spaced;
}

/**
 * Assigns keys so the stack's members follow `desiredIds` (every retained
 * member exactly once), re-keying as few members as possible. Member i of the
 * desired order (grid index p_i = key / 128) can keep its key together with a
 * later kept member j exactly when the j − i − 1 members between them fit
 * strictly between the two keys: p_j − p_i ≥ j − i, i.e. t_i ≤ t_j for
 * t_i = p_i − i. Before the first kept member there must be room for i keys
 * from 0 (t_i ≥ 0), after the last one room below STACK_POSITION_MAX. So the
 * largest set of members that can keep their keys is a longest non-decreasing
 * run of t, found in one pass over the whole stack, and every gap around it
 * then holds its members without widening. `freshIds` are members just
 * inserted at temporary keys; they are always placed. Returns the ids whose
 * key changed, which the caller must journal.
 */
export function applyStackOrder(database, projectId, stackId, desiredIds, { freshIds = [] } = {}) {
  const rows = database.prepare(`
    SELECT asset_id, position FROM asset_stack_members WHERE project_id = ? AND stack_id = ?
  `).all(projectId, stackId);
  const current = new Map(rows.map((row) => [row.asset_id, Number(row.position)]));
  const desired = [...desiredIds];
  if (desired.length !== current.size || new Set(desired).size !== desired.length || desired.some((id) => !current.has(id))) {
    throw new Error("applyStackOrder: desired order must list every member exactly once.");
  }
  const fresh = new Set(freshIds);
  // Only aligned keys stay put. A key off the 128 grid was written by an
  // older version (dense 0..n-1 after a downgrade); keeping it as an anchor
  // would let a new key sit exactly 1000000 above it, which that version's
  // reorder shift then collides with. Every write therefore lands the whole
  // stack on the grid, where any two keys differ by a multiple of 128.
  const topSlack = STACK_POSITION_MAX / Q - (desired.length - 1);
  const slack = desired.map((id, index) => {
    const key = current.get(id);
    if (fresh.has(id) || key % Q !== 0) return null;
    const value = key / Q - index;
    return value >= 0 && value <= topSlack ? value : null;
  });
  const kept = longestNonDecreasingIndices(slack);
  const assigned = new Array(desired.length);
  for (let start = 0; start < desired.length; start += 1) {
    if (kept.has(start)) {
      assigned[start] = current.get(desired[start]);
      continue;
    }
    let end = start;
    while (end < desired.length && !kept.has(end)) end += 1;
    const lo = start > 0 ? assigned[start - 1] : -1;
    const hi = end < desired.length ? current.get(desired[end]) : Infinity;
    const placed = placeBetween(lo, hi, end - start);
    if (!placed) throw new Error("applyStackOrder: stack is too large to lay out.");
    for (let index = start; index < end; index += 1) assigned[index] = placed[index - start];
    start = end - 1;
  }
  // Keep the band below the top member clear (older builds' appends).
  const last = desired.length - 1;
  if (last >= 1 && assigned[last] - assigned[last - 1] <= STACK_TAIL_RESERVE) {
    const top = topKeyAbove(assigned[last - 1]);
    if (top != null) assigned[last] = top;
  }
  const changed = [];
  for (let index = 0; index < desired.length; index += 1) {
    if (assigned[index] !== current.get(desired[index])) changed.push(index);
  }
  writeStackKeys(database, projectId, stackId, current, changed.map((index) => [desired[index], assigned[index]]));
  return changed.map((index) => desired[index]);
}

/** After members left a stack: when the new top member sits within
 * STACK_TAIL_RESERVE of the next one, move it up to the usual spacing.
 * Returns the re-keyed id (or nothing); the caller journals it. */
export function clearStackTail(database, projectId, stackId) {
  const top = database.prepare(`
    SELECT asset_id, position FROM asset_stack_members
    WHERE project_id = ? AND stack_id = ?
    ORDER BY position DESC LIMIT 2
  `).all(projectId, stackId);
  if (top.length < 2) return [];
  const [first, second] = top.map((row) => ({ id: row.asset_id, position: Number(row.position) }));
  if (first.position - second.position > STACK_TAIL_RESERVE && first.position % Q === 0) return [];
  const key = topKeyAbove(second.position);
  if (key == null || key === first.position) return [];
  database.prepare("UPDATE asset_stack_members SET position = ? WHERE project_id = ? AND stack_id = ? AND asset_id = ?")
    .run(key, projectId, stackId, first.id);
  return [first.id];
}

/** Two-phase write: every re-keyed member first moves to a temporary key above
 * all current and final keys, then to its final key, so the UNIQUE
 * (project, stack, position) constraint never sees a transient collision. */
function writeStackKeys(database, projectId, stackId, current, entries) {
  if (!entries.length) return;
  let top = 0;
  for (const value of current.values()) top = Math.max(top, value);
  for (const [, value] of entries) top = Math.max(top, value);
  const temporaryBase = alignUp(top + Q);
  const update = database.prepare(`
    UPDATE asset_stack_members SET position = ?
    WHERE project_id = ? AND stack_id = ? AND asset_id = ?
  `);
  entries.forEach(([id], index) => update.run(temporaryBase + Q * index, projectId, stackId, id));
  for (const [id, value] of entries) update.run(value, projectId, stackId, id);
}

/** Inserts new members at temporary keys above every current key; the caller
 * then lays them out with applyStackOrder(…, { freshIds }). */
export function insertStackMembers(database, projectId, stackId, assetIds, addedAt) {
  if (!assetIds.length) return;
  const top = Number(database.prepare(`
    SELECT COALESCE(MAX(position), -1) AS top FROM asset_stack_members WHERE project_id = ? AND stack_id = ?
  `).get(projectId, stackId).top);
  const base = alignUp(Math.max(top, 0) + Q);
  const insert = database.prepare(`
    INSERT INTO asset_stack_members (project_id, stack_id, asset_id, position, added_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  assetIds.forEach((assetId, index) => insert.run(projectId, stackId, assetId, base + Q * index, addedAt));
}

/** Keys for a freshly created stack's members, in order. */
export function initialStackPositions(count) {
  return placeBetween(-1, Infinity, count);
}

/** The newest-first order an unlocked auto stack keeps (trashed members
 * included, so a restore returns them to their chronological slot). */
export function newestFirstOrder(members) {
  return [...members].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt ? -1 : 1;
    return left.id < right.id ? -1 : (left.id > right.id ? 1 : 0);
  }).map((member) => member.id);
}

/** Re-lays a whole stack out at BASE + i·GAP in its current order (the
 * one-time maintenance pass for stacks written with dense keys). Returns the
 * ids whose key changed. */
export function respaceStack(database, projectId, stackId) {
  const members = stackMembersInOrder(database, projectId, stackId);
  const keys = initialStackPositions(members.length);
  if (!keys) throw new Error("respaceStack: stack is too large to lay out.");
  const current = new Map(members.map((member) => [member.id, member.position]));
  const entries = [];
  members.forEach((member, index) => {
    if (member.position !== keys[index]) entries.push([member.id, keys[index]]);
  });
  writeStackKeys(database, projectId, stackId, current, entries);
  return entries.map(([id]) => id);
}
