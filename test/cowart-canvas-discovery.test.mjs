import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, watch } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCowartCanvasDiscovery, discoverCowartProjectsFromCodexSessions } from "../lib/cowart-canvas-discovery.js";

test("discovers only projects with a real Cowart launch call and canvas marker", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-discovery-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const nativeProject = join(root, "native-project");
  const fallbackProject = join(root, "fallback-project");
  const incidentalProject = join(root, "incidental-project");
  await Promise.all([
    writeCanvasMarker(nativeProject),
    writeCanvasMarker(fallbackProject),
    writeCanvasMarker(incidentalProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  await Promise.all([
    writeSession(join(sessionsDir, "native.jsonl"), nativeProject, {
      type: "mcp_tool_call",
      name: "mcp__cowart_mcp__render_cowart_canvas_widget",
      arguments: JSON.stringify({ projectDir: nativeProject }),
    }),
    writeSession(join(sessionsDir, "fallback.jsonl"), fallbackProject, {
      type: "custom_tool_call",
      name: "exec",
      arguments: `const result = await tools.exec_command({cmd:"./scripts/start-canvas.sh ${fallbackProject}",workdir:"${fallbackProject}"});`,
    }),
    writeSession(join(sessionsDir, "incidental.jsonl"), incidentalProject, {
      type: "custom_tool_call",
      name: "exec",
      arguments: "const result = await tools.exec_command({cmd:\"rg -n start-canvas.sh .\"});",
    }),
  ]);

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  const canonicalNativeProject = await realpath(nativeProject);
  const canonicalFallbackProject = await realpath(fallbackProject);
  assert.deepEqual(
    new Set(discovered.map((entry) => entry.projectDir)),
    new Set([canonicalNativeProject, canonicalFallbackProject]),
  );
  assert.equal(discovered.every((entry) => entry.canvasDir === join(entry.projectDir, "canvas")), true);
});

test("discovers project from structured JSON arguments with workdir and no turn_context.cwd", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-workdir-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const workdirProject = join(root, "workdir-project");
  await Promise.all([
    writeCanvasMarker(workdirProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  // Session with NO turn_context -- the project dir is only in structured
  // JSON arguments as { cmd, workdir }.
  await writeFile(join(sessionsDir, "workdir-only.jsonl"), [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        arguments: JSON.stringify({
          cmd: "./scripts/start-canvas.sh",
          workdir: workdirProject,
        }),
      },
    }),
  ].join("\n") + "\n", "utf8");

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  const canonicalWorkdirProject = await realpath(workdirProject);
  assert.deepEqual(
    discovered.map((entry) => entry.projectDir),
    [canonicalWorkdirProject],
  );
  assert.equal(discovered[0].canvasDir, join(canonicalWorkdirProject, "canvas"));
});

test("discovers project from structured JSON arguments with cwd and no turn_context.cwd", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-cwd-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const cwdProject = join(root, "cwd-project");
  await Promise.all([
    writeCanvasMarker(cwdProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  await writeFile(join(sessionsDir, "cwd-only.jsonl"), [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        arguments: JSON.stringify({
          cmd: "./scripts/start-canvas.sh",
          cwd: cwdProject,
        }),
      },
    }),
  ].join("\n") + "\n", "utf8");

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  const canonicalCwdProject = await realpath(cwdProject);
  assert.deepEqual(
    discovered.map((entry) => entry.projectDir),
    [canonicalCwdProject],
  );
});

test("does not discover project when cmd only mentions start-canvas.sh in a search", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-falsepos-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const searchProject = join(root, "search-project");
  await Promise.all([
    writeCanvasMarker(searchProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  // The cmd is a search/rg command that merely mentions start-canvas.sh as
  // a search term -- this must NOT be treated as a launch.
  await writeFile(join(sessionsDir, "search-mention.jsonl"), [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        arguments: JSON.stringify({
          cmd: "rg -n start-canvas.sh .",
          workdir: searchProject,
        }),
      },
    }),
  ].join("\n") + "\n", "utf8");

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  assert.equal(discovered.length, 0);
});

test("does not discover project when arguments mention start-canvas.sh in a comment or string", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-comment-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const commentProject = join(root, "comment-project");
  await Promise.all([
    writeCanvasMarker(commentProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  // The cmd is an echo/comment that mentions start-canvas.sh -- not a launch.
  await writeFile(join(sessionsDir, "comment-mention.jsonl"), [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        arguments: JSON.stringify({
          cmd: 'echo "run start-canvas.sh to open canvas"',
          workdir: commentProject,
        }),
      },
    }),
  ].join("\n") + "\n", "utf8");

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  assert.equal(discovered.length, 0);
});

test("discovered project is the projectDir even when workdir and cwd point to other canvas-bearing projects", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-priority-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const projectDirProject = join(root, "projectdir-project");
  const workdirProject = join(root, "workdir-project");
  const cwdProject = join(root, "cwd-project");
  // All three have a Cowart marker so the test would only show wrong-priority
  // picks if the function returned multiple fields.
  await Promise.all([
    writeCanvasMarker(projectDirProject),
    writeCanvasMarker(workdirProject),
    writeCanvasMarker(cwdProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  await writeFile(join(sessionsDir, "priority.jsonl"), [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        arguments: JSON.stringify({
          cmd: "./scripts/start-canvas.sh",
          projectDir: projectDirProject,
          workdir: workdirProject,
          cwd: cwdProject,
        }),
      },
    }),
  ].join("\n") + "\n", "utf8");

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  const canonicalProjectDirProject = await realpath(projectDirProject);
  assert.deepEqual(
    discovered.map((entry) => entry.projectDir),
    [canonicalProjectDirProject],
    "expected only the projectDir project to be discovered",
  );
});

test("falls back to workdir when projectDir is missing and cwd points to another canvas", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-workdir-fallback-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const workdirProject = join(root, "workdir-project");
  const cwdProject = join(root, "cwd-project");
  await Promise.all([
    writeCanvasMarker(workdirProject),
    writeCanvasMarker(cwdProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  await writeFile(join(sessionsDir, "workdir-fallback.jsonl"), [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        arguments: JSON.stringify({
          cmd: "./scripts/start-canvas.sh",
          workdir: workdirProject,
          cwd: cwdProject,
        }),
      },
    }),
  ].join("\n") + "\n", "utf8");

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  const canonicalWorkdirProject = await realpath(workdirProject);
  assert.deepEqual(
    discovered.map((entry) => entry.projectDir),
    [canonicalWorkdirProject],
    "expected only the workdir project to be discovered when projectDir is absent",
  );
});

test("regex fallback on an un-stringified JS call still picks only the first valid field by priority", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-js-priority-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const projectDirProject = join(root, "projectdir-project");
  const workdirProject = join(root, "workdir-project");
  const cwdProject = join(root, "cwd-project");
  await Promise.all([
    writeCanvasMarker(projectDirProject),
    writeCanvasMarker(workdirProject),
    writeCanvasMarker(cwdProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);

  // The Codex session records the raw source of the tool call verbatim.
  // parseArguments() cannot turn an un-stringified JS expression into a
  // structured object, so the extractor must consult `source` via the
  // projectDir > workdir > cwd regex fallback.  All three directories
  // have valid Cowart markers; the test only passes if the regex
  // fallback honours the same priority order and stops at projectDir.
  const jsExpression = [
    "const result = await tools.exec_command({",
    `  cmd:"./scripts/start-canvas.sh",`,
    `  projectDir:"${projectDirProject}",`,
    `  workdir:"${workdirProject}",`,
    `  cwd:"${cwdProject}"`,
    "});",
  ].join("\n");

  await writeFile(join(sessionsDir, "js-call-priority.jsonl"), [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        arguments: jsExpression,
      },
    }),
  ].join("\n") + "\n", "utf8");

  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true });
  const canonicalProjectDirProject = await realpath(projectDirProject);
  assert.deepEqual(
    discovered.map((entry) => entry.projectDir),
    [canonicalProjectDirProject],
    "expected regex fallback to discover only the projectDir project",
  );
});

test("skips an unreadable session file without failing the whole discovery round", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-unreadable-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const goodProject = join(root, "good-project");
  const blockedProject = join(root, "blocked-project");
  await Promise.all([
    writeCanvasMarker(goodProject),
    writeCanvasMarker(blockedProject),
    mkdir(sessionsDir, { recursive: true }),
  ]);
  await writeSession(join(sessionsDir, "good.jsonl"), goodProject, {
    type: "mcp_tool_call",
    name: "mcp__cowart_mcp__render_cowart_canvas_widget",
    arguments: JSON.stringify({ projectDir: goodProject }),
  });
  // 一个读不了的会话文件（权限 000，测完恢复权限再清理），里面也带着一次
  // 合法 launch：整轮发现不能因为它作废，它自己也不能进缓存。
  const blockedPath = join(sessionsDir, "blocked.jsonl");
  await writeSession(blockedPath, blockedProject, {
    type: "mcp_tool_call",
    name: "mcp__cowart_mcp__render_cowart_canvas_widget",
    arguments: JSON.stringify({ projectDir: blockedProject }),
  });
  await chmod(blockedPath, 0o000);
  t.after(async () => { await chmod(blockedPath, 0o644).catch(() => {}); });

  const cache = new Map();
  const discovered = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true, cache });
  const canonicalGoodProject = await realpath(goodProject);
  assert.deepEqual(discovered.map((entry) => entry.projectDir), [canonicalGoodProject]);

  // 下一轮还会再试读不了的文件（没写进缓存），整轮仍然只出好文件的项目。
  const second = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true, cache });
  assert.deepEqual(second.map((entry) => entry.projectDir), [canonicalGoodProject]);
});

async function writeCanvasMarker(projectDir) {
  const canvasDir = join(projectDir, "canvas");
  await mkdir(canvasDir, { recursive: true });
  await writeFile(join(canvasDir, "cowart-view-state.json"), "{}\n", "utf8");
}

async function writeSession(sessionPath, cwd, call) {
  await writeFile(sessionPath, [
    { type: "turn_context", payload: { cwd } },
    { type: "response_item", payload: call },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
}

// Task 473: on Linux, the recursive fs.watch of some Node 24 releases does not
// throw for a missing root — it returns a watcher that watches nothing.
// Discovery used to watch the Codex sessions root once at start and never
// again, so a root that appeared later was only ever polled.
test("discovery does not report a watcher for a missing sessions root and follows the root as it comes and goes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-discovery-watch-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const watchedRoots = [];
  const inertForMissingRoot = (watchRoot, options, listener) => {
    watchedRoots.push(watchRoot);
    if (existsSync(watchRoot)) return watch(watchRoot, options, listener);
    return Object.assign(new EventEmitter(), { close() {} });
  };
  const discovery = createCowartCanvasDiscovery({ sessionsDir, onDiscover: async () => ({}), debounceMs: 10, pollIntervalMs: 60_000, watchImpl: inertForMissingRoot });
  t.after(() => discovery.stop());

  const started = await discovery.start();
  assert.equal(started.enabled, true);
  assert.equal(started.polling, true);
  assert.equal(started.watching, false, "no directory, so nothing is being watched");
  assert.deepEqual(watchedRoots, []);

  await mkdir(sessionsDir, { recursive: true });
  await discovery.reconcile();
  assert.equal(discovery.status().watching, true);
  assert.equal(watchedRoots.length, 1);

  await rm(sessionsDir, { recursive: true, force: true });
  await discovery.reconcile();
  assert.equal(discovery.status().watching, false, "a removed root is not being watched");

  discovery.stop();
  await mkdir(sessionsDir, { recursive: true });
  await discovery.reconcile();
  assert.equal(discovery.status().watching, false, "a stopped discovery does not re-arm on a direct scan");
});

// The runtime waits for the first scan before it releases the library, and that
// scan reads two weeks of Codex sessions: a stop has to reach into the file.
test("a discovery scan told to stop leaves the file it was reading and keeps no result for it", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-discovery-cut-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  const project = join(root, "project");
  await Promise.all([writeCanvasMarker(project), mkdir(sessionsDir, { recursive: true })]);
  const launch = JSON.stringify({ type: "response_item", payload: { type: "mcp_tool_call", name: "mcp__cowart_mcp__render_cowart_canvas_widget", arguments: JSON.stringify({ projectDir: project }) } });
  await writeFile(join(sessionsDir, "long.jsonl"), `${launch}\n${"{}\n".repeat(5_000)}`);

  const cache = new Map();
  let checks = 0;
  const cut = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true, cache, shouldContinue: () => (checks += 1) <= 10 });
  assert.deepEqual(cut, []);
  assert.equal(cache.size, 0, "a half-read session is read again next time");
  assert.ok(checks < 20, `the scan went on for ${checks} checks after it was told to stop`);

  const whole = await discoverCowartProjectsFromCodexSessions({ sessionsDir, fullScan: true, cache });
  assert.deepEqual(whole.map((entry) => entry.projectDir), [await realpath(project)]);
});

for (const how of ["stop()", "the runtime's signal"]) {
  test(`${how} during the first scan drops its findings and arms nothing`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "mosa-cowart-discovery-abort-"));
    deferTestPathRemoval(root, { recursive: true, force: true });
    const sessionsDir = join(root, "sessions");
    const project = join(root, "project");
    await Promise.all([writeCanvasMarker(project), mkdir(sessionsDir, { recursive: true })]);
    await writeSession(join(sessionsDir, "native.jsonl"), project, {
      type: "mcp_tool_call",
      name: "mcp__cowart_mcp__render_cowart_canvas_widget",
      arguments: JSON.stringify({ projectDir: project }),
    });
    const abort = new AbortController();
    const added = [];
    const discovery = createCowartCanvasDiscovery({ sessionsDir, signal: abort.signal, onDiscover: async ({ projectDir }) => { added.push(projectDir); return {}; }, debounceMs: 10, pollIntervalMs: 60_000 });
    t.after(() => discovery.stop());

    const starting = discovery.start();
    if (how === "stop()") discovery.stop();
    else abort.abort();
    const status = await starting;
    assert.deepEqual(added, [], "no project is added while the runtime shuts down");
    assert.equal(status.enabled, false);
    assert.equal(status.polling, false);
    assert.equal(status.watching, false);
    assert.equal(status.lastError, null, "stopping is not a scan failure");
  });
}

test("stopping discovery during its first scan leaves nothing armed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-cowart-discovery-stop-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const discovery = createCowartCanvasDiscovery({ sessionsDir, onDiscover: async () => ({}), debounceMs: 10, pollIntervalMs: 60_000 });
  t.after(() => discovery.stop());

  const starting = discovery.start();
  discovery.stop();
  const status = await starting;
  assert.equal(status.enabled, false);
  assert.equal(status.polling, false, "no poller after stop()");
  assert.equal(status.watching, false, "no watcher after stop()");
});
