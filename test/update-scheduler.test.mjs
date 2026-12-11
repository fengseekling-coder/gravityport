import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  UPDATE_BACKOFF_CAP_MS,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_FIRST_CHECK_DELAY_MS,
  UPDATE_ONLINE_POLL_MS,
  announcementGatesPass,
  backgroundUpdateGatesPass,
  createUpdateScheduler,
  updateReadyNotificationCopy,
} from "../desktop/update-scheduler.mjs";
import { UpdateFeedHttpError, UpdateFeedNetworkError } from "../desktop/update-conditional.mjs";
import { createReleaseManifestTrust } from "../lib/release-manifest-signature.mjs";
import { removeTestPath } from "./test-cleanup.mjs";

const RELEASE = Object.freeze({
  updateAvailable: true,
  latestVersion: "0.3.5",
  notes: { zh: "修复了一些问题。", en: "Fixed some issues." },
  macArtifact: { file: "MOSA-darwin-arm64-0.3.5.zip" },
  windowsArtifact: { file: "MOSA-win32-x64-0.3.5.zip" },
});

// A stand-in for the event loop: scheduled callbacks are kept in a map and
// fired explicitly, so the cadence is tested without real waiting. A fire()
// call only runs the callbacks pending at call time — timers scheduled while
// firing (the next chained tick) wait for a later fire, like a real clock.
function manualTimers() {
  const pending = new Map();
  let sequence = 0;
  return {
    setTimeout(fn, ms) {
      const id = ++sequence;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    scheduledCount() {
      return pending.size;
    },
    async fire(maxMs) {
      const due = [...pending.entries()].filter(([, entry]) => entry.ms <= maxMs);
      for (const [id, entry] of due) {
        if (!pending.has(id)) continue;
        pending.delete(id);
        await entry.fn();
      }
    },
  };
}

function baseSchedulerOverrides(timers) {
  return {
    gatesPass: () => true,
    checkForUpdate: async () => RELEASE,
    artifactForPlatform: (release) => release.macArtifact,
    downloadUpdate: async () => ({ zipPath: "/staging/zip" }),
    isInstallInProgress: () => false,
    onUpdateReady: () => {},
    showReadyNotification: () => {},
    firstCheckDelayMs: UPDATE_FIRST_CHECK_DELAY_MS,
    checkIntervalMs: UPDATE_CHECK_INTERVAL_MS,
    // Zero jitter: random() = 0.5 keeps every delay exactly on its interval.
    random: () => 0.5,
    timer: timers,
  };
}

test("background update gates refuse unpackaged, QA, untrusted and unsupported-location builds", () => {
  const trust = createReleaseManifestTrust(generateKeyPairSync("ed25519").publicKey);
  const base = { isPackaged: true, qaRun: false, releaseManifestTrust: trust, platform: "darwin", installLocation: { installAppPath: "/Applications/GravityPort.app", supported: true } };
  assert.equal(backgroundUpdateGatesPass(base), true);
  assert.equal(backgroundUpdateGatesPass({ ...base, isPackaged: false }), false);
  assert.equal(backgroundUpdateGatesPass({ ...base, qaRun: true }), false);
  assert.equal(backgroundUpdateGatesPass({ ...base, qaRun: "1" }), false);
  assert.equal(backgroundUpdateGatesPass({ ...base, releaseManifestTrust: null }), false);
  assert.equal(backgroundUpdateGatesPass({ ...base, releaseManifestTrust: "garbage" }), false);
  assert.equal(backgroundUpdateGatesPass({ ...base, installLocation: { installAppPath: null, supported: false } }), false);
  assert.equal(backgroundUpdateGatesPass({ ...base, installLocation: { installAppPath: "/Applications/GravityPort.app", supported: false } }), false);
  // Windows has no install-location gate; other gates still apply.
  assert.equal(backgroundUpdateGatesPass({ ...base, platform: "win32", installLocation: null }), true);
  assert.equal(backgroundUpdateGatesPass({ ...base, platform: "linux" }), false);
});

test("update-ready notification copy exists for both languages", () => {
  // 任务 367（NOTIF-03a/03b）：定稿文案——版本号带 v、说清是「更新」已就绪、
  // 通知正文不带句号；文字本体在 notification-i18n.mjs（getUpdateReadyNotificationText）。
  assert.deepEqual(updateReadyNotificationCopy("0.3.5", "zh"), { title: "GravityPort v0.3.5 更新已就绪", body: "重启 GravityPort 以完成更新" });
  assert.deepEqual(updateReadyNotificationCopy("0.3.5", "en"), { title: "GravityPort v0.3.5 update is ready", body: "Restart GravityPort to finish updating" });
});

test("gated builds never schedule a check or touch the manifest", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  let checks = 0;
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    gatesPass: () => false,
    checkForUpdate: async () => {
      checks += 1;
      return RELEASE;
    },
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await scheduler.start();
  await timers.fire(UPDATE_CHECK_INTERVAL_MS * 5);
  assert.equal(checks, 0);
  assert.equal(scheduler.readyPayload(), null);
});

test("first check runs after the initial delay, then on the interval; each version is announced once", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  let checks = 0;
  const ready = [];
  const notifications = [];
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    checkForUpdate: async () => {
      checks += 1;
      return RELEASE;
    },
    onUpdateReady: (payload) => ready.push(payload),
    showReadyNotification: (payload) => notifications.push(payload.version),
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await scheduler.start();
  assert.equal(checks, 0, "nothing runs before the first scheduled tick");
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS - 1);
  assert.equal(checks, 0);
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(checks, 1);
  assert.deepEqual(ready, [{ version: "0.3.5", notes: RELEASE.notes }]);
  assert.deepEqual(notifications, ["0.3.5"]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "notified.json"), "utf8")), ["0.3.5"]);

  // The interval cycle re-checks but must not announce the same version again.
  await timers.fire(UPDATE_CHECK_INTERVAL_MS);
  assert.equal(checks, 2);
  assert.equal(ready.length, 2);
  assert.deepEqual(notifications, ["0.3.5"]);

  // A newer release announces again.
  const second = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    checkForUpdate: async () => ({ ...RELEASE, latestVersion: "0.3.6" }),
    onUpdateReady: (payload) => ready.push(payload),
    showReadyNotification: (payload) => notifications.push(payload.version),
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await second.start();
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.deepEqual(notifications, ["0.3.5", "0.3.6"]);
  scheduler.stop();
  second.stop();
});

test("a package staged by a previous launch is announced immediately at startup", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  const stagingRoot = join(root, "updates", "macos");
  await mkdir(join(stagingRoot, "0.3.5"), { recursive: true });
  await writeFile(join(stagingRoot, "0.3.5", "MOSA-darwin-arm64-0.3.5.zip"), Buffer.from("staged"));
  let checks = 0;
  const ready = [];
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    checkForUpdate: async () => {
      checks += 1;
      return RELEASE;
    },
    onUpdateReady: (payload) => ready.push(payload),
    stagingRoot,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await scheduler.start();
  assert.equal(checks, 1, "startup validates the staged package without waiting for the timer");
  assert.deepEqual(ready, [{ version: "0.3.5", notes: RELEASE.notes }]);
  assert.equal(scheduler.readyPayload().version, "0.3.5");
  scheduler.stop();
});

test("a failed background download stays silent and the next cycle retries", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  let attempts = 0;
  const ready = [];
  const notifications = [];
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    downloadUpdate: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("network unavailable");
      return { zipPath: "/staging/zip" };
    },
    onUpdateReady: (payload) => ready.push(payload),
    showReadyNotification: (payload) => notifications.push(payload.version),
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await scheduler.start();
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(attempts, 1);
  assert.deepEqual(ready, [], "a failed download never reaches the renderer");
  assert.deepEqual(notifications, []);
  assert.equal(scheduler.readyPayload(), null);
  await timers.fire(UPDATE_CHECK_INTERVAL_MS);
  assert.equal(attempts, 2);
  assert.deepEqual(ready, [{ version: "0.3.5", notes: RELEASE.notes }]);
  assert.deepEqual(notifications, ["0.3.5"]);
  scheduler.stop();
});

test("a version already announced in a previous session skips the system notification but still readies", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  const notifiedPath = join(root, "notified.json");
  await writeFile(notifiedPath, JSON.stringify(["0.3.5"]), "utf8");
  const ready = [];
  const notifications = [];
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    onUpdateReady: (payload) => ready.push(payload),
    showReadyNotification: (payload) => notifications.push(payload.version),
    stagingRoot: root,
    notifiedVersionsPath: notifiedPath,
  });
  await scheduler.start();
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.deepEqual(ready, [{ version: "0.3.5", notes: RELEASE.notes }]);
  assert.deepEqual(notifications, []);
  scheduler.stop();
});

test("a manual install that owns the staging root pauses the background cycle", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  let checks = 0;
  let installing = true;
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    checkForUpdate: async () => {
      checks += 1;
      return RELEASE;
    },
    isInstallInProgress: () => installing,
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await scheduler.start();
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(checks, 0, "no cycle while an install is in progress");
  installing = false;
  await timers.fire(UPDATE_CHECK_INTERVAL_MS);
  assert.equal(checks, 1);
  scheduler.stop();
});

test("stop() cancels the pending timer and the in-flight download", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  let aborted = null;
  let checks = 0;
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    checkForUpdate: async () => {
      checks += 1;
      return RELEASE;
    },
    downloadUpdate: async (_release, { signal }) => {
      aborted = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    },
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await scheduler.start();
  const fired = timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  while (!aborted) await new Promise((resolveWait) => setTimeout(resolveWait, 0));
  scheduler.stop();
  await fired;
  assert.ok(aborted?.aborted, "the in-flight download is aborted on stop");
  assert.equal(timers.scheduledCount(), 0, "no timer survives stop()");
  assert.equal(checks, 1);
});

test("cancelDownload() aborts the in-flight background download but keeps the cadence", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  let signalSeen = null;
  let ready = 0;
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    downloadUpdate: async (_release, { signal }) => {
      signalSeen = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    },
    onUpdateReady: () => { ready += 1; },
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  t.after(() => scheduler.stop());
  await scheduler.start();
  const fired = timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  while (!signalSeen) await new Promise((resolveWait) => setTimeout(resolveWait, 0));
  scheduler.cancelDownload();
  await fired;
  assert.ok(signalSeen.aborted, "the background download is aborted");
  assert.equal(ready, 0, "an aborted download never announces update-ready");
  assert.equal(timers.scheduledCount(), 1, "the next scheduled check survives");
});

test("a version whose installs failed twice is neither downloaded nor announced, a newer one is", async (t) => {
  const timers = manualTimers();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-sched-blocked-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  let latest = "0.3.5";
  let downloads = 0;
  const ready = [];
  const scheduler = createUpdateScheduler({
    ...baseSchedulerOverrides(timers),
    isVersionBlocked: (version) => version === "0.3.5",
    checkForUpdate: async () => ({ ...RELEASE, latestVersion: latest }),
    downloadUpdate: async () => {
      downloads += 1;
      return { zipPath: "/staging/zip" };
    },
    onUpdateReady: (payload) => ready.push(payload.version),
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
  });
  await scheduler.start();
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(downloads, 0, "the blocked version is not downloaded");
  assert.deepEqual(ready, []);
  assert.equal(scheduler.readyPayload(), null);

  latest = "0.3.6";
  await timers.fire(UPDATE_FIRST_CHECK_DELAY_MS + UPDATE_CHECK_INTERVAL_MS);
  assert.equal(downloads, 1, "a newer release is handled as usual");
  assert.deepEqual(ready, ["0.3.6"]);
  scheduler.stop();
});

// ---------------------------------------------------------------------------
// Near-real-time cadence (15 minutes, jitter, catch-up, online watch, backoff,
// remote interval, split gates). These run on a virtual clock: timers and
// now() move together, so gaps, throttles and intervals are exact.
// ---------------------------------------------------------------------------

const MINUTE = 60 * 1000;

function virtualTime() {
  let current = 1_000_000;
  let sequence = 0;
  const pending = new Map();
  return {
    now: () => current,
    timer: {
      setTimeout(fn, ms) {
        const id = ++sequence;
        pending.set(id, { fn, at: current + ms, ms });
        return id;
      },
      clearTimeout(id) {
        pending.delete(id);
      },
    },
    delays: () => [...pending.values()].sort((a, b) => a.at - b.at).map((entry) => entry.ms),
    pendingCount: () => pending.size,
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, entry]) => entry.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        pending.delete(due[0]);
        current = Math.max(current, due[1].at);
        await due[1].fn();
      }
      current = target;
    },
  };
}

const NO_UPDATE = Object.freeze({ updateAvailable: false, latestVersion: "0.3.0", notes: { zh: "", en: "" } });

// A scheduler on a virtual clock that never finds an update, with every
// observable recorded. `random` defaults to the middle: no jitter, a 17.5 s catch-up delay.
async function cadenceHarness(t, overrides = {}) {
  const clock = virtualTime();
  const root = await mkdtemp(join(tmpdir(), "mosa-update-cadence-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  const log = [];
  const scheduler = createUpdateScheduler({
    gatesPass: () => true,
    checkForUpdate: async () => { log.push("update"); return NO_UPDATE; },
    artifactForPlatform: (release) => release.macArtifact,
    downloadUpdate: async () => ({ zipPath: "/staging/zip" }),
    isInstallInProgress: () => false,
    onUpdateReady: () => {},
    showReadyNotification: () => {},
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
    random: () => 0.5,
    now: clock.now,
    timer: clock.timer,
    ...overrides,
  });
  t.after(() => scheduler.stop());
  await scheduler.start();
  return { clock, scheduler, log, root };
}

const throttled = (status = 503, retryAfterMs = null) => new UpdateFeedHttpError(status, { retryAfterMs });

test("the default cadence is 15 minutes, first check after 2 minutes, each wait jittered by at most 10%", async (t) => {
  assert.equal(UPDATE_CHECK_INTERVAL_MS, 15 * MINUTE);
  for (const [random, expected] of [[() => 0, 0.9 * 15 * MINUTE], [() => 0.5, 15 * MINUTE], [() => 0.999999, 1.1 * 15 * MINUTE]]) {
    const { clock, log } = await cadenceHarness(t, { random });
    assert.deepEqual(clock.delays(), [UPDATE_FIRST_CHECK_DELAY_MS], "the first check is not jittered");
    await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
    assert.equal(log.length, 1);
    assert.ok(Math.abs(clock.delays()[0] - expected) <= 1, `${clock.delays()[0]} vs ${expected}`);
  }
  // Real randomness stays inside the band.
  const { clock } = await cadenceHarness(t, { random: Math.random });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  for (let round = 0; round < 20; round += 1) {
    const [delay] = clock.delays();
    assert.ok(delay >= 0.9 * 15 * MINUTE - 1 && delay <= 1.1 * 15 * MINUTE + 1, String(delay));
    await clock.advance(delay);
  }
});

test("wake and unlock ask for a catch-up after a random 5-30 seconds, and the regular timer restarts from it", async (t) => {
  const { clock, scheduler, log } = await cadenceHarness(t);
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(log.length, 1);

  // Six minutes later the computer wakes: a catch-up is queued, not run at once.
  await clock.advance(6 * MINUTE);
  assert.equal(scheduler.requestCatchUp(), true);
  assert.equal(scheduler.requestCatchUp(), true, "a second event while one is queued changes nothing");
  assert.equal(clock.delays().filter((ms) => ms === 17_500).length, 1, "one queued catch-up, 5 + 0.5 x 25 seconds");
  await clock.advance(17_499);
  assert.equal(log.length, 1);
  await clock.advance(1);
  assert.equal(log.length, 2);

  // The regular check was 15 minutes after the first round (9 minutes away);
  // the catch-up moved it to 15 minutes after itself.
  await clock.advance(14 * MINUTE + 59_000);
  assert.equal(log.length, 2);
  await clock.advance(1_000);
  assert.equal(log.length, 3);
});

test("the catch-up delay spans 5 to 30 seconds", async (t) => {
  for (const [random, expected] of [[() => 0, 5_000], [() => 0.999999, 30_000]]) {
    const { clock, scheduler } = await cadenceHarness(t, { random });
    await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS + 3 * MINUTE);
    scheduler.requestCatchUp();
    assert.equal(Math.min(...clock.delays()), expected);
  }
});

test("an event less than 2 minutes after a round began is skipped, measured from the round start", async (t) => {
  const { clock, scheduler, log } = await cadenceHarness(t);
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(log.length, 1);
  await clock.advance(2 * MINUTE - 1);
  assert.equal(scheduler.requestCatchUp(), false);
  assert.equal(clock.delays().length, 1, "no catch-up queued, only the regular timer");
  await clock.advance(1);
  assert.equal(scheduler.requestCatchUp(), true);

  // The throttle is checked again when the queued catch-up fires: a regular round
  // that began in between makes it redundant.
  const second = await cadenceHarness(t, { random: () => 0.999999 });
  await second.clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  await second.clock.advance(14 * MINUTE + 50_000);
  assert.equal(second.scheduler.requestCatchUp(), true);
  await second.clock.advance(60_000);
  assert.equal(second.log.length, 2, "the regular round ran, the queued catch-up stood down");
});

test("a catch-up never overlaps a round in flight", async (t) => {
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  let running = 0;
  let peak = 0;
  const { clock, scheduler, log } = await cadenceHarness(t, {
    checkForUpdate: async () => {
      log.push("update");
      running += 1;
      peak = Math.max(peak, running);
      await gate;
      running -= 1;
      return NO_UPDATE;
    },
    catchUpMinGapMs: 0,
  });
  const first = clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  while (log.length < 1) await new Promise((resolveWait) => setImmediate(resolveWait));
  scheduler.requestCatchUp();
  await clock.advance(30_000).catch(() => {});
  assert.equal(log.length, 1, "the catch-up did not start a second round");
  release();
  await first;
  assert.equal(peak, 1);
});

test("after a network failure, isOnline() is watched locally and the return to online triggers one catch-up", async (t) => {
  let online = false;
  let onlineChecks = 0;
  let failing = true;
  const { clock, log } = await cadenceHarness(t, {
    isOnline: () => { onlineChecks += 1; return online; },
    checkForUpdate: async () => {
      log.push("update");
      if (failing) throw new UpdateFeedNetworkError(new TypeError("fetch failed"));
      return NO_UPDATE;
    },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(log.length, 1);
  assert.ok(clock.delays().includes(UPDATE_ONLINE_POLL_MS), "a 30 second local watch started");

  // Still offline: it keeps watching and sends nothing.
  await clock.advance(3 * MINUTE);
  assert.equal(log.length, 1);
  assert.ok(onlineChecks >= 6);

  // Back online, more than 2 minutes after the failed round: a catch-up follows.
  failing = false;
  online = true;
  await clock.advance(UPDATE_ONLINE_POLL_MS);
  assert.equal(log.length, 1, "the catch-up waits its random delay");
  await clock.advance(30_000);
  assert.equal(log.length, 2);

  // One clean round ends the watch: nothing polls any more.
  const checksAfter = onlineChecks;
  await clock.advance(10 * MINUTE);
  assert.equal(onlineChecks, checksAfter);
  assert.equal(clock.delays().every((ms) => ms !== UPDATE_ONLINE_POLL_MS), true);
});

test("coming back online inside the 2 minute gap waits it out instead of dropping the catch-up", async (t) => {
  let online = false;
  let failing = true;
  const { clock, log } = await cadenceHarness(t, {
    isOnline: () => online,
    checkForUpdate: async () => {
      log.push("update");
      if (failing) throw new UpdateFeedNetworkError(new TypeError("fetch failed"));
      return NO_UPDATE;
    },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  online = true;
  failing = false;
  await clock.advance(60_000);
  assert.equal(log.length, 1, "the round began less than 2 minutes ago");
  await clock.advance(60_000 + UPDATE_ONLINE_POLL_MS + 30_000);
  assert.equal(log.length, 2);
});

test("a failure while the system already reports online does not turn into frequent retries", async (t) => {
  const { clock, log } = await cadenceHarness(t, {
    isOnline: () => true,
    checkForUpdate: async () => {
      log.push("update");
      throw new UpdateFeedNetworkError(new TypeError("getaddrinfo failed"));
    },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  await clock.advance(14 * MINUTE);
  assert.equal(log.length, 1, "no offline-to-online change, so only the regular timer retries");
  await clock.advance(MINUTE);
  assert.equal(log.length, 2);
});

test("429 and 5xx double the wait up to 4 hours, Retry-After raises it, one clean round restores it", async (t) => {
  let outcome = () => { throw throttled(503); };
  const { clock, log } = await cadenceHarness(t, {
    checkForUpdate: async () => { log.push("update"); return outcome(); },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  const waits = [];
  for (let round = 0; round < 6; round += 1) {
    waits.push(clock.delays()[0] / MINUTE);
    await clock.advance(clock.delays()[0]);
  }
  assert.deepEqual(waits, [30, 60, 120, 240, 240, 240]);
  assert.equal(UPDATE_BACKOFF_CAP_MS, 240 * MINUTE);

  outcome = () => NO_UPDATE;
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0], 15 * MINUTE, "back to the plain interval after one success");

  // 429 counts like 5xx; a long Retry-After wins over doubling but stops at 4 hours;
  // a short one never shortens the doubling.
  outcome = () => { throw throttled(429, 45 * MINUTE); };
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0], 45 * MINUTE);
  outcome = () => { throw throttled(503, 20 * MINUTE); };
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0], 90 * MINUTE, "doubled from 45 minutes; 20 minutes asked for less");
  outcome = () => { throw throttled(503, 10 * 60 * MINUTE); };
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0], 240 * MINUTE);
});

test("the 4 hour ceiling holds after jitter", async (t) => {
  const { clock } = await cadenceHarness(t, {
    random: () => 0.999999,
    checkForUpdate: async () => { throw throttled(500); },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  for (let round = 0; round < 8; round += 1) {
    assert.ok(clock.delays()[0] <= UPDATE_BACKOFF_CAP_MS, String(clock.delays()[0]));
    await clock.advance(clock.delays()[0]);
  }
  assert.equal(clock.delays()[0], UPDATE_BACKOFF_CAP_MS);
});

test("404, other errors and network failures never double the wait, and do not undo a backoff already in force", async (t) => {
  let outcome = () => { throw new UpdateFeedHttpError(404); };
  const { clock } = await cadenceHarness(t, { checkForUpdate: async () => outcome() });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  for (const failure of [
    () => { throw new UpdateFeedHttpError(404); },
    () => { throw new UpdateFeedHttpError(403); },
    () => { throw new Error("signature check failed"); },
  ]) {
    outcome = failure;
    assert.equal(clock.delays()[0], 15 * MINUTE);
    await clock.advance(clock.delays()[0]);
  }

  outcome = () => { throw throttled(503); };
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0], 30 * MINUTE);
  // No answer at all says nothing about the server: the longer wait stays.
  outcome = () => { throw new UpdateFeedNetworkError(new TypeError("fetch failed")); };
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0], 30 * MINUTE);
  // An answer that is not a slow-down request (a 404) shows the server is fine.
  outcome = () => { throw new UpdateFeedHttpError(404); };
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0], 15 * MINUTE);
});

test("the announcements file sets the interval within 15-360 minutes and a failed read keeps the last one", async (t) => {
  let answer = { checkIntervalMinutes: 60 };
  const { clock } = await cadenceHarness(t, {
    announcementGatesPass: () => true,
    checkAnnouncements: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  const nextWait = async () => {
    await clock.advance(clock.delays()[0]);
    return clock.delays()[0] / MINUTE;
  };
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(clock.delays()[0] / MINUTE, 60, "the first round already read the file");

  answer = { checkIntervalMinutes: 5 };
  assert.equal(await nextWait(), 15, "never faster than 15 minutes");
  answer = { checkIntervalMinutes: 100000 };
  assert.equal(await nextWait(), 360, "never slower than 6 hours");
  answer = { checkIntervalMinutes: 90 };
  assert.equal(await nextWait(), 90);

  // Unreadable file, bad signature, 5xx on the file: the last interval stays.
  for (const failure of [new Error("signature check failed"), throttled(503), new UpdateFeedNetworkError(new TypeError("offline"))]) {
    answer = failure;
    const wait = await nextWait();
    assert.ok(wait >= 90, `${wait} after ${failure.message}`);
  }
  answer = new Error("bad file");
  assert.equal(await nextWait(), 90);

  // A readable file that asks for nothing returns to the default.
  answer = { checkIntervalMinutes: null };
  assert.equal(await nextWait(), 15);
  answer = {};
  assert.equal(await nextWait(), 15);
});

test("a remote interval above 4 hours is not shortened by a backoff", async (t) => {
  let answer = { checkIntervalMinutes: 360 };
  let manifest = () => NO_UPDATE;
  const { clock } = await cadenceHarness(t, {
    announcementGatesPass: () => true,
    checkAnnouncements: async () => answer,
    checkForUpdate: async () => manifest(),
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(clock.delays()[0] / MINUTE, 360);
  manifest = () => { throw throttled(503); };
  await clock.advance(clock.delays()[0]);
  assert.equal(clock.delays()[0] / MINUTE, 360, "the plain 6 hours already exceeds the 4 hour ceiling");
});

test("the update gate and the announcement gate work apart", async (t) => {
  // Announcements only: the manifest is never read, nothing is downloaded.
  const announcementOnly = await cadenceHarness(t, {
    gatesPass: () => false,
    announcementGatesPass: () => true,
    checkAnnouncements: async () => { announcementOnly.log.push("announcements"); return {}; },
    downloadUpdate: async () => { announcementOnly.log.push("download"); },
  });
  await announcementOnly.clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  await announcementOnly.clock.advance(15 * MINUTE);
  assert.deepEqual(announcementOnly.log, ["announcements", "announcements"]);
  assert.equal(announcementOnly.scheduler.readyPayload(), null);

  // Updates only: announcements are not read although a checker exists.
  const updatesOnly = await cadenceHarness(t, {
    announcementGatesPass: () => false,
    checkAnnouncements: async () => { updatesOnly.log.push("announcements"); return {}; },
  });
  await updatesOnly.clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.deepEqual(updatesOnly.log, ["update"]);

  // Neither passes: the scheduler never starts, with or without a checker.
  const closed = await cadenceHarness(t, {
    gatesPass: () => false,
    announcementGatesPass: () => false,
    checkAnnouncements: async () => { closed.log.push("announcements"); return {}; },
  });
  assert.equal(closed.clock.pendingCount(), 0);
  assert.equal(closed.scheduler.requestCatchUp(), false);

  // The gates are read live every round: closing one mid-run takes effect.
  let announcementsOpen = true;
  const live = await cadenceHarness(t, {
    announcementGatesPass: () => announcementsOpen,
    checkAnnouncements: async () => { live.log.push("announcements"); return {}; },
  });
  await live.clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  announcementsOpen = false;
  await live.clock.advance(15 * MINUTE);
  assert.deepEqual(live.log, ["update", "announcements", "update"]);
});

test("a package staged earlier is announced at startup only when the update gate is open", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-update-staged-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  await mkdir(join(root, "0.3.5"), { recursive: true });
  await writeFile(join(root, "0.3.5", "MOSA-darwin-arm64-0.3.5.zip"), Buffer.from("staged"));
  let updateGate = false;
  const log = [];
  const clock = virtualTime();
  const scheduler = createUpdateScheduler({
    gatesPass: () => updateGate,
    announcementGatesPass: () => true,
    checkAnnouncements: async () => { log.push("announcements"); return {}; },
    checkForUpdate: async () => { log.push("update"); return NO_UPDATE; },
    artifactForPlatform: () => null,
    downloadUpdate: async () => {},
    onUpdateReady: () => {},
    showReadyNotification: () => {},
    stagingRoot: root,
    notifiedVersionsPath: join(root, "notified.json"),
    random: () => 0.5,
    now: clock.now,
    timer: clock.timer,
  });
  t.after(() => scheduler.stop());
  await scheduler.start();
  assert.deepEqual(log, [], "the announcement-only scheduler waits for its first timed check");
  assert.deepEqual(clock.delays(), [UPDATE_FIRST_CHECK_DELAY_MS]);
  scheduler.stop();

  updateGate = true;
  await scheduler.start();
  assert.deepEqual(log, ["update", "announcements"], "startup validates the staged package right away");
  assert.deepEqual(clock.delays().at(-1), UPDATE_FIRST_CHECK_DELAY_MS, "the first timed check still follows after 2 minutes");
});

test("an install in progress skips the whole round, both files, and the chain goes on", async (t) => {
  let installing = true;
  const { clock, scheduler, log } = await cadenceHarness(t, {
    isInstallInProgress: () => installing,
    announcementGatesPass: () => true,
    checkAnnouncements: async () => { log.push("announcements"); return {}; },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.deepEqual(log, []);
  assert.equal(scheduler.requestCatchUp(), true, "a catch-up may be queued");
  await clock.advance(30_000);
  assert.deepEqual(log, [], "but it does not run during an install");
  installing = false;
  await clock.advance(15 * MINUTE);
  assert.deepEqual(log, ["update", "announcements"]);
});

test("each round reads the manifest, then the announcements, then downloads; a slow-down answer spares the second request", async (t) => {
  const order = [];
  const availability = { ...NO_UPDATE, updateAvailable: true, latestVersion: "0.3.9", macArtifact: { file: "MOSA-darwin-arm64-0.3.9.zip" } };
  let manifest = async () => availability;
  const { clock, scheduler } = await cadenceHarness(t, {
    announcementGatesPass: () => true,
    checkForUpdate: async () => { order.push("manifest"); return manifest(); },
    checkAnnouncements: async () => { order.push("announcements"); return {}; },
    downloadUpdate: async () => { order.push("download"); return {}; },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.deepEqual(order, ["manifest", "announcements", "download"]);
  assert.equal(scheduler.readyPayload().version, "0.3.9");

  order.length = 0;
  manifest = async () => { throw throttled(429); };
  await clock.advance(clock.delays()[0]);
  assert.deepEqual(order, ["manifest"], "the server asked us to slow down; the announcements wait");
});

test("a failed announcements read leaves the update flow alone", async (t) => {
  const { clock, scheduler, log } = await cadenceHarness(t, {
    announcementGatesPass: () => true,
    checkAnnouncements: async () => { throw new Error("signature check failed"); },
    checkForUpdate: async () => ({ ...NO_UPDATE, updateAvailable: true, latestVersion: "0.3.9", macArtifact: { file: "x.zip" } }),
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(scheduler.readyPayload().version, "0.3.9");
  assert.equal(log.length, 0);
});

test("stop() clears the regular timer, a queued catch-up and the online watch", async (t) => {
  const { clock, scheduler } = await cadenceHarness(t, {
    isOnline: () => false,
    checkForUpdate: async () => { throw new UpdateFeedNetworkError(new TypeError("fetch failed")); },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS + 3 * MINUTE);
  scheduler.requestCatchUp();
  assert.ok(clock.pendingCount() >= 2);
  scheduler.stop();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(scheduler.requestCatchUp(), false);
});

test("the announcement gate needs a packaged, non-QA build with the release key, but not a supported install location", () => {
  const trust = createReleaseManifestTrust(generateKeyPairSync("ed25519").publicKey);
  const base = { isPackaged: true, qaRun: false, releaseManifestTrust: trust };
  assert.equal(announcementGatesPass(base), true);
  assert.equal(announcementGatesPass({ ...base, isPackaged: false }), false);
  assert.equal(announcementGatesPass({ ...base, qaRun: "1" }), false);
  assert.equal(announcementGatesPass({ ...base, releaseManifestTrust: null }), false);
  assert.equal(announcementGatesPass({ ...base, releaseManifestTrust: "garbage" }), false);
  assert.equal(announcementGatesPass({}), false);
  // The update gate refuses an unsupported macOS install location; the announcement gate does not care.
  const darwin = { ...base, platform: "darwin", installLocation: { installAppPath: "/Volumes/Downloads/GravityPort.app", supported: false } };
  assert.equal(backgroundUpdateGatesPass(darwin), false);
  assert.equal(announcementGatesPass(darwin), true);
});

test("a clean regular round ends the online watch even if the system never reported coming back", async (t) => {
  let failing = true;
  let onlineChecks = 0;
  const { clock, log } = await cadenceHarness(t, {
    isOnline: () => { onlineChecks += 1; return false; },
    checkForUpdate: async () => {
      log.push("update");
      if (failing) throw new UpdateFeedNetworkError(new TypeError("fetch failed"));
      return NO_UPDATE;
    },
  });
  await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.ok(clock.delays().includes(UPDATE_ONLINE_POLL_MS));
  failing = false;
  // The regular timer (15 minutes) fires before any offline-to-online change.
  await clock.advance(15 * MINUTE);
  assert.equal(log.length, 2);
  assert.equal(clock.delays().includes(UPDATE_ONLINE_POLL_MS), false, "the watch ended with the clean round");
  const checks = onlineChecks;
  await clock.advance(5 * MINUTE);
  assert.equal(onlineChecks, checks);
});

test("a clock set back never leaves the catch-up throttle stuck", async (t) => {
  let offset = 0;
  const holder = {};
  const harness = await cadenceHarness(t, { now: () => (holder.clock?.now() ?? 0) + offset });
  holder.clock = harness.clock;
  await harness.clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  assert.equal(harness.log.length, 1);
  assert.equal(harness.scheduler.requestCatchUp(), false, "inside the gap, as usual");
  offset = -3 * 60 * MINUTE;
  assert.equal(harness.scheduler.requestCatchUp(), true, "the round's recorded start now lies in the future");
});

// --- staged package re-verification and download retry waits --------------------

const releaseWith = (version = "0.3.5", sha256 = "a".repeat(64)) => ({
  updateAvailable: true,
  latestVersion: version,
  notes: { zh: `版本 ${version}`, en: `Version ${version}` },
  macArtifact: { file: `GravityPort-darwin-arm64-${version}.zip`, size: 1000, sha256 },
});

// A scheduler that always finds `state.release`, downloads into an in-memory
// "disk" and records every download, ready signal and system notification.
// With settle: false the first check is left for the test to drive.
async function stagedHarness(t, { download, settle = true, ...overrides } = {}) {
  const state = {
    release: releaseWith(),
    files: new Map(),
    downloads: [],
    ready: [],
    notifications: [],
    stats: 0,
    manifestChecks: 0,
  };
  const clock = virtualTime();
  const harness = await cadenceHarness(t, {
    now: clock.now,
    timer: clock.timer,
    checkForUpdate: async () => { state.manifestChecks += 1; return state.release; },
    downloadUpdate: async (release, { signal }) => {
      state.downloads.push({ version: release.latestVersion, at: clock.now() });
      if (download) await download({ release, signal, state, clock });
      const zipPath = `/staging/${release.latestVersion}/package.zip`;
      state.files.set(zipPath, { size: release.macArtifact.size, mtimeMs: clock.now() });
      return { zipPath };
    },
    statStaged: async (path) => {
      state.stats += 1;
      const file = state.files.get(path);
      if (!file) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return { ...file, isFile: () => true };
    },
    onUpdateReady: (payload) => state.ready.push(payload),
    showReadyNotification: (payload) => state.notifications.push(payload.version),
    ...overrides,
  });
  if (settle) await clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  return { ...harness, clock, state };
}

const rounds = async (clock, count) => {
  for (let index = 0; index < count; index += 1) await clock.advance(15 * MINUTE);
};

test("a staged package verified once is not downloaded or announced again while it stays the same", async (t) => {
  const { clock, state, scheduler } = await stagedHarness(t);
  assert.equal(state.downloads.length, 1);
  assert.deepEqual(state.ready, [{ version: "0.3.5", notes: state.release.notes }]);
  assert.deepEqual(state.notifications, ["0.3.5"]);

  await rounds(clock, 8);
  assert.equal(state.manifestChecks, 9, "the manifest is still read every round");
  assert.equal(state.downloads.length, 1, "no second read of the package");
  assert.equal(state.ready.length, 1, "readyUpdate is not announced again");
  assert.deepEqual(state.notifications, ["0.3.5"]);
  assert.deepEqual(scheduler.readyPayload(), { version: "0.3.5", notes: state.release.notes });
  assert.ok(state.stats >= 8, "each round only looks at the file's size and modification time");
});

test("a staged package that changed, vanished or is named differently goes through the full download check again", async (t) => {
  const zip = "/staging/0.3.5/package.zip";
  const cases = {
    "modification time moved": (state, clock) => state.files.set(zip, { size: 1000, mtimeMs: clock.now() + 1 }),
    "size changed": (state) => state.files.set(zip, { size: 999, mtimeMs: state.files.get(zip).mtimeMs }),
    "file removed": (state) => state.files.delete(zip),
    "manifest digest changed": (state) => { state.release = releaseWith("0.3.5", "b".repeat(64)); },
    "manifest size changed": (state) => { state.release = { ...state.release, macArtifact: { ...state.release.macArtifact, size: 1001 } }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const { clock, state } = await stagedHarness(t);
    await rounds(clock, 2);
    assert.equal(state.downloads.length, 1, `${name}: still verified before the change`);
    change(state, clock);
    await rounds(clock, 1);
    assert.equal(state.downloads.length, 2, `${name}: checked in full again`);
    await rounds(clock, 3);
    assert.equal(state.downloads.length, 2, `${name}: and trusted again afterwards`);
    assert.deepEqual(state.notifications, ["0.3.5"], `${name}: the system notification is still sent once`);
  }
});

test("a newer version is downloaded and announced once, and then left alone like the one before", async (t) => {
  const { clock, state } = await stagedHarness(t);
  await rounds(clock, 2);
  state.release = releaseWith("0.3.6", "c".repeat(64));
  await rounds(clock, 1);
  assert.deepEqual(state.downloads.map((entry) => entry.version), ["0.3.5", "0.3.6"]);
  await rounds(clock, 4);
  assert.equal(state.downloads.length, 2);
  assert.deepEqual(state.notifications, ["0.3.5", "0.3.6"]);
  assert.equal(state.ready.at(-1).version, "0.3.6");
});

test("a download that leaves no checkable file keeps being checked in full, as before", async (t) => {
  let calls = 0;
  const { clock } = await stagedHarness(t, {
    downloadUpdate: async () => { calls += 1; return {}; },
  });
  await rounds(clock, 3);
  assert.equal(calls, 4, "no path to look at: every round verifies");

  const unreadable = await stagedHarness(t, { statStaged: async () => { throw new Error("denied"); } });
  await rounds(unreadable.clock, 3);
  assert.equal(unreadable.state.downloads.length, 4);

  const undigested = await stagedHarness(t, { settle: false });
  undigested.state.release = { ...undigested.state.release, macArtifact: { file: "x.zip", size: 1000 } };
  await undigested.clock.advance(UPDATE_FIRST_CHECK_DELAY_MS);
  await rounds(undigested.clock, 3);
  assert.equal(undigested.state.downloads.length, 4, "a release without a digest is never trusted from memory");
});

test("a package staged by an earlier launch is verified once at startup and not again at the first timed check", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-update-startup-"));
  t.after(() => removeTestPath(root, { recursive: true, force: true }));
  const stagingRoot = join(root, "staging");
  await mkdir(join(stagingRoot, "0.3.5"), { recursive: true });
  await writeFile(join(stagingRoot, "0.3.5", "GravityPort-darwin-arm64-0.3.5.zip"), Buffer.from("staged"));
  const { clock, state } = await stagedHarness(t, { stagingRoot });
  assert.equal(state.downloads.length, 1, "startup and the first check share one verification");
  await rounds(clock, 3);
  assert.equal(state.downloads.length, 1);
  assert.equal(state.ready.length, 1);
});

const minutesBetween = (entries) => entries.slice(1).map((entry, index) => (entry.at - entries[index].at) / MINUTE);

test("a failed background download is retried after 15 minutes, then 30, 60, 120 and 240; the checks keep their pace", async (t) => {
  const { clock, state } = await stagedHarness(t, { download: () => { throw new Error("connection reset"); } });
  await clock.advance(16 * 60 * MINUTE);
  assert.deepEqual(minutesBetween(state.downloads), [15, 30, 60, 120, 240, 240, 240]);
  assert.equal(state.manifestChecks, 1 + Math.floor(16 * 60 / 15), "the manifest is read every 15 minutes regardless");
  assert.deepEqual(state.ready, []);
  assert.equal(UPDATE_BACKOFF_CAP_MS, 240 * MINUTE);
});

test("a new version or a new digest starts the retry waits over", async (t) => {
  const { clock, state } = await stagedHarness(t, { download: () => { throw new Error("connection reset"); } });
  await clock.advance(105 * MINUTE);
  assert.deepEqual(minutesBetween(state.downloads), [15, 30, 60], "three failures, the next wait is 120");

  // A new version is tried at the very next round, not after the old wait.
  state.release = releaseWith("0.3.6", "c".repeat(64));
  const before = state.downloads.length;
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, before + 1);
  assert.equal(state.downloads.at(-1).version, "0.3.6");
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, before + 2, "its own first wait is 15 minutes");
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, before + 2, "then 30");
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, before + 3);

  // The same version under a new digest is a new package as well.
  state.release = releaseWith("0.3.6", "d".repeat(64));
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, before + 4);
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, before + 5, "and starts at 15 minutes again");
});

test("a good download clears the failure count", async (t) => {
  let failing = true;
  const { clock, state } = await stagedHarness(t, { download: () => { if (failing) throw new Error("connection reset"); } });
  await clock.advance(45 * MINUTE);
  assert.equal(state.downloads.length, 3, "three failures: the next wait is 60 minutes");
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, 3, "held back");
  await clock.advance(15 * MINUTE);
  failing = false;
  await clock.advance(30 * MINUTE);
  assert.equal(state.downloads.length, 4, "downloaded once the wait is over");
  assert.equal(state.ready.length, 1);

  // The staged file disappears and the next download fails: the wait is 15 minutes again, not 120.
  failing = true;
  state.files.clear();
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, 5);
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, 6, "retried at the next round");
});

test("a download cut short by a manual install is not counted as a failure", async (t) => {
  // The first attempt fails for real, the second is taken over by an install.
  // Counted, the take-over would double the wait; it must not.
  let calls = 0;
  const { clock, state, scheduler } = await stagedHarness(t, {
    download: ({ signal }) => {
      calls += 1;
      if (calls === 1) throw new Error("connection reset");
      if (calls === 2) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return undefined;
    },
  });
  assert.equal(state.downloads.length, 1);
  const secondRound = clock.advance(15 * MINUTE);
  while (state.downloads.length < 2) await new Promise((resolve) => setImmediate(resolve));
  scheduler.cancelDownload();
  await secondRound;
  await clock.advance(15 * MINUTE);
  assert.equal(state.downloads.length, 3, "tried again at the very next round, with no longer wait");
  assert.equal(state.ready.length, 1);
});

test("the retry wait counts from the plain interval the announcements file asked for", async (t) => {
  const { clock, state } = await stagedHarness(t, {
    download: () => { throw new Error("connection reset"); },
    announcementGatesPass: () => true,
    checkAnnouncements: async () => ({ checkIntervalMinutes: 60 }),
  });
  await clock.advance(10 * 60 * MINUTE);
  assert.deepEqual(minutesBetween(state.downloads), [60, 120, 240], "the first retry is the next round, then doubled");
});
