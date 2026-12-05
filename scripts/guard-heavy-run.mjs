// Refuses the full test suite, the e2e run and desktop packaging unless they
// run under the heavy-job queue. One machine runs one heavy job at a time; the
// queue script takes /tmp/gravityport-heavy.lock, writes its own pid into
// <lock>/pid and runs the command as a child process. Wired in as `pretest`,
// `pretest:e2e` and the `predesktop:package*` chains.
//
// Active only when the machine-local guards are on (see local-guards.mjs) and
// an AI agent environment or a non-interactive shell is detected.
// Escape hatch: GRAVITYPORT_SKIP_HEAVY_LOCK=1.
//
// The queue script lives outside this public repository. Its path is read from
// the local git config so the refusal can name it without committing a
// machine path:  git config gravityport.queueScript <absolute path>
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localGuardsEnabled } from "./local-guards.mjs";
import { detectAgentEnv } from "./guard-live-start.mjs";

export const SKIP_ENV = "GRAVITYPORT_SKIP_HEAVY_LOCK";
export const HEAVY_LOCK_DIR = "/tmp/gravityport-heavy.lock";
export const QUEUE_SCRIPT_CONFIG_KEY = "gravityport.queueScript";
const MAX_ANCESTOR_DEPTH = 64;

/** True when `ancestorPid` is `pid` itself or one of its parents. `parentOf` is injectable. */
export function isAncestorOrSelf(ancestorPid, pid, parentOf) {
  const target = Number(ancestorPid);
  // pid 1 (init/launchd) is an ancestor of everything, so it can never prove a queue.
  if (!Number.isInteger(target) || target <= 1) return false;
  let current = Number(pid);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && Number.isInteger(current) && current > 0; depth += 1) {
    if (current === target) return true;
    const parent = Number(parentOf(current));
    if (!Number.isInteger(parent) || parent <= 0 || parent === current) return false;
    current = parent;
  }
  return false;
}

/** Pure decision: { allowed, reasons }. */
export function evaluateHeavyRun({ localGuards, env = {}, stdinIsTTY = false, stdoutIsTTY = false, lockPid = null, pid = 0, parentOf = () => 0 } = {}) {
  if (!localGuards) return { allowed: true, reasons: [] };
  if (env[SKIP_ENV] === "1") return { allowed: true, reasons: [] };
  const agentVars = detectAgentEnv(env);
  const interactive = stdinIsTTY && stdoutIsTTY;
  if (agentVars.length === 0 && interactive) return { allowed: true, reasons: [] };
  if (lockPid && isAncestorOrSelf(lockPid, pid, parentOf)) return { allowed: true, reasons: [] };
  const reasons = [];
  if (agentVars.length > 0) reasons.push(`an AI agent environment was detected (${agentVars.join(", ")})`);
  if (!interactive) reasons.push("stdin or stdout is not an interactive terminal");
  reasons.push("this process does not run under the heavy-job queue");
  return { allowed: false, reasons };
}

export function refusalMessage(reasons, queueScript = "") {
  const script = String(queueScript || "").trim();
  const usage = script
    ? [`  ${script} <absolute log path> <command>`]
    : [
      "  <queue script> <absolute log path> <command>",
      `(the queue script path is not configured here; set it with: git config ${QUEUE_SCRIPT_CONFIG_KEY} <absolute path>)`,
    ];
  return [
    "Refusing to run a heavy job outside the queue: " + reasons.join("; ") + ".",
    "",
    "Why: this machine runs one heavy job at a time (full tests, e2e, packaging). Parallel runs starve each other and flake.",
    "",
    "Do this instead: run the same command through the queue script, which takes the lock first:",
    ...usage,
    "",
    `If you are the user and know no other heavy job is running, set ${SKIP_ENV}=1.`,
  ].join("\n");
}

function readQueueScript() {
  try {
    return execFileSync("git", ["config", "--get", QUEUE_SCRIPT_CONFIG_KEY], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
    }).trim();
  } catch {
    return "";
  }
}

function readLockPid(lockDir) {
  try {
    const value = Number.parseInt(readFileSync(join(lockDir, "pid"), "utf8").trim(), 10);
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function psParentOf(pid) {
  try {
    return Number.parseInt(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
    }).trim(), 10) || 0;
  } catch {
    return 0;
  }
}

function main() {
  const decision = evaluateHeavyRun({
    localGuards: localGuardsEnabled(),
    env: process.env,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    lockPid: readLockPid(process.env.GRAVITYPORT_HEAVY_LOCK_DIR || HEAVY_LOCK_DIR),
    pid: process.pid,
    parentOf: psParentOf,
  });
  if (decision.allowed) return 0;
  console.error(refusalMessage(decision.reasons, readQueueScript()));
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
