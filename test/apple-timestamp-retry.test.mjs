import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import {
  isAppleTimestampUnavailable,
  retryOnAppleTimestamp,
  runWithAppleTimestampRetry,
} from "../scripts/apple-timestamp-retry.mjs";

const TIMESTAMP_ERROR = "/tmp/GravityPort.app/Contents/Frameworks/libffmpeg.dylib: The timestamp service is not available.\n";

function sink() {
  const chunks = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

// Each entry scripts one run: what it writes to stdout/stderr (as a list of
// chunks) and how it ends.
function scriptedSpawn(runs) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const run = runs[calls.length];
    assert.ok(run, `unexpected run #${calls.length + 1} of ${command}`);
    calls.push({ command, args, options });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    setImmediate(() => {
      for (const chunk of run.stdout || []) child.stdout.write(chunk);
      for (const chunk of run.stderr || []) child.stderr.write(chunk);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", run.code ?? null, run.signal ?? null));
    });
    return child;
  };
  return { spawnImpl, calls };
}

function harness(runs) {
  const scripted = scriptedSpawn(runs);
  const out = sink();
  const err = sink();
  const sleeps = [];
  const logs = [];
  const options = {
    spawnImpl: scripted.spawnImpl,
    stdout: out.stream,
    stderr: err.stream,
    retryDelayMs: 30_000,
    sleep: async (ms) => { sleeps.push(ms); },
    log: (message) => { logs.push(message); },
  };
  return { options, calls: scripted.calls, out, err, sleeps, logs };
}

const MISSING_TIMESTAMP_ERROR = "/tmp/GravityPort.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/de.lproj/locale.pak: A timestamp was expected but was not found.\n";

test("recognizes Apple's timestamp outage and nothing else", () => {
  assert.equal(isAppleTimestampUnavailable(TIMESTAMP_ERROR), true);
  assert.equal(isAppleTimestampUnavailable(MISSING_TIMESTAMP_ERROR), true, "a signature that came back without its timestamp");
  assert.equal(isAppleTimestampUnavailable("errSecInternalComponent"), false);
  assert.equal(isAppleTimestampUnavailable(undefined), false);
});

test("runs a command once more after it fails on the timestamp service, and passes its output through", async () => {
  const h = harness([
    { stdout: ["❯ Finalizing package\n"], stderr: [TIMESTAMP_ERROR], code: 1 },
    { stdout: ["✔ Finalizing package\n"], code: 0 },
  ]);
  const code = await runWithAppleTimestampRetry("electron-forge", ["package", "--platform", "darwin", "--arch", "arm64"], h.options);
  assert.equal(code, 0);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[1].args, ["package", "--platform", "darwin", "--arch", "arm64"], "the same command runs again");
  assert.deepEqual(h.sleeps, [30_000], "it waits before the second run");
  assert.equal(h.out.text(), "❯ Finalizing package\n✔ Finalizing package\n");
  assert.equal(h.err.text(), TIMESTAMP_ERROR);
  assert.match(h.logs.join("\n"), /timestamp service was not available; running it once more in 30s/);
});

test("runs a command once more when a signature came back without its timestamp", async () => {
  const h = harness([
    { stderr: [MISSING_TIMESTAMP_ERROR], code: 1 },
    { code: 0 },
  ]);
  const code = await runWithAppleTimestampRetry("electron-forge", ["package"], h.options);
  assert.equal(code, 0);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.sleeps, [30_000]);
});

test("finds the timestamp error when a chunk boundary splits it", async () => {
  const h = harness([
    { stderr: ["libffmpeg.dylib: The timestamp ser", "vice is not available.\n"], code: 1 },
    { code: 0 },
  ]);
  assert.equal(await runWithAppleTimestampRetry("electron-forge", ["package"], h.options), 0);
  assert.equal(h.calls.length, 2);
});

test("does not re-run a command that failed for any other reason", async () => {
  const h = harness([{ stderr: ["errSecInternalComponent\n"], code: 1 }]);
  assert.equal(await runWithAppleTimestampRetry("electron-forge", ["package"], h.options), 1);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.sleeps, []);
});

test("does not re-run a command that succeeded, whatever it printed", async () => {
  const h = harness([{ stderr: [TIMESTAMP_ERROR], code: 0 }]);
  assert.equal(await runWithAppleTimestampRetry("electron-forge", ["package"], h.options), 0);
  assert.equal(h.calls.length, 1);
});

test("does not re-run a command stopped by a signal", async () => {
  const h = harness([{ stderr: [TIMESTAMP_ERROR], code: null, signal: "SIGINT" }]);
  assert.equal(await runWithAppleTimestampRetry("electron-forge", ["package"], h.options), 1);
  assert.equal(h.calls.length, 1);
});

test("re-runs only once and returns the second run's exit code", async () => {
  const h = harness([
    { stderr: [TIMESTAMP_ERROR], code: 1 },
    { stderr: [TIMESTAMP_ERROR], code: 7 },
  ]);
  assert.equal(await runWithAppleTimestampRetry("electron-forge", ["package"], h.options), 7);
  assert.equal(h.calls.length, 2);
  assert.match(h.logs.at(-1), /still not available on the second run/);
});

test("re-runs a real child process that failed on the timestamp service", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-apple-timestamp-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const marker = join(root, "first-run-done");
  const runsLog = join(root, "runs.log");
  // First run: leave a marker, print the timestamp error, exit 1. Second run: succeed.
  const script = [
    "const fs = require('node:fs');",
    `const marker = ${JSON.stringify(marker)};`,
    `fs.appendFileSync(${JSON.stringify(runsLog)}, 'run\\n');`,
    "if (!fs.existsSync(marker)) { fs.writeFileSync(marker, ''); process.stderr.write('x.pak: The timestamp service is not available.\\n'); process.exit(1); }",
    "process.stdout.write('signed\\n');",
  ].join(" ");
  const out = sink();
  const err = sink();
  const code = await runWithAppleTimestampRetry(process.execPath, ["-e", script], {
    stdout: out.stream, stderr: err.stream, retryDelayMs: 0, log: () => {},
  });
  assert.equal(code, 0);
  assert.equal(existsSync(marker), true);
  assert.equal(await readFile(runsLog, "utf8"), "run\nrun\n");
  assert.equal(out.text(), "signed\n");
  assert.match(err.text(), /The timestamp service is not available/);
});

test("retryOnAppleTimestamp retries a call that rejects with the timestamp error once", async () => {
  let attempts = 0;
  const sleeps = [];
  const result = await retryOnAppleTimestamp(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error(`/usr/bin/codesign failed: ${TIMESTAMP_ERROR}`);
    return "ok";
  }, { retryDelayMs: 5_000, sleep: async (ms) => { sleeps.push(ms); }, log: () => {} });
  assert.equal(result, "ok");
  assert.equal(attempts, 2);
  assert.deepEqual(sleeps, [5_000]);
});

test("retryOnAppleTimestamp passes other errors and a second timestamp failure through", async () => {
  let attempts = 0;
  await assert.rejects(retryOnAppleTimestamp(async () => { attempts += 1; throw new Error("errSecInternalComponent"); }, { sleep: async () => {}, log: () => {} }), /errSecInternalComponent/);
  assert.equal(attempts, 1);

  attempts = 0;
  await assert.rejects(retryOnAppleTimestamp(async () => { attempts += 1; throw new Error(TIMESTAMP_ERROR); }, { sleep: async () => {}, log: () => {} }), /timestamp service is not available/);
  assert.equal(attempts, 2);
});

test("the Developer ID release scripts package through the timestamp retry", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const [name, arch] of [
    ["desktop:release:preview", "arm64"],
    ["desktop:release:development", "arm64"],
    ["desktop:release:production", "arm64"],
    ["desktop:release:preview:x64", "x64"],
    ["desktop:release:production:x64", "x64"],
  ]) {
    const script = String(pkg.scripts?.[name] || "");
    assert.match(script, new RegExp(`node scripts/apple-timestamp-retry\\.mjs electron-forge package --platform darwin --arch ${arch}`), name);
    assert.doesNotMatch(script.replace(/node scripts\/apple-timestamp-retry\.mjs electron-forge package/g, ""), /electron-forge package/, `${name} has no unwrapped package step`);
  }
});
