// GravityPort React UI flow: changing the column count (or the gallery width)
// keeps the card the user is looking at in place, and the back-to-top button
// is fast. A windowed list (> 320 cards) and a small group are both covered:
// the anchor must come from the masonry model, not from mounted cards.
import { pageWaitSource } from "./_shared.mjs";

export const name = "gallery-column-anchor";
export const description =
  "371 cards -> column changes keep the anchor card within 2px (top-edge and selected anchors, windowed list and small group, slider drag, top stays top) -> detail pane and window width changes keep it -> back-to-top: jump when far or reduced motion, glide when near";

const PLAIN_TOTAL = 340; // > GALLERY_MOUNT_ALL_THRESHOLD (320): windowing on
const GROUP_TOTAL = 30;
const GROUP_NAME = "列数锚点分组";
// Wide (2-column span) and tall shapes so the small group lays out unevenly.
const GROUP_SHAPES = [[32, 24], [24, 32], [48, 24], [24, 40], [30, 30], [40, 24]];

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const plainPath = await ctx.makePng("column-anchor-plain.png", [74, 127, 181]);
    const groupPaths = [];
    for (let i = 0; i < GROUP_SHAPES.length; i += 1) {
      const [width, height] = GROUP_SHAPES[i];
      groupPaths.push(await ctx.makePng(`column-anchor-group-${i}.png`, [200 - i * 20, 90 + i * 15, 60 + i * 25], { width, height }));
    }
    const createMany = async (count, pathFor, prompt) => {
      const ids = [];
      const workers = 6;
      for (let created = 0; created < count; created += workers) {
        const batch = Math.min(workers, count - created);
        const made = await Promise.all(Array.from({ length: batch }, (_, offset) =>
          ctx.api(server.origin, "POST", "/api/assets/create", {
            projectId: "default", imagePath: pathFor(created + offset), prompt,
          })));
        ids.push(...made.map(entry => entry.asset.id));
      }
      return ids;
    };
    // The group is seeded first: the gallery lists newest first, so its uneven
    // shapes sit at the end of the root list and the first page is uniform 4:3.
    const groupIds = await createMany(GROUP_TOTAL, index => groupPaths[index % groupPaths.length], "column anchor group");
    const plainIds = await createMany(PLAIN_TOTAL, () => plainPath, "column anchor plain");
    await ctx.api(server.origin, "POST", "/api/groups", { projectId: "default", name: GROUP_NAME });
    await ctx.api(server.origin, "POST", "/api/assets/batch", {
      action: "group", projectId: "default", assetIds: groupIds, group: GROUP_NAME,
    });
    const total = PLAIN_TOTAL + GROUP_TOTAL;
    // Every asset must carry its final dimensions before the page measures:
    // cards first render as 1:1 placeholders and the layout shifts when the
    // real ratios land.
    const allDimsSettled = async () => {
      let cursor = "";
      let count = 0;
      do {
        const data = await ctx.api(server.origin, "GET",
          `/api/assets?project=default&view=gallery&limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        for (const asset of data.assets || []) {
          const fields = asset.business_fields || {};
          if (!(Number(fields.width) > 0 && Number(fields.height) > 0)) return false;
          count += 1;
        }
        cursor = data.page?.nextCursor || "";
      } while (cursor);
      return count >= total;
    };
    for (let i = 0; i < 120 && !(await allDimsSettled()); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 500)); /* e2e-sleep: polling the server-side dimension backfill, no page event to wait on */
    }
    if (!(await allDimsSettled())) throw new Error("import dimension backfill never settled");

    const result = await ctx.runInPage(server, `${pageWaitSource(60000)}\n(${scenes.toString()})(${JSON.stringify({ total, groupName: GROUP_NAME, groupTotal: GROUP_TOTAL })})`, { windowSize: [1440, 940] });
    if (result?.pageError) throw new Error(`gallery-column-anchor page error: ${result.pageError}`);
    return { plainIds: plainIds.length, ...result };
  } finally {
    await server.stop();
  }
}

// Runs inside the web driver window. Serialized with Function#toString, so it
// must stay self-contained.
function scenes(config) {
  return (async () => {
    // sleep and waitFor come from the shared page-wait fragment (_shared.mjs).
    const frames = async (count = 3) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve)); };
    const grid = () => document.querySelector(".asset-grid");
    const loaded = () => Number(grid()?.getAttribute("data-loaded-assets") || 0);
    const realCards = () => Array.from(document.querySelectorAll(".asset-card:not(.asset-card-virtual-placeholder)"));
    const realCard = (id) => document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="' + id + '"]');
    const gTop = () => grid().getBoundingClientRect().top;
    const trackCount = () => getComputedStyle(grid()).gridTemplateColumns.split(/\s+/).filter(Boolean).length;
    const state = () => {
      const g = grid();
      return g ? { top: Math.round(g.scrollTop), ch: g.clientHeight, sh: g.scrollHeight, loaded: loaded(), cols: trackCount(), cards: realCards().length } : "no grid";
    };
    const navButton = (label) => {
      const button = Array.from(document.querySelectorAll("nav button"))
        .find((candidate) => Array.from(candidate.querySelectorAll(":scope > span")).some((span) => span.textContent.trim() === label));
      if (!button) throw new Error("nav button not found: " + label);
      return button;
    };
    const selectedId = () => document.querySelector(".asset-card.asset-selected")?.getAttribute("data-asset-id") || "";
    async function settle(label) {
      let last = -1, stable = 0;
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const busy = Boolean(document.querySelector(".empty-state[role='status']"));
        const count = loaded();
        if (!busy && count > 0 && count === last) {
          stable += 1;
          if (stable >= 3) { await frames(2); return count; }
        } else stable = 0;
        last = count;
        await sleep(120);
      }
      throw new Error("Timed out settling " + label + " | " + JSON.stringify(state()));
    }
    // Card at the viewport's top edge by the gallery's own rule: crossing the
    // edge or the closest below, smallest top.
    // Tops within half a pixel are one row (sub-pixel snapping tells cards of
    // one row apart by a fraction); the first of the row in list order wins.
    function topEdgeCard() {
      const edge = gTop();
      const crossing = realCards().map((el) => ({ el, r: el.getBoundingClientRect() })).filter(({ r }) => r.bottom > edge + 1);
      if (!crossing.length) return null;
      const rowTop = Math.min(...crossing.map(({ r }) => r.top - edge));
      const best = crossing.find(({ r }) => r.top - edge <= rowTop + 0.5);
      return { id: best.el.getAttribute("data-asset-id"), offset: best.r.top - edge };
    }
    const offsetOf = (id) => {
      const el = realCard(id);
      return el ? el.getBoundingClientRect().top - gTop() : null;
    };
    // Why a card is not a real mounted one: still a placeholder, or not in the
    // DOM at all (its row left the virtual window).
    const whereIs = (id) => {
      const any = document.querySelector('.asset-card[data-asset-id="' + id + '"]');
      return any ? (any.classList.contains("asset-card-virtual-placeholder") ? "placeholder" : "real") : "absent";
    };
    const inView = (id) => {
      const el = realCard(id);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.bottom > gTop() + 1 && r.top < gTop() + grid().clientHeight - 1;
    };
    // Nudge until the scroller actually holds the target (early pages are
    // short, so the first assignment clamps until pagination appends).
    async function scrollTo(target, label) {
      const deadline = Date.now() + 40000;
      while (Date.now() < deadline) {
        grid().scrollTop = target;
        await sleep(150);
        if (Math.abs(grid().scrollTop - target) <= 2) break;
      }
      if (Math.abs(grid().scrollTop - target) > 2) throw new Error("could not scroll to " + label + " " + JSON.stringify(state()));
      await settle(label);
    }
    async function loadEverything(expected) {
      const deadline = Date.now() + 90000;
      while (loaded() < expected && Date.now() < deadline) {
        grid().scrollTop = grid().scrollHeight;
        await sleep(200);
      }
      if (loaded() < expected) throw new Error("only loaded " + loaded() + "/" + expected);
      await settle("everything loaded");
    }
    async function setColumns(count) {
      if (!document.querySelector(".column-popover")) document.querySelector(".column-trigger").click();
      await waitFor(() => document.querySelector(".column-popover"), "column popover");
      const tick = Array.from(document.querySelectorAll(".column-ticks button")).find((button) => button.textContent.trim() === String(count));
      if (!tick) throw new Error("no column tick " + count);
      tick.click();
      await waitFor(() => trackCount() === count, "tracks = " + count);
      await frames(4);
      // A separate gesture: the anchor held for a run of changes (a slider
      // drag) lets go 1.5s after the last one.
      await sleep(1600); /* e2e-sleep: a held anchor lets go 1.5s after the last column change; this makes the next change a new gesture */
    }
    // Place the top-edge card a few px over the edge: a card hanging far over
    // the top could not keep that offset once it shrinks, which is the one
    // case the anchor is allowed to bend.
    async function alignTopEdge(depth = 6) {
      const pick = topEdgeCard();
      grid().scrollTop += pick.offset + depth;
      await frames(3);
      await settle("aligned");
      return topEdgeCard();
    }
    // The frame after a scroll event has been delivered, so a held anchor
    // from an earlier step has been released.
    const afterScroll = () => frames(4);
    const TOLERANCE = 2;
    const failures = [];
    const check = (condition, message) => { if (!condition) failures.push(message); };
    const log = {};

    await waitFor(() => document.querySelector(".app") && grid() && loaded() >= 100, "first page");
    await waitFor(() => realCards().length > 0 && realCards().every((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && Math.abs(r.height - r.width * 0.75) <= 2;
    }), "cards render real 4:3 ratios", 90000);
    const startColumns = trackCount();
    log.startColumns = startColumns;

    // ── A: windowed list, top-edge anchor, every direction ──
    await loadEverything(config.total);
    const maxTop = () => grid().scrollHeight - grid().clientHeight;
    const transitions = [[startColumns, 6], [6, 3], [3, 8], [8, 2], [2, 5], [5, 4]];
    log.topEdge = [];
    for (const [from, to] of transitions) {
      if (trackCount() !== from) await setColumns(from);
      await scrollTo(Math.round(maxTop() * (0.3 + 0.05 * log.topEdge.length)), "mid position for " + from);
      const before = await alignTopEdge();
      await afterScroll();
      await setColumns(to);
      const after = offsetOf(before.id);
      const shown = inView(before.id);
      if (after === null || Math.abs(after - before.offset) > TOLERANCE) {
        log.topEdgeBad = { from, to, where: whereIs(before.id), state: state() };
      }
      log.topEdge.push({ from, to, id: before.id.slice(0, 8), before: Math.round(before.offset * 10) / 10, after: after === null ? null : Math.round(after * 10) / 10, scrollTop: Math.round(grid().scrollTop), max: Math.round(maxTop()) });
      check(after !== null && Math.abs(after - before.offset) <= TOLERANCE, "top-edge anchor " + from + "->" + to + " moved " + before.offset + " -> " + after);
      check(shown, "top-edge anchor " + from + "->" + to + " left the viewport");
      check(grid().scrollTop < maxTop() - 4, "top-edge " + from + "->" + to + " jumped to the bottom");
    }

    // ── B: windowed list, selected anchor ──
    log.selected = [];
    const selectedSteps = [[4, 6], [6, 3], [3, 8], [8, 4]];
    for (const [from, to] of selectedSteps) {
      if (trackCount() !== from) await setColumns(from);
      await scrollTo(Math.round(maxTop() * 0.5), "mid position for selection");
      await afterScroll();
      // A card near the middle of the viewport, away from the top edge.
      // Any card whose centre is in the middle band: a band that wanted the
      // whole card inside could fall between two rows by a pixel or two.
      const middleCard = () => realCards().find((el) => {
        const r = el.getBoundingClientRect();
        const centre = (r.top + r.bottom) / 2 - gTop();
        return centre > grid().clientHeight * 0.3 && centre < grid().clientHeight * 0.8;
      });
      const middle = await waitFor(middleCard, "a card in the middle band", 15000);
      const id = middle.getAttribute("data-asset-id");
      const topBefore = grid().scrollTop;
      middle.click();
      await waitFor(() => selectedId() === id, "card selected");
      await frames(3);
      check(Math.abs(grid().scrollTop - topBefore) <= 1, "selecting scrolled the grid");
      const beforeOffset = offsetOf(id);
      await setColumns(to);
      const after = offsetOf(id);
      log.selected.push({ from, to, before: Math.round(beforeOffset * 10) / 10, after: after === null ? null : Math.round(after * 10) / 10 });
      check(after !== null && Math.abs(after - beforeOffset) <= TOLERANCE, "selected anchor " + from + "->" + to + " moved " + beforeOffset + " -> " + after);
      check(inView(id), "selected anchor " + from + "->" + to + " left the viewport");
    }

    // ── C: slider drag across every step, anchor held from the first one ──
    {
      if (trackCount() !== 2) await setColumns(2);
      await scrollTo(Math.round(maxTop() * 0.4), "mid position for drag");
      const before = await alignTopEdge();
      await afterScroll();
      // The drag is a run of input events on the range, one per step, a frame
      // or two apart; offsets are read while it is still going.
      const input = document.querySelector(".column-range");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      const stepTo = async (index) => {
        setter.call(input, String(index));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await frames(2);
      };
      const options = [2, 3, 4, 5, 6, 8];
      const seen = [];
      for (const index of [1, 2, 3, 4, 5, 4, 3, 2, 1, 0]) {
        await stepTo(index);
        seen.push({ cols: options[index], inView: inView(before.id), offset: Math.round((offsetOf(before.id) ?? NaN) * 10) / 10 });
      }
      await waitFor(() => trackCount() === 2, "drag ends at 2 columns");
      await frames(4);
      const after = offsetOf(before.id);
      log.drag = { before: Math.round(before.offset * 10) / 10, after: after === null ? null : Math.round(after * 10) / 10, steps: seen.length, hiddenSteps: seen.filter((step) => !step.inView).length };
      check(seen.every((step) => step.inView), "slider drag lost the anchor card from the viewport " + JSON.stringify(seen));
      check(after !== null && Math.abs(after - before.offset) <= TOLERANCE, "slider drag moved the anchor " + before.offset + " -> " + after);
    }

    // ── D: at the top, the top stays ──
    {
      await setColumns(4);
      await scrollTo(0, "top");
      await afterScroll();
      const tops = [];
      for (const to of [8, 3, 6, 2]) {
        await setColumns(to);
        tops.push(Math.round(grid().scrollTop));
      }
      log.top = tops;
      check(tops.every((value) => value === 0), "a view at the top moved on column change " + JSON.stringify(tops));
    }

    // ── E: width changes keep the anchor (detail pane open/close, window width) ──
    {
      await setColumns(4);
      // Move the selection to a card at the top, away from the viewport this
      // step watches (a visible selection would be the anchor instead).
      await scrollTo(0, "top before width steps");
      const topCard = realCards()[0];
      topCard.click();
      await waitFor(() => selectedId() === topCard.getAttribute("data-asset-id"), "top card selected");
      await scrollTo(Math.round(maxTop() * 0.5), "mid position for width");
      const widthResults = [];
      const widthStep = async (label, action) => {
        const before = await alignTopEdge();
        await afterScroll();
        const shBefore = Math.round(grid().scrollHeight), topBefore = Math.round(grid().scrollTop);
        await action();
        await frames(6);
        await settle(label);
        const after = offsetOf(before.id);
        widthResults.push({ label, where: whereIs(before.id), top: Math.round(grid().scrollTop), sh: Math.round(grid().scrollHeight), shBefore, topBefore, nowTopEdge: (topEdgeCard() || {}).id === before.id ? "same" : "other", before: Math.round(before.offset * 10) / 10, after: after === null ? null : Math.round(after * 10) / 10, inView: inView(before.id) });
        check(after !== null && Math.abs(after - before.offset) <= TOLERANCE, label + ": anchor moved " + before.offset + " -> " + after);
        check(inView(before.id), label + ": anchor left the viewport");
      };
      await widthStep("close detail pane", async () => { document.querySelector('button[aria-label="关闭素材详情"]').click(); await waitFor(() => !document.querySelector('button[aria-label="关闭素材详情"]'), "detail closed"); });
      await widthStep("open detail pane", async () => { document.querySelector(".detail-toggle").click(); await waitFor(() => document.querySelector('button[aria-label="关闭素材详情"]'), "detail open"); });
      const resizeTo = async (width, height) => {
        console.log("__MOSA_E2E_RESIZE__ " + width + "x" + height);
        await waitFor(() => window.innerWidth === width, "window width " + width);
      };
      await widthStep("window 1440 -> 1180", () => resizeTo(1180, 940));
      await widthStep("window 1180 -> 1440", () => resizeTo(1440, 940));
      // A drag of the window edge is a run of resizes.
      const chain = async () => { for (const width of [1400, 1360, 1320, 1280, 1240]) { await resizeTo(width, 940); await frames(1); } };
      await widthStep("continuous resize 1440 -> 1240", chain);
      await resizeTo(1440, 940);
      await frames(6);
      log.width = widthResults;
    }

    // ── F: a small group (30 cards, uneven shapes), selected anchor ──
    {
      await setColumns(4);
      navButton(config.groupName).click();
      await waitFor(() => loaded() === config.groupTotal, "group view loads");
      await settle("group view");
      log.group = [];
      for (const [from, to] of [[2, 3], [3, 2], [2, 4], [4, 2]]) {
        if (trackCount() !== from) await setColumns(from);
        await scrollTo(Math.round(maxTop() * 0.5), "mid position in group");
        await afterScroll();
        const pick = await waitFor(() => realCards().find((el) => {
          const r = el.getBoundingClientRect();
          const centre = (r.top + r.bottom) / 2 - gTop();
          return r.top > gTop() + 40 && centre > grid().clientHeight * 0.3 && centre < grid().clientHeight * 0.8;
        }), "a card in the middle of the group view", 15000);
        const id = pick.getAttribute("data-asset-id");
        pick.click();
        await waitFor(() => selectedId() === id, "group card selected");
        await frames(3);
        const beforeOffset = offsetOf(id);
        await setColumns(to);
        const after = offsetOf(id);
        log.group.push({ from, to, scrollable: maxTop() > 0, before: Math.round(beforeOffset * 10) / 10, after: after === null ? null : Math.round(after * 10) / 10 });
        check(after !== null && Math.abs(after - beforeOffset) <= TOLERANCE, "group anchor " + from + "->" + to + " moved " + beforeOffset + " -> " + after);
        check(inView(id), "group anchor " + from + "->" + to + " left the viewport");
      }
      navButton("所有素材").click();
      await waitFor(() => loaded() > config.groupTotal, "root returns");
      await settle("root again");
    }

    // ── G: back to top ──
    {
      await setColumns(4);
      await loadEverything(config.total);
      const clickToTop = async (start) => {
        await scrollTo(start, "start for back-to-top " + start);
        await afterScroll();
        const button = await waitFor(() => document.querySelector(".gallery-to-top"), "back-to-top button");
        const samples = [];
        const t0 = performance.now();
        button.click();
        while (performance.now() - t0 < 1500) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          samples.push({ t: Math.round(performance.now() - t0), top: Math.round(grid().scrollTop) });
          if (grid().scrollTop === 0 && performance.now() - t0 > 140) break;
        }
        return samples;
      };
      const firstRowRendered = () => {
        const edge = gTop();
        return realCards().some((el) => {
          const r = el.getBoundingClientRect();
          return r.top >= edge && r.top < edge + 80 && r.height > 0;
        });
      };
      const reachedZeroAt = (samples) => (samples.find((sample) => sample.top === 0) || { t: Infinity }).t;
      // far: more than 10 screens deep
      const far = Math.min(Math.round(grid().clientHeight * 10.5), Math.round(maxTop()) - 10);
      check(far > grid().clientHeight * 10, "list too short for the far case " + JSON.stringify(state()));
      const farSamples = await clickToTop(far);
      const farRowShown = firstRowRendered();
      log.backToTopFar = { start: far, zeroAtMs: reachedZeroAt(farSamples), firstRowRendered: farRowShown, buttonGone: !document.querySelector(".gallery-to-top") };
      check(reachedZeroAt(farSamples) <= 100, "far back-to-top took " + reachedZeroAt(farSamples) + "ms " + JSON.stringify(farSamples.slice(0, 6)));
      check(farRowShown, "far back-to-top left the first row unrendered");
      await waitFor(() => !document.querySelector(".gallery-to-top"), "button hides after far jump", 3000);
      // near: inside three screens, still a glide
      const near = Math.round(grid().clientHeight * 2.5);
      const nearSamples = await clickToTop(near);
      const gliding = nearSamples.filter((sample) => sample.top > 0 && sample.top < near);
      log.backToTopNear = { start: near, zeroAtMs: reachedZeroAt(nearSamples), glideSamples: gliding.length, firstSample: nearSamples[0] };
      check(gliding.length >= 2, "near back-to-top did not glide: " + JSON.stringify(nearSamples.slice(0, 8)));
      check(reachedZeroAt(nearSamples) <= 1000, "near back-to-top took " + reachedZeroAt(nearSamples) + "ms");
      // reduced motion: any distance jumps
      const realMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query) => /prefers-reduced-motion/.test(query)
        ? { matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }
        : realMatchMedia(query);
      try {
        const reducedSamples = await clickToTop(near);
        log.backToTopReduced = { start: near, zeroAtMs: reachedZeroAt(reducedSamples) };
        check(reachedZeroAt(reducedSamples) <= 100, "reduced-motion back-to-top glided: " + JSON.stringify(reducedSamples.slice(0, 6)));
        check(firstRowRendered(), "reduced-motion back-to-top left the first row unrendered");
      } finally {
        window.matchMedia = realMatchMedia;
      }
    }

    if (failures.length) throw new Error("gallery-column-anchor: " + failures.join(" | ") + " :: " + JSON.stringify(log));
    return { ok: true, ...log };
  })().catch((error) => ({ pageError: String(error && error.message || error) }));
}
