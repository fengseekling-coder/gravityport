import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isLocalGuardsValue, localGuardsEnabled } from "../scripts/local-guards.mjs";
import { detectAgentEnv, evaluateLiveStart, refusalMessage } from "../scripts/guard-live-start.mjs";
import { evaluateMainCheckoutCommit, isMainCheckout } from "../scripts/guard-main-checkout-commit.mjs";
import { installGitHooks, shouldInstallHooks } from "../scripts/install-git-hooks.mjs";
import { desktopPackagingNodeModulesError } from "../scripts/check-desktop-package-node.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const guardScript = join(repoRoot, "scripts", "guard-live-start.mjs");
const commitGuardScript = join(repoRoot, "scripts", "guard-main-checkout-commit.mjs");

// Hooks and CI may export GIT_* variables that would redirect the temp repos below.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const tempDirs = [];
function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gp-agent-guards-")));
  tempDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const cleanEnv = () => {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === "CLAUDECODE" || key === "CLAUDE_CODE_ENTRYPOINT" || key.startsWith("CODEX_") || key.startsWith("ANTIGRAVITY")) continue;
    if (key.startsWith("GIT_CONFIG")) continue;
    env[key] = value;
  }
  return env;
};
const guardsOn = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "gravityport.localGuards", GIT_CONFIG_VALUE_0: "true" };

// ---- local guards switch ----

test("local guards: only an explicit true-like value turns them on", () => {
  for (const value of ["true", "TRUE", "yes", "on", "1", " true\n"]) assert.equal(isLocalGuardsValue(value), true, value);
  for (const value of ["", "false", "0", "no", "maybe", undefined, null]) assert.equal(isLocalGuardsValue(value), false, String(value));
  assert.equal(localGuardsEnabled({ read: () => "true\n" }), true);
  assert.equal(localGuardsEnabled({ read: () => "" }), false);
  assert.equal(localGuardsEnabled({ read: () => { throw new Error("git is missing"); } }), false);
});

test("local guards: read through real git, off outside a repository", () => {
  const folder = tempDir();
  const prior = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) if (key.startsWith("GIT_CONFIG")) delete process.env[key];
    process.env.GIT_CEILING_DIRECTORIES = tempDir();
    assert.equal(localGuardsEnabled({ cwd: folder }), false);
    git(folder, "init", "-q");
    assert.equal(localGuardsEnabled({ cwd: folder }), false);
    git(folder, "config", "gravityport.localGuards", "true");
    assert.equal(localGuardsEnabled({ cwd: folder }), true);
    git(folder, "config", "gravityport.localGuards", "false");
    assert.equal(localGuardsEnabled({ cwd: folder }), false);
  } finally {
    delete process.env.GIT_CEILING_DIRECTORIES;
    Object.assign(process.env, prior);
  }
});

// ---- 1. live start guard ----

test("live start: agent variables are recognized", () => {
  assert.deepEqual(detectAgentEnv({ CLAUDECODE: "1" }), ["CLAUDECODE"]);
  assert.deepEqual(detectAgentEnv({ CLAUDE_CODE_ENTRYPOINT: "cli", CODEX_SANDBOX: "x", ANTIGRAVITY_AGENT: "1" }).length, 3);
  assert.deepEqual(detectAgentEnv({ PATH: "/bin", CODE: "1", CLAUDECODE: "" }), []);
});

test("live start: refused for agents and non-interactive shells when local guards are on", () => {
  const tty = { stdinIsTTY: true, stdoutIsTTY: true };
  const agent = evaluateLiveStart({ localGuards: true, env: { CLAUDECODE: "1" }, ...tty });
  assert.equal(agent.allowed, false);
  assert.match(agent.reasons[0], /CLAUDECODE/);
  assert.equal(evaluateLiveStart({ localGuards: true, env: {}, stdinIsTTY: false, stdoutIsTTY: true }).allowed, false);
  assert.equal(evaluateLiveStart({ localGuards: true, env: {}, stdinIsTTY: true, stdoutIsTTY: false }).allowed, false);
  assert.equal(evaluateLiveStart({ localGuards: true, env: { CODEX_HOME: "x" }, ...tty }).allowed, false);
});

test("live start: allowed in a terminal, with the escape hatch, or when local guards are off", () => {
  const tty = { stdinIsTTY: true, stdoutIsTTY: true };
  assert.equal(evaluateLiveStart({ localGuards: true, env: {}, ...tty }).allowed, true);
  assert.equal(evaluateLiveStart({ localGuards: true, env: { CLAUDECODE: "1", GRAVITYPORT_ALLOW_LIVE_START: "1" }, stdinIsTTY: false, stdoutIsTTY: false }).allowed, true);
  assert.equal(evaluateLiveStart({ localGuards: true, env: { CLAUDECODE: "1", GRAVITYPORT_ALLOW_LIVE_START: "0" }, ...tty }).allowed, false);
  assert.equal(evaluateLiveStart({ localGuards: false, env: { CLAUDECODE: "1" }, stdinIsTTY: false, stdoutIsTTY: false }).allowed, true);
});

test("live start: the message gives the reason, the right command and the way out", () => {
  const message = refusalMessage(["an AI agent environment was detected (CLAUDECODE)"]);
  assert.match(message, /43517/);
  assert.match(message, /real user library/);
  assert.match(message, /npm run qa:web/);
  assert.match(message, /GRAVITYPORT_ALLOW_LIVE_START=1/);
});

test("live start: the script exits 1 for an agent, 0 when guards are off or the hatch is set", () => {
  const run = (env) => spawnSync(process.execPath, [guardScript], { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const refused = run({ ...cleanEnv(), ...guardsOn, CLAUDECODE: "1" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /npm run qa:web/);
  assert.equal(run({ ...cleanEnv(), ...guardsOn }).status, 1, "stdin is not a terminal here");
  assert.equal(run({ ...cleanEnv(), ...guardsOn, CLAUDECODE: "1", GRAVITYPORT_ALLOW_LIVE_START: "1" }).status, 0);
  assert.equal(run({ ...cleanEnv(), CLAUDECODE: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "gravityport.localGuards", GIT_CONFIG_VALUE_0: "false" }).status, 0);
});

test("live start: npm start and desktop:start run the guard before building", () => {
  const scripts = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).scripts;
  assert.match(scripts.prestart, /^node scripts\/guard-live-start\.mjs && /);
  assert.match(scripts["predesktop:start"], /^node scripts\/guard-live-start\.mjs && /);
  assert.match(scripts.prepare, /^node scripts\/install-git-hooks\.mjs && /);
});

// ---- 2. hook installer ----

test("git hooks: installed only inside the repository root when core.hooksPath is unset", () => {
  assert.equal(shouldInstallHooks({ toplevel: "/r", packageRoot: "/r", hooksPath: "", hooksDirExists: true }), true);
  assert.equal(shouldInstallHooks({ toplevel: "/r", packageRoot: "/r", hooksPath: "custom", hooksDirExists: true }), false);
  assert.equal(shouldInstallHooks({ toplevel: "/outer", packageRoot: "/outer/node_modules/x", hooksPath: "", hooksDirExists: true }), false);
  assert.equal(shouldInstallHooks({ toplevel: "", packageRoot: "/r", hooksPath: "", hooksDirExists: true }), false);
  assert.equal(shouldInstallHooks({ toplevel: "/r", packageRoot: "/r", hooksPath: "", hooksDirExists: false }), false);
});

test("git hooks: a real repository gets .githooks, an existing value is kept, a non-repository is silent", () => {
  const prior = process.env.GIT_CEILING_DIRECTORIES;
  try {
    const repo = tempDir();
    git(repo, "init", "-q");
    mkdirSync(join(repo, ".githooks"));
    assert.equal(installGitHooks(repo), true);
    assert.equal(git(repo, "config", "--get", "core.hooksPath").trim(), ".githooks");
    assert.equal(installGitHooks(repo), false);

    const other = tempDir();
    git(other, "init", "-q");
    mkdirSync(join(other, ".githooks"));
    git(other, "config", "core.hooksPath", "elsewhere");
    assert.equal(installGitHooks(other), false);
    assert.equal(git(other, "config", "--get", "core.hooksPath").trim(), "elsewhere");

    const loose = tempDir();
    process.env.GIT_CEILING_DIRECTORIES = realpathSync(join(loose, ".."));
    mkdirSync(join(loose, ".githooks"));
    assert.equal(installGitHooks(loose), false);
    assert.equal(installGitHooks(join(loose, "does-not-exist")), false);
  } finally {
    if (prior === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = prior;
  }
});

// ---- 3. main checkout commit guard ----

test("main checkout: git dir equal to the common dir means the main checkout", () => {
  const main = tempDir();
  git(main, "init", "-q");
  assert.equal(isMainCheckout({ cwd: main, gitDir: ".git", commonDir: ".git" }), true);
  assert.equal(isMainCheckout({ cwd: main, gitDir: join(main, ".git"), commonDir: ".git" }), true);
  assert.equal(isMainCheckout({ cwd: main, gitDir: ".git/worktrees/x", commonDir: ".git" }), false);
});

test("main checkout: refused only when guards are on, it is the main checkout and no escape hatch", () => {
  assert.equal(evaluateMainCheckoutCommit({ localGuards: true, env: {}, mainCheckout: true }).allowed, false);
  assert.equal(evaluateMainCheckoutCommit({ localGuards: true, env: {}, mainCheckout: false }).allowed, true);
  assert.equal(evaluateMainCheckoutCommit({ localGuards: false, env: {}, mainCheckout: true }).allowed, true);
  assert.equal(evaluateMainCheckoutCommit({ localGuards: true, env: { GRAVITYPORT_ALLOW_MAIN_CHECKOUT_COMMIT: "1" }, mainCheckout: true }).allowed, true);
});

test("main checkout: the script blocks a main repository, passes a worktree and a disabled guard", () => {
  const main = tempDir();
  git(main, "init", "-q");
  git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = join(tempDir(), "wt");
  git(main, "worktree", "add", "-q", "-b", "feature", worktree);
  const run = (cwd, extra = {}) => spawnSync(process.execPath, [commitGuardScript], { cwd, env: { ...cleanEnv(), ...extra }, encoding: "utf8" });

  const blocked = run(main, guardsOn);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /git worktree add/);
  assert.equal(run(worktree, guardsOn).status, 0);
  assert.equal(run(main).status, 0, "guards off");
  assert.equal(run(main, { ...guardsOn, GRAVITYPORT_ALLOW_MAIN_CHECKOUT_COMMIT: "1" }).status, 0);
  const outside = tempDir();
  assert.equal(run(outside, { ...guardsOn, GIT_CEILING_DIRECTORIES: realpathSync(join(outside, "..")) }).status, 0, "not a repository");
});

// ---- 4. symlinked node_modules ----

test("packaging: a symlinked node_modules is refused, a real folder or none is fine", () => {
  const real = tempDir();
  mkdirSync(join(real, "node_modules"));
  assert.equal(desktopPackagingNodeModulesError(real), null);

  const missing = tempDir();
  assert.equal(desktopPackagingNodeModulesError(missing), null);

  const linked = tempDir();
  symlinkSync(join(real, "node_modules"), join(linked, "node_modules"));
  const error = desktopPackagingNodeModulesError(linked);
  assert.ok(error instanceof Error);
  assert.match(error.message, /symlink/);
  assert.match(error.message, /npm ci/);
});
