import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DESKTOP_PACKAGING_NODE_MAJOR = 22;

export function desktopPackagingNodeError(version = process.versions.node) {
  const normalized = String(version || "").trim().replace(/^v/u, "");
  const major = Number.parseInt(normalized.split(".")[0] || "", 10);
  if (major === DESKTOP_PACKAGING_NODE_MAJOR) return null;
  const shown = normalized ? `v${normalized}` : "unknown";
  return new Error(
    `MOSA desktop packaging requires Node.js ${DESKTOP_PACKAGING_NODE_MAJOR}.x; current runtime is ${shown}. `
    + "Use the repository's .nvmrc/.node-version (for example `nvm use`) and retry. "
    + "Development and the local MOSA runtime may still use newer Node versions.",
  );
}

export function assertDesktopPackagingNode(version = process.versions.node) {
  const error = desktopPackagingNodeError(version);
  if (error) throw error;
  return true;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// A symlinked node_modules (shared from another checkout) makes the packaged
// app copy or follow files outside this worktree. Packaging needs its own real install.
export function desktopPackagingNodeModulesError(root = repoRoot, lstat = lstatSync) {
  let stat;
  try {
    stat = lstat(join(root, "node_modules"));
  } catch {
    return null; // missing is reported by the build itself
  }
  if (!stat.isSymbolicLink()) return null;
  return new Error(
    "Refusing to package: node_modules in the repository root is a symlink to another checkout, "
    + "so the packaged app could pick up dependencies from outside this worktree. "
    + "Run `npm ci` inside this worktree to get its own real node_modules (an APFS clone `cp -cR` also works), then retry.",
  );
}

const executedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (executedPath === fileURLToPath(import.meta.url)) {
  try {
    assertDesktopPackagingNode();
    const linkError = desktopPackagingNodeModulesError();
    if (linkError) throw linkError;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
