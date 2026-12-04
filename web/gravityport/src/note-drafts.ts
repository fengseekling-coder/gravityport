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
 * Two things are kept apart. The draft is what the editor holds right now and
 * changes with every key press. A save is a submission: asking for one freezes
 * the draft's text at that moment, and the queue sends exactly that text, in
 * the order the submissions were made, one write per asset at a time. Typing
 * on, or pressing Escape, after a submission therefore never changes what the
 * submission sends; Escape only drops the draft being edited.
 *
 * Pure logic, no DOM and no React; the store lasts as long as the window. */

export type NoteSaveOutcome<Saved> =
  /** There was no draft for this asset (or the asset was forgotten since the retry was offered). */
  | { status: "none" }
  /** The submitted text is what the library already holds; nothing was written. */
  | { status: "unchanged" }
  /** `text` was written. `draftCleared` is false when the user kept typing
   * meanwhile: the newer draft stays and still needs its own save. */
  | { status: "saved"; submission: number; text: string; saved: Saved; draftCleared: boolean }
  /** The write failed, or the library answered with a note that is not the
   * text that was sent (cut, changed): either way the text did not reach the
   * library as written. `retryable` is true only while this submission is
   * still the newest one for the asset and its draft was neither given up
   * (Escape) nor forgotten (asset gone): a retry may then be offered, bound to
   * `submission`. Otherwise nothing is left to retry and the failure must not
   * bring the text back. `saved` is the library's answer in the second case. */
  | { status: "failed"; submission: number; text: string; error: unknown; retryable: boolean; saved?: Saved }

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
  /** The user gave the draft up (Escape). Submissions already made are still
   * sent; they just can no longer be retried. */
  discard(project: string, assetId: string): void
  /** The asset is gone (Trash, permanent delete): its draft is dropped and
   * every retry that was offered for it before is void. */
  forget(project: string, assetId: string): void
  /** Changes when `forget` is called for this asset. */
  generation(project: string, assetId: string): number
  /** Tells `listener` about every note the library accepted from this window,
   * whichever surface asked for the save, so a surface that shows the note
   * (details panel, version canvas) can follow a save made by the other one.
   * The draft the save settled is already gone when this is called. Returns
   * the function that stops listening. */
  subscribe(listener: (project: string, assetId: string, saved: Saved) => void): () => void
  /** Tells `listener` whenever the unsaved state of an asset's note changed
   * without a new note arriving: its draft was settled (written, found
   * unchanged), given up (Escape) or forgotten, or a retry offered for it was
   * withdrawn. State is already updated when this is called. */
  subscribeChanges(listener: (project: string, assetId: string) => void): () => void
  /** Whether `retry` would still run this submission. */
  retryable(project: string, assetId: string, submission: number): boolean
  /** The note the library last accepted from this window for the asset, with
   * the record's revision (update time), or null. Bounded: only the most
   * recently written assets are remembered. A surface that opens later (the
   * version canvas) starts from it instead of from a snapshot that may be
   * older. */
  latestSaved(project: string, assetId: string): { note: string; revision: string } | null
  /** How much the store still holds: drafts, texts kept for saves that are
   * running or waiting, and failed submissions that can be retried. */
  retained(): { drafts: number; written: number; failed: number }
  /** Whether a write for this asset is on its way. */
  saving(project: string, assetId: string): boolean
  /** Submits the asset's current draft: its text is frozen now. `storedNote`
   * is the note the caller last saw on the asset, or null when the caller
   * cannot see the asset any more (the text is then always written). A
   * submission made while another write to the same asset is on its way waits
   * for it. It is void when the asset was forgotten (see `generation`, taken
   * now unless given) before it ran. */
  save(project: string, assetId: string, storedNote: string | null, generation?: number): Promise<NoteSaveOutcome<Saved>>
  /** Submits the text of a failed submission again, if that submission is
   * still the newest one and still retryable; otherwise resolves "none". */
  retry(project: string, assetId: string, submission: number, storedNote: string | null): Promise<NoteSaveOutcome<Saved>>
}

type Submission = {
  id: number
  text: string
  storedNote: string | null
  generation: number
  /** Escape / forget count of the asset when the text was frozen. */
  epoch: number
  /** Writes of this asset that had finished when the text was frozen. */
  writesBefore: number
}

/** `noteOf` reads the note out of what the library answered; a write counts as
 * done only when that is exactly the text that was sent. */
export function createNoteDrafts<Saved>(
  write: (project: string, assetId: string, text: string) => Promise<Saved>,
  noteOf?: (saved: Saved) => string,
  revisionOf?: (saved: Saved) => string,
): NoteDrafts<Saved> {
  // `sub` is the submission that froze this draft as it is now; typing changes
  // the draft and clears it. A receipt settles the draft only when it is the
  // very submission the draft still stands for, so a later draft with the same
  // words (typed back, reopened after Trash and undo) is never settled by an
  // older answer.
  const drafts = new Map<string, { text: string; sub: number | null }>()
  const latestSaved = new Map<string, { note: string; revision: string }>()
  const changeListeners = new Set<(project: string, assetId: string) => void>()
  // Ticks of the newest failed write and the newest good write per asset: a
  // submission that waited behind a failure whose outcome is not known (the
  // answer may have been lost after the library stored it) cannot be judged
  // "unchanged" against what the caller saw.
  const lastFailure = new Map<string, number>()
  const lastGood = new Map<string, number>()
  let tick = 0
  const inFlight = new Map<string, Promise<unknown>>()
  // Submissions that are running or waiting, per asset. Everything below that
  // is only needed while one is under way is dropped when this reaches zero.
  const active = new Map<string, number>()
  // The text the library held after each asset's latest write from this
  // window, with a count of those writes: a submission that waited behind a
  // write compares against it, not against what its caller saw when asking.
  const written = new Map<string, { text: string; count: number }>()
  // The newest submission made for each asset (while any is under way).
  const newest = new Map<string, number>()
  // The failed submission of each asset that may still be retried.
  const failed = new Map<string, { id: number; text: string; generation: number; epoch: number }>()
  const generations = new Map<string, number>()
  const epochs = new Map<string, number>()
  const listeners = new Set<(project: string, assetId: string, saved: Saved) => void>()
  let lastSubmission = 0
  const keyOf = (project: string, assetId: string) => `${project}\n${assetId}`
  const emitChange = (project: string, assetId: string) => { for (const listener of changeListeners) listener(project, assetId) }
  const MAX_SAVED = 200

  const submit = async (
    project: string, assetId: string, text: string, storedNote: string | null, generation: number | undefined, fromDraft: boolean,
  ): Promise<NoteSaveOutcome<Saved>> => {
    const key = keyOf(project, assetId)
    const item: Submission = {
      id: ++lastSubmission,
      text,
      storedNote,
      generation: generation ?? generations.get(key) ?? 0,
      epoch: epochs.get(key) ?? 0,
      writesBefore: written.get(key)?.count ?? 0,
    }
    const createdAt = ++tick
    active.set(key, (active.get(key) ?? 0) + 1)
    newest.set(key, item.id)
    const draftNow = drafts.get(key)
    if (draftNow && (fromDraft || draftNow.text.trim() === item.text)) draftNow.sub = item.id
    if (failed.delete(key)) emitChange(project, assetId)
    try {
      // One write per asset at a time, in the order the submissions were made.
      while (inFlight.has(key)) await inFlight.get(key)!.catch(() => undefined)
      if (item.generation !== (generations.get(key) ?? 0)) return { status: "none" }
      const latestWrite = written.get(key)
      const stored = latestWrite && latestWrite.count !== item.writesBefore ? latestWrite.text : item.storedNote
      // Behind a failed write whose fate is unknown the baseline cannot be
      // trusted; only a good write after it makes it certain again.
      const unsure = (lastFailure.get(key) ?? 0) > createdAt && (lastFailure.get(key) ?? 0) > (lastGood.get(key) ?? 0)
      if (item.text === stored && !unsure) {
        settle(project, assetId, item.id)
        return { status: "unchanged" }
      }
      const request = write(project, assetId, item.text)
      inFlight.set(key, request)
      try {
        const saved = await request
        const storedText = noteOf ? noteOf(saved) : item.text
        written.set(key, { text: storedText, count: (written.get(key)?.count ?? 0) + 1 })
        lastGood.set(key, ++tick)
        remember(key, storedText, revisionOf ? revisionOf(saved) : "")
        const mismatch = storedText !== item.text
        let outcome: NoteSaveOutcome<Saved>
        if (mismatch) {
          // Cut or changed on the way: what the user typed is not what the
          // library holds, so the draft stays and this is a failed save.
          outcome = failure(key, project, assetId, item, new NoteNotStoredError(item.text, storedText), saved)
        } else {
          // Only the draft this submission was made from is settled by it.
          const draftCleared = settle(project, assetId, item.id)
          outcome = { status: "saved", submission: item.id, text: item.text, saved, draftCleared }
        }
        for (const listener of listeners) listener(project, assetId, saved)
        return outcome
      } catch (error) {
        return failure(key, project, assetId, item, error)
      } finally {
        if (inFlight.get(key) === request) inFlight.delete(key)
      }
    } finally {
      const left = (active.get(key) ?? 1) - 1
      if (left > 0) active.set(key, left)
      else { active.delete(key); written.delete(key); newest.delete(key); lastFailure.delete(key); lastGood.delete(key) }
    }
  }

  // The draft is settled when it is the one this submission froze (or is
  // already gone). Everyone hears about it.
  const settle = (project: string, assetId: string, submission: number): boolean => {
    const key = keyOf(project, assetId)
    const draft = drafts.get(key)
    if (draft === undefined) { emitChange(project, assetId); return true }
    if (draft.sub !== submission) return false
    drafts.delete(key)
    emitChange(project, assetId)
    return true
  }
  const remember = (key: string, note: string, revision: string) => {
    latestSaved.delete(key)
    latestSaved.set(key, { note, revision })
    if (latestSaved.size > MAX_SAVED) latestSaved.delete(latestSaved.keys().next().value as string)
  }

  const failure = (key: string, project: string, assetId: string, item: Submission, error: unknown, saved?: Saved): NoteSaveOutcome<Saved> => {
    if (saved === undefined) lastFailure.set(key, ++tick)
    const retryable = newest.get(key) === item.id
      && item.epoch === (epochs.get(key) ?? 0)
      && item.generation === (generations.get(key) ?? 0)
    if (retryable) failed.set(key, { id: item.id, text: item.text, generation: item.generation, epoch: item.epoch })
    return { status: "failed", submission: item.id, text: item.text, error, retryable, ...(saved !== undefined ? { saved } : {}) }
  }

  const voidDraft = (project: string, assetId: string) => {
    const key = keyOf(project, assetId)
    // Only an asset with a draft, a save under way or a retry waiting has
    // anything to void, so only those need a new epoch.
    const had = drafts.has(key) || active.has(key) || failed.has(key)
    if (had) epochs.set(key, (epochs.get(key) ?? 0) + 1)
    drafts.delete(key)
    failed.delete(key)
    if (had) emitChange(project, assetId)
  }

  return {
    get: (project, assetId) => drafts.get(keyOf(project, assetId))?.text ?? null,
    keep: (project, assetId, text) => {
      const key = keyOf(project, assetId)
      // The same words again change nothing; any other text is a new draft.
      if (drafts.get(key)?.text === text) return
      drafts.set(key, { text, sub: null })
    },
    discard: (project, assetId) => { voidDraft(project, assetId) },
    forget: (project, assetId) => {
      const key = keyOf(project, assetId)
      if (drafts.has(key) || active.has(key) || failed.has(key)) generations.set(key, (generations.get(key) ?? 0) + 1)
      latestSaved.delete(key)
      voidDraft(project, assetId)
    },
    subscribeChanges: (listener) => { changeListeners.add(listener); return () => { changeListeners.delete(listener) } },
    retryable: (project, assetId, submission) => {
      const entry = failed.get(keyOf(project, assetId))
      return Boolean(entry) && entry!.id === submission && entry!.generation === (generations.get(keyOf(project, assetId)) ?? 0)
    },
    latestSaved: (project, assetId) => latestSaved.get(keyOf(project, assetId)) ?? null,
    generation: (project, assetId) => generations.get(keyOf(project, assetId)) ?? 0,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    retained: () => ({ drafts: drafts.size, written: written.size, failed: failed.size }),
    saving: (project, assetId) => inFlight.has(keyOf(project, assetId)),
    save: async (project, assetId, storedNote, generation) => {
      const draft = drafts.get(keyOf(project, assetId))
      if (draft === undefined) return { status: "none" }
      return submit(project, assetId, draft.text.trim(), storedNote, generation, true)
    },
    retry: async (project, assetId, submission, storedNote) => {
      const entry = failed.get(keyOf(project, assetId))
      if (!entry || entry.id !== submission || entry.generation !== (generations.get(keyOf(project, assetId)) ?? 0)) return { status: "none" }
      return submit(project, assetId, entry.text, storedNote, entry.generation, false)
    },
  }
}
