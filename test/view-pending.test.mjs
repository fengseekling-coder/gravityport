// The wait indicator of a view switch: up after 350 ms, up for at least 300 ms
// once shown, faded out at the control duration. Pure logic, clock and timers
// injected.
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
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-view-pending-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(srcRoot, "view-pending.ts"), "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  mod = await import(join(tempRoot, "view-pending.js"));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

// A manual clock: timers fire in order as time is advanced.
function clock() {
  let time = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    now: () => time,
    timers: {
      set(callback, ms) { const id = nextId++; pending.set(id, { at: time + ms, callback }); return id; },
      clear(id) { pending.delete(id); },
    },
    advance(ms) {
      const target = time + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        time = due[1].at;
        due[1].callback();
      }
      time = target;
    },
    count: () => pending.size,
  };
}

function setup() {
  const c = clock();
  const phases = [];
  const pending = mod.createViewPending({ now: c.now, timers: c.timers, onChange: (phase) => phases.push(phase) });
  return { c, phases, pending };
}

describe("view pending indicator", () => {
  it("uses 350 ms, 300 ms and the 180 ms control fade", () => {
    assert.equal(mod.VIEW_PENDING_SHOW_AFTER_MS, 350);
    assert.equal(mod.VIEW_PENDING_MIN_SHOWN_MS, 300);
    assert.equal(mod.VIEW_PENDING_FADE_MS, 180);
  });

  it("shows nothing for a wait that ends within 350 ms", () => {
    const { c, phases, pending } = setup();
    pending.update(true, "a");
    c.advance(349);
    assert.equal(pending.phase(), "waiting");
    pending.update(false, "a");
    c.advance(1000);
    assert.deepEqual(phases, ["waiting", "idle"], "never came up");
    assert.equal(c.count(), 0);
  });

  it("comes up at 350 ms and stays up while the switch is on its way", () => {
    const { c, pending } = setup();
    pending.update(true, "a");
    c.advance(350);
    assert.equal(pending.phase(), "visible");
    assert.equal(mod.viewPendingDimmed(pending.phase()), true);
    c.advance(5000);
    assert.equal(pending.phase(), "visible");
  });

  it("an arrival soon after it came up holds it to 300 ms, then fades it out for the control duration", () => {
    const { c, phases, pending } = setup();
    pending.update(true, "a");
    c.advance(350 + 40); // 40 ms after it came up
    pending.update(false, "a");
    assert.equal(pending.phase(), "held");
    assert.equal(mod.viewPendingDimmed(pending.phase()), true);
    c.advance(259);
    assert.equal(pending.phase(), "held", "299 ms after it came up");
    c.advance(1);
    assert.equal(pending.phase(), "fading", "300 ms after it came up");
    assert.equal(mod.viewPendingDimmed(pending.phase()), false);
    c.advance(179);
    assert.equal(pending.phase(), "fading");
    c.advance(1);
    assert.equal(pending.phase(), "idle");
    assert.deepEqual(phases, ["waiting", "visible", "held", "fading", "idle"]);
  });

  it("an arrival after the minimum time fades it out at once", () => {
    const { c, phases, pending } = setup();
    pending.update(true, "a");
    c.advance(350 + 700);
    pending.update(false, "a");
    assert.equal(pending.phase(), "fading");
    c.advance(180);
    assert.deepEqual(phases, ["waiting", "visible", "fading", "idle"]);
  });

  it("a second switch while it is held keeps it up instead of blinking", () => {
    const { c, phases, pending } = setup();
    pending.update(true, "a");
    c.advance(350 + 100);
    pending.update(false, "a");
    assert.equal(pending.phase(), "held");
    pending.update(true, "b");
    assert.equal(pending.phase(), "visible");
    c.advance(10000);
    assert.equal(pending.phase(), "visible", "the held timer was cancelled");
    assert.ok(!phases.includes("fading"));
  });

  it("a new request restarts a wait that has not come up; one that is up carries over", () => {
    const { c, pending } = setup();
    pending.update(true, "a");
    c.advance(300);
    pending.update(true, "b");
    c.advance(300);
    assert.equal(pending.phase(), "waiting", "350 ms are counted from the newer request");
    c.advance(50);
    assert.equal(pending.phase(), "visible");
    pending.update(true, "c");
    assert.equal(pending.phase(), "visible", "no restart once it is up");
  });

  it("a switch that starts while it fades out starts its own wait", () => {
    const { c, pending } = setup();
    pending.update(true, "a");
    c.advance(1000);
    pending.update(false, "a");
    assert.equal(pending.phase(), "fading");
    pending.update(true, "b");
    assert.equal(pending.phase(), "waiting");
    c.advance(350);
    assert.equal(pending.phase(), "visible");
  });

  it("dispose stops every timer", () => {
    const { c, pending } = setup();
    pending.update(true, "a");
    pending.dispose();
    assert.equal(c.count(), 0);
  });
});
