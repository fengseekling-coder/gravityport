// The wait indicator of a view switch (DESIGN.md, 图片卡片 and 空状态).
//
// A switch that has not returned leaves the previous view's cards on screen.
// A wait that ends within a beat shows nothing; one that goes on dims the
// cards and floats "正在加载…" over them. The indicator comes up after
// VIEW_PENDING_SHOW_AFTER_MS, and once up it stays for at least
// VIEW_PENDING_MIN_SHOWN_MS, also when the new view arrives sooner: an
// indicator that blinks for a few frames reads as a glitch, not as a state.
// Fading in and out keeps the control duration (--duration-control).
//
// Pure logic with injected clock and timers; App.tsx wraps it in a hook.

export const VIEW_PENDING_SHOW_AFTER_MS = 350
export const VIEW_PENDING_MIN_SHOWN_MS = 300
/** The control fade (--duration-control, design-tokens.css): the indicator stays mounted this long after it was told to go, so it fades out instead of vanishing. */
export const VIEW_PENDING_FADE_MS = 180

/**
 * - idle: nothing to show.
 * - waiting: the switch is on its way, the indicator is not up yet.
 * - visible: up, the switch is still on its way.
 * - held: the switch is over, the indicator stays until it has been up for
 *   the minimum time.
 * - fading: told to go; still mounted while it fades out.
 */
export type ViewPendingPhase = "idle" | "waiting" | "visible" | "held" | "fading"

type TimerApi = {
  set(callback: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export function createViewPending({
  showAfterMs = VIEW_PENDING_SHOW_AFTER_MS,
  minShownMs = VIEW_PENDING_MIN_SHOWN_MS,
  fadeMs = VIEW_PENDING_FADE_MS,
  now = () => Date.now(),
  timers = { set: (callback, ms) => setTimeout(callback, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
  onChange,
}: {
  showAfterMs?: number
  minShownMs?: number
  fadeMs?: number
  now?: () => number
  timers?: TimerApi
  onChange: (phase: ViewPendingPhase) => void
}) {
  let phase: ViewPendingPhase = "idle"
  let timer: unknown = null
  let shownAt = 0
  let waitingKey = ""
  const stopTimer = () => { if (timer !== null) { timers.clear(timer); timer = null } }
  const enter = (next: ViewPendingPhase) => {
    if (phase === next) return
    phase = next
    onChange(next)
  }
  const startWaiting = (key: string) => {
    stopTimer()
    waitingKey = key
    enter("waiting")
    timer = timers.set(() => { timer = null; shownAt = now(); enter("visible") }, showAfterMs)
  }
  const startFading = () => {
    stopTimer()
    enter("fading")
    timer = timers.set(() => { timer = null; enter("idle") }, fadeMs)
  }
  return {
    phase: () => phase,
    /**
     * `wanted`: a switch is on its way over cards that stay on screen.
     * `key` names the requested view: a new request restarts the wait that
     * has not come up yet (the indicator that is already up carries over).
     */
    update(wanted: boolean, key: string): void {
      if (wanted) {
        if (phase === "idle" || phase === "fading") startWaiting(key)
        else if (phase === "waiting" && key !== waitingKey) startWaiting(key)
        else if (phase === "held") { stopTimer(); enter("visible") }
        return
      }
      if (phase === "waiting") { stopTimer(); enter("idle"); return }
      if (phase === "visible") {
        const left = minShownMs - (now() - shownAt)
        if (left <= 0) { startFading(); return }
        enter("held")
        stopTimer()
        timer = timers.set(() => { timer = null; startFading() }, left)
      }
    },
    /** Stops the timers; the phase stays (the owner is going away). */
    dispose(): void { stopTimer() },
  }
}

/** The cards are dimmed and the line is faded in. */
export const viewPendingDimmed = (phase: ViewPendingPhase): boolean => phase === "visible" || phase === "held"
