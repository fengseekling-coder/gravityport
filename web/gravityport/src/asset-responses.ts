/** What a late answer from the library may change on a card the window shows.
 *
 * A write answers with the whole asset as it was when that write ran. Laying
 * the whole answer over the card lets a slow answer undo a newer one (two tag
 * changes answered in reverse order), put an older field back (a note answer
 * carrying the tags from before a tag change) or paint an asset of another
 * project that happens to share the id. So an answer is applied only to the
 * field it changed, only when no newer answer for that field was applied
 * already, and only to the card of the project the request was sent for.
 *
 * Pure logic, no DOM and no React. */

/** The fields a write can answer for. */
export type AssetField = "tags" | "note"

type AssetCard = { id: string; project_id: string; updated_at: string; tags: string[]; note: string; complete?: boolean }

const REVISIONS_KEPT = 500

export type AssetResponseGate = {
  /** Whether this answer is at least as new as every answer for the same
   * field of the same asset applied before, and records it. An answer without
   * a readable revision is always applied. */
  accept(project: string, updated: { id: string; updated_at: string }, field: AssetField): boolean
}

export function createAssetResponseGate(): AssetResponseGate {
  const newest = new Map<string, number>()
  return {
    accept(project, updated, field) {
      const revision = Date.parse(updated.updated_at)
      if (Number.isNaN(revision)) return true
      const key = `${project}\n${updated.id}\n${field}`
      const seen = newest.get(key)
      if (seen !== undefined && revision < seen) return false
      newest.delete(key)
      newest.set(key, revision)
      if (newest.size > REVISIONS_KEPT) newest.delete(newest.keys().next().value as string)
      return true
    },
  }
}

/** The card with only `field` taken from the answer; the later of the two update times is kept.
 * That later time vouches for `field` alone: a card holding complete texts
 * (MosaAsset.complete) read at its own, older time is marked incomplete, so
 * they are read again rather than passed off as the newer version's. */
export function mergeAssetField<A extends AssetCard>(card: A, updated: A, field: AssetField): A {
  const advanced = Date.parse(updated.updated_at) > Date.parse(card.updated_at)
  const later = advanced ? updated.updated_at : card.updated_at
  const stale = advanced && card.complete === true ? { complete: false } : {}
  return field === "tags"
    ? { ...card, tags: updated.tags, updated_at: later, ...stale }
    : { ...card, note: updated.note, updated_at: later, ...stale }
}

/** True for the card the request was sent for: same project, same asset. */
export function isCardOf<A extends AssetCard>(card: A, project: string, assetId: string): boolean {
  return card.id === assetId && card.project_id === project
}
