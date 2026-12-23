// Store methods the resident read worker may run. Every one is a pure read:
// it may build connection-local TEMP tables and in-memory caches, but never
// writes the library. A method that does write would fail with
// SQLITE_READONLY on the worker's connection and be re-run on the writer, so
// a mistake here costs a round trip, never data.
//
// Not listed on purpose (they write, or must read on the writer):
// libraryRevision / libraryChangeState / listLibraryChangesSince (flush the
// derivative journal first), listProjects (ensureProject), ensureAssetPalette
// (palette backfill), similarCheckState / verifyImportResolve (lazy digest
// writes), find* (read-then-write ingest checks), file streams.
export const READ_WORKER_METHODS = new Set([
  "listAssetPage",
  "listAssetStackAssets",
  "listGalleryRowsForAssets",
  "getAssetStack",
  "getAssetVersionHistory",
  "getRecipeSnapshotHistory",
  "getAssetGenerationHistory",
  "getGenerationLineage",
  "listGroups",
  "getGroupStats",
  "getAssetCanvasStates",
]);
