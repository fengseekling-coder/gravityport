// GravityPort React UI contract tests: the MOSA API adapter's normalization
// and query behavior, plus i18n key completeness for every translated string
// the React tree uses. The adapter ships as TypeScript inside web/gravityport,
// so it is bundled to a temporary ESM module with the project's own esbuild
// before import.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let adapterModule;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-ui-"));
  const entry = join(uiRoot, "src", "mosa-api.ts");
  // The adapter is dependency-free, so a one-file tsc emission is enough.
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    entry, "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck",
  ], { stdio: "pipe" });
  adapterModule = await import(join(tempRoot, "mosa-api.js"));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("normalizeAsset", () => {
  it("maps the server media kind vocabulary (img) onto image/video", () => {
    const image = adapterModule.normalizeAsset({ id: "a", business_fields: { media_kind: "img", width: 10, height: 5 } });
    assert.equal(image.mediaKind, "image");
    const video = adapterModule.normalizeAsset({ id: "b", business_fields: { media_kind: "video" } });
    assert.equal(video.mediaKind, "video");
    const extensionFallback = adapterModule.normalizeAsset({ id: "c", asset: "clip.MOV" });
    assert.equal(extensionFallback.mediaKind, "video");
  });

  it("carries the video duration from business_fields and null when absent", () => {
    const timed = adapterModule.normalizeAsset({ id: "v", business_fields: { media_kind: "video", duration_seconds: 6.08 } });
    assert.equal(timed.duration_seconds, 6.08);
    const untyped = adapterModule.normalizeAsset({ id: "i", business_fields: { width: 10, height: 5 } });
    assert.equal(untyped.duration_seconds, null);
    const bogus = adapterModule.normalizeAsset({ id: "x", business_fields: { duration_seconds: "soon" } });
    assert.equal(bogus.duration_seconds, null);
  });

  it("prefers runtime URLs and never fabricates missing metadata", () => {
    const asset = adapterModule.normalizeAsset({
      id: "a",
      project_id: "default",
      asset: "photo.png",
      image_url: "/library/default/images/photo.png",
      thumbnail_url: "/library/default/thumbnails/a.webp",
      preview_url: "/library/default/previews/a.webp",
      favorite: true,
      palette: ["#112233", 42, null],
      tags: ["海", 7],
      business_fields: { width: 32, height: 32 },
      stack: { id: "s1", count: "3", name: "" },
      references: [{ attachment_url: "/library/default/attachments/x" }],
    });
    assert.equal(asset.thumbnail_url, "/library/default/thumbnails/a.webp");
    assert.equal(asset.preview_url, "/library/default/previews/a.webp");
    assert.equal(asset.favorite, true);
    assert.deepEqual(asset.palette, ["#112233"]);
    assert.deepEqual(asset.tags, ["海"]);
    assert.equal(asset.format, "PNG");
    assert.deepEqual(asset.stack, { id: "s1", count: 3, name: "" });
    assert.equal(asset.references.length, 1);
    const empty = adapterModule.normalizeAsset({ id: "z" });
    assert.equal(empty.prompt, "");
    assert.deepEqual(empty.palette, []);
    assert.equal(empty.stack, null);
    assert.equal(empty.width >= 1 && empty.height >= 1, true);
  });

  it("preserves both provenance prompts and sizes responsive derivatives correctly", () => {
    const asset = adapterModule.normalizeAsset({
      id: "a", prompt: "Main caption", source: {
        generation_request_prompt: "Tool prompt", user_message: "Draw a forest",
      }, thumbnail_url: "/t.webp", medium_url: "/m.webp", preview_url: "/p.webp",
      thumbnail_ready: true, medium_ready: true, preview_ready: true,
      business_fields: { width: 941, height: 1672 },
    });
    assert.equal(asset.prompt, "Main caption");
    assert.equal(asset.prompt2, "Tool prompt");
    assert.equal(asset.user_instruction, "Draw a forest");
    const srcset = adapterModule.galleryImageSrcSet(asset);
    assert.match(srcset, /\/t\.webp 225w/);
    assert.match(srcset, /\/m\.webp 540w/);
    assert.match(srcset, /\/p\.webp 900w/);
    const legacy = adapterModule.normalizeAsset({ id: "legacy", business_fields: { user_message: "Old instruction" } });
    assert.equal(legacy.user_instruction, "Old instruction");
  });
});

describe("fetchAssetPage query mapping", () => {
  it("uses the same filters for cards, select-all pages, sync and the mutation scope", async () => {
    const originalFetch = globalThis.fetch;
    const pages = [];
    const posts = [];
    globalThis.fetch = async (input, init) => {
      if (init?.body) posts.push(JSON.parse(init.body));
      else pages.push(new URL(input, "http://localhost").searchParams);
      return Response.json({ assets: [], rows: [], results: [{ id: "a", favorite: true }] });
    };
    try {
      const facets = { source: "chatgpt", group: "组", style: "ink", category: "cover", conversation: "thread", generationBatch: "batch" };
      const filters = {
        scope: "recent", sort: "name", mediaKind: "img", createdAfter: "2026-01-01", createdBefore: "2026-12-21",
        learningLibrary: "lib", learningEntry: "entry", learningRun: "run",
      };
      const query = { project: "p", q: "red", ...filters, ...facets, cursor: "not-a-filter" };
      const request = adapterModule.galleryRequestOf(query);
      assert.deepEqual(request, { view: "gallery", query: "red", recent: true, facets, ...filters });
      assert.equal(adapterModule.galleryRequestOf({ ...query, stackId: "s" }).stackId, "s");
      const outsideLibrary = adapterModule.galleryRequestOf({ ...query, learningLibrary: undefined });
      assert.ok(!("learningEntry" in outsideLibrary) && !("learningRun" in outsideLibrary));
      await adapterModule.fetchAssetPage(query);
      await adapterModule.fetchAssetSelectionPage(query, { limit: 5000, includeTotal: false, cursor: "c" });
      await adapterModule.fetchGalleryRows(adapterModule.galleryRowsQueryOf(query), ["a"], "c", ["s"]);
      await adapterModule.setAssetsFavorite("p", ["a"], true, { request, coverOf: { s: "a" } });
      assert.equal(pages.length, 2);
      const { scope, ...params } = filters;
      for (const page of pages) {
        for (const [name, value] of Object.entries({ q: "red", [scope]: "1", ...facets, ...params })) {
          assert.equal(page.get(name), value, name);
        }
      }
      assert.deepEqual(posts[0].request, { ...request, boundaryCursor: "c", affectedStackIds: ["s"] });
      assert.deepEqual(posts[1].scope, { request });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("sends the backend media vocabulary and scope flags, and reads the page envelope", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          assets: [{ id: "a", business_fields: { media_kind: "img" } }],
          page: { total: 7, nextCursor: "cur-1" },
          revision: "r9",
        }),
      };
    };
    try {
      const page = await adapterModule.fetchAssetPage({
        project: "default", q: "harbor", sort: "newest", scope: "favorite",
        mediaKind: "img", source: "web-chatgpt", group: "灵感收集", stackId: "",
      }, { limit: 42 });
      const url = new URL(calls[0], "http://127.0.0.1");
      assert.equal(url.pathname, "/api/assets");
      assert.equal(url.searchParams.get("view"), "gallery");
      assert.equal(url.searchParams.get("mediaKind"), "img", "the backend vocabulary is img, not image");
      assert.equal(url.searchParams.get("favorite"), "1");
      assert.equal(url.searchParams.get("source"), "web-chatgpt");
      assert.equal(url.searchParams.get("group"), "灵感收集");
      assert.equal(url.searchParams.get("limit"), "42");
      assert.equal(url.searchParams.get("fields"), "card", "the gallery asks for card rows");
      assert.equal(page.total, 7);
      assert.equal(page.nextCursor, "cur-1");
      assert.equal(page.revision, "r9");
      assert.equal(page.assets.length, 1);
      assert.equal(page.stack, null, "non-stack pages carry no stack summary");

      calls.length = 0;
      globalThis.fetch = async (input) => {
        calls.push(String(input));
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            // 355: the stack endpoint's summary rides along — the empty-stack
            // view exit reads its live member count without a second request.
            stack: { id: "st-1", name: "S", count: "0", cover_asset_id: null },
            assets: [],
            page: { total: 0, nextCursor: null },
            revision: "r10",
          }),
        };
      };
      await adapterModule.fetchAssetPage({
        project: "default", q: "", sort: "name", scope: "trash",
        mediaKind: "all", stackId: "st-1",
      }, { cursor: "cur-1", includeTotal: false });
      const stackUrl = new URL(calls[0], "http://127.0.0.1");
      assert.equal(stackUrl.pathname, "/api/asset-stacks/st-1/assets");
      assert.equal(stackUrl.searchParams.get("trash"), "1");
      assert.equal(stackUrl.searchParams.get("includeTotal"), "0");
      assert.equal(stackUrl.searchParams.get("cursor"), "cur-1");
      assert.equal(stackUrl.searchParams.get("view"), null, "stack members are the raw collection");
      assert.equal(stackUrl.searchParams.get("fields"), "card", "stack pages are card rows too");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("parses the stack endpoint's live summary for the empty-stack view exit (355)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        stack: { id: "st-9", name: "栈", count: "0", cover_asset_id: null },
        assets: [],
        page: { total: 0, nextCursor: null, limit: 100, sort: "manual" },
        revision: "42:dv1",
      }),
    });
    try {
      const page = await adapterModule.fetchAssetPage({
        project: "default", q: "", sort: "newest", scope: "all", mediaKind: "all", stackId: "st-9",
      });
      assert.deepEqual(page.stack, { id: "st-9", name: "栈", count: 0, cover_asset_id: null });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("gallery card rows (MosaAsset.complete)", () => {
  const cardRow = (id, extra = {}) => adapterModule.normalizeAsset({
    id, fields: "card", prompt: "cut prompt", updated_at: "2026-12-10T10:00:00.000Z",
    source: { type: "web-chatgpt", model_caption: "cut caption" }, ...extra,
  }, "default", { cardList: true })
  const fullRow = (id, extra = {}) => adapterModule.normalizeAsset({
    id, prompt: "cut prompt and the rest of it", updated_at: "2026-12-10T10:00:00.000Z",
    source: { type: "web-chatgpt", model_caption: "cut caption and more", page_url: "https://example.invalid/c/1" },
    references: [{ reference_id: "r1" }], business_fields: { introduction: "whole introduction" }, ...extra,
  })

  it("marks card rows incomplete and every other row complete", () => {
    assert.equal(cardRow("a").complete, false)
    assert.equal(fullRow("a").complete, true)
    assert.equal(adapterModule.normalizeAsset({ id: "legacy" }).complete, true, "rows without the marker (detail, JSON backend) are complete")
    assert.equal(adapterModule.normalizeAsset({ id: "own-key", fields: "card" }).complete, true,
      "outside a gallery list answer the marker can only be the asset's own metadata key")
  })

  it("keeps a loaded complete row's texts when an unchanged card row lands on it", () => {
    const loaded = fullRow("a", { child_asset_ids: ["c1"] })
    const merged = adapterModule.mergeGalleryRow(loaded, cardRow("a", { favorite: true }))
    assert.equal(merged.complete, true)
    assert.equal(merged.prompt, "cut prompt and the rest of it")
    assert.equal(merged.prompt2, "cut caption and more")
    assert.equal(merged.introduction, "whole introduction")
    assert.deepEqual(merged.references, [{ reference_id: "r1" }])
    assert.equal(merged.source.page_url, "https://example.invalid/c/1")
    assert.equal(merged.favorite, true, "the fresh row's own fields still win")
    assert.deepEqual(merged.child_asset_ids, ["c1"])
  })

  it("takes the card row when the asset changed, or when nothing complete was loaded", () => {
    const loaded = fullRow("a")
    const changed = cardRow("a", { updated_at: "2026-12-10T11:00:00.000Z" })
    assert.equal(adapterModule.mergeGalleryRow(loaded, changed), changed)
    const previousCard = cardRow("a")
    const next = cardRow("a", { favorite: true })
    assert.equal(adapterModule.mergeGalleryRow(previousCard, next), next)
    const complete = fullRow("a", { favorite: true })
    assert.equal(adapterModule.mergeGalleryRow(loaded, complete), complete, "a complete row always wins")
  })

  it("puts complete texts only onto a card of the same version, keeping the card's own keys", () => {
    const card = cardRow("a", { stack_position: 2, node_sort: { createdAt: "x", sortName: "n", searchScore: null } })
    const full = { ...fullRow("a"), complete: true }
    const merged = adapterModule.withCompleteText(card, full)
    assert.equal(merged.complete, true)
    assert.equal(merged.prompt, "cut prompt and the rest of it")
    assert.deepEqual(merged.references, [{ reference_id: "r1" }])
    assert.equal(merged.stack_position, 2, "the card's stack position stays")
    assert.equal(merged.node_sort.sortName, "n", "the card's sort keys stay")
    const older = { ...fullRow("a", { updated_at: "2026-12-10T09:00:00.000Z" }), complete: true }
    assert.equal(adapterModule.withCompleteText(card, older), card, "an older answer never lands on a newer card")
    const newer = { ...fullRow("a", { updated_at: "2026-12-10T11:00:00.000Z" }), complete: true }
    assert.equal(adapterModule.withCompleteText(card, newer), card, "a newer answer waits for its own card")
    assert.equal(adapterModule.withCompleteText(card, cardRow("a")), card, "a card never completes a card")
    const otherProject = { ...fullRow("a"), project_id: "client", complete: true }
    assert.equal(adapterModule.withCompleteText(card, otherProject), card, "the same id in another project is another asset")
  })

  it("keeps the loaded complete texts when a reload swaps the whole list for card rows", () => {
    const loaded = { ...fullRow("a"), complete: true }
    const other = cardRow("b")
    const next = [cardRow("a", { favorite: true }), cardRow("b", { favorite: true }), cardRow("c")]
    const merged = adapterModule.keepLoadedTexts([other, loaded], next)
    assert.equal(merged[0].complete, true, "the unchanged asset keeps its complete texts")
    assert.equal(merged[0].prompt, "cut prompt and the rest of it")
    assert.equal(merged[0].favorite, true, "the reload's own fields still win")
    assert.equal(merged[1], next[1], "a card that was a card stays the reload's row")
    assert.equal(merged[2], next[2], "a card the window never had stays the reload's row")
    const changed = [cardRow("a", { updated_at: "2026-12-10T11:00:00.000Z" })]
    assert.equal(adapterModule.keepLoadedTexts([loaded], changed), changed, "a changed asset takes the card row; nothing else changes")
    const elsewhere = [{ ...cardRow("a"), project_id: "client" }]
    assert.equal(adapterModule.keepLoadedTexts([loaded], elsewhere), elsewhere, "another project's asset of the same id is left alone")
  })

  it("drops the texts read before a repair even when the update time did not move", () => {
    // A server repair (library-repaired) rewrites texts and keeps updated_at:
    // the texts read before it are named stale and the reload's card wins.
    const loaded = { ...fullRow("a"), complete: true }
    const kept = { ...fullRow("b"), complete: true }
    const next = [cardRow("a", { prompt: "repaired prompt, cut" }), cardRow("b")]
    const stale = new Set([`${loaded.project_id}\u0000${loaded.id}\u0000${loaded.updated_at}`])
    const merged = adapterModule.keepLoadedTexts([loaded, kept], next, stale)
    assert.equal(merged[0], next[0], "the repaired card is shown, not the text read before the repair")
    assert.equal(merged[0].prompt, "repaired prompt, cut")
    assert.equal(merged[1].complete, true, "a text read since the repair is kept")
    assert.equal(merged[1].prompt, "cut prompt and the rest of it")
    assert.equal(adapterModule.keepLoadedTexts([loaded], [next[0]], new Set())[0].complete, true, "an empty stale set keeps as before")
  })

  it("takes a complete answer at least as new as the card, and never an older one", () => {
    const card = cardRow("a", { stack_position: 2, node_sort: { createdAt: "x", sortName: "n", searchScore: null }, stack: { id: "s1", name: "栈", count: 3, cover_asset_id: "a" } })
    const same = adapterModule.takeCompleteAnswer(card, { ...fullRow("a"), complete: true })
    assert.equal(same.complete, true)
    assert.equal(same.prompt, "cut prompt and the rest of it")
    assert.equal(same.stack_position, 2)
    const newer = { ...fullRow("a", { updated_at: "2026-12-10T11:00:00.000Z", favorite: true, name: "renamed", tags: ["new"], prompt: "edited elsewhere, whole" }), complete: true }
    const taken = adapterModule.takeCompleteAnswer(card, newer)
    assert.equal(taken.complete, true, "a newer answer completes the card instead of waiting for a card that may never come")
    assert.equal(taken.prompt, "edited elsewhere, whole")
    assert.equal(taken.prompt2, "cut caption and more")
    assert.equal(taken.introduction, "whole introduction")
    assert.equal(taken.updated_at, "2026-12-10T11:00:00.000Z", "the texts are complete for the newer version")
    assert.equal(taken.favorite, card.favorite, "what places the card in this view waits for the gallery's own rows")
    assert.equal(taken.name, card.name)
    assert.deepEqual(taken.tags, card.tags)
    assert.equal(taken.stack_position, 2, "the card's place in the gallery stays")
    assert.equal(taken.node_sort.sortName, "n", "the card's sort keys stay")
    assert.deepEqual(taken.stack, card.stack, "the card's stack annotation stays")
    const sameAgain = adapterModule.keepLoadedText(taken, cardRow("a", { updated_at: "2026-12-10T11:00:00.000Z", favorite: true }))
    assert.equal(sameAgain.prompt, "edited elsewhere, whole", "the newer version's card row, when the sync brings it, keeps the texts")
    assert.equal(sameAgain.favorite, true, "and brings its own fields")
    const older = { ...fullRow("a", { updated_at: "2026-12-10T09:00:00.000Z" }), complete: true }
    assert.equal(adapterModule.takeCompleteAnswer(card, older), card, "an older answer never lands on a newer card")
    assert.equal(adapterModule.takeCompleteAnswer(card, cardRow("a")), card, "a card never completes a card")
    const otherProject = { ...newer, project_id: "client" }
    assert.equal(adapterModule.takeCompleteAnswer(card, otherProject), card, "another project's asset of the same id")
    const loaded = { ...fullRow("a", { favorite: false }), complete: true }
    assert.equal(adapterModule.takeCompleteAnswer(loaded, { ...fullRow("a", { prompt: "same version again" }), complete: true }), loaded, "the same version over a complete row changes nothing")
    assert.equal(adapterModule.takeCompleteAnswer(loaded, older), loaded, "nor does an older one")
    const overtaken = adapterModule.takeCompleteAnswer(loaded, newer)
    assert.equal(overtaken.prompt, "edited elsewhere, whole", "a newer answer brings its texts over a row an older answer completed")
    assert.equal(overtaken.updated_at, "2026-12-10T11:00:00.000Z")
    assert.equal(overtaken.complete, true)
    assert.equal(overtaken.favorite, false, "the row keeps its own fields")
  })

  // A finished thumbnail, a tag or a note moves updated_at without touching a
  // word. The card row of that version holds only the opening of each long
  // text; the inspector keeps showing the texts it holds until the complete
  // row of the new version is read (bridgeLoadedText).
  describe("a card row of a newer version of an asset the window holds texts of", () => {
    const LATER = "2026-12-10T11:00:00.000Z"
    const long = (label) => `${label} ${"a long sentence that goes on. ".repeat(40)}the very end`
    const cutOf = (text) => adapterModule.cutCardText(text)
    const wholeRow = (extra = {}) => ({
      id: "a", prompt: long("prompt"), updated_at: "2026-12-10T10:00:00.000Z",
      source: {
        type: "web-chatgpt", prompt_status: "provider-visible-prompt", model_caption: long("caption"),
        user_message: long("instruction"), page_url: "https://example.invalid/c/1",
      },
      references: [{ reference_id: "r1", role: "style" }],
      business_fields: { introduction: long("introduction") }, ...extra,
    })
    const cardOf = (whole, extra = {}) => adapterModule.normalizeAsset({
      id: whole.id, fields: "card", prompt: cutOf(whole.prompt), updated_at: LATER, favorite: true,
      source: {
        type: whole.source.type, prompt_status: whole.source.prompt_status,
        model_caption: cutOf(whole.source.model_caption), user_message: cutOf(whole.source.user_message),
      },
      business_fields: { introduction: cutOf(whole.business_fields.introduction) }, ...extra,
    }, "default", { cardList: true })
    const loaded = () => adapterModule.normalizeAsset(wholeRow())

    it("keeps the held texts, source and references under the card row's own fields", () => {
      const previous = loaded()
      const card = cardOf(wholeRow())
      assert.equal(card.prompt.length, adapterModule.CARD_TEXT_LIMIT, "the fixture's texts are cut")
      const merged = adapterModule.mergeGalleryRow(previous, card)
      assert.equal(merged.prompt, previous.prompt)
      assert.equal(merged.prompt2, previous.prompt2)
      assert.equal(merged.user_instruction, previous.user_instruction)
      assert.equal(merged.introduction, previous.introduction)
      assert.equal(merged.source, previous.source)
      assert.equal(merged.references, previous.references)
      assert.equal(merged.updated_at, LATER, "the row is the new version")
      assert.equal(merged.favorite, true, "its own fields win")
      assert.equal(merged.complete, false, "it stays a card: copies, edits and the canvas wait for the read of their own version")
    })

    it("is completed by the read of its own version, and by nothing older", () => {
      const merged = adapterModule.mergeGalleryRow(loaded(), cardOf(wholeRow()))
      const sameVersion = { ...adapterModule.normalizeAsset(wholeRow({ updated_at: LATER, prompt: long("prompt") })), complete: true }
      const done = adapterModule.takeCompleteAnswer(merged, sameVersion)
      assert.equal(done.complete, true)
      assert.equal(done.updated_at, LATER)
      assert.equal(adapterModule.takeCompleteAnswer(merged, loaded()), merged, "a late answer for the old version changes nothing")
      assert.equal(adapterModule.keepLoadedText(done, cardOf(wholeRow())).complete, true, "the same version's card row keeps the complete row")
    })

    it("shows the card row as it is when its opening disagrees with any held text", () => {
      const previous = loaded()
      for (const [label, whole] of [
        ["prompt", wholeRow({ prompt: long("rewritten prompt") })],
        ["caption", wholeRow({ source: { ...wholeRow().source, model_caption: long("another caption") } })],
        ["instruction", wholeRow({ source: { ...wholeRow().source, user_message: long("another instruction") } })],
        ["introduction", wholeRow({ business_fields: { introduction: long("another introduction") } })],
        ["source type", wholeRow({ source: { ...wholeRow().source, type: "web-gemini" } })],
        ["prompt status", wholeRow({ source: { ...wholeRow().source, prompt_status: "user-edited" } })],
      ]) {
        const card = cardOf(whole)
        assert.equal(adapterModule.mergeGalleryRow(previous, card), card, `${label} changed: the card row is shown`)
      }
      const shorter = cardOf(wholeRow(), { prompt: cutOf(previous.prompt).slice(0, 100) })
      assert.equal(adapterModule.mergeGalleryRow(previous, shorter), shorter, "a prompt cut elsewhere is not the opening of the held one")
    })

    it("cannot see a change past the opening: it shows the held text until the read answers, then the new one", () => {
      const previous = loaded()
      const rewrittenTail = wholeRow({ prompt: `${previous.prompt.slice(0, 400)} and a different ending` })
      const card = cardOf(rewrittenTail)
      const merged = adapterModule.mergeGalleryRow(previous, card)
      assert.equal(merged.prompt, previous.prompt, "the card row cannot tell")
      assert.equal(merged.complete, false, "the read is still owed")
      const answer = { ...adapterModule.normalizeAsset({ ...rewrittenTail, updated_at: LATER }), complete: true }
      assert.equal(adapterModule.takeCompleteAnswer(merged, answer).prompt, rewrittenTail.prompt)
    })

    it("leaves a card row that holds all there is of its texts, and another asset or project, alone", () => {
      const previousCard = cardOf(wholeRow(), { updated_at: "2026-12-10T10:00:00.000Z" })
      const card = cardOf(wholeRow())
      assert.equal(adapterModule.mergeGalleryRow(previousCard, card), card, "nothing longer was ever held")
      const elsewhere = { ...cardOf(wholeRow()), project_id: "client" }
      assert.equal(adapterModule.mergeGalleryRow(loaded(), elsewhere), elsewhere)
      const another = cardOf(wholeRow({ id: "b" }))
      assert.equal(adapterModule.mergeGalleryRow(loaded(), another), another)
      assert.equal(adapterModule.bridgeLoadedText(card, { ...loaded(), complete: false, prompt: card.prompt, source: card.source, references: [], prompt2: card.prompt2, user_instruction: card.user_instruction, introduction: card.introduction }), card)
    })

    it("carries short texts, the source and the references too (they are not in a card row)", () => {
      const whole = wholeRow({
        prompt: "short prompt",
        source: { type: "web-chatgpt", page_url: "https://example.invalid/c/1" },
        business_fields: {},
      })
      const previous = adapterModule.normalizeAsset(whole)
      const card = adapterModule.normalizeAsset({
        id: "a", fields: "card", prompt: "short prompt", updated_at: LATER, source: { type: "web-chatgpt" },
      }, "default", { cardList: true })
      const merged = adapterModule.mergeGalleryRow(previous, card)
      assert.equal(merged.source.page_url, "https://example.invalid/c/1")
      assert.deepEqual(merged.references, previous.references)
      assert.equal(merged.complete, false)
    })

    it("holds through a reload that swaps the whole list, and through a second one before the read answers", () => {
      const previous = loaded()
      const first = adapterModule.keepLoadedTexts([previous], [cardOf(wholeRow())])
      assert.equal(first[0].prompt, previous.prompt)
      assert.equal(first[0].updated_at, LATER)
      assert.equal(first[0].complete, false)
      const second = adapterModule.keepLoadedTexts(first, [cardOf(wholeRow(), { favorite: false })])
      assert.equal(second[0].prompt, previous.prompt, "the bridged row lends its texts as well")
      assert.equal(second[0].favorite, false)
      const unrelated = adapterModule.keepLoadedTexts(first, [cardOf(wholeRow({ id: "b" }))])
      assert.equal(unrelated[0].prompt.length, adapterModule.CARD_TEXT_LIMIT, "another asset takes the card row")
      const rewritten = adapterModule.keepLoadedTexts(first, [cardOf(wholeRow({ prompt: long("rewritten") }))])
      assert.equal(rewritten[0].prompt.length, adapterModule.CARD_TEXT_LIMIT, "a rewritten opening takes the card row")
    })

    it("does not lend texts the reload names stale, nor a bridged row's (their age is unknown there)", () => {
      const previous = loaded()
      const bridged = adapterModule.keepLoadedTexts([previous], [cardOf(wholeRow())])
      const next = [cardOf(wholeRow(), { favorite: false })]
      const stale = new Set([`${previous.project_id}\u0000${previous.id}\u0000${previous.updated_at}`])
      assert.equal(adapterModule.keepLoadedTexts([previous], next, stale)[0], next[0], "texts read before the library changed are not shown")
      assert.equal(adapterModule.keepLoadedTexts(bridged, next, new Set())[0], next[0], "a row bridged before the change may carry such texts")
      assert.equal(adapterModule.keepLoadedTexts([previous], next, new Set())[0].prompt, previous.prompt, "texts read since the change are held as without it")
      const sameVersion = [cardOf(wholeRow(), { updated_at: "2026-12-10T10:00:00.000Z" })]
      assert.equal(adapterModule.keepLoadedTexts([previous], sameVersion, new Set())[0].complete, true, "and kept complete for the same version")
    })
  })

  it("lays a detail answer over its row unless the row is newer, keeping the row's gallery keys", () => {
    const card = cardRow("a", { stack_position: 2, node_sort: { createdAt: "x", sortName: "n", searchScore: null }, stack: { id: "s1", name: "栈", count: 3, cover_asset_id: "a" } })
    const same = { ...fullRow("a", { favorite: true }), complete: true }
    const merged = adapterModule.mergeDetailAnswer(card, same)
    assert.equal(merged.complete, true)
    assert.equal(merged.prompt, "cut prompt and the rest of it")
    assert.equal(merged.favorite, true, "the answer's own fields, as before")
    assert.equal(merged.stack_position, 2, "the row's place in a stack stays")
    assert.equal(merged.node_sort.sortName, "n", "the row's sort keys stay")
    assert.deepEqual(merged.stack, card.stack, "the stack annotation stays")
    const newerRow = cardRow("a", { updated_at: "2026-12-10T11:00:00.000Z", prompt: "cut newer prompt" })
    assert.equal(adapterModule.mergeDetailAnswer(newerRow, same), newerRow, "a late answer never puts an older version over a newer card")
    const newerComplete = { ...fullRow("a", { updated_at: "2026-12-10T11:00:00.000Z", prompt: "newer whole prompt" }), complete: true }
    assert.equal(adapterModule.mergeDetailAnswer(newerComplete, same), newerComplete, "nor over a newer complete row")
    const newerAnswer = { ...fullRow("a", { updated_at: "2026-12-10T11:00:00.000Z", prompt: "newer whole prompt" }), complete: true }
    assert.equal(adapterModule.mergeDetailAnswer(card, newerAnswer).prompt, "newer whole prompt", "a newer answer replaces an older row")
    const elsewhere = { ...same, project_id: "client" }
    assert.equal(adapterModule.mergeDetailAnswer(card, elsewhere), card, "another project's asset of the same id")
  })

  it("shows 提示词2 on a card row from the server's verdict on the whole texts", () => {
    const legacy = (extra) => adapterModule.normalizeAsset({
      id: "old", fields: "card", prompt: "same first part",
      source: { type: "web-chatgpt", generation_request_prompt: "same first part" }, ...extra,
    }, "default", { cardList: true })
    assert.equal(legacy({ request_prompt_differs: true }).prompt2, "same first part", "the cut texts look equal but the whole ones differ")
    assert.equal(legacy({}).prompt2, "", "no verdict: the whole texts are the same")
    const full = adapterModule.normalizeAsset({
      id: "old", prompt: "same first part", source: { generation_request_prompt: "same first part and a different end" },
    })
    assert.equal(full.prompt2, "same first part and a different end", "full rows still compare the texts themselves")
  })

  it("reads only a non-empty text as the request prompt, as the card query does", () => {
    const full = (source, business_fields = {}) => adapterModule.normalizeAsset({ id: "old", prompt: "the prompt", source, business_fields })
    assert.equal(full({ generation_request_prompt: true }).prompt2, "", "a stray true is not a prompt")
    assert.equal(full({ generation_request_prompt: 5 }).prompt2, "", "nor a number")
    assert.equal(full({ generation_request_prompt: { text: "x" } }).prompt2, "", "nor an object")
    assert.equal(full({ generation_request_prompt: ["x"] }).prompt2, "", "nor a list")
    assert.equal(full({ generation_request_prompt: true }, { generation_request_prompt: "the business text" }).prompt2, "the business text",
      "a non-text source value falls through to the business field")
    assert.equal(full({ generation_request_prompt: "" }, { generation_request_prompt: 7 }).prompt2, "")
    assert.equal(full({ generation_request_prompt: "the request" }).prompt2, "the request")
  })

  it("reads the single asset as complete whatever its own metadata says", async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ asset: {
      id: "a", fields: "card", prompt: "whole", source: { generation_request_prompt: "a different request" },
    } }) })
    try {
      const asset = await adapterModule.fetchAsset("default", "a")
      assert.equal(asset.complete, true)
      assert.equal(asset.prompt2, "a different request", "提示词2 is judged on its own texts, not as a card")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("asks the reconcile endpoint for card rows", async () => {
    const originalFetch = globalThis.fetch
    const bodies = []
    globalThis.fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body || "{}")))
      return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [{ id: "a", fields: "card" }], rowByAssetId: { a: "a" }, afterCursorRowIds: [], total: 1 }) }
    }
    try {
      const rows = await adapterModule.fetchGalleryRows({
        project: "default", q: "", sort: "newest", scope: "all", mediaKind: "all",
      }, ["a"], null, [])
      assert.equal(bodies[0].fields, "card")
      assert.equal(rows.rows[0].complete, false)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe("batch mutations", () => {
  it("separates scope rejections from errors and keeps missing or unconfirmed ids out of undo", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    const request = { view: "gallery", scope: "unorganized" };
    const ids = Array.from({ length: 1001 }, (_, i) => "m" + i);
    const stackOf = Object.fromEntries(ids.map(id => [id, "s"]));
    globalThis.fetch = async (_, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      const results = body.assetIds.filter(id => id !== "m1").map(id => {
        if (id === "m2") return { id, ok: false, code: "TARGET_OUT_OF_SCOPE", error: "gone", previous_curated: false };
        if (id === "m3") return { id, ok: false, error: "locked", previous_curated: false };
        return { id, previous_curated: id !== "m0" };
      });
      results.push({ id: "unexpected", previous_curated: false });
      return Response.json({ results }, { status: 207 });
    };
    try {
      const { outcome, newlyOrganizedIds } = await adapterModule.setAssetsCurated("p", ids, true, {
        request, stackOf, coverOf: { s: "m0" },
      });
      assert.deepEqual(calls.map(call => call.assetIds.length), [999, 2]);
      assert.ok(calls[1].assetIds.includes("m0"));
      for (const call of calls) {
        assert.deepEqual(call.scope, { request, stackOf: Object.fromEntries(call.assetIds.map(id => [id, "s"])) });
      }
      assert.deepEqual(outcome.failedIds, ["m1", "m3"]);
      assert.deepEqual(outcome.outOfScopeIds, ["m2"]);
      assert.equal(outcome.failed, 2);
      assert.equal(outcome.succeeded, 998);
      assert.deepEqual(newlyOrganizedIds, ["m0"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("recognizes both partial and whole-chunk rejections when moving assets to a stack", async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    const ids = Array.from({ length: 2001 }, (_, i) => "m" + i);
    const scope = { request: { stackId: "source" } };
    globalThis.fetch = async (_, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) return Response.json({ code: "TARGET_OUT_OF_SCOPE" }, { status: 409 });
      return Response.json({ movedAssetIds: ["m1999"], outOfScopeIds: ["m2000"] });
    };
    try {
      const outcome = await adapterModule.moveAssetsToStack("p", ids, "s", scope);
      assert.deepEqual(calls.map(call => call.assetIds.length), [1999, 2]);
      for (const call of calls) assert.deepEqual(call.scope, scope);
      assert.deepEqual(outcome.outOfScopeIds, [...ids.slice(0, 1999), "m2000"]);
      assert.equal(outcome.succeeded, 1);
      assert.equal(outcome.failed, 0);
      assert.equal(outcome.firstError, "");
      assert.deepEqual(outcome.movedAssetIds, ["m1999"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("surfaces a partial trash failure as counts, never as a full success", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 207,
      text: async () => JSON.stringify({
        results: [
          { id: "a", trashed: true },
          { id: "b", ok: false, error: "asset is pinned" },
        ],
        partial: true,
      }),
    });
    try {
      const outcome = await adapterModule.moveAssetsToTrash("default", ["a", "b"]);
      assert.deepEqual(outcome, {
        total: 2,
        succeeded: 1,
        failed: 1,
        failedIds: ["b"],
        outOfScopeIds: [],
        firstError: "asset is pinned",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a failed chunk from masking the others and never invents confirmations", async () => {
    const originalFetch = globalThis.fetch;
    const bodies = [];
    globalThis.fetch = async (input, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body.assetIds);
      if (body.assetIds.length === 1000) {
        // First chunk lands; second chunk dies at the transport level.
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            results: body.assetIds.map((id) => ({ id, trashed: true })),
          }),
        };
      }
      throw new Error("socket hung up");
    };
    try {
      const ids = Array.from({ length: 1001 }, (_, index) => `id-${index}`);
      const outcome = await adapterModule.moveAssetsToTrash("default", ids);
      assert.equal(bodies.length, 2, "the selection was submitted in chunks");
      assert.deepEqual(bodies[0].length, 1000);
      assert.deepEqual(bodies[1], ["id-1000"]);
      assert.equal(outcome.succeeded, 1000);
      assert.deepEqual(outcome.failedIds, ["id-1000"]);
      // 任务 359（ERR-UNKNOWN）：未识别错误走 {detail} 兜底，不再裸露原文。
      assert.equal(outcome.firstError, "无法完成操作（socket hung up）");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps silent for an empty batch", async () => {
    const originalFetch = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called += 1; throw new Error("must not fetch"); };
    try {
      await adapterModule.moveAssetsToTrash("default", []);
      await adapterModule.setAssetsGroup("default", [], "g");
      await adapterModule.setAssetsFavorite("default", [], true);
      await adapterModule.moveAssetsToStack("default", [], "st-1");
      assert.equal(called, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("feature parity API contracts", () => {
  it("exports all unique group pages and rejects repeated cursors", async () => {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url) => {
      const parsed = new URL(String(url), "http://localhost");
      calls.push(parsed);
      const cursor = parsed.searchParams.get("cursor");
      const payload = cursor === "next" ? { assets: [{ id: "b" }, { id: "c" }], page: { nextCursor: null } }
        : { assets: [{ id: "a" }, { id: "b" }], page: { nextCursor: "next" } };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    };
    try {
      const results = await adapterModule.fetchRawGroupAssets("default", "灵感");
      assert.deepEqual(results.map(x => x.id), ["a", "b", "c"]);
      assert.equal(calls[0].searchParams.get("group"), "灵感");
      assert.equal(calls[1].searchParams.get("cursor"), "next");
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ assets: [], page: { nextCursor: "loop" } }) });
      await assert.rejects(adapterModule.fetchRawGroupAssets("default", "group"), /pagination stalled/);
    } finally { globalThis.fetch = original; }
  });

  it("uses explicit user-confirmed generation relation endpoints", async () => {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body || "{}") });
      return { ok: true, status: 200, text: async () => JSON.stringify({ relation: {}, candidate: {} }) };
    };
    try {
      const item = { childGenerationId: "child", parentGenerationId: "parent", relationType: "edited_from" };
      await adapterModule.createGenerationRelation("default", item);
      await adapterModule.editGenerationRelation("default", { ...item, previousRelationType: "derived_from" });
      await adapterModule.removeGenerationRelation("default", item);
      await adapterModule.dismissGenerationCandidate("default", "child", "parent");
      assert.deepEqual(calls.map(c => [c.method, c.url]), [
        ["POST", "/api/generation-relations"], ["PATCH", "/api/generation-relations"],
        ["DELETE", "/api/generation-relations"], ["PATCH", "/api/generation-relation-candidates"],
      ]);
      assert.equal(calls[0].body.verificationLevel, "user_confirmed");
      assert.equal(calls[0].body.evidence.user_confirmed_relation, true);
      assert.equal(calls[1].body.previousRelationType, "derived_from");
      assert.equal(calls[3].body.status, "dismissed");
    } finally { globalThis.fetch = original; }
  });
});

describe("i18n coverage", () => {
  it("every translated string in the React tree has a translation entry", async () => {
    const files = [
      "App.tsx", "ImageViewer.tsx", "ColumnControl.tsx",
      "SettingsDialog.tsx", "GroupDialogs.tsx", "InspectorParts.tsx", "MenuRow.tsx", "ReadingText.tsx", "ThumbMedia.tsx",
      "VersionSection.tsx",
      "InspectorDetails.tsx",
      "Sidebar.tsx",
      "ConfirmDialogs.tsx",
    ];
    const used = new Set();
    for (const file of files) {
      const source = await readFile(join(uiRoot, "src", file), "utf8");
      for (const match of source.matchAll(/(?:tr|translate|notify)\("([^"]+)"/g)) {
        used.add(match[1]);
      }
    }
    assert.ok(used.size >= 40, `expected a substantial translated surface, found ${used.size}`);
    const i18nSource = await readFile(join(uiRoot, "src", "i18n.ts"), "utf8");
    const missing = [...used].filter((key) => !new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}":`).test(i18nSource));
    assert.deepEqual(missing, [], "every used string needs an English mapping (or the 新分组 regex)");
  });

  it("keeps the zh/en vocabularies free of empty mappings", async () => {
    const i18nSource = await readFile(join(uiRoot, "src", "i18n.ts"), "utf8");
    for (const match of i18nSource.matchAll(/"([^"]+)":\s*"([^"]*)"/g)) {
      assert.ok(match[2].length > 0, `empty English mapping for "${match[1]}"`);
    }
  });
});

describe("the built shell", () => {
  it("references only same-origin hashed bundles and the design favicon", async () => {
    const shell = await readFile(join(uiRoot, "dist", "index.html"), "utf8");
    for (const match of shell.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const url = match[1];
      const allowed = url.startsWith("/assets/") || url === "/favicon.svg";
      assert.ok(allowed, `every shell reference must be same-origin root-absolute: ${url}`);
    }
    assert.match(shell, /<div id="root"><\/div>/, "React mounts into #root");
  });
});

// 355 wiring contract: the main load effect's SUCCESS branch must consult the
// stack page's live summary — a sync fallback's same-view reload of an emptied
// stack gets a 200 empty page, so the STACK_NOT_FOUND catch never fires and
// the exit has to come from the summary. Reverse verification (comment out the
// exitStackReplace call in that block) turns this red; the behavior itself is
// e2e-verified by live-sync-view-gone.
describe("355 reload-path view exits (App.tsx wiring)", () => {
  it("exits a dead stack view from the page summary in the load effect's success branch", async () => {
    const source = await readFile(join(uiRoot, "src", "App.tsx"), "utf8");
    const block = source.match(/if \(stackId && stackViewDead\(page\.stack\)\) \{([\s\S]{0,200}?)\n\s*\}/);
    assert.ok(block, "the reload success branch must consult the page's stack summary");
    assert.match(
      block[1],
      /\n\s+exitStackReplace\(\)\s*\n\s*return/,
      "a dead stack page must exit the view, not commit the empty window",
    );
  });
  it("exits a deleted group view through one shared exit helper on both paths", async () => {
    const source = await readFile(join(uiRoot, "src", "App.tsx"), "utf8");
    assert.match(source, /const exitDeletedGroupView = \(\) => goTo\(\{ active: "所有素材" \}, \{ replace: true \}\)/);
    // The incremental commit's deleted-group branch and the fresh-stats
    // liveness check (the fallback reload's exit) both go through it.
    const calls = source.match(/^\s+exitDeletedGroupView\(\)$/gm) || [];
    assert.equal(calls.length, 2, "exactly the incremental branch and groupLivenessCheck call it");
  });
});
