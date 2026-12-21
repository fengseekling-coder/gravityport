import { dropAssetsOnCard, type StackDropResult } from "./library-actions.js"
import { isTargetOutOfScope, STACK_MOVE_CHUNK_SIZE, type GalleryScope } from "./mosa-api.js"
import { selectionBatches } from "./selection-batches.js"

type DropOutcome = StackDropResult & { failed: number; outOfScopeIds: string[]; undoUnsafe?: true }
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
      response = await dropAssetsOnCard(project, batch.ids, targetAssetId, batchScope)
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
    // In a flat view the target can still match after another window has
    // moved it. A single undo must never dissolve that other stack.
    if (!response.stack?.id || (committedStackId && response.stack.id !== committedStackId)) {
      result.undoUnsafe = true
      result.failed = remaining
      if (result.mode === "noop") result.mode = response.mode
      break
    }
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
    // Our first write turned the loose target into a stack. Flat views keep
    // addressing it as an asset, even after that write.
    if (collapsed && !destination && response.mode === "created") {
      destination = response.stack.id
    }
  }
  for (const source of sources.values()) {
    const moved = new Set(source.movedAssetIds)
    source.memberIdsBefore = source.memberIdsBefore.filter(id => !dragged.has(id) || moved.has(id))
    // Rebuilding a dissolved source requires one atomic create.
    if (source.dissolved && source.memberIdsBefore.length > STACK_MOVE_CHUNK_SIZE) result.undoUnsafe = true
    result.sources.push(source)
  }
  return result
}
