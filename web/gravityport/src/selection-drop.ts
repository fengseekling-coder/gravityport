import { dropAssetsOnCard, type StackDropResult } from "./library-actions.js"
import { isTargetOutOfScope, STACK_MOVE_CHUNK_SIZE, type GalleryScope } from "./mosa-api.js"
import { selectionBatches } from "./selection-batches.js"

type DropOutcome = StackDropResult & { failed: number; outOfScopeIds: string[] }
type Source = StackDropResult["sources"][number]

export async function dropSelection(
  project: string,
  ids: string[],
  targetAssetId: string,
  targetStackId: string | undefined,
  scope: GalleryScope,
): Promise<DropOutcome> {
  const result: DropOutcome = {
    mode: "noop", stack: null, movedAssetIds: [], previouslyLooseAssetIds: [], sources: [],
    outOfScopeIds: [], failed: 0,
  }
  const dragged = new Set(ids)
  if (dragged.has(targetAssetId)) return result
  const sources = new Map<string, Source>()
  const { request } = scope
  const collapsed = !request.query?.trim() && !request.learningLibrary && !request.stackId && request.scope !== "trash"
  let destination = targetStackId
  let committedStackId = targetStackId
  let remaining = dragged.size
  for (const batch of selectionBatches(ids, STACK_MOVE_CHUNK_SIZE, scope)) {
    const batchScope: GalleryScope = { request, ...batch.scope }
    if (destination) batchScope.stackOf = { ...batchScope.stackOf, [targetAssetId]: destination }
    let response: StackDropResult
    try {
      response = await dropAssetsOnCard(project, batch.ids, targetAssetId, batchScope, {
        targetStackId: committedStackId, placeBefore: batch.placeBefore,
      })
    } catch (error) {
      if (isTargetOutOfScope(error)) {
        // A whole chunk may have left while the next one still belongs.
        result.outOfScopeIds.push(...batch.ids)
        remaining -= batch.ids.length
        continue
      }
      if (!result.movedAssetIds.length && !result.outOfScopeIds.length) throw error
      result.failed = remaining
      break
    }
    remaining -= batch.ids.length
    const rejected = new Set(response.outOfScopeIds)
    const confirmed = new Set(response.movedAssetIds)
    const moved = new Set(batch.ids.filter(id => confirmed.has(id) && !rejected.has(id)))
    result.outOfScopeIds.push(...batch.ids.filter(id => rejected.has(id)))
    result.movedAssetIds.push(...moved)
    result.previouslyLooseAssetIds.push(...response.previouslyLooseAssetIds.filter(id => moved.has(id)))
    if (!response.stack) continue
    // The first write settles where everything lands: later ones are refused
    // once another window has moved the target into a different stack.
    committedStackId = response.stack.id
    result.stack = response.stack
    if (result.mode === "noop") result.mode = response.mode
    for (const source of response.sources) {
      const movedIds = source.movedAssetIds.filter(id => moved.has(id))
      if (!movedIds.length) continue
      // Restore the order before the first move and the state after the last.
      const original: Source = sources.get(source.stackId) ?? { ...source, movedAssetIds: [] }
      original.movedAssetIds.push(...movedIds)
      original.dissolved = source.dissolved
      original.remainingAssetId = source.remainingAssetId
      sources.set(source.stackId, original)
    }
    // That write turned a plain target card into a stack card. Flat views
    // keep addressing it as an asset.
    if (collapsed) destination = response.stack.id
  }
  result.sources = [...sources.values()]
  return result
}
