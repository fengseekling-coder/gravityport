import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { createDirectoryWatch, isExistingDirectory } from "../lib/directory-watch.js";

// Task 473: these tests never start a real fs.watch. A fake watchImpl records
// every call and hands back an EventEmitter that counts close() calls, which is
// all createDirectoryWatch relies on.
function fakeWatchImpl({ onCall } = {}) {
  const calls = [];
  const watchers = [];
  const impl = (root, options, listener) => {
    calls.push({ root, options, listener });
    onCall?.(root);
    const watcher = Object.assign(new EventEmitter(), { closed: 0, close() { this.closed += 1; } });
    watchers.push(watcher);
    return watcher;
  };
  return { impl, calls, watchers };
}

async function tempRoot(t, name) {
  const base = await mkdtemp(join(tmpdir(), `mosa-directory-watch-${name}-`));
  deferTestPathRemoval(base, { recursive: true, force: true });
  return join(base, "watched");
}

test("a missing root is not watched and watch() is never called for it", async (t) => {
  const root = await tempRoot(t, "missing");
  const fake = fakeWatchImpl();
  const directoryWatch = createDirectoryWatch(root, () => {}, { watchImpl: fake.impl });
  assert.equal(directoryWatch.ensure(), false);
  assert.equal(directoryWatch.watching, false);
  assert.equal(fake.calls.length, 0);
});

test("watches an existing root recursively and passes the listener through", async (t) => {
  const root = await tempRoot(t, "existing");
  await mkdir(root, { recursive: true });
  const fake = fakeWatchImpl();
  const listener = () => {};
  const directoryWatch = createDirectoryWatch(root, listener, { watchImpl: fake.impl });
  assert.equal(directoryWatch.ensure(), true);
  assert.equal(directoryWatch.watching, true);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].root, root);
  assert.deepEqual(fake.calls[0].options, { recursive: true });
  assert.equal(fake.calls[0].listener, listener);
  // ensure() on a healthy watcher keeps it.
  assert.equal(directoryWatch.ensure(), true);
  assert.equal(fake.calls.length, 1);
});

test("a watcher returned for a root that vanished during watch() is closed and not counted", async (t) => {
  const root = await tempRoot(t, "vanished");
  await mkdir(root, { recursive: true });
  // Some platforms hand back an inert watcher instead of throwing when the
  // root is gone. Here the root disappears inside the watch() call itself.
  const fake = fakeWatchImpl({ onCall: (watchRoot) => rmSync(watchRoot, { recursive: true, force: true }) });
  const directoryWatch = createDirectoryWatch(root, () => {}, { watchImpl: fake.impl });
  assert.equal(directoryWatch.ensure(), false);
  assert.equal(directoryWatch.watching, false);
  assert.equal(fake.watchers.length, 1);
  assert.equal(fake.watchers[0].closed, 1, "the inert watcher is closed, not leaked");
});

test("drops the watcher when the root is removed and arms a new one when it returns", async (t) => {
  const root = await tempRoot(t, "lifecycle");
  await mkdir(root, { recursive: true });
  const fake = fakeWatchImpl();
  const directoryWatch = createDirectoryWatch(root, () => {}, { watchImpl: fake.impl });
  assert.equal(directoryWatch.ensure(), true);

  await rmdir(root);
  assert.equal(directoryWatch.watching, true, "nothing notices until the next ensure()");
  assert.equal(directoryWatch.ensure(), false);
  assert.equal(directoryWatch.watching, false);
  assert.equal(fake.watchers[0].closed, 1);
  assert.equal(fake.calls.length, 1, "no new watch() while the root is missing");

  await mkdir(root, { recursive: true });
  assert.equal(directoryWatch.ensure(), true);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.watchers[1].closed, 0);
});

test("a root that is a file is not a directory to watch", async (t) => {
  const root = await tempRoot(t, "file");
  await mkdir(join(root, ".."), { recursive: true });
  await writeFile(root, "not a directory");
  assert.equal(isExistingDirectory(root), false);
  const fake = fakeWatchImpl();
  const directoryWatch = createDirectoryWatch(root, () => {}, { watchImpl: fake.impl });
  assert.equal(directoryWatch.ensure(), false);
  assert.equal(fake.calls.length, 0);
});

test("a watch() that throws leaves it unarmed, and the next ensure() tries again", async (t) => {
  const root = await tempRoot(t, "throws");
  await mkdir(root, { recursive: true });
  let failures = 1;
  const fake = fakeWatchImpl({ onCall: () => { if (failures > 0) { failures -= 1; throw Object.assign(new Error("too many watchers"), { code: "EMFILE" }); } } });
  const directoryWatch = createDirectoryWatch(root, () => {}, { watchImpl: fake.impl });
  assert.equal(directoryWatch.ensure(), false);
  assert.equal(directoryWatch.ensure(), true);
  assert.equal(fake.calls.length, 2);
});

test("an error event unarms the watcher; a late error from a replaced watcher does not", async (t) => {
  const root = await tempRoot(t, "error");
  await mkdir(root, { recursive: true });
  const fake = fakeWatchImpl();
  const directoryWatch = createDirectoryWatch(root, () => {}, { watchImpl: fake.impl });
  directoryWatch.ensure();
  fake.watchers[0].emit("error", new Error("watch failed"));
  assert.equal(directoryWatch.watching, false);
  assert.equal(fake.watchers[0].closed, 1);

  assert.equal(directoryWatch.ensure(), true);
  fake.watchers[0].emit("error", new Error("late error from the first watcher"));
  assert.equal(directoryWatch.watching, true, "the replacement watcher is still armed");
  assert.equal(fake.watchers[1].closed, 0);
});

test("close() closes the watcher once and leaves it unarmed", async (t) => {
  const root = await tempRoot(t, "close");
  await mkdir(root, { recursive: true });
  const fake = fakeWatchImpl();
  const directoryWatch = createDirectoryWatch(root, () => {}, { watchImpl: fake.impl });
  directoryWatch.ensure();
  directoryWatch.close();
  directoryWatch.close();
  assert.equal(directoryWatch.watching, false);
  assert.equal(fake.watchers[0].closed, 1);
});
