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
  it("stays at the top for a view resting at scrollTop 0 with nothing selected in view", () => {
    assert.equal(scroll.pickLayoutAnchor(model, ids, 0, 150, "").atTop, true);
    assert.equal(scroll.pickLayoutAnchor(model, ids, 0, 150, "a8").atTop, true);
  });

  it("keeps a selected card that is visible at the very top of the document", () => {
    const anchor = scroll.pickLayoutAnchor(model, ids, 0, 150, "a4");
    assert.deepEqual({ ...anchor }, { anchorId: "a4", anchorOffset: 100, atTop: false });
    assert.equal(scroll.pickLayoutAnchor(model, ids, 0, 150, "a1").atTop, true);
  });

  it("does not let a card that only grazes the top edge decide on uneven columns", () => {
    // Column 0 card ends 10px below the edge (scrollTop 190); column 1 has a
    // card from 150..400; column 2 starts at 200.
    const uneven = { ...model, placements: [
      { top: 0, height: 200, left: 0, width: 1 }, { top: 150, height: 250, left: 1, width: 1 }, { top: 200, height: 100, left: 2, width: 1 },
    ] };
    const unevenIds = ["u0", "u1", "u2"];
    const anchor = scroll.pickLayoutAnchor(uneven, unevenIds, 190, 300, "");
    assert.equal(anchor.anchorId, "u1");
    assert.equal(anchor.anchorOffset, -40);
    // With nothing but slivers in view the topmost sliver still anchors.
    const sliver = scroll.pickLayoutAnchor({ ...uneven, placements: [{ top: 0, height: 200, left: 0, width: 1 }] }, ["u0"], 190, 300, "");
    assert.equal(sliver.anchorId, "u0");
  });

  it("does not let a selected card showing only a sliver decide the anchor", () => {
    // a3 (top 100..200) has 10px in view at the bottom edge: at the top of the document the view stays there.
    const bottomSliver = scroll.pickLayoutAnchor(model, ids, 0, 110, "a3");
    assert.equal(bottomSliver.atTop, true);
    // With no card holding a real share, the topmost one still anchors, not the selected sliver.
    const sliverBottom = scroll.pickLayoutAnchor(model, ids, 60, 50, "a3");
    assert.equal(sliverBottom.anchorId, "a0");
    // 10px of a4 left at the top edge: the topmost card with a real share wins.
    const topSliver = scroll.pickLayoutAnchor(model, ids, 190, 200, "a4");
    assert.equal(topSliver.anchorId, "a6");
    assert.equal(topSliver.anchorOffset, 10);
    // 48px (or all of a shorter card) is enough.
    assert.equal(scroll.pickLayoutAnchor(model, ids, 52, 100, "a1").anchorId, "a1");
    assert.equal(scroll.pickLayoutAnchor(model, ids, 53, 100, "a1").anchorId, "a3");
    assert.equal(scroll.hasRealShare(30, 30), true);
    assert.equal(scroll.hasRealShare(29, 30), false);
    assert.equal(scroll.hasRealShare(48, 400), true);
    assert.equal(scroll.hasRealShare(47, 400), false);
  });

  it("prefers the selected card while a real share of it is in the viewport", () => {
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

describe("neighborThumbSources", () => {
  const list = Array.from({ length: 6 }, (_, index) => ({ id: `t${index}`, thumbnail_url: `/t${index}.jpg` }));
  const describeCard = (item, index) => item.id === "t1" ? null : { src: item.thumbnail_url, srcSet: `${item.thumbnail_url} 400w`, sizes: `${100 + index}px` };
  it("reaches two steps each way, nearest first, wrapping around, with the card's own srcset and sizes", () => {
    const all = preload.neighborThumbSources(list, "t0", (item, index) => ({ src: item.thumbnail_url, sizes: `${index}px` }));
    assert.deepEqual(all.map((entry) => entry.src), ["/t1.jpg", "/t5.jpg", "/t2.jpg", "/t4.jpg"]);
    assert.equal(all[0].sizes, "1px");
  });
  it("skips assets the card description rejects and videos", () => {
    const mixed = list.map((item, index) => index === 5 ? { ...item, mediaKind: "video" } : item);
    const found = preload.neighborThumbSources(mixed, "t0", describeCard);
    assert.deepEqual(found.map((entry) => entry.src), ["/t2.jpg", "/t4.jpg"]);
    assert.equal(found[0].srcSet, "/t2.jpg 400w");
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

describe("warmViewerPreviews cancellation", () => {
  it("cancels pending previews even before currentSrc resolves and releases completed ones on exit", () => {
    const decoded = [];
    const saved = globalThis.Image;
    globalThis.Image = class {
      currentSrc = "";
      complete = false;
      removeAttribute() {}
      async decode() { decoded.push(this); }
    };
    try {
      const urls = ["/next.jpg", "/thumb.jpg"];
      preload.warmViewerPreviews(urls);
      decoded[1].complete = true;
      preload.clearWarmedViewerPreviews();
      assert.equal(decoded[0].src, "");
      assert.equal(decoded[1].src, "/thumb.jpg");
      preload.warmViewerPreviews(urls);
      assert.deepEqual(decoded.slice(2).map((image) => image.src), urls);
    } finally {
      preload.clearWarmedViewerPreviews();
      globalThis.Image = saved;
    }
  });

  it("drops the responsive candidates before clearing the address of a request still loading", () => {
    const calls = [];
    const made = [];
    class FakeImage {
      constructor() {
        this.complete = false; this.currentSrc = ""; made.push(this);
        this.attrs = new Map();
      }
      set src(value) { calls.push(`src=${value}`); this._src = value; }
      get src() { return this._src; }
      set srcset(value) { this._srcset = value; }
      removeAttribute(name) { calls.push(`remove:${name}`); this.attrs.delete(name); }
      decode() { return Promise.resolve(); }
    }
    const saved = globalThis.Image;
    globalThis.Image = FakeImage;
    try {
      preload.warmViewerPreviews([{ src: "/a.webp", srcSet: "/a.webp 1x", sizes: "100px" }]);
      calls.length = 0;
      preload.warmViewerPreviews([], "/other.webp");
    } finally { globalThis.Image = saved; }
    assert.deepEqual(calls, ["remove:srcset", "remove:sizes", "src="]);
  });
});
