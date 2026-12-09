// GravityPort desktop-window flow: the viewer's one display rule.
//
// What is on screen decides everything: the previous frame goes away in the
// same moment the next asset gets the right to be acted on (Delete), and a
// video or a broken file never leaves the stage empty on the way there.
//
//   sliver      a picture that fits the stage at ~1px wide, decoded before its
//               thumbnail: it takes over the stage (the previous frame goes
//               away) and Delete acts on it only from then on
//   canvas size the card picture copied for the first frame is never bigger than
//               what the stage shows (device pixels), whatever the card loaded
//   slow video  the previous frame stays until the video's first frame is up
//   decode gap  a wider picture whose decode() comes back late never shows beside
//               the narrower previous frame: no frame has both visible
//   thin to slow after a sliver was on screen, a slow next picture still gets the
//               placeholder block (nothing is held, nothing is left bare)
//   bad file    a generic failure message is up the moment the file fails, the
//               specific reason replaces the wording later without moving it
import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { runDesktopShell } from "./_animated-desktop.mjs";
import { doubleClick, reloadCdpAndWaitForApp, waitFor } from "./_cdp.mjs";

export const name = "viewer-shown-rules";
export const description = "desktop window: a 1px-wide picture takes over the stage and only then answers Delete; the copied card picture stays within the displayed size; a slow video keeps the previous frame until its first frame; a failing file shows a generic message at once and never an empty stage";

const SPECS = [
  { key: "A", kind: "image", color: [220, 90, 90], width: 2400, height: 1600 },
  { key: "S1", kind: "image", color: [90, 220, 90], width: 8, height: 4000 },
  { key: "S2", kind: "image", color: [90, 90, 220], width: 8, height: 4000 },
  { key: "L", kind: "image", color: [220, 220, 90], width: 6000, height: 4000 },
  { key: "VID", kind: "video" },
  { key: "B2", kind: "image", color: [90, 220, 220], width: 600, height: 1600 },
  { key: "M", kind: "image", color: [220, 90, 220], width: 2400, height: 1600 },
];
const KEY_RIGHT = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };
const KEY_DELETE = { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 };
const KEY_ESCAPE = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  const assets = [];
  let bigPng = null;
  try {
    // Created oldest first: the grid lists the newest first, so the card order is the reverse.
    for (const spec of [...SPECS].reverse()) {
      let filePath;
      if (spec.kind === "video") {
        filePath = join(ctx.fixturesDir, "viewer-shown-rules-VID.mp4");
        await copyFile(join(ctx.rootDir, "test", "fixtures", "viewer-video-controls", "portrait.mp4"), filePath);
      } else {
        const [r, g, b] = spec.color;
        filePath = join(ctx.fixturesDir, `viewer-shown-rules-${spec.key}.png`);
        await sharp({ create: { width: spec.width, height: spec.height, channels: 3, background: { r, g, b } } }).png().toFile(filePath);
        if (spec.key === "L") bigPng = await readFile(filePath);
      }
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", { projectId: "default", imagePath: filePath, prompt: `viewer shown rules ${spec.key}` });
      assets.push({ ...spec, id: created.asset.id });
    }
    assets.reverse();
    for (const asset of assets) {
      const deadline = Date.now() + 90000;
      for (;;) {
        const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(asset.id)}`);
        const found = detail?.asset || {};
        const fields = found.business_fields || {};
        const dimsReady = Number(fields.width) > 0 && Number(fields.height) > 0;
        if (dimsReady && (asset.kind === "video" || (found.preview_ready === true && found.thumbnail_ready === true))) {
          const pathOf = (url) => (url ? new URL(url, server.origin).pathname : "");
          asset.previewPath = pathOf(found.preview_url || found.image_url);
          asset.thumbPath = pathOf(found.thumbnail_url);
          asset.mediumPaths = [...new Set((JSON.stringify(found).match(/\/mediums\/[^"\\]+/g) || []))];
          break;
        }
        if (Date.now() > deadline) throw new Error(`asset ${asset.key} never became ready`);
        await sleep(250);
      }
    }
  } finally {
    await server.stop();
  }
  return runDesktopShell(ctx, (shell) => drive(shell, assets, bigPng, ctx));
}

async function drive({ cdp, origin }, assets, bigPng, ctx) {
  await cdp.send("Page.enable");
  await cdp.send("Network.enable");
  const byKey = Object.fromEntries(assets.map((asset) => [asset.key, asset]));
  const failures = [];
  const report = {};
  const fail = (scene, message) => failures.push(`[${scene}] ${message}`);

  // ---- network shaping: delay, fail or replace a response by URL fragment and method ----
  const state = { rules: [] };
  cdp.onEvent((message) => {
    if (message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    const url = request?.url || "";
    const method = request?.method || "GET";
    const rule = state.rules.find((entry) => entry.includes && url.includes(entry.includes) && (!entry.method || entry.method === method));
    const proceed = () => cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    if (!rule) { void proceed(); return; }
    const act = () => {
      if (rule.status) void cdp.send("Fetch.fulfillRequest", { requestId, responseCode: rule.status, responseHeaders: [{ name: "content-type", value: "text/plain" }], body: "" }).catch(() => {});
      else if (rule.body) void cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "image/png" }], body: rule.body.toString("base64") }).catch(() => {});
      else void proceed();
    };
    if (rule.delay) setTimeout(act, rule.delay);
    else act();
  });
  const setRules = async (rules) => {
    state.rules = rules.filter((rule) => rule.includes);
    const patterns = [...new Set(state.rules.map((rule) => `*${rule.includes}*`))].map((urlPattern) => ({ urlPattern, requestStage: "Request" }));
    if (patterns.length) await cdp.send("Fetch.enable", { patterns });
    else await cdp.send("Fetch.disable").catch(() => {});
  };

  const sceneExpr = `(() => ({ cards: document.querySelectorAll('.asset-card').length, viewer: Boolean(document.querySelector('.image-viewer')), title: document.querySelector('.viewer-title span')?.textContent || null }))()`;
  const wait = (expression, label, timeoutMs = 30000) => waitFor(cdp, expression, label, { timeoutMs, scene: sceneExpr });
  const press = async (key) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  };
  const cardCount = `document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length >= ${assets.length}`;
  const thumbsLoaded = `Array.from(document.querySelectorAll('.asset-card img')).every((img) => img.complete && img.naturalWidth > 0)`;
  const galleryIds = async () => {
    const data = await ctx.api(origin, "GET", "/api/assets?project=default&view=gallery&limit=250");
    return (data.assets || []).map((entry) => entry.id);
  };
  const loadGrid = async (label) => {
    const expected = (await galleryIds()).length;
    // The app reads the "no confirmation" choice when it starts: set it before the reload.
    await cdp.evaluate(`localStorage.setItem('gravityport.skip-trash-confirm', '1')`);
    await cdp.send("Network.clearBrowserCache");
    await reloadCdpAndWaitForApp(cdp, { expression: `document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length >= ${expected}`, label: `${label}: gallery after reload`, timeoutMs: 60000 });
    await wait(thumbsLoaded, `${label}: grid thumbnails loaded`, 60000);
  };
  const openViewer = async (asset, label) => {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await doubleClick(cdp, `document.querySelector('.asset-card[data-asset-id="${asset.id}"]')`, { label: `${label}: card` });
      try {
        await wait(`Boolean(document.querySelector('.image-viewer'))`, `${label}: viewer open (try ${attempt})`, 8000);
        return;
      } catch (error) { lastError = error; }
    }
    throw lastError;
  };
  const closeViewer = async (label) => {
    await press(KEY_ESCAPE);
    await wait(`!document.querySelector('.image-viewer')`, `${label}: viewer closed`);
  };
  const heldVisible = `(() => { const el = document.querySelector('.image-viewer .viewer-held'); return Boolean(el) && getComputedStyle(el).visibility === 'visible'; })()`;
  const imageSettled = (path) => `(() => { const img = document.querySelector('.image-viewer img.viewer-image'); return Boolean(img) && (img.currentSrc || '').includes(${JSON.stringify(path)}) && img.complete && img.naturalWidth > 0 && getComputedStyle(img).visibility !== 'hidden'; })()`;
  const settledOn = (asset) => `${imageSettled(asset.previewPath)} && !${heldVisible} && !document.querySelector('.image-viewer .viewer-underlay')`;

  // ---- sliver: the picture decoded first, the thumbnail still on its way ----
  {
    const scene = "sliver";
    // S1: preview at once, thumbnails slow. The grid loads first (thumbnails cached), then the cache is dropped.
    await setRules([]);
    await loadGrid("sliver/decoded-first");
    await cdp.send("Network.clearBrowserCache");
    await setRules([byKey.S1.thumbPath, ...byKey.S1.mediumPaths].map((includes) => ({ includes, delay: 6000 })));
    await openViewer(byKey.A, scene);
    await wait(settledOn(byKey.A), `${scene}: A settled`, 40000);
    await press(KEY_RIGHT);
    await wait(imageSettled(byKey.S1.previewPath), `${scene}: S1 decoded`, 40000);
    const gone = await cdp.evaluate(`new Promise((resolve) => { const start = performance.now(); const tick = () => { const held = ${heldVisible}; if (!held) resolve({ gone: true, ms: Math.round(performance.now() - start) }); else if (performance.now() - start > 3000) resolve({ gone: false, ms: 3000 }); else setTimeout(tick, 30); }; tick(); })`);
    const box = await cdp.evaluate(`(() => { const r = document.querySelector('.image-viewer img.viewer-image').getBoundingClientRect(); return [r.width, r.height]; })()`);
    report.sliver = { ...gone, box: box.map((v) => Math.round(v * 10) / 10) };
    if (!(box[0] > 0 && box[0] <= 2 && box[1] > 100)) fail(scene, `the fixture is not a sliver on this stage (box ${JSON.stringify(box)})`);
    if (!gone.gone) fail(scene, `S1 is decoded and sized but the previous frame (A) still covers the stage after ${gone.ms}ms`);
    // Delete now acts on S1 (it is the one on screen), never on A.
    await press(KEY_DELETE);
    const deadline = Date.now() + 10000;
    let ids = await galleryIds();
    while (ids.includes(byKey.S1.id) && Date.now() < deadline) { await sleep(150); ids = await galleryIds(); }
    if (ids.includes(byKey.S1.id)) fail(scene, "Delete on the settled sliver (S1) did not move S1 to the trash");
    if (!ids.includes(byKey.A.id)) fail(scene, "Delete moved A, the asset behind the sliver, to the trash");
    await closeViewer(scene);

    // S2: the preview itself is slow: Delete before it is on screen does nothing.
    await setRules([]);
    await loadGrid("sliver/slow-preview");
    await cdp.send("Network.clearBrowserCache");
    await setRules([{ includes: byKey.S2.previewPath, delay: 2500 }, ...[byKey.S2.thumbPath, ...byKey.S2.mediumPaths].map((includes) => ({ includes, delay: 6000 }))]);
    await openViewer(byKey.A, `${scene}/slow`);
    await wait(settledOn(byKey.A), `${scene}/slow: A settled`, 40000);
    await press(KEY_RIGHT);
    await wait(`(document.querySelector('.viewer-title span')?.textContent || '').startsWith('2 /')`, `${scene}/slow: S2 selected`, 10000);
    await press(KEY_DELETE);
    await sleep(900); /* e2e-sleep: asserting that nothing is deleted while the picture is not on screen */
    ids = await galleryIds();
    if (!ids.includes(byKey.S2.id) || !ids.includes(byKey.A.id)) fail(scene, "Delete pressed while S2 was not on screen removed something");
    await wait(imageSettled(byKey.S2.previewPath), `${scene}/slow: S2 decoded`, 40000);
    await closeViewer(`${scene}/slow`);
  }

  // ---- canvas size: the card holds a picture far bigger than the stage shows (the original's size class) ----
  {
    const scene = "canvas-size";
    // The card takes whichever candidate fits its width (a narrower window picks the preview): every one of them is the big picture here.
    await setRules([...[byKey.L.thumbPath, ...byKey.L.mediumPaths].map((includes) => ({ includes, body: bigPng })), { includes: byKey.L.previewPath, body: bigPng, delay: 3000 }]);
    await loadGrid(scene);
    await cdp.send("Network.clearBrowserCache");
    // The grid has its big pictures; now the viewer's own requests are slow, so the card picture stays up while it is sampled.
    await setRules([...[byKey.L.thumbPath, ...byKey.L.mediumPaths].map((includes) => ({ includes, body: bigPng, delay: 3000 })), { includes: byKey.L.previewPath, delay: 3000 }]);
    // The size the page sees for the card's picture (a picture chosen from size candidates reports its size scaled
    // by the candidate's declared width; this is also the size the viewer copies from).
    const natural = await cdp.evaluate(`Array.from(document.querySelector('.asset-card[data-asset-id="${byKey.L.id}"]').querySelectorAll('img')).map((img) => img.naturalWidth)`);
    await cdp.evaluate(`(() => { window.__cs = { samples: [], timer: setInterval(() => { const canvases = Array.from(document.querySelectorAll('.image-viewer canvas.viewer-card')).map((c) => { const r = c.getBoundingClientRect(); return { w: c.width, h: c.height, rw: r.width, rh: r.height }; }); const img = document.querySelector('.image-viewer img.viewer-image'); window.__cs.samples.push({ canvases, imageShown: Boolean(img) && getComputedStyle(img).visibility !== 'hidden', dpr: window.devicePixelRatio }); }, 25) }; return true; })()`);
    await openViewer(byKey.L, scene);
    await sleep(1200); /* e2e-sleep: the slow preview keeps the card picture on screen while it is sampled */
    const duringOpen = await cdp.evaluate(`window.__cs.samples.slice()`);
    await wait(settledOn(byKey.L), `${scene}: L settled`, 40000);
    const after = await cdp.evaluate(`(() => { clearInterval(window.__cs.timer); return { samples: window.__cs.samples.slice(), left: document.querySelectorAll('.image-viewer canvas.viewer-card').length }; })()`);
    const shownSamples = duringOpen.filter((sample) => sample.canvases.some((canvas) => canvas.rw > 100));
    const oversize = after.samples.flatMap((sample) => sample.canvases.filter((canvas) => canvas.rw > 0 && (canvas.w > Math.ceil(canvas.rw * sample.dpr) + 2 || canvas.h > Math.ceil(canvas.rh * sample.dpr) + 2)));
    report.canvasSize = { samples: after.samples.length, shown: shownSamples.length, oversize: oversize.length, first: oversize[0] || null, leftAfterSettle: after.left };
    if (shownSamples.length < 3) fail(scene, `only ${shownSamples.length} samples with the copied card picture on screen`);
    // The scene only says something when the card's picture is well above what the stage shows, so the limit has to bind.
    const shownDevicePixels = Math.max(0, ...shownSamples.flatMap((sample) => sample.canvases.map((canvas) => canvas.rw * sample.dpr)));
    report.canvasSize.cardPicture = Math.max(0, ...natural);
    report.canvasSize.shownDevicePixels = Math.round(shownDevicePixels);
    if (!(Math.max(0, ...natural) >= shownDevicePixels * 1.3)) fail(scene, `the card of L carries no picture well above what the stage shows (card picture ${JSON.stringify(natural)}, stage shows ${Math.round(shownDevicePixels)} device pixels)`);
    if (oversize.length) fail(scene, `${oversize.length} sample(s) hold a card canvas bigger than its display size x device pixel ratio (first: ${JSON.stringify(oversize[0])})`);
    if (after.left) fail(scene, `${after.left} card canvas(es) remain after the real picture took over`);
    await closeViewer(scene);
  }

  // ---- slow video: the previous frame stays until the first frame is up ----
  {
    const scene = "slow-video";
    await setRules([{ includes: byKey.VID.previewPath, delay: 2500 }]);
    await loadGrid(scene);
    await cdp.send("Network.clearBrowserCache");
    await openViewer(byKey.L, scene);
    await wait(settledOn(byKey.L), `${scene}: L settled`, 40000);
    await cdp.evaluate(`(() => { window.__sv = { samples: [], timer: setInterval(() => { const v = document.querySelector('.image-viewer video'); const held = document.querySelector('.image-viewer .viewer-held'); window.__sv.samples.push({ video: Boolean(v), framed: Boolean(v) && v.readyState >= 2, held: Boolean(held) && getComputedStyle(held).visibility === 'visible' }); }, 25) }; return true; })()`);
    await press(KEY_RIGHT);
    await wait(`(() => { const v = document.querySelector('.image-viewer video'); return Boolean(v) && v.readyState >= 2 && v.videoWidth > 0; })()`, `${scene}: video framed`, 40000);
    await sleep(300); /* e2e-sleep: let the sampler see the frames right after the first video frame */
    const samples = await cdp.evaluate(`(() => { clearInterval(window.__sv.timer); return window.__sv.samples.slice(); })()`);
    const waiting = samples.filter((sample) => sample.video && !sample.framed);
    const bare = waiting.filter((sample) => !sample.held);
    const lateHeld = samples.filter((sample) => sample.framed && sample.held);
    report.slowVideo = { samples: samples.length, waiting: waiting.length, withoutPreviousFrame: bare.length, heldAfterFirstFrame: lateHeld.length };
    if (waiting.length < 15) fail(scene, `only ${waiting.length} samples between the flip and the first video frame`);
    if (bare.length) fail(scene, `${bare.length}/${waiting.length} sample(s) before the video's first frame show no previous frame`);
    await wait(`!${heldVisible}`, `${scene}: the held frame goes once the video is framed`, 5000);
    await closeViewer(scene);
  }

  // ---- decode gap: the wider picture has loaded, its decode() is late; the narrower previous frame must not sit under it ----
  {
    const scene = "decode-gap";
    await setRules([]);
    await loadGrid(scene);
    await cdp.send("Network.clearBrowserCache");
    // B's thumbnails never come in time, so the only thing that can show B is its own picture; and that
    // picture is not warmed ahead (a picture ready at mount shows at once): it arrives after the flip.
    await setRules([{ includes: byKey.M.previewPath, delay: 1500 }, ...[byKey.M.thumbPath, ...byKey.M.mediumPaths].map((includes) => ({ includes, delay: 8000 }))]);
    await openViewer(byKey.B2, scene);
    await wait(settledOn(byKey.B2), `${scene}: B2 settled`, 40000);
    // Test device: B's preview decodes late (the page's decode() of B's preview, and of an underlay that is the same file, resolves hundreds of ms after the real one).
    await cdp.evaluate(`(() => {
      const original = HTMLImageElement.prototype.decode;
      window.__origDecode = original;
      HTMLImageElement.prototype.decode = function () {
        const result = original.call(this);
        if ((this.classList.contains('viewer-image') || this.classList.contains('viewer-underlay')) && (this.currentSrc || this.getAttribute('src') || '').includes(${JSON.stringify(byKey.M.previewPath)})) return result.then((value) => new Promise((resolve) => setTimeout(() => resolve(value), 900)));
        return result;
      };
      const visible = (el) => Boolean(el) && getComputedStyle(el).visibility !== 'hidden';
      window.__dg = { samples: [], timer: setInterval(() => {
        const img = document.querySelector('.image-viewer img.viewer-image');
        const onB = Boolean(img) && (img.getAttribute('src') || '').includes(${JSON.stringify(byKey.M.previewPath)});
        const held = document.querySelector('.image-viewer .viewer-held');
        window.__dg.samples.push({ onB, bShown: onB && visible(img), held: visible(held), loaded: onB && img.complete && img.naturalWidth > 0 });
      }, 10) };
      return true;
    })()`);
    await press(KEY_RIGHT);
    await wait(`(() => { const img = document.querySelector('.image-viewer img.viewer-image'); return Boolean(img) && (img.getAttribute('src') || '').includes(${JSON.stringify(byKey.M.previewPath)}) && img.complete && img.naturalWidth > 0 && getComputedStyle(img).visibility !== 'hidden'; })()`, `${scene}: M shown`, 40000);
    await sleep(300); /* e2e-sleep: let the sampler see the frames right after the picture takes over */
    const result = await cdp.evaluate(`(() => { clearInterval(window.__dg.timer); HTMLImageElement.prototype.decode = window.__origDecode; return { samples: window.__dg.samples.slice(), slotChildren: document.querySelector('.image-viewer .viewer-held-slot')?.children.length ?? -1, heldVisible: ${heldVisible} }; })()`);
    const both = result.samples.filter((sample) => sample.held && sample.bShown);
    const waitingHeld = result.samples.filter((sample) => sample.onB && sample.loaded && !sample.bShown && sample.held);
    report.decodeGap = { samples: result.samples.length, both: both.length, loadedWaitingUnderHeld: waitingHeld.length, slotChildren: result.slotChildren };
    if (waitingHeld.length < 15) fail(scene, `only ${waitingHeld.length} samples between M's load and its decode (the late decode was not exercised)`);
    if (both.length) fail(scene, `${both.length} frame(s) show the new picture while the previous frame is still visible (it shows beside the narrower one)`);
    if (result.heldVisible || result.slotChildren !== 0) fail(scene, `the held layer was not emptied once M took over (children ${result.slotChildren}, visible ${result.heldVisible})`);
    await closeViewer(scene);
  }

  // ---- thin to slow: a sliver on screen is not held, so the next, slow picture shows the placeholder block ----
  {
    const scene = "thin-to-slow";
    await setRules([]);
    await loadGrid(scene);
    await cdp.send("Network.clearBrowserCache");
    await setRules([{ includes: byKey.L.previewPath, delay: 2500 }, ...[byKey.L.thumbPath, ...byKey.L.mediumPaths].map((includes) => ({ includes, delay: 8000 }))]);
    // The sliver's own card is a column-tall block in the grid: open the viewer on A (S1 is in the trash by now) and step to S2.
    await openViewer(byKey.A, scene);
    await wait(settledOn(byKey.A), `${scene}: A settled`, 40000);
    await press(KEY_RIGHT);
    await wait(imageSettled(byKey.S2.previewPath), `${scene}: S2 shown`, 40000);
    await cdp.evaluate(`(() => {
      window.__ts = { samples: [], timer: setInterval(() => {
        const img = document.querySelector('.image-viewer img.viewer-image');
        const onB = Boolean(img) && (img.getAttribute('src') || '').includes(${JSON.stringify(byKey.L.previewPath)});
        const rect = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
        window.__ts.samples.push({ onB, bShown: onB && rect(img), placeholder: rect(document.querySelector('.image-viewer .viewer-placeholder')), held: rect(document.querySelector('.image-viewer .viewer-held')), underlay: rect(document.querySelector('.image-viewer .viewer-underlay')) });
      }, 20) };
      return true;
    })()`);
    await press(KEY_RIGHT);
    await wait(imageSettled(byKey.L.previewPath), `${scene}: L shown`, 40000);
    const samples = await cdp.evaluate(`(() => { clearInterval(window.__ts.timer); return window.__ts.samples.slice(); })()`);
    const waiting = samples.filter((sample) => sample.onB && !sample.bShown);
    const bare = waiting.filter((sample) => !sample.placeholder && !sample.held && !sample.underlay);
    report.thinToSlow = { samples: samples.length, waiting: waiting.length, withoutPlaceholder: bare.length };
    if (waiting.length < 20) fail(scene, `only ${waiting.length} samples while L's picture was on its way`);
    if (bare.length) fail(scene, `${bare.length}/${waiting.length} sample(s) while L loaded show no placeholder block (and no previous frame, no thumbnail) on the stage`);
    if (!waiting.some((sample) => sample.placeholder)) fail(scene, "the placeholder block (.viewer-placeholder) was never on the stage while L loaded");
    await closeViewer(scene);
  }

  // ---- bad file: a generic message at once, the reason later, nothing empty in between ----
  {
    const scene = "bad-file";
    await setRules([{ includes: byKey.M.previewPath, method: "GET", status: 404 }, { includes: byKey.M.previewPath, method: "HEAD", status: 404, delay: 2200 }]);
    await loadGrid(scene);
    await cdp.send("Network.clearBrowserCache");
    await openViewer(byKey.B2, scene);
    await wait(settledOn(byKey.B2), `${scene}: B2 settled`, 40000);
    await cdp.evaluate(`(() => { window.__bf = { samples: [], timer: setInterval(() => { const missing = document.querySelector('.image-viewer .viewer-missing'); const held = document.querySelector('.image-viewer .viewer-held'); const media = Array.from(document.querySelectorAll('.image-viewer .viewer-stage img, .image-viewer .viewer-stage canvas, .image-viewer .viewer-stage video, .image-viewer .viewer-stage .viewer-placeholder')).some((el) => { const r = el.getBoundingClientRect(); return getComputedStyle(el).visibility !== 'hidden' && r.width > 0 && r.height > 0; }); const rect = missing && missing.getBoundingClientRect(); window.__bf.samples.push({ at: performance.now(), missing: Boolean(missing), text: missing ? missing.querySelector('p')?.textContent || '' : '', held: Boolean(held) && getComputedStyle(held).visibility === 'visible', media, centre: rect ? [rect.x + rect.width / 2, rect.y + rect.height / 2] : null }); }, 25) }; return true; })()`);
    await press(KEY_RIGHT);
    await wait(`(document.querySelector('.image-viewer .viewer-missing p')?.textContent || '') !== ''`, `${scene}: failure message up`, 15000);
    // The reason arrives with the HEAD answer (2.2s after the failure).
    await wait(`(() => { const samples = window.__bf.samples; const first = samples.find((s) => s.missing); return Boolean(first) && (document.querySelector('.image-viewer .viewer-missing p')?.textContent || '') !== first.text; })()`, `${scene}: the wording refines`, 15000).catch(() => {});
    const samples = await cdp.evaluate(`(() => { clearInterval(window.__bf.timer); return window.__bf.samples.slice(); })()`);
    const firstMissing = samples.findIndex((sample) => sample.missing);
    const empty = samples.slice(1).filter((sample) => !sample.missing && !sample.held && !sample.media);
    const first = samples[firstMissing];
    const last = samples[samples.length - 1];
    const moved = first && last?.centre && first.centre ? Math.max(Math.abs(first.centre[0] - last.centre[0]), Math.abs(first.centre[1] - last.centre[1])) : null;
    report.badFile = { samples: samples.length, empty: empty.length, firstText: first?.text, lastText: last?.text, moved };
    if (firstMissing < 0) fail(scene, "no failure message was ever shown");
    if (empty.length) fail(scene, `${empty.length} sample(s) show an empty stage (no previous frame, no picture, no message)`);
    if (first && last && first.text === last.text) fail(scene, `the message wording never became specific (${JSON.stringify(first.text)})`);
    if (moved !== null && moved > 1) fail(scene, `the message moved ${moved}px when its wording changed`);
    await closeViewer(scene);
  }

  await setRules([]);
  console.log(`[viewer-shown-rules] ${JSON.stringify(report)}`);
  if (failures.length) throw new Error(`viewer-shown-rules: ${failures.length} problem(s):\n- ${failures.join("\n- ")}\n${JSON.stringify(report)}`);
  return report;
}
