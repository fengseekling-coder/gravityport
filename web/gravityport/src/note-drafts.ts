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
  /** The write failed, or the library answered with a note that is not the
   * text that was sent (cut, changed): either way the text did not reach the
   * library as written, so the draft is not cleared. `draftKept` is false when
   * the user gave the draft up (Escape) or the asset went away while the write
   * was on its way: nothing is left to retry and the failure must not bring
   * the text back. `saved` is the library's answer in the second case. */
  | { status: "failed"; text: string; error: unknown; draftKept: boolean; saved?: Saved }

/** The library answered a note write with a note other than the one sent. */
export class NoteNotStoredError extends Error {
  constructor(readonly sent: string, readonly stored: string) {
    super("The library stored a different note than the one that was sent.")
    this.name = "NoteNotStoredError"
  }
}

export type NoteDrafts<Saved> = {
  /** The draft for this asset, or null when there is none. */
  get(project: string, assetId: string): string | null
  keep(project: string, assetId: string, text: string): void
  /** The user gave the draft up (Escape). */
  discard(project: string, assetId: string): void
  /** The asset is gone (Trash, permanent delete): its draft is dropped and
   * every retry that was offered for it before is void. */
  forget(project: string, assetId: string): void
  /** Changes when `forget` is called for this asset. A retry captures it
   * when the failure is shown and passes it back to `save`. */
  generation(project: string, assetId: string): number
  /** Tells `listener` about every note the library accepted from this window,
   * whichever surface asked for the save, so a surface that shows the note
   * (details panel, version canvas) can follow a save made by the other one.
   * Returns the function that stops listening. */
  subscribe(listener: (project: string, assetId: string, saved: Saved) => void): () => void
  /** How much the store still holds: drafts, and texts kept for saves that
   * are running or waiting. The second is 0 whenever no save is under way. */
  retained(): { drafts: number; written: number }
  /** Whether a write for this asset is on its way. */
  saving(project: string, assetId: string): boolean
  /** Writes the asset's current draft. `storedNote` is the note the caller
   * last saw on the asset, or null when the caller cannot see the asset any
   * more (the draft is then always written). A save asked for while another write to the same
   * asset is on its way waits for it and then writes whatever the draft says
   * by then, so text typed before the first answer arrived is not dropped and
   * writes reach the library in the order they were asked for. With
   * `generation`, nothing is written when the asset was forgotten since. */
  save(project: string, assetId: string, storedNote: string | null, generation?: number): Promise<NoteSaveOutcome<Saved>>
}

/** `noteOf` reads the note out of what the library answered; a write counts as
 * done only when that is exactly the text that was sent. */
export function createNoteDrafts<Saved>(
  write: (project: string, assetId: string, text: string) => Promise<Saved>,
  noteOf?: (saved: Saved) => string,
): NoteDrafts<Saved> {
  const drafts = new Map<string, string>()
  const inFlight = new Map<string, Promise<unknown>>()
  // Saves that are running or waiting for an asset. Nothing else needs to be
  // remembered once this reaches zero.
  const active = new Map<string, number>()
  // The text the library held after each asset's latest write from this window,
  // with a count of those writes. A save that waited behind such a write
  // compares against it: the caller read `storedNote` before that write
  // answered. Kept only while a save for the asset is running or waiting.
  const written = new Map<string, { text: string; count: number }>()
  const generations = new Map<string, number>()
  const listeners = new Set<(project: string, assetId: string, saved: Saved) => void>()
  const keyOf = (project: string, assetId: string) => `${project}\n${assetId}`

  const save = async (project: string, assetId: string, storedNote: string | null, generation?: number): Promise<NoteSaveOutcome<Saved>> => {
    const key = keyOf(project, assetId)
    active.set(key, (active.get(key) ?? 0) + 1)
    try {
      // One write per asset at a time, in the order the saves were asked for.
      const countBefore = written.get(key)?.count ?? 0
      while (inFlight.has(key)) await inFlight.get(key)!.catch(() => undefined)
      if (generation !== undefined && generation !== (generations.get(key) ?? 0)) return { status: "none" }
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
        const storedText = noteOf ? noteOf(saved) : text
        written.set(key, { text: storedText, count: (written.get(key)?.count ?? 0) + 1 })
        for (const listener of listeners) listener(project, assetId, saved)
        if (storedText !== text) {
          // Cut or changed on the way: what the user typed is not what the
          // library holds, so the draft stays and this is a failed save.
          return { status: "failed", text, error: new NoteNotStoredError(text, storedText), draftKept: drafts.has(key), saved }
        }
        const latest = drafts.get(key)
        const draftCleared = latest === undefined || latest.trim() === text
        if (draftCleared) drafts.delete(key)
        return { status: "saved", text, saved, draftCleared }
      } catch (error) {
        return { status: "failed", text, error, draftKept: drafts.has(key) }
      } finally {
        if (inFlight.get(key) === request) inFlight.delete(key)
      }
    } finally {
      const left = (active.get(key) ?? 1) - 1
      if (left > 0) active.set(key, left)
      else { active.delete(key); written.delete(key) }
    }
  }

  return {
    get: (project, assetId) => drafts.get(keyOf(project, assetId)) ?? null,
    keep: (project, assetId, text) => { drafts.set(keyOf(project, assetId), text) },
    discard: (project, assetId) => { drafts.delete(keyOf(project, assetId)) },
    forget: (project, assetId) => {
      const key = keyOf(project, assetId)
      // Only an asset with a draft or a save on its way can have a retry
      // waiting, so only those need a new generation.
      if (drafts.has(key) || active.has(key)) generations.set(key, (generations.get(key) ?? 0) + 1)
      drafts.delete(key)
    },
    generation: (project, assetId) => generations.get(keyOf(project, assetId)) ?? 0,
    retained: () => ({ drafts: drafts.size, written: written.size }),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    saving: (project, assetId) => inFlight.has(keyOf(project, assetId)),
    save,
  }
}
