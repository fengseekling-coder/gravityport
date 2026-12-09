// Refuses commits made in the main checkout. Its working tree is loaded
// directly by the maintainer's browser extension, so all development happens in
// `git worktree` checkouts. Called from .githooks/pre-commit.
//
// Active only when the machine-local guards are on (see local-guards.mjs).
// Escape hatch: GRAVITYPORT_ALLOW_MAIN_CHECKOUT_COMMIT=1.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localGuardsEnabled } from "./local-guards.mjs";

export const ALLOW_ENV = "GRAVITYPORT_ALLOW_MAIN_CHECKOUT_COMMIT";

function real(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** A main checkout has its git dir equal to the common git dir; a worktree does not. */
export function isMainCheckout({ cwd, gitDir, commonDir }) {
  return real(resolve(cwd, gitDir)) === real(resolve(cwd, commonDir));
}

/** Pure decision: { allowed, reason }. */
export function evaluateMainCheckoutCommit({ localGuards, env = {}, mainCheckout }) {
  if (!localGuards) return { allowed: true };
  if (env[ALLOW_ENV] === "1") return { allowed: true };
  if (!mainCheckout) return { allowed: true };
  return { allowed: false };
}

export const REFUSAL_MESSAGE = [
  "Refusing to commit in the main checkout.",
  "",
  "Why: this working tree is loaded directly by the browser extension, so it must stay untouched.",
  "Do this instead: create a worktree and commit there:",
  "  git worktree add ../gravityport-<name> -b <branch> <base>",
  "",
  `If you are the maintainer and this is intentional, commit with ${ALLOW_ENV}=1 set.`,
].join("\n");

function gitPaths(cwd) {
  const out = execFileSync("git", ["rev-parse", "--git-dir", "--git-common-dir"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  }).trim().split("\n");
  return { gitDir: out[0], commonDir: out[1] };
}

function main() {
  const cwd = process.cwd();
  let mainCheckout = false;
  try {
    mainCheckout = isMainCheckout({ cwd, ...gitPaths(cwd) });
  } catch {
    return 0; // not a repository or git unavailable: nothing to guard
  }
  const decision = evaluateMainCheckoutCommit({ localGuards: localGuardsEnabled({ cwd }), env: process.env, mainCheckout });
  if (decision.allowed) return 0;
  console.error(REFUSAL_MESSAGE);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
