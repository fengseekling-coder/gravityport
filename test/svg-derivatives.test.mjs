import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { processDerivativeJob } from "../lib/derivative-worker.js";
import { metadataOp, pixelDigestOp } from "../lib/image-decode-ops.js";
import { assertMediaSignature, classifyMediaSignature } from "../lib/media-signature.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

async function makeJob(svg) {
  const root = await mkdtemp(join(tmpdir(), "mosa-svg-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const original = join(root, "icon.svg");
  await writeFile(original, svg);
  await assertMediaSignature(original, ".svg");
  return {
    original_path: original,
    thumbnailPath: join(root, "thumb.webp"),
    mediumPath: join(root, "medium.webp"),
    previewPath: join(root, "preview.webp"),
  };
}

test("only an SVG document root qualifies after comments, processing instructions and a DOCTYPE", () => {
  const classify = (text) => classifyMediaSignature(Buffer.from(text));
  assert.equal(classify('<!DOCTYPE svg SYSTEM "svg.dtd"><svg/>'), "image");
  assert.equal(classify('\uFEFF<?xml version="1.0"?><!--text--><!DOCTYPE svg [<!ENTITY label "test">]><svg />'), "image");
  for (const text of ["<!-- <svg/> -->", "<!-- unterminated <svg/>", "<!DOCTYPE html><svg/>", "<?xml?><html><svg/></html>", "<svgfile/>"]) {
    assert.equal(classify(text), "", text);
  }
});

test("SVG and SVGZ ignore DTD delimiters inside comments, processing instructions and entity values", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-svg-dtd-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  for (const decl of ["<!-- ]> -->", '<!ENTITY label "]>">', "<!ENTITY label ']> '>", "<?test ]> ?>"]) {
    const doc = Buffer.from(`<!DOCTYPE svg [${decl}]><svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"/>`);
    for (const ext of [".svg", ".svgz"]) {
      const file = join(root, "icon" + ext);
      await writeFile(file, ext === ".svg" ? doc : gzipSync(doc));
      await assertMediaSignature(file, ext);
      assert.equal((await metadataOp(file)).width, 24);
    }
  }
  for (const decl of ["<!-- ]><svg/> -->", '<!ENTITY label "]><svg/>">', "<?test ]><svg/> ?>"]) {
    assert.equal(classifyMediaSignature(Buffer.from(`<!DOCTYPE svg [${decl}]><html/>`)), "");
    assert.equal(classifyMediaSignature(Buffer.from(`<!DOCTYPE svg [${decl}<svg/>`)), "");
  }
});

test("small SVGs with long prologs render fine vector detail at each tier without changing the stored size", async () => {
  const job = await makeJob('<!--' + 'a'.repeat(12288) + '-->\n<!DOCTYPE svg>\n'
    + '<svg xmlns="http://www.w3.org/2000/svg" width="24px" height="12pt" viewBox="0 0 24 12">'
    + '<rect x="2.5" width="0.1" height="12" fill="red"/></svg>');
  const metadata = await metadataOp(job.original_path);
  assert.deepEqual([metadata.width, metadata.height], [24, 12]);
  assert.ok(await pixelDigestOp(job.original_path));
  const result = await processDerivativeJob({ async completeDerivativeJob() {} }, job);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([result.width, result.height], [24, 12]);
  for (const [path, edge] of [[job.thumbnailPath, 400], [job.mediumPath, 960], [job.previewPath, 1600]]) {
    const { info, data } = await sharp(path).extractChannel("alpha").raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [edge, edge / 2]);
    // Enlarging a pre-rasterized 0.1px line would keep its alpha near 25.
    assert.ok(Math.max(...data.subarray(0, edge)) > 190, "the subpixel stroke must be rasterized at the target scale");
  }
});

test("oversized SVG viewBoxes still hit the input pixel limit before encoding", async () => {
  const job = await makeJob('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20000 20000"/>');
  const result = await processDerivativeJob({ async completeDerivativeJob() {} }, job);
  assert.equal(result.ok, false);
  assert.match(result.error, /pixel limit/i);
});
