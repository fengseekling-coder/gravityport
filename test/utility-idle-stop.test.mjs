import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import sharp from "sharp";
import { createDerivativeProcessor, DERIVATIVE_PROCESSOR_IDLE_MS } from "../lib/derivative-worker.js";
import { createImageDecodeClient, IMAGE_DECODER_IDLE_MS } from "../lib/image-decode-client.js";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

// 2026-12 memory audit: each parked image child (decoder, derivative
// processor) kept 25–55 MB for the life of the App. Both now stop after an
// idle period and the next request starts a fresh child.

const SILENT_WORKER = fileURLToPath(new URL("./fixtures/image-decode-silent-worker.mjs", import.meta.url));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function writeImage(root, name) {
  const path = join(root, name);
  await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 74, g: 127, b: 181 } } }).png().toFile(path);
  return path;
}

test("image children stop after one idle minute by default", () => {
  assert.equal(IMAGE_DECODER_IDLE_MS, 60_000);
  assert.equal(DERIVATIVE_PROCESSOR_IDLE_MS, 60_000);
});

test("an idle image decoder child exits and the next request starts a new one", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-decoder-idle-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const imagePath = await writeImage(root, "idle.png");
  const client = createImageDecodeClient({ idleMs: 150 });
  try {
    const first = await client.metadata(imagePath);
    assert.equal(first.width, 64);
    const firstPid = client.pid;
    assert.ok(firstPid, "the first request starts a child");
    await waitFor(() => client.pid === null && !alive(firstPid), 5000, "the idle decoder child to exit");

    // A planned stop is not a crash: the same input decodes again.
    const second = await client.metadata(imagePath);
    assert.equal(second.width, 64);
    assert.ok(client.pid && client.pid !== firstPid, "a fresh child serves the next request");
  } finally {
    await client.close();
  }
});

test("the idle stop never interrupts a request that is still pending", async () => {
  const client = createImageDecodeClient({ workerPath: SILENT_WORKER, timeoutMs: 900, idleMs: 50 });
  try {
    const request = client.metadata(Buffer.from("never answered"));
    const outcome = request.then(() => "resolved", (error) => error.code);
    await waitFor(() => client.pid !== null, 5000, "the silent child to start");
    const pid = client.pid;
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    assert.ok(alive(pid), "the child keeps running while a request is pending");
    assert.equal(await outcome, "IMAGE_DECODER_TIMEOUT", "the request ends through its own timeout");
  } finally {
    await client.close();
  }
});

test("an idle derivative processor child exits and the next job starts a new one", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-processor-idle-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const processor = createDerivativeProcessor({ idleMs: 150 });
  const job = (name) => ({
    original_path: join(root, `${name}.png`),
    previewPath: join(root, `${name}-preview.webp`),
    mediumPath: join(root, `${name}-medium.webp`),
    thumbnailPath: join(root, `${name}-thumb.webp`),
  });
  try {
    await writeImage(root, "one.png");
    await writeImage(root, "two.png");
    const first = await processor.process(job("one"));
    assert.equal(first.width, 64);
    const firstPid = processor.pid;
    assert.ok(firstPid);
    await waitFor(() => processor.pid === null && !alive(firstPid), 5000, "the idle processor child to exit");

    const second = await processor.process(job("two"));
    assert.equal(second.width, 64);
    assert.ok((await stat(job("two").thumbnailPath)).size > 0);
    assert.ok(processor.pid && processor.pid !== firstPid, "a fresh child serves the next job");
  } finally {
    await processor.close();
  }
});
