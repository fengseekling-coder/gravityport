// The one definition of how asset tags are identified, cleaned and changed.
//
// Two writers can edit the same asset's tags at the same time (an open window
// and an AI assistant, two windows). Writing back "the whole list I read, plus
// my edit" lets the later write erase what the earlier one added, so callers
// that only add or remove tags send the change instead and the store applies
// it to whatever the list is when it holds the write lock.
import { assetStoreError } from "./asset-version-history.mjs";

/** Upper bound of one tag list in a request (HTTP and MCP use the same one). */
export const MAX_TAG_LIST_ITEMS = 200;

/** Identity of a tag: trimmed and case-folded, the key the store joins `asset_tags` on. */
export function tagKey(tag) {
  return String(tag ?? "").trim().toLocaleLowerCase();
}

/** Stored spelling of a tag: trimmed. */
export function tagLabel(tag) {
  return String(tag ?? "").trim();
}

/** Trims, drops empty entries and collapses tags that share an identity (the first spelling stays). */
export function cleanTagList(tags) {
  const seen = new Set();
  const cleaned = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    const key = tagKey(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    cleaned.push(tagLabel(tag));
  }
  return cleaned;
}

function assertStringList(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw assetStoreError("TAG_CHANGE_INVALID", `${label} must be an array of strings.`);
  }
  if (value.length > MAX_TAG_LIST_ITEMS) {
    throw assetStoreError("TAG_CHANGE_INVALID", `${label} exceeds ${MAX_TAG_LIST_ITEMS} items.`);
  }
}

/**
 * Validates and cleans one tag change. A tag that is both added and removed in
 * the same change has no defined result, so it is refused instead of guessed.
 */
export function normalizeTagChange({ add, remove } = {}, labels = {}) {
  const addLabel = labels.add || "addTags";
  const removeLabel = labels.remove || "removeTags";
  if (add !== undefined && add !== null) assertStringList(add, addLabel);
  if (remove !== undefined && remove !== null) assertStringList(remove, removeLabel);
  const change = { add: cleanTagList(add), remove: cleanTagList(remove) };
  const removeKeys = new Set(change.remove.map(tagKey));
  const both = change.add.filter((tag) => removeKeys.has(tagKey(tag)));
  if (both.length) {
    throw assetStoreError(
      "TAG_CHANGE_CONFLICT",
      `${addLabel} and ${removeLabel} both name ${both.map((tag) => `"${tag}"`).join(", ")}; a tag cannot be added and removed in one request.`,
    );
  }
  return change;
}

/**
 * Applies a cleaned change to a list of stored tags. Adding a tag that is
 * already there and removing one that is not are no-ops (`changed` stays
 * false when nothing moved); existing tags keep their stored spelling.
 */
export function applyTagChange(currentTags, change) {
  const current = Array.isArray(currentTags) ? currentTags : [];
  const removeKeys = new Set(change.remove.map(tagKey));
  const kept = current.filter((tag) => !removeKeys.has(tagKey(tag)));
  const keptKeys = new Set(kept.map(tagKey));
  const added = change.add.filter((tag) => !keptKeys.has(tagKey(tag)));
  return { tags: [...kept, ...added], changed: kept.length !== current.length || added.length > 0 };
}

/**
 * The change that turns `baseTags` (what the caller read) into `nextTags`
 * (what the caller wants): new = next minus base, removed = base minus next.
 */
function diffTagLists(baseTags, nextTags) {
  const base = cleanTagList(baseTags);
  const next = cleanTagList(nextTags);
  const baseKeys = new Set(base.map(tagKey));
  const nextKeys = new Set(next.map(tagKey));
  return {
    add: next.filter((tag) => !baseKeys.has(tagKey(tag))),
    remove: base.filter((tag) => !nextKeys.has(tagKey(tag))),
  };
}

const present = (value) => value !== undefined && value !== null;

/**
 * Decides how a metadata write treats tags, from the tag fields the caller
 * sent (`labels` names them the way the caller spelled them, for messages):
 *   - `add` / `remove`: a change, applied to the list the store holds;
 *   - `tags` with `baseTags`: the caller read `baseTags` and wants `tags`,
 *     turned into the same kind of change;
 *   - `tags` alone: the whole list is replaced (older clients, deliberate resets).
 * Returns `{ mode: "replace" }` (leave the write as it is) or
 * `{ mode: "change", change }`. Mixing the forms throws a 400 store error.
 */
export function planTagWrite({ tags, baseTags, add, remove } = {}, labels = {}) {
  const tagsLabel = labels.tags || "tags";
  const baseLabel = labels.baseTags || "baseTags";
  const addLabel = labels.add || "addTags";
  const removeLabel = labels.remove || "removeTags";
  const hasChange = present(add) || present(remove);
  if (hasChange && present(tags)) {
    const sent = [present(add) && addLabel, present(remove) && removeLabel].filter(Boolean).join(" and ");
    throw assetStoreError("TAG_CHANGE_INVALID", `${sent} cannot be combined with ${tagsLabel}; use one form.`);
  }
  if (present(baseTags) && !present(tags)) {
    throw assetStoreError("TAG_CHANGE_INVALID", `${baseLabel} only applies together with ${tagsLabel}.`);
  }
  if (present(baseTags)) {
    assertStringList(tags, tagsLabel);
    assertStringList(baseTags, baseLabel);
    return { mode: "change", change: diffTagLists(baseTags, tags) };
  }
  if (hasChange) return { mode: "change", change: normalizeTagChange({ add, remove }, labels) };
  return { mode: "replace" };
}
