#!/usr/bin/env node
// Apple's timestamp service, which `codesign --timestamp` calls for every file
// a Developer ID build signs, now and then answers "The timestamp service is
// not available.", or returns a signature without the timestamp, which
// codesign reports as "A timestamp was expected but was not found." (seen
// 2026-12-09 on a development-channel build). Both are short outages on
// Apple's side: the step fails before anything is notarized or uploaded, and
// running it again a little later has always gone through. This module runs
// such a step once more, and only for those errors.
//
//   node scripts/apple-timestamp-retry.mjs <command> [args...]
//     Runs the command with its output passed through unchanged. If it fails
//     and its output carries the timestamp error, waits and runs it once more;
//     exits with the code of the last run.
//
//   retryOnAppleTimestamp(task)
//     The same rule for a single call that rejects with the command's output
//     in its error (the DMG signature).
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APPLE_TIMESTAMP_UNAVAILABLE = /The timestamp service is not available|A timestamp was expected but was not found/;
export const DEFAULT_RETRY_DELAY_MS = 30_000;
// Output arrives in chunks; keep enough of the previous one that the message
// is still found when a chunk boundary splits it.
const CARRY_CHARS = 256;

const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

export function isAppleTimestampUnavailable(text) {
  return APPLE_TIMESTAMP_UNAVAILABLE.test(String(text ?? ""));
}

function runOnce(command, args, { spawnImpl, cwd, env, stdout, stderr, onSpawn }) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawnImpl(command, args, { cwd, env, stdio: ["inherit", "pipe", "pipe"] });
    onSpawn?.(child);
    let sawTimestampError = false;
    const follow = (stream, sink) => {
      let carry = "";
      stream.on("data", (chunk) => {
        sink.write(chunk);
        const text = carry + chunk.toString("utf8");
        if (APPLE_TIMESTAMP_UNAVAILABLE.test(text)) sawTimestampError = true;
        carry = text.slice(-CARRY_CHARS);
      });
    };
    follow(child.stdout, stdout);
    follow(child.stderr, stderr);
    child.on("error", rejectRun);
    child.on("close", (code, signal) => resolveRun({ code, signal, sawTimestampError }));
  });
}

// A run that ended on a signal has no exit code; it still failed.
function exitCodeOf({ code }) {
  return Number.isInteger(code) ? code : 1;
}

export async function runWithAppleTimestampRetry(command, args = [], {
  spawnImpl = spawn,
  cwd = process.cwd(),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = wait,
  onSpawn,
  log = (message) => stderr.write(`${message}\n`),
} = {}) {
  const options = { spawnImpl, cwd, env, stdout, stderr, onSpawn };
  const first = await runOnce(command, args, options);
  // A run stopped by a signal was interrupted on purpose: never re-run it.
  if (first.code === 0 || first.signal || !first.sawTimestampError) return exitCodeOf(first);
  log(`[apple-timestamp] ${command} failed because Apple's timestamp service was not available; running it once more in ${Math.round(retryDelayMs / 1000)}s.`);
  await sleep(retryDelayMs);
  const second = await runOnce(command, args, options);
  if (second.code !== 0 && second.sawTimestampError) {
    log("[apple-timestamp] the timestamp service was still not available on the second run; try again later.");
  }
  return exitCodeOf(second);
}

export async function retryOnAppleTimestamp(task, {
  label = "codesign",
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = wait,
  log = (message) => console.error(message),
} = {}) {
  try {
    return await task();
  } catch (error) {
    if (!isAppleTimestampUnavailable(error?.message) && !isAppleTimestampUnavailable(error?.stderr)) throw error;
    log(`[apple-timestamp] ${label} failed because Apple's timestamp service was not available; trying once more in ${Math.round(retryDelayMs / 1000)}s.`);
    await sleep(retryDelayMs);
    return task();
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command) {
    console.error("Usage: node scripts/apple-timestamp-retry.mjs <command> [args...]");
    return 2;
  }
  let current = null;
  const forward = (signal) => { current?.kill(signal); };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, forward);
  try {
    return await runWithAppleTimestampRetry(command, args, { onSpawn: (child) => { current = child; } });
  } catch (error) {
    // The command could not be started at all (not found, not executable).
    console.error(`[apple-timestamp] could not run ${command}: ${error.message}`);
    return error?.code === "ENOENT" ? 127 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
