/**
 * Library-level actions: trash management and asset-stack operations.
 *
 * All requests go through mosa-api.ts (requestJson / BatchOutcome / moveAssetsToTrash).
 * Error codes thrown by the server (e.g. ASSET_STACKS_UNAVAILABLE) are preserved
 * on the thrown Error via requestJson and are never swallowed.
 *
 * API contract is derived from lib/api/asset-routes.mjs:
 *   · /api/asset-stacks/move        — body uses `project`
 *   · every other stack endpoint    — body uses `projectId`
 *   · /api/assets/{project}/{id}/restore  — project is in the URL path, no body
 *   · /api/assets/{project}/{id}/permanent — optional scope in the DELETE body
 *   · /api/trash                   — body uses `projectId`
 */

import {
  requestJson,
  moveAssetsToTrash,
  restoreAssetsBatch,
  runStackTransfer,
  isTargetOutOfScope,
  type BatchOutcome,
  type GalleryScope,
} from "./mosa-api.js";
import { wireScope } from "./selection-batches.js";

const e = encodeURIComponent;

// ---------------------------------------------------------------------------
// Trash
// ---------------------------------------------------------------------------

/**
 * Restore one or more assets from the trash in one batch request (chunked at
 * the server's batch limit). Each asset is restored independently; one failure
 * does not block the rest and is reported in `failedIds`.
 */
export async function restoreAssets(
  project: string,
  ids: string[],
  scope?: GalleryScope,
): Promise<BatchOutcome> {
  return restoreAssetsBatch(project, ids, scope);
}

/**
 * Permanently delete one or more assets from the trash.
 * Each asset is deleted independently; one failure does not block the rest.
 */
export async function permanentlyDeleteAssets(
  project: string,
  ids: string[],
  scope?: GalleryScope,
): Promise<BatchOutcome> {
  const uniqueIds = [...new Set(ids)];
  const failedIds: string[] = [];
  const outOfScopeIds: string[] = [];
  let firstError = "";

  for (const id of uniqueIds) {
    try {
      await requestJson(`/api/assets/${e(project)}/${e(id)}/permanent`, {
        method: "DELETE",
        ...(scope ? { body: { scope: wireScope(scope) } } : {}),
      });
    } catch (err) {
      if (isTargetOutOfScope(err)) outOfScopeIds.push(id);
      else {
        failedIds.push(id);
        firstError ||= err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    total: uniqueIds.length,
    succeeded: uniqueIds.length - failedIds.length - outOfScopeIds.length,
    failed: failedIds.length,
    failedIds,
    outOfScopeIds,
    firstError,
  };
}

/** Empty the entire trash for a project. Returns the server's raw result. */
export async function emptyTrash(project: string): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>("/api/trash", {
    method: "DELETE",
    body: { projectId: project },
  });
}

// ---------------------------------------------------------------------------
// Stack — individual mutations
// ---------------------------------------------------------------------------

export type StackInfo = {
  id: string;
  name: string;
  count: number;
};

/** Create a new asset stack from a list of assets. */
export async function createStack(
  project: string,
  ids: string[],
  coverAssetId?: string,
  scope?: GalleryScope,
): Promise<StackInfo> {
  const result = await requestJson<{ stack?: Record<string, unknown> }>("/api/asset-stacks", {
    method: "POST",
    body: { projectId: project, assetIds: ids, ...(coverAssetId ? { coverAssetId } : {}), scope: wireScope(scope) },
  });
  const stack = result.stack;
  if (!stack || typeof stack !== "object") throw new Error("Server returned no stack");
  return {
    id: String(stack.id ?? ""),
    name: String(stack.name ?? ""),
    count: Number(stack.count ?? 0),
  };
}

/**
 * Rename an existing stack.
 * Throws synchronously if the trimmed name is empty — no request is sent.
 */
export function renameStack(
  project: string,
  stackId: string,
  name: string,
): Promise<StackInfo> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Stack name cannot be empty");
  return requestJson<{ stack?: Record<string, unknown> }>(`/api/asset-stacks/${e(stackId)}`, {
    method: "PATCH",
    body: { projectId: project, name: trimmed },
  }).then((result) => {
    const stack = result.stack;
    if (!stack || typeof stack !== "object") throw new Error("Server returned no stack");
    return {
      id: String(stack.id ?? ""),
      name: String(stack.name ?? ""),
      count: Number(stack.count ?? 0),
    };
  });
}

/** Dissolve a stack — its member assets remain in the library. */
export async function dissolveStack(
  project: string,
  stackId: string,
): Promise<{ assetIds: string[] }> {
  return requestJson<{ assetIds?: string[] }>(`/api/asset-stacks/${e(stackId)}`, {
    method: "DELETE",
    body: { projectId: project },
  }).then((result) => ({ assetIds: Array.isArray(result.assetIds) ? result.assetIds : [] }));
}

/** Add assets to an existing stack. */
export async function addAssetsToStack(
  project: string,
  stackId: string,
  ids: string[],
): Promise<StackInfo> {
  const result = await requestJson<{ stack?: Record<string, unknown> }>(
    `/api/asset-stacks/${e(stackId)}/assets`,
    { method: "POST", body: { projectId: project, assetIds: ids } },
  );
  const stack = result.stack;
  if (!stack || typeof stack !== "object") throw new Error("Server returned no stack");
  return {
    id: String(stack.id ?? ""),
    name: String(stack.name ?? ""),
    count: Number(stack.count ?? 0),
  };
}

export interface StackDropResult {
  outOfScopeIds?: string[];
  mode: "joined" | "created" | "noop";
  stack: (StackInfo & { origin?: string; order_locked?: boolean }) | null;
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
}

/** Drop assets onto an asset card, joining its stack or creating a new stack (task 322). */
export async function dropAssetsOnCard(
  project: string,
  ids: string[],
  targetAssetId: string,
  scope?: GalleryScope,
  /** The stack the target must still be in, once an earlier write settled it. */
  targetStackId?: string,
): Promise<StackDropResult> {
  return requestJson<StackDropResult>("/api/asset-stacks/drop", {
    method: "POST",
    body: { projectId: project, assetIds: ids, targetAssetId, targetStackId, scope: wireScope(scope) },
  });
}

/** Remove assets from a stack. */
export async function removeAssetsFromStack(
  project: string,
  stackId: string,
  ids: string[],
  scope?: GalleryScope,
): Promise<BatchOutcome> {
  return runStackTransfer(ids, scope, (assetIds, batchScope) => requestJson(`/api/asset-stacks/${e(stackId)}/assets`, {
    method: "DELETE",
    body: { projectId: project, assetIds, scope: batchScope },
  }));
}

/** What one drag inside a stack (POST …/move) reports back: the journal
 *  revision it committed under, the new order key of every member it
 *  re-keyed, and — when the block went right after the row the caller's
 *  page cursor points at — the cursor that keeps the block loaded. */
export type StackMoveResult = {
  revision: number;
  positions: { id: string; position: number }[];
  /** Re-keyed members now past the caller's loaded window. */
  afterCursorIds: string[];
  nextCursor: string | null;
};

/** Move `assetIds` as one block (in their current stack order) to sit just
 *  before or after `anchorId`. Names only the dragged members, so a stale
 *  view of the rest of the stack can never be written back (A2). */
export async function moveStackMembers(
  project: string,
  stackId: string,
  assetIds: string[],
  anchorId: string,
  placement: "before" | "after",
  cursor: string | null,
  scope?: GalleryScope,
): Promise<StackMoveResult> {
  const result = await requestJson<{ revision?: unknown; positions?: unknown; afterCursorIds?: unknown; nextCursor?: unknown }>(
    `/api/asset-stacks/${e(stackId)}/move`,
    {
      method: "POST",
      body: { projectId: project, assetIds, anchorId, placement, ...(cursor ? { cursor } : {}), scope: wireScope(scope) },
    },
  );
  const positions = Array.isArray(result.positions)
    ? result.positions
      .map((entry) => entry as { id?: unknown; position?: unknown })
      .filter((entry): entry is { id: string; position: number } =>
        typeof entry.id === "string" && typeof entry.position === "number" && Number.isFinite(entry.position))
      .map((entry) => ({ id: entry.id, position: entry.position }))
    : [];
  return {
    revision: Number(result.revision) || 0,
    positions,
    afterCursorIds: Array.isArray(result.afterCursorIds)
      ? result.afterCursorIds.filter((id): id is string => typeof id === "string")
      : [],
    nextCursor: typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : null,
  };
}

/** Reorder the members of a stack. The full member list must be supplied. */
export async function reorderStack(
  project: string,
  stackId: string,
  orderedIds: string[],
): Promise<StackInfo> {
  const result = await requestJson<{ stack?: Record<string, unknown> }>(
    `/api/asset-stacks/${e(stackId)}/order`,
    { method: "PATCH", body: { projectId: project, assetIds: orderedIds } },
  );
  const stack = result.stack;
  if (!stack || typeof stack !== "object") throw new Error("Server returned no stack");
  return {
    id: String(stack.id ?? ""),
    name: String(stack.name ?? ""),
    count: Number(stack.count ?? 0),
  };
}

/**
 * Assign a stack to a group (or remove it from one by passing "").
 * The server treats an empty string as "ungrouped".
 */
export async function assignStackToGroup(
  project: string,
  stackId: string,
  group: string,
  scope?: GalleryScope,
): Promise<StackInfo> {
  const result = await requestJson<{ stack?: Record<string, unknown> }>(
    `/api/asset-stacks/${e(stackId)}/group`,
    { method: "POST", body: { projectId: project, group, scope: wireScope(scope) } },
  );
  const stack = result.stack;
  if (!stack || typeof stack !== "object") throw new Error("Server returned no stack");
  return {
    id: String(stack.id ?? ""),
    name: String(stack.name ?? ""),
    count: Number(stack.count ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Stack — list members (pagination)
// ---------------------------------------------------------------------------

/**
 * Retrieve all member asset IDs of a stack by paging through the
 * /api/asset-stacks/{id}/assets endpoint with limit=250.
 *
 * Detects cursor loops (same cursor appearing twice) and throws to prevent
 * infinite loops.  AbortSignal is respected on each page request.
 */
export async function listStackMemberIds(
  project: string,
  stackId: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const seenCursors = new Set<string>();
  const memberIds: string[] = [];
  let cursor = "";

  for (;;) {
    if (signal?.aborted) throw new Error("listStackMemberIds aborted");
    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new Error("listStackMemberIds: cursor repeated — possible infinite pagination loop");
      }
      seenCursors.add(cursor);
    }

    const params = new URLSearchParams({ project, limit: "250" });
    if (cursor) params.set("cursor", cursor);

    const data = await requestJson<{
      assets?: Record<string, unknown>[];
      page?: { nextCursor?: string | null };
    }>(`/api/asset-stacks/${e(stackId)}/assets?${params.toString()}`, { signal });

    if (Array.isArray(data.assets)) {
      for (const asset of data.assets) {
        const id = String(asset?.id ?? "");
        if (id) memberIds.push(id);
      }
    }

    const nextCursor = data.page?.nextCursor;
    cursor = nextCursor != null ? String(nextCursor) : "";
    if (!cursor) break;
  }

  return memberIds;
}

export type StackMemberPathEntry = { id: string; imagePath: string };

/**
 * Retrieve every member of a stack together with its image file path, in stack
 * order — the input for dragging a whole stack out to another app. Same
 * pagination guardrails as listStackMemberIds: a repeated cursor throws
 * instead of looping, and an already-aborted signal never sends a request.
 * Reads the slim selection rows (id and file path), in pages of up to 5000.
 */
export async function listStackMemberPaths(
  project: string,
  stackId: string,
  signal?: AbortSignal,
): Promise<StackMemberPathEntry[]> {
  const seenCursors = new Set<string>();
  const members: StackMemberPathEntry[] = [];
  let cursor = "";

  for (;;) {
    if (signal?.aborted) throw new Error("listStackMemberPaths aborted");
    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new Error("listStackMemberPaths: cursor repeated — possible infinite pagination loop");
      }
      seenCursors.add(cursor);
    }

    // Only ids and file paths are needed (fields=selection): a stack of
    // hundreds of cards then comes as one small page, not as megabytes of
    // card rows the local service has to build, and no count is taken.
    const params = new URLSearchParams({ project, limit: "5000", fields: "selection", includeTotal: "0" });
    if (cursor) params.set("cursor", cursor);

    const data = await requestJson<{
      assets?: Record<string, unknown>[];
      page?: { nextCursor?: string | null };
    }>(`/api/asset-stacks/${e(stackId)}/assets?${params.toString()}`, { signal });

    if (Array.isArray(data.assets)) {
      for (const asset of data.assets) {
        const id = String(asset?.id ?? "");
        if (!id) continue;
        members.push({
          id,
          imagePath: String(asset?.image_path ?? ""),
        });
      }
    }

    const nextCursor = data.page?.nextCursor;
    cursor = nextCursor != null ? String(nextCursor) : "";
    if (!cursor) break;
  }

  return members;
}
