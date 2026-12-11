// Main-process update cadence (task 231, reworked for near-real-time reminders).
// The renderer does not auto-check: this module checks the release manifest
// shortly after startup and then about every 15 minutes, reads the signed
// announcements file in the same round, downloads a newer release into the
// existing staging root in the background, and announces a verified staged
// package to the renderer so a persistent restart-to-update affordance can be
// shown. Everything Electron-specific (timers, the clock, the power monitor,
// the online check) is injected, so the cadence logic is unit-testable in
// isolation.
//
// Cadence rules:
//   - first check 2 minutes after start; then every interval +/- 10% jitter;
//   - a catch-up round (wake, unlock, back online) waits a random 5-30 s and is
//     skipped when the last round began less than 2 minutes ago; the regular
//     timer restarts from every round that runs;
//   - after a network failure, `isOnline()` is watched locally every 30 s and
//     the offline-to-online change triggers a catch-up;
//   - HTTP 429 / 5xx doubles the next interval (cap 4 h, Retry-After honoured),
//     one clean round restores it; 404 and network failures never double it;
//   - the announcements file may lengthen the interval (15-360 minutes);
//   - one round at a time; nothing runs while an install is in progress.

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { clampCheckIntervalMinutes } from "./announcements.mjs";
import { getUpdateReadyNotificationText } from "./notification-i18n.mjs";
import { classifyUpdateFeedError } from "./update-conditional.mjs";
import { canInstallUpdateInApp } from "./update-service.mjs";

export const UPDATE_FIRST_CHECK_DELAY_MS = 2 * 60 * 1000;
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const UPDATE_CHECK_JITTER_RATIO = 0.1;
export const UPDATE_CATCH_UP_MIN_DELAY_MS = 5 * 1000;
export const UPDATE_CATCH_UP_MAX_DELAY_MS = 30 * 1000;
export const UPDATE_CATCH_UP_MIN_GAP_MS = 2 * 60 * 1000;
export const UPDATE_ONLINE_POLL_MS = 30 * 1000;
export const UPDATE_BACKOFF_CAP_MS = 4 * 60 * 60 * 1000;

// One gate for every reason a build must never check for or download updates:
// unpackaged dev runs, QA isolation runs, builds without the release public
// key, platforms without an in-app updater, and a macOS install location that
// must not be replaced in place.
export function backgroundUpdateGatesPass({
  isPackaged,
  qaRun,
  releaseManifestTrust,
  platform,
  installLocation,
} = {}) {
  if (!isPackaged || qaRun) return false;
  if (!canInstallUpdateInApp(releaseManifestTrust)) return false;
  if (platform === "darwin") {
    if (!installLocation?.installAppPath || installLocation.supported !== true) return false;
  } else if (platform !== "win32") {
    return false;
  }
  return true;
}

// The wider gate for reading announcements: the same as above except where the
// app is installed. A copy that cannot update itself in place (outside
// Applications, or a Gatekeeper-translocated one) still needs to hear that a
// new version exists, so it still reads announcements.
export function announcementGatesPass({ isPackaged, qaRun, releaseManifestTrust } = {}) {
  if (!isPackaged || qaRun) return false;
  return canInstallUpdateInApp(releaseManifestTrust);
}

// The system notification for a verified staged package. 任务 367
// （NOTIF-03a/03b）：中英文搬进 notification-i18n.mjs 统一维护（版本号带 v、
// 正文不带句号），这里只保留原有的函数签名给调度器和测试用。
export function updateReadyNotificationCopy(version, language = "zh") {
  return getUpdateReadyNotificationText(version, language);
}

const MAX_NOTIFIED_VERSIONS = 20;

export function createUpdateScheduler({
  gatesPass,
  // Announcements are read only when both are given; without them the
  // scheduler behaves as an update-only one.
  announcementGatesPass: announcementsGate = () => false,
  checkAnnouncements = null,
  checkForUpdate,
  artifactForPlatform,
  downloadUpdate,
  isInstallInProgress = () => false,
  // A version whose installs failed twice is not downloaded or announced again;
  // the failure dialog points the user to the download page instead.
  isVersionBlocked = () => false,
  onUpdateReady,
  showReadyNotification,
  stagingRoot,
  notifiedVersionsPath,
  firstCheckDelayMs = UPDATE_FIRST_CHECK_DELAY_MS,
  checkIntervalMs = UPDATE_CHECK_INTERVAL_MS,
  jitterRatio = UPDATE_CHECK_JITTER_RATIO,
  catchUpMinGapMs = UPDATE_CATCH_UP_MIN_GAP_MS,
  onlinePollMs = UPDATE_ONLINE_POLL_MS,
  // () => boolean, a local check that sends no request (net.isOnline()).
  isOnline = null,
  random = Math.random,
  now = Date.now,
  timer = { setTimeout, clearTimeout },
} = {}) {
  let stopped = true;
  let checkTimer = null;
  let catchUpTimer = null;
  let onlineTimer = null;
  let onlineWatch = null;
  let cycleInFlight = false;
  let downloadAbort = null;
  let readyUpdate = null;
  let lastRoundStartedAt = -Infinity;
  // The interval the announcements file asked for (milliseconds), and the
  // doubled interval after the server asked us to slow down; null when unset.
  let remoteIntervalMs = null;
  let backoffMs = null;

  function readyPayload() {
    if (!readyUpdate || isVersionBlocked(readyUpdate.version)) return null;
    return { version: readyUpdate.version, notes: readyUpdate.notes };
  }

  async function loadNotifiedVersions() {
    try {
      const parsed = JSON.parse(await readFile(notifiedVersionsPath, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((entry) => typeof entry === "string" && entry.trim()).map((entry) => entry.trim());
    } catch {
      return [];
    }
  }

  // A staged package means any release ZIP under the updater staging root; the
  // per-artifact size and SHA-256 decision happens inside downloadUpdate
  // against the freshly fetched manifest.
  async function hasStagedPackage() {
    try {
      const versionDirs = await readdir(stagingRoot, { withFileTypes: true });
      for (const entry of versionDirs) {
        if (!entry.isDirectory()) continue;
        const files = await readdir(join(stagingRoot, entry.name)).catch(() => []);
        if (files.some((name) => name.toLowerCase().endsWith(".zip"))) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function baseIntervalMs() {
    return Math.max(checkIntervalMs, remoteIntervalMs ?? 0);
  }

  function jittered(ms) {
    const spread = (random() * 2 - 1) * jitterRatio;
    return Math.max(1, Math.round(ms * (1 + spread)));
  }

  function nextDelayMs() {
    const base = baseIntervalMs();
    const delay = jittered(Math.max(base, backoffMs ?? 0));
    // The 4-hour ceiling holds after jitter too, unless the file itself asked
    // for a longer plain interval.
    if (backoffMs !== null && base <= UPDATE_BACKOFF_CAP_MS) return Math.min(delay, UPDATE_BACKOFF_CAP_MS);
    return delay;
  }

  // True while the last round began less than the minimum gap ago. A clock set
  // back (a negative elapsed time) is not "recent": the throttle must never
  // outlast the wall clock being wrong.
  function insideCatchUpGap() {
    const elapsed = now() - lastRoundStartedAt;
    return elapsed >= 0 && elapsed < catchUpMinGapMs;
  }

  function anyGatePasses() {
    return Boolean(gatesPass()) || (checkAnnouncements !== null && Boolean(announcementsGate()));
  }

  function safeIsOnline() {
    try {
      return Boolean(isOnline());
    } catch {
      return true;
    }
  }

  function stopOnlineWatch() {
    onlineWatch = null;
    if (onlineTimer) {
      timer.clearTimeout(onlineTimer);
      onlineTimer = null;
    }
  }

  function scheduleOnlinePoll() {
    onlineTimer = timer.setTimeout(pollOnline, onlinePollMs);
    onlineTimer.unref?.();
  }

  // Offline-to-online is the only change that earns a catch-up: a failure that
  // happened while the system already reported itself online (DNS trouble, a
  // blocked host) must not turn into a retry every few minutes.
  function pollOnline() {
    onlineTimer = null;
    if (stopped || !onlineWatch) return;
    if (!safeIsOnline()) {
      onlineWatch.sawOffline = true;
      scheduleOnlinePoll();
      return;
    }
    if (onlineWatch.sawOffline && !cycleInFlight && !insideCatchUpGap()) {
      stopOnlineWatch();
      scheduleCatchUp();
      return;
    }
    scheduleOnlinePoll();
  }

  function startOnlineWatch() {
    if (typeof isOnline !== "function" || stopped) return;
    const offline = !safeIsOnline();
    if (onlineWatch) {
      if (offline) onlineWatch.sawOffline = true;
      return;
    }
    onlineWatch = { sawOffline: offline };
    scheduleOnlinePoll();
  }

  function scheduleCatchUp() {
    if (catchUpTimer) return;
    const span = UPDATE_CATCH_UP_MAX_DELAY_MS - UPDATE_CATCH_UP_MIN_DELAY_MS;
    const delay = UPDATE_CATCH_UP_MIN_DELAY_MS + Math.floor(random() * (span + 1));
    catchUpTimer = timer.setTimeout(() => {
      catchUpTimer = null;
      if (stopped || insideCatchUpGap()) return undefined;
      // runRound never rejects; returning it lets a test clock wait for the round.
      return runRound("event");
    }, delay);
    catchUpTimer.unref?.();
  }

  // Doubling, Retry-After and recovery. Called once per round with what went
  // wrong in it. A server that answered without asking us to slow down (even
  // with a 404 or a file that failed its signature) is not overloaded, so only
  // a round with no answer at all leaves the interval as it was.
  function settleBackoff(failures) {
    if (failures.throttled) {
      const base = baseIntervalMs();
      const doubled = Math.max(base, backoffMs ?? base) * 2;
      backoffMs = Math.max(base, Math.min(Math.max(doubled, failures.retryAfterMs), UPDATE_BACKOFF_CAP_MS));
    } else if (!failures.network) {
      backoffMs = null;
    }
  }

  async function announceReady(release) {
    const payload = { version: release.latestVersion, notes: release.notes };
    readyUpdate = payload;
    onUpdateReady(readyPayload());
    const notified = await loadNotifiedVersions();
    if (!notified.includes(payload.version)) {
      try {
        const versions = [...notified, payload.version].slice(-MAX_NOTIFIED_VERSIONS);
        await mkdir(dirname(notifiedVersionsPath), { recursive: true });
        await writeFile(notifiedVersionsPath, JSON.stringify(versions), "utf8");
        showReadyNotification(payload);
      } catch {
        // The announcement waits for a cycle that can persist its marker, so
        // one version is never announced to the user twice.
      }
    }
  }

  // trigger "timer": the regular chain; "event": a catch-up; "startup": the
  // immediate check for a package a previous launch staged (start() schedules
  // what follows).
  async function runRound(trigger) {
    if (stopped || cycleInFlight) return;
    let skip = true;
    try {
      skip = !anyGatePasses() || isInstallInProgress();
    } catch {
      // A gate that cannot be evaluated counts as closed.
    }
    if (skip) {
      // A round that does not run leaves an event-driven caller's timer alone,
      // but the regular chain must never end.
      if (trigger === "timer") scheduleNext(nextDelayMs());
      return;
    }
    cycleInFlight = true;
    lastRoundStartedAt = now();
    downloadAbort = new AbortController();
    const failures = { throttled: false, retryAfterMs: 0, network: false };
    const noteFailure = (error) => {
      const kind = classifyUpdateFeedError(error);
      if (kind.kind === "throttle") {
        failures.throttled = true;
        failures.retryAfterMs = Math.max(failures.retryAfterMs, kind.retryAfterMs ?? 0);
      } else if (kind.kind === "network") {
        failures.network = true;
      }
    };
    try {
      const updateGate = Boolean(gatesPass());
      const announcementGate = checkAnnouncements !== null && Boolean(announcementsGate());
      let release = null;
      if (updateGate) {
        try {
          release = await checkForUpdate();
        } catch (error) {
          // Manifest fetch failures stay silent; the next round retries.
          noteFailure(error);
        }
      }
      // The announcements file comes before any download so a long download
      // never delays it; a server that just asked us to slow down is not asked
      // a second question in the same round.
      if (announcementGate && !stopped && !failures.throttled) {
        try {
          const result = await checkAnnouncements();
          const minutes = clampCheckIntervalMinutes(result?.checkIntervalMinutes);
          remoteIntervalMs = minutes === null ? null : minutes * 60 * 1000;
        } catch (error) {
          // A file that cannot be read or verified leaves the interval the
          // last good file asked for in force.
          noteFailure(error);
        }
      }
      if (updateGate && !stopped && release?.updateAvailable
        && !isVersionBlocked(release.latestVersion) && artifactForPlatform(release)) {
        try {
          await downloadUpdate(release, { signal: downloadAbort.signal });
          if (!stopped) await announceReady(release);
        } catch {
          // A failed background download stays silent: the next scheduled
          // cycle retries, and the renderer is never told about the attempt.
        }
      }
      settleBackoff(failures);
      if (failures.network) startOnlineWatch();
      else stopOnlineWatch();
    } catch {
      // Nothing a round does may surface to the user or crash a timer.
    } finally {
      cycleInFlight = false;
      downloadAbort = null;
      if (!stopped && trigger !== "startup") scheduleNext(nextDelayMs());
    }
  }

  function scheduleNext(delayMs) {
    if (stopped) return;
    if (checkTimer) timer.clearTimeout(checkTimer);
    checkTimer = timer.setTimeout(async () => {
      checkTimer = null;
      await runRound("timer");
    }, delayMs);
    checkTimer.unref?.();
  }

  return {
    start() {
      if (!stopped) return Promise.resolve();
      if (!gatesPass() && !(checkAnnouncements !== null && announcementsGate())) return Promise.resolve();
      stopped = false;
      // A package staged by a previous launch is announced immediately: read
      // the manifest once and let downloadUpdate validate the local file,
      // without waiting for the first timed check.
      return hasStagedPackage().then(async (staged) => {
        if (stopped) return;
        if (staged && gatesPass()) await runRound("startup");
        scheduleNext(firstCheckDelayMs);
      });
    },
    stop() {
      stopped = true;
      for (const handle of [checkTimer, catchUpTimer, onlineTimer]) {
        if (handle) timer.clearTimeout(handle);
      }
      checkTimer = null;
      catchUpTimer = null;
      onlineTimer = null;
      onlineWatch = null;
      downloadAbort?.abort(new Error("Update scheduler stopped."));
      downloadAbort = null;
    },
    // A system event (wake from sleep, screen unlock) asks for a round soon:
    // after a random 5-30 s so the network can come up, and not at all when a
    // round began less than 2 minutes ago. The regular timer restarts from the
    // round this triggers. Returns whether a catch-up is now pending.
    requestCatchUp() {
      if (stopped || !anyGatePasses()) return false;
      if (catchUpTimer) return true;
      if (insideCatchUpGap()) return false;
      scheduleCatchUp();
      return true;
    },
    // A manual install owns the staging root: abort a background download in
    // flight so the two never write the same directory. The next scheduled
    // cycle runs again (it skips while the install is in progress).
    cancelDownload() {
      downloadAbort?.abort(new Error("Update download taken over by a manual install."));
    },
    readyPayload,
  };
}
