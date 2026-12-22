import type { StackDropResult } from "./library-actions.js";

/** Undo of a drop onto a card (task 322): what the drop moved and how its
 * sources looked before. The server takes it back in one transaction and
 * leaves alone whatever other windows have changed since. A source the drop
 * dissolved is rebuilt as a manual stack under a new id. */
export type StackDropUndoPlan = {
  projectId: string;
  stackId: string;
  /** The drop created `stackId`, so its target card was loose before. */
  created: boolean;
  targetAssetId: string;
  looseAssetIds: string[];
  sources: Array<{
    stackId: string;
    name: string;
    memberIds: string[];
    movedAssetIds: string[];
    dissolved: boolean;
    remainingAssetId: string | null;
  }>;
}

export function planStackDropUndo(projectId: string, result: StackDropResult, targetAssetId: string): StackDropUndoPlan | null {
  if (result.mode === "noop" || !result.stack || !result.movedAssetIds.length) return null;
  return {
    projectId,
    stackId: result.stack.id,
    created: result.mode === "created",
    targetAssetId,
    looseAssetIds: result.previouslyLooseAssetIds,
    sources: result.sources.map(({ memberIdsBefore, ...source }) => ({ ...source, memberIds: memberIdsBefore })),
  };
}
