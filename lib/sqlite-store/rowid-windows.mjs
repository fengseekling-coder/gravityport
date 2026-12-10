// Keyset windows over the assets table for passes that must not hold the event
// loop for the whole table.
//
// * rowid windows (all projects): the scan fixes its upper bound (MAX(rowid))
//   when it starts, so rows added meanwhile wait for the next scan instead of
//   being chased. Each step asks for the rowid that closes the next window
//   (`rowid >= lo ORDER BY rowid LIMIT size`), so deleted rows leave no empty
//   windows however sparse the rowids are. NOT INDEXED keeps the planner on
//   the table's own b-tree, and every value is a BigInt (safeIntegers): a
//   64-bit rowid above 2^53 would otherwise round and stall the cursor.
// * id windows (one project): the same over the (project_id, id) primary key,
//   so the project's rows are located directly.
//
// Both refuse to loop: a boundary that does not advance is an internal error.
export const ROWID_WINDOW_ROWS = 256;
const MIN_ROWID = -(2n ** 63n);

function boundedSize(size) {
  return Math.max(1, Math.floor(Number(size) || ROWID_WINDOW_ROWS));
}

/**
 * `next()` returns `{ lo, hi }` (inclusive rowid bounds, BigInt) or null when
 * the scan is complete. Windows cover only rows that existed at creation.
 */
export function createRowidWindows(database, size = ROWID_WINDOW_ROWS) {
  const rows = boundedSize(size);
  const upper = database.prepare("SELECT MAX(rowid) AS hi FROM assets").safeIntegers(true).get()?.hi ?? null;
  const boundary = database.prepare(`
    SELECT MAX(window_rowid) AS hi FROM (
      SELECT rowid AS window_rowid FROM assets NOT INDEXED WHERE rowid >= ? AND rowid <= ? ORDER BY rowid LIMIT ?
    )
  `).safeIntegers(true);
  let lo = MIN_ROWID;
  let done = upper === null;
  return {
    upper,
    next() {
      if (done) return null;
      const hi = boundary.get(lo, upper, rows)?.hi ?? null;
      if (hi === null) { done = true; return null; }
      if (hi < lo) throw new Error("rowid window did not advance");
      const window = { lo, hi };
      if (hi >= upper) done = true;
      else lo = hi + 1n;
      return window;
    },
  };
}

/** The same over one project's primary key; `next()` returns `{ after, hi }` (ids, `id > after AND id <= hi`). */
export function createProjectIdWindows(database, projectId, size = ROWID_WINDOW_ROWS) {
  const rows = boundedSize(size);
  const upper = database.prepare("SELECT MAX(id) AS hi FROM assets WHERE project_id = ?").get(projectId)?.hi ?? null;
  const boundary = database.prepare(`
    SELECT MAX(window_id) AS hi FROM (
      SELECT id AS window_id FROM assets WHERE project_id = ? AND id > ? AND id <= ? ORDER BY id LIMIT ?
    )
  `);
  let after = "";
  let done = upper === null;
  return {
    upper,
    next() {
      if (done) return null;
      const hi = boundary.get(projectId, after, upper, rows)?.hi ?? null;
      if (hi === null) { done = true; return null; }
      if (hi <= after) throw new Error("id window did not advance");
      const window = { after, hi };
      if (hi >= upper) done = true;
      else after = hi;
      return window;
    },
  };
}
