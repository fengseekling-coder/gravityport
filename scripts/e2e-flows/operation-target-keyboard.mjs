// GravityPort React UI flow: the card that takes keyboard focus is the card
// the keyboard acts on, and a gesture never acts on a stale target. Runs in the
// real desktop shell and drives the gallery with trusted input (Tab, Enter,
// arrows, Space, Backspace, mouse), never synthetic events.
//
//   1. Click card A, Tab onto card B. The selection ring sits on B, Enter
//      opens B in the viewer (not A), Esc closes it again.
//   2. Click card C, Tab onto card D, press Backspace. The move-to-trash
//      confirmation names D, and after confirming the Trash on the server
//      holds D alone.
//   3. Arrow keys move the ring AND the keyboard focus: Space right after an
//      arrow press keeps the ring where the arrow put it.
//   4. While another view is still loading, Enter and the arrow keys do not
//      open the viewer or select anything on the old view's cards; when the
//      view lands the same keys work again.
//   5. A card menu that is still on its way is void as soon as the selection
//      changes by any route (click, Shift-click, arrow, Tab, ⌘A) or the page
//      is clicked anywhere: it never opens afterwards.
//
// Round 1 uses two assets that share one file name and differ in picture, so
// only the identity of the opened image can tell them apart. Round 2 uses
// differently named assets so the dialog text can tell them apart; the server
// check goes by id in both.
import { mkdir } from "node:fs/promises";
import { clickCenter, waitFor as waitForCdp } from "./_cdp.mjs";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "operation-target-keyboard";
export const description = "real desktop input: click A then Tab onto B -> ring on B -> Enter opens B -> Backspace names B -> confirming trashes B only; arrow keys move focus with the ring; keys do nothing on stale cards while a view loads; any selection change voids a pending card menu (server truth by id)";

const TWIN_NAME = "键盘同名稿.png";
const FIRST_NAME = "键盘焦点甲.png";
const SECOND_NAME = "键盘焦点乙.png";
const FAVORITE_NAME = "键盘收藏稿.png";

// CDP modifier bits.
const MOD_SHIFT = 8;
const MOD_SELECT_ALL = process.platform === "darwin" ? 4 : 2;

export async function run(ctx) {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    throw new Error(`operation-target-keyboard drives the real desktop shell (darwin/win32), not ${process.platform}`);
  }
  await ctx.prepare();
  const server = await ctx.startServer();
  const seeded = {};
  try {
    const seed = async (folder, file, color, prompt) => {
      await mkdir(`${ctx.fixturesDir}/${folder}`, { recursive: true });
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`${folder}/${file}`, color), prompt,
      });
      return created.asset.id;
    };
    seeded.twinOne = await seed("twin-one", TWIN_NAME, [196, 62, 62], "keyboard twin one");
    seeded.twinTwo = await seed("twin-two", TWIN_NAME, [62, 62, 196], "keyboard twin two");
    seeded.first = await seed("first", FIRST_NAME, [62, 150, 90], "keyboard first");
    seeded.second = await seed("second", SECOND_NAME, [196, 150, 62], "keyboard second");
    // The only favorite: the 收藏 list is a different view with one card.
    seeded.favorite = await seed("favorite", FAVORITE_NAME, [120, 62, 196], "keyboard favorite");
    await ctx.api(server.origin, "POST", `/api/assets/default/${encodeURIComponent(seeded.favorite)}/favorite`);
  } finally {
    // The desktop shell opens the same library directory: one writer at a time.
    await server.stop();
  }

  const result = await runDesktopShell(ctx, async ({ origin, evaluate, waitForValue, sleep, cdp }) => {
    const key = async (keyName, code, windowsVirtualKeyCode, extra = {}) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: keyName, code, windowsVirtualKeyCode, ...extra });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode });
    };
    const pressTab = () => key("Tab", "Tab", 9);
    const pressEnter = () => key("Enter", "Enter", 13, { text: "\r" });
    const pressBackspace = () => key("Backspace", "Backspace", 8);
    const pressEscape = () => key("Escape", "Escape", 27);
    const pressArrow = (direction) => {
      const codes = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
      return key(direction, direction, codes[direction]);
    };
    const pressSpace = () => key(" ", "Space", 32, { text: " " });
    const pressSelectAll = () => key("a", "KeyA", 65, { modifiers: MOD_SELECT_ALL });
    const cardSelector = (id) => `document.querySelector('.asset-card[data-asset-id="${id}"]')`;
    const selectedCards = () => evaluate(`Array.from(document.querySelectorAll('.asset-card.asset-selected')).map((card) => card.getAttribute('data-asset-id'))`);
    const focusedCard = () => evaluate(`(() => {
      const el = document.activeElement;
      const card = el && el.closest ? el.closest('.asset-card') : null;
      return card ? card.getAttribute('data-asset-id') : '';
    })()`);
    // Lets React commit what the last trusted event started. The event is
    // handled synchronously, so two macrotasks are all that is needed; this
    // is for asserting that something did NOT happen.
    const settle = () => evaluate(`new Promise((resolve) => setTimeout(() => setTimeout(resolve, 0), 0))`);
    const ids = [seeded.twinOne, seeded.twinTwo, seeded.first, seeded.second, seeded.favorite];
    await waitForValue(
      `${JSON.stringify(ids)}.every((id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]'))`,
      "the five seeded cards",
    );
    // The grid's DOM order is the Tab order; pairs are read from it, not assumed.
    const domOrder = await evaluate(`Array.from(document.querySelectorAll('.asset-card[data-asset-id]:not(.asset-card-virtual-placeholder)')).map((card) => card.getAttribute('data-asset-id'))`);
    const inOrder = (pair) => domOrder.filter((id) => pair.includes(id));
    const notes = {};
    const checks = {};

    // Two holds the page can arm: the 收藏 list (a view that stays loading)
    // and the version-tree probe of a card menu (a menu that stays late).
    await evaluate(`(() => {
      const original = window.fetch.bind(window);
      window.__gates = { list: null, history: null, listHits: 0 };
      window.__arm = (kind) => {
        let release = () => {};
        const promise = new Promise((resolve) => { release = resolve; });
        window.__gates[kind] = { promise, release };
      };
      window.__disarm = (kind) => {
        const gate = window.__gates[kind];
        window.__gates[kind] = null;
        if (gate) gate.release();
      };
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String(input.url || '');
        const gates = window.__gates;
        if (gates.list && /\\/api\\/assets\\?/.test(url) && /[?&]favorite=1(&|$)/.test(url)) {
          gates.listHits += 1;
          await gates.list.promise;
        }
        if (gates.history && url.includes('/generation-history')) await gates.history.promise;
        return original(input, init);
      };
      return true;
    })()`);

    // Click the card with a real pointer, then put keyboard focus on it so the
    // next Tab starts from there on every platform (a click focuses a button
    // in Chromium, but not everywhere).
    const clickAndFocus = async (id, label) => {
      await clickCenter(cdp, cardSelector(id), { label });
      await waitForCdp(cdp, `document.querySelector('.asset-card.asset-selected')?.getAttribute('data-asset-id') === '${id}'`, `${label} selected`);
      await evaluate(`(() => { const card = ${cardSelector(id)}; if (card) card.focus({ preventScroll: true }); })()`);
      await waitForCdp(cdp, `document.activeElement === ${cardSelector(id)}`, `${label} holds DOM focus`);
    };
    // Tab until the DOM focus rests on a card other than `from` (inner
    // controls of a card may take a stop first). Returns the id it landed on.
    const tabOntoAnotherCard = async (from, label) => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await evaluate(`(window.__focusBefore = document.activeElement, true)`);
        await pressTab();
        // The focus has moved off the element it was on before the key.
        await waitForCdp(cdp, `document.activeElement !== window.__focusBefore`, `${label}: focus moves on Tab`, { timeoutMs: 3000 });
        const landed = await focusedCard();
        const onCardItself = await evaluate(`Boolean(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('asset-card'))`);
        if (landed && landed !== from && onCardItself) return landed;
      }
      throw new Error(`${label}: Tab never reached another card; focus=${JSON.stringify(await focusedCard())}`);
    };
    const pathOf = (expression) => `(() => { const el = ${expression}; return el ? new URL(el.getAttribute('src') || '', location.href).pathname : ''; })()`;
    const urlsOf = async (id) => {
      const asset = (await ctx.api(origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`)).asset;
      return [asset.preview_url, asset.image_url].filter(Boolean).map((url) => new URL(url, "http://local.invalid").pathname);
    };

    // ── 1) Tab onto B, Enter opens B ──
    const [twinStart, twinTarget] = inOrder([seeded.twinOne, seeded.twinTwo]);
    await clickAndFocus(twinStart, "the first twin");
    const twinLanded = await tabOntoAnotherCard(twinStart, "twin Tab");
    notes.twinLanded = twinLanded === twinTarget;
    notes.twinFocusVisible = await evaluate(`document.activeElement.matches(':focus-visible')`);
    notes.twinSelectedAfterTab = await selectedCards();
    if (!notes.twinLanded) throw new Error(`Tab landed on ${twinLanded}, expected the second twin ${twinTarget}`);
    if (JSON.stringify(notes.twinSelectedAfterTab) !== JSON.stringify([twinTarget])) {
      throw new Error(`keyboard focus is on ${twinTarget} but the selection ring is on ${JSON.stringify(notes.twinSelectedAfterTab)}`);
    }
    await pressEnter();
    await waitForValue(`Boolean(document.querySelector('.image-viewer .viewer-image'))`, "the viewer after Enter");
    // The viewer shows the preview first and swaps in the original later; both
    // belong to the card, so wait until the image source is one of the twins'.
    const targetPaths = await urlsOf(twinTarget);
    const startPaths = await urlsOf(twinStart);
    await waitForValue(`(() => { const known = ${JSON.stringify([...targetPaths, ...startPaths])}; const path = ${pathOf(`document.querySelector('.image-viewer .viewer-image')`)}; return known.includes(path); })()`, "the viewer image source of a twin");
    const viewerPath = await evaluate(pathOf(`document.querySelector('.image-viewer .viewer-image')`));
    notes.viewerPath = viewerPath;
    if (!targetPaths.includes(viewerPath)) {
      throw new Error(`Enter opened ${JSON.stringify(viewerPath)}${startPaths.includes(viewerPath) ? " (the card that was clicked, not the one holding focus)" : ""}; the focused card is ${JSON.stringify(targetPaths)}`);
    }
    await pressEscape();
    await waitForValue(`!document.querySelector('.image-viewer')`, "the viewer closed");

    // ── 2) Tab onto D, Backspace names D, confirming trashes D ──
    const [pairStart, pairTarget] = inOrder([seeded.first, seeded.second]);
    const nameOfId = (id) => (id === seeded.first ? FIRST_NAME : SECOND_NAME);
    await clickAndFocus(pairStart, "the first named card");
    const pairLanded = await tabOntoAnotherCard(pairStart, "named Tab");
    if (pairLanded !== pairTarget) throw new Error(`Tab landed on ${pairLanded}, expected ${pairTarget}`);
    const pairSelected = await selectedCards();
    if (JSON.stringify(pairSelected) !== JSON.stringify([pairTarget])) {
      throw new Error(`keyboard focus is on ${pairTarget} but the selection ring is on ${JSON.stringify(pairSelected)}`);
    }
    await pressBackspace();
    await waitForValue(`Boolean(document.querySelector('[role="alertdialog"]'))`, "the move-to-trash confirmation");
    const dialogText = await evaluate(`document.querySelector('[role="alertdialog"]').textContent.replace(/\\s+/g, ' ').trim()`);
    notes.dialogText = dialogText;
    // The names carry the card's display name; match on the stem so an
    // extension the gallery hides cannot break the check.
    const stem = (fileName) => fileName.replace(/\.png$/, "");
    if (!dialogText.includes(stem(nameOfId(pairTarget)))) {
      throw new Error(`the confirmation does not name the focused card ${nameOfId(pairTarget)}: ${JSON.stringify(dialogText)}`);
    }
    if (dialogText.includes(stem(nameOfId(pairStart)))) {
      throw new Error(`the confirmation names the card that was clicked, not the focused one: ${JSON.stringify(dialogText)}`);
    }
    await clickCenter(cdp, `Array.from(document.querySelectorAll('[role="alertdialog"] button')).find((button) => button.textContent.trim() === '移到回收站')`, { label: "confirm the trash" });
    await waitForValue(`!document.querySelector('[role="alertdialog"]')`, "the confirmation closed");
    await waitForValue(`!document.querySelector('.asset-card[data-asset-id="${pairTarget}"]')`, "the trashed card left the grid");

    // The four cards that are left, in Tab order.
    const rest = domOrder.filter((id) => id !== pairTarget);
    if (rest.length < 4) throw new Error(`expected four cards after the trash, got ${JSON.stringify(rest)}`);
    const [c0, c1, c2, c3] = rest;

    // ── 3) Arrow keys move the focus with the ring ──
    // Space on a focused card re-selects THAT card: after an arrow press it
    // must be the card the ring is on.
    await clickAndFocus(c0, "the card the arrows start from");
    await pressArrow("ArrowRight");
    await waitForCdp(cdp, `document.querySelector('.asset-card.asset-selected')?.getAttribute('data-asset-id') === '${c1}'`, "the ring moves to the next card");
    notes.arrowFocus = await focusedCard();
    checks.arrowMovesFocusWithTheRing = notes.arrowFocus === c1;
    await pressSpace();
    await settle();
    notes.ringAfterSpace = await selectedCards();
    checks.spaceAfterArrowKeepsTheRing = JSON.stringify(notes.ringAfterSpace) === JSON.stringify([c1]);
    // The same after Tab: Tab onto the next card, an arrow on, then Space.
    await clickAndFocus(c0, "the card Tab starts from");
    const tabbed = await tabOntoAnotherCard(c0, "arrow after Tab");
    await pressArrow("ArrowRight");
    await waitForCdp(cdp, `document.querySelector('.asset-card.asset-selected')?.getAttribute('data-asset-id') !== '${tabbed}'`, "the ring moves on from the tabbed card");
    const ringAfterArrow = await selectedCards();
    await pressSpace();
    await settle();
    notes.ringAfterTabArrowSpace = await selectedCards();
    checks.spaceAfterTabAndArrowKeepsTheRing = JSON.stringify(notes.ringAfterTabArrowSpace) === JSON.stringify(ringAfterArrow)
      && (await focusedCard()) === ringAfterArrow[0];

    // ── 4) Keys on a view that is still loading ──
    // The 收藏 list is held back; the sidebar is already on 收藏, the grid
    // still holds the previous view's cards. Enter and the arrows must open
    // nothing and select nothing there.
    await clickAndFocus(c2, "a card of the old view");
    await evaluate(`window.__arm('list')`);
    await clickCenter(cdp, `Array.from(document.querySelectorAll('.main-nav button')).find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === '收藏'))`, { label: "the 收藏 entry" });
    await waitForValue(`window.__gates.listHits >= 1 && document.querySelector('.asset-grid')?.dataset.viewState === 'loading'`, "the 收藏 list held while the grid shows the old cards");
    notes.oldCardsOnScreenWhileLoading = await evaluate(`document.querySelectorAll('.asset-card[data-asset-id]').length`);
    // A focused sidebar button keeps Enter for itself; drop the focus so the
    // gallery's own key handling is what answers.
    await evaluate(`(document.activeElement && document.activeElement.blur && document.activeElement.blur(), true)`);
    await pressEnter();
    await settle();
    notes.viewerAfterEnterWhileLoading = await evaluate(`Boolean(document.querySelector('.image-viewer'))`);
    await pressArrow("ArrowRight");
    await pressArrow("ArrowDown");
    await settle();
    notes.ringWhileLoading = await selectedCards();
    await pressEnter();
    await pressBackspace();
    await settle();
    notes.viewerAfterKeysWhileLoading = await evaluate(`Boolean(document.querySelector('.image-viewer'))`);
    notes.dialogAfterKeysWhileLoading = await evaluate(`Boolean(document.querySelector('[role="alertdialog"]'))`);
    checks.keysOpenNoViewerWhileLoading = notes.viewerAfterEnterWhileLoading === false && notes.viewerAfterKeysWhileLoading === false;
    checks.keysSelectNothingWhileLoading = notes.ringWhileLoading.length === 0;
    checks.keysOpenNoDialogWhileLoading = notes.dialogAfterKeysWhileLoading === false;
    if (notes.viewerAfterKeysWhileLoading || notes.viewerAfterEnterWhileLoading) await pressEscape();
    await evaluate(`window.__disarm('list')`);
    await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 1`, "the 收藏 list lands with its one card");
    // The same keys work once the view is live: pick the card, Enter opens it.
    await clickAndFocus(seeded.favorite, "the favorite on the live 收藏 view");
    await pressEnter();
    await waitForValue(`Boolean(document.querySelector('.image-viewer .viewer-image'))`, "Enter opens the viewer once the view is live");
    await pressEscape();
    await waitForValue(`!document.querySelector('.image-viewer')`, "the viewer closed again");
    await clickCenter(cdp, `Array.from(document.querySelectorAll('.main-nav button')).find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === '所有素材'))`, { label: "the 所有素材 entry" });
    await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && ${JSON.stringify(rest)}.every((id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]'))`, "the root view is back");

    // ── 5) A pending card menu is void when the selection changes ──
    // A menu opens only after the app's version-tree probe. Holding the
    // history request leaves the probe to its own 400 ms limit, so the menu
    // is late and any gesture after the right-click lands while it is pending.
    // The right-click goes to c1, which is not the inspected card (c0 is), so
    // there is no cached history and the probe really runs.
    const menuOnScreen = `Boolean(document.querySelector('.context-menu'))`;
    const rightClickC1 = async () => {
      await clickCenter(cdp, cardSelector(c1), { button: "right", label: "right-click the card" });
      return Date.now();
    };
    const reset = async () => {
      await evaluate(`window.__disarm('history')`);
      if (await evaluate(menuOnScreen)) await pressEscape();
      await waitForValue(`!document.querySelector('.context-menu')`, "no menu left over");
      await clickAndFocus(c0, "the inspected card");
    };
    // Control: nobody interferes, the late menu opens. It also measures how
    // late, so every "no menu" below is asserted at a moment it would be up.
    await clickAndFocus(c0, "the inspected card");
    await evaluate(`window.__arm('history')`);
    const controlSince = await rightClickC1();
    await waitForValue(menuOnScreen, "the control menu opens after the probe");
    notes.controlMenuLatencyMs = Date.now() - controlSince;
    const menuWindowMs = Math.max(900, notes.controlMenuLatencyMs + 500);
    checks.controlMenuOpensWhenNothingChanges = true;
    await reset();
    const waitOutTheProbe = async (since) => {
      const remaining = since + menuWindowMs - Date.now();
      if (remaining > 0) await sleep(remaining); /* e2e-sleep: wait out the 400 ms version-tree probe, then assert that no menu opened */
    };
    const variants = {
      clickAnotherCard: async () => { await clickCenter(cdp, cardSelector(c2), { label: "click another card" }); },
      shiftClickAnotherCard: async () => { await clickCenter(cdp, cardSelector(c3), { modifiers: MOD_SHIFT, label: "shift-click another card" }); },
      arrowKey: async () => { await pressArrow("ArrowRight"); },
      tabKey: async () => {
        // The right-click does not move DOM focus; put it on the card, then Tab on.
        await evaluate(`(() => { const card = ${cardSelector(c1)}; if (card) card.focus({ preventScroll: true }); })()`);
        await tabOntoAnotherCard(c1, "Tab with a pending menu");
      },
      selectAllKey: async () => { await pressSelectAll(); },
      clickOnNothing: async () => { await clickCenter(cdp, `document.querySelector('header.toolbar')`, { label: "click on the toolbar" }); },
    };
    for (const [variant, gesture] of Object.entries(variants)) {
      await evaluate(`window.__arm('history')`);
      const since = await rightClickC1();
      await gesture();
      await waitOutTheProbe(since);
      const menuUp = await evaluate(menuOnScreen);
      notes[`menuAfter_${variant}`] = menuUp;
      checks[`${variant}VoidsThePendingMenu`] = menuUp === false;
      await reset();
    }
    // ── Verdicts and server truth ──
    const problems = Object.entries(checks).filter(([, ok]) => ok !== true).map(([keyName]) => keyName);
    if (problems.length) {
      throw new Error(`operation-target-keyboard checks failed: ${problems.join(", ")} | ${JSON.stringify(notes)}`);
    }
    const trash = (await ctx.api(origin, "GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => asset.id);
    const live = (await ctx.api(origin, "GET", "/api/assets?project=default&limit=250")).assets.map((asset) => asset.id);
    if (JSON.stringify(trash) !== JSON.stringify([pairTarget])) {
      throw new Error(`the Trash must hold ${pairTarget} alone, holds ${JSON.stringify(trash)}`);
    }
    for (const id of ids.filter((value) => value !== pairTarget)) {
      if (!live.includes(id)) throw new Error(`asset ${id} should still be in the library, live=${JSON.stringify(live)}`);
    }
    return { notes, trash };
  });
  return result;
}
