/** The longest note the library stores (lib/asset-curation.mjs
 * CURATION_NOTE_MAX_LENGTH, counted in UTF-16 units like a text field counts).
 * A longer note is refused by the library, never cut, so the editors stop at
 * this length and say so. */
export const CURATION_NOTE_MAX_LENGTH = 4000
