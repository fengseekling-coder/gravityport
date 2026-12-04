// The one definition of how asset tags are identified, cleaned and changed.
//
// Two writers can edit the same asset's tags at the same time (an open window
// and an AI assistant, two windows). Writing back "the whole list I read, plus
// my edit" lets the later write erase what the earlier one added, so callers
// that only add or remove tags send the change instead and the store applies
// it to whatever the list is when it holds the write lock.
import { assetStoreError } from "./asset-version-history.mjs";

/** Most tags one asset ends up with after a write that brings in a new tag (checked by `assertTagLimits`, inside the store's write). */
export const MAX_TAG_LIST_ITEMS = 200;

/**
 * Size guard for one tag array in a request, only there to stop abuse. It is
 * deliberately looser than MAX_TAG_LIST_ITEMS: an asset that older builds let
 * grow past 200 must still be able to send its whole list back, a base list,
 * or a long removal; whether the result is allowed is decided against the
 * stored list by `assertTagLimits`.
 */
export const MAX_TAG_REQUEST_ITEMS = 1000;

/**
 * Longest tag a write may introduce, counted in characters after trimming.
 * The App's input box stops at 32; this is the looser bound every other entry
 * point shares. A tag an asset already holds is never held to it again, so an
 * older, longer tag can stay, be written back with its list, or be removed.
 */
export const MAX_TAG_LENGTH = 64;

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

/** Throws TAG_CHANGE_INVALID unless `value` is an array of strings within the request size guard; `null` is not "absent". */
export function assertStringList(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw assetStoreError("TAG_CHANGE_INVALID", `${label} must be an array of strings.`);
  }
  if (value.length > MAX_TAG_REQUEST_ITEMS) {
    throw assetStoreError("TAG_CHANGE_INVALID", `${label} exceeds ${MAX_TAG_REQUEST_ITEMS} items.`);
  }
}

const characterCount = (text) => Array.from(text).length;

/**
 * The limits a write is held to, checked against the list the asset holds
 * right now: a tag the asset does not have yet may be at most MAX_TAG_LENGTH
 * characters, and a write that brings in a new tag may not leave more than
 * MAX_TAG_LIST_ITEMS. A write that only removes tags, or only keeps ones the
 * asset already has, is always allowed, so an older oversized list can shrink.
 */
export function assertTagLimits(currentTags, nextTags) {
  const known = new Set((Array.isArray(currentTags) ? currentTags : []).map(tagKey));
  const introduced = nextTags.filter((tag) => !known.has(tagKey(tag)));
  for (const tag of introduced) {
    if (characterCount(tagLabel(tag)) > MAX_TAG_LENGTH) {
      const shown = Array.from(tagLabel(tag)).slice(0, 20).join("");
      throw assetStoreError("TAG_TOO_LONG", `A tag can have at most ${MAX_TAG_LENGTH} characters ("${shown}..." has ${characterCount(tagLabel(tag))}).`);
    }
  }
  if (introduced.length && nextTags.length > MAX_TAG_LIST_ITEMS) {
    throw assetStoreError("TAG_LIMIT_EXCEEDED", `An asset can have at most ${MAX_TAG_LIST_ITEMS} tags; this write would leave ${nextTags.length}.`);
  }
}

/**
 * Validates and cleans one tag change. A tag that is both added and removed in
 * the same change has no defined result, so it is refused instead of guessed.
 */
export function normalizeTagChange({ add, remove } = {}, labels = {}) {
  const addLabel = labels.add || "addTags";
  const removeLabel = labels.remove || "removeTags";
  if (add !== undefined) assertStringList(add, addLabel);
  if (remove !== undefined) assertStringList(remove, removeLabel);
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

// A field counts as sent as soon as the key is there with any value but
// `undefined`: an explicit `null` is a malformed field (rejected below), not a
// field the caller left out.
const sent = (value) => value !== undefined;

/**
 * Decides how a metadata write treats tags, from the tag fields the caller
 * sent (`labels` names them the way the caller spelled them, for messages):
 *   - `add` / `remove`: a change, applied to the list the store holds;
 *   - `tags` with `baseTags`: the caller read `baseTags` and wants `tags`,
 *     turned into the same kind of change;
 *   - `tags` alone: the whole list is replaced (older clients, deliberate resets).
 * Returns `{ mode: "replace" }` (leave the write as it is) or
 * `{ mode: "change", change }`. A field that is sent must be an array of
 * strings, and mixing the forms throws a 400 store error, so a request that
 * means "apply my difference" can never quietly turn into a whole-list replace.
 */
export function planTagWrite({ tags, baseTags, add, remove } = {}, labels = {}) {
  const tagsLabel = labels.tags || "tags";
  const baseLabel = labels.baseTags || "baseTags";
  const addLabel = labels.add || "addTags";
  const removeLabel = labels.remove || "removeTags";
  for (const [value, label] of [[tags, tagsLabel], [baseTags, baseLabel], [add, addLabel], [remove, removeLabel]]) {
    if (sent(value)) assertStringList(value, label);
  }
  const hasChange = sent(add) || sent(remove);
  if (hasChange && sent(tags)) {
    const named = [sent(add) && addLabel, sent(remove) && removeLabel].filter(Boolean).join(" and ");
    throw assetStoreError("TAG_CHANGE_INVALID", `${named} cannot be combined with ${tagsLabel}; use one form.`);
  }
  if (sent(baseTags) && !sent(tags)) {
    throw assetStoreError("TAG_CHANGE_INVALID", `${baseLabel} only applies together with ${tagsLabel}.`);
  }
  if (sent(baseTags)) return { mode: "change", change: diffTagLists(baseTags, tags) };
  if (hasChange) return { mode: "change", change: normalizeTagChange({ add, remove }, labels) };
  return { mode: "replace" };
}

function sameTagList(current, next) {
  return current.length === next.length && current.every((tag, index) => tag === next[index]);
}

/**
 * The tags part of a store write, decided against the list the store holds
 * under its write lock. Takes the caller's patch and optional `tagChange` and
 * returns `{ patch, tagsChanged }`:
 *   - a change is applied to `currentTags`;
 *   - a whole `tags` list is validated, cleaned like the SQLite store does
 *     (trimmed, case variants collapsed to the first spelling, blanks dropped);
 *   - a result equal to the stored list (same tags, order and spelling) drops
 *     `tags` from the patch, so the store can skip a write that changes nothing;
 *   - a result that changes the list must pass `assertTagLimits`.
 */
export function resolveTagWrite(currentTags, requestedPatch, tagChange) {
  const current = Array.isArray(currentTags) ? currentTags : [];
  const { tags: requestedTags, ...rest } = requestedPatch;
  let nextTags = null;
  if (tagChange) {
    const applied = applyTagChange(current, tagChange);
    if (applied.changed) nextTags = applied.tags;
  } else if (Object.hasOwn(requestedPatch, "tags")) {
    assertStringList(requestedTags, "tags");
    const cleaned = cleanTagList(requestedTags);
    if (!sameTagList(current, cleaned)) nextTags = cleaned;
  }
  if (nextTags) assertTagLimits(current, nextTags);
  return { patch: nextTags ? { ...rest, tags: nextTags } : rest, tagsChanged: nextTags !== null };
}
