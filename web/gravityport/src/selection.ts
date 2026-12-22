export type SelectionKey = `a:${string}` | `s:${string}`
export type Selection = { keys: SelectionKey[]; focus: SelectionKey | "" }
type Card = { id: string; stack?: { id: string } | null }

export function assetKey(id: string): SelectionKey { return `a:${id}` }
export function stackKey(id: string): SelectionKey { return `s:${id}` }
export function parseKey(key: SelectionKey) {
  if (key.startsWith("s:")) return { kind: "stack" as const, stackId: key.slice(2) }
  if (key.startsWith("a:")) return { kind: "asset" as const, id: key.slice(2) }
  throw new Error("Invalid selection key")
}
export function keyOfCard(card: Card, insideStack: boolean): SelectionKey {
  return !insideStack && card.stack?.id ? stackKey(card.stack.id) : assetKey(card.id)
}

export function indexCards(cards: readonly Card[], insideStack: boolean) {
  const keyById = new Map<string, SelectionKey>()
  const idByKey = new Map<SelectionKey, string>()
  for (const card of cards) {
    const key = keyOfCard(card, insideStack)
    keyById.set(card.id, key)
    idByKey.set(key, card.id)
  }
  return { keyById, idByKey }
}
export type CardIndex = ReturnType<typeof indexCards>

export function selectionFromCards(ids: string[], selected: string, index: CardIndex): Selection {
  return {
    keys: ids.flatMap(id => index.keyById.get(id) ?? []),
    focus: index.keyById.get(selected) ?? "",
  }
}

export function logicalSelection({ keys, focus }: Selection): SelectionKey[] {
  return keys.length ? keys : focus ? [focus] : []
}

// The part of a selection the user picked. A focus the app seated by itself is
// only where the inspector and the arrow keys start: it gets no ring and is no
// target, so the ring always shows exactly what an operation would act on.
export function pickedSelection(selection: Selection, implicitFocus: Selection["focus"]): Selection {
  return focusedByApp(selection, implicitFocus) ? { keys: [], focus: "" } : selection
}

export function focusedByApp({ keys, focus }: Selection, implicitFocus: Selection["focus"]): boolean {
  return !keys.length && focus !== "" && focus === implicitFocus
}

export function displaySelection(selection: Selection, index: CardIndex, implicitFocus: Selection["focus"] = "") {
  return {
    selected: selection.focus && index.idByKey.get(selection.focus) || "",
    selectedIds: logicalSelection(pickedSelection(selection, implicitFocus)).flatMap(key => index.idByKey.get(key) ?? []),
  }
}

export function toggleModifierSelection(keys: SelectionKey[], focus: Selection["focus"], key: SelectionKey): Selection {
  if (!keys.includes(key)) return { keys: [...keys, key], focus: key }
  const next = keys.filter(entry => entry !== key)
  return { keys: next, focus: focus === key ? next.at(-1) ?? "" : focus }
}

export function replaceSelection(keys: SelectionKey[], focus: Selection["focus"]): Selection {
  return { keys, focus: focus && keys.includes(focus) ? focus : keys[0] ?? "" }
}

export function focusSelection(keys: SelectionKey[], key: SelectionKey): Selection {
  return { keys: keys.includes(key) ? keys : [], focus: key }
}

export function sameSelection(a: Selection, b: Selection): boolean {
  return a.focus === b.focus && a.keys.length === b.keys.length && a.keys.every((key, i) => key === b.keys[i])
}

export function normalizeSelection(
  selection: Selection, loadedKeys: ReadonlySet<SelectionKey> | ReadonlyMap<SelectionKey, unknown>,
  visibleKey: Selection["focus"],
): Selection {
  const keys = [...new Set(selection.keys)]
  const { focus } = selection
  if (keys.length > 1) {
    return { keys, focus: focus && keys.includes(focus) && loadedKeys.has(focus)
      ? focus : keys.find(key => loadedKeys.has(key)) ?? "" }
  }
  const single = keys[0] ?? focus
  if (!single || !loadedKeys.has(single) || single !== visibleKey) return { keys: [], focus: "" }
  return { keys, focus: single }
}

// A window replacement can only disprove identities it used to contain.
export function pruneSelection(selection: Selection, previous: CardIndex, next: CardIndex, excluded?: ReadonlySet<string>): Selection {
  const keep = (key: SelectionKey) => !excluded?.has(next.idByKey.get(key) ?? "")
    && (!previous.idByKey.has(key) || next.idByKey.has(key))
  const keys = selection.keys.filter(keep)
  const focus = keys[0] ?? (!selection.keys.length && selection.focus && keep(selection.focus) ? selection.focus : "")
  return normalizeSelection({ keys, focus: keys.length > 1 ? selection.focus : focus }, next.idByKey, focus)
}

export function windowSelection(
  current: Selection, previous: CardIndex, next: CardIndex,
  { restore, fallback, excluded }: { restore?: Selection; fallback: string; excluded: ReadonlySet<string> },
) {
  const selection = restore
    ? normalizeSelection(restore, next.idByKey, restore.focus)
    : pruneSelection(current, previous, next, excluded)
  // A shrinking batch must not silently turn into a different single card.
  const automatic = !selection.keys.length && !selection.focus && (restore || current.keys.length < 2)
    && !excluded.has(fallback) && next.keyById.get(fallback)
  return automatic
    ? { selection: { keys: [], focus: automatic }, automatic: true }
    : { selection, automatic: false }
}

// `byApp`: the app moved the viewer to this picture, the user never picked it.
export type PinnedPicture = { id: string; key: SelectionKey; intent: number; byApp: boolean }

// The open viewer keeps the picture it shows, and what that picture stood for
// when it was opened: a card that left the view, or became the cover of a
// stack, is still only itself. `intent` counts the user's own picks: once there
// has been one since the picture was pinned, it never becomes the focus again,
// even when a sync has emptied that newer selection.
export function viewerPicture(
  shown: string, pinned: PinnedPicture | null, previous: CardIndex, next: CardIndex,
  { held, busy, selection, intent, implicitFocus = "" }: {
    held: boolean; busy: boolean; selection: Selection; intent: number; implicitFocus?: Selection["focus"]
  },
): { pinned: PinnedPicture | null; restore?: { key: SelectionKey; byApp: boolean } } {
  const kept = pinned?.id === shown ? pinned : null
  const key = kept?.key ?? previous.keyById.get(shown)
  const now = next.keyById.get(shown)
  if (!key || !now) return { pinned: null }
  const picked = busy || selection.keys.length > 0 || selection.focus !== "" || kept?.intent !== intent
  // A batch picked before the viewer opened counts as a pick, too.
  const stay = { pinned: kept ?? {
    id: shown, key, intent: selection.keys.length > 1 ? -1 : intent, byApp: focusedByApp(selection, implicitFocus),
  } }
  if (held || (kept && picked)) return stay
  if (now === key) return { pinned: null, ...(kept && { restore: { key, byApp: kept.byApp } }) }
  return parseKey(now).kind === "stack" ? stay : { pinned: null }
}

export function operationKeys(selection: Selection, index: CardIndex, visibleId: string, excluded: ReadonlySet<string>): SelectionKey[] {
  const keys = logicalSelection(selection).filter(key => !excluded.has(index.idByKey.get(key) || ""))
  if (keys.length > 1) return keys
  return keys.length && keys[0] === selection.focus && index.keyById.get(visibleId) === selection.focus ? keys : []
}

export function splitSelectionStacks(keys: readonly SelectionKey[]) {
  const plainIds: string[] = []
  const stackIds: string[] = []
  for (const key of new Set(keys)) {
    const target = parseKey(key)
    if (target.kind === "stack") stackIds.push(target.stackId)
    else plainIds.push(target.id)
  }
  return { plainIds, stackIds }
}

export function coverHints(keys: readonly SelectionKey[], index: CardIndex, hints?: ReadonlyMap<string, string>) {
  const covers: Record<string, string> = Object.create(null)
  for (const key of keys) {
    const target = parseKey(key)
    if (target.kind !== "stack") continue
    const id = index.idByKey.get(key) ?? hints?.get(target.stackId)
    if (id) covers[target.stackId] = id
  }
  return covers
}

// A page read can predate a merge. Never infer a new identity from its cover.
export function selectAllKeys(keys: readonly SelectionKey[], excluded: ReadonlySet<string>) {
  return [...new Set(keys)].filter(key => {
    const target = parseKey(key)
    return target.kind === "stack" || !excluded.has(target.id)
  })
}
