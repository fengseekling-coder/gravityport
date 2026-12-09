// Refuses `npm start` and `npm run desktop:start` when an AI agent or a
// non-interactive shell runs them. Both commands bind port 43517 and open the
// user's real library. Wired in as `prestart` and `predesktop:start`.
//
// Active only when the machine-local guards are on (see local-guards.mjs).
// Escape hatch for a person at a terminal: GRAVITYPORT_ALLOW_LIVE_START=1.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { localGuardsEnabled } from "./local-guards.mjs";

export const ALLOW_ENV = "GRAVITYPORT_ALLOW_LIVE_START";

/** Names of agent environment variables that are set. */
export function detectAgentEnv(env) {
  return Object.keys(env).filter((name) => env[name] !== undefined && env[name] !== ""
    && (name === "CLAUDECODE" || name === "CLAUDE_CODE_ENTRYPOINT" || name.startsWith("CODEX_") || name.startsWith("ANTIGRAVITY")));
}

/** Pure decision: { allowed, reasons }. */
export function evaluateLiveStart({ localGuards, env = {}, stdinIsTTY = false, stdoutIsTTY = false } = {}) {
  if (!localGuards) return { allowed: true, reasons: [] };
  if (env[ALLOW_ENV] === "1") return { allowed: true, reasons: [] };
  const reasons = [];
  const agentVars = detectAgentEnv(env);
  if (agentVars.length > 0) reasons.push(`an AI agent environment was detected (${agentVars.join(", ")})`);
  if (!stdinIsTTY || !stdoutIsTTY) reasons.push("stdin or stdout is not an interactive terminal");
  return { allowed: reasons.length === 0, reasons };
}

export function refusalMessage(reasons) {
  return [
    "Refusing to start the live app: " + reasons.join("; ") + ".",
    "",
    "Why: `npm start` and `npm run desktop:start` listen on port 43517 and open the real user library.",
    "An agent or script must never touch them.",
    "",
    "Do this instead: run `npm run qa:web`. It uses a temporary library and a free port.",
    "",
    `If you are the user and really want the live app, run it yourself in a terminal with ${ALLOW_ENV}=1 set,`,
    `for example: ${ALLOW_ENV}=1 npm start`,
  ].join("\n");
}

function main() {
  const decision = evaluateLiveStart({
    localGuards: localGuardsEnabled(),
    env: process.env,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
  });
  if (decision.allowed) return 0;
  console.error(refusalMessage(decision.reasons));
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
