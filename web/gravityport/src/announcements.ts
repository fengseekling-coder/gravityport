/**
 * Announcements.ts — pure logic for the remote announcement channel (batch
 * 2026-12-11b, contract 2.2). No React, no DOM.
 *
 * The main process hands the renderer only announcements that already passed
 * the version, platform, time-window and "seen" filters, ordered alert first,
 * then newest first. The renderer owns three decisions, all here:
 *   1. which language a text is shown in (the interface language, falling back
 *      to the other one) and whether the announcement is for this language;
 *   2. which single announcement is on screen (one at a time, alerts first,
 *      the one already shown stays until it is closed);
 *   3. whether anything may be shown right now (not before the first screen,
 *      not over another dialog).
 * Everything that comes from the network is plain text; nothing here (or in
 * the components that use it) ever treats it as markup.
 */

import type { Announcement, AnnouncementText } from "./desktop"

export type AnnouncementLanguage = "zh" | "en"

/** What one announcement looks like in the current interface language. */
export type AnnouncementView = {
  id: string
  level: Announcement["level"]
  title: string
  body: string
  /** The link button's label; null when the announcement has no link. */
  linkLabel: string | null
}

const LANGUAGES: AnnouncementLanguage[] = ["zh", "en"]

function cleanText(value: unknown): AnnouncementText {
  const text: AnnouncementText = {}
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>
    for (const language of LANGUAGES) {
      const entry = source[language]
      if (typeof entry === "string" && entry.trim()) text[language] = entry
    }
  }
  return text
}

/**
 * Takes whatever the preload returned and keeps only well-formed entries, so
 * a malformed list (or an older main process answering something else) can
 * never throw in render. First occurrence of an id wins.
 */
export function normalizeAnnouncements(raw: unknown): Announcement[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const list: Announcement[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const source = entry as Record<string, unknown>
    const id = typeof source.id === "string" ? source.id : ""
    if (!id || seen.has(id)) continue
    if (source.level !== "alert" && source.level !== "notice") continue
    seen.add(id)
    const item: Announcement = {
      id,
      level: source.level,
      title: cleanText(source.title),
      body: cleanText(source.body),
    }
    if (source.link && typeof source.link === "object") {
      item.link = { label: cleanText((source.link as Record<string, unknown>).label) }
    }
    if (Array.isArray(source.languages)) {
      item.languages = source.languages.filter((language): language is AnnouncementLanguage => LANGUAGES.includes(language as AnnouncementLanguage))
    }
    if (typeof source.publishedAt === "string") item.publishedAt = source.publishedAt
    list.push(item)
  }
  return list
}

/** The text in the interface language, else the other language's, else "". */
export function pickAnnouncementText(text: AnnouncementText | undefined, language: AnnouncementLanguage): string {
  if (!text) return ""
  const other: AnnouncementLanguage = language === "zh" ? "en" : "zh"
  for (const candidate of [text[language], text[other]]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  return ""
}

/**
 * A `languages` list that does not contain the interface language hides the
 * announcement; no list (or an empty one) does not restrict.
 */
export function announcementForLanguage(item: Announcement, language: AnnouncementLanguage): boolean {
  return !item.languages?.length || item.languages.includes(language)
}

/** The announcement's texts in the interface language; null when there is nothing to show. */
export function announcementView(item: Announcement, language: AnnouncementLanguage): AnnouncementView | null {
  const title = pickAnnouncementText(item.title, language)
  const body = pickAnnouncementText(item.body, language)
  if (!title && !body) return null
  return {
    id: item.id,
    level: item.level,
    title,
    body,
    linkLabel: item.link ? pickAnnouncementText(item.link.label, language) : null,
  }
}

function publishedTime(item: Announcement): number {
  const time = item.publishedAt ? Date.parse(item.publishedAt) : Number.NaN
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY
}

/** Alerts first, then newest first; entries that tie keep their incoming order. */
export function orderAnnouncements(list: Announcement[]): Announcement[] {
  return list
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const level = Number(b.item.level === "alert") - Number(a.item.level === "alert")
      if (level) return level
      const ta = publishedTime(a.item)
      const tb = publishedTime(b.item)
      if (ta !== tb) return ta > tb ? -1 : 1
      return a.index - b.index
    })
    .map(({ item }) => item)
}

/**
 * The queue for this interface language: closed ones removed (the renderer
 * remembers what it just closed so a late list cannot bring them back), other
 * languages' ones removed, nothing without any text, alert first.
 */
export function announcementQueue(
  list: Announcement[],
  language: AnnouncementLanguage,
  closedIds: ReadonlySet<string> = new Set(),
): Announcement[] {
  return orderAnnouncements(list.filter(item =>
    !closedIds.has(item.id)
    && announcementForLanguage(item, language)
    && announcementView(item, language) !== null))
}

/**
 * Which queue entry is on screen. One at a time. The one already shown stays
 * until it is closed (a newer announcement arriving does not swap the text
 * under the reader), except that a quiet notice gives way to an alert: the
 * alert comes first, the notice returns once the alert is closed.
 */
export function chooseDisplayedAnnouncement(queue: Announcement[], shownId: string | null): Announcement | null {
  const head = queue[0] ?? null
  if (!head) return null
  const shown = shownId ? queue.find(item => item.id === shownId) ?? null : null
  if (!shown) return head
  if (shown.level === "notice" && head.level === "alert") return head
  return shown
}

/** The moments nothing may be shown: see announcementMayShow. */
export type AnnouncementGate = {
  /** The first screen of the library has not been shown yet (a later view change does not count). */
  firstScreenPending: boolean
  /**
   * Any other modal surface is up: the settings window, the viewer, a
   * confirmation, the rename or upgrade notice, an authorization request, a
   * group or stack dialog, the import review, the version canvas.
   */
  overlayOpen: boolean
}

/** Announcements wait for the first screen and for every other dialog to close. */
export function announcementMayShow(gate: AnnouncementGate): boolean {
  return !gate.firstScreenPending && !gate.overlayOpen
}
