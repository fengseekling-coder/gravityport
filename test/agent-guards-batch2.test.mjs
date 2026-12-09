import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateHeavyRun, isAncestorOrSelf, refusalMessage as heavyRefusal } from "../scripts/guard-heavy-run.mjs";
import { evaluateCommitMessage, firstMessageLine, refusalMessage as commitRefusal } from "../scripts/guard-commit-message.mjs";
import { FORBID_DEFAULT_LIBRARY_ENV, assertDefaultLibraryAllowed, resolveLibraryLocation } from "../lib/library-location.mjs";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const heavyScript = join(repoRoot, "scripts", "guard-heavy-run.mjs");
const commitScript = join(repoRoot, "scripts", "guard-commit-message.mjs");

for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const tempDirs = [];
function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gp-agent-guards2-")));
  tempDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const cleanEnv = () => {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === "CLAUDECODE" || key === "CLAUDE_CODE_ENTRYPOINT" || key.startsWith("CODEX_") || key.startsWith("ANTIGRAVITY")) continue;
    if (key.startsWith("GIT_CONFIG") || key.startsWith("GRAVITYPORT_SKIP")) continue;
    env[key] = value;
  }
  return env;
};
const guardsOn = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "gravityport.localGuards", GIT_CONFIG_VALUE_0: "true" };

// ---- 7. heavy jobs must run under the queue ----

const parents = { 500: 400, 400: 300, 300: 200, 200: 1 };
const parentOf = (pid) => parents[pid] ?? 0;
const tty = { stdinIsTTY: true, stdoutIsTTY: true };

test("heavy run: the process chain decides whether the lock owner is an ancestor", () => {
  assert.equal(isAncestorOrSelf(300, 500, parentOf), true);
  assert.equal(isAncestorOrSelf(500, 500, parentOf), true);
  assert.equal(isAncestorOrSelf(999, 500, parentOf), false);
  assert.equal(isAncestorOrSelf(null, 500, parentOf), false);
  assert.equal(isAncestorOrSelf(1, 200, parentOf), false, "pid 1 is everyone's ancestor and proves nothing");
  assert.equal(isAncestorOrSelf(300, 500, () => 500), false, "a self-parent loop ends");
  assert.equal(isAncestorOrSelf(300, 500, (pid) => pid + 1 === 900 ? 0 : pid + 1), false, "a broken chain ends");
});

test("heavy run: refused for agents and non-interactive shells outside the queue", () => {
  const agent = evaluateHeavyRun({ localGuards: true, env: { CLAUDECODE: "1" }, ...tty, lockPid: 999, pid: 500, parentOf });
  assert.equal(agent.allowed, false);
  assert.match(agent.reasons.join(" "), /CLAUDECODE/);
  assert.equal(evaluateHeavyRun({ localGuards: true, env: {}, stdinIsTTY: false, stdoutIsTTY: false, pid: 500, parentOf }).allowed, false, "no lock at all");
  assert.equal(evaluateHeavyRun({ localGuards: true, env: {}, stdinIsTTY: true, stdoutIsTTY: false, lockPid: 999, pid: 500, parentOf }).allowed, false);
});

test("heavy run: allowed under the queue, for a person at a terminal, with the hatch, or when guards are off", () => {
  const agentEnv = { CLAUDECODE: "1" };
  assert.equal(evaluateHeavyRun({ localGuards: true, env: agentEnv, stdinIsTTY: false, stdoutIsTTY: false, lockPid: 300, pid: 500, parentOf }).allowed, true);
  assert.equal(evaluateHeavyRun({ localGuards: true, env: {}, ...tty, lockPid: null, pid: 500, parentOf }).allowed, true);
  assert.equal(evaluateHeavyRun({ localGuards: true, env: { ...agentEnv, GRAVITYPORT_SKIP_HEAVY_LOCK: "1" }, stdinIsTTY: false, stdoutIsTTY: false, pid: 500, parentOf }).allowed, true);
  assert.equal(evaluateHeavyRun({ localGuards: true, env: { ...agentEnv, GRAVITYPORT_SKIP_HEAVY_LOCK: "0" }, ...tty, pid: 500, parentOf }).allowed, false);
  assert.equal(evaluateHeavyRun({ localGuards: false, env: agentEnv, stdinIsTTY: false, stdoutIsTTY: false, pid: 500, parentOf }).allowed, true);
});

test("heavy run: the message names the queue script and the way out", () => {
  const message = heavyRefusal(["an AI agent environment was detected (CLAUDECODE)"]);
  assert.match(message, /one heavy job at a time/);
  assert.match(message, /<queue script> <absolute log path> <command>/);
  assert.match(message, /git config gravityport\.queueScript/);
  assert.match(message, /GRAVITYPORT_SKIP_HEAVY_LOCK=1/);
  assert.doesNotMatch(message, /\/Users\//, "the public repo must not carry a machine path");
  const configured = heavyRefusal(["x"], "/opt/queue/run.sh");
  assert.match(configured, /\/opt\/queue\/run\.sh <absolute log path> <command>/);
  assert.doesNotMatch(configured, /not configured/);
});

test("heavy run: the script refuses an agent, passes under a lock held by its parent, guards off and the hatch", () => {
  const lockDir = tempDir();
  const run = (env, input = {}) => spawnSync(process.execPath, [heavyScript], { cwd: repoRoot, env: { ...env, GRAVITYPORT_HEAVY_LOCK_DIR: lockDir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...input });
  const refused = run({ ...cleanEnv(), ...guardsOn, CLAUDECODE: "1" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /queue script/);

  // A lock whose pid is this test process: the script is its child, so it passes.
  writeFileSync(join(lockDir, "pid"), String(process.pid));
  assert.equal(run({ ...cleanEnv(), ...guardsOn, CLAUDECODE: "1" }).status, 0);

  // A lock held by an unrelated live process does not help, and pid 1 never counts.
  const stranger = spawnSync("sh", ["-c", "sleep 30 & echo $!"], { encoding: "utf8" }).stdout.trim();
  try {
    writeFileSync(join(lockDir, "pid"), stranger);
    assert.equal(run({ ...cleanEnv(), ...guardsOn, CLAUDECODE: "1" }).status, 1);
  } finally {
    try { process.kill(Number(stranger)); } catch { /* already gone */ }
  }
  writeFileSync(join(lockDir, "pid"), "1");
  assert.equal(run({ ...cleanEnv(), ...guardsOn, CLAUDECODE: "1" }).status, 1);
  assert.equal(run({ ...cleanEnv(), ...guardsOn, CLAUDECODE: "1", GRAVITYPORT_SKIP_HEAVY_LOCK: "1" }).status, 0);
  assert.equal(run({ ...cleanEnv(), CLAUDECODE: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "gravityport.localGuards", GIT_CONFIG_VALUE_0: "false" }).status, 0);
});

test("heavy run: the full suite, e2e and packaging chains run the guard first; the MCP sub-suite has no pre-hook", () => {
  const scripts = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).scripts;
  for (const name of ["pretest", "pretest:e2e", "predesktop:package", "predesktop:package:x64", "predesktop:package:windows"]) {
    assert.match(scripts[name], /^node scripts\/guard-heavy-run\.mjs && /, name);
  }
  const mcpScripts = JSON.parse(readFileSync(join(repoRoot, "packages", "gravityport-mcp", "package.json"), "utf8")).scripts;
  assert.equal(mcpScripts.pretest, undefined, "`npm test --prefix packages/gravityport-mcp` must not be refused a second time");
  assert.equal(scripts.test.includes("guard-heavy-run"), false, "single-file `node --test` runs never go through npm");
});

// ---- 8. commit messages ----

test("commit message: conventional English first lines pass", () => {
  for (const message of [
    "feat: add a thing",
    "fix(library): keep tags after a note edit\n\nbody 中文 is fine here",
    "chore(release): GravityPort 0.3.20 and Web Capture 0.15.54",
    "docs(release-notes)!: describe the change",
    "# a comment first\n\ntest(e2e): cover the flow",
    "Merge pull request #1 from x/y",
    "Merge branch 'main' into feature",
    'Revert "feat: add a thing"',
    "fixup! feat: add a thing",
    "squash! fix: a thing",
  ]) assert.equal(evaluateCommitMessage({ localGuards: true, message }).allowed, true, message);
});

test("commit message: refused when the format is wrong or the first line has Chinese", () => {
  for (const message of ["add a thing", "feat add a thing", "Feat: add a thing", "feat:no space", "feat(): empty scope", "wip: stuff", "", "# only a comment", "feat: 修复导入", "修复: 导入问题", "fix: add a thing，again"]) {
    const decision = evaluateCommitMessage({ localGuards: true, message });
    assert.equal(decision.allowed, false, message);
  }
  assert.match(evaluateCommitMessage({ localGuards: true, message: "feat: 修复" }).problems.join(" "), /English/);
  assert.equal(firstMessageLine("\n# c\n\nfix: a\nbody"), "fix: a");
});

test("commit message: a version change needs a release commit", () => {
  const bump = (message) => evaluateCommitMessage({ localGuards: true, message, versionChanged: true });
  assert.equal(bump("fix: tweak").allowed, false);
  assert.match(bump("fix: tweak").problems.join(" "), /package\.json/);
  assert.equal(bump("chore(release): GravityPort 0.3.20").allowed, true);
  assert.equal(evaluateCommitMessage({ localGuards: true, message: "fix: tweak", versionChanged: false }).allowed, true);
  const message = commitRefusal(bump("fix: tweak").problems, "fix: tweak");
  assert.match(message, /Day-to-day development does not bump the version/);
  assert.match(message, /npm run release:prepare/);
});

test("commit message: guards off or the hatch set means no check at all", () => {
  assert.equal(evaluateCommitMessage({ localGuards: false, message: "任意内容", versionChanged: true }).allowed, true);
  assert.equal(evaluateCommitMessage({ localGuards: true, env: { GRAVITYPORT_SKIP_COMMIT_MSG_GUARD: "1" }, message: "任意内容", versionChanged: true }).allowed, true);
  assert.equal(evaluateCommitMessage({ localGuards: true, env: { GRAVITYPORT_SKIP_COMMIT_MSG_GUARD: "0" }, message: "任意内容" }).allowed, false);
});

test("commit message: the real hook in a temporary repository rejects, accepts and ignores as designed", () => {
  const repo = tempDir();
  git(repo, "init", "-q");
  mkdirSync(join(repo, ".githooks"));
  mkdirSync(join(repo, "scripts"));
  for (const file of ["guard-commit-message.mjs", "local-guards.mjs"]) writeFileSync(join(repo, "scripts", file), readFileSync(join(repoRoot, "scripts", file)));
  writeFileSync(join(repo, ".githooks", "commit-msg"), readFileSync(join(repoRoot, ".githooks", "commit-msg")));
  chmodSync(join(repo, ".githooks", "commit-msg"), 0o755);
  git(repo, "config", "core.hooksPath", ".githooks");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@example.com");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
  git(repo, "add", ".");
  const commit = (message, env = {}) => spawnSync("git", ["commit", "-q", "--allow-empty", "-m", message], { cwd: repo, env: { ...cleanEnv(), ...env }, encoding: "utf8" });

  assert.equal(commit("first thing", guardsOn).status, 1, "bad format refused");
  assert.match(commit("修复 something", guardsOn).stderr, /English/);
  assert.equal(commit("first thing").status, 0, "guards off: anything goes");
  assert.equal(commit("fix: second thing", guardsOn).status, 0);

  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", version: "1.0.1" }));
  git(repo, "add", "package.json");
  const refused = commit("fix: third thing", guardsOn);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /release:prepare/);
  assert.equal(commit("chore(release): GravityPort 1.0.1", guardsOn).status, 0);
});

test("commit message: the public contribution guide does not demand it, so the check stays machine-local", () => {
  const guide = readFileSync(join(repoRoot, "CONTRIBUTING.md"), "utf8");
  assert.equal(/conventional commit/i.test(guide), false, "if CONTRIBUTING starts to require it, drop the localGuards condition");
});

// ---- 14. default real library tripwire ----

test("default library: the test preload turns the tripwire on", () => {
  assert.equal(process.env[FORBID_DEFAULT_LIBRARY_ENV], "1");
});

test("default library: refuses the real default folders only when the variable is 1", () => {
  const home = tempDir();
  const on = { [FORBID_DEFAULT_LIBRARY_ENV]: "1" };
  for (const name of ["GravityPort Library", "MOSA Library"]) {
    assert.throws(() => assertDefaultLibraryAllowed(join(home, name), { env: on, realHomeDir: home }), /explicit temporary libraryDir/);
  }
  assert.doesNotThrow(() => assertDefaultLibraryAllowed(join(home, "GravityPort Library"), { env: {}, realHomeDir: home }), "variable unset");
  assert.doesNotThrow(() => assertDefaultLibraryAllowed(join(home, "GravityPort Library"), { env: { [FORBID_DEFAULT_LIBRARY_ENV]: "0" }, realHomeDir: home }));
  assert.doesNotThrow(() => assertDefaultLibraryAllowed(join(tempDir(), "lib"), { env: on, realHomeDir: home }), "a temporary library");
  assert.doesNotThrow(() => assertDefaultLibraryAllowed(join(home, "GravityPort Library", "sub"), { env: on, realHomeDir: home }));
});

test("default library: the shared resolver throws for the real home but not for a temporary home", () => {
  const real = process.env.HOME;
  const prior = process.env[FORBID_DEFAULT_LIBRARY_ENV];
  try {
    process.env[FORBID_DEFAULT_LIBRARY_ENV] = "1";
    assert.throws(() => resolveLibraryLocation({ homeDir: real }), /Refusing to open the real library/);
    assert.doesNotThrow(() => resolveLibraryLocation({ homeDir: tempDir() }));
    assert.equal(resolveLibraryLocation({ homeDir: real, envLibraryDir: join(tempDir(), "lib") }).source, "env");
    delete process.env[FORBID_DEFAULT_LIBRARY_ENV];
    assert.doesNotThrow(() => resolveLibraryLocation({ homeDir: real, allowCreate: true }), "product behavior is unchanged without the variable");
  } finally {
    if (prior === undefined) delete process.env[FORBID_DEFAULT_LIBRARY_ENV]; else process.env[FORBID_DEFAULT_LIBRARY_ENV] = prior;
  }
});

test("default library: the store without a libraryDir is refused before touching anything; with one it opens", () => {
  assert.throws(() => createSqliteAssetStore({ projectRoot: tempDir() }), /Refusing to open the real library/);
  const projectRoot = tempDir();
  const store = createSqliteAssetStore({ projectRoot, libraryDir: join(projectRoot, "library") });
  assert.ok(store);
  store.close?.();
});
