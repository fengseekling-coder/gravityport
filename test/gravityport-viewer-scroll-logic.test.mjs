// Pure logic behind the viewer paging warm-up (viewer-preload.ts) and the
// gallery layout anchor / back-to-top decision (gallery-scroll-memory.ts).
// The real files are compiled with tsc into a temp directory and imported.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const srcRoot = join(repositoryRoot, "web", "gravityport", "src");

let scroll;
let preload;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-viewer-scroll-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(srcRoot, "gallery-scroll-memory.ts"), join(srcRoot, "viewer-preload.ts"), "--outDir", tempRoot,
    "--module", "esnext", "--target", "es2022", "--moduleResolution", "bundler", "--skipLibCheck",
    "--lib", "es2022,dom",
  ], { stdio: "pipe" });
  scroll = await import(join(tempRoot, "gallery-scroll-memory.js"));
  preload = await import(join(tempRoot, "viewer-preload.js"));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

// Three columns of 100px cards: ids a0..a8, rows at top 0/100/200 (gap 0).
const model = {
  placements: Array.from({ length: 9 }, (_, index) => ({ top: Math.floor(index / 3) * 100, height: 100, left: 0, width: 1 })),
  totalHeight: 300, columns: 3, columnWidth: 1, gap: 0, spanWide: false, bottomUnits: [], bottomGaps: [],
};
const ids = model.placements.map((_, index) => `a${index}`);

describe("pickLayoutAnchor", () => {
  it("stays at the top for a view resting at scrollTop 0", () => {
    const anchor = scroll.pickLayoutAnchor(model, ids, 0, 150, "a4");
    assert.equal(anchor.atTop, true);
  });

  it("prefers the selected card while any part of it is in the viewport", () => {
    const anchor = scroll.pickLayoutAnchor(model, ids, 60, 100, "a4");
    assert.deepEqual({ ...anchor }, { anchorId: "a4", anchorOffset: 40, atTop: false });
    const straddling = scroll.pickLayoutAnchor(model, ids, 130, 100, "a3");
    assert.equal(straddling.anchorId, "a3");
    assert.equal(straddling.anchorOffset, -30);
  });

  it("falls back to the card crossing the top edge when the selection is out of view", () => {
    const anchor = scroll.pickLayoutAnchor(model, ids, 130, 60, "a8");
    assert.equal(anchor.atTop, false);
    assert.equal(anchor.anchorId, "a3");
    assert.equal(anchor.anchorOffset, -30);
    assert.equal(scroll.pickLayoutAnchor(model, ids, 130, 100, "").anchorId, "a3");
  });

  it("treats tops within half a pixel as one row and takes its smallest index", () => {
    const jittered = { ...model, placements: model.placements.map((p, index) => ({ ...p, top: p.top + (index === 4 ? -0.3 : 0.1) })) };
    const anchor = scroll.pickLayoutAnchor(jittered, ids, 120, 60, "");
    assert.equal(anchor.anchorId, "a3");
  });

  it("treats a selected id that is not in the list as no selection", () => {
    assert.equal(scroll.pickLayoutAnchor(model, ids, 130, 100, "gone").anchorId, "a3");
  });

  it("returns null for an empty model", () => {
    assert.equal(scroll.pickLayoutAnchor({ ...model, placements: [] }, [], 40, 100, ""), null);
  });
});

describe("resolveLayoutAnchorScrollTop", () => {
  const taller = { ...model, placements: model.placements.map((p, index) => ({ ...p, top: Math.floor(index / 3) * 200, height: 200 })), totalHeight: 600 };
  const shorter = { ...model, placements: model.placements.map((p, index) => ({ ...p, top: Math.floor(index / 3) * 50, height: 50 })), totalHeight: 150 };

  it("puts the anchor card back at its recorded offset", () => {
    const anchor = { anchorId: "a4", anchorOffset: 40, atTop: false };
    assert.equal(scroll.resolveLayoutAnchorScrollTop(taller, ids, anchor, 0, 100, 500), 160);
  });

  it("returns 0 for an anchor that rests at the top", () => {
    assert.equal(scroll.resolveLayoutAnchorScrollTop(taller, ids, { anchorId: "a0", anchorOffset: 0, atTop: true }, 77, 100, 500), 0);
  });

  it("keeps part of a card that shrank under the top edge in view", () => {
    // a3 hung 80px over the top; it is now 50px tall, so only 2px would stay.
    const anchor = { anchorId: "a3", anchorOffset: -80, atTop: false };
    const target = scroll.resolveLayoutAnchorScrollTop(shorter, ids, anchor, 0, 40, 500, 20);
    assert.equal(target, 50 + 30);
    assert.ok(shorter.placements[3].top + shorter.placements[3].height - target >= 20);
  });

  it("clamps to the scroller's range instead of jumping past it", () => {
    const anchor = { anchorId: "a8", anchorOffset: 10, atTop: false };
    assert.equal(scroll.resolveLayoutAnchorScrollTop(shorter, ids, anchor, 0, 100, 60), 60);
  });

  it("falls back to the current scrollTop when the anchor card is gone", () => {
    assert.equal(scroll.resolveLayoutAnchorScrollTop(model, ids, { anchorId: "gone", anchorOffset: 0, atTop: false }, 120, 100, 500), 120);
  });
});

describe("shouldSmoothScrollToTop", () => {
  it("glides within three screens", () => {
    assert.equal(scroll.shouldSmoothScrollToTop(2400, 800, false), true);
    assert.equal(scroll.shouldSmoothScrollToTop(2401, 800, false), false);
  });

  it("jumps for any distance under reduced motion", () => {
    assert.equal(scroll.shouldSmoothScrollToTop(100, 800, true), false);
  });
});

describe("neighborPreviewSources", () => {
  const list = [
    { id: "a", preview_url: "/p/a.webp", image_url: "/o/a.png" },
    { id: "b", preview_url: "/p/b.webp", image_url: "/o/b.png" },
    { id: "c", preview_url: "", image_url: "/o/c.png" },
    { id: "d", preview_url: "/p/d.webp", image_url: "/o/d.mp4", mediaKind: "video" },
  ];

  it("returns the next and previous previews, falling back to the original url", () => {
    assert.deepEqual(preload.neighborPreviewSources(list, "b"), ["/o/c.png", "/p/a.webp"]);
  });

  it("wraps around the list like the viewer's own paging", () => {
    assert.deepEqual(preload.neighborPreviewSources(list, "a"), ["/p/b.webp"]);
  });

  it("skips videos and lists with nothing else to show", () => {
    assert.deepEqual(preload.neighborPreviewSources(list, "c"), ["/p/b.webp"]);
    assert.deepEqual(preload.neighborPreviewSources([list[0]], "a"), []);
    assert.deepEqual(preload.neighborPreviewSources(list, "missing"), []);
  });
});
