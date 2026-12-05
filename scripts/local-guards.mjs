// Opt-in switch for machine-local guards (agent and worktree rules that only
// make sense on the maintainer's machine). Outside contributors never see them.
//
// Enable once per clone:  git config gravityport.localGuards true
// Anything else (unset, git missing, not a repository) means disabled.
import { execFileSync } from "node:child_process";

export const LOCAL_GUARDS_CONFIG_KEY = "gravityport.localGuards";

/** True only for the exact boolean spellings git itself treats as true. */
export function isLocalGuardsValue(value) {
  return /^(?:true|yes|on|1)$/i.test(String(value ?? "").trim());
}

function readGitConfig(cwd) {
  try {
    return execFileSync("git", ["config", "--get", LOCAL_GUARDS_CONFIG_KEY], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
  } catch {
    return "";
  }
}

/** `read` is injectable so callers and tests need no real repository. */
export function localGuardsEnabled({ cwd = process.cwd(), read = readGitConfig } = {}) {
  try {
    return isLocalGuardsValue(read(cwd));
  } catch {
    return false;
  }
}
