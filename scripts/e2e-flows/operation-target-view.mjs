// GravityPort React UI flow: a gesture acts on the asset it was made on, and
// a card only takes gestures while it belongs to the view on screen.
//
//   1. Right-click A, then pick B (or press Esc, or switch view) before the
//      late menu opens: the menu never acts on B. Either it is void, or it
//      acts on A alone — B is never written.
//      A menu that is still on its way never opens over a confirmation either.
//   2. The move-to-trash confirmation names the file (one card) or the number
//      of assets (several), and cancelling it touches nothing. It is bound to
//      the card it was opened for: when the background moves that card away,
//      confirming still moves it alone and no other card (the twin) is touched.
//   3. Group -> 收藏 while the new list is held back, and again while the read
//      fails with a 503: the old cards refuse click, multi-select, menu and
//      shortcuts, show a loading or error state with 重试, and the server's
//      target group never gains a member. 重试 lands on the right list.
//
// Every claim is checked against the server through ctx.api. Twin assets share
// one file name but not one picture, so a pass can never come from a name.
import { mkdir } from "node:fs/promises";
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "operation-target-view";
export const description = "right-click A then pick B / Esc / switch view -> late menu never writes B -> trash confirm names file or count -> group to 收藏 held or 503: old cards inert, no multi-select/menu/shortcut write, 重试 recovers -> server truth";

const SOURCE_GROUP = "目标冻结-来源组";
const TARGET_GROUP = "目标冻结-目标组";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const seed = async (folder, file, color, prompt) => {
      await mkdir(`${ctx.fixturesDir}/${folder}`, { recursive: true });
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`${folder}/${file}`, color), prompt,
      });
      return created.asset.id;
    };
    await ctx.api(server.origin, "POST", "/api/groups", { projectId: "default", name: SOURCE_GROUP });
    await ctx.api(server.origin, "POST", "/api/groups", { projectId: "default", name: TARGET_GROUP });
    // Twins: one file name, two pictures.
    const a = await seed("twin-a", "同名稿.png", [196, 62, 62], "target twin a");
    const b = await seed("twin-b", "同名稿.png", [62, 62, 196], "target twin b");
    // Distinct names, for the confirmation text.
    const solo = await seed("solo", "单张删除对象.png", [62, 150, 90], "target solo");
    const other = await seed("other", "旁边的另一张.png", [196, 150, 62], "target other");
    // The source group holds two more twins and one plain card, none favorite.
    const c = await seed("group-twin-c", "组内同名稿.png", [150, 62, 150], "target group twin c");
    const d = await seed("group-twin-d", "组内同名稿.png", [62, 150, 150], "target group twin d");
    const e = await seed("group-solo", "组内单张.png", [120, 120, 60], "target group solo");
    await ctx.api(server.origin, "POST", "/api/assets/batch", {
      action: "group", projectId: "default", assetIds: [c, d, e], group: SOURCE_GROUP,
    });
    // The only favorite: the 收藏 list holds just this one.
    const f = await seed("fav", "收藏里的唯一一张.png", [60, 120, 200], "target favorite");
    await ctx.api(server.origin, "POST", `/api/assets/default/${encodeURIComponent(f)}/favorite`);

    const config = { a, b, solo, other, c, d, e, f, sourceGroup: SOURCE_GROUP, targetGroup: TARGET_GROUP };
    const result = await ctx.runInPage(server, flowSource(config), { windowSize: [1440, 940] });
    const problems = Object.entries(result?.checks || {}).filter(([, ok]) => ok !== true).map(([key]) => key);
    if (problems.length) {
      throw new Error(`operation-target-view page checks failed: ${problems.join(", ")} | ${JSON.stringify(result)}`);
    }

    // ── Server truth ──
    const list = async (query) => (await ctx.api(server.origin, "GET", `/api/assets?project=default&limit=250${query}`)).assets || [];
    const favorites = new Map();
    for (const id of [a, b, solo, other, c, d, e, f]) {
      favorites.set(id, Boolean((await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`).catch(() => null))?.asset?.favorite));
    }
    const favoriteOf = (id) => favorites.get(id) === true;
    // 1) the late menu never wrote the card it was not opened on (B); if it
    //    acted at all it acted on A, never on a bystander.
    if (favoriteOf(b)) throw new Error("the late menu favorited B, the card picked after the right-click");
    for (const id of [solo, other, c, d, e]) {
      if (favoriteOf(id)) throw new Error(`asset ${id} was favorited by a stray gesture`);
    }
    if (!favoriteOf(f)) throw new Error("the one real favorite lost its flag");
    // 2) cancelled confirmations moved nothing; the one confirmed dialog moved
    //    the card it was opened for (A, trashed twice over: by the background
    //    and by the confirmation) and never its twin B or any other card.
    const trashed = (await list("&trash=1")).map((asset) => asset.id);
    if (JSON.stringify(trashed) !== JSON.stringify([a])) {
      throw new Error(`only A may be in the trash, found ${JSON.stringify(trashed)} (A=${a}, twin B=${b})`);
    }
    // 3) the target group never gained a member; the old cards kept their group.
    const targetMembers = (await list(`&group=${encodeURIComponent(TARGET_GROUP)}`)).map((asset) => asset.id);
    if (targetMembers.length) throw new Error(`the target group gained ${JSON.stringify(targetMembers)} through stale cards`);
    const sourceMembers = new Set((await list(`&group=${encodeURIComponent(SOURCE_GROUP)}`)).map((asset) => asset.id));
    for (const id of [c, d, e]) {
      if (!sourceMembers.has(id)) throw new Error(`asset ${id} left its source group through a stale card`);
    }
    return { ...result, favoriteOfA: favoriteOf(a) };
  } finally {
    await server.stop();
  }
}

function flowSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    ${PAGE_WAIT_SOURCE}
    const checks = {};
    const notes = {};
    const cardIds = () => Array.from(document.querySelectorAll('.asset-card[data-asset-id]:not(.asset-card-virtual-placeholder)'))
      .map((card) => card.getAttribute('data-asset-id'));
    const cardById = (id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
    const selectedIds = () => Array.from(document.querySelectorAll('.asset-card.asset-selected'))
      .map((card) => card.getAttribute('data-asset-id'));
    const nameOf = (id) => (cardById(id)?.getAttribute('aria-label') || '').replace(/^查看素材 /, '');
    const token = () => sessionStorage.getItem('mosa.client-token') || '';
    async function api(path, method, body) {
      const response = await fetch(path, {
        method: method || 'GET',
        headers: { 'x-mosa-client-token': token(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) throw new Error((method || 'GET') + ' ' + path + ' -> ' + response.status + ': ' + text.slice(0, 160));
      return text ? JSON.parse(text) : null;
    }
    const favoriteOf = async (id) => Boolean((await api('/api/assets/default/' + encodeURIComponent(id))).asset?.favorite);
    const unfavorite = (ids) => api('/api/assets/batch', 'POST', { action: 'favorite', projectId: 'default', assetIds: ids, favorite: false });
    const groupMembers = async (group) => ((await api('/api/assets?project=default&group=' + encodeURIComponent(group) + '&limit=250')).assets || [])
      .map((entry) => entry.id).sort();
    // A scenario that leaked a write must not poison the next one: put the
    // three cards back into their source group before going on.
    const restoreSourceGroup = () => api('/api/assets/batch', 'POST', {
      action: 'group', projectId: 'default', assetIds: [config.c, config.d, config.e], group: config.sourceGroup,
    });
    const navButton = (label) => Array.from(document.querySelectorAll('.main-nav button'))
      .find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label)) || null;
    const groupRow = (label) => Array.from(document.querySelectorAll('.nav-row.group-row')).find((row) => row.getAttribute('aria-label') === label) || null;
    const current = () => document.querySelector('.nav-row[aria-current="page"]')?.getAttribute('aria-label') || '';
    async function openView(finder, label) {
      await waitFor(() => {
        const row = finder();
        if (row && row.getAttribute('aria-current') !== 'page') row.click();
        return row?.getAttribute('aria-current') === 'page';
      }, 'view ' + label + ' is current');
    }
    const clickCard = (card, modifiers) => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...(modifiers || {}) }));
    const rightClick = (card) => card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 640, clientY: 400 }));
    const press = (key, init) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...(init || {}) }));
    // Lets React commit between two steps of a gesture sequence.
    const flush = async () => { await sleep(0); await sleep(0); };
    // True as soon as the check holds, false when the bound ran out. A bound
    // for an event that has to happen, not a pause.
    async function until(check, boundMs) {
      const deadline = Date.now() + boundMs;
      while (Date.now() < deadline) {
        if (check()) return true;
        await sleep(50);
      }
      return Boolean(check());
    }
    // Every write the page sends is counted, so "the write landed" is a condition.
    const writes = (() => {
      const original = window.fetch.bind(window);
      let total = 0;
      let inflight = 0;
      window.fetch = async (input, init) => {
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        if (method === 'GET') return original(input, init);
        total += 1;
        inflight += 1;
        try { return await original(input, init); } finally { inflight -= 1; }
      };
      return { total: () => total, idle: () => inflight === 0 };
    })();
    // Keeps every matching request pending until release().
    function holdRequest(matches) {
      const original = window.fetch.bind(window);
      let release = () => {};
      const gate = new Promise((resolve) => { release = resolve; });
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String(input.url || '');
        if (!matches(url)) return original(input, init);
        await gate;
        return original(input, init);
      };
      return { release, restore: () => { window.fetch = original; } };
    }
    // A card menu opens only after the app's own version-tree probe, which
    // gives up on a held request after 400 ms. quietUntil(since) waits out
    // that probe, measured from the right-click, so "no menu on screen" is
    // asserted at a moment the menu would have been there. The control menu
    // in part 0 measures the real latency on this machine.
    let menuWindowMs = 1200;
    const quietUntil = async (since) => {
      const remaining = since + menuWindowMs - Date.now();
      if (remaining > 0) await sleep(remaining); /* e2e-sleep: wait out the 400 ms version-tree probe, then assert that no menu opened */
    };
    const dialogEl = () => document.querySelector('[role="alertdialog"]');
    const dialogText = () => (dialogEl()?.textContent || '').replace(/\\s+/g, ' ').trim();
    const cancelDialog = async () => {
      const button = dialogEl() && Array.from(dialogEl().querySelectorAll('button')).find((entry) => entry.textContent.trim() === '取消');
      if (button) button.click();
      await waitFor(() => !dialogEl(), 'the confirmation is cancelled');
    };
    const menuButton = (label) => Array.from(document.querySelectorAll('.context-menu button'))
      .find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label)) || null;
    const submenuButton = (label) => Array.from(document.querySelectorAll('.context-submenu button'))
      .find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label)) || null;
    // Fetch hooks. holdMatching keeps matching requests pending until released;
    // failMatching answers them with a 503. Both leave everything else alone.
    const seenUrls = [];
    function hook(matches, behave) {
      const original = window.fetch.bind(window);
      let hits = 0;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String(input.url || '');
        seenUrls.push(url.replace(/^https?:\\/\\/[^/]+/, '').slice(0, 140));
        if (matches(url)) { hits += 1; const answer = await behave(); if (answer) return answer; }
        return original(input, init);
      };
      return { hits: () => hits, restore: () => { window.fetch = original; } };
    }
    const diagnose = () => JSON.stringify({ current: current(), cards: cardIds().length, recentUrls: seenUrls.slice(-8) });
    const isFavoritesList = (url) => /\\/api\\/assets\\?/.test(url) && /[?&]favorite=1(&|$)/.test(url);
    const hitsCard = (card) => {
      const rect = card.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(hit && hit.closest('.asset-card') === card);
    };

    await waitFor(() => document.querySelector('.app') && [config.a, config.b, config.solo, config.other, config.c, config.d, config.e, config.f]
      .every((id) => cardById(id)), 'all eight seeded cards');
    // The sidebar group rows arrive with the navigation stats.
    await waitFor(() => groupRow(config.sourceGroup) && groupRow(config.targetGroup), 'both seeded groups in the sidebar');

    // ── 0) Control: a menu nobody interferes with does open ──
    // The version-tree probe is what makes a menu late: holding A's history
    // request leaves the probe to its own 400 ms limit. The control proves the
    // late menu really shows up, and when, so the checks below that assert
    // "no menu" are made at a moment the menu would have been on screen.
    const isHistoryOfA = (url) => url.includes('/api/assets/default/' + config.a + '/generation-history');
    {
      const gate = holdRequest(isHistoryOfA);
      const since = Date.now();
      rightClick(cardById(config.a));
      await waitFor(() => document.querySelector('.context-menu'), 'the control menu opens after the probe');
      notes.controlMenuLatencyMs = Date.now() - since;
      menuWindowMs = Math.max(900, notes.controlMenuLatencyMs + 500);
      checks.controlMenuOpensWhenNothingChanges = true;
      gate.release();
      gate.restore();
      press('Escape');
      await waitFor(() => !document.querySelector('.context-menu'), 'the control menu is closed');
    }

    // ── 1) The late menu on A must never write B ──
    const lateMenuOutcomes = [];
    for (let round = 1; round <= 3; round += 1) {
      await unfavorite([config.a, config.b]);
      const gate = holdRequest(isHistoryOfA);
      const since = Date.now();
      rightClick(cardById(config.a));
      clickCard(cardById(config.b));
      await quietUntil(since);
      const shown = Boolean(document.querySelector('.context-menu'));
      gate.release();
      gate.restore();
      let clicked = false;
      let wrote = false;
      if (shown) {
        const item = menuButton('收藏') || menuButton('取消收藏');
        if (item) {
          const before = writes.total();
          item.click();
          clicked = true;
          wrote = await until(() => writes.total() > before && writes.idle(), 3000);
        }
      }
      const bFavorite = await favoriteOf(config.b);
      lateMenuOutcomes.push({ round, shown, clicked, wrote, bFavorite });
      if (bFavorite) await unfavorite([config.b]);
      press('Escape');
      await waitFor(() => !document.querySelector('.context-menu'), 'menu cleared after round ' + round);
    }
    notes.lateMenuOutcomes = lateMenuOutcomes;
    checks.lateMenuNeverWritesB = lateMenuOutcomes.every((outcome) => outcome.bFavorite === false);

    // Esc before the late menu is up: it must not open afterwards.
    await unfavorite([config.a, config.b]);
    clickCard(cardById(config.a));
    {
      const gate = holdRequest(isHistoryOfA);
      const since = Date.now();
      rightClick(cardById(config.a));
      press('Escape');
      await quietUntil(since);
      notes.menuAfterEscape = Boolean(document.querySelector('.context-menu'));
      gate.release();
      gate.restore();
      checks.escapeVoidsPendingMenu = notes.menuAfterEscape === false;
      if (notes.menuAfterEscape) press('Escape');
    }

    // A view switch before the late menu is up: it must not open over the new view.
    await openView(() => navButton('所有素材'), '所有素材');
    clickCard(cardById(config.a));
    {
      const gate = holdRequest(isHistoryOfA);
      const since = Date.now();
      rightClick(cardById(config.a));
      groupRow(config.targetGroup).click();
      await quietUntil(since);
      notes.menuAfterViewSwitch = Boolean(document.querySelector('.context-menu'));
      gate.release();
      gate.restore();
      checks.viewSwitchVoidsPendingMenu = notes.menuAfterViewSwitch === false;
      if (notes.menuAfterViewSwitch) press('Escape');
    }
    await openView(() => navButton('所有素材'), '所有素材 again');
    await waitFor(() => cardById(config.a) && cardById(config.b), 'twins back in 所有素材');
    checks.noFavoriteLeftBehindByMenuRounds = !(await favoriteOf(config.a)) && !(await favoriteOf(config.b));

    // A menu still on its way never opens over a confirmation dialog: Backspace
    // opens the dialog for A while A's menu is pending, and the menu is withdrawn.
    {
      // Another card is the inspected one, so A's version history is not cached
      // and A's menu really has to wait for the probe.
      clickCard(cardById(config.other));
      await flush();
      const gate = holdRequest(isHistoryOfA);
      const since = Date.now();
      rightClick(cardById(config.a));
      await flush();
      press('Backspace');
      await flush();
      notes.dialogBesideThePendingMenu = Boolean(dialogEl());
      await quietUntil(since);
      notes.menuOverTheDialog = Boolean(document.querySelector('.context-menu'));
      gate.release();
      gate.restore();
      checks.confirmationOpenedWhileMenuPending = notes.dialogBesideThePendingMenu === true;
      checks.noMenuOpensOverTheConfirmation = notes.menuOverTheDialog === false;
      if (notes.menuOverTheDialog) press('Escape');
      await cancelDialog().catch(() => null);
      if (document.querySelector('.context-menu')) press('Escape');
      await waitFor(() => !dialogEl() && !document.querySelector('.context-menu'), 'dialog and menu cleared');
    }

    // ── 2) The trash confirmation names its object ──
    // One card: right-click it, ask for the trash, read the dialog, cancel.
    const soloName = nameOf(config.solo);
    const otherName = nameOf(config.other);
    notes.names = { soloName, otherName };
    clickCard(cardById(config.other));
    rightClick(cardById(config.solo));
    await waitFor(() => menuButton('移到回收站'), 'trash menu item for the single card');
    menuButton('移到回收站').click();
    const single = await waitFor(() => document.querySelector('[role="alertdialog"]'), 'single trash confirmation');
    notes.singleDialog = single.textContent.replace(/\\s+/g, ' ').trim();
    checks.singleConfirmNamesTheFile = Boolean(soloName) && notes.singleDialog.includes(soloName) && !notes.singleDialog.includes(otherName);
    Array.from(single.querySelectorAll('button')).find((button) => button.textContent.trim() === '取消').click();
    await waitFor(() => !document.querySelector('[role="alertdialog"]'), 'single confirmation cancelled');

    // Two cards: the dialog counts them.
    clickCard(cardById(config.solo));
    clickCard(cardById(config.other), { ctrlKey: true });
    await waitFor(() => selectedIds().length === 2, 'two cards selected');
    rightClick(cardById(config.solo));
    await waitFor(() => menuButton('移到回收站'), 'trash menu item for two cards');
    menuButton('移到回收站').click();
    const several = await waitFor(() => document.querySelector('[role="alertdialog"]'), 'two-card trash confirmation');
    notes.severalDialog = several.textContent.replace(/\\s+/g, ' ').trim();
    checks.severalConfirmCountsThem = notes.severalDialog.includes('2 个素材');
    Array.from(several.querySelectorAll('button')).find((button) => button.textContent.trim() === '取消').click();
    await waitFor(() => !document.querySelector('[role="alertdialog"]'), 'two-card confirmation cancelled');

    // ── 2b) The confirmation is bound to the card it was opened for ──
    // The background moves A to the trash while A's dialog is open; the grid
    // follows through the live sync and the selection moves on. Confirming
    // still moves A and only A, never its twin B (checked on the server).
    const aName = nameOf(config.a);
    clickCard(cardById(config.a));
    await waitFor(() => selectedIds().length === 1 && selectedIds()[0] === config.a, 'A selected for the trash');
    press('Backspace');
    await waitFor(() => dialogEl(), 'the trash confirmation for A');
    notes.boundBefore = dialogText();
    await api('/api/assets/batch', 'POST', { action: 'trash', projectId: 'default', assetIds: [config.a] });
    await waitFor(() => !cardById(config.a), 'A leaves the grid through the live sync');
    notes.boundAfter = dialogText();
    checks.confirmationKeepsItsSubject = Boolean(aName) && notes.boundBefore.includes(aName) && notes.boundAfter === notes.boundBefore;
    Array.from(dialogEl().querySelectorAll('button')).find((button) => button.textContent.trim() === '移到回收站').click();
    await waitFor(() => !dialogEl(), 'the bound confirmation is confirmed');
    checks.twinBStillOnScreen = Boolean(cardById(config.b));

    // ── 3) Group -> 收藏: the old cards must not take gestures ──
    // The attempt walks the whole chain a user would: click, ctrl-click,
    // right-click, ⌘A and Delete, then — only if the menu offered it — the
    // move into the target group. It records what each step allowed.
    async function attemptThroughStaleCards() {
      const seen = {};
      const first = cardById(config.c);
      const second = cardById(config.d);
      seen.hitTestable = Boolean(first && second && (hitsCard(first) || hitsCard(second)));
      clickCard(first);
      clickCard(second, { ctrlKey: true });
      await flush();
      seen.ringsAfterClicks = selectedIds().filter((id) => id === config.c || id === config.d);
      const since = Date.now();
      rightClick(second);
      await quietUntil(since);
      seen.menuOpened = Boolean(document.querySelector('.context-menu'));
      if (seen.menuOpened) {
        const parent = menuButton('移到分组');
        if (parent) {
          parent.click();
          await waitFor(() => submenuButton(config.targetGroup), 'target group in the submenu').catch(() => null);
          const item = submenuButton(config.targetGroup);
          if (item) { item.click(); seen.movedViaMenu = true; }
        }
        if (document.querySelector('.context-menu')) press('Escape');
      }
      press('a', { metaKey: true });
      press('a', { ctrlKey: true });
      await flush();
      seen.ringsAfterSelectAll = selectedIds().filter((id) => id === config.c || id === config.d || id === config.e);
      press('Delete');
      await flush();
      seen.deleteDialog = Boolean(dialogEl());
      if (seen.deleteDialog) await cancelDialog();
      return seen;
    }
    const staleVerdict = (seen) => seen.ringsAfterClicks.length === 0 && seen.menuOpened === false
      && seen.ringsAfterSelectAll.length === 0 && seen.deleteDialog === false && seen.hitTestable === false;

    await openView(() => groupRow(config.sourceGroup), 'source group');
    await waitFor(() => cardIds().length === 3 && cardIds().every((id) => [config.c, config.d, config.e].includes(id)), 'the source group shows its three cards');

    // 3a) the new list is held back
    const held = (() => {
      let release = () => {};
      const gate = new Promise((resolve) => { release = resolve; });
      const installed = hook(isFavoritesList, async () => { await gate; return null; });
      return { ...installed, release };
    })();
    navButton('收藏').click();
    await waitFor(() => current() === '收藏' && held.hits() >= 1, 'sidebar on 收藏 with the list request held').catch((error) => {
      throw new Error(error.message + ' | ' + diagnose());
    });
    await waitFor(() => document.querySelector('.empty-state[role="status"]'), 'a loading state is on screen while the list is held');
    // Fully faded in: the line (or the layer it floats in) is opaque.
    const fadedIn = (element) => parseFloat(getComputedStyle(element.closest('.gallery-view-status') || element).opacity) > 0.9;
    await waitFor(() => fadedIn(document.querySelector('.empty-state[role="status"]')), 'the loading line is fully shown');
    const status = document.querySelector('.empty-state[role="status"]').getBoundingClientRect();
    checks.heldShowsVisibleLoading = status.width > 0 && status.height > 0 && status.top >= 0 && status.bottom <= window.innerHeight;
    notes.held = await attemptThroughStaleCards();
    checks.heldRefusesStaleGestures = staleVerdict(notes.held);
    held.release();
    await waitFor(() => cardIds().length === 1 && cardIds()[0] === config.f, 'the 收藏 list lands with its one favorite');
    held.restore();
    notes.heldTargetMembers = await groupMembers(config.targetGroup);
    checks.heldLeavesTargetGroupEmpty = notes.heldTargetMembers.length === 0;
    await restoreSourceGroup();
    await waitFor(() => !document.querySelector('.empty-state[role="status"]'), 'loading state gone');
    checks.heldListLandsOnFavorite = selectedIds().length <= 1 && selectedIds().every((id) => id === config.f);

    // 3b) the read fails with a 503
    await openView(() => groupRow(config.sourceGroup), 'source group again');
    await waitFor(() => cardIds().length === 3, 'the source group shows its cards again').catch((error) => {
      throw new Error(error.message + ' | ' + diagnose());
    });
    // A kept view comes back from its kept list once the server's revision
    // confirms the list can be caught up from the journal; library writes no
    // longer force a re-read. The service is failing here: the revision read
    // fails as well, so the kept list cannot be trusted and 收藏 is read again.
    const isRevisionRead = (url) => /\\/api\\/library-revision\\?/.test(url);
    let listFailures = 0;
    const failing = hook((url) => {
      if (isFavoritesList(url)) { listFailures += 1; return true; }
      return isRevisionRead(url);
    }, async () => new Response(JSON.stringify({ error: '临时读取失败' }), {
      status: 503, headers: { 'content-type': 'application/json' },
    }));
    navButton('收藏').click();
    await waitFor(() => current() === '收藏' && listFailures >= 1, 'sidebar on 收藏 with the list request failing').catch((error) => {
      throw new Error(error.message + ' | ' + diagnose());
    });
    const alert = await waitFor(() => document.querySelector('.empty-state[role="alert"]'), 'a load error is on screen');
    await waitFor(() => fadedIn(alert), 'the error is fully shown');
    const retry = Array.from(alert.querySelectorAll('button')).find((button) => button.textContent.trim() === '重试');
    notes.failedText = alert.textContent.replace(/\\s+/g, ' ').trim();
    const retryRect = retry ? retry.getBoundingClientRect() : null;
    const retryHit = retryRect ? document.elementFromPoint(retryRect.left + retryRect.width / 2, retryRect.top + retryRect.height / 2) : null;
    checks.failedShowsErrorAndVisibleRetry = Boolean(retry) && notes.failedText.includes('无法加载素材')
      && Boolean(retryHit) && (retryHit === retry || retry.contains(retryHit));
    notes.failed = await attemptThroughStaleCards();
    checks.failedRefusesStaleGestures = staleVerdict(notes.failed);
    failing.restore();
    notes.failedTargetMembers = await groupMembers(config.targetGroup);
    checks.failedLeavesTargetGroupEmpty = notes.failedTargetMembers.length === 0;
    retry.click();
    await waitFor(() => cardIds().length === 1 && cardIds()[0] === config.f && !document.querySelector('.empty-state[role="alert"]'),
      '重试 brings back the right list');
    checks.retryLandsOnFavorite = selectedIds().length <= 1 && selectedIds().every((id) => id === config.f);

    return { checks, notes };
  })()
  `;
}
