// A view switch that has not returned leaves the previous view's cards on
// screen. A wait that ends within a beat shows nothing; one that goes on dims
// the cards and floats "正在加载…" over them, after 350 ms. Once up, the
// indicator stays for at least 300 ms, also when the new view arrives sooner,
// so it never blinks for a few frames; the new cards take the pointer from the
// moment they land, and the line (pointer-events: none by then) fades away.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "view-pending-minimum";
export const description = "a switch answered within 80 ms shows no indicator -> a switch held past 350 ms dims the cards and shows the line, never before 350 ms -> the list is released as soon as the indicator is up: the cards are live at once, the indicator never leaves before they land and, when they land within its 300 ms minimum, is still up then; it stays up for at least 300 ms in all, then fades and leaves the tree";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const ids = [];
    for (const [key, color] of [["a", [74, 127, 181]], ["b", [186, 94, 60]], ["c", [58, 138, 87]]]) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`view-pending-${key}.png`, color), prompt: `view pending ${key}`,
      });
      ids.push(created.asset.id);
    }
    await ctx.api(server.origin, "POST", "/api/assets/batch", { action: "favorite", projectId: "default", assetIds: [ids[0]], favorite: true });
    const result = await ctx.runInPage(server, pageSource({ ids }), { windowSize: [1440, 940] });
    if (result?.ok !== true) throw new Error(`view-pending-minimum: ${JSON.stringify(result)}`);
    return result;
  } finally {
    await server.stop();
  }
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
${PAGE_WAIT_SOURCE}
    const grid = () => document.querySelector('.asset-grid');
    const chipShown = () => Boolean(document.querySelector('.gallery-view-status[data-shown="true"]'));
    const dimmed = () => Boolean(document.querySelector('.asset-grid.view-pending'));
    const navButton = (label) => Array.from(document.querySelectorAll('.main-nav button'))
      .find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label)) || null;
    const current = () => document.querySelector('.nav-row[aria-current="page"]')?.getAttribute('aria-label') || '';
    const cardIds = () => Array.from(document.querySelectorAll('.asset-card[data-asset-id]:not(.asset-card-virtual-placeholder)')).map((card) => card.getAttribute('data-asset-id'));
    // Every change of the indicator, stamped inside the mutation callback.
    const timeline = [];
    let lastKey = '';
    const observer = new MutationObserver(() => {
      const state = { shown: chipShown(), dimmed: dimmed(), inert: Boolean(grid()?.inert), mounted: Boolean(document.querySelector('.gallery-view-status')) };
      const key = JSON.stringify(state);
      if (key !== lastKey) { lastKey = key; timeline.push({ t: performance.now(), ...state, view: grid()?.dataset.viewState || '' }); }
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'data-shown', 'inert', 'data-view-state'] });
    const firstAfter = (from, test) => timeline.find((entry) => entry.t >= from && test(entry)) || null;

    // The next list request of a view is delayed (a number of ms) or held
    // until released (null).
    const rawFetch = window.fetch.bind(window);
    let plan = null;
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input.url || '');
      const isList = /\\/api\\/assets\\?/.test(url) && !/fields=selection/.test(url) && (!init?.method || init.method === 'GET');
      if (plan && isList) {
        const mine = plan;
        plan = null;
        mine.asked = performance.now();
        if (mine.gate) await mine.gate; else await sleep(mine.delayMs);
      }
      return rawFetch(input, init);
    };
    const checks = {};
    const notes = {};

    await waitFor(() => document.querySelector('.app') && config.ids.every((id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]')), 'the three seeded cards');
    await sleep(500); /* e2e-sleep: let the first screen's own requests finish */

    // 1) A switch answered within 80 ms: no indicator at all.
    plan = { delayMs: 80 };
    const quickAt = performance.now();
    navButton('收藏').click();
    await waitFor(() => current() === '收藏' && cardIds().length === 1 && grid()?.dataset.viewState === 'live', 'the quick view lands');
    await sleep(700); /* e2e-sleep: the indicator would have come up by now if it were going to */
    checks.quickSwitchShowedNothing = !timeline.some((entry) => entry.t >= quickAt && (entry.shown || entry.dimmed));
    notes.quickTimeline = timeline.filter((entry) => entry.t >= quickAt).length;

    // 2) A held switch: the indicator comes up at 350 ms, not before.
    const held = { gate: null, release: null };
    held.gate = new Promise((resolve) => { held.release = resolve; });
    plan = { gate: held.gate };
    const clickedAt = performance.now();
    navButton('待整理').click();
    await waitFor(() => plan === null, 'the list request of the second view goes out');
    const up = await waitFor(() => firstAfter(clickedAt, (entry) => entry.shown && entry.dimmed), 'the indicator comes up');
    notes.upAfterMs = Math.round(up.t - clickedAt);
    checks.indicatorWaitsForThreshold = up.t - clickedAt >= 340;
    checks.cardsInertWhileWaiting = up.inert === true;

    // 3) The list is released as soon as the indicator is up. Within the
    // 300 ms minimum the cards go live under a still-shown indicator. A slow
    // runner can land later (CI once took 354 ms from the indicator to the
    // landing); the indicator then rightly goes with the landing, so the
    // "still up" case only applies to a landing within the minimum. Either
    // way the indicator must not leave before the cards land.
    const releasedAt = performance.now();
    held.release();
    const live = await waitFor(() => firstAfter(releasedAt, (entry) => entry.view === 'live' || entry.inert === false), 'the new view lands');
    checks.newCardsLiveAtOnce = live.inert === false;
    notes.landedAfterUpMs = Math.round(live.t - up.t);
    notes.landedWithinMinimum = live.t - up.t < 280;
    checks.indicatorStillUpWhenTheViewLands = notes.landedWithinMinimum ? live.shown === true && live.dimmed === true : true;
    checks.indicatorHeldUntilTheViewLands = !timeline.some((entry) => entry.t >= up.t && entry.t < live.t && (!entry.shown || !entry.dimmed));
    await waitFor(() => cardIds().length >= 1 && grid()?.dataset.viewState === 'live', 'the cards of the new view are in');
    const chip = document.querySelector('.gallery-view-status .empty-state');
    checks.lineLetsThePointerThrough = !chip || getComputedStyle(chip).pointerEvents === 'none';

    // 4) It leaves no sooner than 300 ms after it came up, then goes away.
    const gone = await waitFor(() => firstAfter(up.t + 1, (entry) => !entry.shown && !entry.dimmed), 'the indicator fades');
    notes.shownForMs = Math.round(gone.t - up.t);
    checks.shownForAtLeastTheMinimum = gone.t - up.t >= 280;
    await waitFor(() => !document.querySelector('.gallery-view-status') && !dimmed(), 'the indicator is out of the tree');
    checks.cardsOfTheNewViewStay = cardIds().length >= 1;
    observer.disconnect();

    const failed = Object.entries(checks).filter(([, ok]) => ok !== true).map(([key]) => key);
    return { ok: failed.length === 0, failed, checks, notes };
  })()`;
}
