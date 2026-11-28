// Jimeng delete sync was removed on 2026-11-28: deleting a work on the Jimeng
// site no longer moves anything in GravityPort. These tests pin down what is
// left on purpose — the answer older extensions get, the cleanup an extension
// update runs — and that nothing observes the site's delete call any more.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { createAssetStore } from "../lib/asset-store.mjs";
import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { isolatedSourceOptions } from "./helpers/isolated-sources.mjs";
import { createBackgroundHarness } from "./helpers/background-harness.mjs";

const CLIENT_TOKEN = "mosa_jimeng_delete_removed_client_token_0123456789abcdef";
const CAPTURE_TOKEN = "mosa_jimeng_delete_removed_capture_token";

test("older extensions reporting Jimeng deletions get 410 and nothing else changes; the settings endpoints are gone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mosa-jimeng-delete-removed-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const libraryDir = join(root, "library");
  await mkdir(libraryDir, { recursive: true });
  const seedStore = createAssetStore({
    projectRoot: root,
    managerDir: root,
    libraryDir,
    explicitLibraryDir: libraryDir,
    assetsRoot: join(libraryDir, "assets"),
  });
  await seedStore.ensureProject("default");
  seedStore.close();

  const runtime = await startMosaRuntime({
    port: 0,
    projectRoot: root,
    libraryDir,
    assetsRoot: join(libraryDir, "assets"),
    ...isolatedSourceOptions(root),
    clientToken: CLIENT_TOKEN,
    webCaptureToken: CAPTURE_TOKEN,
    maintenanceStartDelayMs: 50,
  });
  t.after(() => runtime.stop());

  const report = (headers) => fetch(`${runtime.url}/api/ingest/web-capture-provider-deletions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ provider: "jimeng", items: [{ recordId: "rec-1", itemId: "7700970082708600071" }] }),
  });
  // 0.15.52 and earlier drop a queued notice on any 4xx except 401/403/408/425/429.
  const paired = await report({ authorization: `Bearer ${CAPTURE_TOKEN}` });
  assert.equal(paired.status, 410);
  assert.match((await paired.json()).error, /removed/);
  const unpaired = await report({});
  assert.equal(unpaired.status, 401, "an unpaired caller is still refused at the token check");

  for (const method of ["GET", "POST"]) {
    const settings = await fetch(`${runtime.url}/api/web-capture/provider-deletion-settings`, {
      method,
      headers: { "x-mosa-client-token": CLIENT_TOKEN, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
      ...(method === "POST" ? { body: JSON.stringify({ jimengDeleteSyncEnabled: true }) } : {}),
    });
    assert.equal(settings.status, 404, `${method} provider-deletion-settings no longer exists`);
  }
});

test("an extension update clears the deletion notices earlier versions queued", async () => {
  const harness = await createBackgroundHarness();
  harness.localStore.set("mosaDeletionQueueV1", [{ provider: "jimeng", recordId: "rec-1", itemId: "1", queuedAt: Date.now() }]);
  await harness.triggerInstalled({ reason: "update", previousVersion: "0.15.52" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.localStore.has("mosaDeletionQueueV1"), false);
});

test("the extension no longer watches Jimeng's delete call or reports deletions", async () => {
  const read = (name) => readFile(new URL(`../extensions/chatgpt-web-capture/${name}`, import.meta.url), "utf8");
  const [hook, provider, background] = await Promise.all([read("jimeng-page-hook.js"), read("provider-jimeng.js"), read("background.js")]);
  assert.doesNotMatch(hook, /remove_history|deletion-observed/);
  assert.doesNotMatch(provider, /reportProviderDeletions|deletion-observed/);
  assert.doesNotMatch(background, /reportProviderDeletions|web-capture-provider-deletions/);
});
