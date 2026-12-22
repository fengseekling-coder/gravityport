import type { GalleryScope } from "./mosa-api.js"

export function wireScope(scope?: GalleryScope) {
  if (!scope) return undefined
  const { coverOf: _hints, ...wire } = scope
  return wire
}

// Only a filter makes the shown member the one that keeps the stack in view.
function filtersMembers({ request }: GalleryScope) {
  return (request.scope && request.scope !== "all") || request.recent || request.mediaKind
    || request.createdAfter || request.createdBefore || Object.values(request.facets ?? {}).some(Boolean)
}

// Keep each stack together. A split must leave two members for the final
// transaction, including the row that made a filtered stack visible.
export function selectionBatches(ids: string[], limit: number, scope?: GalleryScope) {
  if (!Number.isInteger(limit) || limit < 3) throw new RangeError("Invalid batch size")
  const groups = new Map<string, string[]>()
  const units: string[][] = []
  for (const id of new Set(ids)) {
    const stack = scope?.request.stackId || (scope?.stackOf && Object.hasOwn(scope.stackOf, id) && scope.stackOf[id])
    if (!stack) { units.push([id]); continue }
    let group = groups.get(stack)
    if (!group) { groups.set(stack, group = []); units.push(group) }
    group.push(id)
  }
  // A member sent last belongs before the ones that followed it.
  const late = new Map<string, string[]>()
  for (const [stack, group] of scope && filtersMembers(scope) ? groups : []) {
    const cover = scope?.coverOf?.[stack]
    if (!cover || group.length <= limit) continue
    const at = group.indexOf(cover)
    if (at < 0) continue
    if (at < group.length - 1) late.set(cover, group.slice(at + 1, at + 1 + limit))
    group.push(...group.splice(at, 1))
  }
  const batches: { ids: string[]; scope?: GalleryScope; placeBefore?: { assetId: string; anchorIds: string[] } }[] = []
  let pending: string[] = []
  const flush = () => {
    if (!pending.length) return
    const wire = wireScope(scope)
    if (wire?.stackOf) {
      const membership = wire.stackOf
      wire.stackOf = Object.fromEntries(pending.filter(id => Object.hasOwn(membership, id)).map(id => [id, membership[id]]))
    }
    const moved = late.size ? pending.find(id => late.has(id)) : undefined
    batches.push({ ids: pending, ...(wire && { scope: wire }), ...(moved && { placeBefore: { assetId: moved, anchorIds: late.get(moved)! } }) })
    pending = []
  }
  for (const group of units) {
    if (pending.length + group.length > limit) flush()
    let start = 0
    while (group.length - start > limit) {
      const count = group.length - start === limit + 1 ? limit - 1 : limit
      pending = group.slice(start, start + count)
      flush()
      start += count
    }
    pending.push(...group.slice(start))
  }
  flush()
  return batches
}

export function confirmedIds(ids: string[], result: { failedIds: string[]; outOfScopeIds: string[] }) {
  const skipped = new Set([...result.failedIds, ...result.outOfScopeIds])
  return [...new Set(ids)].filter(id => !skipped.has(id))
}
