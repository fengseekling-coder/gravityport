// The inspector's secondary sections (version family, generation history,
// recipe references) stay off the click path: a selection asks for the
// details of the asset at once, and for the three sections only after it has
// held still for a beat. A selection that changes again inside that beat
// never sends them, and an asset read a moment ago answers from a short-lived
// cache until the library changes. The first member of a stack that is opened
// waits the same beat, and a card menu opened on the asset selected a moment
// ago starts its sections at once and takes the menu's answer from that read.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "inspector-secondary-defer";
export const description = "select A -> detail goes out at once, versions/history only after the delay (the recipes come with the detail row, no /recipes request), no false 暂无生成记录 meanwhile -> B, C, D selected in quick succession: only D asks for its sections -> A selected again answers from the cache without a request -> a change from outside empties the cache and A asks again -> opening a stack reads its first member's sections once, after the app's own pick has waited for the first screen -> a right-click on the card selected a moment ago starts the sections now and the menu opens from that read, without a second history request";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const ids = {};
    // The oldest card is a stack of two: the first screen selects the newest
    // card, so the stack's cover is untouched until the flow opens it.
    const members = [];
    for (const [key, color] of [["s1", [120, 60, 150]], ["s2", [60, 150, 120]]]) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`secondary-defer-${key}.png`, color), prompt: `secondary defer ${key}`,
      });
      members.push(created.asset.id);
    }
    const stack = await ctx.api(server.origin, "POST", "/api/asset-stacks", { projectId: "default", assetIds: members });
    if (!stack?.stack?.id) throw new Error(`inspector-secondary-defer seed: stack ${JSON.stringify(stack)}`);
    // F is the newest card: the first screen selects it by itself and reads its
    // sections once, so it sits in the cache from the start and stays out of
    // the flow. A to E are untouched until the flow selects them.
    for (const [key, color] of [["a", [74, 127, 181]], ["b", [186, 94, 60]], ["c", [58, 138, 87]], ["d", [96, 74, 155]], ["e", [190, 170, 60]], ["f", [60, 170, 190]]]) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`secondary-defer-${key}.png`, color), prompt: `secondary defer ${key}`,
      });
      ids[key] = created.asset.id;
    }
    // A has a generation record: its history section has rows to show, so a
    // false "none" meanwhile is visible as a wrong line, not just a missing one.
    await ctx.api(server.origin, "POST", "/api/generations", {
      projectId: "default",
      output_asset_id: ids.a,
      provider: "e2e-provider",
      model: "e2e-model",
      effective_prompt: "secondary defer generation record",
    });
    // A finished derivative job moves updated_at and pushes a library change,
    // which would empty the cache under the flow: start once all are final.
    for (const id of [...Object.values(ids), ...members]) await waitForThumbnailReady(ctx, server, id);
    const result = await ctx.runInPage(server, pageSource(ids, members), { windowSize: [1440, 940] });
    if (result?.ok !== true) throw new Error(`inspector-secondary-defer: ${JSON.stringify(result)}`);
    return result;
  } finally {
    await server.stop();
  }
}

async function waitForThumbnailReady(ctx, server, id) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`);
    if (detail?.asset?.thumbnail_ready === true) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`inspector-secondary-defer seed: asset ${id} never got a thumbnail`);
}

function pageSource(ids, members) {
  return `(async () => {
    const ids = ${JSON.stringify(ids)};
    const members = ${JSON.stringify(members)};
${PAGE_WAIT_SOURCE}
    // The delay the inspector waits is 200 ms (inspector-secondary.ts); the
    // timer can fire late on a slow machine, never early.
    const MIN_DELAY_MS = 150;
    // The app's own pick waits 500 ms, then an idle slice (inspector-secondary.ts).
    const IMPLICIT_MIN_DELAY_MS = 450;
    const cardFor = (id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
    const log = [];
    let recipeRequests = 0;
    const rawFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.href);
      if ((!init?.method || init.method === 'GET') && /^\\/api\\/assets\\/default\\/[^/]+(\\/(versions|generation-history|recipes))?$/.test(url.pathname)) {
        const parts = url.pathname.split('/');
        const hasSection = ['versions', 'generation-history', 'recipes'].includes(parts[parts.length - 1]);
        if (parts[parts.length - 1] === 'recipes') recipeRequests += 1;
        log.push({ t: performance.now(), id: decodeURIComponent(parts[hasSection ? parts.length - 2 : parts.length - 1]), kind: hasSection ? parts[parts.length - 1] : 'detail' });
      }
      return rawFetch(input, init);
    };
    // The recipes ride on the detail row (the inspector asks /recipes only when
    // the row carries none): the two sections that still have their own
    // requests are the version family and the generation history.
    const secondary = (id) => log.filter((entry) => entry.id === id && (entry.kind === 'versions' || entry.kind === 'generation-history'));
    const detail = (id) => log.filter((entry) => entry.id === id && entry.kind === 'detail');
    const rowsOfHistory = () => document.querySelectorAll('.details .version-list .related').length;
    // A visible "no generation records" line is a statement; hidden, it only
    // holds the place of the answer.
    const saysNone = () => Array.from(document.querySelectorAll('.details .version-list .muted'))
      .some((element) => element.textContent.includes('暂无生成记录') && getComputedStyle(element).visibility !== 'hidden');
    const checks = {};
    const notes = {};

    await waitFor(() => document.querySelector('.app') && Object.values(ids).every((id) => cardFor(id)), 'the six seeded cards');
    await sleep(600); /* e2e-sleep: let the first screen's own requests finish */
    log.length = 0;

    // 1) One selection: the details at once, the sections after the delay.
    const clickedAt = performance.now();
    clickVisible(cardFor(ids.a), 'card A');
    let falseNone = 0;
    let framesOnA = 0;
    let sampling = true;
    // Only frames that already show A count: until the click is rendered the
    // inspector still shows the card selected before, with its own true line.
    const showsA = () => (document.querySelector('.details .asset-title')?.textContent || '').includes('secondary-defer-a');
    const sampler = (async () => {
      while (sampling) {
        if (showsA()) {
          framesOnA += 1;
          if (saysNone()) falseNone += 1;
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    })();
    await waitFor(() => detail(ids.a).length >= 1, 'the detail request of A');
    await waitFor(() => secondary(ids.a).length >= 2, 'the three section requests of A');
    const firstSecondary = Math.min(...secondary(ids.a).map((entry) => entry.t));
    notes.detailToSecondaryMs = Math.round(firstSecondary - detail(ids.a)[0].t);
    notes.clickToSecondaryMs = Math.round(firstSecondary - clickedAt);
    checks.detailBeforeSections = detail(ids.a)[0].t < firstSecondary;
    checks.sectionsWaitForTheDelay = firstSecondary - clickedAt >= MIN_DELAY_MS;
    checks.sectionRequestsOnce = ['versions', 'generation-history'].every((kind) => secondary(ids.a).filter((entry) => entry.kind === kind).length === 1);
    await waitFor(() => rowsOfHistory() >= 1, 'the generation record of A is listed');
    sampling = false;
    await sampler;
    checks.noFalseNoneWhileReading = falseNone === 0;
    notes.falseNoneFrames = falseNone;
    notes.framesOnA = framesOnA;
    // The delay is ~200 ms: the window it covers is a dozen frames or more.
    checks.sampledTheReadingWindow = framesOnA >= 6;
    checks.detailShownWithoutWaiting = Boolean(document.querySelector('.details .asset-title'));

    // 2) Quick succession: B, C, D within a beat. Every selection asks for its
    // details (cheap), only the last one for the sections.
    log.length = 0;
    clickVisible(cardFor(ids.b), 'card B');
    await sleep(30);
    clickVisible(cardFor(ids.c), 'card C');
    await sleep(30);
    clickVisible(cardFor(ids.d), 'card D');
    try {
      await waitFor(() => secondary(ids.d).length >= 2, 'the three section requests of D');
    } catch (error) {
      const seen = log.map((entry) => ({ id: Object.keys(ids).find((key) => ids[key] === entry.id) || entry.id, kind: entry.kind, t: Math.round(entry.t) }));
      throw new Error(String(error.message) + ' | requests=' + JSON.stringify(seen) + ' | title=' + (document.querySelector('.details .asset-title')?.textContent || ''));
    }
    await sleep(400); /* e2e-sleep: nothing more may be sent for B and C after the delay has passed */
    checks.quickSelectionsAskedForDetails = [ids.b, ids.c, ids.d].every((id) => detail(id).length >= 1);
    checks.quickSelectionsSkippedTheSections = secondary(ids.b).length === 0 && secondary(ids.c).length === 0;
    checks.onlyTheLastAskedForTheSections = secondary(ids.d).length === 2;
    await waitFor(() => saysNone(), 'D (no records) says it has none once the history answered');

    // 3) A again, a moment later: its sections come from the cache.
    log.length = 0;
    clickVisible(cardFor(ids.a), 'card A again');
    await waitFor(() => rowsOfHistory() >= 1, 'A lists its record again');
    await sleep(500); /* e2e-sleep: a cache hit sends nothing, also not after the delay */
    checks.cachedSelectionSentNoSection = secondary(ids.a).length === 0;
    checks.cachedSelectionStillReadsDetails = detail(ids.a).length >= 1;
    checks.cachedSelectionKeepsTheRecord = rowsOfHistory() >= 1 && !saysNone();

    // 4) A change from outside empties the cache: A asks again.
    clickVisible(cardFor(ids.d), 'card D');
    await waitFor(() => !document.querySelector('.details .version-list .related'), 'D shows no record rows');
    const token = sessionStorage.getItem('mosa.client-token') || sessionStorage.getItem('mosa-client-token') || '';
    const baselineBefore = window.__mosaLibrarySync.baseline();
    const patched = await rawFetch('/api/assets/default/' + encodeURIComponent(ids.a), {
      method: 'PATCH',
      headers: { 'x-mosa-client-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ addTags: ['secondary-defer'] }),
    });
    if (!patched.ok) throw new Error('PATCH A -> ' + patched.status);
    await waitFor(() => window.__mosaLibrarySync.baseline() !== baselineBefore, 'the live sync takes in the change from outside');
    log.length = 0;
    clickVisible(cardFor(ids.a), 'card A after the change');
    await waitFor(() => secondary(ids.a).length >= 2, 'A asks for its sections again after a change from outside');
    checks.changeEmptiesTheCache = secondary(ids.a).length === 2;

    // 5) A right-click on the card that was selected a moment ago: the sections
    // start now instead of after the beat, the menu opens from that read (the
    // same cap as any version-tree probe), and no second history request goes
    // out for the menu.
    log.length = 0;
    clickVisible(cardFor(ids.e), 'card E');
    await waitFor(() => detail(ids.e).length >= 1, 'the detail read of E');
    const menuAskedAt = performance.now();
    cardFor(ids.e).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 400 }));
    await waitFor(() => document.querySelector('.context-menu'), 'the card menu of E opens');
    notes.menuOpenMs = Math.round(performance.now() - menuAskedAt);
    checks.menuOpensWithinTheProbeCap = performance.now() - menuAskedAt < 400;
    await waitFor(() => secondary(ids.e).length >= 2, 'the menu started the three sections of E');
    notes.menuToSectionsMs = Math.round(Math.min(...secondary(ids.e).map((entry) => entry.t)) - menuAskedAt);
    checks.menuStartsTheSectionsNow = Math.min(...secondary(ids.e).map((entry) => entry.t)) - menuAskedAt < MIN_DELAY_MS;
    checks.menuStillOpenAndSingle = document.querySelectorAll('.context-menu').length === 1;
    checks.menuAddsNoHistoryRead = secondary(ids.e).filter((entry) => entry.kind === 'generation-history').length === 1;

    // 6) Opening a stack (the last step: the view stays inside the stack): the sections of the member that gets selected are
    // read after the beat that follows its latest detail read, once each.
    const stackCard = Array.from(document.querySelectorAll('.asset-card[data-asset-id]')).find((card) => card.querySelector('.stack-mark'));
    log.length = 0;
    const coverId = stackCard.dataset.assetId;
    clickVisible(stackCard, 'the stack card');
    // The second click of a double-click comes while the first one's beat is
    // still running: the cover's own read is under way.
    await waitFor(() => detail(coverId).length >= 1, 'the detail read of the stack cover');
    stackCard.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    await waitFor(() => members.some((id) => secondary(id).length >= 2), 'a member of the opened stack asks for its sections');
    await sleep(400); /* e2e-sleep: nothing more may follow the three requests */
    const asked = members.find((id) => secondary(id).length >= 2);
    const lastDetail = Math.max(...detail(asked).map((entry) => entry.t));
    const firstSection = Math.min(...secondary(asked).map((entry) => entry.t));
    notes.openedStackDetailToSectionsMs = Math.round(firstSection - lastDetail);
    checks.openedStackMemberWaitsTheBeat = firstSection - lastDetail >= MIN_DELAY_MS;
    // The member is the app's own pick, not a click: it waits for the first
    // screen to settle (inspector-secondary.ts: 500 ms quiet, then idle).
    notes.openedStackSelectionToSectionsMs = Math.round(firstSection - lastDetail);
    checks.openedStackMemberWaitsForTheFirstScreen = firstSection - lastDetail >= IMPLICIT_MIN_DELAY_MS;
    // The references come with the detail row: no /recipes request anywhere.
    checks.recipesComeWithTheDetail = recipeRequests === 0;
    checks.openedStackMemberReadOnce = ['versions', 'generation-history'].every((kind) => secondary(asked).filter((entry) => entry.kind === kind).length === 1);

    const failed = Object.entries(checks).filter(([, ok]) => ok !== true).map(([key]) => key);
    return { ok: failed.length === 0, failed, checks, notes };
  })()`;
}
