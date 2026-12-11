// The inspector's secondary requests (version family, generation history,
// recipe references) stay off the click path.
//
// What the user asked for with a click (the file name, size, prompt) comes
// from the detail request, which starts at once. The three sections below it
// are read a beat later: selecting is often a pass-through (arrow keys, the
// first card a stack page picks by itself, a click on the way to another one),
// and the generation history alone can keep the local service busy for half a
// second on a library with long lineages, in front of the images the same
// click is waiting for. A selection that changes again inside the delay never
// sends them at all, and an asset read a moment ago answers from the cache.

import type { MosaGenerationHistory, MosaRecipeHistory, MosaVersionHistory, MosaVersionRow } from "./mosa-api"

/** How long a selection must hold still before its secondary sections are
 * read. Longer than a stack page's first screen takes to arrive on a cold
 * disk, shorter than a pause a person reads as "nothing is happening". */
export const INSPECTOR_SECONDARY_DELAY_MS = 200

/** An answer is reused for this long at most, whatever else happens to it. */
export const INSPECTOR_SECONDARY_TTL_MS = 30_000
const MAX_CACHED_ASSETS = 16

/** What the three sections show for one asset. `versions` is null for a
 * family of one (no section). */
export type InspectorSecondary = {
  versions: MosaVersionRow[] | null
  history: MosaGenerationHistory | null
  recipes: MosaRecipeHistory | null
}

type CacheEntry = { updatedAt: string; at: number; value: InspectorSecondary }

/**
 * One entry per asset, kept for a short while. An entry is used only while
 * the asset's update time is the one it was read at, and `invalidate` empties
 * the cache at every sign that the library changed (a pushed change, a sync, a
 * reconnect, the app's own write, a reload), because the history of one asset
 * also holds what its relatives look like. `epoch` lets a read that was
 * already on its way when that happened keep its answer out of the cache.
 */
export function createInspectorSecondaryCache({
  now = () => Date.now(),
  ttlMs = INSPECTOR_SECONDARY_TTL_MS,
  maxEntries = MAX_CACHED_ASSETS,
}: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}) {
  const entries = new Map<string, CacheEntry>()
  let epoch = 0
  const keyOf = (project: string, id: string) => `${project}\u0000${id}`
  return {
    epoch: () => epoch,
    get(project: string, id: string, updatedAt: string | undefined): InspectorSecondary | null {
      if (!updatedAt) return null
      const key = keyOf(project, id)
      const entry = entries.get(key)
      if (!entry) return null
      if (entry.updatedAt !== updatedAt || now() - entry.at > ttlMs) {
        entries.delete(key)
        return null
      }
      // Most recently used last.
      entries.delete(key)
      entries.set(key, entry)
      return entry.value
    },
    put(project: string, id: string, updatedAt: string | undefined, value: InspectorSecondary, readAtEpoch: number): void {
      if (!updatedAt || readAtEpoch !== epoch) return
      const key = keyOf(project, id)
      entries.delete(key)
      entries.set(key, { updatedAt, at: now(), value })
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
    },
    invalidate(): void {
      epoch += 1
      entries.clear()
    },
    size: () => entries.size,
  }
}

export type InspectorSecondarySection = "versions" | "history" | "recipes"

export type InspectorSecondaryFetchers = {
  versions(signal: AbortSignal): Promise<MosaVersionHistory | null>
  history(signal: AbortSignal): Promise<MosaGenerationHistory | null>
  recipes(signal: AbortSignal): Promise<MosaRecipeHistory | null>
}

export type InspectorSecondaryHooks = {
  versions(rows: MosaVersionRow[] | null): void
  history(history: MosaGenerationHistory | null): void
  recipes(history: MosaRecipeHistory | null): void
  /** A section's request failed (an abort is not a failure). Not called for
   * a re-read: the section keeps what it shows. */
  failed(section: InspectorSecondarySection): void
  /** The history request answered or failed: its section can say "none". */
  historySettled(): void
  /** All three answered; nothing failed, nothing was cancelled. */
  complete(value: InspectorSecondary): void
}

type TimerApi = {
  set(callback: () => void, ms: number): unknown
  clear(handle: unknown): void
}

/**
 * Read the three sections after `delayMs` (at once when it is 0) and hand each
 * answer over as it lands. `cancel` stops the timer and aborts whatever is in
 * flight; nothing is handed over after it ran. `flush` starts the read now
 * when the delay is still running (a person acting on this asset needs its
 * lineage), and `pending` says the generation history has not answered yet.
 * `historyAnswer` settles with the history once it lands, or with null when
 * the read failed or was cancelled; it never rejects.
 */
export type InspectorSecondaryLoad = {
  cancel(): void
  flush(): void
  readonly pending: boolean
  historyAnswer(): Promise<MosaGenerationHistory | null>
}

export function startInspectorSecondaryLoad({
  delayMs,
  reread,
  fetchers,
  hooks,
  timers = { set: (callback, ms) => setTimeout(callback, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
}: {
  delayMs: number
  /** The same selection read again (the library changed under it): errors
   * leave the sections as they are. */
  reread: boolean
  fetchers: InspectorSecondaryFetchers
  hooks: InspectorSecondaryHooks
  timers?: TimerApi
}): InspectorSecondaryLoad {
  const controller = new AbortController()
  const { signal } = controller
  let timer: unknown = null
  let historyAnswered = false
  let settleHistory: (history: MosaGenerationHistory | null) => void = () => {}
  const historyAnswer = new Promise<MosaGenerationHistory | null>(resolve => { settleHistory = resolve })

  const run = () => {
    timer = null
    const answers: Partial<InspectorSecondary> = {}
    const answered = new Set<InspectorSecondarySection>()
    let failed = false
    const finish = (section: InspectorSecondarySection) => {
      answered.add(section)
      if (answered.size === 3 && !failed && !signal.aborted) hooks.complete(answers as InspectorSecondary)
    }
    const fail = (section: InspectorSecondarySection, error: unknown) => {
      // An abort is the selection changing, not a failure.
      if (signal.aborted || (error as Error)?.name === "AbortError") return
      failed = true
      if (section === "history") { historyAnswered = true; settleHistory(null); hooks.historySettled() }
      if (!reread) hooks.failed(section)
    }
    fetchers.versions(signal).then(history => {
      if (signal.aborted) return
      const rows = history && history.versions.length > 1 ? history.versions : null
      answers.versions = rows
      hooks.versions(rows)
      finish("versions")
    }).catch(error => fail("versions", error))
    fetchers.history(signal).then(history => {
      if (signal.aborted) return
      answers.history = history
      historyAnswered = true
      settleHistory(history)
      hooks.history(history)
      hooks.historySettled()
      finish("history")
    }).catch(error => fail("history", error))
    fetchers.recipes(signal).then(history => {
      if (signal.aborted) return
      answers.recipes = history
      hooks.recipes(history)
      finish("recipes")
    }).catch(error => fail("recipes", error))
  }

  if (delayMs > 0) timer = timers.set(run, delayMs)
  else run()
  return {
    cancel() {
      if (timer !== null) { timers.clear(timer); timer = null }
      controller.abort()
      settleHistory(null)
    },
    flush() {
      if (timer === null) return
      timers.clear(timer)
      run()
    },
    get pending() { return !signal.aborted && !historyAnswered },
    historyAnswer: () => historyAnswer,
  }
}
