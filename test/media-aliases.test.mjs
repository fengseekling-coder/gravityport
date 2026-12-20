import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { createAssetStore, mimeTypeForFile } from "../lib/asset-store.mjs";
import { processDerivativeJob } from "../lib/derivative-worker.js";
import { assertMediaSignature } from "../lib/media-signature.mjs";
import { startMosaRuntime } from "../lib/mosa-runtime.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

const svg = '<!--' + 'a'.repeat(10000) + '--><svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><rect width="24" height="12" fill="red"/></svg>';

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "mosa-formats-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const generated = join(root, "generated-images");
  await mkdir(generated);
  return { root, generated, libraryDir: join(root, "library") };
}

test("JPEG aliases and compressed SVG import, derive and serve their original image", async (t) => {
  const { root, generated, libraryDir } = await workspace();
  const store = createAssetStore({ projectRoot: root, managerDir: join(root, "mosa"), libraryDir });
  const originals = [];
  try {
    for (const extension of [".JFIF", ".jpe", ".svgz"]) {
      const vector = extension === ".svgz";
      const imagePath = join(generated, "sample" + extension);
      const bytes = vector ? gzipSync(svg) : await sharp({
        create: { width: 24, height: 12, channels: 3, background: extension === ".jpe" ? "red" : "green" },
      }).jpeg().toBuffer();
      await writeFile(imagePath, bytes);
      const asset = await store.createAsset({ imagePath });
      const mime = vector ? "image/svg+xml" : "image/jpeg";
      assert.equal(mimeTypeForFile(asset.asset), mime);
      assert.equal(asset.business_fields.width, 24);
      const job = {
        original_path: asset.image_path,
        thumbnailPath: join(root, asset.id + "-thumb.webp"),
        mediumPath: join(root, asset.id + "-medium.webp"),
        previewPath: join(root, asset.id + "-preview.webp"),
      };
      const result = await processDerivativeJob({ async completeDerivativeJob() {} }, job);
      assert.equal(result.ok, true, result.error);
      for (const [path, edge] of [[job.thumbnailPath, 400], [job.mediumPath, 960], [job.previewPath, 1600]]) {
        assert.equal((await sharp(path).metadata()).width, vector ? edge : 24);
      }
      originals.push({ name: asset.asset, mime, bytes, vector });
    }
  } finally {
    store.close();
  }
  const runtime = await startMosaRuntime({
    port: 0, projectRoot: root, libraryDir, assetsRoot: join(root, "assets"), generatedImagesDir: generated,
    codexImagesDir: join(root, "codex-images"), codexSessionsDir: join(root, "sessions"),
    codexThreadHistoryDir: join(root, "history"), grokSessionsDir: join(root, "grok-sessions"),
    cowartCanvasDir: join(root, "cowart-data"), cowartRegistryPath: join(root, "state", "cowart-projects.json"),
  });
  t.after(() => runtime.stop());
  for (const { name, mime, bytes, vector } of originals) {
    const url = runtime.url + "/library/default/images/" + encodeURIComponent(name);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), mime);
    if (vector) assert.equal(response.headers.get("content-encoding"), "gzip");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), vector ? Buffer.from(svg) : bytes);
    if (vector) {
      const download = await fetch(url + "?download=1");
      assert.equal(download.status, 200);
      assert.equal(download.headers.get("content-encoding"), null);
      assert.equal(download.headers.get("content-type"), "application/octet-stream");
      assert.equal(download.headers.get("content-disposition"), "attachment");
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
    }
  }
});

test("SVGZ rejects plain XML, broken or unrelated gzip data and oversized inflation", async () => {
  const { generated } = await workspace();
  const path = join(generated, "bad.svgz");
  for (const bytes of [Buffer.from(svg), gzipSync(svg).subarray(0, 16), gzipSync("text"), gzipSync(svg + " ".repeat(10 * 1024 * 1024))]) {
    await writeFile(path, bytes);
    await assert.rejects(assertMediaSignature(path, ".svgz"), { code: "IMAGE_CONTENT_NOT_MEDIA" });
  }
});
