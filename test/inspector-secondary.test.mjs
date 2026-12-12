// The inspector's secondary sections (versions, generation history, recipes)
// are read after the selection holds still and answer from a short-lived
// per-asset cache: pure logic, timers and fetchers injected.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const srcRoot = join(repositoryRoot, "web", "gravityport", "src");

let mod;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-inspector-secondary-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(srcRoot, "inspector-secondary.ts"), "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  mod = await import(join(tempRoot, "inspector-secondary.js"));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

const value = (tag) => ({ versions: null, history: { asset_id: tag, events: [] }, recipes: null });

describe("createInspectorSecondaryCache", () => {
  it("answers the same asset at the same update time, and nothing else", () => {
    const cache = mod.createInspectorSecondaryCache();
    cache.put("p", "a", "t1", value("a"), cache.epoch());
    assert.equal(cache.get("p", "a", "t1").history.asset_id, "a");
    assert.equal(cache.get("p", "a", "t2"), null, "the asset moved on");
    assert.equal(cache.get("p", "a", "t1"), null, "a stale entry is dropped, not kept for later");
    cache.put("p", "a", "t1", value("a"), cache.epoch());
    assert.equal(cache.get("q", "a", "t1"), null, "another project's asset with the same id");
    assert.equal(cache.get("p", "a", undefined), null, "no update time, no hit");
  });

  it("forgets an answer after the time to live", () => {
    let clock = 1000;
    const cache = mod.createInspectorSecondaryCache({ now: () => clock, ttlMs: 500 });
    cache.put("p", "a", "t", value("a"), cache.epoch());
    clock += 499;
    assert.ok(cache.get("p", "a", "t"));
    clock += 600;
    assert.equal(cache.get("p", "a", "t"), null);
  });

  it("empties on invalidate, and a read that started earlier cannot refill it", () => {
    const cache = mod.createInspectorSecondaryCache();
    cache.put("p", "a", "t", value("a"), cache.epoch());
    const startedBefore = cache.epoch();
    cache.invalidate();
    assert.equal(cache.get("p", "a", "t"), null);
    assert.equal(cache.size(), 0);
    cache.put("p", "b", "t", value("b"), startedBefore);
    assert.equal(cache.get("p", "b", "t"), null, "answer of a read from before the change");
    cache.put("p", "b", "t", value("b"), cache.epoch());
    assert.ok(cache.get("p", "b", "t"));
  });

  it("keeps the most recently used assets when full", () => {
    const cache = mod.createInspectorSecondaryCache({ maxEntries: 2 });
    cache.put("p", "a", "t", value("a"), cache.epoch());
    cache.put("p", "b", "t", value("b"), cache.epoch());
    assert.ok(cache.get("p", "a", "t"));
    cache.put("p", "c", "t", value("c"), cache.epoch());
    assert.equal(cache.get("p", "b", "t"), null, "least recently used goes");
    assert.ok(cache.get("p", "a", "t"));
    assert.ok(cache.get("p", "c", "t"));
  });
});

function harness({ delayMs = 200, reread = false, behavior = {}, idle } = {}) {
  const idles = [];
  const timers = [];
  const calls = [];
  const hooksLog = [];
  const signals = [];
  const fakeTimers = {
    set(callback, ms) { const handle = { callback, ms, cleared: false }; timers.push(handle); return handle; },
    clear(handle) { handle.cleared = true; },
    idle(callback, timeoutMs) { const handle = { callback, timeoutMs, cleared: false }; idles.push(handle); return handle; },
    clearIdle(handle) { handle.cleared = true; },
  };
  const deferred = {};
  const fetcher = (section, result) => (signal) => {
    calls.push(section);
    signals.push(signal);
    if (behavior[section] === "fail") return Promise.reject(new Error(`${section} failed`));
    if (behavior[section] === "hang") return new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    return Promise.resolve(result);
  };
  const load = mod.startInspectorSecondaryLoad({
    delayMs, reread, idle, timers: fakeTimers,
    fetchers: {
      versions: fetcher("versions", { versions: [{ id: "v1" }, { id: "v2" }] }),
      history: fetcher("history", { asset_id: "a", events: [{ id: "e1" }] }),
      recipes: fetcher("recipes", { snapshots: [] }),
    },
    hooks: {
      versions: (rows) => hooksLog.push(["versions", rows ? rows.length : null]),
      history: (history) => hooksLog.push(["history", history?.events.length ?? null]),
      recipes: (history) => hooksLog.push(["recipes", history ? "answer" : null]),
      failed: (section) => hooksLog.push(["failed", section]),
      historySettled: () => hooksLog.push(["historySettled"]),
      complete: (done) => hooksLog.push(["complete", Object.keys(done).sort().join(",")]),
    },
  });
  return { timers, idles, calls, hooksLog, signals, cancel: () => load.cancel(), flush: () => load.flush(), promote: () => load.promote(), load, deferred };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("startInspectorSecondaryLoad", () => {
  it("sends nothing before the delay, then all three requests", async () => {
    const run = harness();
    assert.equal(run.timers.length, 1);
    assert.equal(run.timers[0].ms, 200);
    assert.deepEqual(run.calls, []);
    run.timers[0].callback();
    assert.deepEqual(run.calls, ["versions", "history", "recipes"]);
    await settle();
    assert.deepEqual(run.hooksLog.filter(([kind]) => kind !== "complete").map(([kind]) => kind).sort(), ["history", "historySettled", "recipes", "versions"]);
    assert.deepEqual(run.hooksLog.at(-1), ["complete", "history,recipes,versions"]);
  });

  it("a selection that changes inside the delay sends nothing for the old one", async () => {
    const first = harness();
    first.cancel();
    assert.equal(first.timers[0].cleared, true);
    const second = harness();
    second.timers[0].callback();
    assert.deepEqual(first.calls, []);
    assert.deepEqual(second.calls, ["versions", "history", "recipes"], "only the last selection asks");
    await settle();
  });

  it("cancelling aborts requests on their way and hands nothing over", async () => {
    const run = harness({ behavior: { history: "hang" } });
    run.timers[0].callback();
    await settle();
    run.hooksLog.length = 0;
    run.cancel();
    assert.ok(run.signals.every((signal) => signal.aborted));
    await settle();
    assert.deepEqual(run.hooksLog, [], "an abort is not a failure and not an answer");
  });

  it("a failure raises the section's flag and still settles the history line; nothing is cached", async () => {
    const run = harness({ behavior: { history: "fail" } });
    run.timers[0].callback();
    await settle();
    assert.ok(run.hooksLog.some((entry) => entry[0] === "failed" && entry[1] === "history"));
    assert.ok(run.hooksLog.some((entry) => entry[0] === "historySettled"));
    assert.ok(!run.hooksLog.some((entry) => entry[0] === "complete"));
  });

  it("a re-read starts at once and keeps the old sections on failure", async () => {
    const run = harness({ reread: true, delayMs: 0, behavior: { recipes: "fail" } });
    assert.equal(run.timers.length, 0);
    assert.deepEqual(run.calls, ["versions", "history", "recipes"]);
    await settle();
    assert.ok(!run.hooksLog.some((entry) => entry[0] === "failed"));
    assert.ok(!run.hooksLog.some((entry) => entry[0] === "complete"));
  });

  it("flush starts the read now and clears the timer; it does nothing twice", async () => {
    const run = harness();
    assert.equal(run.load.pending, true, "waiting for the delay counts as pending");
    run.flush();
    assert.equal(run.timers[0].cleared, true);
    assert.deepEqual(run.calls, ["versions", "history", "recipes"]);
    run.flush();
    assert.deepEqual(run.calls, ["versions", "history", "recipes"], "a second flush sends nothing");
    assert.equal(run.load.pending, true, "in flight is still pending");
    await settle();
    assert.equal(run.load.pending, false, "the history answered");
  });

  it("pending ends with a failed history and after cancel", async () => {
    const failed = harness({ behavior: { history: "fail" } });
    failed.flush();
    await settle();
    assert.equal(failed.load.pending, false);
    const cancelled = harness();
    cancelled.cancel();
    assert.equal(cancelled.load.pending, false);
    cancelled.flush();
    assert.deepEqual(cancelled.calls, [], "a cancelled read cannot be flushed");
  });

  it("historyAnswer settles with the history, or with null on failure and cancel", async () => {
    const run = harness();
    const answer = run.load.historyAnswer();
    run.flush();
    assert.deepEqual((await answer).events, [{ id: "e1" }]);
    assert.equal(run.load.historyAnswer(), answer, "one answer per read");
    const failed = harness({ behavior: { history: "fail" } });
    failed.flush();
    assert.equal(await failed.load.historyAnswer(), null);
    const cancelled = harness({ behavior: { history: "hang" } });
    cancelled.flush();
    cancelled.cancel();
    assert.equal(await cancelled.load.historyAnswer(), null);
    const neverRun = harness();
    neverRun.cancel();
    assert.equal(await neverRun.load.historyAnswer(), null, "cancelled inside the delay");
  });

  it("a family of one version is no section", async () => {
    const timers = [];
    const log = [];
    mod.startInspectorSecondaryLoad({
      delayMs: 0, reread: false,
      fetchers: {
        versions: () => Promise.resolve({ versions: [{ id: "only" }] }),
        history: () => Promise.resolve(null),
        recipes: () => Promise.resolve(null),
      },
      hooks: {
        versions: (rows) => log.push(["versions", rows]),
        history: () => {}, recipes: () => {}, failed: () => {}, historySettled: () => {}, complete: (done) => log.push(["complete", done]),
      },
      timers: { set: (callback) => timers.push(callback), clear: () => {} },
    });
    await settle();
    assert.deepEqual(log[0], ["versions", null]);
    assert.equal(log[1][1].versions, null);
  });
});

describe("a card the view picked by itself (idle rule)", () => {
  const idle = { minMs: 500, timeoutMs: 1000 };

  it("waits the quiet minimum, then an idle slice with a cap, before sending anything", async () => {
    const run = harness({ idle });
    assert.equal(run.timers.length, 1);
    assert.equal(run.timers[0].ms, 500, "not the 200 ms click rule");
    assert.deepEqual(run.calls, []);
    run.timers[0].callback();
    assert.deepEqual(run.calls, [], "the quiet minimum alone does not send");
    assert.equal(run.idles.length, 1);
    assert.equal(run.idles[0].timeoutMs, 1000);
    run.idles[0].callback();
    assert.deepEqual(run.calls, ["versions", "history", "recipes"]);
    await settle();
    assert.deepEqual(run.hooksLog.at(-1), ["complete", "history,recipes,versions"]);
  });

  it("a selection that changes during either wait sends nothing", () => {
    const early = harness({ idle });
    early.cancel();
    assert.equal(early.timers[0].cleared, true);
    const late = harness({ idle });
    late.timers[0].callback();
    late.cancel();
    assert.equal(late.idles[0].cleared, true);
    assert.deepEqual([...early.calls, ...late.calls], []);
  });

  it("the user taking the card puts it on the click rule from that moment", () => {
    const early = harness({ idle });
    early.promote();
    assert.equal(early.timers[0].cleared, true);
    assert.equal(early.timers.length, 2);
    assert.equal(early.timers[1].ms, 200);
    early.timers[0].callback();
    assert.deepEqual(early.calls, [], "the cleared minimum timer stays silent");
    early.timers[1].callback();
    assert.deepEqual(early.calls, ["versions", "history", "recipes"]);

    const late = harness({ idle });
    late.timers[0].callback();
    late.promote();
    assert.equal(late.idles[0].cleared, true);
    assert.equal(late.timers.at(-1).ms, 200);
    assert.deepEqual(late.calls, []);
    late.timers.at(-1).callback();
    assert.deepEqual(late.calls, ["versions", "history", "recipes"]);
  });

  it("promote does nothing for a click-rule load or one that already started", () => {
    const click = harness();
    click.promote();
    assert.equal(click.timers.length, 1);
    assert.equal(click.timers[0].cleared, false);
    const started = harness({ idle });
    started.timers[0].callback();
    started.idles[0].callback();
    started.promote();
    assert.equal(started.timers.length, 1);
    assert.deepEqual(started.calls, ["versions", "history", "recipes"]);
  });

  it("the card menu starts the sections at once during either wait", () => {
    const early = harness({ idle });
    early.flush();
    assert.deepEqual(early.calls, ["versions", "history", "recipes"]);
    assert.equal(early.timers[0].cleared, true);
    const late = harness({ idle });
    late.timers[0].callback();
    late.flush();
    assert.deepEqual(late.calls, ["versions", "history", "recipes"]);
    assert.equal(late.idles[0].cleared, true);
    assert.equal(late.load.pending, true);
  });
});
