import { galleryRequestFilters } from "../api/gallery-request.mjs";
import { assetStoreError } from "../asset-version-history.mjs";
import { sanitizeId, sanitizeProjectId } from "./util.mjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const assetKey = (id) => sanitizeId(id, "asset");
const invalid = () => assetStoreError("TARGET_SCOPE_INVALID", "Invalid selection scope.");
const rejection = { code: "TARGET_OUT_OF_SCOPE", error: "The target is no longer in this view." };
export const outOfScope = () => assetStoreError(rejection.code, rejection.error);
export const rejectedItem = (id) => ({ id, ok: false, ...rejection });

export function validateTargetScope(scope, assetIds) {
  if (!record(scope) || !record(scope.request)) throw invalid();
  const { request, stackOf = {}, loadedThrough = null } = scope;
  if (!record(stackOf) || (loadedThrough !== null && (typeof loadedThrough !== "string" || !loadedThrough.trim()))) throw invalid();
  if (request.facets != null && (!record(request.facets) || Object.values(request.facets).some((v) => typeof v !== "string"))) throw invalid();
  for (const field of ["project", "view", "scope", "query", "sort", "stackId", "learningLibrary", "learningEntry", "learningRun", "mediaKind"]) {
    if (request[field] != null && typeof request[field] !== "string") throw invalid();
  }
  // Missing or misspelled root views would silently flatten hidden stack members.
  const explicitView = request.stackId || request.query?.trim() || request.learningLibrary || request.scope === "trash";
  if (request.view !== "gallery" && (request.view != null || !explicitView)) throw invalid();
  if (request.scope && !["all", "favorite", "recent", "unorganized", "trash"].includes(request.scope)) throw invalid();
  if (request.mediaKind && !["all", "img", "video"].includes(request.mediaKind)) throw invalid();
  if (request.recent != null && typeof request.recent !== "boolean") throw invalid();
  if (request.stackId && (!sanitizeId(request.stackId, "") || request.scope === "trash")) throw invalid();
  const requested = new Set(assetIds);
  const stacks = new Map();
  for (const [id, stack] of Object.entries(stackOf)) {
    if (!requested.has(id) || typeof stack !== "string" || !sanitizeId(stack, "")) throw invalid();
    const key = assetKey(id);
    const stackId = sanitizeId(stack, "stack");
    if (stacks.has(key) && stacks.get(key) !== stackId) throw invalid();
    stacks.set(key, stackId);
  }
  // Two spellings of one id cannot describe two different selection intents.
  for (const id of requested) {
    if (typeof id !== "string") throw invalid();
    const key = sanitizeId(id, "");
    if (!key || assetKey(key) !== key) throw invalid();
    if (stacks.has(key) && !Object.hasOwn(stackOf, id)) throw invalid();
  }
  return stacks;
}

// Result lists refer to the input selection. Stack summaries keep stored ids.
export function echoSelectionIds(assetIds, result) {
  const first = new Map();
  for (const id of assetIds) {
    const key = assetKey(id);
    if (!first.has(key)) first.set(key, id);
  }
  const echo = (id) => first.get(id) ?? id;
  if (result.positions) {
    result.positions = result.positions.map((entry) => ({ ...entry, id: echo(entry.id) }));
    result.afterCursorIds = result.afterCursorIds.map(echo);
  } else {
    result.movedAssetIds = result.movedAssetIds.map(echo);
    result.previouslyLooseAssetIds = result.previouslyLooseAssetIds.map(echo);
    for (const source of result.sources) source.movedAssetIds = source.movedAssetIds.map(echo);
  }
  return result;
}

export function createTargetScope({ database, membership }) {
  function read(projectId, scope, assetIds, { stackId, reorder, dropId } = {}) {
    // The landing card carries its identity in stackOf like a dragged one.
    const stacks = validateTargetScope(scope, dropId ? [...assetIds, dropId] : assetIds);
    const { request } = scope;
    if (request.project && sanitizeProjectId(request.project) !== projectId) throw invalid();
    let filters;
    try {
      filters = galleryRequestFilters({ projectId, request });
    } catch {
      throw invalid();
    }
    // Reconciliation hints must never expand a write or bound a non-ordering edit.
    filters.requestedStackIds = stackId ? [stackId] : [];
    filters.boundaryCursor = reorder ? (scope.loadedThrough === undefined ? reorder.cursor : scope.loadedThrough) : undefined;
    const ids = new Set(assetIds.map(assetKey));
    if (dropId) ids.add(dropId);
    if (reorder) {
      if (!filters.stackId || sanitizeId(filters.stackId, "stack") !== reorder.stackId) throw outOfScope();
      ids.add(reorder.anchorId);
    }
    let page;
    try {
      page = membership(filters, [...ids]);
    } catch (error) {
      if (error.code === "INVALID_STACK_CURSOR") throw invalid();
      throw error;
    }
    const cards = new Set();
    const visibleStacks = new Set();
    for (const row of page.rows) {
      if (page.collapsed && row.stack) visibleStacks.add(row.stack.id);
      else cards.add(row.id);
    }
    if (stackId && !visibleStacks.has(stackId)) throw outOfScope();
    if (reorder && !cards.has(reorder.anchorId)) throw outOfScope();
    return { cards, stacks, visibleStacks, collapsed: page.collapsed };
  }

  function verify(projectId, scope, assetIds, options = {}) {
    const { cards, stacks, visibleStacks, collapsed } = read(projectId, scope, assetIds, options);
    const allowed = new Set();
    const rejected = new Set();
    // A matching sibling can make the node visible, never a departed member.
    const ids = [...new Set(assetIds.map(assetKey))];
    if (options.dropId && !ids.includes(options.dropId)) ids.push(options.dropId);
    const active = new Map();
    if (ids.length && (collapsed || options.removeFrom)) {
      const members = database.prepare(`
        SELECT sm.stack_id, sm.asset_id FROM json_each(?) requested
        CROSS JOIN asset_stack_members sm ON sm.project_id = ? AND sm.asset_id = CAST(requested.value AS TEXT)
        CROSS JOIN assets a ON a.project_id = sm.project_id AND a.id = sm.asset_id
        WHERE a.archived = 0 AND a.deleted_at IS NULL
      `).all(JSON.stringify(ids), projectId);
      for (const member of members) active.set(member.asset_id, member.stack_id);
    }
    for (const id of ids) {
      const stack = stacks.get(id);
      const current = active.get(id);
      // The identity is what the card shows: a stack down to one live member
      // renders as a plain card and is acted on as one.
      const matches = stack ? visibleStacks.has(stack) && current === stack : cards.has(id);
      // Landing on a card that became, or stopped being, a stack is a different
      // gesture from the one the user made.
      if (id === options.dropId && !matches) throw outOfScope();
      const inSource = !options.removeFrom || current === options.removeFrom;
      (matches && inSource ? allowed : rejected).add(id);
    }
    return { allowed, rejected };
  }

  function requireAll(projectId, scope, assetIds, options) {
    if (verify(projectId, scope, assetIds, options).rejected.size) throw outOfScope();
  }

  function partial(projectId, scope, assetIds, options) {
    const { allowed, rejected } = verify(projectId, scope, assetIds, options);
    if (options?.dropId) allowed.delete(options.dropId);
    if (!allowed.size) throw outOfScope();
    const originals = [...new Set(assetIds)];
    return {
      ids: [...allowed],
      rejected,
      outOfScopeIds: originals.filter((id) => rejected.has(assetKey(id))),
    };
  }

  return { verify, requireAll, partial };
}
