/** The window's one store of unsaved asset notes (see note-drafts.ts). The
 * details panel and the version canvas edit the same notes, so a draft kept by
 * one is the draft the other opens. */
import { updateAssetNote } from "./mosa-api"
import { createNoteDrafts } from "./note-drafts"

export const assetNoteDrafts = createNoteDrafts(updateAssetNote, (asset) => asset.note, (asset) => asset.updated_at)
