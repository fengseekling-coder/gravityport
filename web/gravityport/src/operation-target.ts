/**
 * Operation targets. What a gesture acts on is decided when the gesture
 * happens; nothing re-reads "the current selection" later.
 *
 * Two pieces live here:
 *  - the identity of the list a batch of cards was loaded for, so cards that
 *    belong to a view the user has already left stop accepting gestures;
 *  - the target a context menu or a confirmation dialog freezes at open time.
 */

/** Everything that decides which cards a gallery list holds. */
export type GalleryViewParts = {
  project: string
  active: string
  query: string
  sortOrder: string
  assetType: string
  stackId: string
  learnFilterKey: string
}

/** Same fields, same order as the gallery load effect has always keyed its
 * views with (scroll memory and the return cache use the same strings). */
export function galleryViewKey(parts: GalleryViewParts): string {
  return JSON.stringify([
    parts.project, parts.active, parts.query, parts.sortOrder, parts.assetType, parts.stackId, parts.learnFilterKey,
  ])
}

/** `cardsViewKey` is the key of the list that was last committed into the
 * grid; `requestedViewKey` is the key of the view the sidebar, search and
 * filters ask for right now. Only when they match are the cards on screen the
 * cards of the view the user is looking at. */
export function cardsBelongToView(cardsViewKey: string, requestedViewKey: string): boolean {
  return cardsViewKey !== "" && cardsViewKey === requestedViewKey
}

/** live: the cards belong to the requested view. loading: the requested list
 * has not arrived yet. failed: it could not be read. */
export type GalleryViewState = "live" | "loading" | "failed"

export function galleryViewState(input: {
  cardsViewKey: string
  requestedViewKey: string
  loadFailed: boolean
}): GalleryViewState {
  if (cardsBelongToView(input.cardsViewKey, input.requestedViewKey)) return "live"
  return input.loadFailed ? "failed" : "loading"
}

/** The target a right-click menu acts on, frozen when the menu is requested. */
export type MenuTarget = {
  project: string
  viewKey: string
  /** Selection revision right after the right-click's own focus change. */
  selectionRevision: number
  /** The card that was right-clicked. */
  assetId: string
  /** The batch the menu acts on: the whole selection when the clicked card is
   * part of it, otherwise the clicked card alone. */
  ids: string[]
}

export function captureMenuTarget(input: {
  project: string
  viewKey: string
  selectionRevision: number
  clickedId: string
  /** The selection as it stands right after the right-click's focus change. */
  selectionIds: string[]
}): MenuTarget {
  const inSelection = input.selectionIds.includes(input.clickedId)
  return {
    project: input.project,
    viewKey: input.viewKey,
    selectionRevision: input.selectionRevision,
    assetId: input.clickedId,
    ids: inSelection ? [...input.selectionIds] : [input.clickedId],
  }
}

/** A menu (or a menu request still on its way) is void once the view or the
 * selection it was opened for has changed; it is never re-pointed. */
export function menuTargetStillValid(
  target: Pick<MenuTarget, "viewKey" | "selectionRevision">,
  current: { viewKey: string; selectionRevision: number },
): boolean {
  return target.viewKey === current.viewKey && target.selectionRevision === current.selectionRevision
}

/** What a move-to-trash confirmation names: the file for one card, the number
 * of assets for several. A stack card counts as every asset it holds. */
export type DeleteSubject = { kind: "name"; name: string } | { kind: "count"; count: number }

export function deleteSubject(
  ids: string[],
  cards: ReadonlyMap<string, { name: string; stackCount?: number }>,
): DeleteSubject {
  if (ids.length === 1) {
    const card = cards.get(ids[0])
    if (card && !card.stackCount && card.name) return { kind: "name", name: card.name }
  }
  let count = 0
  for (const id of ids) count += cards.get(id)?.stackCount || 1
  return { kind: "count", count }
}

/** The assets a move-to-trash really moves: plain cards as they are, each
 * stack card replaced by every member the server lists for it, duplicates
 * collapsed. The confirmation counts exactly these, and the move sends exactly
 * these, so the number on screen is the number that leaves the library. */
export function expandDeleteTargets(
  plainIds: readonly string[],
  stackIds: readonly string[],
  membersOfStack: ReadonlyMap<string, readonly string[]>,
): string[] {
  const ids = new Set<string>(plainIds)
  for (const stackId of stackIds) {
    for (const member of membersOfStack.get(stackId) ?? []) ids.add(member)
  }
  return [...ids]
}
