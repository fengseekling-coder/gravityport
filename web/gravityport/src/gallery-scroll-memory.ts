/**
 * Per-view gallery scroll memory (task 152): returning to a view the user has
 * already visited this session restores where they left off. Records live in
 * memory only — never in the library, localStorage or settings — and each one
 * anchors on the card at the viewport's top edge rather than on scrollTop
 * alone, so a changed column count or freshly inserted rows still land the
 * same card at the same offset. All geometry is read straight from the
 * masonry model's placements; callers keep DOM concerns (padding conversion,
 * programmatic scrollTop writes) on their side.
 */

import type { MasonryModel } from "./gallery-window"

/** One view's leaving state. anchorId/anchorOffset carry the position,
 * scrollTop is the fallback when the anchor card is gone, loaded is the
 * loaded-window size to re-fetch before restoring, selected is the focused
 * card to re-inspect. */
export type GalleryScrollRecord = {
  anchorId: string
  /** anchor card top minus scrollTop; negative when the card straddles the top edge. */
  anchorOffset: number
  scrollTop: number
  loaded: number
  selected: string
}

export type GalleryScrollAnchor = { anchorId: string; anchorOffset: number }

/** `maxScrollTop`, when given, is the scroller's real limit (scrollHeight −
 * clientHeight): container padding makes it exceed the model's extent, and
 * clamping to the model then lands short of a position the user really held. */
function clampScrollTop(value: number, model: MasonryModel, viewportHeight: number, maxScrollTop?: number): number {
  const max = Number.isFinite(maxScrollTop)
    ? Math.max(0, maxScrollTop as number)
    : Math.max(0, model.totalHeight - Math.max(0, viewportHeight))
  if (!Number.isFinite(value)) return 0
  return Math.min(max, Math.max(0, value))
}

/** The card sitting at the viewport's top edge — intersecting it, or the
 * closest one below — with the smallest top (smallest index on ties). Returns
 * null only for an empty model or a scrollTop past every card's bottom. */
export function pickScrollAnchor(model: MasonryModel, ids: string[], scrollTop: number): GalleryScrollAnchor | null {
  let best: GalleryScrollAnchor | null = null
  let bestTop = 0
  for (let index = 0; index < model.placements.length; index += 1) {
    const placement = model.placements[index]
    if (placement.top + placement.height <= scrollTop) continue
    // placements follow the input order, so strict "<" keeps the smaller
    // index on equal tops.
    if (best && placement.top >= bestTop) continue
    bestTop = placement.top
    best = { anchorId: ids[index] ?? "", anchorOffset: placement.top - scrollTop }
  }
  return best
}

/** Where to scroll a rebuilt view so the recorded anchor card sits at the
 * recorded offset again. Falls back to the recorded scrollTop when the anchor
 * card no longer exists, and clamps into the valid range. */
export function resolveRestoredScrollTop(
  model: MasonryModel, ids: string[], record: GalleryScrollRecord, viewportHeight: number, maxScrollTop?: number,
): number {
  const index = ids.indexOf(record.anchorId)
  const raw = index >= 0
    ? model.placements[index].top - record.anchorOffset
    : record.scrollTop
  return clampScrollTop(raw, model, viewportHeight, maxScrollTop)
}

/** A stack reload can move the top card or remove it entirely. In the
 * latter case keep the nearest surviving neighbor at its own old offset,
 * preferring the preceding card on ties (deletion leaves it in place).
 * The caller clamps against the real scroller as its spacer commits. */
export function stackScrollTarget(
  previous: MasonryModel, previousIds: string[], model: MasonryModel, ids: string[], scrollTop: number,
): number {
  if (previous.placements.length !== previousIds.length || model.placements.length !== ids.length) return scrollTop
  const record = buildScrollRecord(previous, previousIds, scrollTop, previousIds.length, "")
  if (!record) return scrollTop
  if (!ids.includes(record.anchorId)) {
    const remaining = new Set(ids)
    const index = previousIds.indexOf(record.anchorId)
    for (let distance = 1; distance < previousIds.length; distance++) {
      for (const neighbor of [index - distance, index + distance]) {
        if (neighbor < 0 || neighbor >= previousIds.length || !remaining.has(previousIds[neighbor])) continue
        record.anchorId = previousIds[neighbor]
        record.anchorOffset = previous.placements[neighbor].top - scrollTop
        return resolveRestoredScrollTop(model, ids, record, 0)
      }
    }
    return scrollTop
  }
  return resolveRestoredScrollTop(model, ids, record, 0)
}

/** Minimal scroll that fits card `index` fully into the viewport: no movement
 * when it is already fully visible, its bottom edge just inside the bottom
 * edge (plus margin) when it hangs below, its top edge just inside the top
 * edge (plus margin) when it sits above. A card taller than the viewport
 * aligns its top edge. */
export function revealCardScrollTop(
  model: MasonryModel, index: number, scrollTop: number, viewportHeight: number, margin = 8, maxScrollTop?: number,
): number {
  const placement = model.placements[index]
  if (!placement) return clampScrollTop(scrollTop, model, viewportHeight, maxScrollTop)
  const view = Math.max(0, viewportHeight)
  const top = placement.top
  const bottom = placement.top + placement.height
  if (top >= scrollTop && bottom <= scrollTop + view) return clampScrollTop(scrollTop, model, viewportHeight, maxScrollTop)
  const target = placement.height > view
    ? top - margin
    : bottom > scrollTop + view
      ? bottom + margin - view
      : top - margin
  return clampScrollTop(target, model, viewportHeight, maxScrollTop)
}

/** Snapshot of a view's live position: anchor card, fallback scrollTop,
 * loaded-window size and focused card. Null only when there is nothing to
 * anchor on (no cards laid out yet). */
export function buildScrollRecord(
  model: MasonryModel, ids: string[], scrollTop: number, loaded: number, selected: string,
): GalleryScrollRecord | null {
  const anchor = pickScrollAnchor(model, ids, scrollTop)
  if (!anchor) return null
  return { ...anchor, scrollTop, loaded, selected }
}

/** LRU table of per-view records, capped at `limit` entries. Reads and writes
 * both count as use; the entry not used longest is dropped when full. */
export class GalleryScrollMemory {
  private entries = new Map<string, GalleryScrollRecord>()

  constructor(private readonly limit = 30) {}

  /** The view's record, marking it most-recently-used. */
  get(viewKey: string): GalleryScrollRecord | null {
    const record = this.entries.get(viewKey)
    if (!record) return null
    this.entries.delete(viewKey)
    this.entries.set(viewKey, record)
    return record
  }

  /** Store (or replace) a view's record, marking it most-recently-used and
   * evicting the least-recently-used entry past the limit. */
  set(viewKey: string, record: GalleryScrollRecord): void {
    this.entries.delete(viewKey)
    this.entries.set(viewKey, record)
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
  }
}

/** True when the same view's list changed other than by a page appended at
 * the end (trash, undo, stack edits, live arrivals): the caller then holds the
 * scroll position instead of letting the rebuilt layout move it. An identical
 * list (a same-view refresh) and pure appends (pagination) are not changes. */
export function listChangedInPlace(previousIds: readonly string[], ids: readonly string[]): boolean {
  if (ids.length < previousIds.length) return true
  for (let index = 0; index < previousIds.length; index += 1) {
    if (previousIds[index] !== ids[index]) return true
  }
  return false
}

/** True when the same view's list grew by a page appended at the end and
 * nothing before it changed. Earlier cards keep their placement, so the
 * reader's scrollTop is still the same view. */
export function listAppended(previousIds: readonly string[], ids: readonly string[]): boolean {
  return ids.length > previousIds.length && !listChangedInPlace(previousIds, ids)
}

/** How much of a card must be in the viewport before it can decide where a
 * layout change lands: `minVisible` px of it, or all of a card shorter than
 * that. Selected and unselected cards share this one rule, so a card showing
 * only a sliver never becomes the anchor and drags the view by hundreds of
 * pixels. */
export function hasRealShare(visible: number, height: number, minVisible = 48): boolean {
  return visible >= Math.min(minVisible, height)
}

/** The card a layout change (column count, width) must keep in place: the
 * selected card when a real share of it is inside the viewport, else the card
 * crossing the viewport's top edge. `atTop` marks a view resting at scrollTop
 * 0, which stays at the top whatever the new layout. Geometry comes from the
 * model's placements, so it also works for cards the virtual window never
 * mounted. Null for an empty model. */
export type LayoutAnchor = GalleryScrollAnchor & { atTop: boolean }

export function pickLayoutAnchor(
  model: MasonryModel, ids: string[], scrollTop: number, viewportHeight: number, selectedId: string,
  minVisible = 48,
): LayoutAnchor | null {
  if (!model.placements.length) return null
  // 1. The selected card while a real share of it is in view — also at the
  //    very top of the document, where it keeps its place instead of the first
  //    card. A sliver of it does not count (rule 3 picks instead).
  const selectedIndex = selectedId ? ids.indexOf(selectedId) : -1
  const selectedPlacement = selectedIndex >= 0 ? model.placements[selectedIndex] : undefined
  if (selectedPlacement && hasRealShare(
    Math.min(selectedPlacement.top + selectedPlacement.height, scrollTop + viewportHeight) - Math.max(selectedPlacement.top, scrollTop),
    selectedPlacement.height, minVisible)) {
    return { anchorId: selectedId, anchorOffset: selectedPlacement.top - scrollTop, atTop: scrollTop <= 0 && selectedPlacement.top <= 0.5 }
  }
  // 2. Resting at the top of the document stays at the top.
  if (scrollTop <= 0) return { anchorId: ids[0] ?? "", anchorOffset: 0, atTop: true }
  // 3. The topmost card with a real share of itself in view: columns end at
  //    different heights, so a card that only grazes the top edge (or a lower
  //    one in a short column) must not decide where the view lands. Tops within
  //    half a pixel tie, and the smallest index wins.
  let best = -1
  let bestTop = Infinity
  let fallback = -1
  let fallbackTop = Infinity
  for (let index = 0; index < model.placements.length; index += 1) {
    const item = model.placements[index]
    const bottom = item.top + item.height
    if (bottom <= scrollTop) continue
    const visible = Math.min(bottom, scrollTop + viewportHeight) - Math.max(item.top, scrollTop)
    if (item.top < fallbackTop - 0.5) { fallbackTop = item.top; fallback = index }
    if (!hasRealShare(visible, item.height, minVisible)) continue
    if (item.top < bestTop - 0.5) { bestTop = item.top; best = index }
  }
  const index = best >= 0 ? best : fallback
  if (index < 0) return null
  return { anchorId: ids[index] ?? "", anchorOffset: model.placements[index].top - scrollTop, atTop: false }
}

/** Where to scroll so `anchor` sits at its remembered offset in a freshly laid
 * out `model`. A card that shrank (more columns) while hanging over the top
 * edge would end up with nothing visible, so its negative offset is limited to
 * leave at least `minVisible` px of it in view. */
export function resolveLayoutAnchorScrollTop(
  model: MasonryModel, ids: string[], anchor: LayoutAnchor, fallbackScrollTop: number,
  viewportHeight: number, maxScrollTop?: number, minVisible = 48,
): number {
  if (anchor.atTop) return 0
  const index = ids.indexOf(anchor.anchorId)
  if (index < 0 || !model.placements[index]) return clampScrollTop(fallbackScrollTop, model, viewportHeight, maxScrollTop)
  const placement = model.placements[index]
  const offset = Math.max(anchor.anchorOffset, -Math.max(0, placement.height - Math.min(minVisible, placement.height)))
  return clampScrollTop(placement.top - offset, model, viewportHeight, maxScrollTop)
}

/** The back-to-top button glides only for a short trip: within three screens
 * and when the system has not asked for reduced motion. A longer glide makes
 * the virtual window mount and decode every card it passes, so it crawls. */
export function shouldSmoothScrollToTop(scrollTop: number, viewportHeight: number, reducedMotion: boolean): boolean {
  if (reducedMotion) return false
  return scrollTop <= Math.max(0, viewportHeight) * 3
}
