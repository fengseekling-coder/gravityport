// GravityPort React UI flow: the card that takes keyboard focus is the card
// the keyboard acts on. Runs in the real desktop shell and drives the gallery
// with trusted key events (Tab, Enter, Backspace), never synthetic ones.
//
//   1. Click card A, Tab onto card B. The selection ring sits on B, Enter
//      opens B in the viewer (not A), Esc closes it again.
//   2. Click card C, Tab onto card D, press Backspace. The move-to-trash
//      confirmation names D, and after confirming the Trash on the server
//      holds D alone.
//
// Round 1 uses two assets that share one file name and differ in picture, so
// only the identity of the opened image can tell them apart. Round 2 uses
// differently named assets so the dialog text can tell them apart; the server
// check goes by id in both.
import { mkdir } from "node:fs/promises";
import { clickCenter, waitFor as waitForCdp } from "./_cdp.mjs";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "operation-target-keyboard";
export const description = "real desktop keys: click A then Tab onto B -> selection ring on B -> Enter opens B -> Backspace names B in the trash confirmation -> confirming trashes B only (server truth by id)";

const TWIN_NAME = "键盘同名稿.png";
const FIRST_NAME = "键盘焦点甲.png";
const SECOND_NAME = "键盘焦点乙.png";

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
    const cardSelector = (id) => `document.querySelector('.asset-card[data-asset-id="${id}"]')`;
    const selectedCards = () => evaluate(`Array.from(document.querySelectorAll('.asset-card.asset-selected')).map((card) => card.getAttribute('data-asset-id'))`);
    const focusedCard = () => evaluate(`(() => {
      const el = document.activeElement;
      const card = el && el.closest ? el.closest('.asset-card') : null;
      return card ? card.getAttribute('data-asset-id') : '';
    })()`);
    const ids = [seeded.twinOne, seeded.twinTwo, seeded.first, seeded.second];
    await waitForValue(
      `${JSON.stringify(ids)}.every((id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]'))`,
      "the four seeded cards",
    );
    // The grid's DOM order is the Tab order; pairs are read from it, not assumed.
    const domOrder = await evaluate(`Array.from(document.querySelectorAll('.asset-card[data-asset-id]:not(.asset-card-virtual-placeholder)')).map((card) => card.getAttribute('data-asset-id'))`);
    const inOrder = (pair) => domOrder.filter((id) => pair.includes(id));
    const notes = {};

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
        await pressTab();
        await sleep(120);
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
    await sleep(350); /* e2e-sleep: 等查看器从预览图换成原图再读路径 */
    const viewerPath = await evaluate(pathOf(`document.querySelector('.image-viewer .viewer-image')`));
    const targetPaths = await urlsOf(twinTarget);
    const startPaths = await urlsOf(twinStart);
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

    // ── Server truth ──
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
