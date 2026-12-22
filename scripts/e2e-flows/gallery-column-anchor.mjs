// GravityPort React UI flow: changing the column count (or the gallery width)
// keeps the card the user is looking at in place, and the back-to-top button
// is fast. A windowed list (> 320 cards) and a small group are both covered:
// the anchor must come from the masonry model, not from mounted cards.
//
// The windowed list mixes twelve aspect ratios (panoramic to tall), so columns
// end at different heights and spanned cards shift with every column count.
// The card each step expects to stay in place is read from what is on screen
// (the selected card while any part of it shows, otherwise the topmost card
// with a real share in view), recorded before the change and compared by id
// after it, within 2px. No step waits for a held anchor to expire: a gesture
// ends when the user scrolls (a scroll event), exactly as the product ends it.
import { pageWaitSource } from "./_shared.mjs";

export const name = "gallery-column-anchor";
export const description =
  "370 uneven-ratio cards -> column changes keep the anchor card within 2px (top-edge and selected anchors, slider drag, top stays top, near and very bottom keep it in view, a selection at the top keeps its place, a selection changed mid-hold becomes the anchor) -> detail pane and window narrowing keep it -> small group -> back-to-top: jump when far or reduced motion, glide when near";

const PLAIN_TOTAL = 340; // > GALLERY_MOUNT_ALL_THRESHOLD (320): windowing on
const GROUP_TOTAL = 30;
// Twelve shapes, height/width from 0.33 (panoramic) to 1.6 (tall).
const PLAIN_SHAPES = [[72, 24], [48, 24], [40, 24], [32, 24], [40, 34], [30, 30], [40, 46], [32, 40], [24, 32], [40, 58], [30, 48], [50, 20]];
const GROUP_NAME = "列数锚点分组";
// Wide (2-column span) and tall shapes so the small group lays out unevenly.
const GROUP_SHAPES = [[32, 24], [24, 32], [48, 24], [24, 40], [30, 30], [40, 24]];

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const plainPaths = [];
    for (let i = 0; i < PLAIN_SHAPES.length; i += 1) {
      const [width, height] = PLAIN_SHAPES[i];
      plainPaths.push(await ctx.makePng(`column-anchor-plain-${i}.png`, [40 + i * 15, 127 - i * 6, 181 - i * 10], { width, height }));
    }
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
    const plainIds = await createMany(PLAIN_TOTAL, index => plainPaths[index % plainPaths.length], "column anchor plain");
    // id -> height/width of the card it must render as once its size is known.
    const ratios = {};
    plainIds.forEach((id, index) => { const [w, h] = PLAIN_SHAPES[index % PLAIN_SHAPES.length]; ratios[id] = h / w; });
    groupIds.forEach((id, index) => { const [w, h] = GROUP_SHAPES[index % GROUP_SHAPES.length]; ratios[id] = h / w; });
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

    const result = await ctx.runInPage(server, `${pageWaitSource(60000)}\n(${scenes.toString()})(${JSON.stringify({ total, groupName: GROUP_NAME, groupTotal: GROUP_TOTAL, ratios })})`, { windowSize: [1440, 940] });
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
    const maxTop = () => grid().scrollHeight - grid().clientHeight;
    const trackCount = () => getComputedStyle(grid()).gridTemplateColumns.split(/\s+/).filter(Boolean).length;
    const round1 = (value) => value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10) / 10;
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
    // The layout after a change has landed: the track count is the new one,
    // two frames have passed, and scrollTop, scrollHeight and tracks held the
    // same value across two consecutive frames. Observable state only.
    async function layoutSettled(label, columns) {
      if (columns) await waitFor(() => trackCount() === columns, "tracks = " + columns);
      await frames(2);
      let last = "", same = 0;
      const deadline = Date.now() + 15000;
      while (same < 2) {
        await frames(1);
        const now = Math.round(grid().scrollTop * 10) + "|" + grid().scrollHeight + "|" + trackCount();
        if (now === last) same += 1; else { same = 0; last = now; }
        if (Date.now() > deadline) throw new Error("layout never settled after " + label + " " + JSON.stringify(state()));
      }
    }
    // The user takes the scroller over: a small scroll the product sees as a
    // scroll event, which ends any held anchor (a wheel notch does the same).
    // `restore` goes back to the starting position afterwards (the top).
    async function takeOver(restore = false) {
      const g = grid();
      const start = g.scrollTop;
      const delta = start + 7 <= maxTop() ? 7 : -7;
      const fired = new Promise((resolve) => g.addEventListener("scroll", resolve, { once: true }));
      g.scrollTop = start + delta;
      await Promise.race([fired, sleep(250)]);
      await frames(3);
      if (restore) {
        const back = new Promise((resolve) => g.addEventListener("scroll", resolve, { once: true }));
        g.scrollTop = start;
        await Promise.race([back, sleep(250)]);
        await frames(3);
      }
      await layoutSettled("user scroll");
    }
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
    // Picks a column count on the real toolbar menu and waits for the landing.
    // Returns the time the tick was clicked (performance.now).
    async function setColumns(count) {
      if (!document.querySelector(".column-popover")) document.querySelector(".column-trigger").click();
      await waitFor(() => document.querySelector(".column-popover"), "column popover");
      const tick = Array.from(document.querySelectorAll(".column-ticks button")).find((button) => button.textContent.trim() === String(count));
      if (!tick) throw new Error("no column tick " + count);
      const clickedAt = performance.now();
      tick.click();
      await layoutSettled("columns " + count, count);
      return clickedAt;
    }
    const visibleShare = (r) => Math.min(r.bottom, gTop() + grid().clientHeight) - Math.max(r.top, gTop());
    // The card the gallery keeps in place for a layout change, read from what
    // is on screen: the selected card while a real share of it (48px, or all
    // of a shorter card) shows, else the topmost card with a real share in view.
    // `ambiguous` marks a pick that a 3px difference in the thresholds would
    // change, so the caller can nudge the view before recording it.
    function anchorNow() {
      const edge = gTop();
      const sel = selectedId();
      if (sel) {
        const el = realCard(sel);
        if (el) {
          const r = el.getBoundingClientRect();
          const share = visibleShare(r);
          const need = Math.min(48, r.height);
          if (share >= need) return { kind: "selected", id: sel, offset: r.top - edge, ambiguous: Math.abs(share - need) < 3 };
        }
      }
      if (grid().scrollTop <= 0) return { kind: "top", id: "", offset: 0, ambiguous: false };
      const items = realCards().map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.getAttribute("data-asset-id"), top: r.top - edge, h: r.height, share: visibleShare(r), bottom: r.bottom };
      }).filter((item) => item.bottom > edge && item.h > 0);
      const pick = (slack) => {
        const solid = items.filter((item) => item.share >= Math.min(48 + slack, item.h));
        if (!solid.length) return null;
        const best = Math.min(...solid.map((item) => item.top));
        return { item: solid.find((item) => item.top <= best + 0.5), solid, best };
      };
      const main = pick(0);
      if (!main) return { kind: "none", id: "", offset: 0, ambiguous: true };
      const others = [pick(-3), pick(3)];
      const ambiguousThreshold = others.some((other) => !other || other.item.id !== main.item.id);
      const gaps = main.solid.map((item) => item.top - main.best).filter((gap) => gap > 0.3 && gap < 0.8);
      return { kind: "top-edge", id: main.item.id, offset: main.item.top, ambiguous: ambiguousThreshold || gaps.length > 0 };
    }
    // A fresh gesture: the user scrolls (ending any held anchor), then the
    // anchor is recorded, nudging the view until the pick is unambiguous.
    async function startGesture() {
      await takeOver();
      // Nudge by growing steps (the shares and tops that make a pick
      // ambiguous move with the view). A pick that stays ambiguous is taken by
      // the product's own rule (smallest top among cards with a real share);
      // only "no card at all" is an error.
      let now = anchorNow();
      for (let attempt = 0; attempt < 10 && (now.ambiguous || now.kind === "none"); attempt += 1) {
        const g = grid();
        const step = 3 + attempt * 5;
        const down = g.scrollTop + step <= maxTop();
        const fired = new Promise((resolve) => g.addEventListener("scroll", resolve, { once: true }));
        g.scrollTop += down ? step : -step;
        await Promise.race([fired, sleep(250)]);
        await layoutSettled("nudge");
        now = anchorNow();
      }
      if (now.kind === "none") throw new Error("no anchor card in view " + JSON.stringify(state()));
      return now;
    }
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
    // Where the anchor card landed against where it stood. The one allowed
    // bend is the product's own: a card that shrank while hanging over the top
    // keeps 48px of itself in view (mode "bent"). The scroller's own limits
    // are physical: at scrollTop 0 / the bottom it cannot move any further.
    function landing(before) {
      const el = realCard(before.id);
      if (!el) return { found: false, where: whereIs(before.id) };
      const r = el.getBoundingClientRect();
      const after = r.top - gTop();
      const floor = -(r.height - Math.min(48, r.height));
      const want = Math.max(before.offset, floor);
      const st = grid().scrollTop;
      const max = maxTop();
      let mode = "moved";
      if (Math.abs(after - want) <= TOLERANCE) mode = want === before.offset ? "exact" : "bent";
      else if (st <= 1 && after <= want + TOLERANCE) mode = "top-clamp";
      else if (st >= max - 1 && after >= want - TOLERANCE) mode = "bottom-clamp";
      return { found: true, before: round1(before.offset), after: round1(after), want: round1(want), mode, top: Math.round(st), max: Math.round(max), h: round1(r.height) };
    }
    const modes = { exact: 0, bent: 0, "top-clamp": 0, "bottom-clamp": 0 };
    function verifyLanding(label, before, allowed = ["exact", "bent"]) {
      const result = landing(before);
      check(result.found, label + ": anchor card " + before.id.slice(-8) + " is " + result.where + " after the change");
      if (result.found) {
        if (modes[result.mode] !== undefined) modes[result.mode] += 1;
        check(allowed.includes(result.mode), label + ": anchor " + before.kind + " moved " + result.before + " -> " + result.after + " (want " + result.want + ", scrollTop " + result.top + "/" + result.max + ")");
        check(inView(before.id), label + ": anchor left the viewport");
      }
      return { label, kind: before.kind, id: before.id.slice(-8), ...result };
    }
    // A card to select: one whose centre sits in the middle band, else (a
    // tall card can fill the band alone at few columns) the card with the
    // largest visible share that is not `excludeId`. Read after the layout
    // has settled, so the mounted set is the final one.
    const middleCard = (excludeId = "", minTop = -Infinity) => {
      const candidates = realCards().filter((el) => el.getAttribute("data-asset-id") !== excludeId).map((el) => {
        const r = el.getBoundingClientRect();
        return { el, top: r.top - gTop(), centre: (r.top + r.bottom) / 2 - gTop(), share: visibleShare(r), h: r.height };
      }).filter((c) => c.top > minTop && c.share >= Math.min(60, c.h));
      const band = candidates.find((c) => c.centre > grid().clientHeight * 0.3 && c.centre < grid().clientHeight * 0.8);
      if (band) return band.el;
      candidates.sort((x, y) => y.share - x.share);
      return candidates.length ? candidates[0].el : undefined;
    };
    async function selectCard(el, label) {
      const id = el.getAttribute("data-asset-id");
      const topBefore = grid().scrollTop;
      el.click();
      await waitFor(() => selectedId() === id, label + " selected");
      await frames(3);
      check(Math.abs(grid().scrollTop - topBefore) <= 1, label + ": selecting scrolled the grid");
      return id;
    }
    const TOLERANCE = 2;
    const failures = [];
    const check = (condition, message) => { if (!condition) failures.push(message); };
    const log = {};

    await waitFor(() => document.querySelector(".app") && grid() && loaded() >= 100, "first page");
    // Cards first render as 1:1 placeholders and re-lay out when the real
    // sizes land: wait until every mounted card has the ratio of its asset.
    await waitFor(() => realCards().length > 0 && realCards().every((el) => {
      const r = el.getBoundingClientRect();
      const ratio = config.ratios[el.getAttribute("data-asset-id")];
      return r.width > 0 && ratio > 0 && Math.abs(r.height - r.width * ratio) <= 2;
    }), "cards render their real ratios", 90000);
    const startColumns = trackCount();
    log.startColumns = startColumns;
    log.shapes = new Set(Object.values(config.ratios).map((ratio) => Math.round(ratio * 100))).size;

    // ── A: windowed list of uneven ratios, top-edge anchor, every direction ──
    await loadEverything(config.total);
    const transitions = [[startColumns, 6], [6, 3], [3, 8], [8, 2], [2, 5], [5, 4]];
    log.topEdge = [];
    for (const [from, to] of transitions) {
      if (trackCount() !== from) await setColumns(from);
      await scrollTo(Math.round(maxTop() * (0.3 + 0.05 * log.topEdge.length)), "mid position for " + from);
      const before = await startGesture();
      check(before.kind === "top-edge", "top-edge step " + from + "->" + to + " started with a " + before.kind + " anchor");
      await setColumns(to);
      log.topEdge.push(verifyLanding("top-edge " + from + "->" + to, before));
      check(grid().scrollTop < maxTop() - 4, "top-edge " + from + "->" + to + " jumped to the bottom");
    }

    // ── B: windowed list, selected anchor ──
    log.selected = [];
    for (const [from, to] of [[4, 6], [6, 3], [3, 8], [8, 4]]) {
      if (trackCount() !== from) await setColumns(from);
      await scrollTo(Math.round(maxTop() * 0.5), "mid position for selection");
      await takeOver();
      const middle = await waitFor(() => middleCard(), "a card in the middle band", 15000);
      const id = await selectCard(middle, "selected " + from + "->" + to);
      const before = anchorNow();
      check(before.kind === "selected" && before.id === id, "the selected card is the anchor " + JSON.stringify(before));
      await setColumns(to);
      log.selected.push(verifyLanding("selected " + from + "->" + to, before));
    }

    // ── C: slider drag across every step, anchor held from the first one ──
    {
      if (trackCount() !== 2) await setColumns(2);
      await scrollTo(Math.round(maxTop() * 0.4), "mid position for drag");
      const before = await startGesture();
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
        seen.push({ cols: options[index], inView: inView(before.id), offset: round1(offsetOfId(before.id)) });
      }
      await layoutSettled("drag end", 2);
      const dragged = verifyLanding("slider drag", before);
      log.drag = { ...dragged, steps: seen.length, hiddenSteps: seen.filter((step) => !step.inView).length };
      check(seen.every((step) => step.inView), "slider drag lost the anchor card from the viewport " + JSON.stringify(seen));
    }
    function offsetOfId(id) {
      const el = realCard(id);
      return el ? el.getBoundingClientRect().top - gTop() : null;
    }

    // ── D: at the top, the top stays ──
    {
      // A selection that is not in view at the top (a visible one would be the
      // anchor instead; that is V5).
      await setColumns(4);
      await scrollTo(Math.round(maxTop() * 0.7), "deep position for a far selection");
      await selectCard(await waitFor(() => middleCard(), "a far card", 15000), "far card");
      await scrollTo(0, "top");
      const tops = [];
      for (const to of [8, 3, 6, 2]) {
        await takeOver(true);
        check(!anchorNow().id || anchorNow().kind === "top", "a selection is visible at the top, D is not a top case");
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
        const before = await startGesture();
        const shBefore = Math.round(grid().scrollHeight), topBefore = Math.round(grid().scrollTop);
        await action();
        await layoutSettled(label);
        await settle(label);
        const result = verifyLanding(label, before);
        widthResults.push({ ...result, sh: Math.round(grid().scrollHeight), shBefore, topBefore });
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
      await layoutSettled("window back to 1440");
      log.width = widthResults;
    }

    // ── V4: uneven ratios, the window narrows step by step at several column counts ──
    {
      log.narrow = [];
      for (const columns of [6, 3]) {
        await setColumns(columns);
        await scrollTo(Math.round(maxTop() * (columns === 6 ? 0.35 : 0.65)), "mid position for narrowing at " + columns);
        let width = 1440;
        for (const next of [1320, 1200, 1100]) {
          const before = await startGesture();
          console.log("__MOSA_E2E_RESIZE__ " + next + "x940");
          await waitFor(() => window.innerWidth === next, "window width " + next);
          await layoutSettled("narrowing to " + next);
          await settle("narrowing to " + next);
          log.narrow.push(verifyLanding(columns + " columns, window " + width + " -> " + next, before));
          width = next;
        }
        console.log("__MOSA_E2E_RESIZE__ 1440x940");
        await waitFor(() => window.innerWidth === 1440, "window back to 1440");
        await layoutSettled("window back to 1440");
      }
    }

    // ── V3: near the bottom and at the very bottom ──
    {
      log.bottom = [];
      for (const [position, depth] of [["near-bottom", 0.3], ["very-bottom", 0]]) {
        for (const [from, to] of [[8, 3], [8, 2], [4, 2]]) {
          if (trackCount() !== from) await setColumns(from);
          const target = () => Math.round(maxTop() - grid().clientHeight * depth);
          await scrollTo(Math.max(0, target() - 40), "approach " + position);
          await takeOver();
          await scrollTo(target(), position);
          const before = anchorNow();
          const startState = { top: Math.round(grid().scrollTop), max: Math.round(maxTop()) };
          await setColumns(to);
          const after = landing(before);
          const shown = inView(before.id);
          log.bottom.push({ position, from, to, kind: before.kind, id: before.id.slice(-8), before: round1(before.offset), after: after.after, mode: after.mode, shown, start: startState, end: { top: Math.round(grid().scrollTop), max: Math.round(maxTop()) } });
          check(before.id !== "", position + " " + from + "->" + to + ": no anchor card at the bottom " + JSON.stringify(before));
          check(shown, position + " " + from + "->" + to + ": the anchor card is not in the viewport after landing " + JSON.stringify({ before, after, state: state() }));
        }
      }
    }

    // ── V5: at scrollTop 0 with a visible selected card in the 2nd/3rd row ──
    {
      log.topSelected = [];
      for (const to of [2, 3]) {
        if (trackCount() !== 8) await setColumns(8);
        await scrollTo(0, "top for a visible selection");
        await takeOver(true);
        const pick = await waitFor(() => realCards().find((el) => {
          const r = el.getBoundingClientRect();
          const off = r.top - gTop();
          return off > 150 && r.bottom - gTop() < grid().clientHeight * 0.7;
        }), "a card below the first row", 15000);
        const id = await selectCard(pick, "second-row card 8->" + to);
        check(grid().scrollTop <= 1, "selecting the second-row card moved the top view " + grid().scrollTop);
        const before = anchorNow();
        check(before.kind === "selected" && before.id === id, "the visible selected card is the anchor at the top " + JSON.stringify(before));
        await setColumns(to);
        log.topSelected.push(verifyLanding("top view, selected card 8->" + to, before, ["exact", "bent", "top-clamp"]));
      }
    }

    // ── V6: the selection changes between two column changes inside the hold window ──
    {
      log.holdSelection = [];
      for (const [from, via, to] of [[3, 8, 4], [6, 2, 3]]) {
        if (trackCount() !== from) await setColumns(from);
        await scrollTo(Math.round(maxTop() * 0.45), "mid position for " + from);
        await takeOver();
        const first = await selectCard(await waitFor(() => middleCard(), "first card", 15000), "first card " + from);
        const firstBefore = anchorNow();
        check(firstBefore.kind === "selected" && firstBefore.id === first, "first selection is the anchor " + JSON.stringify(firstBefore));
        const clickedAt = await setColumns(via);
        const firstLanded = verifyLanding("hold " + from + "->" + via + " (first card)", firstBefore);
        // A different visible card, picked inside the 1.5s hold of the step above.
        const second = await selectCard(await waitFor(() => middleCard(first), "second card", 15000), "second card " + via);
        const secondBefore = anchorNow();
        check(secondBefore.kind === "selected" && secondBefore.id === second && second !== first, "the new selection is the anchor " + JSON.stringify(secondBefore));
        const secondClickedAt = await setColumns(to);
        const sinceFirst = Math.round(secondClickedAt - clickedAt);
        const secondLanded = verifyLanding("hold " + via + "->" + to + " (new selection)", secondBefore);
        check(sinceFirst < 1400, "the second change came " + sinceFirst + "ms after the first, outside the 1.5s hold: this step did not test a held anchor");
        log.holdSelection.push({ from, via, to, msBetweenChanges: sinceFirst, first: firstLanded, second: secondLanded });
      }
    }

    // ── V7: a selected card showing only a sliver is not the anchor ──
    // Red-team case: a selected card with a few pixels left at the bottom (or
    // top) edge used to win over everything else, and the view moved by a
    // card's height when the columns changed. The topmost card with a real
    // share holds the view instead, and the selection stays selected.
    {
      log.sliver = [];
      for (const [edgeName, from, to] of [["bottom", 4, 2], ["top", 3, 6], ["bottom", 6, 3], ["top", 2, 5]]) {
        if (trackCount() !== from) await setColumns(from);
        await scrollTo(Math.round(maxTop() * 0.4), "mid position for the sliver " + edgeName + " " + from);
        await takeOver();
        const pick = await waitFor(() => middleCard(), "a card for the sliver case", 15000);
        const id = await selectCard(pick, "sliver card " + edgeName + " " + from);
        await sleep(1700); /* e2e-sleep: waits out the 1.5s anchor hold so the user takeover is a fresh gesture */
        await takeOver();
        // Leave a sliver of the selected card in view, at the bottom or the top
        // edge; read again after each move (late size changes shift cards).
        // startGesture() is not for this: its nudges only scroll down, and a
        // few of them bring a bottom sliver past the 48px that make it a real
        // share. A pick that is ambiguous here takes the next sliver size, all
        // of them well under that share.
        const shownNow = () => { const el = realCard(id); return el ? visibleShare(el.getBoundingClientRect()) : -1; };
        const showSliver = async (want) => {
          for (let attempt = 0; attempt < 6 && Math.abs(shownNow() - want) > 2; attempt += 1) {
            const el = realCard(id);
            if (!el) break;
            const r = el.getBoundingClientRect();
            const g = grid();
            g.scrollTop += edgeName === "bottom" ? r.top - (gTop() + g.clientHeight - want) : r.bottom - gTop() - want;
            await frames(3);
            await layoutSettled("sliver scroll");
          }
        };
        let before = null;
        for (const want of [10, 14, 18, 22, 26, 30, 34, 38]) {
          await showSliver(want);
          before = anchorNow();
          if (!before.ambiguous && before.kind !== "none") break;
        }
        const shown = shownNow();
        check(shown > 4 && shown < 44, "sliver " + edgeName + " " + from + ": the selected card shows " + Math.round(shown) + "px, want a sliver");
        check(before.kind === "top-edge" && before.id !== id, "sliver " + edgeName + " " + from + "->" + to + ": a " + before.kind + " anchor " + JSON.stringify(before) + " instead of the top-edge card");
        await setColumns(to);
        log.sliver.push(verifyLanding("sliver " + edgeName + " " + from + "->" + to, before));
      }
    }

    // ── F: a small group (30 cards, uneven shapes), selected anchor ──
    {
      await setColumns(4);
      // The group row comes from the sidebar's counts read, which can land
      // after the cards on a slow runner.
      const groupRow = await waitFor(() => { try { return navButton(config.groupName); } catch { return null; } }, "the sidebar lists the group");
      groupRow.click();
      await waitFor(() => loaded() === config.groupTotal, "group view loads");
      await settle("group view");
      log.group = [];
      for (const [from, to] of [[2, 3], [3, 2], [2, 4], [4, 2]]) {
        if (trackCount() !== from) await setColumns(from);
        await scrollTo(Math.round(maxTop() * 0.5), "mid position in group");
        await takeOver();
        const pick = await waitFor(() => middleCard("", 40), "a card in the middle of the group view", 15000);
        const id = await selectCard(pick, "group card");
        const before = anchorNow();
        check(before.kind === "selected" && before.id === id, "group selection is the anchor " + JSON.stringify(before));
        await setColumns(to);
        log.group.push({ scrollable: maxTop() > 0, ...verifyLanding("group " + from + "->" + to, before) });
      }
      navButton("所有素材").click();
      await waitFor(() => loaded() > config.groupTotal, "root returns");
      await settle("root again");
    }

    // ── G: back to top ──
    const afterScroll = () => frames(4);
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
        // The jump lands inside the click: the first row must be mounted by
        // the time the click returns, so no frame ever shows the top empty.
        samples.syncTop = Math.round(grid().scrollTop);
        samples.syncRow = firstRowRendered();
        while (performance.now() - t0 < 1500) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          samples.push({ t: Math.round(performance.now() - t0), top: Math.round(grid().scrollTop), row: firstRowRendered() });
          if (grid().scrollTop === 0 && performance.now() - t0 > 140) break;
        }
        return samples;
      };
      // Every frame that already sits at the top (and the instant after the
      // click) has its first row rendered: the jump is never a blank frame.
      const emptyTopFrames = (samples) => samples.filter((sample) => sample.top === 0 && !sample.row).length + (samples.syncTop === 0 && !samples.syncRow ? 1 : 0);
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
      log.backToTopFar = { start: far, zeroAtMs: reachedZeroAt(farSamples), firstRowRendered: farRowShown, buttonGone: !document.querySelector(".gallery-to-top"), syncTop: farSamples.syncTop, syncRow: farSamples.syncRow, emptyTopFrames: emptyTopFrames(farSamples) };
      check(farSamples.syncTop === 0, "far back-to-top had not reached the top when the click returned: " + farSamples.syncTop);
      check(emptyTopFrames(farSamples) === 0, "far back-to-top showed " + emptyTopFrames(farSamples) + " frame(s) at the top without the first row rendered " + JSON.stringify(farSamples.slice(0, 4)));
      check(reachedZeroAt(farSamples) <= 100, "far back-to-top took " + reachedZeroAt(farSamples) + "ms " + JSON.stringify(farSamples.slice(0, 6)));
      check(farRowShown, "far back-to-top left the first row unrendered");
      await waitFor(() => !document.querySelector(".gallery-to-top"), "button hides after far jump", 3000);
      // The motion preference is pinned per case: GitHub's macOS runner has
      // Reduce Motion on, a developer Mac usually has it off.
      const realMatchMedia = window.matchMedia.bind(window);
      const pinReducedMotion = (reduce) => {
        window.matchMedia = (query) => /prefers-reduced-motion/.test(query)
          ? { matches: reduce, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }
          : realMatchMedia(query);
      };
      // near: inside three screens, still a glide
      const near = Math.round(grid().clientHeight * 2.5);
      pinReducedMotion(false);
      let nearSamples;
      try {
        nearSamples = await clickToTop(near);
      } finally {
        window.matchMedia = realMatchMedia;
      }
      const gliding = nearSamples.filter((sample) => sample.top > 0 && sample.top < near);
      log.backToTopNear = { start: near, zeroAtMs: reachedZeroAt(nearSamples), glideSamples: gliding.length, firstSample: nearSamples[0] };
      check(gliding.length >= 2, "near back-to-top did not glide: " + JSON.stringify(nearSamples.slice(0, 8)));
      check(reachedZeroAt(nearSamples) <= 1000, "near back-to-top took " + reachedZeroAt(nearSamples) + "ms");
      // reduced motion: any distance jumps
      pinReducedMotion(true);
      try {
        const reducedSamples = await clickToTop(near);
        log.backToTopReduced = { start: near, zeroAtMs: reachedZeroAt(reducedSamples) };
        check(reachedZeroAt(reducedSamples) <= 100, "reduced-motion back-to-top glided: " + JSON.stringify(reducedSamples.slice(0, 6)));
        check(firstRowRendered(), "reduced-motion back-to-top left the first row unrendered");
        check(emptyTopFrames(reducedSamples) === 0, "reduced-motion back-to-top showed " + emptyTopFrames(reducedSamples) + " frame(s) at the top without the first row rendered");
      } finally {
        window.matchMedia = realMatchMedia;
      }
    }

    log.modes = modes;
    if (failures.length) throw new Error("gallery-column-anchor: " + failures.join(" | ") + " :: " + JSON.stringify(log));
    return { ok: true, ...log };
  })().catch((error) => ({ pageError: String(error && error.message || error) }));
}
