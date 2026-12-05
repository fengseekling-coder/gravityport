// GravityPort React UI flow: paging through the viewer with the arrow keys
// never shows a black or empty picture area, and the picture box does not
// move. The 1600px previews are served through a delaying proxy, so a preview
// that has not arrived yet is a state the flow can sit in: the thumbnail must
// fill the frame until the preview has decoded; a preview warmed ahead must
// already be sharp on the first frame; ten quick flips must land on the last
// asset with every frame filled and the box in one place throughout.
import http from "node:http";
import { join } from "node:path";
import sharp from "sharp";
import { pageWaitSource } from "./_shared.mjs";

export const name = "viewer-paging-no-flash";
export const description = "12 large images behind a preview-delaying proxy -> cold first view fills the frame with the thumbnail (no black plate, box never moves) -> a warmed neighbour is sharp on its first frame -> ten flips 80ms apart end on the last asset with no blank or moving frame";

const COUNT = 12;
const SIZE = { width: 2400, height: 1600 };

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  const proxy = await startDelayProxy(server.origin);
  try {
    const ids = [];
    for (let i = 0; i < COUNT; i += 1) {
      const filePath = join(ctx.fixturesDir, `paging-${i}.png`);
      const hue = Math.round((i * 360) / COUNT);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE.width}" height="${SIZE.height}">`
        + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,45%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360},75%,60%)"/></linearGradient></defs>`
        + `<rect width="${SIZE.width}" height="${SIZE.height}" fill="url(#g)"/>`
        + `<circle cx="${SIZE.width / 2}" cy="${SIZE.height / 2}" r="${SIZE.height / 4}" fill="hsl(${hue},40%,15%)"/></svg>`;
      await sharp(Buffer.from(svg)).png().toFile(filePath);
      ids.push((await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: filePath, prompt: `viewer paging ${i}`,
      })).asset.id);
    }
    const assets = {};
    for (const id of ids) {
      const asset = await waitForReady(ctx, server, id);
      assets[id] = {
        preview: pathOf(asset.preview_url || asset.image_url, server.origin),
        thumb: pathOf(asset.thumbnail_url, server.origin),
      };
    }
    const result = await ctx.runInPage({ origin: proxy.origin }, `${pageWaitSource(30000)}\n(${scenes.toString()})(${JSON.stringify({ assets, count: COUNT })})`, { windowSize: [1440, 940] });
    if (result?.pageError) throw new Error(`viewer-paging-no-flash page error: ${result.pageError}`);
    return { ok: true, ...result };
  } finally {
    await proxy.stop();
    await server.stop();
  }
}

function pathOf(url, origin) {
  return new URL(url, origin).pathname;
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
  throw new Error(`asset ${assetId} never became ready (thumbnail and preview) — derivative worker did not run`);
}

// A pass-through proxy in front of the flow's server. GET /__e2e/delay/<ms>
// sets how long every preview request is held back before it is forwarded.
function startDelayProxy(targetOrigin) {
  const target = new URL(targetOrigin);
  let delayMs = 0;
  let proxyOrigin = "";
  const proxy = http.createServer((req, res) => {
    const delayMatch = /^\/__e2e\/delay\/(\d+)$/.exec(req.url || "");
    if (delayMatch) {
      delayMs = Number(delayMatch[1]);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    const forward = () => {
      const headers = { ...req.headers, host: target.host };
      if (headers.origin) headers.origin = target.origin;
      if (headers.referer) headers.referer = String(headers.referer).replace(proxyOrigin, target.origin);
      const upstream = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers }, (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    };
    if (/\/previews\//.test(req.url || "") && delayMs > 0) setTimeout(forward, delayMs);
    else forward();
  });
  return new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      proxyOrigin = `http://127.0.0.1:${proxy.address().port}`;
      resolve({
        origin: proxyOrigin,
        stop: () => new Promise((done) => { proxy.closeAllConnections?.(); proxy.close(() => done()); }),
      });
    });
  });
}

// Runs inside the web driver window. Serialized with Function#toString, so it
// must stay self-contained.
function scenes(config) {
  return (async () => {
    // sleep and waitFor come from the shared page-wait fragment (_shared.mjs).
    const frames = async (count = 2) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve)); };
    const pathOfSrc = (value) => { try { return new URL(value || "", location.href).pathname; } catch { return ""; } };
    const setDelay = (ms) => fetch("/__e2e/delay/" + ms).then((response) => response.text());
    const gridIds = () => Array.from(document.querySelectorAll(".asset-card:not(.asset-card-virtual-placeholder)")).map((el) => el.getAttribute("data-asset-id"));
    const viewerImg = () => document.querySelector(".image-viewer img.viewer-image");
    const viewerIndex = () => parseInt((document.querySelector(".viewer-title span")?.textContent || "0").split("/")[0], 10) || 0;
    const key = (init) => window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    const loadedUrl = (path) => performance.getEntriesByType("resource").some((entry) => pathOfSrc(entry.name) === path && entry.responseEnd > 0);
    const failures = [];
    const check = (condition, message) => { if (!condition) failures.push(message); };

    function snapshot() {
      const img = viewerImg();
      if (!img) return { missing: true, t: Math.round(performance.now()) };
      const r = img.getBoundingClientRect();
      const style = getComputedStyle(img);
      return {
        t: Math.round(performance.now()),
        x: r.x, y: r.y, w: r.width, h: r.height,
        thumb: (() => { const under = document.querySelector(".image-viewer img.viewer-underlay"); return under && getComputedStyle(under).visibility !== "hidden" ? pathOfSrc(under.getAttribute("src")) : ""; })(),
        card: (() => { const canvas = document.querySelector(".image-viewer canvas.viewer-card"); return Boolean(canvas) && getComputedStyle(canvas).visibility !== "hidden"; })(),
        held: (() => { const layer = document.querySelector(".image-viewer img.viewer-held"); return Boolean(layer) && getComputedStyle(layer).visibility === "visible"; })(),
        shown: style.visibility !== "hidden",
        bgAlpha: /^rgba\(.*,\s*0\)$/.test(style.backgroundColor) || style.backgroundColor === "transparent" ? 0 : 1,
        ready: img.complete && img.naturalWidth > 0 && style.visibility !== "hidden",
        src: pathOfSrc(img.getAttribute("src")),
        idx: viewerIndex(),
      };
    }
    // Every DOM change and every animation frame is one sample: together they
    // cover each state a paint could have shown.
    function startSampling() {
      const samples = [];
      let running = true;
      const take = () => { if (running) samples.push(snapshot()); };
      const observer = new MutationObserver(take);
      observer.observe(document.body, { subtree: true, childList: true, attributes: true });
      (async () => { while (running) { take(); await new Promise((resolve) => requestAnimationFrame(resolve)); } })();
      return { samples, stop() { running = false; observer.disconnect(); } };
    }
    // The copied card picture is a picture layer too: it holds the frame until the thumbnail has decoded and takes its place in one commit.
    const blank = (sample) => !sample.missing && !sample.ready && !sample.thumb && !sample.held && !sample.card;
    const closeViewer = async () => {
      key({ key: "Escape" });
      await waitFor(() => !document.querySelector(".image-viewer"), "viewer closed");
      await frames(2);
    };
    const openViewerAt = async (id) => {
      const card = document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="' + id + '"]');
      card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    };
    const sameBox = (a, b) => Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5 && Math.abs(a.w - b.w) <= 0.5 && Math.abs(a.h - b.h) <= 0.5;
    const summarize = (samples) => ({
      frames: samples.length,
      missing: samples.filter((sample) => sample.missing).length,
      blank: samples.filter(blank).length,
      opaqueBg: samples.filter((sample) => !sample.missing && sample.bgAlpha !== 0).length,
      thumbOnly: samples.filter((sample) => !sample.missing && sample.thumb && !sample.ready).length,
      boxes: new Set(samples.filter((sample) => !sample.missing).map((sample) => [sample.x, sample.y, sample.w, sample.h].map((value) => Math.round(value * 2) / 2).join(","))).size,
    });

    await waitFor(() => document.querySelector(".asset-grid") && gridIds().length >= config.count, "gallery with " + config.count + " cards");
    const order = gridIds().slice(0, config.count);
    // Thumbnails must be in the browser the way a user who browsed the grid
    // has them: every card image has loaded.
    await waitFor(() => Array.from(document.querySelectorAll(".asset-card img")).every((img) => img.complete && img.naturalWidth > 0), "grid thumbnails loaded");
    const log = {};

    // ── 1: cold first view. Previews are held back 3s; the frame must show the
    // thumbnail the whole time, on a transparent plate, in one place. ──
    await setDelay(3000);
    {
      const first = order[0];
      const sampler = startSampling();
      await openViewerAt(first);
      await waitFor(() => viewerImg(), "viewer opens");
      await frames(6);
      const duringWait = sampler.samples.slice();
      check(duringWait.length > 3, "too few frames sampled while the preview was held back");
      await waitFor(() => { const s = snapshot(); return !s.missing && s.ready && !s.thumb && s.src === config.assets[first].preview; }, "cold preview arrives and clears the thumbnail", 15000);
      await frames(4);
      sampler.stop();
      const summary = summarize(sampler.samples);
      const first1 = sampler.samples.find((sample) => !sample.missing);
      log.coldFirstView = { ...summary, thumbPath: first1?.thumb, expectedThumb: config.assets[first].thumb, thumbLoadedBefore: loadedUrl(config.assets[first].thumb) };
      check(summary.blank === 0, "cold first view had " + summary.blank + " blank frame(s)");
      check(summary.opaqueBg === 0, "cold first view painted an opaque plate behind the picture in " + summary.opaqueBg + " frame(s)");
      check(summary.thumbOnly > 0, "cold first view never showed the thumbnail on its own");
      check(first1?.thumb === config.assets[first].thumb || first1?.card === true, "first frame shows neither the thumbnail (" + first1?.thumb + ") nor the copied card picture");
      const settledThumb = sampler.samples.filter((sample) => !sample.missing && sample.thumb).map((sample) => sample.thumb);
      check(settledThumb.length > 0 && settledThumb.every((path) => path === config.assets[first].thumb), "thumbnail underlay is " + JSON.stringify([...new Set(settledThumb)]) + ", want " + config.assets[first].thumb);
      check(!sampler.samples.some((sample) => !sample.missing && sample.card && sample.thumb), "the copied card picture and the thumbnail were visible together");
      check(loadedUrl(config.assets[first].thumb), "thumbnail was not already loaded");
      check(summary.boxes === 1, "picture box moved: " + summary.boxes + " distinct boxes");
    }

    // ── 2: a neighbour warmed ahead is sharp on its first frame. ──
    await setDelay(0);
    await closeViewer();
    {
      const first = order[0];
      const neighbours = [order[1], order[order.length - 1]];
      openViewerAt(first);
      await waitFor(() => { const s = snapshot(); return !s.missing && s.ready && s.src === config.assets[first].preview; }, "viewer ready for warm-up scene");
      const warmed = await waitFor(() => loadedUrl(config.assets[order[1]].preview), "next preview warmed", 6000).catch(() => false);
      check(warmed, "the next asset's preview was not loaded ahead once the current picture was on screen");
      await setDelay(4000);
      const sampler = startSampling();
      key({ key: "ArrowRight" });
      await waitFor(() => snapshot().idx === 2, "paged to the second asset");
      await frames(6);
      sampler.stop();
      const shown = sampler.samples.filter((sample) => !sample.missing && sample.idx === 2);
      const summary = summarize(sampler.samples);
      log.warmNeighbour = { ...summary, framesOnNeighbour: shown.length, allSharp: shown.every((sample) => sample.ready), neighbours: neighbours.length };
      check(shown.length > 0, "no sample of the warmed neighbour");
      check(shown.every((sample) => sample.ready), "warmed neighbour was not sharp on every frame (" + shown.filter((sample) => !sample.ready).length + " frame(s) without a decoded picture; first: " + JSON.stringify(shown.find((sample) => !sample.ready)) + ")");
      check(summary.blank === 0 && summary.missing === 0, "warm paging had blank/missing frames " + JSON.stringify(summary));
      check(summary.boxes === 1, "warm paging moved the picture box: " + summary.boxes + " boxes");
    }

    // ── 3: ten quick flips, 80ms apart, previews held back. ──
    {
      await setDelay(4000);
      await closeViewer();
      await frames(2);
      const startId = order[0];
      openViewerAt(startId);
      await waitFor(() => !snapshot().missing, "viewer for the flip scene");
      await waitFor(() => snapshot().idx === 1, "flip scene starts at the first asset");
      await waitFor(() => { const s = snapshot(); return s.ready && s.src === config.assets[startId].preview; }, "start picture decoded", 15000);
      const sampler = startSampling();
      for (let i = 0; i < 10; i += 1) {
        key({ key: "ArrowRight" });
        await sleep(80);
      }
      await frames(4);
      const atLast = snapshot();
      await waitFor(() => { const s = snapshot(); return s.idx === 11 && s.ready && !s.thumb; }, "last asset's preview arrives", 15000);
      await frames(4);
      sampler.stop();
      const summary = summarize(sampler.samples);
      const final = snapshot();
      log.fastFlips = { ...summary, indexAfterKeys: atLast.idx, finalIdx: final.idx, finalSrc: final.src, expectedSrc: config.assets[order[10]].preview, finalThumbCleared: !final.thumb };
      check(atLast.idx === 11, "after ten flips the viewer shows " + atLast.idx + " / " + config.count + ", want 11");
      check(final.src === config.assets[order[10]].preview, "ended on " + final.src + ", want " + config.assets[order[10]].preview);
      check(summary.blank === 0, "fast flips had " + summary.blank + " blank frame(s)");
      check(summary.missing === 0, "fast flips had " + summary.missing + " frame(s) with no picture element");
      check(summary.opaqueBg === 0, "fast flips painted an opaque plate in " + summary.opaqueBg + " frame(s)");
      check(summary.boxes === 1, "fast flips moved the picture box: " + summary.boxes + " boxes");
      check(!final.thumb, "thumbnail underlay stayed after the preview arrived");
    }

    await setDelay(0);
    if (failures.length) throw new Error("viewer-paging-no-flash: " + failures.join(" | ") + " :: " + JSON.stringify(log));
    return log;
  })().catch((error) => ({ pageError: String(error && error.message || error) }));
}
