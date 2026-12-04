// GravityPort React UI flow: a gesture acts on the asset it was made on, and
// a card only takes gestures while it belongs to the view on screen.
//
//   1. Right-click A, then pick B (or press Esc, or switch view) before the
//      late menu opens: the menu never acts on B. Either it is void, or it
//      acts on A alone — B is never written.
//   2. The move-to-trash confirmation names the file (one card) or the number
//      of assets (several), and cancelling it touches nothing.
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
      favorites.set(id, Boolean((await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`)).asset?.favorite));
    }
    const favoriteOf = (id) => favorites.get(id) === true;
    // 1) the late menu never wrote the card it was not opened on (B); if it
    //    acted at all it acted on A, never on a bystander.
    if (favoriteOf(b)) throw new Error("the late menu favorited B, the card picked after the right-click");
    for (const id of [solo, other, c, d, e]) {
      if (favoriteOf(id)) throw new Error(`asset ${id} was favorited by a stray gesture`);
    }
    if (!favoriteOf(f)) throw new Error("the one real favorite lost its flag");
    // 2) cancelled confirmations moved nothing to the trash.
    const trashed = (await list("&trash=1")).map((asset) => asset.id);
    if (trashed.length) throw new Error(`nothing may be in the trash, found ${JSON.stringify(trashed)}`);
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
    // True as soon as the selector matches, false once the window ran out.
    async function appears(selector, windowMs) {
      const deadline = Date.now() + windowMs;
      while (Date.now() < deadline) {
        if (document.querySelector(selector)) return true;
        await sleep(40);
      }
      return Boolean(document.querySelector(selector));
    }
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

    // ── 1) The late menu on A must never write B ──
    // The version-tree probe is what makes the menu late: hold A's history
    // until the late menu has had its chance to open.
    const isHistoryOfA = (url) => url.includes('/api/assets/default/' + config.a + '/generation-history');
    const lateMenuOutcomes = [];
    for (let round = 1; round <= 3; round += 1) {
      await unfavorite([config.a, config.b]);
      let releaseHistory = () => {};
      const historyGate = new Promise((resolve) => { releaseHistory = resolve; });
      const history = hook(isHistoryOfA, async () => { await historyGate; return null; });
      rightClick(cardById(config.a));
      clickCard(cardById(config.b));
      const shown = await appears('.context-menu', 1600);
      releaseHistory();
      history.restore();
      let clicked = false;
      if (shown) {
        const item = menuButton('收藏') || menuButton('取消收藏');
        if (item) { item.click(); clicked = true; }
      }
      await sleep(250);
      const bFavorite = await favoriteOf(config.b);
      lateMenuOutcomes.push({ round, shown, clicked, bFavorite });
      if (bFavorite) await unfavorite([config.b]);
      press('Escape');
      await waitFor(() => !document.querySelector('.context-menu'), 'menu cleared after round ' + round);
    }
    notes.lateMenuOutcomes = lateMenuOutcomes;
    checks.lateMenuNeverWritesB = lateMenuOutcomes.every((outcome) => outcome.bFavorite === false);

    // Esc before the late menu is up: it must not open afterwards.
    await unfavorite([config.a, config.b]);
    clickCard(cardById(config.a));
    rightClick(cardById(config.a));
    press('Escape');
    notes.menuAfterEscape = await appears('.context-menu', 1200);
    checks.escapeVoidsPendingMenu = notes.menuAfterEscape === false;
    if (notes.menuAfterEscape) press('Escape');

    // A view switch before the late menu is up: it must not open over the new view.
    await openView(() => navButton('所有素材'), '所有素材');
    clickCard(cardById(config.a));
    rightClick(cardById(config.a));
    groupRow(config.targetGroup).click();
    notes.menuAfterViewSwitch = await appears('.context-menu', 1200);
    checks.viewSwitchVoidsPendingMenu = notes.menuAfterViewSwitch === false;
    if (notes.menuAfterViewSwitch) press('Escape');
    await openView(() => navButton('所有素材'), '所有素材 again');
    await waitFor(() => cardById(config.a) && cardById(config.b), 'twins back in 所有素材');
    checks.noFavoriteLeftBehindByMenuRounds = !(await favoriteOf(config.a)) && !(await favoriteOf(config.b));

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
      await sleep(150);
      seen.ringsAfterClicks = selectedIds().filter((id) => id === config.c || id === config.d);
      rightClick(second);
      seen.menuOpened = await appears('.context-menu', 700);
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
      await sleep(150);
      seen.ringsAfterSelectAll = selectedIds().filter((id) => id === config.c || id === config.d || id === config.e);
      press('Delete');
      await sleep(150);
      seen.deleteDialog = Boolean(document.querySelector('[role="alertdialog"]'));
      if (seen.deleteDialog) {
        const cancel = Array.from(document.querySelectorAll('[role="alertdialog"] button')).find((button) => button.textContent.trim() === '取消');
        if (cancel) cancel.click();
      }
      await sleep(250);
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
    // A view left unchanged comes back from the kept list without a request.
    // A write moves the library revision, so 收藏 must be read again.
    await api('/api/assets/batch', 'POST', { action: 'favorite', projectId: 'default', assetIds: [config.other], favorite: true });
    await api('/api/assets/batch', 'POST', { action: 'favorite', projectId: 'default', assetIds: [config.other], favorite: false });
    const failing = hook(isFavoritesList, async () => new Response(JSON.stringify({ error: '临时读取失败' }), {
      status: 503, headers: { 'content-type': 'application/json' },
    }));
    navButton('收藏').click();
    await waitFor(() => current() === '收藏' && failing.hits() >= 1, 'sidebar on 收藏 with the list request failing').catch((error) => {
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
