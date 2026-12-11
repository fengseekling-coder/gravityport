// Remote announcements: the signed file the maintainer publishes next to each
// update feed, and every rule about reading it. Pure logic only (no network,
// no file system, no Electron), so the app, the publisher script and the tests
// share one parser.
//
// File format (schema "gravityport.announcements.v1"), signed like the update
// manifest (ed25519 over the canonical JSON without `signature`):
//   {
//     schema, publishedAt, checkIntervalMinutes?, announcements: [ {
//       id, level: "alert" | "notice", title: {zh?, en?}, body: {zh?, en?},
//       link?: { url (https), label: {zh?, en?} },
//       minVersion?, maxVersion?, platforms?, languages?, startsAt?, endsAt?,
//       publishedAt?
//     } ], signature }
//
// Ordering time of an entry (what the window receives as `publishedAt`): the
// entry's own `publishedAt`, else its `startsAt`, else the file's
// `publishedAt`. An entry whose own `publishedAt`, `startsAt` or `endsAt` is
// not a valid time is dropped.
//
// A whole file is refused when it is not a JSON object, is over 64 KB, fails
// the signature or carries another schema (so a signed update manifest can
// never pass as announcements, nor the reverse). Inside an accepted file a bad
// entry is dropped on its own and the others stand.

import {
  releaseManifestTrustSet,
  verifyReleaseManifestSignature,
} from "../lib/release-manifest-signature.mjs";
import { compareVersions, isValidMosaVersion } from "./update-service.mjs";

export const ANNOUNCEMENTS_SCHEMA = "gravityport.announcements.v1";
export const ANNOUNCEMENTS_MAX_BYTES = 64 * 1024;
export const ANNOUNCEMENTS_MAX_ENTRIES = 20;
export const ANNOUNCEMENTS_SEEN_LIMIT = 200;
export const ANNOUNCEMENT_TITLE_MAX_CHARS = 80;
export const ANNOUNCEMENT_BODY_MAX_CHARS = 600;
export const ANNOUNCEMENT_LINK_LABEL_MAX_CHARS = 40;
export const ANNOUNCEMENT_LINK_URL_MAX_CHARS = 2048;
// The check interval a file may ask for, in minutes. Below the floor the app
// keeps its own default; above the ceiling the file is read at the ceiling.
export const ANNOUNCEMENT_MIN_INTERVAL_MINUTES = 15;
export const ANNOUNCEMENT_MAX_INTERVAL_MINUTES = 360;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LEVELS = new Set(["alert", "notice"]);
const KNOWN_PLATFORMS = new Set(["darwin", "win32", "linux"]);
const KNOWN_LANGUAGES = new Set(["zh", "en"]);
const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
// C0 controls other than tab and newline have no place in plain text.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

// Why a whole file was refused. `code` is stable for callers and tests.
export class AnnouncementsRejectedError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AnnouncementsRejectedError";
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function characterCount(text) {
  return Array.from(text).length;
}

function parseTime(value) {
  if (typeof value !== "string" || !TIME_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// One localized string pair. Absent, null and blank values count as missing;
// anything else that is not a string makes the entry invalid.
function readLocalizedText(value, maxChars) {
  if (value === undefined || value === null) return { text: {} };
  if (!isPlainObject(value)) return { error: "not-text" };
  const text = {};
  for (const language of KNOWN_LANGUAGES) {
    const raw = value[language];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string") return { error: "not-text" };
    const clean = raw.replace(/\r\n?/g, "\n").replace(CONTROL_CHARACTERS, "").trim();
    if (!clean) continue;
    if (characterCount(clean) > maxChars) return { error: "too-long" };
    text[language] = clean;
  }
  return { text };
}

function readLink(value) {
  if (!isPlainObject(value)) return { error: "bad-link" };
  const url = typeof value.url === "string" ? value.url.trim() : "";
  if (!url || url.length > ANNOUNCEMENT_LINK_URL_MAX_CHARS) return { error: "bad-link" };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { error: "bad-link" };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return { error: "bad-link" };
  const label = readLocalizedText(value.label, ANNOUNCEMENT_LINK_LABEL_MAX_CHARS);
  if (label.error || !Object.keys(label.text).length) return { error: "bad-link" };
  return { link: { url: parsed.href, label: label.text } };
}

function readStringList(value) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return value.map((item) => item.trim());
}

// Validate one raw entry. Returns { entry, warnings } or { reason }.
function readEntry(raw, fileTime) {
  if (!isPlainObject(raw)) return { reason: "not-an-object" };
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!ID_PATTERN.test(id)) return { reason: "bad-id" };
  if (!LEVELS.has(raw.level)) return { reason: "bad-level" };

  const title = readLocalizedText(raw.title, ANNOUNCEMENT_TITLE_MAX_CHARS);
  if (title.error === "too-long") return { reason: "title-too-long", id };
  if (title.error || !Object.keys(title.text).length) return { reason: "no-title", id };
  const body = readLocalizedText(raw.body, ANNOUNCEMENT_BODY_MAX_CHARS);
  if (body.error === "too-long") return { reason: "body-too-long", id };
  if (body.error || !Object.keys(body.text).length) return { reason: "no-body", id };

  const entry = { id, level: raw.level, title: title.text, body: body.text };
  const warnings = [];

  if (raw.link !== undefined && raw.link !== null) {
    const link = readLink(raw.link);
    if (link.error) return { reason: link.error, id };
    entry.link = link.link;
  }

  for (const key of ["minVersion", "maxVersion"]) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (typeof raw[key] !== "string" || !isValidMosaVersion(raw[key])) return { reason: "bad-version", id };
    entry[key] = raw[key].trim();
  }
  if (entry.minVersion && entry.maxVersion && compareVersions(entry.minVersion, entry.maxVersion) > 0) {
    warnings.push(`${id}: minVersion is above maxVersion, so it never shows`);
  }

  for (const key of ["publishedAt", "startsAt", "endsAt"]) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (parseTime(raw[key]) === null) return { reason: "bad-time", id };
    entry[key] = raw[key];
  }
  if (entry.startsAt && entry.endsAt && parseTime(entry.startsAt) >= parseTime(entry.endsAt)) {
    warnings.push(`${id}: endsAt is not after startsAt, so it never shows`);
  }

  for (const [key, known] of [["platforms", KNOWN_PLATFORMS], ["languages", KNOWN_LANGUAGES]]) {
    if (raw[key] === undefined || raw[key] === null) continue;
    const list = readStringList(raw[key]);
    if (!list) return { reason: `bad-${key}`, id };
    entry[key] = list;
    if (!list.length) warnings.push(`${id}: ${key} is empty, so it never shows`);
    for (const item of list) {
      if (!known.has(item)) warnings.push(`${id}: ${key} lists "${item}", which this app does not know`);
    }
  }

  // Ordering time: the entry's own publication time, else its start, else the
  // file's publication time.
  entry.publishedAt = entry.publishedAt || entry.startsAt || fileTime || null;
  return { entry, warnings };
}

// Read the fields of an already verified announcements document.
// Returns { publishedAt, checkIntervalMinutes, announcements, dropped, warnings }.
export function parseAnnouncementsDocument(document) {
  if (!isPlainObject(document)) throw new AnnouncementsRejectedError("not-an-object", "Announcements file must be a JSON object.");
  if (document.schema !== ANNOUNCEMENTS_SCHEMA) {
    throw new AnnouncementsRejectedError("bad-schema", "Announcements file has an unexpected schema.");
  }
  const warnings = [];
  const publishedAt = parseTime(document.publishedAt) === null ? null : document.publishedAt;
  if (!publishedAt) warnings.push("publishedAt is missing or not a valid time");

  const checkIntervalMinutes = clampCheckIntervalMinutes(document.checkIntervalMinutes);
  if (document.checkIntervalMinutes != null && checkIntervalMinutes === null) {
    warnings.push("checkIntervalMinutes is not a number and is ignored");
  } else if (checkIntervalMinutes !== null && checkIntervalMinutes !== document.checkIntervalMinutes) {
    warnings.push(`checkIntervalMinutes is limited to ${ANNOUNCEMENT_MIN_INTERVAL_MINUTES}-${ANNOUNCEMENT_MAX_INTERVAL_MINUTES}`);
  }

  const rawList = document.announcements === undefined ? [] : document.announcements;
  if (!Array.isArray(rawList)) warnings.push("announcements is not a list and is ignored");
  const list = Array.isArray(rawList) ? rawList : [];

  const announcements = [];
  const dropped = [];
  const seenIds = new Set();
  list.forEach((raw, index) => {
    if (index >= ANNOUNCEMENTS_MAX_ENTRIES) {
      dropped.push({ index, id: typeof raw?.id === "string" ? raw.id : null, reason: "over-limit" });
      return;
    }
    const result = readEntry(raw, publishedAt);
    if (result.reason) {
      dropped.push({ index, id: result.id ?? (typeof raw?.id === "string" ? raw.id : null), reason: result.reason });
      return;
    }
    if (seenIds.has(result.entry.id)) {
      dropped.push({ index, id: result.entry.id, reason: "duplicate-id" });
      return;
    }
    seenIds.add(result.entry.id);
    announcements.push(result.entry);
    warnings.push(...result.warnings);
  });
  return { publishedAt, checkIntervalMinutes, announcements, dropped, warnings };
}

// Text to verified, parsed announcements. `trusts` are the same release keys
// the update manifest is verified against. `allowUnsigned` exists only for the
// QA fixture (desktop/announcement-service.mjs); nothing else passes it.
export function parseAnnouncementsText(text, { trusts = [], allowUnsigned = false } = {}) {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > ANNOUNCEMENTS_MAX_BYTES) {
    throw new AnnouncementsRejectedError("too-large", "Announcements file is too large.");
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new AnnouncementsRejectedError("not-json", "Announcements file is not valid JSON.");
  }
  if (!isPlainObject(document)) throw new AnnouncementsRejectedError("not-an-object", "Announcements file must be a JSON object.");
  if (!allowUnsigned) {
    try {
      const trusted = releaseManifestTrustSet(...(Array.isArray(trusts) ? trusts : [trusts]));
      if (!trusted.length) throw new Error("No release key is available to verify announcements.");
      verifyReleaseManifestSignature(document, trusted);
    } catch (error) {
      throw new AnnouncementsRejectedError("bad-signature", `Announcements signature check failed: ${error?.message || error}`);
    }
  }
  return parseAnnouncementsDocument(document);
}

// The interval a file asks for, limited to the allowed range; null when the
// value is not a finite number (the caller then keeps its default).
export function clampCheckIntervalMinutes(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(Math.max(value, ANNOUNCEMENT_MIN_INTERVAL_MINUTES), ANNOUNCEMENT_MAX_INTERVAL_MINUTES);
}

function versionInRange(version, entry) {
  if (!entry.minVersion && !entry.maxVersion) return true;
  try {
    if (entry.minVersion && compareVersions(version, entry.minVersion) < 0) return false;
    if (entry.maxVersion && compareVersions(version, entry.maxVersion) > 0) return false;
    return true;
  } catch {
    // An unreadable running version cannot satisfy a version limit.
    return false;
  }
}

// Whether an entry applies to this installation, ignoring the read-state and
// the time window: version (closed range), operating system.
export function announcementAppliesTo(entry, { version, platform }) {
  if (!versionInRange(version, entry)) return false;
  if (entry.platforms && !entry.platforms.includes(platform)) return false;
  return true;
}

// The time window is [startsAt, endsAt): an entry shows from its start and
// stops at its end.
export function announcementInWindow(entry, now) {
  if (entry.startsAt && now < Date.parse(entry.startsAt)) return false;
  if (entry.endsAt && now >= Date.parse(entry.endsAt)) return false;
  return true;
}

// Entries to show right now: applicable, inside the window, not yet read.
// Alerts first, then newest first; entries of equal rank keep file order.
export function selectPendingAnnouncements(entries, { version, platform, now, seenIds = [] }) {
  const seen = new Set(seenIds);
  const picked = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => announcementAppliesTo(entry, { version, platform })
      && announcementInWindow(entry, now)
      && !seen.has(entry.id));
  picked.sort((left, right) => {
    const level = (left.entry.level === "alert" ? 0 : 1) - (right.entry.level === "alert" ? 0 : 1);
    if (level) return level;
    const leftTime = left.entry.publishedAt ? Date.parse(left.entry.publishedAt) : -Infinity;
    const rightTime = right.entry.publishedAt ? Date.parse(right.entry.publishedAt) : -Infinity;
    if (leftTime !== rightTime) return rightTime > leftTime ? 1 : -1;
    return left.index - right.index;
  });
  return picked.map(({ entry }) => entry);
}

// What the window may see. The link address stays in the main process; the
// window only learns that a link exists and what its button says.
export function announcementForRenderer(entry) {
  const view = {
    id: entry.id,
    level: entry.level,
    title: { ...entry.title },
    body: { ...entry.body },
  };
  if (entry.link) view.link = { label: { ...entry.link.label } };
  if (entry.languages) view.languages = [...entry.languages];
  if (entry.publishedAt) view.publishedAt = entry.publishedAt;
  return view;
}

// Read ids, oldest first, newest last, capped. Re-reading an id moves it last.
export function rememberAnnouncementId(ids, id) {
  return [...ids.filter((item) => item !== id), id].slice(-ANNOUNCEMENTS_SEEN_LIMIT);
}
