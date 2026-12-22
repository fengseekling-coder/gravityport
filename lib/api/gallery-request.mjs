import { normalizeAssetSort } from "../asset-sort.js";
import { normalizeAssetTimeRange } from "../asset-time-filter.mjs";
import { galleryCollapsesStacks, gallerySearchFlattens } from "./gallery-stack-view.mjs";

export function galleryRequestFilters(body) {
  const request = body?.request && typeof body.request === "object" ? body.request : {};
  const scope = String(request.scope || "all");
  const view = request.view;
  const query = String(request.query || "");
  // Reconciliation must re-evaluate rows under the exact list-endpoint
  // semantics, so time bounds go through the same normalizer the gallery
  // request itself used.
  const timeRange = normalizeAssetTimeRange({
    createdAfter: request.createdAfter,
    createdBefore: request.createdBefore,
  });
  const requestLearningLibrary = String(request.learningLibrary || "");
  return {
    projectId: body?.projectId || body?.project || request.project || "default",
    query,
    group: String(request.facets?.group || ""),
    learningLibrary: requestLearningLibrary,
    learningEntry: requestLearningLibrary ? String(request.learningEntry || "") : "",
    learningRun: requestLearningLibrary ? String(request.learningRun || "") : "",
    category: String(request.facets?.category || ""),
    style: String(request.facets?.style || ""),
    source: String(request.facets?.source || ""),
    conversation: String(request.facets?.conversation || ""),
    generationBatch: String(request.facets?.generationBatch || ""),
    favorite: scope === "favorite",
    recent: scope === "recent" || request.recent === true,
    unorganized: scope === "unorganized",
    trash: scope === "trash",
    mediaKind: request.mediaKind === "img" || request.mediaKind === "video" ? request.mediaKind : "",
    // Stack views sort by the stack grammar (manual default): passing
    // "manual" through normalizeAssetSort would flatten it to "newest" and
    // silently reorder stack reconciliations.
    sort: request.stackId
      ? (["name", "oldest", "newest"].includes(String(request.sort || "")) ? String(request.sort) : "manual")
      : normalizeAssetSort(request.sort),
    stackId: request.stackId ? String(request.stackId) : undefined,
    collapseStacks: galleryCollapsesStacks({ view, scope, query, learningLibrary: requestLearningLibrary }),
    stackCoverAnnotations: (gallerySearchFlattens({ view, scope, query }) || requestLearningLibrary) ? false : undefined,
    boundaryCursor: request.boundaryCursor ? String(request.boundaryCursor) : undefined,
    // Review 2-6: stacks touched by the reconciled changes ride along so a
    // cover swap (its new node id is in no journal assetIds list) still
    // delivers the stack's current node row to the client.
    requestedStackIds: Array.isArray(request.affectedStackIds)
      ? request.affectedStackIds.filter((stackId) => typeof stackId === "string" && stackId.trim())
      : undefined,
    createdAfterMs: timeRange.createdAfterMs,
    createdBeforeMs: timeRange.createdBeforeMs,
    // Same card rows the gallery's pages carry (GET /api/assets?fields=card),
    // so a reconciled card has the same shape as a paged one.
    ...(body?.fields === "card" ? { cardRows: true } : {}),
  };
}
