/**
 * Selection model shared by the gallery cards, the context menu and every
 * batch action. `selectedIds` is the authoritative multi-selection;
 * `selected` is the inspected (single) asset. The invariant the UI and the
 * actions both rely on: whenever `selectedIds` is non-empty, `selected` is a
 * member of it, so the highlighted cards and the batch target set can never
 * drift apart.
 */

export function logicalSelection(selectedIds: string[], selected: string): string[] {
  if (selectedIds.length) return selectedIds
  return selected ? [selected] : []
}

/** Ctrl/⌘ click: toggle the card in the multi-selection and keep the
 * inspector focused on a member of the resulting set. */
export function toggleModifierSelection(
  selectedIds: string[],
  selected: string,
  id: string,
): { selectedIds: string[]; selected: string } {
  const next = selectedIds.includes(id)
    ? selectedIds.filter(existing => existing !== id)
    : [...selectedIds, id]
  let nextSelected = selected
  if (next.includes(id)) nextSelected = id
  else if (selected === id) nextSelected = next[next.length - 1] ?? ""
  return { selectedIds: next, selected: nextSelected }
}

/** Marquee/select-all replace the multi-selection wholesale; the inspector
 * must land inside the new set (or nowhere when the set is empty). */
export function replaceSelection(selectedIds: string[], selected: string): string {
  return selectedIds.includes(selected) ? selected : selectedIds[0] ?? ""
}

/** An explicit focus switch (version row, generation row, related
 * recommendation, double-click preview, viewer arrows, right-click refocus):
 * the inspector must land on an asset the batch selection contains. Focusing
 * an asset outside the current multi-selection collapses the selection onto
 * that focus — the design's implicit single selection — so a later batch
 * action can never silently reach the cards the user stopped looking at. */
export function focusSelection(
  selectedIds: string[],
  selected: string,
  id: string,
): { selectedIds: string[]; selected: string } {
  return selectedIds.includes(id)
    ? { selectedIds, selected: id }
    : { selectedIds: [], selected: id }
}

/** Which selection entries a live-sync merge keeps. A card in the merged
 * list stays; one the server still places in the view past the loaded window
 * stays (paging brings it back); one the rows answer says left the view
 * drops, loaded or not; any other card that was loaded before the merge and
 * is no longer in the list drops; a card never loaded and not named by the
 * answer (a cross-page selection) stays. */
export function syncSelectionKeep(input: {
  mergedIds: Iterable<string>
  previousIds: Iterable<string>
  pastWindowIds: Iterable<string>
  leftViewIds: Iterable<string>
}): (id: string) => boolean {
  const merged = new Set(input.mergedIds)
  const previous = new Set(input.previousIds)
  const pastWindow = new Set(input.pastWindowIds)
  const leftView = new Set(input.leftViewIds)
  return (id: string) => merged.has(id) || pastWindow.has(id) || (!previous.has(id) && !leftView.has(id))
}

/** A live-sync merge's selection update. Each entry follows its stack to the
 * card that stands for it now, then `keep` decides (see syncSelectionKeep).
 * The focus — what the inspector shows and a single Delete acts on — must be
 * a loaded card; a focus that left the loaded list is cleared for the caller
 * to re-land. A cross-page entry survives only inside a real multi-selection:
 * a lone unloaded entry would be a hidden target the inspector cannot show. */
export function syncSelectionPrune(input: {
  selectedIds: string[]
  selected: string
  follow: (id: string) => string
  keep: (id: string) => boolean
  loaded: (id: string) => boolean
}): { selectedIds: string[]; selected: string; changed: boolean } {
  let ids = [...new Set(input.selectedIds.map(input.follow))].filter(input.keep)
  if (ids.length === 1 && !input.loaded(ids[0])) ids = []
  let focus = input.selected ? input.follow(input.selected) : ""
  if (focus && (!input.loaded(focus) || !input.keep(focus))) focus = ""
  if (ids.length === 1) focus = ids[0]
  const changed = focus !== input.selected
    || ids.length !== input.selectedIds.length
    || ids.some((id, index) => id !== input.selectedIds[index])
  return { selectedIds: ids, selected: focus, changed }
}

/** The ids a live-sync merge settled as gone from the view (named by the
 * rows answer, or loaded before and not kept). A select-all read in flight
 * during the merge may predate it: its answer drops these. */
export function syncSelectionDropped(input: {
  leftViewIds: Iterable<string>
  previousIds: Iterable<string>
  follow: (id: string) => string
  keep: (id: string) => boolean
}): string[] {
  const dropped: string[] = []
  for (const id of new Set([...input.leftViewIds, ...input.previousIds])) {
    if (!input.keep(input.follow(id))) dropped.push(id)
  }
  return dropped
}

/** Same-view refresh (pagination / SSE window reload): keep only the selection
 * entries still present in the freshly loaded view. Selections pointing at
 * assets that left the view are dropped instead of lurking as hidden batch
 * targets; `changed` lets the caller skip state updates when nothing moved. */
export function pruneSelection(
  selectedIds: string[],
  selected: string,
  isValid: (id: string) => boolean,
): { selectedIds: string[]; selected: string; changed: boolean } {
  const nextIds = selectedIds.filter(isValid)
  const nextSelected = isValid(selected) ? selected : ""
  return {
    selectedIds: nextIds,
    selected: nextSelected,
    changed: nextIds.length !== selectedIds.length || nextSelected !== selected,
  }
}
