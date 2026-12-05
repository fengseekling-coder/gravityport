// The copied card picture is never bigger than the stage shows it, in device pixels, and never above its source.
import assert from "node:assert/strict";
import test from "node:test";
import { cardFrameBitmapSize } from "../web/gravityport/src/viewer-card-frame.ts";

test("a large source is capped to the displayed size times the pixel ratio", () => {
  const size = cardFrameBitmapSize({ width: 8000, height: 8000 }, 600, 600, 2);
  assert.deepEqual(size, { width: 1200, height: 1200 });
});

test("the cap follows the tighter side and keeps the aspect", () => {
  const size = cardFrameBitmapSize({ width: 6000, height: 4000 }, 900, 300, 1);
  assert.equal(size.height, 300);
  assert.ok(Math.abs(size.width / size.height - 1.5) < 0.01);
});

test("a source smaller than the display is never enlarged", () => {
  assert.deepEqual(cardFrameBitmapSize({ width: 240, height: 160 }, 1000, 1000, 2), { width: 240, height: 160 });
});

test("a degenerate display still yields a one pixel bitmap", () => {
  const size = cardFrameBitmapSize({ width: 3000, height: 2000 }, 0.1, 0.1, 1);
  assert.ok(size.width >= 1 && size.height >= 1);
});
