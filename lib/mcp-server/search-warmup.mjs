// The first lexical search in a fresh MCP process reads the asset rows and the
// search index from disk (the database file is usually not in the OS cache).
// While the client is still silent right after the process started, two small
// reads move part of that one-time cost off the first user-visible call. The
// warm-up must stay invisible and cheap: no library, an empty library, a closed
// store or any error simply skips it; it never counts a total (the expensive
// part of a search) and it stops at once when the client sends anything.

const WORD_PATTERN = /[\p{L}\p{N}]{3,24}/gu;
const DEFAULT_IDLE_MS = 600;

function pickWarmupWord(asset) {
  for (const field of [asset?.prompt, asset?.asset, asset?.theme]) {
    const words = String(field || "").normalize("NFKC").match(WORD_PATTERN);
    if (words?.length) return words[0];
  }
  return "";
}

/**
 * Two reads: the newest asset, then a one-row search for a word taken from it
 * (prepares the search statement and pulls its first index pages into cache).
 * Resolves to true when both ran. Never throws. `hasTraffic` is checked before
 * each read so a message from the client ends the warm-up.
 */
export async function warmMcpSearchPath({ store, isClosed = () => false, hasTraffic = () => false, projectId = "default" } = {}) {
  try {
    if (!store || typeof store.listAssetPage !== "function" || store.storageKind === "json" || isClosed() || hasTraffic()) return false;
    const newest = await store.listAssetPage({ projectId, limit: 1, includeTotal: false });
    const word = pickWarmupWord(newest?.assets?.[0]);
    if (!word || isClosed() || hasTraffic()) return false;
    await store.listAssetPage({ projectId, query: word, limit: 1, includeTotal: false });
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `run` once after `idleMs` of silence from the client (no message at all
 * since the process started). The timer is unref'd, so it never keeps the
 * process alive.
 */
export function scheduleIdleSearchWarmup({ run, hasTraffic = () => false, idleMs = DEFAULT_IDLE_MS, setTimer = setTimeout } = {}) {
  const timer = setTimer(() => {
    if (hasTraffic()) return;
    void run();
  }, Math.max(0, Number(idleMs) || DEFAULT_IDLE_MS));
  timer?.unref?.();
  return timer;
}
