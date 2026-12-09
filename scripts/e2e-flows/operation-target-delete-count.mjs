// GravityPort React UI flow: the move-to-trash confirmation belongs to the
// view it was opened in, and it counts exactly what the move will take.
//
// The library holds 103 plain assets and, older than all of them, one stack of
// 3 members. The root view shows 104 cards on two pages, so the stack card is
// NOT among the 100 cards of the first page.
//   1. A search is typed, a card picked and Backspace pressed inside the
//      180 ms before the search lands: the dialog opens for the old list, and
//      when the new list lands it is void (closed), never re-pointed, and the
//      server's Trash stays empty.
//   2. ⌘A selects the whole result across pages and Backspace asks for the
//      trash: the dialog says 106 (103 plain + 3 stack members), not 104 (the
//      cards). Confirming moves exactly that many assets (server truth through
//      ctx.api); the three members went with their stack card.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "operation-target-delete-count";
export const description = "103 plain assets + a 3-member stack beyond the first page -> a dialog opened inside the search debounce window closes when the new list lands -> ⌘A then Backspace counts 106 -> confirming trashes exactly 106 (server truth) -> an emptied stack opens no dialog -> members picked inside a stack view count exactly -> a stack edited under an open dialog trashes exactly what was announced";

const FILLER = 101;
const MEMBERS = 3;

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    // The stack first, so it is the oldest card and falls off the first page.
    const memberIds = [];
    for (let index = 0; index < MEMBERS; index += 1) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`count-member-${index}.png`, [60 + index * 30, 90, 200]),
        prompt: `delete count member ${index}`,
      });
      memberIds.push(created.asset.id);
    }
    await ctx.api(server.origin, "POST", "/api/asset-stacks", {
      projectId: "default", assetIds: memberIds, coverAssetId: memberIds[0],
    });
    const fixture = await ctx.makePng("count-filler.png", [196, 150, 62]);
    let created = 0;
    const workers = 6;
    while (created < FILLER) {
      const batch = Math.min(workers, FILLER - created);
      await Promise.all(Array.from({ length: batch }, () =>
        ctx.api(server.origin, "POST", "/api/assets/create", { projectId: "default", imagePath: fixture, prompt: "delete count filler" })));
      created += batch;
    }
    // The newest two: a named card to pick, and the one card the search keeps.
    const named = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath: await ctx.makePng("count-named.png", [62, 150, 90]), prompt: "delete count named",
    });
    const kept = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath: await ctx.makePng("留下的搜索结果.png", [120, 62, 196]), prompt: "delete count search keeper",
    });
    const config = {
      namedId: named.asset.id,
      keptId: kept.asset.id,
      coverId: memberIds[0],
      cards: FILLER + 2 + 1,
      total: FILLER + 2 + MEMBERS,
    };

    const result = await ctx.runInPage(server, flowSource(config), { windowSize: [1440, 940] });
    const problems = Object.entries(result?.checks || {}).filter(([, ok]) => ok !== true).map(([key]) => key);
    if (problems.length) {
      throw new Error(`operation-target-delete-count page checks failed: ${problems.join(", ")} | ${JSON.stringify(result)}`);
    }

    // ── Server truth ──
    const trashed = (await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => asset.id);
    const live = (await ctx.api(server.origin, "GET", "/api/assets?project=default&limit=250")).assets.map((asset) => asset.id);
    if (trashed.length !== config.total) {
      throw new Error(`the confirmation counted ${result.notes?.claimedCount}, the Trash holds ${trashed.length} (expected ${config.total})`);
    }
    for (const id of memberIds) {
      if (!trashed.includes(id)) throw new Error(`stack member ${id} was not moved with its stack card`);
    }
    if (live.length) throw new Error(`select-all + confirm must leave nothing behind, still live: ${live.length}`);

    // ── Stack cases, on a library seeded after the first run emptied it ──
    const originalTrash = new Set(trashed);
    const seed = async (label, rgb) => (await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath: await ctx.makePng(`stack-case-${label}.png`, rgb), prompt: `stack case ${label}`,
    })).asset.id;
    const seedStack = async (label, count, hue) => {
      const members = [];
      for (let index = 0; index < count; index += 1) members.push(await seed(`${label}-${index}`, [hue, 60 + index * 40, 200 - index * 30]));
      const made = await ctx.api(server.origin, "POST", "/api/asset-stacks", { projectId: "default", assetIds: members, coverAssetId: members[0] });
      if (!made.stack?.id) throw new Error(`stack seed failed: ${JSON.stringify(made)}`);
      return { stackId: made.stack.id, coverId: members[0], members };
    };
    const cases = {
      empty: await seedStack("empty", 2, 40),
      partial: await seedStack("partial", 4, 90),
      changing: await seedStack("changing", 3, 140),
      plainId: await seed("plain", [180, 180, 60]),
      joinerId: await seed("joiner", [60, 180, 180]),
    };
    const stackResult = await ctx.runInPage(server, stackFlowSource(cases), { windowSize: [1440, 940] });
    const stackProblems = Object.entries(stackResult?.checks || {}).filter(([, ok]) => ok !== true).map(([key]) => key);
    if (!stackResult?.checks || stackProblems.length) {
      throw new Error(`operation-target-delete-count stack checks failed: ${stackProblems.join(", ") || "no result"} | ${JSON.stringify(stackResult)}`);
    }
    // Server truth for the stack cases.
    const trashedAfter = (await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => asset.id);
    const newlyTrashed = new Set(trashedAfter.filter((id) => !originalTrash.has(id)));
    const sameSet = (actual, expected) => actual.size === expected.length && expected.every((id) => actual.has(id));
    const truth = (ids) => new Set(ids.filter((id) => newlyTrashed.has(id)));
    const notes2 = stackResult.notes || {};
    if (truth(cases.empty.members).size) throw new Error(`the emptied stack's members were trashed: ${[...truth(cases.empty.members)]}`);
    const partialPicked = [cases.partial.members[0], cases.partial.members[2]];
    if (notes2.partialClaimed !== 2) throw new Error(`the stack view dialog counted ${notes2.partialClaimed}, 2 members were picked`);
    if (!partialPicked.every((id) => newlyTrashed.has(id))) {
      throw new Error(`the picked members were not in the Trash: ${JSON.stringify({ partialPicked, newlyTrashed: [...newlyTrashed] })}`);
    }
    // The root step took the plain card plus whatever the stack still listed.
    const rootExpected = [cases.plainId, cases.partial.members[1], cases.partial.members[3]];
    if (notes2.rootClaimed !== rootExpected.length || !rootExpected.every((id) => newlyTrashed.has(id))) {
      throw new Error(`root selection of a plain card and the shrunken stack counted ${notes2.rootClaimed}, expected ${rootExpected.length} and all of them trashed: ${JSON.stringify({ trashed: [...newlyTrashed] })}`);
    }
    const changingNow = truth([...cases.changing.members, cases.joinerId]);
    const announced = notes2.changingAnnounced;
    if (announced === null || announced === undefined) {
      if (changingNow.size) throw new Error(`the dialog went away but ${changingNow.size} asset(s) were trashed anyway`);
    } else {
      if (changingNow.size !== announced) {
        throw new Error(`the dialog announced ${announced} when confirmed, the Trash received ${changingNow.size}: ${JSON.stringify({ trashed: [...changingNow], members: cases.changing.members, joiner: cases.joinerId })}`);
      }
      if (announced === 3 && !sameSet(changingNow, cases.changing.members)) {
        throw new Error(`the dialog announced the 3 original members, the Trash received other assets: ${JSON.stringify([...changingNow])}`);
      }
    }
    result.stackCases = stackResult;

    // ── Slow member listing: a request that comes back late is void ──
    const slowA = await seedStack("slow", 2, 200);
    const slowPlain = await seed("slow-plain", [200, 120, 40]);
    const slowResult = await ctx.runInPage(server, slowFlowSource({ stackId: slowA.stackId, coverId: slowA.coverId, members: slowA.members, plainId: slowPlain }), { windowSize: [1440, 940] });
    const slowProblems = Object.entries(slowResult?.checks || {}).filter(([, ok]) => ok !== true).map(([key]) => key);
    if (!slowResult?.checks || slowProblems.length) {
      throw new Error(`operation-target-delete-count slow-listing checks failed: ${slowProblems.join(", ") || "no result"} | ${JSON.stringify(slowResult)}`);
    }
    const trashedFinal = (await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => asset.id);
    const slowTrashed = [...slowA.members, slowPlain].filter((id) => trashedFinal.includes(id));
    if (slowTrashed.length) throw new Error(`a late member listing trashed ${slowTrashed.length} asset(s) nobody confirmed`);
    result.slowListing = slowResult;
    return result;
  } finally {
    await server.stop();
  }
}

// Helpers both page runs use.
const PRELUDE = `
    ${PAGE_WAIT_SOURCE}
    const checks = {};
    const notes = {};
    const loadedCount = () => Number(document.querySelector('.asset-grid')?.dataset.loadedAssets || 0);
    const dialog = () => document.querySelector('[role="alertdialog"]');
    const dialogText = () => (dialog()?.textContent || '').replace(/\\s+/g, ' ').trim();
    const press = (key, init) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...(init || {}) }));
    const cardById = (id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
    const clickCard = (card) => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    const buttonNamed = (root, label) => Array.from(root.querySelectorAll('button')).find((button) => button.textContent.trim() === label);
    function setSearch(value) {
      const input = document.querySelector('.search input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // True as soon as the check holds, false when the time ran out. A bound
    // for an event that has to happen, not a pause.
    async function until(check, boundMs) {
      const deadline = Date.now() + boundMs;
      while (Date.now() < deadline) {
        if (check()) return true;
        await sleep(50);
      }
      return Boolean(check());
    }
    async function trashTotal() {
      const response = await fetch('/api/assets?project=default&trash=1&limit=1', {
        headers: { 'x-mosa-client-token': sessionStorage.getItem('mosa.client-token') || '' },
      });
      return (await response.json()).page?.total ?? -1;
    }
`;

function flowSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    ${PRELUDE}
    await waitFor(() => loadedCount() === 100 && cardById(config.namedId) && cardById(config.keptId), 'the first page of 100 cards');
    // The premise: the stack card is on page two.
    checks.stackCardBeyondTheFirstPage = !cardById(config.coverId);

    // ── 1) A dialog opened inside the search debounce window is void when the new list lands ──
    // Picking, typing and Backspace follow each other within a few
    // milliseconds, inside the 180 ms debounce: the dialog opens for the old
    // list. flush() only lets React commit between the steps. The premise is
    // read from the grid itself: the old view is still live (the debounced
    // search has not been applied) when the dialog is read. Elapsed time was
    // a proxy that a slow runner overran (158 ms against a 150 ms bound).
    const flush = async () => { await sleep(0); await sleep(0); };
    // The card is picked first, so only typing and Backspace fall inside the
    // window; the search alone leaves the selection alone until it applies.
    clickCard(cardById(config.namedId));
    await flush();
    const typedAt = Date.now();
    setSearch('留下的搜索结果');
    await flush();
    press('Backspace');
    await flush();
    notes.dialogInsideWindow = dialogText();
    notes.msSinceTyping = Date.now() - typedAt;
    notes.viewStateAtDialog = document.querySelector('.asset-grid')?.getAttribute('data-view-state') || '';
    notes.selectedAfterClick = document.querySelectorAll('.asset-card.asset-selected').length;
    checks.dialogOpenedInsideTheWindow = Boolean(dialog()) && notes.dialogInsideWindow.includes('count-named');
    checks.dialogOpenedBeforeTheSearchApplied = notes.viewStateAtDialog === 'live';
    // The new list lands: the search result is the only card, the old card is gone.
    await waitFor(() => cardById(config.keptId) && !cardById(config.namedId), 'the search result lands');
    checks.dialogVoidWhenTheNewListLands = await until(() => !dialog(), 4000);
    notes.dialogAfterLanding = dialogText();
    if (dialog()) buttonNamed(dialog(), '取消').click();
    await waitFor(() => !dialog(), 'a leftover dialog is cancelled');
    checks.nothingTrashedByTheVoidDialog = (await trashTotal()) === 0;
    setSearch('');
    await waitFor(() => loadedCount() === 100 && cardById(config.namedId), 'the full list is back');

    // ── 2) ⌘A across pages, Backspace: the dialog counts the stack members ──
    press('a', { metaKey: true });
    await waitFor(() => (document.querySelector('.toast')?.textContent || '').trim() === '已选择 ' + config.cards + ' 项',
      'select-all announces all ' + config.cards + ' cards');
    press('Backspace');
    const confirmation = await waitFor(() => dialog(), 'the trash confirmation');
    notes.dialog = dialogText();
    notes.claimedCount = Number((notes.dialog.match(/(\\d+) 个素材/) || [])[1] || 0);
    checks.confirmationCountsEveryAsset = notes.claimedCount === config.total;
    buttonNamed(confirmation, '移到回收站').click();
    await waitFor(() => !dialog(), 'the confirmation closed');
    checks.everyCardLeftTheGrid = await until(() => loadedCount() === 0, 8000);
    return { checks, notes };
  })()
  `;
}

// The stack cases. Library: an emptied-listing stack, a 4-member stack to pick
// members from, a plain card, a 3-member stack that changes under its dialog,
// and one asset that joins it meanwhile.
function stackFlowSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    ${PRELUDE}
    const memberSelector = (id) => '.asset-card[data-asset-id="' + id + '"]';
    const modClick = (card) => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    const selectedCount = () => document.querySelectorAll('.asset-card.asset-selected').length;
    const toastText = () => (document.querySelector('.toast')?.textContent || '').trim();
    const claimed = () => Number((dialogText().match(/(\\d+) 个素材/) || [])[1] || 0);
    const api = async (method, path, body) => {
      const response = await fetch(path, {
        method,
        headers: { 'x-mosa-client-token': sessionStorage.getItem('mosa.client-token') || '', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return response.json();
    };
    await waitFor(() => loadedCount() === 5 && cardById(config.empty.coverId) && cardById(config.changing.coverId), 'five root cards (3 stacks and 2 plain)');
    notes.trashBefore = await trashTotal();

    // ── 3) A stack whose member listing is empty: no dialog, a toast, nothing trashed ──
    const realFetch = window.fetch.bind(window);
    let emptied = 0;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (method === 'GET' && url.includes('/api/asset-stacks/' + config.empty.stackId + '/assets')) {
        emptied += 1;
        return Promise.resolve(new Response(JSON.stringify({ assets: [], page: { nextCursor: null } }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return realFetch(input, init);
    };
    try {
      clickCard(cardById(config.empty.coverId));
      await waitFor(() => cardById(config.empty.coverId).classList.contains('asset-selected'), 'the emptied stack card is selected');
      press('Backspace');
      await waitFor(() => toastText().includes('没有可删除的素材'), 'the nothing-to-delete toast');
    } finally {
      window.fetch = realFetch;
    }
    notes.emptyListingRequests = emptied;
    checks.emptyStackListingWasRead = emptied >= 1;
    checks.emptyStackOpensNoDialog = !dialog();
    checks.emptyStackToastSaysNothingToDelete = toastText().includes('没有可删除的素材');
    // The dialog would open as soon as the request resolved: give the app the
    // frames it needs, then look again.
    await sleep(0); await sleep(0);
    checks.emptyStackStillNoDialog = !dialog();
    checks.emptyStackTrashedNothing = (await trashTotal()) === notes.trashBefore;

    // ── 4) Members picked one by one inside a stack view ──
    cardById(config.partial.coverId).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    await waitFor(() => loadedCount() === config.partial.members.length && document.querySelector(memberSelector(config.partial.members[0])), 'the stack view lists its 4 members');
    clickCard(document.querySelector(memberSelector(config.partial.members[0])));
    await waitFor(() => selectedCount() === 1, 'first member selected');
    modClick(document.querySelector(memberSelector(config.partial.members[2])));
    await waitFor(() => selectedCount() === 2, 'second, non-adjacent member added to the selection');
    press('Backspace');
    await waitFor(() => dialog(), 'the members confirmation');
    notes.partialDialog = dialogText();
    notes.partialClaimed = claimed();
    checks.partialDialogCountsThePickedMembers = notes.partialClaimed === 2;
    buttonNamed(dialog(), '移到回收站').click();
    await waitFor(() => !dialog(), 'the members confirmation closed');
    checks.partialTrashGrewByExactlyThePicked = false;
    for (let attempt = 0; attempt < 80 && !checks.partialTrashGrewByExactlyThePicked; attempt += 1) {
      checks.partialTrashGrewByExactlyThePicked = (await trashTotal()) === notes.trashBefore + 2;
      if (!checks.partialTrashGrewByExactlyThePicked) await sleep(100);
    }
    checks.partialMembersLeftTheView = await until(() => !document.querySelector(memberSelector(config.partial.members[0])) && !document.querySelector(memberSelector(config.partial.members[2])), 8000);
    checks.partialUnpickedMembersStay = Boolean(document.querySelector(memberSelector(config.partial.members[1]))) && Boolean(document.querySelector(memberSelector(config.partial.members[3])));
    // Back in the root: a plain card plus the shrunken stack card.
    document.querySelectorAll('.toolbar-left button')[0].click();
    await waitFor(() => !document.querySelector('.viewer-title') && cardById(config.plainId) && cardById(config.changing.coverId), 'the root again');
    // The shrunken stack's cover is whichever member the server now leads it
    // with: it is the one card that is none of the other four.
    const known = new Set([config.plainId, config.empty.coverId, config.changing.coverId, config.joinerId]);
    const shrunkenCard = await waitFor(() => {
      const others = Array.from(document.querySelectorAll('.asset-card')).filter((card) => !known.has(card.dataset.assetId));
      return others.length === 1 ? others[0] : null;
    }, 'the shrunken stack card');
    notes.shrunkenCover = shrunkenCard.dataset.assetId;
    clickCard(cardById(config.plainId));
    await waitFor(() => selectedCount() === 1, 'plain card selected');
    modClick(shrunkenCard);
    await waitFor(() => selectedCount() === 2, 'the shrunken stack card added');
    press('Backspace');
    await waitFor(() => dialog(), 'the mixed confirmation');
    notes.rootDialog = dialogText();
    notes.rootClaimed = claimed();
    checks.rootDialogCountsPlainPlusRemainingMembers = notes.rootClaimed === 3;
    buttonNamed(dialog(), '移到回收站').click();
    await waitFor(() => !dialog(), 'the mixed confirmation closed');
    checks.rootSelectionLeftTheGrid = await until(() => !cardById(config.plainId) && !cardById(notes.shrunkenCover), 8000);

    // ── 5) The stack changes while its dialog is open ──
    clickCard(cardById(config.changing.coverId));
    await waitFor(() => cardById(config.changing.coverId).classList.contains('asset-selected'), 'the changing stack card is selected');
    press('Backspace');
    await waitFor(() => dialog(), 'the stack confirmation');
    notes.changingOpenedWith = claimed();
    checks.changingDialogOpenedWithTheMembers = notes.changingOpenedWith === config.changing.members.length;
    // Server side, behind the dialog: a new member joins, an old one leaves.
    const joined = await api('POST', '/api/asset-stacks/' + config.changing.stackId + '/assets', { projectId: 'default', assetIds: [config.joinerId] });
    const left = await api('DELETE', '/api/asset-stacks/' + config.changing.stackId + '/assets', { projectId: 'default', assetIds: [config.changing.members[2]] });
    notes.stackEdit = { joined: Boolean(joined && joined.stack), left: JSON.stringify(left).slice(0, 80) };
    checks.stackEditWentThrough = notes.stackEdit.joined;
    // Either the dialog goes away or its text changes, within a bound; a
    // dialog that stays as announced is fine too, and judged by what it trashes.
    const openedText = dialogText();
    notes.dialogChangedOrClosed = await until(() => !dialog() || dialogText() !== openedText, 3000);
    notes.dialogAfterEdit = dialogText();
    if (dialog()) {
      notes.changingAnnounced = claimed();
      buttonNamed(dialog(), '移到回收站').click();
      await waitFor(() => !dialog(), 'the stack confirmation closed');
    } else {
      notes.changingAnnounced = null;
    }
    await sleep(0); await sleep(0);
    checks.noDialogLeftOpen = !dialog();
    return { checks, notes };
  })()
  `;
}

// The member listing of a stack card is slow. The confirmation it would open
// belongs to the request, the view and the selection it was asked in: when the
// answer comes back after a view switch, a newer delete request or the
// dialog's own cancel, it opens nothing and rewrites nothing.
function slowFlowSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    ${PRELUDE}
    const toastText = () => (document.querySelector('.toast')?.textContent || '').trim();
    const claimed = () => Number((dialogText().match(/(\\d+) 个素材/) || [])[1] || 0);
    const navButton = (label) => Array.from(document.querySelectorAll('.main-nav button'))
      .find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label)) || null;
    const selectedCount = () => document.querySelectorAll('.asset-card.asset-selected').length;
    await waitFor(() => cardById(config.coverId) && cardById(config.plainId), 'the slow stack card and the plain card');
    notes.trashBefore = await trashTotal();

    // The member listing of the stack is held back until the flow lets it go.
    // holdFirst holds only the first N requests; later ones pass at once.
    const realFetch = window.fetch.bind(window);
    const gate = { on: false, holdFirst: 1, seen: 0, held: [], landed: 0 };
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (gate.on && method === 'GET' && url.includes('/api/asset-stacks/' + config.stackId + '/assets')) {
        gate.seen += 1;
        if (gate.seen <= gate.holdFirst) {
          return new Promise((resolve) => gate.held.push(() => resolve(realFetch(input, init).then((response) => { gate.landed += 1; return response; }))));
        }
      }
      return realFetch(input, init);
    };
    const arm = (holdFirst) => { gate.on = true; gate.holdFirst = holdFirst; gate.seen = 0; gate.held = []; gate.landed = 0; };
    // Lets the held answers go and waits until each has been handed to the app,
    // then gives the app the time its dialog would need. The 250 ms is the
    // bound for an event that must NOT happen.
    const release = async () => {
      const pending = gate.held.splice(0);
      pending.forEach((go) => go());
      await until(() => gate.landed >= pending.length, 4000);
      await sleep(250);
      return pending.length;
    };
    const selectOnly = async (id) => {
      clickCard(cardById(id));
      await waitFor(() => selectedCount() === 1 && cardById(id).classList.contains('asset-selected'), 'only ' + id + ' selected');
    };
    try {
      // ── 6) The view changes while the listing is on its way ──
      arm(1);
      await selectOnly(config.coverId);
      press('Backspace');
      await waitFor(() => gate.held.length === 1, 'the member listing is held');
      checks.slowNoDialogWhileHeld = !dialog();
      navButton('收藏').click();
      await waitFor(() => document.querySelector('.nav-row[aria-current="page"]')?.getAttribute('aria-label') === '收藏', 'the favorites view is open');
      await waitFor(() => !cardById(config.coverId), 'the old cards left the grid');
      notes.viewSwitchReleased = await release();
      checks.lateListingAfterViewSwitchOpensNoDialog = !dialog();
      checks.lateListingAfterViewSwitchKeepsToastQuiet = !toastText().includes('没有可删除');
      navButton('所有素材').click();
      await waitFor(() => cardById(config.coverId) && cardById(config.plainId), 'the root view is back');

      // ── 7) A newer delete request (another card) comes first ──
      arm(1);
      await selectOnly(config.coverId);
      press('Backspace');
      await waitFor(() => gate.held.length === 1, 'the member listing is held (newer request)');
      await selectOnly(config.plainId);
      press('Backspace');
      await waitFor(() => dialog(), 'the plain card confirmation');
      notes.newerDialog = dialogText();
      checks.newerRequestDialogIsForThePlainCard = notes.newerDialog.includes('slow-plain') && !notes.newerDialog.includes('个素材');
      await release();
      notes.newerDialogAfterLateListing = dialogText();
      checks.lateListingDoesNotRewriteTheNewerDialog = Boolean(dialog()) && dialogText() === notes.newerDialog;
      buttonNamed(dialog(), '取消').click();
      await waitFor(() => !dialog(), 'the newer dialog is cancelled');

      // ── 8) The same selection asks twice; the first answer is the late one ──
      arm(1);
      await selectOnly(config.coverId);
      press('Backspace');
      await waitFor(() => gate.held.length === 1, 'the first member listing is held');
      press('Backspace');
      await waitFor(() => dialog(), 'the second request opens the confirmation');
      notes.secondDialog = dialogText();
      checks.secondRequestCountsTheMembers = claimed() === config.members.length;
      buttonNamed(dialog(), '取消').click();
      await waitFor(() => !dialog(), 'the second confirmation is cancelled');
      await release();
      checks.lateFirstListingDoesNotReopenTheDialog = !dialog();
    } finally {
      gate.on = false;
      window.fetch = realFetch;
    }
    checks.slowListingTrashedNothing = (await trashTotal()) === notes.trashBefore;
    return { checks, notes };
  })()
  `;
}
