import { searchMcpAssets } from "../mcp-asset-search.mjs";

// The first lexical search in a fresh MCP process reads the asset rows and the
// search index from disk (the database file is usually not in the OS cache).
// Running one real search while the assistant is still thinking moves that
// one-time cost off the first user-visible call. It must stay invisible:
// no library, an empty library, a closed store or any error simply skips it.

const WORD_PATTERN = /[\p{L}\p{N}]{3,24}/gu;

function pickWarmupWord(asset) {
  for (const field of [asset?.prompt, asset?.asset, asset?.theme]) {
    const words = String(field || "").normalize("NFKC").match(WORD_PATTERN);
    if (words?.length) return words[0];
  }
  return "";
}

/**
 * Runs one search that has the same shape as an `asset_search` call, using a
 * word taken from the newest asset so the query has hits. Resolves to true
 * when a search ran. Never throws.
 */
export async function warmMcpSearchPath({ store, isClosed = () => false, projectId = "default" } = {}) {
  try {
    if (!store || typeof store.listAssetPage !== "function" || store.storageKind === "json" || isClosed()) return false;
    const newest = await store.listAssetPage({ projectId, limit: 1, includeTotal: false });
    const word = pickWarmupWord(newest?.assets?.[0]);
    if (!word || isClosed()) return false;
    await searchMcpAssets({ store, projectId, query: word, limit: 20 });
    return true;
  } catch {
    return false;
  }
}
