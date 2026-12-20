import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertMediaSignature, classifyMediaSignature } from "../lib/media-signature.mjs";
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
    [atom("free"), atom("skip"), moov, mdat], [atom("skip"), moov, mdat]]) {
    const movie = Buffer.concat(atoms);
    assert.equal(classifyMediaSignature(movie.subarray(0, 4096)), "video");
    await writeFile(path, movie);
    await assertMediaSignature(path, ".mov");
  }
  for (const fake of [atom("free", moov), atom("moov", Buffer.alloc(8)), mdat, Buffer.from("0000wide0000moov")]) {
    await writeFile(path, fake);
    await assert.rejects(assertMediaSignature(path, ".mov"), { code: "IMAGE_CONTENT_NOT_MEDIA" });
  }
});

test("MP4 rejects audio-only tracks, accepts mixed tracks even with unknown dimensions", async () => {
  const path = await scratch("audio.mp4");
  const track = (handler) => atom("trak", atom("mdia", atom("hdlr", Buffer.alloc(8), Buffer.from(handler))));
  const prefix = [atom("ftyp", Buffer.from("isom")), atom("mdat", Buffer.alloc(8192))];
  await writeFile(path, Buffer.concat([...prefix, atom("moov", track("soun"))]));
  await assert.rejects(assertMediaSignature(path, ".mp4"), { code: "IMAGE_CONTENT_NOT_MEDIA", statusCode: 400 });
  await writeFile(path, Buffer.concat([...prefix, atom("moov", track("soun"), track("vide"))]));
  await assertMediaSignature(path, ".mp4");
});
