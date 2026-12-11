import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  announcementMayShow,
  announcementQueue,
  announcementView,
  chooseDisplayedAnnouncement,
  normalizeAnnouncements,
  type AnnouncementGate,
  type AnnouncementLanguage,
  type AnnouncementView,
} from "./announcements"
import { desktopAPI, type Announcement, type AnnouncementDismissAction } from "./desktop"

/**
 * True while a native modal `<dialog>` (the shared `Dialog`) is open anywhere
 * in the page. Several of those keep their open state locally (the learning
 * library dialogs, the viewer's compare and annotation dialogs), out of the
 * app's reach, and one is mounted with the `open` attribute set by
 * `showModal()` and removed by `close()`: watching that attribute is enough.
 */
function useNativeDialogOpen(): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const read = () => setOpen(Boolean(document.querySelector("dialog[open]")))
    read()
    const observer = new MutationObserver(read)
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] })
    return () => observer.disconnect()
  }, [])
  return open
}

/**
 * Remote announcements (batch 2026-12-11b). Pulls the pending list from the
 * desktop main process once, follows its change events, and exposes the one
 * announcement that may be on screen right now.
 *
 * Without the desktop bridge (browser preview) or with a main process that
 * predates the channel, nothing is subscribed and `current` stays null.
 * Everything is optional-chained: a missing method is "no announcements",
 * never an error.
 *
 * Closing is optimistic: the announcement leaves the screen at once and its id
 * is remembered for the session, so a list that arrives before the main
 * process has recorded the dismissal cannot bring it back.
 */
export function useAnnouncements(language: AnnouncementLanguage, gate: AnnouncementGate): {
  current: AnnouncementView | null
  dismiss: (id: string, action: AnnouncementDismissAction) => void
} {
  const [pending, setPending] = useState<Announcement[]>([])
  const [closedIds, setClosedIds] = useState<ReadonlySet<string>>(() => new Set())
  const closedRef = useRef<Set<string>>(new Set())
  const shownIdRef = useRef<string | null>(null)

  useEffect(() => {
    const api = desktopAPI()
    if (!api?.getPendingAnnouncements && !api?.onAnnouncementsChanged) return
    let alive = true
    // A change event carries the whole list; if one lands before the first
    // answer does, the answer is older and must not overwrite it.
    let eventSeen = false
    const unsubscribe = api.onAnnouncementsChanged?.((list) => {
      if (!alive) return
      eventSeen = true
      setPending(normalizeAnnouncements(list))
    })
    Promise.resolve(api.getPendingAnnouncements?.())
      .then((list) => {
        if (alive && !eventSeen) setPending(normalizeAnnouncements(list))
      })
      .catch(() => {})
    return () => {
      alive = false
      if (typeof unsubscribe === "function") unsubscribe()
    }
  }, [])

  const queue = useMemo(() => announcementQueue(pending, language, closedIds), [pending, language, closedIds])
  const displayed = chooseDisplayedAnnouncement(queue, shownIdRef.current)
  const nativeDialogOpen = useNativeDialogOpen()
  const mayShow = announcementMayShow({ ...gate, overlayOpen: gate.overlayOpen || nativeDialogOpen })
  const current = useMemo(
    () => (mayShow && displayed ? announcementView(displayed, language) : null),
    [mayShow, displayed, language],
  )
  useEffect(() => {
    // Only what was really shown sticks; while a dialog holds the queue back
    // the next pick is made fresh when it opens up.
    if (current) shownIdRef.current = current.id
  }, [current])

  const dismiss = useCallback((id: string, action: AnnouncementDismissAction) => {
    if (closedRef.current.has(id)) return
    closedRef.current.add(id)
    if (shownIdRef.current === id) shownIdRef.current = null
    setClosedIds(new Set(closedRef.current))
    try {
      Promise.resolve(desktopAPI()?.dismissAnnouncement?.(id, action)).catch(() => {})
    } catch {
      // The announcement is closed on screen either way; the main process
      // keeps it pending and shows it again at the next start.
    }
  }, [])

  return { current, dismiss }
}
