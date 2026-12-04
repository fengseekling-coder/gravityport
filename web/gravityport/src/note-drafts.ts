/** Unsaved asset notes, kept per project and asset until their text has
 * reached the library.
 *
 * The note editor saves when it loses focus, which is also what happens when
 * the user selects another image. A draft that lived only in the editor was
 * gone by the time a failed save reported back, so the text could not be
 * retried. Drafts live here instead: selecting another image, closing the
 * details panel or a failed save leaves them in place, and one is dropped only
 * when exactly that text was written or the user cancels the edit.
 *
 * Pure logic, no DOM and no React; the store lasts as long as the window. */

export type NoteSaveOutcome<Saved> =
  /** There was no draft for this asset. */
  | { status: "none" }
  /** The draft said what the library already holds; it was dropped without a write. */
  | { status: "unchanged" }
  /** `text` was written. `draftCleared` is false when the user kept typing
   * meanwhile: the newer draft stays and still needs its own save. */
  | { status: "saved"; text: string; saved: Saved; draftCleared: boolean }
  /** The write failed; the draft is still there. */
  | { status: "failed"; text: string; error: unknown }

export type NoteDrafts<Saved> = {
  /** The draft for this asset, or null when there is none. */
  get(project: string, assetId: string): string | null
  keep(project: string, assetId: string, text: string): void
  /** The user gave the draft up (Escape). */
  discard(project: string, assetId: string): void
  /** Whether a write for this asset is on its way. */
  saving(project: string, assetId: string): boolean
  /** Writes the asset's current draft. `storedNote` is the note the caller
   * last saw on the asset, or null when the caller cannot see the asset any
   * more (the draft is then always written). A save asked for while another write to the same
   * asset is on its way waits for it and then writes whatever the draft says
   * by then, so text typed before the first answer arrived is not dropped. */
  save(project: string, assetId: string, storedNote: string | null): Promise<NoteSaveOutcome<Saved>>
}

export function createNoteDrafts<Saved>(
  write: (project: string, assetId: string, text: string) => Promise<Saved>,
): NoteDrafts<Saved> {
  const drafts = new Map<string, string>()
  const inFlight = new Map<string, Promise<unknown>>()
  // The text of each asset's latest successful write from this window, with a
  // count of those writes. A save that waited behind such a write compares
  // against it: the caller read `storedNote` before that write answered.
  const written = new Map<string, { text: string; count: number }>()
  const keyOf = (project: string, assetId: string) => `${project}\n${assetId}`

  const save = async (project: string, assetId: string, storedNote: string | null): Promise<NoteSaveOutcome<Saved>> => {
    const key = keyOf(project, assetId)
    // One write per asset at a time, in the order the saves were asked for.
    const countBefore = written.get(key)?.count ?? 0
    while (inFlight.has(key)) await inFlight.get(key)!.catch(() => undefined)
    const draft = drafts.get(key)
    if (draft === undefined) return { status: "none" }
    const text = draft.trim()
    const latestWrite = written.get(key)
    const stored = latestWrite && latestWrite.count !== countBefore ? latestWrite.text : storedNote
    if (text === stored) {
      drafts.delete(key)
      return { status: "unchanged" }
    }
    const request = write(project, assetId, text)
    inFlight.set(key, request)
    try {
      const saved = await request
      written.set(key, { text, count: (written.get(key)?.count ?? 0) + 1 })
      const latest = drafts.get(key)
      const draftCleared = latest === undefined || latest.trim() === text
      if (draftCleared) drafts.delete(key)
      return { status: "saved", text, saved, draftCleared }
    } catch (error) {
      return { status: "failed", text, error }
    } finally {
      if (inFlight.get(key) === request) inFlight.delete(key)
    }
  }

  return {
    get: (project, assetId) => drafts.get(keyOf(project, assetId)) ?? null,
    keep: (project, assetId, text) => { drafts.set(keyOf(project, assetId), text) },
    discard: (project, assetId) => { drafts.delete(keyOf(project, assetId)) },
    saving: (project, assetId) => inFlight.has(keyOf(project, assetId)),
    save,
  }
}
