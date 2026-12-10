// Search result page cache for the SQLite store.
//
// A cached page holds every asset row in full: prompt, source JSON and
// business fields. In real libraries a 100-row page retains roughly 2–3 MB of
// heap (median prompt ≈2.5 KB, p99 above 40 KB, stored as two-byte strings
// when they contain CJK text). The previous cache kept up to 64 pages, cleared
// only when it filled up or the library changed locally, and a 2026-12 memory
// audit measured 37 MB of the desktop main process heap held by it after six
// searches. Hits are almost always a repeated first page (typing back to an
// earlier query, re-reading a view), so a few pages cover them.
//
// Bounds and invalidation:
// - at most `maxEntries` pages and `maxRows` asset rows in total; the least
//   recently used page goes first, and a page larger than `maxRows` is not
//   cached at all;
// - every entry belongs to one (localRevision, dataVersion) stamp. Both only
//   ever increase, so the first request under a new stamp drops every entry:
//   pages made stale by another connection's write never linger;
// - after `idleMs` without a lookup the cache empties itself, so a library left
//   open in the background does not keep search results it will never serve.

export const SEARCH_PAGE_CACHE_MAX_ENTRIES = 16;
export const SEARCH_PAGE_CACHE_MAX_ROWS = 400;
export const SEARCH_PAGE_CACHE_IDLE_MS = 120_000;

function rowCount(result) {
  return Array.isArray(result?.assets) ? result.assets.length : 0;
}

export function createSearchPageCache({
  maxEntries = SEARCH_PAGE_CACHE_MAX_ENTRIES,
  maxRows = SEARCH_PAGE_CACHE_MAX_ROWS,
  idleMs = SEARCH_PAGE_CACHE_IDLE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const entries = new Map();
  let rows = 0;
  let stamp = null;
  let idleTimer = null;

  function clear() {
    entries.clear();
    rows = 0;
    stamp = null;
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
  }

  function touch() {
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
    if (!entries.size || !(idleMs > 0)) return;
    idleTimer = setTimer(clear, idleMs);
    idleTimer?.unref?.();
  }

  // Entries from an older stamp can never be served again.
  function align(localRevision, dataVersion) {
    const next = `${localRevision}:${dataVersion}`;
    if (stamp === next) return;
    clear();
    stamp = next;
  }

  function drop(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    rows -= entry.rows;
  }

  return {
    /** Returns a private copy of the cached page, or null. */
    get(key, localRevision, dataVersion) {
      align(localRevision, dataVersion);
      const entry = entries.get(key);
      if (!entry) {
        touch();
        return null;
      }
      // Re-insert: Map order is the recency order.
      entries.delete(key);
      entries.set(key, entry);
      touch();
      return structuredClone(entry.result);
    },
    /** Stores a private copy of `result`. */
    set(key, localRevision, dataVersion, result) {
      align(localRevision, dataVersion);
      drop(key);
      const pageRows = rowCount(result);
      if (pageRows > maxRows || maxEntries < 1) {
        touch();
        return;
      }
      while (entries.size && (entries.size >= maxEntries || rows + pageRows > maxRows)) {
        drop(entries.keys().next().value);
      }
      entries.set(key, { rows: pageRows, result: structuredClone(result) });
      rows += pageRows;
      touch();
    },
    clear,
    get size() {
      return entries.size;
    },
    get rows() {
      return rows;
    },
  };
}
