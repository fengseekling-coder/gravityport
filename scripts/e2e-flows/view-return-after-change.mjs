// GravityPort React UI flow: coming back to a kept view after the library
// changed in the meantime. The kept list is shown at once (no page re-fetch,
// no dimmed "正在加载…" state) and the journal since the departure revision is
// replayed into it: a trashed card leaves, a favorited card shows its heart,
// a new asset appears at the top, and the scroll position holds.
export const name = "view-return-after-change";
export const description =
  "260 cards, scrolled to 200+ loaded -> 收藏 -> library changes behind the page (favorite, trash, create) -> back to 所有素材 shows no page request / no pending state, folds the changes in and keeps the scroll anchor";

import { pageWaitSource } from "./_shared.mjs";

const PLAIN_TOTAL = 260;

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const fixturePath = await ctx.makePng("view-return.png", [88, 140, 190], { width: 32, height: 24 });
    const ids = [];
    const workers = 6;
    for (let created = 0; created < PLAIN_TOTAL; created += workers) {
      const batch = Math.min(workers, PLAIN_TOTAL - created);
      const made = await Promise.all(Array.from({ length: batch }, () =>
        ctx.api(server.origin, "POST", "/api/assets/create", {
          projectId: "default", imagePath: fixturePath, prompt: "view return plain",
        })));
      ids.push(...made.map(entry => entry.asset.id));
    }
    // Two oldest cards (far past the loaded window) are favorites already, so
    // the 收藏 view is not empty and loads to a settled, countable state.
    await ctx.api(server.origin, "POST", "/api/assets/batch", {
      action: "favorite", projectId: "default", assetIds: ids.slice(0, 2), favorite: true,
    });
    // Cards render as 1:1 placeholders until the import backfill fills real
    // dimensions; wait for it so the layout does not shift mid-measure. The
    // thumbnails come from the same queue and journal changes of their own.
    const allDerivativesSettled = async () => {
      let cursor = "";
      let count = 0;
      do {
        const data = await ctx.api(server.origin, "GET",
          `/api/assets?project=default&view=gallery&limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        for (const asset of data.assets || []) {
          const fields = asset.business_fields || {};
          if (!(Number(fields.width) > 0 && Number(fields.height) > 0) || !asset.thumbnail_ready) return false;
          count += 1;
        }
        cursor = data.page?.nextCursor || "";
      } while (cursor);
      return count >= PLAIN_TOTAL;
    };
    for (let i = 0; i < 120 && !(await allDerivativesSettled()); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 500)); /* e2e-sleep: polling the server-side dimension backfill, no page event to wait on */
    }
    if (!(await allDerivativesSettled())) throw new Error("import derivative backfill never settled");

    const result = await ctx.runInPage(server, pageSource({ fixturePath }), { windowSize: [1440, 940] });
    if (result?.failed) throw new Error(`view return failed: ${JSON.stringify(result)}`);
    return result;
  } finally {
    await server.stop();
  }
}

function pageSource({ fixturePath }) {
  return `(async () => {
    const FIXTURE = ${JSON.stringify(fixturePath)};
    ${pageWaitSource(60000)}
    const twoFrames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const grid = () => document.querySelector('.asset-grid');
    const loaded = () => Number(grid()?.getAttribute('data-loaded-assets') || 0);
    const realCards = () => Array.from(document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)'));
    const realCard = (id) => document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="' + id + '"]');
    const busy = () => Boolean(document.querySelector(".empty-state[role='status']"));
    const state = () => JSON.stringify({ loaded: loaded(), cards: realCards().length, top: Math.round(grid()?.scrollTop || 0), busy: busy() });
    const navButton = (label) => {
      const button = Array.from(document.querySelectorAll('nav button'))
        .find((candidate) => Array.from(candidate.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label));
      if (!button) throw new Error('nav button not found: ' + label);
      return button;
    };
    async function settle(label) {
      let last = -1, stable = 0;
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const count = loaded();
        if (!busy() && count > 0 && count === last) {
          stable += 1;
          if (stable >= 3) { await twoFrames(); return count; }
        } else stable = 0;
        last = count;
        await sleep(120);
      }
      throw new Error('Timed out settling ' + label + ' | ' + state());
    }
    function measure() {
      const g = grid();
      const gTop = g.getBoundingClientRect().top;
      let best = null, bestTop = Infinity;
      for (const el of realCards()) {
        const r = el.getBoundingClientRect();
        if (r.bottom <= gTop + 1) continue;
        const top = r.top - gTop;
        if (top < bestTop) { bestTop = top; best = el; }
      }
      return {
        scrollTop: Math.round(g.scrollTop),
        loaded: loaded(),
        anchorId: best ? best.getAttribute('data-asset-id') : null,
        anchorOffset: best ? Math.round((best.getBoundingClientRect().top - gTop) * 100) / 100 : null,
      };
    }
    // The page-side stand-in for "another process changed the library": plain
    // same-origin fetches (session cookie), not the app's own request layer.
    const call = async (method, path, body) => {
      const response = await fetch(path, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(method + ' ' + path + ' -> ' + response.status + ': ' + text.slice(0, 200));
      return text ? JSON.parse(text) : null;
    };
    const revision = async () => Number(String((await call('GET', '/api/library-revision?project=default')).revision).split(':')[0]);

    await waitFor(() => realCards().length > 20, 'root gallery rendered');
    // Scroll until at least 200 cards are loaded.
    const loadDeadline = Date.now() + 60000;
    while (loaded() < 200 && Date.now() < loadDeadline) {
      grid().scrollTop = grid().scrollHeight;
      await sleep(250);
    }
    if (loaded() < 200) throw new Error('never loaded 200 cards | ' + state());
    await settle('all loaded');
    // Rest in the middle of the loaded window.
    const target = Math.round((grid().scrollHeight - grid().clientHeight) * 0.4);
    const scrollDeadline = Date.now() + 30000;
    while (Date.now() < scrollDeadline) {
      grid().scrollTop = target;
      await sleep(200);
      if (Math.abs(grid().scrollTop - target) <= 2) break;
    }
    await settle('mid scroll');
    // A view left while a change is still being merged is not kept as it is:
    // the app reads its pages again on return, by design. This flow is about
    // the kept view, so leave only once the library has gone quiet and the app
    // has taken in all of it. Nothing below awaits before the click away.
    const syncIdle = () => {
      const stats = window.__mosaLibrarySync.stats();
      return !stats.inFlight && !stats.settleWaiting && !stats.pendingRerun && !stats.pendingAfterPause && !stats.paused;
    };
    let quietRevision = null, quietSince = 0;
    await waitFor(async () => {
      const current = await revision();
      const synced = syncIdle() && window.__mosaLibrarySync.baseline() === current;
      if (!synced || current !== quietRevision) {
        quietRevision = synced ? current : null;
        quietSince = Date.now();
        return false;
      }
      return Date.now() - quietSince >= 1500;
    }, 'library quiet and synced before leaving', 90000);
    const before = measure();
    if (!(before.scrollTop > 500) || !before.anchorId) throw new Error('not scrolled into the middle: ' + JSON.stringify(before));
    // Two cards below the viewport (mounted: the gallery mounts everything
    // under the windowing threshold) become the favorite and the trashed one.
    const gBottom = grid().getBoundingClientRect().bottom;
    const below = realCards().filter((card) => card.getBoundingClientRect().top > gBottom + 300);
    if (below.length < 4) throw new Error('not enough mounted cards below the viewport: ' + below.length);
    const favoriteId = below[1].getAttribute('data-asset-id');
    const trashId = below[3].getAttribute('data-asset-id');
    if (realCard(favoriteId).querySelector('.favorite-mark')) throw new Error('favorite target already favorite');

    // Away to 收藏 and settled there.
    navButton('收藏').click();
    await waitFor(() => !busy() && loaded() > 0 && loaded() <= 2 && !realCard(favoriteId), 'favorite view loaded');
    await settle('收藏 view');

    // The library moves on behind the app.
    const rev0 = await revision();
    await call('POST', '/api/assets/batch', { action: 'favorite', projectId: 'default', assetIds: [favoriteId], favorite: true });
    await call('POST', '/api/assets/batch', { action: 'trash', projectId: 'default', assetIds: [trashId] });
    const created = await call('POST', '/api/assets/create', { projectId: 'default', imagePath: FIXTURE, prompt: 'view return new' });
    const newId = created.asset.id;
    const rev1 = await revision();
    if (!(rev1 > rev0)) throw new Error('library revision did not advance: ' + rev0 + ' -> ' + rev1);
    // The away view syncs live meanwhile: once the new favorite lands in 收藏,
    // the app has moved past the revision 所有素材 was left at.
    await waitFor(() => realCard(favoriteId), '收藏 picks up the new favorite live');

    // Come back, watching from the click on.
    const pageRequests = [];
    const otherRequests = [];
    const fetchBefore = window.fetch;
    window.fetch = (...args) => {
      const url = String(args[0] instanceof Request ? args[0].url : args[0]);
      if (/\\/api\\/assets\\?/.test(url)) pageRequests.push(url);
      else if (/\\/api\\/(gallery-rows|library-changes)/.test(url)) otherRequests.push(url.replace(/\\?.*/, ''));
      return fetchBefore(...args);
    };
    let pendingSeen = 0, statusSeen = 0;
    const probe = () => {
      if (document.querySelector('.asset-grid.view-pending')) pendingSeen += 1;
      if (document.querySelector('.gallery-view-status[data-shown="true"]')) statusSeen += 1;
    };
    const observer = new MutationObserver(probe);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    let polling = true;
    (async () => { while (polling) { probe(); await new Promise((resolve) => requestAnimationFrame(resolve)); } })();
    const t0 = performance.now();
    navButton('所有素材').click();
    let folded;
    try {
      folded = await waitFor(() => realCard(newId) && !realCard(trashId) && realCard(favoriteId)?.querySelector('.favorite-mark'),
        'changes folded into the returned list', 15000);
      await settle('returned');
      await sleep(600); /* e2e-sleep: a negative check (no page request, no pending state) needs a window after the fold for a late reload to show up in */
    } finally {
      polling = false;
      observer.disconnect();
      window.fetch = fetchBefore;
    }
    const foldMs = Math.round(performance.now() - t0);
    const after = measure();

    const problems = [];
    // a. no whole-page request
    const galleryPages = pageRequests.filter((url) => /view=gallery/.test(url));
    if (galleryPages.length) problems.push('return re-fetched ' + galleryPages.length + ' gallery page(s): ' + galleryPages[0]);
    // b. never dimmed / never the loading overlay
    if (pendingSeen || statusSeen) problems.push('pending state shown (view-pending x' + pendingSeen + ', status x' + statusSeen + ')');
    // c. changes folded in
    if (!folded) problems.push('changes not folded in');
    if (realCard(trashId)) problems.push('trashed card still listed');
    if (!realCard(favoriteId)?.querySelector('.favorite-mark')) problems.push('favorited card shows no heart');
    if (!realCard(newId)) problems.push('new asset not listed');
    // d. position kept. A change landing in place holds the scrollTop (the
    // reader's place is the offset, as for any live change), so the card under
    // the viewport edge may be the neighbour once the new card sits on top; the
    // old anchor card must still be near the viewport.
    const tolerance = Math.max(2, Math.ceil(after.scrollTop / 3000));
    if (Math.abs(after.scrollTop - before.scrollTop) > tolerance) {
      problems.push('scrollTop moved: ' + JSON.stringify({ before, after, tolerance }));
    }
    const anchorCard = realCard(before.anchorId);
    const gridRect = grid().getBoundingClientRect();
    const anchorTop = anchorCard ? anchorCard.getBoundingClientRect().top - gridRect.top : null;
    if (anchorTop === null || anchorTop < -gridRect.height || anchorTop > gridRect.height) {
      problems.push('anchor card left the neighbourhood of the viewport: ' + JSON.stringify({ before, after, anchorTop }));
    }
    return {
      failed: problems.length > 0, problems, before, after, foldMs,
      pageRequests: pageRequests.length, galleryPages: galleryPages.length, syncRequests: otherRequests,
      pendingSeen, statusSeen, revisions: [rev0, rev1],
    };
  })()`;
}
