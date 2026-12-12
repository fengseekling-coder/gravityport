// Sidebar counts are computed off the server's main thread, so on a busy
// machine a read can fail or arrive late. The load that opens a project and
// the re-read after a view switch are the only reads until the next library
// change: a failure is retried after growing pauses instead of leaving the
// sidebar without counts and groups.
export const NAVIGATION_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000]

export type RetrySleep = (ms: number, signal?: AbortSignal) => Promise<void>

const abortableSleep: RetrySleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) {
    resolve()
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    if (timer !== undefined) clearTimeout(timer)
    resolve()
  }
  timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort)
    resolve()
  }, ms)
  signal?.addEventListener("abort", onAbort, { once: true })
})

// Calls `load` until it resolves, at most once more per delay. An aborted
// signal stops at once with the last error; the caller drops the result.
export async function loadWithRetry<T>(
  load: () => Promise<T>,
  options: { signal?: AbortSignal; delaysMs?: readonly number[]; sleep?: RetrySleep } = {},
): Promise<T> {
  const { signal, delaysMs = NAVIGATION_RETRY_DELAYS_MS, sleep = abortableSleep } = options
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await load()
    } catch (error) {
      if (signal?.aborted || attempt >= delaysMs.length) throw error
      await sleep(delaysMs[attempt], signal)
      if (signal?.aborted) throw error
    }
  }
}
