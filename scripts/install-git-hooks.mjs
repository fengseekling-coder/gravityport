// Points git at the tracked hooks (.githooks) after `npm install`/`npm ci`.
// Runs from the `prepare` script, so it must never fail an install: every
// problem (no git, no repository, CI tarball, read-only config) is ignored.
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HOOKS_DIR = ".githooks";

/** Pure decision: should core.hooksPath be set to .githooks? */
export function shouldInstallHooks({ toplevel, packageRoot, hooksPath, hooksDirExists }) {
  if (!toplevel || !hooksDirExists) return false;
  if (hooksPath) return false;
  return toplevel === packageRoot;
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
}

export function installGitHooks(packageRoot) {
  try {
    const root = realpathSync(packageRoot);
    const toplevel = realpathSync(git(root, ["rev-parse", "--show-toplevel"]));
    let hooksPath = "";
    try { hooksPath = git(root, ["config", "--get", "core.hooksPath"]); } catch { /* unset */ }
    if (!shouldInstallHooks({ toplevel, packageRoot: root, hooksPath, hooksDirExists: existsSync(join(root, HOOKS_DIR)) })) return false;
    git(root, ["config", "core.hooksPath", HOOKS_DIR]);
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  installGitHooks(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
}
