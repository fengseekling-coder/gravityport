// Main-process owner of remote announcements: reads the signed file on the
// update cadence (see update-scheduler.mjs), keeps what it last accepted,
// answers the window with the entries that apply right now, and records which
// ones the user has read. Everything Electron-specific (the network, the link
// opener, the window broadcast) is injected, so it runs under plain Node tests.
//
// The request sends nothing that identifies the installation and the app never
// reports whether an announcement was seen or clicked.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
  ANNOUNCEMENTS_MAX_BYTES,
  ANNOUNCEMENTS_SEEN_LIMIT,
  announcementAppliesTo,
  announcementForRenderer,
  parseAnnouncementsText,
  rememberAnnouncementId,
  selectPendingAnnouncements,
} from "./announcements.mjs";
import { UpdateFeedHttpError, fetchTextConditionally } from "./update-conditional.mjs";
import { updateChannelForDistribution } from "./update-service.mjs";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ACTIONS = new Set(["dismissed", "link"]);

// The address the system browser is handed: https, no embedded credentials.
// The parser already enforces this on every entry; the check is repeated here
// so the opener never depends on it.
function httpsHref(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

// The QA-only fixture: an unsigned announcements file named by
// MOSA_QA_ANNOUNCEMENTS_FIXTURE, honoured only when this is a QA run. A normal
// run never reads the variable's file, whatever the environment holds.
export function readQaAnnouncementsFixture({ env = process.env, qaRun = false, readFile: readText = readFileSync, warn = () => {} } = {}) {
  if (!qaRun) return null;
  const path = String(env?.MOSA_QA_ANNOUNCEMENTS_FIXTURE || "").trim();
  if (!path) return null;
  if (!isAbsolute(path)) {
    warn("[MOSA] ignoring MOSA_QA_ANNOUNCEMENTS_FIXTURE: the path must be absolute");
    return null;
  }
  try {
    return readText(path, "utf8");
  } catch (error) {
    warn(`[MOSA] could not read the announcements fixture: ${error?.message || error}`);
    return null;
  }
}

export function createAnnouncementService({
  getCurrentVersion,
  getDistribution = () => null,
  platform = process.platform,
  getTrusts,
  fetchImpl,
  conditional = null,
  seenPath,
  now = Date.now,
  // (href) => Promise; hands the address to the operating system's browser.
  // The announcement is signed, so its own link opens at once: no allowlist
  // and no confirmation dialog. Only https, only the entry's own link.
  openExternal,
  // (list) => void; broadcasts "announcements:changed" to the window.
  onChanged = () => {},
  timeoutMs = 8_000,
  warn = (line) => console.warn(line),
} = {}) {
  let entries = [];
  let fixtureMode = false;
  let seenIds = null;
  let seenWrite = Promise.resolve();
  let publishedKey = JSON.stringify([]);
  let lastDroppedKey = "";

  async function ensureSeen() {
    if (seenIds) return seenIds;
    try {
      const parsed = JSON.parse(await readFile(seenPath, "utf8"));
      seenIds = Array.isArray(parsed)
        ? parsed.filter((item) => typeof item === "string" && ID_PATTERN.test(item)).slice(-ANNOUNCEMENTS_SEEN_LIMIT)
        : [];
    } catch {
      seenIds = [];
    }
    return seenIds;
  }

  function persistSeen() {
    const snapshot = JSON.stringify(seenIds);
    seenWrite = seenWrite.then(async () => {
      try {
        await mkdir(dirname(seenPath), { recursive: true });
        const temporary = `${seenPath}.${process.pid}.tmp`;
        await writeFile(temporary, snapshot, "utf8");
        await rename(temporary, seenPath);
      } catch (error) {
        // The entry stays hidden for this session; it may show again after a
        // restart, which is better than failing the dismissal.
        warn(`[MOSA] could not save announcement read state: ${error?.message || error}`);
      }
    });
    return seenWrite;
  }

  function pendingEntries() {
    return selectPendingAnnouncements(entries, {
      version: getCurrentVersion(),
      platform,
      now: now(),
      seenIds: seenIds || [],
    });
  }

  function pendingForRenderer() {
    return pendingEntries().map(announcementForRenderer);
  }

  // Tell the window only when what it should show actually changed.
  function publishIfChanged() {
    const list = pendingForRenderer();
    const key = JSON.stringify(list);
    if (key === publishedKey) return;
    publishedKey = key;
    try {
      onChanged(list);
    } catch (error) {
      warn(`[MOSA] announcement broadcast failed: ${error?.message || error}`);
    }
  }

  function currentFeedUrl() {
    return updateChannelForDistribution(getDistribution()).announcementsUrl;
  }

  return {
    // Read the signed file once. Resolves { status, checkIntervalMinutes }:
    // "ok" with the interval the file asks for (null when it asks for none),
    // or "none" for a 404 (no file means no announcements and no override).
    // Failures throw typed errors (update-conditional.mjs) for the scheduler;
    // the previously accepted list stays in force.
    async refresh() {
      if (fixtureMode) return { status: "ok", checkIntervalMinutes: null };
      await ensureSeen();
      const url = currentFeedUrl();
      let parsed;
      try {
        ({ value: parsed } = await fetchTextConditionally({
          url,
          fetchImpl,
          cache: conditional,
          timeoutMs,
          maxBytes: ANNOUNCEMENTS_MAX_BYTES,
          label: "Announcements feed",
          tooLargeMessage: "Announcements file is too large.",
          parse: (text) => parseAnnouncementsText(text, { trusts: getTrusts() }),
        }));
      } catch (error) {
        if (error instanceof UpdateFeedHttpError && error.status === 404) {
          conditional?.delete(url);
          entries = [];
          publishIfChanged();
          return { status: "none", checkIntervalMinutes: null };
        }
        throw error;
      }
      // Said once per distinct set, not on every 304 re-read.
      const droppedKey = JSON.stringify(parsed.dropped);
      if (parsed.dropped.length && droppedKey !== lastDroppedKey) {
        warn(`[MOSA] ${parsed.dropped.length} announcement entr${parsed.dropped.length === 1 ? "y was" : "ies were"} ignored`);
      }
      lastDroppedKey = droppedKey;
      entries = parsed.announcements;
      publishIfChanged();
      return { status: "ok", checkIntervalMinutes: parsed.checkIntervalMinutes };
    },

    // QA only (see readQaAnnouncementsFixture): take the announcements from an
    // unsigned file and never touch the network afterwards.
    useFixture(text) {
      const parsed = parseAnnouncementsText(text, { allowUnsigned: true });
      fixtureMode = true;
      entries = parsed.announcements;
      return parsed;
    },

    async getPending() {
      await ensureSeen();
      const list = pendingForRenderer();
      publishedKey = JSON.stringify(list);
      return list;
    },

    // action "dismissed": the user closed it. action "link": the user chose its
    // link; the address comes from the entry here, never from the window, and
    // opens straight away (https only). Both record the entry as read.
    // Resolves { ok }.
    async dismiss(id, action) {
      if (typeof id !== "string" || !ID_PATTERN.test(id) || !ACTIONS.has(action)) return { ok: false };
      await ensureSeen();
      if (action === "link") {
        const entry = entries.find((item) => item.id === id);
        if (!entry?.link || !announcementAppliesTo(entry, { version: getCurrentVersion(), platform })) return { ok: false };
        const href = httpsHref(entry.link.url);
        if (!href) return { ok: false };
        try {
          await openExternal(href);
        } catch (error) {
          warn(`[MOSA] announcement link failed: ${error?.message || error}`);
          return { ok: false };
        }
      }
      seenIds = rememberAnnouncementId(seenIds, id);
      // The window already shows the result of its own action, so the next
      // broadcast compares against the list as it is after this dismissal.
      publishedKey = JSON.stringify(pendingForRenderer());
      await persistSeen();
      return { ok: true };
    },
  };
}
