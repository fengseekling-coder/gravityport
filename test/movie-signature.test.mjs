import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import zlib, { deflateSync } from "node:zlib";
import { assertMediaSignature, classifyMediaSignature } from "../lib/media-signature.mjs";
import {
  inspectMovie, readVideoMetadataFromBuffer, readVideoMetadataFromFile, readVideoMetadataFromFileSync,
} from "../lib/video-metadata.js";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

function atom(type, ...parts) {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8);
  header.write(type, 4);
  return Buffer.concat([header, body]);
}

async function scratch(name) {
  const root = await mkdtemp(join(tmpdir(), "mosa-movie-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  return join(root, name);
}

test("QuickTime accepts legacy atom orders and seeks past large media payloads", async () => {
  const path = await scratch("legacy.mov");
  const bytes = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "sample-72x128.mov"));
  const start = bytes.indexOf("moov") - 4;
  const moov = bytes.subarray(start, start + bytes.readUInt32BE(start));
  const mdat = atom("mdat", Buffer.alloc(8192));
  for (const atoms of [[moov, mdat], [mdat, moov], [atom("wide"), mdat, moov],
    [atom("free", Buffer.alloc(4080)), atom("ftyp", Buffer.from("qt  ")), moov],
    [atom("free"), atom("skip"), moov, mdat], [atom("skip"), moov, mdat]]) {
    const movie = Buffer.concat(atoms);
    assert.equal(classifyMediaSignature(movie.subarray(0, 4096)), "video");
    await writeFile(path, movie);
    await assertMediaSignature(path, ".mov");
  }
  for (const unknown of [atom("moov", Buffer.alloc(8)), mdat]) {
    await writeFile(path, unknown);
    assert.equal(await assertMediaSignature(path, ".mov"), null);
  }
  for (const fake of [atom("free", moov), Buffer.from("0000wide0000moov")]) {
    await writeFile(path, fake);
    await assert.rejects(assertMediaSignature(path, ".mov"), { code: "IMAGE_CONTENT_NOT_MEDIA" });
  }
});

function track(handler) {
  return atom("trak", atom("mdia", atom("hdlr", Buffer.alloc(8), Buffer.from(handler))));
}

test("MP4 rejects audio-only tracks, accepts mixed tracks even with unknown dimensions", async () => {
  const path = await scratch("audio.mp4");
  const prefix = [atom("ftyp", Buffer.from("isom")), atom("mdat", Buffer.alloc(8192))];
  await writeFile(path, Buffer.concat([...prefix, atom("moov", track("soun"))]));
  await assert.rejects(assertMediaSignature(path, ".mp4"), { code: "IMAGE_CONTENT_NOT_MEDIA", statusCode: 400 });
  await writeFile(path, Buffer.concat([...prefix, atom("moov", track("soun"), track("vide"))]));
  await assertMediaSignature(path, ".mp4");
});

test("audio is conclusive only when all tracks and the entire index are readable", async () => {
  const path = await scratch("partial.mp4");
  const audio = track("soun");
  for (const parts of [
    [audio, Buffer.alloc(1)], [audio, track("vide").subarray(0, 10)], [audio, atom("trak")],
    [atom("trak", atom("mdia")), audio], [track("????"), audio], [audio, atom("cmov", Buffer.alloc(8))],
  ]) {
    await writeFile(path, Buffer.concat([atom("ftyp", Buffer.from("isom")), atom("moov", ...parts)]));
    assert.equal(await assertMediaSignature(path, ".mp4"), null);
  }
  await writeFile(path, Buffer.concat([atom("moov", audio), atom("moov", track("vide"))]));
  assert.equal(await assertMediaSignature(path, ".mov"), null);
});

test("index read errors leave a recognized movie importable", async (t) => {
  const path = await scratch("io.mp4");
  await writeFile(path, Buffer.concat([
    atom("ftyp", Buffer.from("isom")), atom("mdat", Buffer.alloc(8192)), atom("moov", track("vide")),
  ]));
  const file = await open(path, "r");
  const prototype = Object.getPrototypeOf(file);
  await file.close();
  const read = prototype.read;
  let failed = false;
  t.mock.method(prototype, "read", async function (...args) {
    if (args[3] > 0) {
      failed = true;
      throw new Error("index unavailable");
    }
    return read.apply(this, args);
  });
  assert.equal(await assertMediaSignature(path, ".mp4"), null);
  assert.equal(failed, true);
});

function withPadding(bytes, count) {
  const start = bytes.indexOf("moov") - 4;
  assert.ok(start > 0);
  // Keep the real mdat and every chunk offset intact by padding at the tail.
  return Buffer.concat([bytes.subarray(0, start), ...Array(count).fill(atom("free")), bytes.subarray(start)]);
}

test("padding around the former box limit preserves video metadata and never admits audio", async () => {
  const path = await scratch("padded.mov");
  const movie = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "sample-72x128.mov"));
  const audio = Buffer.concat([atom("ftyp", Buffer.from("isom")), atom("mdat"),
    atom("moov", atom("trak", atom("mdia", atom("hdlr", Buffer.alloc(8), Buffer.from("soun")))))]);
  for (const count of [1021, 1022, 1023, 1025]) {
    await writeFile(path, withPadding(audio, count));
    await assert.rejects(assertMediaSignature(path, ".mp4"), { code: "IMAGE_CONTENT_NOT_MEDIA" });
    await writeFile(path, withPadding(movie, count));
    await assertMediaSignature(path, ".mov");
    assert.deepEqual(await readVideoMetadataFromFile(path), { width: 72, height: 128, durationSeconds: 2 });
  }
});

test("an exhausted scan is inconclusive even after an audio track", async () => {
  const path = await scratch("budget.mp4");
  const file = await open(path, "w+");
  try {
    const ftyp = atom("ftyp", Buffer.from("isom"));
    await file.write(ftyp);
    assert.equal((await inspectMovie(file)).track, "unknown");
    const padding = Buffer.alloc(65_535 * 8).fill(atom("free"));
    await file.write(padding);
    assert.equal((await inspectMovie(file)).track, "unknown");
    await file.write(atom("free"));
    assert.equal((await inspectMovie(file)).track, "limit");
    assert.equal(await assertMediaSignature(path, ".mp4"), null);
    await writeFile(path, Buffer.concat([ftyp, atom("moov", track("soun"), padding, track("vide"))]));
    assert.equal(await assertMediaSignature(path, ".mp4"), null);
  } finally {
    await file.close();
  }
});

test("a confirmed video returns immediately even with oversized trailing padding", async () => {
  const path = await scratch("padded.mp4");
  const movie = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "moov-late-72x128.mp4"));
  const start = movie.indexOf("moov") - 4;
  assert.equal(start + movie.readUInt32BE(start), movie.length);
  const expected = { width: 72, height: 128, durationSeconds: 2 };
  // The tail moov lets us grow its body without shifting any media chunks.
  for (const padding of [Buffer.alloc(65_536 * 8).fill(atom("free")),
    Buffer.alloc(1026 * 4096).fill(atom("free", Buffer.alloc(4088)))]) {
    const bytes = Buffer.concat([movie, padding]);
    bytes.writeUInt32BE(bytes.length - start, start);
    await writeFile(path, bytes);
    assert.deepEqual(await assertMediaSignature(path, ".mp4"), expected);
    assert.deepEqual(readVideoMetadataFromFileSync(path), expected);
    assert.deepEqual(readVideoMetadataFromBuffer(bytes), expected);
  }
  // No dimensions yet and no budget pressure. Even one more read is wrong.
  const first = atom("moov", track("vide"), atom("free"));
  const result = await inspectMovie({
    stat: async () => ({ size: first.length }),
    async read() { assert.fail("continued after vide"); },
  }, first.subarray(0, -8));
  assert.deepEqual(result, { track: "video", metadata: null });
});

test("SQLite accepts a MOV that exhausts the read budget before its video track", async (t) => {
  const root = await scratch("project");
  const store = createSqliteAssetStore({
    projectRoot: root, managerDir: join(root, "manager"), libraryDir: join(root, "library"), initializeFreshLibrary: true,
  });
  t.after(() => store.close());
  await store.ensureProject("default");
  const path = join(root, "budget.mov");
  const movie = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "sample-72x128.mov"));
  const start = movie.indexOf("moov") - 4;
  assert.equal(start + movie.readUInt32BE(start), movie.length);
  const padding = Buffer.alloc(1025 * 4096).fill(atom("free", Buffer.alloc(4088)));
  const bytes = Buffer.concat([movie.subarray(0, start + 8), padding, movie.subarray(start + 8)]);
  bytes.writeUInt32BE(bytes.length - start, start);
  for (const head of ["ftyp", "free"]) {
    bytes.write(head, 4);
    await writeFile(path, bytes);
    assert.deepEqual(readVideoMetadataFromBuffer(bytes), { width: 72, height: 128, durationSeconds: 2 });
    assert.equal(await assertMediaSignature(path, ".mov"), null);
  }
  const asset = await store.createAsset({ imagePath: path });
  assert.ok(asset.id);
});

test("a moov larger than 64 MiB can still report a video track or rule it out", async () => {
  const path = await scratch("large.mp4");
  const movie = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "moov-late-72x128.mp4"));
  const start = movie.indexOf("moov") - 4;
  const padding = 64 * 1024 * 1024;
  const head = Buffer.concat([movie.subarray(0, start + 8), atom("free")]);
  head.writeUInt32BE(movie.length - start + padding, start);
  head.writeUInt32BE(padding, start + 8);
  const file = await open(path, "w+");
  try {
    await file.write(head);
    // A sparse hole exercises the seek without allocating a large buffer.
    await file.write(movie.subarray(start + 8), 0, movie.length - start - 8, start + 8 + padding);
    assert.deepEqual(await readVideoMetadataFromFile(path), { width: 72, height: 128, durationSeconds: 2 });
    await assertMediaSignature(path, ".mp4");
    const handler = movie.indexOf("vide", movie.indexOf("hdlr", start));
    assert.ok(handler > start);
    await file.write(Buffer.from("soun"), 0, 4, handler + padding);
    await assert.rejects(assertMediaSignature(path, ".mp4"), { code: "IMAGE_CONTENT_NOT_MEDIA" });
  } finally {
    await file.close();
  }
});

test("the positioned-read limit also stops sparse files long before the box limit", async () => {
  let reads = 0;
  const result = await inspectMovie({
    stat: async () => ({ size: 4096 * 1025 }),
    async read(page) {
      reads++;
      page.writeUInt32BE(4096);
      page.write("free", 4);
      return { bytesRead: page.length };
    },
  });
  assert.equal(result.track, "limit");
  assert.equal(reads, 1024);
});

test("a real AAC-only MP4 stays unsupported after padding its tail", async (t) => {
  const path = await scratch("sine.mp4");
  const encoded = spawnSync("ffmpeg", [
    "-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-vn", "-c:a", "aac", path,
  ], { timeout: 15000 });
  if (encoded.error?.code === "ENOENT") return t.skip("ffmpeg is unavailable");
  assert.equal(encoded.status, 0, encoded.error?.message ?? encoded.stderr.toString());
  const audio = await readFile(path);
  await writeFile(path, withPadding(audio, 1023));
  await assert.rejects(assertMediaSignature(path, ".mp4"), { code: "IMAGE_CONTENT_NOT_MEDIA" });
});

function compressedIndex(index, size = index.length) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(size);
  return atom("moov", atom("cmov", atom("dcom", Buffer.from("zlib")), atom("cmvd", length, deflateSync(index))));
}

test("cmov bounds the actual inflate output before checking its final length", (t) => {
  // A post-inflate length check alone also returns null. Observe zlib itself
  // rejecting the excess output and keep the unbounded control tiny.
  const inflate = t.mock.method(zlib, "inflateSync");
  syncBuiltinESMExports();
  try {
    const bytes = compressedIndex(Buffer.alloc(128), 32);
    assert.equal(readVideoMetadataFromBuffer(bytes), null);
    assert.equal(inflate.mock.callCount(), 1);
    const [call] = inflate.mock.calls;
    assert.equal(call.arguments[1]?.maxOutputLength, 32);
    assert.equal(call.error?.code, "ERR_BUFFER_TOO_LARGE");
  } finally {
    inflate.mock.restore();
    syncBuiltinESMExports();
  }
});

test("repeated cmov is inconclusive and never inflates a second index", (t) => {
  const audio = compressedIndex(track("soun")).subarray(8);
  const inflate = t.mock.method(zlib, "inflateSync");
  syncBuiltinESMExports();
  try {
    assert.equal(readVideoMetadataFromBuffer(atom("moov", audio, audio)), null);
    assert.equal(inflate.mock.callCount(), 1);
  } finally {
    inflate.mock.restore();
    syncBuiltinESMExports();
  }
});

test("legacy QuickTime reads a zlib cmov while preserving real media data and chunk offsets", async () => {
  const path = await scratch("compressed.mov");
  const bytes = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "sample-72x128.mov"));
  const start = bytes.indexOf("moov") - 4;
  const payload = bytes.subarray(0, start);
  payload.write("free", 4); // Replace ftyp with equally sized padding.
  const index = bytes.subarray(start);
  const expected = { width: 72, height: 128, durationSeconds: 2 };
  for (const body of [index, index.subarray(8)]) {
    const movie = Buffer.concat([payload, compressedIndex(body)]);
    await writeFile(path, movie);
    await assertMediaSignature(path, ".mov");
    assert.deepEqual(await readVideoMetadataFromFile(path), expected);
    assert.deepEqual(readVideoMetadataFromFileSync(path), expected);
    assert.deepEqual(readVideoMetadataFromBuffer(movie), expected);
  }
  const audio = Buffer.from(index);
  audio.write("soun", audio.indexOf("vide", audio.indexOf("hdlr")));
  await writeFile(path, Buffer.concat([payload, compressedIndex(audio)]));
  await assert.rejects(assertMediaSignature(path, ".mov"), { code: "IMAGE_CONTENT_NOT_MEDIA" });
  await writeFile(path, Buffer.concat([payload, compressedIndex(audio), compressedIndex(audio)]));
  assert.equal(await assertMediaSignature(path, ".mov"), null);
  for (const broken of [
    compressedIndex(index, 64 * 1024 * 1024 + 1),
    compressedIndex(index, 10), compressedIndex(compressedIndex(index)), compressedIndex(index).subarray(0, -8),
  ]) {
    await writeFile(path, Buffer.concat([payload, broken]));
    assert.equal(await assertMediaSignature(path, ".mov"), null);
    assert.equal(await readVideoMetadataFromFile(path), null);
  }
});

test("SQLite import reuses the inspected movie index and still fills only missing fields", async (t) => {
  const root = await scratch("project");
  const store = createSqliteAssetStore({
    projectRoot: root, managerDir: join(root, "manager"), libraryDir: join(root, "library"), initializeFreshLibrary: true,
  });
  t.after(() => store.close());
  await store.ensureProject("default");
  const path = join(root, "capture.mp4");
  const bytes = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "capture-72x128.mp4"));
  await writeFile(path, bytes);
  const handle = await open(path, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.read;
  let indexReads = 0;
  let replacement;
  t.mock.method(prototype, "read", async function (...args) {
    const result = await read.apply(this, args);
    // Both the sniff and the complete track headers fit in the first page.
    if (args[3] === 0 && result.buffer.includes("moov") && result.buffer.includes("ftyp")) {
      indexReads++;
      if (replacement) await writeFile(path, replacement);
    }
    return result;
  });
  const asset = await store.createAsset({ imagePath: path, business_fields: { width: 123 } });
  assert.equal(asset.business_fields.width, 123);
  assert.equal(asset.business_fields.height, 128);
  assert.equal(asset.business_fields.duration_seconds, 2);
  assert.equal(indexReads, 1);

  replacement = await readFile(join(import.meta.dirname, "fixtures", "video-metadata", "capture-144x256.mp4"));
  await assert.rejects(store.createAsset({ imagePath: path }), { code: "SOURCE_CHANGED_DURING_IMPORT" });
});
