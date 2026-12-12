// The sidebar's first read of its counts is retried after a failure instead
// of leaving the sidebar without counts and groups until the next library
// change: pure logic, the pause injected.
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
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-navigation-retry-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(srcRoot, "navigation-retry.ts"), "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  mod = await import(join(tempRoot, "navigation-retry.js"));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

const failingTimes = (failures, value = "counts") => {
  let calls = 0;
  const load = async () => {
    calls += 1;
    if (calls <= failures) throw new Error(`read ${calls} failed`);
    return value;
  };
  return { load, calls: () => calls };
};

const recordingSleep = () => {
  const waits = [];
  return { waits, sleep: async (ms) => { waits.push(ms); } };
};

describe("loadWithRetry", () => {
  it("returns the first answer without pausing", async () => {
    const reads = failingTimes(0);
    const pauses = recordingSleep();
    assert.equal(await mod.loadWithRetry(reads.load, { sleep: pauses.sleep }), "counts");
    assert.equal(reads.calls(), 1);
    assert.deepEqual(pauses.waits, []);
  });

  it("reads again after growing pauses until an answer arrives", async () => {
    const reads = failingTimes(2);
    const pauses = recordingSleep();
    assert.equal(await mod.loadWithRetry(reads.load, { sleep: pauses.sleep }), "counts");
    assert.equal(reads.calls(), 3);
    assert.deepEqual(pauses.waits, [1000, 2000]);
  });

  it("gives up with the last error after one read per pause", async () => {
    const reads = failingTimes(Infinity);
    const pauses = recordingSleep();
    await assert.rejects(mod.loadWithRetry(reads.load, { sleep: pauses.sleep }), /read 4 failed/);
    assert.equal(reads.calls(), 4);
    assert.deepEqual(pauses.waits, [...mod.NAVIGATION_RETRY_DELAYS_MS]);
    assert.deepEqual([...mod.NAVIGATION_RETRY_DELAYS_MS], [1000, 2000, 4000]);
  });

  it("stops when the view or project changes during a pause", async () => {
    const reads = failingTimes(Infinity);
    const controller = new AbortController();
    const sleep = async () => { controller.abort(); };
    await assert.rejects(mod.loadWithRetry(reads.load, { signal: controller.signal, sleep }), /read 1 failed/);
    assert.equal(reads.calls(), 1, "no read after the abort");
  });

  it("does not retry a read that failed because it was aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    const load = async () => { calls += 1; controller.abort(); throw new Error("aborted"); };
    const pauses = recordingSleep();
    await assert.rejects(mod.loadWithRetry(load, { signal: controller.signal, sleep: pauses.sleep }), /aborted/);
    assert.equal(calls, 1);
    assert.deepEqual(pauses.waits, []);
  });

  it("ends the default pause as soon as the signal aborts", async () => {
    const controller = new AbortController();
    const reads = failingTimes(Infinity);
    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(mod.loadWithRetry(reads.load, { signal: controller.signal, delaysMs: [10_000] }), /read 1 failed/);
    assert.ok(Date.now() - started < 2000, "the 10 s pause was cut short by the abort");
    assert.equal(reads.calls(), 1);
  });
});
