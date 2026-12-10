// Keyset windows over the assets table. A whole-table pass that must not hold
// the event loop walks the table in windows of `size` existing rows: each step
// asks for the rowid that closes the next window (`rowid > after ORDER BY rowid
// LIMIT size`), so deleted rows leave no empty windows however sparse the
// rowids are. NOT INDEXED keeps the planner on the table's own rowid b-tree:
// with an index on project_id it would otherwise walk that whole index for
// every window.
export const ROWID_WINDOW_ROWS = 256;
export const FIRST_ROWID = -Number.MAX_SAFE_INTEGER;

export function createRowidWindows(database, size = ROWID_WINDOW_ROWS) {
  const next = database.prepare(`
    SELECT MAX(window_rowid) AS hi FROM (
      SELECT rowid AS window_rowid FROM assets NOT INDEXED WHERE rowid > ? ORDER BY rowid LIMIT ?
    )
  `);
  const rows = Math.max(1, Math.floor(Number(size) || ROWID_WINDOW_ROWS));
  /** Last rowid of the window that follows `after`, or null when no rows remain. */
  return (after) => {
    const hi = next.get(after, rows)?.hi;
    return hi == null ? null : Number(hi);
  };
}
