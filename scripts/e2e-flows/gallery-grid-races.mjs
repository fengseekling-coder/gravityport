// GravityPort React UI flow: three races around the gallery grid and the
// viewer that used to act on stale state.
//
//   late page      the viewer pulls the next page at the end of the loaded
//                  list; the reply arrives after the user has stepped back,
//                  closed the viewer and opened another picture, or opened the
//                  delete confirmation: the selection never jumps to the new
//                  page's first card, and the confirmation stays on the
//                  picture it was opened for
//   double press   two presses of "next" past the end of the loaded list while
//                  the page is still on its way: the one on its way still
//                  carries the selection to the new page's first card
//                  (viewed in the trash, which holds enough pictures for two
//                  more pages)
//   permanent      the permanent-delete confirmation opened on the picture on
//   delete         screen keeps the selection from jumping to a late page
//   grid rebind    leaving the library for the Pinterest view and coming back
//                  builds a new grid: its width observer and scroll listeners
//                  work again (a windowed list scrolls onto real cards, a
//                  narrower grid keeps the card in view in place)
//   focus          an arrow key whose target card is still unmounted never
//                  takes focus back from a field the user moved to meanwhile;
//                  ending an edit in the detail pane gives focus back to a
//                  selected card that scrolled out of the window, without
//                  moving the scroll position
import { pageWaitSource } from "./_shared.mjs";

export const name = "gallery-grid-races";
export const description =
  "430 cards -> a page arriving at the end of the loaded list leaves the view where it is (also across the windowing threshold and past it) -> a late next-page reply never moves the selection (stepped back, viewer closed and reopened elsewhere, delete confirmation open: the confirmed picture is the one on screen) -> Pinterest and back: the new grid scrolls onto real cards and a narrower grid keeps the anchor -> an arrow key's pending focus never steals a field focused meanwhile, and a detail-pane edit hands focus back to a card outside the window without scrolling -> in the trash view a late page never moves the selection under an open permanent-delete confirmation, and two presses of next past the end still land on the new page's first card";

const TRASH_BULK = 240;
// > GALLERY_MOUNT_ALL_THRESHOLD (320): windowing on. Pages of 100, so one page
// crosses the threshold (300 -> 400) and one more lands with windowing already
// on (400 -> 430).
const TOTAL = 430;
const SHAPES = [[72, 24], [48, 24], [40, 24], [32, 24], [40, 34], [30, 30], [40, 46], [32, 40], [24, 32], [40, 58], [30, 48], [50, 20]];

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const paths = [];
    for (let i = 0; i < SHAPES.length; i += 1) {
      const [width, height] = SHAPES[i];
      paths.push(await ctx.makePng(`grid-races-${i}.png`, [40 + i * 15, 127 - i * 6, 181 - i * 10], { width, height }));
    }
    const ids = [];
    const workers = 6;
    for (let created = 0; created < TOTAL; created += workers) {
      const batch = Math.min(workers, TOTAL - created);
      const made = await Promise.all(Array.from({ length: batch }, (_, offset) =>
        ctx.api(server.origin, "POST", "/api/assets/create", {
          projectId: "default", imagePath: paths[(created + offset) % paths.length], prompt: "grid races",
        })));
      ids.push(...made.map((entry) => entry.asset.id));
    }
    const allDimsSettled = async () => {
      let cursor = "";
      let count = 0;
      do {
        const data = await ctx.api(server.origin, "GET", `/api/assets?project=default&view=gallery&limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        for (const asset of data.assets || []) {
          const fields = asset.business_fields || {};
          if (!(Number(fields.width) > 0 && Number(fields.height) > 0)) return false;
          count += 1;
        }
        cursor = data.page?.nextCursor || "";
      } while (cursor);
      return count >= TOTAL;
    };
    for (let i = 0; i < 120 && !(await allDimsSettled()); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500)); /* e2e-sleep: polling the server-side dimension backfill, no page event to wait on */
    }
    if (!(await allDimsSettled())) throw new Error("import dimension backfill never settled");

    // First, on the untouched library and in its own window: paging by scrolling.
    const appendResult = await ctx.runInPage(server, `${pageWaitSource(60000)}\n(${appendScenes.toString()})(${JSON.stringify({ total: TOTAL })})`, { windowSize: [1440, 940] });
    if (appendResult?.pageError) throw new Error(`gallery-grid-races (paging by scrolling) page error: ${appendResult.pageError}`);
    if (appendResult?.problems?.length) throw new Error(`gallery-grid-races: ${appendResult.problems.length} problem(s):\n- ${appendResult.problems.join("\n- ")}\n${JSON.stringify(appendResult)}`);

    const result = await ctx.runInPage(server, `${pageWaitSource(60000)}\n(${scenes.toString()})(${JSON.stringify({ total: TOTAL })})`, { windowSize: [1440, 940] });
    if (result?.pageError) throw new Error(`gallery-grid-races page error: ${result.pageError}`);
    const idsOfTrash = async () => ((await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=250")).assets || []).map((entry) => entry.id);
    const trashed = await idsOfTrash();
    if (result?.confirmedId && (trashed.length !== 1 || trashed[0] !== result.confirmedId)) {
      result.problems = [...(result.problems || []), `the delete confirmation trashed ${JSON.stringify(trashed)}, want only ${result.confirmedId}`];
    }
    if (result?.problems?.length) throw new Error(`gallery-grid-races: ${result.problems.length} problem(s):\n- ${result.problems.join("\n- ")}\n${JSON.stringify(result)}`);

    // The trash view: enough pictures there for two more pages (the viewer pulls them at its end).
    const live = [];
    let cursor = "";
    do {
      const data = await ctx.api(server.origin, "GET", `/api/assets?project=default&view=gallery&limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      live.push(...(data.assets || []).map((entry) => entry.id));
      cursor = data.page?.nextCursor || "";
    } while (cursor);
    const bulk = live.slice(0, TRASH_BULK);
    if (bulk.length !== TRASH_BULK) throw new Error(`only ${live.length} live assets to move to the trash, want ${TRASH_BULK}`);
    await ctx.api(server.origin, "POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: bulk });
    const trashResult = await ctx.runInPage(server, `${pageWaitSource(60000)}\n(${trashScenes.toString()})(${JSON.stringify({ expected: TRASH_BULK + trashed.length })})`, { windowSize: [1440, 940] });
    if (trashResult?.pageError) throw new Error(`gallery-grid-races (trash view) page error: ${trashResult.pageError}`);
    const trashedAfter = await idsOfTrash();
    const problems = [...(trashResult?.problems || [])];
    if (trashedAfter.length !== TRASH_BULK + trashed.length) problems.push(`the trash holds ${trashedAfter.length} pictures after the scenes, want ${TRASH_BULK + trashed.length} (something was deleted for good)`);
    const merged = { ...result, paging: appendResult, trashView: trashResult, problems };
    if (problems.length) throw new Error(`gallery-grid-races: ${problems.length} problem(s):\n- ${problems.join("\n- ")}\n${JSON.stringify(merged)}`);
    return merged;
  } finally {
    await server.stop();
  }
}

// Runs inside the web driver window. Serialized with Function#toString, so it
// must stay self-contained (sleep and waitFor come from the shared fragment).
function scenes(config) {
  return (async () => {
    const frames = async (count = 3) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve)); };
    const grid = () => document.querySelector(".asset-grid");
    // How many cards are loaded: the grid says so, and the viewer's title while
    // the viewer has taken the grid's place.
    const loaded = () => Number((grid() || document.querySelector(".viewer-title"))?.getAttribute("data-loaded-assets") || 0);
    const realCards = () => Array.from(document.querySelectorAll(".asset-card:not(.asset-card-virtual-placeholder)"));
    const realCard = (id) => document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="' + id + '"]');
    const title = () => document.querySelector(".viewer-title span")?.textContent?.trim() || "";
    const titleIndex = () => parseInt(title().split("/")[0], 10) || 0;
    const titleTotal = () => parseInt((title().split("/")[1] || "").trim(), 10) || 0;
    const key = (init) => window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    const problems = [];
    const result = { problems };
    const note = (scene, message) => problems.push("[" + scene + "] " + message);
    const navButton = (label) => {
      const button = Array.from(document.querySelectorAll("nav button"))
        .find((candidate) => Array.from(candidate.querySelectorAll(":scope > span")).some((span) => span.textContent.trim() === label));
      if (!button) throw new Error("nav button not found: " + label);
      return button;
    };

    // A reply for the next page can be held back from the page.
    window.__pageDelay = 0;
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (window.__pageDelay > 0 && /\/api\/assets\?/.test(url) && url.includes("cursor=")) {
        const delay = window.__pageDelay;
        return new Promise((resolve) => setTimeout(resolve, delay)).then(() => realFetch(input, init));
      }
      return realFetch(input, init);
    };
    try { localStorage.setItem("gravityport.skip-trash-confirm", "0"); } catch (error) { /* session-only */ }

    await waitFor(() => document.querySelector(".app") && realCards().length >= 100, "the first page");
    const openCard = async (index, label) => {
      const card = realCards()[index];
      if (!card) throw new Error(label + ": no card at " + index);
      const id = card.getAttribute("data-asset-id");
      card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await waitFor(() => document.querySelector("img.viewer-image") && titleIndex() === index + 1, label + ": viewer opens on " + (index + 1));
      return id;
    };
    const closeViewer = async (label) => {
      key({ key: "Escape" });
      await waitFor(() => !document.querySelector(".image-viewer"), label + ": viewer closes");
    };

    // ---- late page: stepped back ----
    {
      const scene = "late-page/step-back";
      await openCard(99, scene);
      // The position counts the whole view, not just the pages loaded so far.
      result.positionTotal = { title: title(), loaded: loaded() };
      if (loaded() >= config.total) note(scene, "the whole view is loaded already (" + loaded() + "), so the count proves nothing");
      if (titleTotal() !== config.total) note(scene, "with " + loaded() + " of " + config.total + " cards loaded the viewer shows " + title() + ", want 100 / " + config.total);
      window.__pageDelay = 2500;
      key({ key: "ArrowRight" });
      await sleep(150);
      key({ key: "ArrowLeft" });
      await waitFor(() => titleIndex() === 99, scene + ": stepped back to 99");
      window.__pageDelay = 0;
      await waitFor(() => loaded() >= 200, scene + ": the late page merged", 15000);
      await frames(8);
      result.stepBack = title();
      if (titleIndex() !== 99) note(scene, "after the late page landed the viewer shows " + title() + ", want 99 / N");
    }

    // ---- late page: viewer closed, another picture opened ----
    {
      const scene = "late-page/reopen";
      await closeViewer(scene);
      await waitFor(() => realCards().length >= 200, scene + ": 200 cards back in the grid");
      await openCard(199, scene);
      window.__pageDelay = 2500;
      key({ key: "ArrowRight" });
      await sleep(150);
      await closeViewer(scene);
      await waitFor(() => realCards().length >= 5, scene + ": grid back");
      await openCard(4, scene);
      window.__pageDelay = 0;
      await waitFor(() => loaded() >= 300, scene + ": the late page merged", 15000);
      await frames(8);
      result.reopen = title();
      if (titleIndex() !== 5) note(scene, "after the late page landed the viewer shows " + title() + ", want 5 / N");
    }

    // ---- late page: delete confirmation open on the picture on screen ----
    {
      const scene = "late-page/confirm";
      await closeViewer(scene);
      await waitFor(() => realCards().length >= 300, scene + ": 300 cards back in the grid");
      const shownId = await openCard(299, scene);
      // The viewer's Delete acts only on a picture really on screen and is
      // not queued: pressed while the picture was still loading (the Windows
      // runner, thumbnails still being backfilled) it did nothing and no
      // confirmation ever opened. The trash scene below waits the same way.
      await waitFor(() => document.querySelector(".image-viewer img.viewer-image") && getComputedStyle(document.querySelector(".image-viewer img.viewer-image")).visibility !== "hidden", scene + ": the picture is on screen");
      window.__pageDelay = 2500;
      key({ key: "ArrowRight" });
      await sleep(150);
      key({ key: "Delete" });
      await waitFor(() => document.querySelector(".delete-modal"), scene + ": the confirmation opens");
      window.__pageDelay = 0;
      await waitFor(() => loaded() >= Math.min(400, config.total), scene + ": the late page merged", 15000);
      await frames(8);
      result.confirm = title();
      if (titleIndex() !== 300) note(scene, "with the confirmation open the viewer moved to " + title() + ", want 300 / N");
      if (!document.querySelector(".delete-modal")) note(scene, "the confirmation closed by itself");
      else {
        document.querySelector(".delete-modal .primary-button").click();
        await waitFor(() => !document.querySelector(".delete-modal"), scene + ": the confirmation closes");
        result.confirmedId = shownId;
      }
      window.__pageDelay = 0;
    }

    // ---- everything loaded again, the grid back ----
    await closeViewer("reload");
    await waitFor(() => grid() && realCards().length > 0, "grid back after the viewer");
    const loadAll = async (label) => {
      for (let i = 0; i < 40 && loaded() < config.total - 1; i += 1) {
        grid().scrollTop = grid().scrollHeight;
        await sleep(250);
      }
      if (loaded() < config.total - 1) throw new Error(label + ": only " + loaded() + " cards loaded");
    };
    await loadAll("before Pinterest");

    // ---- focus: an arrow key's pending focus never steals a field the user took ----
    {
      const scene = "focus/arrow";
      const g = grid();
      g.scrollTop = 0;
      await frames(6);
      const startCard = realCards()[2];
      startCard.click();
      startCard.focus({ preventScroll: true });
      await frames(2);
      // Far away from the selected card: the arrow key's reveal lands on a window that is not mounted.
      g.scrollTop = g.scrollHeight;
      await sleep(300); /* e2e-sleep: let the window follow the jump before the key press */
      let captured = null;
      const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      Object.defineProperty(g, "scrollTop", { configurable: true, get() { return native.get.call(this); }, set(value) { captured = value; } });
      const search = document.querySelector(".search input");
      key({ key: "ArrowDown" });
      await frames(2);
      search.focus();
      await frames(2);
      delete g.scrollTop;
      if (captured !== null) g.scrollTop = captured;
      await frames(20);
      const active = document.activeElement;
      result.arrowFocus = { reveal: captured, activeIsSearch: active === search, activeTag: active ? active.tagName + "." + (active.className || "") : null };
      if (captured === null) note(scene, "the arrow key never asked for a reveal scroll, the scene did not run");
      else if (active !== search) note(scene, "the arrow key's pending focus took the focus from the search field (active: " + result.arrowFocus.activeTag + ")");
      search.blur();
      g.scrollTop = 0;
      await frames(6);
    }

    // ---- focus: ending an edit in the detail pane, selected card out of the window ----
    {
      const scene = "focus/restore";
      const g = grid();
      g.scrollTop = 0;
      await frames(6);
      const target = realCards()[3];
      const id = target.getAttribute("data-asset-id");
      target.click();
      await frames(3);
      if (!document.querySelector(".details")) {
        document.querySelector(".detail-toggle")?.click();
        await waitFor(() => document.querySelector(".details"), scene + ": details pane");
      }
      await waitFor(() => document.querySelector(".details button.add-tag:not([data-tag-measure-add])"), scene + ": add-tag button");
      document.querySelector(".details button.add-tag:not([data-tag-measure-add])").click();
      await waitFor(() => document.activeElement && document.activeElement.closest(".details") && document.activeElement.tagName === "INPUT", scene + ": tag field focused");
      const field = document.activeElement;
      g.scrollTop = g.scrollHeight;
      await waitFor(() => !realCard(id), scene + ": the selected card left the window", 10000);
      const scrollBefore = g.scrollTop;
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      let landed = false;
      try { await waitFor(() => document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute("data-asset-id") === id, scene + ": focus is back on the selected card", 3000); landed = true; } catch (error) { landed = false; }
      const scrollAfter = g.scrollTop;
      result.restoreFocus = { landed, scrollBefore: Math.round(scrollBefore), scrollAfter: Math.round(scrollAfter), active: document.activeElement ? document.activeElement.tagName : null };
      if (!landed) note(scene, "focus did not come back to the selected card that sat outside the window (active: " + result.restoreFocus.active + ")");
      if (Math.abs(scrollAfter - scrollBefore) > 2) note(scene, "handing focus back moved the scroll position " + Math.round(scrollAfter - scrollBefore) + "px");
    }

    // ---- grid rebind: Pinterest and back ----
    {
      const scene = "rebind";
      grid().scrollTop = 0;
      await frames(3);
      navButton("Pinterest").click();
      await waitFor(() => document.querySelector(".pinterest-guide") && !grid(), scene + ": Pinterest guide, no grid");
      navButton("所有素材").click();
      await waitFor(() => grid() && realCards().length > 0, scene + ": library grid back");
      await loadAll(scene);
      // 1. a scroll onto the middle of the windowed list mounts real cards there.
      grid().scrollTop = Math.round((grid().scrollHeight - grid().clientHeight) / 2);
      // A working listener mounts real cards there within a few frames (the
      // Windows runner's hidden window once drew one frame a second, so the
      // wait is for the cards, not a fixed time); a stale one never does.
      const realInView = () => {
        const edges = grid().getBoundingClientRect();
        return realCards().filter((card) => { const r = card.getBoundingClientRect(); return r.bottom > edges.top && r.top < edges.bottom; });
      };
      try { await waitFor(() => realInView().length >= 3, scene + ": real cards in the middle", 5000); } catch (error) { /* judged below */ }
      const box = grid().getBoundingClientRect();
      const inView = realInView();
      const placeholders = Array.from(document.querySelectorAll(".asset-card-virtual-placeholder")).filter((card) => { const r = card.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; });
      result.rebindScroll = { realInView: inView.length, placeholdersInView: placeholders.length };
      if (inView.length < 3) note(scene, "after returning from Pinterest a scroll onto the middle shows " + inView.length + " real card(s) and " + placeholders.length + " placeholder(s)");
      // 2. a narrower grid holds the card the layout anchors on: the topmost one with a real share (48px) in view.
      //    Resting inside the view it stays within 2px; hanging over the top edge it keeps at least 48px (or all of itself) in view.
      const top = () => grid().getBoundingClientRect().top;
      const shareOf = (card) => { const r = card.getBoundingClientRect(); return Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top); };
      const anchorCard = inView.filter((card) => shareOf(card) >= Math.min(48, card.getBoundingClientRect().height))
        .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)[0];
      const anchorId = anchorCard ? anchorCard.getAttribute("data-asset-id") : null;
      const anchorBefore = anchorCard ? anchorCard.getBoundingClientRect().top - top() : 0;
      grid().style.marginRight = "260px";
      await frames(20);
      const anchorState = () => {
        const card = anchorId ? realCard(anchorId) : null;
        if (!card) return { ok: false, why: "the anchor card is not in the window" };
        const r = card.getBoundingClientRect();
        const offset = r.top - top();
        const visible = Math.min(r.bottom, grid().getBoundingClientRect().bottom) - Math.max(r.top, grid().getBoundingClientRect().top);
        if (anchorBefore >= 0) return { ok: Math.abs(offset - anchorBefore) <= 2, why: "moved " + Math.round(offset - anchorBefore) + "px" };
        return { ok: visible >= Math.min(48, r.height) - 1, why: "only " + Math.round(visible) + "px of it in view" };
      };
      // The width observer lands the anchor over a few frames (more under a throttled CPU).
      try { await waitFor(() => anchorState().ok, scene + ": the anchor card is back in place", 5000); } catch (error) { /* judged below */ }
      const landed = anchorState();
      result.rebindWidth = { anchorBefore: Math.round(anchorBefore), ok: landed.ok, why: landed.why };
      if (!anchorId) note(scene, "no card in view to anchor");
      else if (!landed.ok) note(scene, "the card the layout anchors on did not hold its place when the grid got narrower (" + landed.why + ")");
      grid().style.marginRight = "";
      await frames(10);
    }

    return result;
  })();
}

// Runs first, in its own window on the untouched library. The reader sits at
// the end of the loaded list; the page that arrives must leave the view where
// it is. Above the windowing threshold the cards for a changed list are drawn
// one render after the list, and for that one render the scroller once stood
// one screen high: the browser clamped scrollTop to 0 and the reader was back
// at the top of the library after every page.
function appendScenes(config) {
  return (async () => {
    const frames = async (count = 3) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve)); };
    const grid = () => document.querySelector(".asset-grid");
    const loaded = () => Number(grid()?.getAttribute("data-loaded-assets") || 0);
    const problems = [];
    const steps = [];
    const scene = "paging/keeps-place";
    // The reply for a page is held until the reader's place has been read. A
    // fixed 700ms delay raced the frames before the read: on the Windows
    // runner every page landed first. frameMs records how long the frames took.
    let gate = null;
    const holdPages = () => {
      let release = () => {};
      const promise = new Promise((resolve) => { release = resolve; });
      gate = { promise, release, held: 0 };
      return gate;
    };
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (gate && /\/api\/assets\?/.test(url) && url.includes("cursor=")) {
        gate.held += 1;
        return gate.promise.then(() => realFetch(input, init));
      }
      return realFetch(input, init);
    };
    await waitFor(() => document.querySelector(".app") && loaded() >= 100, "the first page");
    for (let i = 0; i < 12 && loaded() < config.total; i += 1) {
      const from = loaded();
      const g = grid();
      const held = holdPages();
      g.scrollTop = g.scrollHeight;
      const framesStart = performance.now();
      await frames(6);
      const frameMs = Math.round(performance.now() - framesStart);
      await waitFor(() => held.held > 0 || loaded() > from, scene + ": the page after " + from + " cards was requested", 15000);
      const at = Math.round(g.scrollTop);
      // The place must have been read while the page was still on its way.
      const readBeforePage = loaded() === from;
      // Every frame until the page has settled: a jump that is put right again
      // a few frames later still shows up as the lowest place seen.
      let lowest = at;
      // A failing step reports how it moved: every write to the scroller's
      // place, every layout read of it (the app reads place, extent and height
      // inside its commit, so a transient layout shows up there), every scroll
      // event and every frame from the read until the page has settled.
      const t0 = performance.now();
      const stamp = () => Math.round(performance.now() - t0);
      const nativeTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      const nativeExtent = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
      const nativeHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
      const trace = { dpr: window.devicePixelRatio, width: g.clientWidth, height: g.clientHeight, extentAtRead: g.scrollHeight, writes: [], reads: [], scrolls: [], frames: [] };
      const sample = (via) => {
        if (trace.reads.length >= 60) return;
        const top = Math.round(nativeTop.get.call(g));
        const extent = nativeExtent.get.call(g);
        const height = nativeHeight.get.call(g);
        const last = trace.reads[trace.reads.length - 1];
        if (last && last.top === top && last.extent === extent && last.height === height) { last.n += 1; return; }
        trace.reads.push({ t: stamp(), via, top, extent, height, n: 1, loaded: loaded(), cards: g.querySelectorAll(".asset-card").length, spacer: Boolean(g.querySelector(".gallery-window-spacer")) });
      };
      Object.defineProperty(g, "scrollTop", {
        configurable: true,
        get() { sample("top"); return nativeTop.get.call(this); },
        set(value) {
          if (trace.writes.length < 40) trace.writes.push({ t: stamp(), to: Math.round(value), from: Math.round(nativeTop.get.call(this)), loaded: loaded() });
          nativeTop.set.call(this, value);
        },
      });
      Object.defineProperty(g, "scrollHeight", { configurable: true, get() { sample("extent"); return nativeExtent.get.call(this); } });
      // Calls that move a scroller without its scrollTop setter.
      trace.calls = [];
      const describe = (node) => node === g ? "grid" : (node && node.getAttribute && (node.getAttribute("data-asset-id") || node.className || node.tagName)) || String(node);
      const hooked = [[Element.prototype, "scrollIntoView"], [Element.prototype, "scrollTo"], [Element.prototype, "scrollBy"], [HTMLElement.prototype, "focus"]];
      const originals = hooked.map(([owner, name]) => owner[name]);
      hooked.forEach(([owner, name], index) => {
        const original = originals[index];
        owner[name] = function (...args) {
          if (trace.calls.length < 40) trace.calls.push({ t: stamp(), name, on: String(describe(this)).slice(0, 60), args: JSON.stringify(args).slice(0, 80), top: Math.round(nativeTop.get.call(g)) });
          return original.apply(this, args);
        };
      });
      Object.defineProperty(g, "clientHeight", { configurable: true, get() { sample("height"); return nativeHeight.get.call(this); } });
      const traceScroll = () => {
        if (trace.scrolls.length < 40) trace.scrolls.push({ t: stamp(), top: Math.round(nativeTop.get.call(g)), extent: nativeExtent.get.call(g), height: nativeHeight.get.call(g), loaded: loaded() });
      };
      g.addEventListener("scroll", traceScroll, { passive: true });
      let watching = true;
      const watch = () => {
        if (!watching) return;
        const top = Math.round(grid()?.scrollTop ?? 0);
        lowest = Math.min(lowest, top);
        if (trace.frames.length < 40) trace.frames.push({ t: stamp(), top, extent: grid()?.scrollHeight ?? 0, height: grid()?.clientHeight ?? 0, loaded: loaded(), cards: document.querySelectorAll(".asset-card").length });
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
      gate = null;
      held.release();
      await waitFor(() => loaded() > from, scene + ": the page after " + from + " cards", 15000);
      await frames(8);
      watching = false;
      g.removeEventListener("scroll", traceScroll);
      delete g.scrollTop;
      delete g.scrollHeight;
      delete g.clientHeight;
      hooked.forEach(([owner, name], index) => { owner[name] = originals[index]; });
      const after = Math.round(grid().scrollTop);
      const box = grid().getBoundingClientRect();
      const cardsInView = Array.from(document.querySelectorAll(".asset-card")).filter((card) => {
        const rect = card.getBoundingClientRect();
        return rect.bottom > box.top && rect.top < box.bottom;
      }).length;
      const step = { from, to: loaded(), at, after, lowest, cardsInView, frameMs };
      steps.push(step);
      const before = problems.length;
      if (!readBeforePage) problems.push("[" + scene + "] the page after " + from + " cards arrived before the place was read, the step proves nothing");
      else if (at < g.clientHeight) problems.push("[" + scene + "] with " + from + " cards the view was not scrolled down (" + at + "), the step proves nothing");
      else if (Math.abs(after - at) > 2) problems.push("[" + scene + "] the page after " + from + " cards moved the view from " + at + " to " + after);
      else if (lowest < at - 2) problems.push("[" + scene + "] the page after " + from + " cards moved the view from " + at + " to " + lowest + " for a moment");
      else if (cardsInView < 1) problems.push("[" + scene + "] after the page following " + from + " cards the view shows no card");
      if (problems.length > before) step.trace = trace;
    }
    if (loaded() < config.total) problems.push("[" + scene + "] only " + loaded() + " of " + config.total + " cards loaded");
    if (!steps.some((step) => step.from <= 320 && step.to > 320)) problems.push("[" + scene + "] no page crossed the windowing threshold");
    if (!steps.some((step) => step.from > 320)) problems.push("[" + scene + "] no page arrived with windowing already on");
    return { problems, steps };
  })();
}

// Runs in a second driver window on the same library, with 241 pictures in the
// trash (page size 100): the viewer there pages at 100 and at 200.
function trashScenes(config) {
  return (async () => {
    const frames = async (count = 3) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve)); };
    const loaded = () => Number((document.querySelector(".asset-grid") || document.querySelector(".viewer-title"))?.getAttribute("data-loaded-assets") || 0);
    const realCards = () => Array.from(document.querySelectorAll(".asset-card:not(.asset-card-virtual-placeholder)"));
    const title = () => document.querySelector(".viewer-title span")?.textContent?.trim() || "";
    const titleIndex = () => parseInt(title().split("/")[0], 10) || 0;
    const titleTotal = () => parseInt((title().split("/")[1] || "").trim(), 10) || 0;
    const key = (init) => window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    const problems = [];
    const result = { problems };
    const note = (scene, message) => problems.push("[" + scene + "] " + message);
    const navButton = (label) => {
      const button = Array.from(document.querySelectorAll("nav button"))
        .find((candidate) => Array.from(candidate.querySelectorAll(":scope > span")).some((span) => span.textContent.trim() === label));
      if (!button) throw new Error("nav button not found: " + label);
      return button;
    };
    window.__pageDelay = 0;
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (window.__pageDelay > 0 && /\/api\/assets\?/.test(url) && url.includes("cursor=")) {
        const delay = window.__pageDelay;
        return new Promise((resolve) => setTimeout(resolve, delay)).then(() => realFetch(input, init));
      }
      return realFetch(input, init);
    };
    try { localStorage.setItem("gravityport.skip-trash-confirm", "0"); } catch (error) { /* session-only */ }

    await waitFor(() => document.querySelector(".app") && document.querySelector(".asset-grid"), "the grid");
    navButton("回收站").click();
    await waitFor(() => navButton("回收站").getAttribute("aria-current") === "page" && document.querySelector(".asset-grid")?.getAttribute("data-loaded-assets") === "100" && realCards().length >= 100, "the trash's first page");
    await frames(6);
    const openCard = async (index, label) => {
      const card = realCards()[index];
      if (!card) throw new Error(label + ": no card at " + index);
      card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await waitFor(() => document.querySelector("img.viewer-image") && titleIndex() === index + 1, label + ": viewer opens on " + (index + 1));
    };
    const closeViewer = async (label) => {
      key({ key: "Escape" });
      await waitFor(() => !document.querySelector(".image-viewer"), label + ": viewer closes");
    };

    // ---- permanent delete confirmation open on the picture on screen ----
    {
      const scene = "late-page/permanent-delete";
      await openCard(99, scene);
      // The trash counts its whole view too.
      result.positionTotal = { title: title(), loaded: loaded() };
      if (loaded() >= config.expected) note(scene, "the whole trash is loaded already (" + loaded() + "), so the count proves nothing");
      if (titleTotal() !== config.expected) note(scene, "with " + loaded() + " of " + config.expected + " cards loaded the viewer shows " + title() + ", want 100 / " + config.expected);
      await waitFor(() => document.querySelector(".image-viewer img.viewer-image") && getComputedStyle(document.querySelector(".image-viewer img.viewer-image")).visibility !== "hidden", scene + ": the picture is on screen");
      window.__pageDelay = 2500;
      key({ key: "ArrowRight" });
      await sleep(150);
      const stage = document.querySelector(".viewer-stage");
      stage.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 600, clientY: 400 }));
      await waitFor(() => Array.from(document.querySelectorAll(".context-menu button")).some((item) => item.textContent.trim() === "永久删除"), scene + ": the viewer menu");
      Array.from(document.querySelectorAll(".context-menu button")).find((item) => item.textContent.trim() === "永久删除").click();
      await waitFor(() => document.querySelector('[role="alertdialog"]'), scene + ": the confirmation opens");
      window.__pageDelay = 0;
      await waitFor(() => loaded() >= 200, scene + ": the late page merged", 15000);
      await frames(8);
      result.permanent = title();
      if (titleIndex() !== 100) note(scene, "with the permanent-delete confirmation open the viewer moved to " + title() + ", want 100 / N");
      if (!document.querySelector('[role="alertdialog"]')) note(scene, "the confirmation closed by itself");
      key({ key: "Escape" });
      await waitFor(() => !document.querySelector('[role="alertdialog"]'), scene + ": the confirmation is dismissed");
      await closeViewer(scene);
    }

    // ---- two presses of "next" past the end of the loaded list ----
    {
      const scene = "late-page/double-press";
      await waitFor(() => realCards().length >= 200, scene + ": 200 cards in the grid");
      await openCard(199, scene);
      await waitFor(() => document.querySelector(".image-viewer img.viewer-image") && getComputedStyle(document.querySelector(".image-viewer img.viewer-image")).visibility !== "hidden", scene + ": the picture is on screen");
      window.__pageDelay = 2500;
      key({ key: "ArrowRight" });
      await sleep(150);
      key({ key: "ArrowRight" });
      window.__pageDelay = 0;
      await waitFor(() => loaded() >= config.expected, scene + ": the late page merged", 15000);
      await frames(8);
      result.doublePress = title();
      if (titleIndex() !== 201) note(scene, "after two presses past the end the viewer shows " + title() + ", want 201 / N (the first card of the new page)");
      await closeViewer(scene);
    }

    return result;
  })();
}
