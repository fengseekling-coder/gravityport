/**
 * Type declarations for sqlite-asset-store.mjs
 * This file provides TypeScript types without migrating the implementation.
 */

import type { Database } from 'better-sqlite3';

export interface StoredAsset {
  id: string;
  project_id: string;
  asset: string;
  original_path: string;
  content_sha256: string;
  prompt?: string;
  skill?: string;
  style?: string;
  ratio?: string;
  business_fields?: Record<string, unknown>;
  theme?: string;
  tags?: string[];
  favorite?: boolean;
  archived?: boolean;
  deleted_at?: string | null;
  group?: string;
  category?: string;
  rating?: number;
  parent_asset_id?: string;
  version_change?: string;
  child_asset_ids?: string[];
  created_at?: string;
  updated_at?: string;
  source?: Record<string, unknown>;
  source_type?: string;
  image_path?: string;
  preview_path?: string;
  thumbnail_path?: string;
  /** Dominant colors as hex strings, largest share first; [] when not computed. */
  palette?: string[];
  image_url?: string;
  preview_url?: string;
  thumbnail_url?: string;
  prompt_file?: string;
  recipe_snapshots?: unknown[];
  active_recipe_snapshot_id?: string | null;
  stack?: { id: string; count: number; match_count?: number };
  stack_position?: number;
  [key: string]: unknown;
}

export interface AssetListFilters {
  projectId?: string;
  query?: string;
  source?: string;
  conversation?: string;
  generationBatch?: string;
  category?: string;
  style?: string;
  favorite?: boolean;
  recent?: boolean;
  createdAfterMs?: number;
  createdBeforeMs?: number;
  unorganized?: boolean;
  archived?: boolean;
  trash?: boolean;
  group?: string;
  limit?: number;
  cursor?: string;
  sort?: string;
  mediaKind?: string;
  collapseStacks?: boolean;
  includeTotal?: boolean;
  boundaryCursor?: string;
  assetIds?: string[];
  /** Gallery card rows (rowToCardAsset): long texts cut, detail-only fields left out, `fields: "card"`. */
  cardRows?: boolean;
  [key: string]: unknown;
}

export interface AssetPage {
  assets: StoredAsset[];
  page: {
    nextCursor: string | null;
    limit: number;
    sort: string;
    total: number | null;
  };
}

type AssetSelectionPage = Omit<AssetPage, 'assets'> & {
  assets: Array<Pick<StoredAsset, 'id' | 'image_path'> & { stack?: { id: string } }>;
};

export interface AssetStackSummary {
  id: string;
  name?: string;
  count: number;
  cover_asset_id: string;
  created_at?: string;
  updated_at?: string;
  origin?: string;
  session_key?: string;
  order_locked?: boolean;
}

export interface StoredCanvasMark {
  id?: string;
  x: number;
  y: number;
  text: string;
}

export interface StoredAssetCanvasState {
  is_final: boolean;
  marks: StoredCanvasMark[];
  pos_x: number | null;
  pos_y: number | null;
  updated_at: string;
}

export interface StoredAssetCanvasStatePatch {
  is_final?: boolean;
  marks?: Array<Partial<StoredCanvasMark> & { x: number; y: number }>;
  pos_x?: number | null;
  pos_y?: number | null;
}

export interface GroupInfo {
  name: string;
  project_id: string;
  style?: string;
  skill?: string;
  theme?: string;
  count: number;
}

export interface TargetScope {
  request: {
    project?: string;
    view?: string;
    scope?: "all" | "favorite" | "unorganized" | "trash";
    query?: string;
    sort?: string;
    facets?: Record<string, string>;
    mediaKind?: "all" | "img" | "video";
    learningLibrary?: string;
    learningEntry?: string;
    learningRun?: string;
    stackId?: string;
    createdAfter?: string | number;
    createdBefore?: string | number;
    boundaryCursor?: string;
    affectedStackIds?: string[];
  };
  stackOf?: Record<string, string>;
  loadedThrough?: string | null;
}

interface TargetOptions {
  scope?: TargetScope;
}

type BatchFailure = { id: string; ok: false; code: string; error: string };

export interface SqliteAssetStore {
  readonly supportsTargetScope: true;
  listAssets(filters: AssetListFilters): Promise<StoredAsset[]>;
  listAssetPage(filters: AssetListFilters & { selectionOnly: true }): Promise<AssetSelectionPage>;
  listAssetPage(filters: AssetListFilters): Promise<AssetPage>;
  getAssetStack(projectId: string, stackId: string): Promise<AssetStackSummary>;
  getAssetStackMemberships(projectId: string, assetIds: string[]): Promise<Record<string, AssetStackSummary>>;
  listAssetStacks(projectId: string, options?: { query?: string; limit?: number }): Promise<{ stacks: AssetStackSummary[]; truncated: boolean }>;
  listAssetStackAssets(projectId: string, stackId: string, filters: AssetListFilters & { selectionOnly: true }): Promise<AssetSelectionPage & { stack: AssetStackSummary }>;
  listAssetStackAssets(projectId: string, stackId: string, filters?: AssetListFilters): Promise<AssetPage & { stack: AssetStackSummary }>;
  createAssetStack(projectId: string, assetIds: string[], options?: TargetOptions & { coverAssetId?: string }): Promise<AssetStackSummary>;
  addAssetsToStack(projectId: string, stackId: string, assetIds: string[]): Promise<AssetStackSummary>;
  applySessionTitle(projectId: string, sessionKey: string, title: string): Promise<{ stackId: string; renamed: boolean }>;
  reorderAssetStack(projectId: string, stackId: string, assetIds: string[]): Promise<AssetStackSummary>;
  moveAssetStackMembers(projectId: string, stackId: string, assetIds: string[], anchorAssetId: string, placement?: "before" | "after", options?: TargetOptions & { cursor?: string | null }): Promise<{ stack: AssetStackSummary | null; revision: number; positions: { id: string; position: number }[]; afterCursorIds: string[]; nextCursor: string | null }>;
  removeAssetsFromStack(projectId: string, stackId: string, assetIds: string[], options?: TargetOptions): Promise<{ outOfScopeIds?: string[]; dissolved: boolean; remainingAssetId: string | null; stack: AssetStackSummary | null }>;
  moveAssetsToStack(
    projectId: string,
    assetIds: string[],
    targetStackId: string | null,
    options?: TargetOptions,
  ): Promise<{
    outOfScopeIds?: string[];
    target: AssetStackSummary | null;
    sources: Array<{
      stackId: string;
      name: string;
      memberIdsBefore: string[];
      movedAssetIds: string[];
      dissolved: boolean;
      remainingAssetId: string | null;
    }>;
    movedAssetIds: string[];
    previouslyLooseAssetIds: string[];
  }>;
  dropAssetsOnAsset(
    projectId: string,
    assetIds: string[],
    targetAssetId: string,
    options?: TargetOptions & {
      targetStackId?: string;
      placeBefore?: { assetId: string; anchorIds: string[] };
    },
  ): Promise<{
    outOfScopeIds?: string[];
    mode: "joined" | "created" | "noop";
    stack: AssetStackSummary | null;
    sources: Array<{
      stackId: string;
      name: string;
      memberIdsBefore: string[];
      movedAssetIds: string[];
      dissolved: boolean;
      remainingAssetId: string | null;
    }>;
    movedAssetIds: string[];
    previouslyLooseAssetIds: string[];
  }>;
  undoStackDrop(projectId: string, plan: {
    stackId: string;
    created: boolean;
    targetAssetId: string;
    looseAssetIds: string[];
    sources: Array<{
      stackId: string;
      name: string;
      memberIds: string[];
      movedAssetIds: string[];
      dissolved: boolean;
      remainingAssetId: string | null;
    }>;
  }): Promise<{ undone: true }>;
  assignAssetStackToGroup(projectId: string, stackId: string, groupName: string, options?: TargetOptions): Promise<{
    id: string; group: string; assetIds: string[]; partial: boolean;
  }>;
  dissolveAssetStack(projectId: string, stackId: string): Promise<{ id: string; assetIds: string[]; dissolved: true }>;
  getAsset(projectId: string, assetId: string): Promise<StoredAsset | null>;
  ensureAssetPalette(projectId: string, assetId: string): Promise<StoredAsset | null>;
  /** Task 291 manual-import dedupe: per-batch similarity state. Read-only except the lazy pixel-digest cache column. */
  similarCheckState(projectId: string, assetIds: string[]): Promise<{
    pending: string[];
    unchecked: string[];
    identical: Array<{ newAssetId: string; existingAssetId: string }>;
    matches: Array<{ newAssetId: string; existingAssetId: string; distance: number; newWidth: number; newHeight: number; existingWidth: number; existingHeight: number; clearer: boolean }>;
  }>;
  /** One-shot background backfill of perceptual hashes from published thumbnails; no-op once done. */
  startPerceptualHashBackfill(): void;
  /**
   * Deferred open maintenance (task 347, rule 27): post-upgrade whole-library
   * verification, marker-gated derived-column re-derivations, the six one-time
   * repairs and the FTS trash-row cleanup, all after the service listens.
   * Runtime-only — MCP/CLI opens never call it. Resolves when every step has
   * settled (shutdown holds on it); never rejects. An aborted `signal` stops
   * the sweep between two batches; the next open finishes what it left.
   */
  startDeferredMaintenance(options?: { signal?: AbortSignal | null }): Promise<void>;
  /** Task 350: dialog state for the failed post-upgrade check — shows until the user acknowledges. */
  schemaUpgradeNoticeState(): { shouldShow: boolean; backupPath: string | null; targetVersion: number | null; checkedAt: string | null };
  /** Task 350: one-way "user saw the dialog" latch on the failed verify record. */
  acknowledgeSchemaUpgradeNotice(): boolean;
  /** Cached display-pixel digest ("", never computed) — forwarded to replaceAssetMedia on "replace with sharper". */
  cachedPerceptualPixelDigest(projectId: string, assetId: string): Promise<string>;
  /** Server-side re-verification for /api/import/resolve; { ok: false, code } rejects without touching anything. */
  verifyImportResolve(projectId: string, action: Record<string, unknown>): Promise<{ ok: boolean; code?: string }>;
  createAsset(params: Record<string, unknown>, options?: Record<string, unknown>): Promise<StoredAsset>;
  /**
   * `options.tagChange` adds/removes tags against the list read inside the write transaction instead of
   * replacing it (cannot be combined with `metadata.tags`); a change that alters nothing returns the asset untouched.
   */
  updateMetadata(projectId: string, assetId: string, metadata: Record<string, unknown>, options?: { tagChange?: { add?: string[]; remove?: string[] } }): Promise<StoredAsset>;
  /** Atomic tag add/remove: concurrent editors each keep their changes. Adding a present tag or removing a missing one is a no-op. */
  updateAssetTags(projectId: string, assetId: string, change: { add?: string[]; remove?: string[] }): Promise<StoredAsset>;
  updateCuration(projectId: string, assetId: string, input: Record<string, unknown>): Promise<StoredAsset>;
  getAssetCanvasStates(projectId: string, assetIds: string[]): Promise<Record<string, StoredAssetCanvasState>>;
  updateAssetCanvasState(projectId: string, assetId: string, input: StoredAssetCanvasStatePatch): Promise<StoredAssetCanvasState>;
  clearAssetCanvasPositions(projectId: string, assetIds: string[]): Promise<{ cleared: number }>;
  /** Batch "标为已整理": writes only the curated flag; reports the prior flag and whether the asset was organized before. */
  setAssetsCurated(
    projectId: string,
    assetIds: string[],
    curated: boolean,
    options?: TargetOptions,
  ): Promise<{
    results: Array<
      | { id: string; curated: boolean; previous_curated: boolean; was_organized: boolean }
      | { id: string; ok: false; code: string; error: string }
    >;
    partial: boolean;
  }>;
  replaceAssetMedia(projectId: string, assetId: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<StoredAsset>;
  setAssetsFavorite(projectId: string, assetIds: string[], favorite: boolean, options: { scope: TargetScope }): Promise<{
    results: Array<{ id: string; favorite: boolean } | BatchFailure>; partial: boolean;
  }>;
  assignAssetsToGroup(projectId: string, assetIds: string[], groupName: string, options?: TargetOptions): Promise<{
    results: Array<{ id: string; group: string } | BatchFailure>; partial: boolean;
  }>;
  toggleFavorite(projectId: string, assetId: string): Promise<StoredAsset>;
  assetFileInfo(projectId: string, fileName: string): Promise<{ size: number }>;
  assetReadStream(projectId: string, fileName: string, options?: { start?: number; end?: number }): Promise<NodeJS.ReadableStream>;
  archiveAsset(projectId: string, assetId: string): Promise<StoredAsset>;
  deleteAsset(projectId: string, assetId: string, context?: { reason?: string }): Promise<Record<string, unknown>>;
  restoreAsset(projectId: string, assetId: string): Promise<StoredAsset>;
  deleteAssets(projectId: string, assetIds: string[], context?: TargetOptions & { reason?: string }): Promise<{ results: Array<Record<string, unknown>> }>;
  restoreAssets(projectId: string, assetIds: string[], options?: TargetOptions): Promise<{ results: Array<Record<string, unknown>> }>;
  permanentlyDeleteAsset(projectId: string, assetId: string, options?: TargetOptions): Promise<Record<string, unknown>>;
  purgeExpiredTrash(options?: { nowMs?: number; retentionMs?: number }): Promise<{ due: number; removed: number; failed: number }>;
  emptyTrash(projectId?: string): Promise<{ removed: number; failed: Array<Record<string, unknown>>; partial: boolean }>;
  cleanupPermanentDeletionStaging(): Promise<{ removed: number; failed: number }>;
  cleanupOrphanedManagedFiles(options?: { olderThanMs?: number; includeDerivatives?: boolean }): Promise<{ removed: number; failed: number }>;
  cleanupOrphanedDerivativeFiles(options?: { olderThanMs?: number; signal?: AbortSignal | null }): Promise<{ removed: number; failed: number; skipped?: boolean; reason?: string }>;
  isAssetActive(projectId: string, assetId: string): Promise<boolean>;
  withAssetLifecycleLock<T>(projectId: string, assetId: string, task: () => Promise<T>): Promise<T>;
  duplicateAsset(projectId: string, assetId: string): Promise<StoredAsset>;
  createVersion(projectId: string, parentId: string, params: Record<string, unknown>): Promise<StoredAsset>;
  versionHistory(projectId: string, assetId: string): Promise<unknown>;
  recordGenerationEvent(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  applyGenerationMessageBindings(input: Record<string, unknown>): Promise<{ matched: number; updated: number; unchanged: number; conflicts: number; unmatched: number }>;
  listGenerationEvents(projectId: string, filters?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
  recordGenerationRelation(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteGenerationRelation(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateGenerationRelation(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateGenerationRelationCandidate(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  getGenerationLineage(projectId: string, generationId: string): Promise<Record<string, unknown>>;
  getAssetGenerationHistory(projectId: string, assetId: string): Promise<Record<string, unknown>>;
  listGroups(projectId: string): Promise<GroupInfo[]>;
  listNavigationStats(projectId: string): Promise<Record<string, unknown>>;
  createGroup(projectId: string, name: string): Promise<void>;
  renameGroup(projectId: string, groupName: string, nextGroupName: string): Promise<Record<string, unknown>>;
  deleteGroup(projectId: string, groupName: string, options?: { deleteAssets?: boolean }): Promise<Record<string, unknown>>;
  findAssetByContentHash(projectId: string, contentHash: string): Promise<StoredAsset | null>;
  /** Absolute original path inside this library whose content hash matches, or "" — trash rows included, live rows preferred. Callers must re-hash the file before trusting it. */
  findOriginalByContentHash(projectId: string, contentHash: string): Promise<string>;
  isReferenceHardlinkMigrationDone(): Promise<boolean>;
  completeReferenceHardlinkMigration(): Promise<void>;
  findAssetBySourcePath(projectId: string, sourcePath: string): Promise<StoredAsset | null>;
  /** Provider-identity lookup for media replacement: `mediaKind` ("image" | "video") pins the media type, copies and versions never match. */
  findAssetByProviderIdentity(projectId: string, provider: string, providerAssetId?: string, logicalOutputId?: string, mediaKind?: string): Promise<StoredAsset | null>;
  findAssetByPixelHash(projectId: string, pixelHash: string): Promise<StoredAsset | null>;
  libraryRevision(projectId?: string): Promise<string>;
  libraryChangeState(projectId?: string): Promise<{ revision: number; oldestRevision: number | null }>;
  listLibraryChangesSince(projectId: string, sinceRevision: number, options?: { limit?: number }): Promise<{ sinceRevision: number | null; currentRevision: number; oldestRevision: number | null; complete: boolean; changes: Array<Record<string, unknown>> }>;
  listGalleryRowsForAssets(filters: Record<string, unknown>, assetIds: string[]): Promise<{ rows: StoredAsset[]; rowByAssetId: Record<string, string>; afterCursorRowIds?: string[]; total: number | null; stack: AssetStackSummary | null }>;
  findAutomaticIngestSuppression(projectId: string, hashes: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  listAutomaticIngestSuppressions(projectId: string): Promise<Array<Record<string, unknown>>>;
  clearAutomaticIngestSuppression(projectId: string, hashes: Record<string, unknown>): Promise<number>;
  recordAutomaticIngestSuppression(projectId: string, record: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  recentAssets(options: { projectId: string; hoursAgo: number; limit: number }): Promise<StoredAsset[]>;
  queueDerivative(projectId: string, assetId: string, kind: string): Promise<void>;
  saveVideoPoster(projectId: string, assetId: string, image: Buffer, options: {
    contentVersion: string;
    videoWidth?: number;
    videoHeight?: number;
    duration?: number;
  }): Promise<StoredAsset>;
  readDerivative(projectId: string, assetId: string, kind: string): Promise<{ stream: NodeJS.ReadableStream; fileName: string }>;
  close(): void;
  storage: string;
  libraryDir?: string;
  assetsRoot?: string;
  db?: Database;
  [key: string]: unknown;
}

export interface SqliteAssetStoreOptions {
  projectRoot: string;
  managerDir: string;
  libraryDir: string;
  /** Test seam (task 348): free bytes on a volume, for the compaction gate. */
  freeDiskBytes?: (path: string) => number;
}

export function createSqliteAssetStore(options: SqliteAssetStoreOptions): SqliteAssetStore;
export const TRASH_RETENTION_MS: number;
