// GravityPort desktop-window flow: paging the viewer with REAL (trusted) key
// input never shows an empty frame, the picture box never jumps, and a held
// arrow key ends on the last asset.
//
// The verdict is taken from PIXELS, not from the DOM: while a scenario runs,
// a sampler keeps capturing the viewer's picture area with CDP
// Page.captureScreenshot and every frame is classified against the stage
// background colour (sampled from the stage corners). A frame is blank when
// the picture area holds only background pixels while the viewer is open. The
// DOM recorder next to it only supplies the picture box positions.
//
// After the paging scenarios, three more groups run against assets added to the
// open library (they page last, so the scenarios above never see them):
//   alpha layers      a half-transparent PNG opened from its card (late preview;
//                     late thumbnail under the copied card picture; no card
//                     picture at all, so the plain block marks the place): every
//                     sampled frame shows the one settled colour (or the block's
//                     black), and no frame has two layers of the asset visible
//   video hand-over   picture -> video -> picture: leaving the video holds its
//                     own frame (a canvas at the video's box), never the picture
//                     before it
//   missing original  picture -> asset whose file is gone -> picture: leaving
//                     the error message empties the held layer
//
// Scenarios (every one runs a one-key-at-a-time pass over EVERY asset and a
// cold held-key pass: ArrowRight with autoRepeat keyDowns ~30ms apart, then
// ArrowLeft back):
//   baseline          previews immediate
//   delay-300/700/1500  every /previews/ request is held back (Fetch.enable
//                     interception with a timed continue)
//   thumbs-uncached   thumbnails and mediums are held back as well, and the
//                     HTTP/memory cache is cleared after the grid has loaded
//   dims-unknown      the asset list/detail responses carry width/height 0
//                     (the state before the import dimension backfill): the
//                     picture must never be drawn at a wrong size or place
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { runDesktopShell } from "./_animated-desktop.mjs";
import { writeFlowArtifact } from "./_artifacts.mjs";
import { dispatchMouse, doubleClick, reloadCdpAndWaitForApp, waitFor } from "./_cdp.mjs";

export const name = "viewer-real-input";
export const description = "real desktop window, trusted ArrowRight/ArrowLeft (single presses and auto-repeat holds) through every asset under preview delays 300/700/1500ms, uncached thumbnails and unknown dimensions: pixel-sampled viewer area is never background-only, the picture box never moves, the hold ends on the last asset";

// Equal-aspect assets (E) share one picture box; V assets have their own shapes.
const SPECS = [
  { key: "E-red", kind: "E", color: [220, 90, 90], width: 2400, height: 1600 },
  { key: "E-green", kind: "E", color: [90, 220, 90], width: 2400, height: 1600 },
  { key: "E-blue", kind: "E", color: [90, 90, 220], width: 2400, height: 1600 },
  { key: "E-magenta", kind: "E", color: [220, 90, 220], width: 2400, height: 1600 },
  { key: "V-portrait-yellow", kind: "V", color: [220, 220, 90], width: 1200, height: 1800 },
  // The flow pins the dark appearance (see drive): on the light stage a white
  // picture is indistinguishable from it, and no colour stays clear of both
  // stages and of the edge blends of every other seed with both.
  { key: "V-wide-white", kind: "V", color: [220, 220, 220], width: 2400, height: 1350 },
  { key: "V-square-cyan", kind: "V", color: [90, 220, 220], width: 1800, height: 1800 },
];
const COUNT = SPECS.length;
const EXTRAS = [
  // Created bottom to top; the grid shows the last one created first.
  // A mid-tone, not a pure primary: every size of the picture (card picture, preview, original) is a separate
  // encoding, and a fully saturated colour comes out visibly different from one encoding to the next, which
  // would read as "another layer" although only one is ever on screen.
  { key: "X-alpha", kind: "alpha", color: [70, 170, 120] },
  { key: "X-miss-after", kind: "image", color: [230, 90, 150] },
  { key: "X-miss", kind: "missing", color: [60, 200, 220] },
  { key: "X-miss-before", kind: "image", color: [200, 220, 40] },
  { key: "X-video-after", kind: "image", color: [140, 60, 200] },
  { key: "X-video", kind: "video", color: [73, 126, 181] },
  { key: "X-video-before", kind: "image", color: [230, 140, 40] },
];
const SCENARIOS = [
  { name: "baseline", previewDelay: 0 },
  { name: "delay-300", previewDelay: 300 },
  { name: "delay-700", previewDelay: 700 },
  { name: "delay-1500", previewDelay: 1500 },
  { name: "thumbs-uncached", previewDelay: 700, thumbDelay: 700 },
  { name: "dims-unknown", previewDelay: 700, zeroDims: true },
];
const BG_TOLERANCE = 28;
const SEED_TOLERANCE = 60;
const BLANK_FRACTION = 0.98;
const BOX_EPSILON = 0.5;
const PIXEL_BOX_SLACK = 3;
const CAPTURE_SCALE = 0.5;
const HOLD_GAP_MS = 30;
const KEYS = {
  right: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  left: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
};

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  const assets = [];
  try {
    // Created oldest first: the gallery lists newest first, so the card order
    // is the reverse; the flow reads the real order from the page.
    for (const spec of SPECS) {
      const filePath = await ctx.makePng(`viewer-real-input-${spec.key}.png`, spec.color, { width: spec.width, height: spec.height });
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: filePath, prompt: `viewer real input ${spec.key}`,
      });
      assets.push({ ...spec, id: created.asset.id });
    }
    for (const asset of assets) {
      const ready = await waitForReady(ctx, server, asset.id);
      asset.previewPath = new URL(ready.preview_url, server.origin).pathname;
      asset.imagePath = new URL(ready.image_url, server.origin).pathname;
      asset.thumbPath = new URL(ready.thumbnail_url, server.origin).pathname;
      asset.mediumPaths = [...new Set(JSON.stringify(ready).match(/\/mediums\/[^"\\]+/g) || [])];
      if (!asset.previewPath.includes("/previews/")) throw new Error(`asset ${asset.key} has no preview derivative: ${asset.previewPath}`);
    }
    // Assets for the layer checks at the end. They are created newest-last
    // (the grid shows the last one first) and parked in the trash, so the
    // paging scenarios never see them.
    for (const extra of EXTRAS) {
      let filePath;
      if (extra.kind === "video") {
        filePath = join(ctx.fixturesDir, `viewer-real-input-${extra.key}.mp4`);
        await copyFile(join(ctx.rootDir, "test", "fixtures", "viewer-video-controls", "portrait.mp4"), filePath);
      } else {
        const [r, g, b] = extra.color;
        filePath = join(ctx.fixturesDir, `viewer-real-input-${extra.key}.png`);
        await sharp({ create: { width: 2400, height: 1600, channels: 4, background: { r, g, b, alpha: extra.kind === "alpha" ? 0.5 : 1 } } }).png().toFile(filePath);
      }
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", { projectId: "default", imagePath: filePath, prompt: `viewer real input ${extra.key}` });
      extra.id = created.asset.id;
    }
    for (const extra of EXTRAS) {
      const deadline = Date.now() + 90000;
      for (;;) {
        const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(extra.id)}`);
        const asset = detail?.asset || {};
        const fields = asset.business_fields || {};
        if (Number(fields.width) > 100 && Number(fields.height) > 100 && (extra.kind === "video" || (asset.preview_ready === true && asset.thumbnail_ready === true))) {
          if (extra.kind !== "video") extra.previewPath = new URL(asset.preview_url, server.origin).pathname;
          break;
        }
        if (Date.now() > deadline) throw new Error(`extra asset ${extra.key} never became ready`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    await ctx.api(server.origin, "POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: EXTRAS.map((extra) => extra.id) });
  } finally {
    // The desktop shell opens the same library: the flow's server stops first.
    await server.stop();
  }
  return runDesktopShell(ctx, (shell) => drive(shell, assets, ctx, EXTRAS));
}

async function waitForReady(ctx, server, assetId) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(assetId)}`);
    const asset = detail?.asset || {};
    const fields = asset.business_fields || {};
    if (Number(fields.width) > 100 && Number(fields.height) > 100 && asset.preview_ready === true && asset.thumbnail_ready === true) return asset;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`asset ${assetId} never became ready (dimensions, thumbnail, preview)`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------

async function drive({ cdp, origin }, assets, ctx, extras) {
  await cdp.send("Page.enable");
  await cdp.send("Network.enable");
  const state = { previewDelay: 0, thumbDelay: 0, zeroDims: false, failPaths: [], slowPaths: [] };
  installInterception(cdp, state);
  const netLog = [];
  cdp.onEvent((message) => {
    const kindOf = (url) => (/\/previews\//.test(url) ? "preview" : /\/thumbnails\//.test(url) ? "thumb" : /\/mediums\//.test(url) ? "medium" : "");
    if (message.method === "Network.requestWillBeSent") { const kind = kindOf(message.params.request.url); if (kind) netLog.push({ t: Date.now(), ev: "sent", kind, id: message.params.requestId, name: message.params.request.url.split("/").pop().slice(0, 40) }); }
    else if (message.method === "Network.loadingFinished" || message.method === "Network.loadingFailed") { const sent = netLog.find((entry) => entry.id === message.params.requestId); if (sent) netLog.push({ t: Date.now(), ev: message.method === "Network.loadingFinished" ? "done" : "failed", kind: sent.kind, id: sent.id, name: sent.name }); }
  });

  const cardsReady = `document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length >= ${COUNT}`;
  const thumbsLoaded = `Array.from(document.querySelectorAll('.asset-card img')).every((img) => img.complete && img.naturalWidth > 0)`;
  const sceneExpr = `(() => ({ cards: document.querySelectorAll('.asset-card').length, viewer: Boolean(document.querySelector('.image-viewer')), title: document.querySelector('.viewer-title span')?.textContent || null }))()`;
  const wait = (expression, label, timeoutMs = 30000) => waitFor(cdp, expression, label, { timeoutMs, scene: sceneExpr });
  const cardSelector = (id) => `document.querySelector('.asset-card[data-asset-id="${id}"]')`;

  const press = async (key) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  };
  // A held key: one fresh keyDown, then autoRepeat keyDowns, one keyUp at the end.
  const hold = async (key, count) => {
    for (let i = 0; i < count; i += 1) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...key, autoRepeat: i > 0 });
      await sleep(HOLD_GAP_MS);
    }
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  };
  const settledExpr = (index) => `(() => {
    const heldVisible = () => { const el = document.querySelector('.image-viewer .viewer-held'); return Boolean(el) && getComputedStyle(el).visibility === 'visible'; };
    const title = document.querySelector('.viewer-title span');
    const index = parseInt((title?.textContent || '0').split('/')[0], 10) || 0;
    const img = document.querySelector('.image-viewer img.viewer-image');
    if (index !== ${index} || !img) return false;
    return getComputedStyle(img).visibility !== 'hidden' && img.complete && img.naturalWidth > 0
      && !heldVisible() && !document.querySelector('.image-viewer img.viewer-underlay');
  })()`;
  const viewerIndex = () => cdp.evaluate(`parseInt((document.querySelector('.viewer-title span')?.textContent || '0').split('/')[0], 10) || 0`);

  const geometry = async () => cdp.evaluate(`(() => {
    const stage = document.querySelector('.image-viewer .viewer-stage').getBoundingClientRect();
    const controls = document.querySelector('.image-viewer .viewer-controls').getBoundingClientRect();
    return { x: stage.x, y: stage.y, w: stage.width, h: stage.height, controlsTop: controls.top };
  })()`);
  const capture = async (clip) => {
    const shot = await captureClip(cdp, clip);
    if (!shot?.data) throw new Error("Page.captureScreenshot returned no data");
    return shot.data;
  };

  const loadGrid = async (label) => {
    await cdp.send("Network.clearBrowserCache");
    await reloadCdpAndWaitForApp(cdp, { expression: cardsReady, label: `${label}: gallery after reload`, timeoutMs: 60000 });
    await wait(thumbsLoaded, `${label}: grid thumbnails loaded`, 60000);
    // The browser has now seen the cards the way a user who scrolled the grid
    // has; only the uncached-thumbnails scenario drops the cache again.
    if (state.thumbDelay > 0) await cdp.send("Network.clearBrowserCache");
    await cdp.evaluate(RECORDER);
    return cdp.evaluate(`Array.from(document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)')).map((el) => el.getAttribute('data-asset-id')).slice(0, ${COUNT})`);
  };
  const openViewer = async (id, label) => {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await doubleClick(cdp, cardSelector(id), { label: `${label}: card` });
      try {
        await wait(`Boolean(document.querySelector('.image-viewer img.viewer-image'))`, `${label}: viewer open (try ${attempt})`, 8000);
        return;
      } catch (error) { lastError = error; }
    }
    throw lastError;
  };

  // ---- appearance: pinned dark ----
  // The viewer stage follows the appearance (52,52,52 dark, 222,222,222
  // light, which the CI runners use). The seed colours, and the half-blended
  // rows at their edges on a 1x screen, stay apart on the dark stage only: on
  // the light one a red edge read as another seed outside its box. The flow
  // checks motion, not appearance, so it sets the app's own appearance to
  // dark, which every reload below keeps.
  await cdp.evaluate(`(() => {
    let value = {};
    try { value = JSON.parse(localStorage.getItem('gravityport.preferences') || '{}') || {}; } catch {}
    localStorage.setItem('gravityport.preferences', JSON.stringify({ ...value, appearance: '深色' }));
    return true;
  })()`);

  // ---- calibration: stage geometry and background colour, once ----
  const firstOrder = await loadGrid("calibration");
  if (!(await cdp.evaluate(`Boolean(document.querySelector('.app.dark'))`))) throw new Error("the dark appearance did not take: the seed colours are chosen for the dark stage");
  if (new Set(firstOrder).size !== COUNT) throw new Error(`gallery shows ${firstOrder.length} cards, want ${COUNT}`);
  await openViewer(firstOrder[0], "calibration");
  await wait(settledExpr(1), "calibration: first picture settled", 30000);
  const geo = await geometry();
  const clip = { x: geo.x + 72, y: geo.y + 4, width: geo.w - 144, height: geo.controlsTop - geo.y - 12 };
  const patches = [
    { x: geo.x + 6, y: geo.y + 6, width: 8, height: 8 },
    { x: geo.x + geo.w - 14, y: geo.y + 6, width: 8, height: 8 },
    { x: geo.x + 6, y: geo.y + geo.h - 14, width: 8, height: 8 },
  ];
  const backgrounds = [];
  for (const patch of patches) backgrounds.push(await meanColor(await capture(patch)));
  for (const seed of assets) {
    const nearest = Math.min(...backgrounds.map((bg) => colorDistance(bg, seed.color)));
    if (nearest < 90) throw new Error(`seed colour ${seed.key} ${seed.color} is too close to the stage background ${JSON.stringify(backgrounds)} (${nearest})`);
  }
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await wait(`!document.querySelector('.image-viewer')`, "calibration: viewer closed");

  const classifyOptions = { backgrounds, seeds: assets, clip };
  const results = {};
  const failures = [];
  let baselineSettled = null;

  for (const scenario of SCENARIOS) {
    const scenarioResult = { passes: {} };
    const fail = (message) => failures.push(`[${scenario.name}] ${message}`);
    results[scenario.name] = scenarioResult;
    state.previewDelay = scenario.previewDelay;
    state.thumbDelay = scenario.thumbDelay || 0;
    state.zeroDims = Boolean(scenario.zeroDims);
    await applyInterception(cdp, state);

    const settled = {}; // asset id -> { box, pixel }
    for (const pass of ["step", "hold"]) {
      const label = `${scenario.name}/${pass}`;
      const order = await loadGrid(label);
      const idAt = (index) => order[index - 1];
      const assetAt = (index) => assets.find((asset) => asset.id === idAt(index));
      if (order.length !== COUNT || order.some((id) => !assets.some((asset) => asset.id === id))) {
        fail(`${pass}: gallery cards are ${JSON.stringify(order)}`);
        continue;
      }
      const sampler = startSampler(cdp, clip);
      sampler.phase = "open";
      await cdp.evaluate(`window.__vr.samples.length = 0; window.__vr.keys.length = 0; window.__vr.on = true;`);
      await openViewer(idAt(1), label);
      const passResult = { order: order.map((id) => assets.find((asset) => asset.id === id).key) };
      const passFail = (message) => fail(`${pass}: ${message}`);

      if (pass === "step") {
        // Every asset, one real key press at a time, the last frame of each
        // judged after it settled too.
        for (let index = 1; index <= COUNT; index += 1) {
          if (index > 1) {
            sampler.phase = "step";
            await press(KEYS.right);
          }
          await wait(settledExpr(index), `${label}: asset ${index}/${COUNT} settled`, 40000);
          sampler.phase = "settled";
          const box = await cdp.evaluate(`(() => { const r = document.querySelector('.image-viewer img.viewer-image').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
          const frame = await analyzeFrame(await capture(clip), classifyOptions);
          const asset = assetAt(index);
          settled[asset.id] = { box };
          if (frame.dominant !== asset.key) passFail(`asset ${index} (${asset.key}) settled frame shows ${frame.dominant || "no picture"} (bg ${frame.backgroundFraction.toFixed(2)}, foreign ${frame.foreignFraction.toFixed(2)} mean ${JSON.stringify(frame.foreignMean)}, dom box ${JSON.stringify(box.map(Math.round))}, clip ${JSON.stringify(clip)})`);
          const coverage = frame.coverageOfExpected(asset, settled);
          if (!(coverage >= 0.9)) passFail(`asset ${index} (${asset.key}) settled frame covers only ${coverage.toFixed(2)} of its box`);
        }
        passResult.settledBoxes = Object.fromEntries(assets.map((asset) => [asset.key, settled[asset.id]?.box?.map((v) => Math.round(v * 2) / 2)]));
        const eBoxes = assets.filter((asset) => asset.kind === "E").map((asset) => settled[asset.id]?.box).filter(Boolean);
        if (eBoxes.some((box) => !sameBox(box, eBoxes[0]))) passFail(`equal-aspect assets settle at different boxes ${JSON.stringify(eBoxes)}`);
        if (scenario.name === "baseline") baselineSettled = settled;
        else if (baselineSettled) {
          for (const asset of assets) {
            const a = baselineSettled[asset.id]?.box;
            const b = settled[asset.id]?.box;
            if (a && b && !sameBox(a, b)) passFail(`${asset.key} settles at ${JSON.stringify(b)} but ${JSON.stringify(a)} in the baseline`);
          }
        }
      } else {
        // The open is judged like any other moment (phase "open", no exemption: the
        // first frame already holds the card's own pixels). The hold itself starts
        // once the first asset has painted; every other asset is still cold.
        await wait(settledExpr(1), `${label}: first asset settled before the held ArrowRight`, 40000);
        // Forward hold across all assets (cold: every preview still to come).
        sampler.phase = "hold-right";
        await cdp.evaluate(`window.__vr.keys.length = 0`);
        await hold(KEYS.right, COUNT - 1);
        const afterHold = await viewerIndex();
        await wait(settledExpr(COUNT), `${label}: last asset settled after the held ArrowRight`, 40000);
        sampler.phase = "settled";
        const keysRight = await cdp.evaluate(`window.__vr.keys.slice()`);
        passResult.rightKeys = { count: keysRight.length, repeats: keysRight.filter((key) => key.repeat).length, trusted: keysRight.every((key) => key.trusted) };
        passResult.indexAfterRightHold = afterHold;
        passResult.finalIndexRight = await viewerIndex();
        if (keysRight.length !== COUNT - 1 || keysRight.filter((key) => key.repeat).length !== COUNT - 2 || !keysRight.every((key) => key.trusted)) {
          passFail(`the held ArrowRight reached the page as ${JSON.stringify(passResult.rightKeys)}, want ${COUNT - 1} trusted keydowns with ${COUNT - 2} auto-repeats`);
        }
        if (passResult.finalIndexRight !== COUNT) passFail(`held ArrowRight from 1 ended on ${passResult.finalIndexRight}, want ${COUNT}`);
        const lastFrame = await analyzeFrame(await capture(clip), classifyOptions);
        if (lastFrame.dominant !== assetAt(COUNT).key) passFail(`after the held ArrowRight the picture is ${lastFrame.dominant || "empty"}, want ${assetAt(COUNT).key}`);

        // One more ArrowRight: the product wraps to the first asset (navigateAsset is modular).
        sampler.phase = "wrap";
        await press(KEYS.right);
        await wait(settledExpr(1), `${label}: wrapped to the first asset`, 40000);
        // A warm asset can settle between two captures: keep the phase open until the sampler has seen it twice.
        for (let waited = 0; waited < 60 && sampler.frames.filter((frame) => frame.phase === "wrap").length < 2; waited += 1) await sleep(40);
        passResult.wrapIndex = await viewerIndex();
        await press(KEYS.left);
        await wait(settledExpr(COUNT), `${label}: wrapped back to the last asset`, 40000);

        // Hold ArrowLeft back through every asset.
        sampler.phase = "hold-left";
        await cdp.evaluate(`window.__vr.keys.length = 0`);
        await hold(KEYS.left, COUNT - 1);
        await wait(settledExpr(1), `${label}: first asset settled after the held ArrowLeft`, 40000);
        sampler.phase = "settled";
        const keysLeft = await cdp.evaluate(`window.__vr.keys.slice()`);
        passResult.leftKeys = { count: keysLeft.length, repeats: keysLeft.filter((key) => key.repeat).length, trusted: keysLeft.every((key) => key.trusted) };
        passResult.finalIndexLeft = await viewerIndex();
        if (passResult.finalIndexLeft !== 1) passFail(`held ArrowLeft from ${COUNT} ended on ${passResult.finalIndexLeft}, want 1`);
        if (passResult.wrapIndex !== 1) passFail(`ArrowRight on the last asset went to ${passResult.wrapIndex}, want the wrap to 1`);
      }

      const frames = await sampler.stop();
      const dom = await cdp.evaluate(`window.__vr.on = false, window.__vr.samples.slice()`);
      const judge = await judgeFrames(frames, dom, { assets, order, settled, clip, backgrounds, ctx, scenarioName: scenario.name });
      passResult.frames = frames.length;
      passResult.framesByPhase = judge.byPhase;
      passResult.blankFrames = judge.blank;
      passResult.blankByPhase = judge.blankByPhase;
      if (judge.blank) console.log(`[viewer-real-input] ${label} blank frames by state: ${JSON.stringify(judge.blankTags)} underlay: ${JSON.stringify(judge.blankUnder)}`);
      if (judge.blank && scenario.name === "delay-300") console.log(`[viewer-real-input] net around first blank (${label}): ${JSON.stringify(netLog.filter((entry) => entry.t > judge.firstBlankAt - 1500 && entry.t < judge.firstBlankAt + 900).map((entry) => `${entry.t - judge.firstBlankAt} ${entry.ev} ${entry.kind} ${entry.name}`))}`);
      passResult.foreignFrames = judge.foreign;
      passResult.pixelBoxProblems = judge.pixelBox;
      passResult.domSamples = dom.length;
      passResult.heldSamples = dom.filter((sample) => sample.held).length;
      passResult.underlaySamples = dom.filter((sample) => sample.under).length;
      passResult.distinctBoxes = judge.distinctBoxes;
      passResult.domWrongBox = judge.domWrongBox;
      passResult.visitedIndexes = judge.visited;
      if (frames.length < 10) passFail(`only ${frames.length} pixel frames were sampled`);
      for (const [phase, count] of Object.entries(judge.byPhase)) {
        if (phase !== "open" && phase !== "settled" && count < 2) passFail(`only ${count} pixel frame(s) sampled in phase ${phase}`);
      }
      for (const [phase, count] of Object.entries(judge.blankByPhase)) {
        if (count) passFail(`${count} blank pixel frame(s) in phase ${phase}: the viewer area held only the stage background`);
      }
      if (judge.foreign) passFail(`${judge.foreign} frame(s) show colours that belong to no asset (first: ${judge.firstForeign})`);
      if (judge.pixelBox) passFail(`${judge.pixelBox} frame(s) draw a picture outside or short of its settled box (first: ${judge.firstPixelBox})`);
      if (judge.domWrongBox) passFail(`${judge.domWrongBox} DOM sample(s) show a picture away from its settled box (first: ${judge.firstDomWrong})`);
      if (judge.distinctBoxes > 1) passFail(`equal-aspect pictures were drawn in ${judge.distinctBoxes} distinct boxes ${JSON.stringify(judge.equalBoxList)}`);
      if (pass === "hold") {
        const expected = new Set(Array.from({ length: COUNT }, (_, i) => i + 1));
        const missing = [...expected].filter((index) => !judge.visited.includes(index));
        passResult.visitedMissing = missing;
        if (missing.length) passFail(`the held keys never showed asset index ${missing.join(",")}`);
      }
      scenarioResult.passes[pass] = passResult;

      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await wait(`!document.querySelector('.image-viewer')`, `${label}: viewer closed`);
    }
    console.log(`[viewer-real-input] ${scenario.name}: ${JSON.stringify(summarize(scenarioResult))}`);
  }

  // ---- the held frame follows the picture's CURRENT screen box ----
  // Zoom to 1:1 and drag, then flip: before the new picture paints, the held
  // layer must sit exactly where the picture was on screen at the flip (same
  // for a resized window), and be clipped to the stage like the picture was.
  {
    // Thumbnails held back too, so the held frame stays up for ~1.5s to be sampled.
    state.previewDelay = 1500; state.thumbDelay = 1500; state.zeroDims = false;
    await applyInterception(cdp, state);
    const label = "held-follows-view";
    const order = await loadGrid(label);
    await openViewer(order[0], label);
    await wait(settledExpr(1), `${label}: first asset settled`, 40000);
    const mouse = (params) => dispatchMouse(cdp, { button: "left", clickCount: 1, ...params }, { reason: "zoomed-in drag of the picture (raw pointer path, not a click on an element)" });
    const key1 = { key: "1", code: "Digit1", windowsVirtualKeyCode: 49, text: "1" };
    const rectExpr = (selector) => `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`;
    const flipProbe = async (index, what) => {
      await cdp.evaluate(`(() => { const hs = window.__hs = { rows: [], timer: 0 }; const rect = (el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
        hs.timer = setInterval(() => { hs.ticks = (hs.ticks || 0) + 1; const held0 = document.querySelector('.image-viewer img.viewer-held'); if (held0) hs.exists = (hs.exists || 0) + 1; const held = document.querySelector('.image-viewer img.viewer-held'); const img = document.querySelector('.image-viewer img.viewer-image');
          if (held && getComputedStyle(held).visibility === 'visible') hs.rows.push({ held: rect(held), newDone: Boolean(img) && img.complete && img.naturalWidth > 0, overflow: getComputedStyle(held.parentElement).overflow, parent: rect(held.parentElement), stage: rect(document.querySelector('.image-viewer .viewer-stage')) }); }, 6); })()`);
      const before = await cdp.evaluate(rectExpr(".image-viewer img.viewer-image"));
      await press(KEYS.right);
      await wait(settledExpr(index), `${label}: ${what}: asset ${index} settled after the flip`, 40000);
      const probed = await cdp.evaluate(`(() => { clearInterval(window.__hs.timer); const hs = window.__hs; return { rows: hs.rows, ticks: hs.ticks, exists: hs.exists }; })()`);
      const rows = probed.rows;
      const pending = rows.filter((row) => !row.newDone);
      const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
      if (pending.length < 2) failures.push(`[held-follows-view] ${what}: only ${pending.length} sample(s) of the held frame before the new picture painted`);
      const off = pending.filter((row) => !near(row.held, before));
      if (off.length) failures.push(`[held-follows-view] ${what}: ${off.length}/${pending.length} held-frame sample(s) sit away from the picture's box at the flip (first: held ${JSON.stringify(off[0].held.map(Math.round))}, was ${JSON.stringify(before.map(Math.round))})`);
      const unclipped = pending.filter((row) => row.overflow !== "hidden" || !near(row.parent, row.stage));
      if (unclipped.length) failures.push(`[held-follows-view] ${what}: held layer is not clipped to the stage (overflow ${unclipped[0].overflow}, container ${JSON.stringify(unclipped[0].parent.map(Math.round))}, stage ${JSON.stringify(unclipped[0].stage.map(Math.round))})`);
      console.log(`[viewer-real-input] held-follows-view ${what}: ${JSON.stringify({ samples: pending.length, all: rows.length, ticks: probed.ticks, exists: probed.exists, before: before.map(Math.round), firstHeld: pending[0]?.held.map(Math.round) })}`);
    };
    const zoomAndDrag = async () => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...key1 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key1 });
      await wait(`document.querySelector('.image-viewer .viewer-controls output')?.textContent === '100%'`, `${label}: zoomed to 1:1`);
      const geoNow = await geometry();
      const cx = geoNow.x + geoNow.w / 2, cy = geoNow.y + (geoNow.controlsTop - geoNow.y) / 2;
      await mouse({ type: "mouseMoved", x: cx, y: cy });
      await mouse({ type: "mousePressed", x: cx, y: cy, buttons: 1 });
      for (let step = 1; step <= 6; step += 1) { await mouse({ type: "mouseMoved", x: cx - 30 * step, y: cy - 20 * step, buttons: 1 }); await sleep(20); }
      await mouse({ type: "mouseReleased", x: cx - 180, y: cy - 120 });
      await sleep(150);
    };
    await zoomAndDrag();
    await flipProbe(2, "zoomed 1:1 and dragged");
    // Fresh open (grid reloaded, cache dropped) so the next neighbour is cold again.
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await wait(`!document.querySelector('.image-viewer')`, `${label}: viewer closed for the resize round`);
    const secondOrder = await loadGrid(`${label}/resize`);
    await openViewer(secondOrder[0], `${label}/resize`);
    await wait(settledExpr(1), `${label}: first asset settled (resize round)`, 40000);
    await zoomAndDrag();
    const viewport = await cdp.evaluate(`({ w: innerWidth, h: innerHeight })`);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: viewport.w - 220, height: viewport.h - 140, deviceScaleFactor: 0, mobile: false });
    await sleep(500); /* e2e-sleep: the metrics override applies asynchronously, give the layout time to settle */
    await flipProbe(2, "window resized while zoomed");
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await wait(`!document.querySelector('.image-viewer')`, `${label}: viewer closed`);
  }


  // ---- flipping past an asset that is never shown keeps the held picture ----
  // A is on screen. B is slow all the way (its picture and its thumbnails never
  // arrive while it is selected), C is quick. B is never really on screen, so
  // the held layer keeps A until C takes over: every frame from the first flip
  // on shows A or C, never an empty stage, never B, and A never after C.
  {
    const label = "flip-through";
    state.previewDelay = 0; state.thumbDelay = 0; state.zeroDims = false; state.slowPaths = [];
    await applyInterception(cdp, state);
    const order = await loadGrid(label);
    const [assetA, assetB, assetC] = [0, 1, 2].map((i) => assets.find((asset) => asset.id === order[i]));
    // The slow files are set before A opens: A's own preview warms its
    // neighbours' previews, and one that already sat decoded would skip the wait.
    await cdp.send("Network.clearBrowserCache");
    state.slowPaths = [assetB.previewPath, assetB.thumbPath, ...assetB.mediumPaths].map((path) => ({ path, delay: 4000 }));
    await applyInterception(cdp, state);
    await openViewer(assetA.id, label);
    await wait(settledExpr(1), `${label}: A settled`, 40000);
    const sampler = startSampler(cdp, clip);
    sampler.phase = "a-to-b";
    await press(KEYS.right);
    await wait(`(document.querySelector('.viewer-title span')?.textContent || '').startsWith('2 /')`, `${label}: B selected`, 10000);
    await sleep(600); /* e2e-sleep: B stays selected and slow while the held picture is sampled */
    sampler.phase = "b-to-c";
    await press(KEYS.right);
    await wait(`(document.querySelector('.viewer-title span')?.textContent || '').startsWith('3 /')`, `${label}: C selected`, 10000);
    await wait(settledExpr(3), `${label}: C settled`, 60000);
    await sleep(300); /* e2e-sleep: let the sampler see the first frames after C settled */
    const frames = await sampler.stop();
    const sequence = [assetA.key, assetC.key];
    let highest = -1;
    let backward = 0;
    let blank = 0;
    let foreign = 0;
    let firstBad = "";
    const seen = new Set();
    for (const frame of frames) {
      const analysis = await analyzeFrame(frame.data, classifyOptions);
      const rank = sequence.indexOf(analysis.dominant);
      if (rank < 0) {
        if (analysis.dominant === assetB.key) { foreign += 1; if (!firstBad) firstBad = `${frame.phase}: B on screen`; }
        else { blank += 1; if (!firstBad) firstBad = `${frame.phase}: no picture`; }
        continue;
      }
      seen.add(analysis.dominant);
      if (rank < highest) { backward += 1; if (!firstBad) firstBad = `${frame.phase}: ${analysis.dominant} after ${sequence[highest]}`; }
      highest = Math.max(highest, rank);
    }
    const detail = { frames: frames.length, seen: [...seen], blank, foreign, backward };
    console.log(`[viewer-real-input] ${label}: ${JSON.stringify(detail)}`);
    results[label] = detail;
    if (frames.length < 15) failures.push(`[${label}] only ${frames.length} pixel frames were sampled`);
    if (!seen.has(assetA.key) || !seen.has(assetC.key)) failures.push(`[${label}] the flip never showed ${!seen.has(assetA.key) ? assetA.key : assetC.key} (seen ${JSON.stringify([...seen])})`);
    if (blank || foreign || backward) failures.push(`[${label}] ${blank} empty, ${foreign} wrong and ${backward} backward frame(s) while flipping past a slow asset (first: ${firstBad})`);
    state.slowPaths = [];
    await applyInterception(cdp, state);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await wait(`!document.querySelector('.image-viewer')`, `${label}: viewer closed`);
  }

  // ---- the picture that was really on screen is handed over, whichever layer it was ----
  // A opens from its grid card and only gets as far as the copied card picture
  // (its own files are slow). Flipping on to B, which is slow too, must keep
  // that card picture on screen until B has something of its own: no frame
  // shows the empty stage, and every frame shows A and then B.
  {
    const label = "card-handover";
    state.previewDelay = 0; state.thumbDelay = 0; state.zeroDims = false; state.slowPaths = [];
    await applyInterception(cdp, state);
    const order = await loadGrid(label);
    const [assetA, assetB] = [0, 1].map((i) => assets.find((asset) => asset.id === order[i]));
    state.slowPaths = [assetA, assetB].flatMap((asset) => [asset.previewPath, asset.thumbPath, ...asset.mediumPaths]).map((path) => ({ path, delay: 3500 }));
    await cdp.send("Network.clearBrowserCache");
    await applyInterception(cdp, state);
    const sampler = startSampler(cdp, clip);
    sampler.phase = "open";
    await openViewer(assetA.id, label);
    await sleep(900); /* e2e-sleep: A shows only its copied card picture while its own files are slow */
    sampler.phase = "flip";
    await press(KEYS.right);
    await wait(`(document.querySelector('.viewer-title span')?.textContent || '').startsWith('2 /')`, `${label}: B selected`, 10000);
    await wait(settledExpr(2), `${label}: B settled`, 40000);
    await sleep(300); /* e2e-sleep: let the sampler see the first frames after B settled */
    const frames = await sampler.stop();
    let blank = 0;
    let backward = 0;
    let firstBad = "";
    let highest = -1;
    const seen = new Set();
    const sequence = [assetA.key, assetB.key];
    for (const frame of frames) {
      if (frame.phase === "open") continue;
      const analysis = await analyzeFrame(frame.data, classifyOptions);
      const rank = sequence.indexOf(analysis.dominant);
      if (rank < 0) { blank += 1; if (!firstBad) firstBad = `${frame.phase}: ${analysis.dominant || "no picture"}`; continue; }
      seen.add(analysis.dominant);
      if (rank < highest) { backward += 1; if (!firstBad) firstBad = `${frame.phase}: ${analysis.dominant} after ${sequence[highest]}`; }
      highest = Math.max(highest, rank);
    }
    const detail = { frames: frames.length, seen: [...seen], blank, backward };
    console.log(`[viewer-real-input] ${label}: ${JSON.stringify(detail)}`);
    results[label] = detail;
    if (frames.length < 15) failures.push(`[${label}] only ${frames.length} pixel frames were sampled`);
    if (!seen.has(assetA.key) || !seen.has(assetB.key)) failures.push(`[${label}] the flip never showed ${!seen.has(assetA.key) ? assetA.key : assetB.key} (seen ${JSON.stringify([...seen])})`);
    if (blank || backward) failures.push(`[${label}] ${blank} empty and ${backward} backward frame(s) after A's card picture was on screen (first: ${firstBad})`);
    state.slowPaths = [];
    await applyInterception(cdp, state);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await wait(`!document.querySelector('.image-viewer')`, `${label}: viewer closed`);
  }

  // ---- one layer per asset, and an honest held layer ----
  // Extra assets join the library now: they are the newest, so they sit at the
  // top of the grid, and nothing above ever paged over them.
  {
    // Seeded and trashed before the shell started (the shell's import roots
    // do not reach the fixtures); put back now, newest on top.
    for (const extra of extras) await ctx.api(origin, "POST", `/api/assets/default/${encodeURIComponent(extra.id)}/restore`);
    const byKey = Object.fromEntries(extras.map((extra) => [extra.key, extra]));
    const bgDistance = (extra) => Math.min(...backgrounds.map((bg) => colorDistance(bg, extra.color)));
    for (const extra of extras.filter((entry) => entry.kind !== "alpha")) {
      if (bgDistance(extra) < 90) throw new Error(`extra colour ${extra.key} is too close to the stage background`);
    }
    const expectedTop = ["X-video-before", "X-video", "X-video-after", "X-miss-before", "X-miss", "X-miss-after", "X-alpha"];
    const failExtra = (message) => failures.push(`[layers] ${message}`);
    const seeds = extras.filter((extra) => extra.kind !== "alpha").map((extra) => ({ key: extra.key, color: extra.color }));
    const analysisOptions = { backgrounds, seeds, clip };

    const loadAllCards = async (label, { waitThumbs = true } = {}) => {
      await cdp.send("Network.clearBrowserCache");
      await reloadCdpAndWaitForApp(cdp, { expression: `document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length >= ${COUNT + extras.length}`, label: `${label}: gallery after reload`, timeoutMs: 60000 });
      if (waitThumbs) await wait(thumbsLoaded, `${label}: grid thumbnails loaded`, 60000);
      // Later requests for thumbnails must go out again (and be held back).
      if (state.thumbDelay > 0 && waitThumbs) await cdp.send("Network.clearBrowserCache");
      await cdp.evaluate(RECORDER);
      await cdp.evaluate(LAYER_RECORDER);
      await cdp.evaluate(VIEWER_WATCH);
      return cdp.evaluate(`Array.from(document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)')).map((el) => el.getAttribute('data-asset-id'))`);
    };
    const keyOfId = (id) => extras.find((extra) => extra.id === id)?.key || null;
    const closeViewer = async (label) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await wait(`!document.querySelector('.image-viewer')`, `${label}: viewer closed`);
    };
    const centrePixel = async (base64) => {
      const { data, width, height, channels } = await decode(base64);
      const at = ((height >> 1) * width + (width >> 1)) * channels;
      return [data[at], data[at + 1], data[at + 2]];
    };
    const setNetwork = async ({ previewDelay, thumbDelay, failPaths = [] }) => {
      state.previewDelay = previewDelay; state.thumbDelay = thumbDelay; state.zeroDims = false; state.failPaths = failPaths;
      await applyInterception(cdp, state);
    };
    const lxOn = (on) => cdp.evaluate(`window.__lx.on = ${on}`);
    const lxRead = () => cdp.evaluate(`({ samples: window.__lx.samples, overlap: window.__lx.overlap.slice(0, 20), overlapCount: window.__lx.overlapCount, held: window.__lx.held, heldCanvas: window.__lx.heldCanvas.slice(0, 5) })`);
    const lxReset = () => cdp.evaluate(`(window.__lx.samples = 0, window.__lx.overlap.length = 0, window.__lx.overlapCount = 0, window.__lx.held = {}, window.__lx.heldCanvas.length = 0, true)`);

    // ---- alpha: one layer, one colour, in every frame ----
    const alphaCases = [
      { name: "late-preview", previewDelay: 400, thumbDelay: 0, noCard: false },
      { name: "late-thumbnail-under-the-card-picture", previewDelay: 1200, thumbDelay: 700, noCard: false },
      { name: "plain-block-no-card-picture", previewDelay: 500, thumbDelay: 3000, noCard: true },
    ];
    for (const alphaCase of alphaCases) {
      const label = `layers/alpha/${alphaCase.name}`;
      await setNetwork({ previewDelay: alphaCase.previewDelay, thumbDelay: alphaCase.thumbDelay });
      const order = await loadAllCards(label, { waitThumbs: !alphaCase.noCard });
      const alphaId = byKey["X-alpha"].id;
      if (JSON.stringify(order.slice(0, expectedTop.length).map(keyOfId)) !== JSON.stringify(expectedTop)) {
        failExtra(`${label}: the grid starts with ${JSON.stringify(order.slice(0, expectedTop.length).map(keyOfId))}, want ${JSON.stringify(expectedTop)}`);
        continue;
      }
      await lxReset();
      const sampler = startSampler(cdp, clip);
      sampler.phase = "open";
      await lxOn(true);
      await openViewer(alphaId, label);
      try {
        await wait(settledExpr(order.indexOf(alphaId) + 1), `${label}: picture settled`, 60000);
      } catch (error) {
        await sampler.stop().catch(() => []);
        const facts = await cdp.evaluate(`({
          watch: window.__viewerWatch?.events || null,
          cards: Array.from(document.querySelectorAll('.asset-card[data-asset-id]')).map((el) => el.getAttribute('data-asset-id')),
          sync: window.__mosaLibrarySync?.stats?.() || null,
        })`).catch((readError) => ({ readError: String(readError?.message || readError) }));
        if (Array.isArray(facts?.cards)) {
          facts.missing = order.filter((id) => !facts.cards.includes(id)).map((id) => keyOfId(id) || id);
          facts.cards = facts.cards.map((id) => keyOfId(id) || id);
        }
        throw new Error(`${error.message}; viewer facts ${JSON.stringify(facts)}`, { cause: error });
      }
      sampler.phase = "settled";
      await sleep(300); /* e2e-sleep: lets the sampler see the settled colour after the last late layer */
      const settledColour = await centrePixel(await capture(clip));
      const frames = await sampler.stop();
      await lxOn(false);
      const lx = await lxRead();
      let off = 0;
      let firstOff = "";
      let blackFrames = 0;
      for (const frame of frames) {
        const colour = await centrePixel(frame.data);
        const isSettled = colorDistance(colour, settledColour) <= 16;
        const isBlock = alphaCase.noCard && colour.every((value) => value <= 24);
        if (isBlock) blackFrames += 1;
        if (!isSettled && !isBlock) { off += 1; if (!firstOff) firstOff = `${frame.phase} ${JSON.stringify(colour)} vs settled ${JSON.stringify(settledColour)}`; }
      }
      const detail = { frames: frames.length, settledColour, off, blackFrames, layerSamples: lx.samples, overlapSamples: lx.overlapCount, overlapKinds: [...new Set(lx.overlap)] };
      console.log(`[viewer-real-input] ${label}: ${JSON.stringify(detail)}`);
      results[label] = detail;
      if (frames.length < 5) failExtra(`${label}: only ${frames.length} pixel frames were sampled`);
      if (colorDistance(settledColour, byKey["X-alpha"].color) < 40) failExtra(`${label}: the settled colour ${JSON.stringify(settledColour)} shows no transparency, the check is vacuous`);
      if (off) failExtra(`${label}: ${off} frame(s) show a colour that is not the picture's own (first: ${firstOff})`);
      if (lx.overlapCount) failExtra(`${label}: ${lx.overlapCount} sample(s) have two layers of the asset visible at once (${JSON.stringify([...new Set(lx.overlap)])})`);
      if (lx.samples < 10) failExtra(`${label}: only ${lx.samples} layer samples were taken`);
      if (alphaCase.noCard && !blackFrames) failExtra(`${label}: no frame showed the plain block, the no-card path was not taken`);
      await closeViewer(label);
    }

    // ---- video / missing original: the held layer only ever holds what was just on screen ----
    const triples = [
      { name: "video", before: "X-video-before", middle: "X-video", after: "X-video-after", index: 1 },
      { name: "missing", before: "X-miss-before", middle: "X-miss", after: "X-miss-after", index: 4 },
    ];
    for (const triple of triples) {
      const label = `layers/${triple.name}`;
      const isVideo = triple.name === "video";
      await setNetwork({ previewDelay: 0, thumbDelay: 0, failPaths: isVideo ? [] : [byKey[triple.middle].previewPath] });
      const order = await loadAllCards(label);
      if (JSON.stringify(order.slice(0, expectedTop.length).map(keyOfId)) !== JSON.stringify(expectedTop)) {
        failExtra(`${label}: the grid starts with ${JSON.stringify(order.slice(0, expectedTop.length).map(keyOfId))}`);
        continue;
      }
      await openViewer(byKey[triple.before].id, label);
      await wait(settledExpr(triple.index), `${label}: the picture before settled`, 40000);
      await press(KEYS.right);
      let videoFacts = null;
      if (isVideo) {
        await wait(`(() => { const v = document.querySelector('.image-viewer video'); const h = document.querySelector('.image-viewer .viewer-held'); return Boolean(v) && v.readyState >= 2 && v.videoWidth > 0 && (!h || getComputedStyle(h).visibility === 'hidden'); })()`, `${label}: the video is on screen`, 40000);
        // A still frame to compare the held one with: the clip is one flat colour, paused and measured here.
        videoFacts = await cdp.evaluate(`(() => {
          const v = document.querySelector('.image-viewer video');
          v.pause();
          const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
          c.getContext('2d').drawImage(v, 0, 0);
          const d = c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
          const r = v.getBoundingClientRect();
          return { centre: [d[0], d[1], d[2]], box: [r.x, r.y, r.width, r.height] };
        })()`);
        await sleep(200);
      } else {
        await wait(`Boolean(document.querySelector('.image-viewer .viewer-missing'))`, `${label}: the error message is up`, 40000);
        await sleep(200);
      }
      // The picture after comes up slowly: whatever is held under it stays on screen for a while.
      await setNetwork({ previewDelay: 1500, thumbDelay: 1500, failPaths: isVideo ? [] : [byKey[triple.middle].previewPath] });
      await cdp.send("Network.clearBrowserCache");
      await lxReset();
      const sampler = startSampler(cdp, clip);
      sampler.phase = "leave";
      await lxOn(true);
      await press(KEYS.right);
      await wait(settledExpr(triple.index + 2), `${label}: the picture after settled`, 60000);
      sampler.phase = "settled";
      const frames = await sampler.stop();
      await lxOn(false);
      const lx = await lxRead();
      let foreign = 0;
      let firstForeign = "";
      for (const frame of frames) {
        const analysis = await analyzeFrame(frame.data, analysisOptions);
        const intruder = analysis.present.find((entry) => entry.key === triple.before);
        if (intruder) { foreign += 1; if (!firstForeign) firstForeign = `${frame.phase}: ${triple.before} fills ${intruder.count} px`; }
      }
      const heldImages = lx.held.img || 0;
      const heldCanvases = lx.held.canvas || 0;
      const detail = { frames: frames.length, foreign, held: lx.held, heldCanvas: lx.heldCanvas[0] || null, overlapSamples: lx.overlapCount, videoFacts };
      console.log(`[viewer-real-input] ${label}: ${JSON.stringify(detail)}`);
      results[label] = detail;
      if (frames.length < 5) failExtra(`${label}: only ${frames.length} pixel frames were sampled`);
      if (foreign) failExtra(`${label}: ${foreign} frame(s) show the picture from before the ${triple.name} (${firstForeign})`);
      if (lx.overlapCount) failExtra(`${label}: ${lx.overlapCount} sample(s) have two layers of one asset visible at once`);
      if (heldImages) failExtra(`${label}: the held layer showed an older picture in ${heldImages} sample(s) after leaving the ${triple.name}`);
      if (isVideo) {
        if (!heldCanvases) failExtra(`${label}: leaving the video held no frame of it`);
        const held = lx.heldCanvas[0];
        if (held && videoFacts) {
          if (colorDistance(held.centre, videoFacts.centre) > 12) failExtra(`${label}: the held frame is ${JSON.stringify(held.centre)}, the video was ${JSON.stringify(videoFacts.centre)}`);
          if (!held.box.every((value, i) => Math.abs(value - videoFacts.box[i]) <= 1.5)) failExtra(`${label}: the held frame sits at ${JSON.stringify(held.box.map(Math.round))}, the video was at ${JSON.stringify(videoFacts.box.map(Math.round))}`);
        }
      } else if (heldCanvases) {
        failExtra(`${label}: something was held after leaving the error message (${JSON.stringify(lx.held)})`);
      }
      await closeViewer(label);
    }
    await setNetwork({ previewDelay: 0, thumbDelay: 0 });
  }

  state.previewDelay = 0; state.thumbDelay = 0; state.zeroDims = false;
  await cdp.send("Fetch.disable").catch(() => {});
  const report = { background: backgrounds, scenarios: results };
  if (failures.length) throw new Error(`viewer-real-input: ${failures.length} problem(s):\n- ${failures.join("\n- ")}\n${JSON.stringify(report)}`);
  return report;
}

function summarize(scenarioResult) {
  const out = {};
  for (const [pass, value] of Object.entries(scenarioResult.passes)) {
    out[pass] = {
      frames: value.frames, blank: value.blankFrames, foreign: value.foreignFrames, pixelBox: value.pixelBoxProblems,
      domWrongBox: value.domWrongBox, distinctBoxes: value.distinctBoxes, heldSamples: value.heldSamples, underlaySamples: value.underlaySamples, finalIndex: value.finalIndexRight ?? null, back: value.finalIndexLeft ?? null,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Network shaping: previews/thumbnails held back, dimensions zeroed.

function installInterception(cdp, state) {
  cdp.onEvent((message) => {
    if (message.method !== "Fetch.requestPaused") return;
    const params = message.params;
    const requestId = params.requestId;
    const url = params.request?.url || "";
    const proceed = () => cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    if (params.responseStatusCode === undefined && !params.responseErrorReason) {
      // A file that is gone: every request for it (the picture, the HEAD probe) answers 404.
      if (state.failPaths?.some((path) => url.includes(path))) {
        void cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 404, responseHeaders: [{ name: "content-type", value: "text/plain" }], body: "" }).catch(() => {});
        return;
      }
      const slow = state.slowPaths?.find((entry) => url.includes(entry.path));
      const heavy = slow ? slow.delay : /\/previews\//.test(url) ? state.previewDelay : /\/(thumbnails|mediums)\//.test(url) ? state.thumbDelay : 0;
      if (heavy > 0) setTimeout(proceed, heavy);
      else void proceed();
      return;
    }
    // Response stage: only JSON from /api/assets* while dimensions are zeroed.
    const isAssetJson = state.zeroDims && /\/api\/assets(?:[/?]|$)/.test(url) && params.request?.method === "GET"
      && (params.responseHeaders || []).some((header) => /^content-type$/i.test(header.name) && /json/i.test(header.value));
    if (!isAssetJson) { void proceed(); return; }
    void (async () => {
      try {
        const body = await cdp.send("Fetch.getResponseBody", { requestId });
        const text = body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body;
        const payload = JSON.parse(text);
        zeroDimensions(payload);
        const headers = (params.responseHeaders || []).filter((header) => !/^(content-length|content-encoding|transfer-encoding)$/i.test(header.name));
        await cdp.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: params.responseStatusCode,
          responseHeaders: headers,
          body: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
        });
      } catch {
        await proceed();
      }
    })();
  });
}

function zeroDimensions(node) {
  if (Array.isArray(node)) { node.forEach(zeroDimensions); return; }
  if (!node || typeof node !== "object") return;
  if (node.business_fields && typeof node.business_fields === "object") {
    node.business_fields.width = 0;
    node.business_fields.height = 0;
    if ("width" in node) node.width = 0;
    if ("height" in node) node.height = 0;
  }
  for (const value of Object.values(node)) zeroDimensions(value);
}

async function applyInterception(cdp, state) {
  const patterns = [{ urlPattern: "*/previews/*", requestStage: "Request" }];
  if (state.thumbDelay > 0 || state.slowPaths?.length) {
    patterns.push({ urlPattern: "*/thumbnails/*", requestStage: "Request" }, { urlPattern: "*/mediums/*", requestStage: "Request" });
  }
  if (state.zeroDims) patterns.push({ urlPattern: "*/api/assets*", requestStage: "Response" });
  await cdp.send("Fetch.enable", { patterns });
}

// ---------------------------------------------------------------------------
// Pixel sampler and classifier.

// Every clipped screenshot of this flow goes through one queue. The browser
// takes a clipped screenshot by moving the page's viewport to the clip for the
// length of the call, and two such calls in flight at once disturb each other:
// one of them comes back with the right size but cut from the page's top left
// corner (the sidebar instead of the stage). The sampler loop runs while the
// scenes take their own single shots, so without the queue a scene now and
// then judged a picture by a screenshot of the sidebar.
let captureQueue = Promise.resolve();
function captureClip(cdp, clip) {
  const shot = captureQueue.then(() => cdp.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: CAPTURE_SCALE } }));
  captureQueue = shot.catch(() => {});
  return shot;
}

function startSampler(cdp, clip) {
  const frames = [];
  const handle = { phase: "open", running: true, frames };
  const probe = `(() => {
    const title = document.querySelector('.viewer-title span');
    const img = document.querySelector('.image-viewer img.viewer-image');
    const under = document.querySelector('.image-viewer img.viewer-underlay');
    return { viewer: Boolean(document.querySelector('.image-viewer')), index: parseInt((title?.textContent || '0').split('/')[0], 10) || 0,
      held: (() => { const el = document.querySelector('.image-viewer img.viewer-held'); return Boolean(el) && getComputedStyle(el).visibility === 'visible'; })(), shown: Boolean(img) && getComputedStyle(img).visibility !== 'hidden',
      under: Boolean(under), underShown: Boolean(under) && getComputedStyle(under).visibility !== 'hidden', underDone: Boolean(under) && under.complete && under.naturalWidth > 0,
      underSrc: under ? (under.currentSrc || '').split('/').slice(-2).join('/') : '', underSizes: under ? under.sizes : '', underSet: under ? (under.srcset || '').slice(0, 200) : '',
      imgDone: Boolean(img) && img.complete && img.naturalWidth > 0 };
  })()`;
  handle.loop = (async () => {
    while (handle.running) {
      const phase = handle.phase;
      try {
        const [shot, tag] = await Promise.all([
          captureClip(cdp, clip),
          cdp.evaluate(probe),
        ]);
        if (shot?.data && tag?.viewer) frames.push({ phase, data: shot.data, tag, at: Date.now() });
      } catch {
        // a capture racing a reload/close is simply not a frame
      }
    }
  })();
  handle.stop = async () => {
    handle.running = false;
    await handle.loop;
    return frames;
  };
  return handle;
}

const colorDistance = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

async function decode(base64) {
  const { data, info } = await sharp(Buffer.from(base64, "base64")).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

async function meanColor(base64) {
  const { data, width, height, channels } = await decode(base64);
  const sum = [0, 0, 0];
  for (let i = 0; i < width * height; i += 1) for (let c = 0; c < 3; c += 1) sum[c] += data[i * channels + c];
  return sum.map((value) => Math.round(value / (width * height)));
}

async function analyzeFrame(base64, { backgrounds, seeds, clip }) {
  const image = await decode(base64);
  const { data, width, height, channels } = image;
  const total = width * height;
  const ratio = width / clip.width;
  const counts = new Map();
  const bounds = new Map();
  let background = 0;
  let foreign = 0;
  const foreignSum = [0, 0, 0];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * channels;
      const pixel = [data[at], data[at + 1], data[at + 2]];
      if (backgrounds.some((bg) => colorDistance(pixel, bg) <= BG_TOLERANCE)) { background += 1; continue; }
      let hit = null;
      let best = SEED_TOLERANCE + 1;
      for (const seed of seeds) {
        const distance = colorDistance(pixel, seed.color);
        if (distance < best) { best = distance; hit = seed.key; }
      }
      if (!hit) { foreign += 1; foreignSum[0] += pixel[0]; foreignSum[1] += pixel[1]; foreignSum[2] += pixel[2]; continue; }
      counts.set(hit, (counts.get(hit) || 0) + 1);
      const box = bounds.get(hit) || { x0: x, y0: y, x1: x, y1: y };
      box.x0 = Math.min(box.x0, x); box.y0 = Math.min(box.y0, y); box.x1 = Math.max(box.x1, x); box.y1 = Math.max(box.y1, y);
      bounds.set(hit, box);
    }
  }
  const picturePixels = [...counts.values()].reduce((sum, value) => sum + value, 0);
  const present = [...counts.entries()].filter(([, count]) => count / total >= 0.005).sort((a, b) => b[1] - a[1]);
  const cssBox = (box) => ({ x0: clip.x + box.x0 / ratio, y0: clip.y + box.y0 / ratio, x1: clip.x + (box.x1 + 1) / ratio, y1: clip.y + (box.y1 + 1) / ratio });
  return {
    total, background, foreign, picturePixels,
    foreignMean: foreign ? foreignSum.map((value) => Math.round(value / foreign)) : null,
    backgroundFraction: background / total,
    foreignFraction: foreign / total,
    dominant: present[0]?.[0] || null,
    present: present.map(([key, count]) => ({ key, count, box: cssBox(bounds.get(key)) })),
    // The share of the asset's settled box (inside the clip) the picture colour covers.
    coverageOfExpected(asset, settledMap) {
      const settledBox = settledMap[asset.id]?.box;
      if (!settledBox) return 1;
      const expected = intersect(settledBox, clip);
      const area = expected.w * expected.h;
      return area > 0 ? ((counts.get(asset.key) || 0) / ratio / ratio) / area : 1;
    },
  };
}

function intersect(box, clip) {
  const x0 = Math.max(box[0], clip.x);
  const y0 = Math.max(box[1], clip.y);
  const x1 = Math.min(box[0] + box[2], clip.x + clip.width);
  const y1 = Math.min(box[1] + box[3], clip.y + clip.height);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

const sameBox = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= BOX_EPSILON);

async function judgeFrames(frames, dom, { ctx, scenarioName, assets, order, settled, clip, backgrounds }) {
  const byPhase = {};
  const blankByPhase = {};
  let blank = 0;
  let foreign = 0;
  let pixelBox = 0;
  let firstForeign = "";
  let firstPixelBox = "";
  const blankTags = {};
  const blankUnder = {};
  let blankSaved = false;
  let firstBlankAt = 0;
  for (const frame of frames) {
    byPhase[frame.phase] = (byPhase[frame.phase] || 0) + 1;
    const analysis = await analyzeFrame(frame.data, { backgrounds, seeds: assets, clip });
    if (analysis.backgroundFraction >= BLANK_FRACTION) {
      blank += 1;
      blankByPhase[frame.phase] = (blankByPhase[frame.phase] || 0) + 1;
      const tagKey = `${frame.phase}|idx${frame.tag.index}|held${frame.tag.held ? 1 : 0}|shown${frame.tag.shown ? 1 : 0}|under${frame.tag.under ? 1 : 0}${frame.tag.underShown ? 1 : 0}${frame.tag.underDone ? 1 : 0}|imgDone${frame.tag.imgDone ? 1 : 0}`;
      blankTags[tagKey] = (blankTags[tagKey] || 0) + 1;
      if (frame.tag.under && !blankUnder[frame.tag.index]) blankUnder[frame.tag.index] = { src: frame.tag.underSrc, sizes: frame.tag.underSizes, srcset: frame.tag.underSet };
      if (!firstBlankAt) firstBlankAt = frame.at;
      if (!blankSaved) { blankSaved = true; await writeFlowArtifact(ctx, `viewer-real-input-blank-${scenarioName}.png`, Buffer.from(frame.data, "base64")); }
      continue;
    }
    if (analysis.foreignFraction > 0.1) {
      foreign += 1;
      if (!firstForeign) firstForeign = `${frame.phase} idx ${frame.tag.index} foreign ${analysis.foreignFraction.toFixed(2)}`;
      continue;
    }
    // Position check: every colour drawn must sit inside its asset's settled box; a frame
    // showing one colour only must cover that box.
    let bad = "";
    for (const entry of analysis.present) {
      const asset = assets.find((candidate) => candidate.key === entry.key);
      const settledBox = settled[asset.id]?.box;
      if (!settledBox) continue;
      const slack = PIXEL_BOX_SLACK;
      if (entry.box.x0 < settledBox[0] - slack || entry.box.y0 < settledBox[1] - slack
        || entry.box.x1 > settledBox[0] + settledBox[2] + slack || entry.box.y1 > settledBox[1] + settledBox[3] + slack) {
        bad = `${frame.phase} idx ${frame.tag.index}: ${entry.key} drawn at ${JSON.stringify(entry.box)} outside ${JSON.stringify(settledBox)}`;
      }
    }
    if (!bad && analysis.present.length === 1) {
      const asset = assets.find((candidate) => candidate.key === analysis.present[0].key);
      if (settled[asset.id] && analysis.coverageOfExpected(asset, settled) < 0.9) {
        bad = `${frame.phase} idx ${frame.tag.index}: ${asset.key} covers only ${analysis.coverageOfExpected(asset, settled).toFixed(2)} of its settled box`;
      }
    }
    if (bad) {
      pixelBox += 1;
      if (!firstPixelBox) firstPixelBox = bad;
    }
  }

  // DOM boxes: every visible picture sits at the settled box of its own asset.
  const pathToAsset = new Map();
  for (const asset of assets) { pathToAsset.set(asset.previewPath, asset); pathToAsset.set(asset.imagePath, asset); }
  let domWrongBox = 0;
  let firstDomWrong = "";
  const equalBoxes = new Set();
  const equalBoxSources = {};
  const visited = new Set();
  const check = (label, box, asset) => {
    const target = settled[asset.id]?.box;
    if (!target) return;
    if (asset.kind === "E") {
      const rounded = box.map((value) => Math.round(value * 2) / 2).join(",");
      equalBoxes.add(rounded);
      (equalBoxSources[rounded] ||= new Set()).add(label);
    }
    if (!sameBox(box, target)) {
      domWrongBox += 1;
      if (!firstDomWrong) firstDomWrong = `${label} of ${asset.key} at ${JSON.stringify(box.map((v) => Math.round(v * 10) / 10))} want ${JSON.stringify(target.map((v) => Math.round(v * 10) / 10))}`;
    }
  };
  for (const sample of dom) {
    if (sample.idx) visited.add(sample.idx);
    const current = assets.find((asset) => asset.id === order[sample.idx - 1]);
    if (current && sample.img) check("picture", sample.img.box, current);
    if (current && sample.under) check("underlay", sample.under, current);
    if (sample.held) {
      const heldAsset = pathToAsset.get(sample.held.src);
      if (heldAsset) check("held frame", sample.held.box, heldAsset);
    }
  }
  return { firstBlankAt, blankUnder, blankTags, byPhase, blankByPhase, blank, foreign, firstForeign, pixelBox, firstPixelBox, domWrongBox, firstDomWrong, distinctBoxes: equalBoxes.size, equalBoxList: Object.entries(equalBoxSources).map(([box, labels]) => `${box} from ${[...labels].join("+")}`), visited: [...visited].sort((a, b) => a - b) };
}

// ---------------------------------------------------------------------------
// In-page recorder: every DOM change and animation frame is one sample of the
// picture, the held previous frame and the thumbnail underlay (visible boxes only).

const RECORDER = `(() => {
  if (window.__vr) return "already installed";
  const vr = window.__vr = { samples: [], keys: [], on: false };
  const pathOf = (value) => { try { return new URL(value || "", location.href).pathname; } catch { return ""; } };
  const box = (el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
  const shown = (el) => Boolean(el) && getComputedStyle(el).visibility !== "hidden";
  const snap = () => {
    if (!vr.on || vr.samples.length > 60000) return;
    const viewer = document.querySelector(".image-viewer");
    if (!viewer) return;
    const img = viewer.querySelector("img.viewer-image");
    const heldEl = viewer.querySelector("img.viewer-held");
    const held = heldEl && getComputedStyle(heldEl).visibility === "visible" ? heldEl : null;
    const under = viewer.querySelector("img.viewer-underlay");
    const idx = parseInt((document.querySelector(".viewer-title span")?.textContent || "0").split("/")[0], 10) || 0;
    vr.samples.push({
      idx,
      img: shown(img) ? { box: box(img), src: pathOf(img.getAttribute("src")), ready: img.complete && img.naturalWidth > 0 } : null,
      held: held ? { box: box(held), src: pathOf(held.getAttribute("src")) } : null,
      under: shown(under) ? box(under) : null,
    });
  };
  new MutationObserver(snap).observe(document.body, { subtree: true, childList: true, attributes: true });
  const tick = () => { snap(); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  window.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") vr.keys.push({ key: event.key, repeat: event.repeat, trusted: event.isTrusted });
  }, true);
  return "installed";
})()`;

// Layer exclusivity: at every DOM change and animation frame, how many of the
// asset's own layers (copied card picture, plain block, thumbnail, picture) are
// visible, and what the held layer holds (an <img> or a canvas, with the
// canvas's own centre colour and box).
// Diagnostics for a viewer that closes before its picture settles: every
// open/close of the viewer with the card count and focus at that moment, and
// the trusted and untrusted pointer and key events that reached the window.
const VIEWER_WATCH = `(() => {
  const ids = () => Array.from(document.querySelectorAll('.asset-card[data-asset-id]')).map((el) => el.getAttribute('data-asset-id'));
  const w = { events: [], open: Boolean(document.querySelector('.image-viewer')) };
  const push = (entry) => { if (w.events.length < 300) w.events.push({ t: Math.round(performance.now()), ...entry }); };
  new MutationObserver(() => {
    const open = Boolean(document.querySelector('.image-viewer'));
    if (open === w.open) return;
    w.open = open;
    push({ viewer: open ? 'open' : 'closed', title: document.querySelector('.viewer-title span')?.textContent || null, cards: ids().length, active: String(document.activeElement?.className || document.activeElement?.tagName || '').slice(0, 40) });
  }).observe(document.body, { childList: true, subtree: true });
  for (const type of ['keydown', 'mousedown', 'mouseup', 'click', 'dblclick', 'popstate']) {
    window.addEventListener(type, (event) => push({ type, key: event.key, button: event.button, trusted: event.isTrusted, target: String(event.target?.className || event.target?.tagName || '').slice(0, 40) }), true);
  }
  window.__viewerWatch = w;
  return true;
})()`;

const LAYER_RECORDER = `(() => {
  if (window.__lx) return "already installed";
  const lx = window.__lx = { on: false, samples: 0, overlap: [], overlapCount: 0, held: {}, heldCanvas: [] };
  const shown = (el) => Boolean(el) && el.isConnected && getComputedStyle(el).visibility !== "hidden";
  const snap = () => {
    if (!lx.on) return;
    const viewer = document.querySelector(".image-viewer");
    if (!viewer) return;
    lx.samples += 1;
    const layers = { card: shown(viewer.querySelector("canvas.viewer-card")), block: shown(viewer.querySelector(".viewer-placeholder")), thumb: shown(viewer.querySelector("img.viewer-underlay")), picture: shown(viewer.querySelector("img.viewer-image")) };
    const names = Object.keys(layers).filter((name) => layers[name]);
    if (names.length > 1) { lx.overlapCount += 1; if (lx.overlap.length < 200) lx.overlap.push(names.join("+")); }
    const held = viewer.querySelector(".viewer-held");
    if (shown(held)) {
      const kind = held.tagName.toLowerCase();
      lx.held[kind] = (lx.held[kind] || 0) + 1;
      if (kind === "canvas" && lx.heldCanvas.length < 5) {
        const r = held.getBoundingClientRect();
        const d = held.getContext("2d").getImageData(held.width >> 1, held.height >> 1, 1, 1).data;
        lx.heldCanvas.push({ box: [r.x, r.y, r.width, r.height], centre: [d[0], d[1], d[2]] });
      }
    }
  };
  new MutationObserver(snap).observe(document.body, { subtree: true, childList: true, attributes: true });
  const tick = () => { snap(); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  return "installed";
})()`;
