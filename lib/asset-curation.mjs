import { assetStoreError } from "./asset-version-history.mjs";

export const CURATION_NOTE_MAX_LENGTH = 4000;

/**
 * An explicit note write (the App's note field over HTTP) that is longer than
 * the limit once trimmed is refused instead of cut, so the caller never
 * believes text was saved that was not. `normalizeAssetCuration` still cuts as
 * the last line of defence for any internal path that skips this check.
 */
export function assertCurationNoteFits(input = {}) {
  const has = (key) => Object.prototype.hasOwnProperty.call(input, key);
  if (!has("curation_note") && !has("note")) return;
  const text = String((has("curation_note") ? input.curation_note : input.note) ?? "").trim();
  if (text.length > CURATION_NOTE_MAX_LENGTH) {
    throw assetStoreError("NOTE_TOO_LONG", `A note can have at most ${CURATION_NOTE_MAX_LENGTH} characters (this one has ${text.length}).`);
  }
}

export function normalizeAssetCuration(input = {}) {
  return {
    curated: input.curated === true,
    curation_note: String(input.curation_note ?? input.note ?? "").trim().slice(0, CURATION_NOTE_MAX_LENGTH),
  };
}

/** PATCH semantics: a field the caller leaves out keeps its stored value, so
 * saving only a note never clears 整理好 (and vice versa). */
export function mergeAssetCuration(current = {}, input = {}) {
  const has = (key) => Object.prototype.hasOwnProperty.call(input, key);
  return normalizeAssetCuration({
    curated: has("curated") ? input.curated : current?.curated === true,
    curation_note: has("curation_note") ? input.curation_note : has("note") ? input.note : current?.curation_note,
  });
}
