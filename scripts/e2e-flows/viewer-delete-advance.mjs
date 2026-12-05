// GravityPort desktop-window flow: deleting from the open viewer.
//
// The viewer never falls back to the gallery because of a delete. Deleting
// the picture on screen (toolbar button, Delete key or right-click menu, with
// one card or several selected before the viewer opened) acts on that picture
// alone and the viewer steps to the picture that takes its place: the old
// next one, the previous one after the last, the first of the next page when
// the loaded list ends. Only an empty view closes it. Everything is driven
// with trusted keyboard and pointer input in the real desktop shell; the
// verdicts are what the screen shows (is the viewer open, which picture, which
// counter, which card the inspector names) plus the server's trash by id.
//
//   middle      Delete + confirmation dialog on a middle picture
//   last        the last picture steps back to the previous one
//   only        the only picture closes the viewer (nothing left to show)
//   multi       every card selected with ⌘A inside the viewer: Delete key, toolbar
//               button and right-click menu each trash the shown one alone
//   stack       a stack cover shown in the viewer: confirmation counts the
//               members, the whole stack goes, the viewer steps on
//   hold        a held Delete key (auto-repeat) and repeated presses while a
//               delete is in flight delete one picture per displayed picture
//   trash       restore and permanent delete inside the trash view step on
//   undo        the toast's undo is reachable over the viewer and leaves the
//               viewer on the picture it shows
//   leave-view  five operations that only take a picture out of the current
//               view (mark organized, unfavorite, leave group, leave stack,
//               remove the searched tag) keep the viewer on that picture
//   page-end    the last loaded picture with another page still on the server
//               steps into the next page instead of closing
//
// Every check is recorded; the flow fails at the end listing all of them.
// VDA_ONLY=<scenario,...> narrows a debugging run to the named scenarios.
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { clickCenter, doubleClick, reloadCdpAndWaitForApp } from "./_cdp.mjs";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "viewer-delete-advance";
export const description = "real desktop input: Delete / toolbar / right-click in the open viewer trashes only the shown picture and steps to the next one (last -> previous, only -> closes, page end -> next page); multi-select, held Delete, trash restore + permanent delete, undo, and operations that only leave the view keep the viewer on its picture";

const MOD_CTRL_OR_META = process.platform === "darwin" ? 4 : 2;
const KEY_DELETE = { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 };
const KEY_ESCAPE = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
const KEY_ARROW_LEFT = { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 };

export async function run(ctx) {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    throw new Error(`viewer-delete-advance drives the real desktop shell (darwin/win32), not ${process.platform}`);
  }
  await ctx.prepare();
  return runDesktopShell(ctx, async ({ origin, evaluate, waitForValue, sleep, cdp }) => {
    const checks = [];
    const notes = {};
    const check = (label, ok, detail) => {
      checks.push({ label, ok: ok === true, detail });
    };
    const only = (process.env.VDA_ONLY || "").split(",").filter(Boolean);

    // ── input ──
    const keyDown = (spec, extra = {}) => cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...spec, ...extra });
    const keyUp = (spec) => cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...spec });
    const press = async (spec) => { await keyDown(spec); await keyUp(spec); };
    const api = (method, path, body) => ctx.api(origin, method, path, body);

    // ── server truth ──
    const liveList = async () => (await api("GET", "/api/assets?project=default&limit=250")).assets;
    const trashIds = async () => (await api("GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => asset.id);
    const wipe = async () => {
      const live = (await liveList()).map((asset) => asset.id);
      if (live.length) await api("POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: live });
      await api("DELETE", "/api/trash", { projectId: "default" });
    };

    // ── seeding ──
    const stemOf = (prefix, index) => `${prefix}${String(index).padStart(3, "0")}`;
    // Creates `count` assets named <prefix>001.. in creation order and returns
    // the gallery order (newest first) as [{ id, stem }].
    const seed = async (prefix, count, extra = {}) => {
      const created = [];
      for (let index = 1; index <= count; index += 1) {
        const stem = stemOf(prefix, index);
        // The desktop shell only imports from inside its project roots; the
        // library's own assets folder is one of them.
        const made = await ctx.makePng(`${stem}.png`, [40 + ((index * 37) % 180), 90 + ((index * 53) % 120), 150], { width: 640, height: 480 });
        const sourceDir = join(ctx.libraryDir, "assets", "_flow-sources");
        await mkdir(sourceDir, { recursive: true });
        const imagePath = join(sourceDir, `${stem}.png`);
        await copyFile(made, imagePath);
        const result = await api("POST", "/api/assets/create", {
          projectId: "default",
          imagePath,
          prompt: `viewer delete ${stem}`,
          ...(extra.tags ? { tags: extra.tags } : {}),
        });
        created.push({ id: result.asset.id, stem });
      }
      return created;
    };
    const galleryOrder = async (created) => {
      const byId = new Map(created.map((item) => [item.id, item]));
      return (await liveList()).map((asset) => byId.get(asset.id)).filter(Boolean);
    };
    const installHooks = () => evaluate(`(() => {
      window.__batchDelay = 0;
      window.__pageGate = null;
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String(input.url || '');
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        if (method === 'POST' && url.includes('/api/assets/batch') && window.__batchDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, window.__batchDelay));
        }
        if (method === 'GET' && /\\/api\\/assets\\?/.test(url) && /[?&]cursor=/.test(url) && window.__pageGate) {
          await window.__pageGate.promise;
        }
        return original(input, init);
      };
      return true;
    })()`);
    // A clean library, the page reloaded onto it, hooks installed.
    const fresh = async ({ skipConfirm = true, expectCards } = {}) => {
      await evaluate(`(localStorage.setItem('gravityport.skip-trash-confirm', ${skipConfirm ? "'1'" : "'0'"}), true)`);
      await reloadCdpAndWaitForApp(cdp);
      await installHooks();
      if (expectCards !== undefined) {
        await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === ${expectCards}`, `${expectCards} cards`);
      }
    };

    // ── reading the screen ──
    const viewerState = () => evaluate(`(() => {
      const title = document.querySelector('.viewer-title');
      return {
        open: Boolean(document.querySelector('.image-viewer')),
        name: title?.querySelector('strong')?.textContent || '',
        counter: title?.querySelector('span')?.textContent || '',
      };
    })()`);
    const shownStem = async (items) => {
      const state = await viewerState();
      return items.find((item) => state.name.includes(item.stem))?.stem || "";
    };
    const inspectorText = () => evaluate(`document.querySelector('.details')?.textContent || ''`);
    const ringIds = () => evaluate(`Array.from(document.querySelectorAll('.asset-card.asset-selected')).map((card) => card.getAttribute('data-asset-id'))`);
    const focusedCardId = () => evaluate(`(() => { const el = document.activeElement; const card = el && el.closest ? el.closest('.asset-card') : null; return card ? card.getAttribute('data-asset-id') : ''; })()`);
    const toastText = () => evaluate(`(document.querySelector('.toast')?.textContent || document.querySelector('.viewer-event')?.textContent || '').replace(/\\s+/g, ' ').trim()`);
    const waitUntil = async (expression, ms = 4000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (await evaluate(expression).catch(() => false)) return true;
        await sleep(100); /* e2e-sleep: poll step of a bounded wait whose outcome is recorded, not thrown */
      }
      return false;
    };
    const waitStem = async (items, stem, ms = 4000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if ((await shownStem(items)) === stem) return true;
        await sleep(100); /* e2e-sleep: poll step of a bounded wait whose outcome is recorded, not thrown */
      }
      return false;
    };
    const cardSelector = (id) => `document.querySelector('.asset-card[data-asset-id="${id}"]')`;
    const openViewerOn = async (item, { modifiers = 0 } = {}) => {
      await doubleClick(cdp, cardSelector(item.id), { modifiers, label: `open ${item.stem}` });
      await waitForValue(`Boolean(document.querySelector('.image-viewer .viewer-image'))`, `viewer on ${item.stem}`);
      await waitForValue(`document.querySelector('.viewer-title strong')?.textContent.includes('${item.stem}')`, `viewer names ${item.stem}`);
    };
    const closeViewer = async () => {
      await press(KEY_ESCAPE);
      await waitUntil(`!document.querySelector('.image-viewer')`, 3000);
    };
    const menuItemExpression = (label) => `Array.from(document.querySelectorAll('.context-menu [role="menuitem"]')).find((node) => node.textContent.trim() === ${JSON.stringify(label)})`;
    const viewerMenu = async (label) => {
      await clickCenter(cdp, `document.querySelector('.image-viewer .viewer-stage')`, { button: "right", label: "right-click the picture" });
      await waitForValue(`Boolean(${menuItemExpression(label)})`, `the menu entry ${label}`);
      await clickCenter(cdp, menuItemExpression(label), { label: `menu ${label}` });
    };
    const confirmDialog = async (label) => {
      await waitForValue(`Boolean(document.querySelector('[role="alertdialog"]'))`, "a confirmation dialog");
      await clickCenter(cdp, `Array.from(document.querySelectorAll('[role="alertdialog"] .primary-button')).find((node) => node.textContent.trim() === ${JSON.stringify(label)})`, { label: `confirm ${label}` });
      await waitUntil(`!document.querySelector('[role="alertdialog"]')`, 3000);
    };
    const sameSet = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
    const navRow = (label) => `document.querySelector('.main-nav .nav-row[aria-label="${label}"]')`;
    const scenario = async (label, body) => {
      if (only.length && !only.includes(label)) return;
      try {
        await wipe();
        await body();
      } catch (error) {
        check(`${label}: scenario ran to the end`, false, String(error?.message || error).slice(0, 400));
        // Leave nothing open for the next scenario.
        await evaluate(`(document.querySelector('.image-viewer') && document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`).catch(() => {});
      }
    };
    const delay = (ms) => evaluate(`(window.__batchDelay = ${ms}, true)`);

    // ───────────────────────────────── middle ─────────────────────────────────
    await scenario("middle", async () => {
      const created = await seed("mid", 5);
      await fresh({ skipConfirm: false, expectCards: 5 });
      const order = await galleryOrder(created);
      await openViewerOn(order[1]);
      const before = await viewerState();
      check("middle: opens at 2 / 5", before.counter === "2 / 5", before.counter);
      // The viewer is never taken down and put back up around the delete: the
      // same element stays mounted, so the held previous frame can do its job.
      await evaluate(`(window.__viewerNode = document.querySelector('.image-viewer'), window.__viewerGone = false, new MutationObserver((records) => { for (const record of records) for (const node of record.removedNodes) if (node === window.__viewerNode || (node.contains && node.contains(window.__viewerNode))) window.__viewerGone = true; }).observe(document.body, { childList: true, subtree: true }), true)`);
      await press(KEY_DELETE);
      await waitForValue(`Boolean(document.querySelector('[role="alertdialog"]'))`, "the move-to-trash dialog");
      const dialog = await evaluate(`document.querySelector('[role="alertdialog"]').textContent.replace(/\\s+/g, ' ').trim()`);
      check("middle: the dialog names the shown picture only", dialog.includes(order[1].stem), dialog);
      await confirmDialog("移到回收站");
      const advanced = await waitStem(order, order[2].stem);
      const after = await viewerState();
      check("middle: viewer stays open", after.open, JSON.stringify(after));
      check("middle: shows the old next picture", advanced, JSON.stringify(after));
      check("middle: counter reads 2 / 4", after.counter === "2 / 4", after.counter);
      check("middle: the viewer is never unmounted on the way", (await evaluate(`window.__viewerGone === false && document.querySelector('.image-viewer') === window.__viewerNode`)), "unmounted");
      check("middle: trash holds the shown picture alone", sameSet(await trashIds(), [order[1].id]));
      check("middle: inspector names the new picture", (await inspectorText()).includes(order[2].stem) && !(await inspectorText()).includes(order[1].stem));
      const toast = await toastText();
      check("middle: the toast counts one", toast.includes("已将 1 个素材移到回收站"), toast);
      await closeViewer();
      check("middle: the ring sits on the new picture after closing", sameSet(await ringIds(), [order[2].id]), JSON.stringify(await ringIds()));
      await waitUntil(`document.activeElement && document.activeElement.closest && document.activeElement.closest('.asset-card')`, 2000);
      check("middle: keyboard focus returns to that card", (await focusedCardId()) === order[2].id, await focusedCardId());
    });

    // ───────────────────────────────── last ─────────────────────────────────
    await scenario("last", async () => {
      const created = await seed("lst", 4);
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      await openViewerOn(order[3]);
      await press(KEY_DELETE);
      const advanced = await waitStem(order, order[2].stem);
      const after = await viewerState();
      check("last: viewer stays open", after.open, JSON.stringify(after));
      check("last: shows the previous picture", advanced, JSON.stringify(after));
      check("last: counter reads 3 / 3", after.counter === "3 / 3", after.counter);
      check("last: trash holds the last picture alone", sameSet(await trashIds(), [order[3].id]));
      await closeViewer();
      check("last: the ring sits on the previous picture", sameSet(await ringIds(), [order[2].id]), JSON.stringify(await ringIds()));
    });

    // ───────────────────────────────── only ─────────────────────────────────
    await scenario("only", async () => {
      const created = await seed("one", 1);
      await fresh({ expectCards: 1 });
      await openViewerOn(created[0]);
      await press(KEY_DELETE);
      const closed = await waitUntil(`!document.querySelector('.image-viewer')`, 4000);
      check("only: the viewer closes when nothing is left", closed);
      check("only: the picture is in the trash", sameSet(await trashIds(), [created[0].id]));
      check("only: the gallery is empty", (await evaluate(`document.querySelectorAll('.asset-card[data-asset-id]').length`)) === 0);
    });

    // ───────────────────────────────── multi ─────────────────────────────────
    // Several cards are selected while the viewer is open (⌘/Ctrl+A works
    // there, and a plain double-click on a card collapses the selection, so
    // that is the way a batch gets into the viewer). Each entry (Delete key,
    // toolbar button, right-click menu) must trash the shown picture alone.
    const selectAllInViewer = async () => {
      await keyDown({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, { modifiers: MOD_CTRL_OR_META });
      await keyUp({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
      await sleep(900); /* e2e-sleep: the select-all runs across pages in the background; nothing on screen reports its end */
    };
    for (const entry of ["key", "toolbar", "menu"]) {
      await scenario(`multi-${entry}`, async () => {
        const created = await seed(`mu${entry[0]}`, 6);
        await fresh({ expectCards: 6 });
        const order = await galleryOrder(created);
        await openViewerOn(order[1]);
        if (entry === "key") {
          // Precondition, proven once: ⌘A in the viewer selects every card.
          await selectAllInViewer();
          await closeViewer();
          const selectedBefore = (await ringIds()).length;
          check("multi: ⌘A inside the viewer selects every card", selectedBefore === 6, String(selectedBefore));
          await openViewerOn(order[1]);
        }
        await selectAllInViewer();
        const state = await viewerState();
        check(`multi-${entry}: the viewer shows the second`, state.counter === "2 / 6", state.counter);
        if (entry === "key") await press(KEY_DELETE);
        else if (entry === "toolbar") {
          await clickCenter(cdp, `Array.from(document.querySelectorAll('header.toolbar button')).find((node) => node.textContent.trim() === '移到回收站')`, { label: "toolbar trash button" });
        } else await viewerMenu("移到回收站");
        const advanced = await waitStem(order, order[2].stem);
        const after = await viewerState();
        check(`multi-${entry}: viewer stays open`, after.open, JSON.stringify(after));
        check(`multi-${entry}: shows the old next picture`, advanced, JSON.stringify(after));
        check(`multi-${entry}: counter reads 2 / 5`, after.counter === "2 / 5", after.counter);
        check(`multi-${entry}: only the shown picture is in the trash`, sameSet(await trashIds(), [order[1].id]), `${(await trashIds()).length} in the trash`);
        const toast = await toastText();
        check(`multi-${entry}: the toast counts one`, toast.includes("已将 1 个素材移到回收站"), toast);
        await closeViewer();
        check(`multi-${entry}: the selection is the new picture alone`, sameSet(await ringIds(), [order[2].id]), JSON.stringify(await ringIds()));
      });
    }

    // ───────────────────────────────── stack ─────────────────────────────────
    // The viewer can show a stack's cover (inspector button on a selected
    // stack card). Deleting it keeps the existing rule: the whole stack goes
    // and the confirmation always asks, naming the number of assets; then the
    // viewer steps on like any other delete.
    await scenario("stack", async () => {
      const plainOne = await seed("stpa", 1);
      const members = await seed("stma", 3);
      const plainTwo = await seed("stpb", 1);
      await api("POST", "/api/asset-stacks", { projectId: "default", assetIds: members.map((item) => item.id), coverAssetId: members[2].id });
      await fresh({ expectCards: 3 });
      const domOrder = await evaluate(`Array.from(document.querySelectorAll('.asset-card[data-asset-id]')).map((card) => card.getAttribute('data-asset-id'))`);
      const stackIndex = domOrder.indexOf(members[2].id);
      check("stack: the stack card is on the grid", stackIndex >= 0, JSON.stringify(domOrder));
      await clickCenter(cdp, cardSelector(members[2].id), { label: "the stack card" });
      await waitUntil(`Boolean(document.querySelector('.details .summary-preview, .details .summary-image'))`, 3000);
      await clickCenter(cdp, `document.querySelector('.details .summary-preview, .details .summary-image')`, { label: "open the cover in the viewer" });
      await waitForValue(`Boolean(document.querySelector('.image-viewer .viewer-image'))`, "viewer on the stack cover");
      await press(KEY_DELETE);
      await waitForValue(`Boolean(document.querySelector('[role="alertdialog"]'))`, "the stack trash confirmation (even with the reminder off)");
      const dialog = await evaluate(`document.querySelector('[role="alertdialog"]').textContent.replace(/\\s+/g, ' ').trim()`);
      check("stack: the dialog counts the three assets", dialog.includes("3 个素材"), dialog);
      await confirmDialog("移到回收站");
      const rest = domOrder.filter((id) => id !== members[2].id);
      const expectedId = domOrder[stackIndex + 1] ?? domOrder[stackIndex - 1];
      const expectedStem = [...plainOne, ...plainTwo, ...members].find((item) => item.id === expectedId)?.stem || "";
      const advanced = await waitStem([...plainOne, ...plainTwo], expectedStem, 4000);
      const after = await viewerState();
      check("stack: viewer stays open", after.open, JSON.stringify(after));
      check("stack: shows the card that took the stack's place", advanced, `${JSON.stringify(after)} expected ${expectedStem}`);
      const expectedPosition = Math.min(stackIndex + 1, rest.length);
      check("stack: counter counts the remaining cards", after.counter === `${expectedPosition} / ${rest.length}`, after.counter);
      check("stack: every member is in the trash", sameSet(await trashIds(), members.map((item) => item.id)), JSON.stringify(await trashIds()));
      const toast = await toastText();
      check("stack: the toast counts three", toast.includes("已将 3 个素材移到回收站"), toast);
      await closeViewer();
    });

    // ───────────────────────────────── hold ─────────────────────────────────
    await scenario("hold", async () => {
      const created = await seed("hld", 9);
      await fresh({ expectCards: 9 });
      const order = await galleryOrder(created);
      await openViewerOn(order[0]);
      // Phase 1: the delete request is slow (600 ms). A burst of presses, held
      // and repeated, lands while it is in flight: none of them may queue.
      await delay(600);
      await keyDown(KEY_DELETE);
      for (let index = 0; index < 5; index += 1) {
        await sleep(40); /* e2e-sleep: auto-repeat cadence of a held key */
        await keyDown(KEY_DELETE, { autoRepeat: true });
      }
      await keyUp(KEY_DELETE);
      await press(KEY_DELETE);
      const firstAdvanced = await waitStem(order, order[1].stem, 5000);
      await sleep(900); /* e2e-sleep: any queued second delete would have landed by now */
      const afterBurst = await viewerState();
      check("hold: viewer stays open after the burst", afterBurst.open, JSON.stringify(afterBurst));
      check("hold: the burst moved on to the next picture", firstAdvanced, JSON.stringify(afterBurst));
      check("hold: the burst deleted one picture only", sameSet(await trashIds(), [order[0].id]), JSON.stringify(await trashIds()));
      check("hold: counter reads 1 / 8", afterBurst.counter === "1 / 8", afterBurst.counter);
      // Phase 2: the key stays down for 3 s with a 200 ms request: one picture
      // per displayed picture, never a gap in the trash.
      await delay(200);
      await keyDown(KEY_DELETE);
      const holdUntil = Date.now() + 3000;
      while (Date.now() < holdUntil) {
        await sleep(30); /* e2e-sleep: auto-repeat cadence of a held key */
        await keyDown(KEY_DELETE, { autoRepeat: true });
      }
      await keyUp(KEY_DELETE);
      await sleep(900); /* e2e-sleep: let the last in-flight delete land */
      const trashed = new Set(await trashIds());
      const prefix = order.filter((item) => trashed.has(item.id));
      const contiguous = prefix.every((item, index) => item.id === order[index].id);
      const afterHold = await viewerState();
      notes.holdDeleted = prefix.length;
      check("hold: the held key deleted several pictures", prefix.length >= 3, String(prefix.length));
      check("hold: the trash is an unbroken run from the first picture", contiguous && prefix.length === trashed.size, JSON.stringify(prefix.map((item) => item.stem)));
      if (prefix.length < order.length) {
        check("hold: viewer still open on the next undeleted picture", afterHold.open && afterHold.name.includes(order[prefix.length].stem), JSON.stringify(afterHold));
      }
    });

    // ───────────────────────────────── trash ─────────────────────────────────
    await scenario("trash", async () => {
      const created = await seed("trs", 5);
      await fresh({ expectCards: 5 });
      await api("POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: created.map((item) => item.id) });
      await clickCenter(cdp, navRow("回收站"), { label: "the trash view" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 5`, "five trashed cards");
      const trashOrder = (await api("GET", "/api/assets?project=default&trash=1&limit=250")).assets
        .map((asset) => created.find((item) => item.id === asset.id)).filter(Boolean);
      // Restore the second: the viewer stays on the old next picture.
      await openViewerOn(trashOrder[1]);
      await viewerMenu("恢复");
      const restoredAdvanced = await waitStem(trashOrder, trashOrder[2].stem);
      const afterRestore = await viewerState();
      check("trash: restore keeps the viewer open", afterRestore.open, JSON.stringify(afterRestore));
      check("trash: restore shows the old next picture", restoredAdvanced, JSON.stringify(afterRestore));
      check("trash: restore counter reads 2 / 4", afterRestore.counter === "2 / 4", afterRestore.counter);
      check("trash: the restored picture is live again", (await liveList()).some((asset) => asset.id === trashOrder[1].id));
      // Permanently delete the shown one: confirm, then step on.
      await viewerMenu("永久删除");
      await confirmDialog("永久删除");
      const deletedAdvanced = await waitStem(trashOrder, trashOrder[3].stem);
      const afterDelete = await viewerState();
      check("trash: permanent delete keeps the viewer open", afterDelete.open, JSON.stringify(afterDelete));
      check("trash: permanent delete shows the old next picture", deletedAdvanced, JSON.stringify(afterDelete));
      check("trash: permanent delete counter reads 2 / 3", afterDelete.counter === "2 / 3", afterDelete.counter);
      check("trash: the permanently deleted picture is gone from the trash", !(await trashIds()).includes(trashOrder[2].id));
      // The last one in the trash steps back.
      await press(KEY_ARROW_LEFT);
      await press(KEY_ARROW_LEFT);
      await waitStem(trashOrder, trashOrder[4].stem);
      await viewerMenu("永久删除");
      await confirmDialog("永久删除");
      const backAdvanced = await waitStem(trashOrder, trashOrder[3].stem);
      check("trash: permanent delete of the last steps back", backAdvanced, JSON.stringify(await viewerState()));
      await closeViewer();
    });

    // ───────────────────────────────── undo ─────────────────────────────────
    await scenario("undo", async () => {
      const created = await seed("und", 5);
      await fresh({ expectCards: 5 });
      const order = await galleryOrder(created);
      await openViewerOn(order[1]);
      await press(KEY_DELETE);
      await waitStem(order, order[2].stem);
      const undoVisible = await waitUntil(`Boolean(document.querySelector('.toast .toast-action'))`, 3000);
      check("undo: the undo button is on screen over the viewer", undoVisible);
      if (undoVisible) {
        await clickCenter(cdp, `document.querySelector('.toast .toast-action')`, { label: "undo" });
        const restored = await waitUntil(`(() => document.querySelector('.viewer-title span')?.textContent === '3 / 5')()`, 5000);
        const after = await viewerState();
        check("undo: viewer stays open", after.open, JSON.stringify(after));
        check("undo: the viewer stays on the picture it shows", after.name.includes(order[2].stem), JSON.stringify(after));
        check("undo: the counter counts the restored picture", restored, after.counter);
        check("undo: the trash is empty again", (await trashIds()).length === 0);
      }
    });

    // ───────────────────────────── leave-view operations ─────────────────────────────
    const stays = async (label, items, shownItem, expectedCounter) => {
      await sleep(700); /* e2e-sleep: the sync that follows the operation has landed by now; assert it did not move the viewer */
      const state = await viewerState();
      check(`${label}: viewer stays open`, state.open, JSON.stringify(state) + (state.open ? "" : ` sync=${JSON.stringify(await evaluate("window.__mosaLibrarySync?.stats() || null"))} query=${JSON.stringify(await evaluate("document.querySelector('input[placeholder=\"搜索素材\"]')?.value ?? null"))}`));
      check(`${label}: still the same picture`, state.name.includes(shownItem.stem), JSON.stringify(state));
      if (expectedCounter) check(`${label}: counter unchanged`, state.counter === expectedCounter, state.counter);
      void items;
    };
    await scenario("leave-sorted", async () => {
      const created = await seed("srt", 4);
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      await clickCenter(cdp, navRow("待整理"), { label: "待整理" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 4`, "four unorganized cards");
      await openViewerOn(order[1]);
      await viewerMenu("标为已整理");
      await stays("leave-sorted", order, order[1], "2 / 4");
      await closeViewer();
      await waitUntil(`document.querySelectorAll('.asset-card[data-asset-id]').length === 3`, 3000);
      check("leave-sorted: the card leaves the view once the viewer is closed", (await evaluate(`document.querySelectorAll('.asset-card[data-asset-id]').length`)) === 3);
    });
    await scenario("leave-favorite", async () => {
      const created = await seed("fav", 4);
      for (const item of created) await api("POST", `/api/assets/default/${encodeURIComponent(item.id)}/favorite`);
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      await clickCenter(cdp, navRow("收藏"), { label: "收藏" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 4`, "four favorites");
      await openViewerOn(order[1]);
      await viewerMenu("取消收藏");
      await stays("leave-favorite", order, order[1], "2 / 4");
      await closeViewer();
      await waitUntil(`document.querySelectorAll('.asset-card[data-asset-id]').length === 3`, 3000);
      check("leave-favorite: the card leaves the view once the viewer is closed", (await evaluate(`document.querySelectorAll('.asset-card[data-asset-id]').length`)) === 3);
    });
    await scenario("leave-group", async () => {
      const created = await seed("grp", 4);
      await api("POST", "/api/groups", { projectId: "default", name: "删除前进组" });
      await api("POST", "/api/assets/batch", { action: "group", projectId: "default", assetIds: created.map((item) => item.id), group: "删除前进组" });
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      await clickCenter(cdp, `document.querySelector('nav[aria-label="我的分组"] [aria-label="删除前进组"]')`, { label: "the group" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 4`, "four grouped cards");
      await openViewerOn(order[1]);
      await viewerMenu("移出分组");
      await stays("leave-group", order, order[1], "2 / 4");
      await closeViewer();
      await waitUntil(`document.querySelectorAll('.asset-card[data-asset-id]').length === 3`, 3000);
      check("leave-group: the card leaves the view once the viewer is closed", (await evaluate(`document.querySelectorAll('.asset-card[data-asset-id]').length`)) === 3);
    });
    await scenario("leave-stack", async () => {
      const created = await seed("stk", 4);
      const stack = await api("POST", "/api/asset-stacks", { projectId: "default", assetIds: created.map((item) => item.id), coverAssetId: created[0].id });
      await fresh({ expectCards: 1 });
      await doubleClick(cdp, `document.querySelector('.asset-card[data-asset-id]')`, { label: "the stack card" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 4`, "four stack members");
      const inside = await liveList();
      void inside;
      void stack;
      const order = await evaluate(`Array.from(document.querySelectorAll('.asset-card[data-asset-id]')).map((card) => card.getAttribute('data-asset-id'))`)
        .then((ids) => ids.map((id) => created.find((item) => item.id === id)).filter(Boolean));
      await openViewerOn(order[1]);
      await viewerMenu("移出堆叠");
      await stays("leave-stack", order, order[1], "2 / 4");
      await closeViewer();
      await waitUntil(`document.querySelectorAll('.asset-card[data-asset-id]').length === 3`, 3000);
      check("leave-stack: the card leaves the stack once the viewer is closed", (await evaluate(`document.querySelectorAll('.asset-card[data-asset-id]').length`)) === 3);
    });
    await scenario("leave-tag", async () => {
      const created = await seed("tag", 4, { tags: ["删前进标签"] });
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      await clickCenter(cdp, `document.querySelector('input[placeholder="搜索素材"]')`, { label: "search box" });
      await cdp.send("Input.insertText", { text: "删前进标签" });
      // The search applies after its debounce and closes an open viewer when
      // it lands; every card carries the tag, so the grid looks the same
      // before and after. Let it settle before opening anything.
      await sleep(1200); /* e2e-sleep: search debounce plus the reload it triggers; nothing on screen marks its end */
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 4`, "four tagged cards");
      await openViewerOn(order[1]);
      const chipRemove = `Array.from(document.querySelectorAll('.details .tags > .tag-chip')).find((chip) => chip.textContent.includes('删前进标签'))?.querySelector('button')`;
      const chipThere = await waitUntil(`Boolean(${chipRemove})`, 3000);
      check("leave-tag: the inspector offers the tag beside the viewer", chipThere);
      if (chipThere) {
        await evaluate(`${chipRemove}.focus()`);
        await clickCenter(cdp, chipRemove, { label: "remove the tag" });

        await stays("leave-tag", order, order[1], "2 / 4");
        await closeViewer();
        await waitUntil(`document.querySelectorAll('.asset-card[data-asset-id]').length === 3`, 3000);
        check("leave-tag: the card leaves the search once the viewer is closed", (await evaluate(`document.querySelectorAll('.asset-card[data-asset-id]').length`)) === 3);
      }
    });

    // ───────────────────────────────── page end ─────────────────────────────────
    await scenario("page-end", async () => {
      const created = await seed("pge", 102);
      await fresh({ expectCards: 100 });
      const order = await galleryOrder(created);
      // The first picture, then ArrowLeft wraps to the last LOADED one (100 of
      // 100) while two more still wait on the server's next page.
      await openViewerOn(order[0]);
      await press(KEY_ARROW_LEFT);
      const atEnd = await waitStem(order, order[99].stem);
      const endState = await viewerState();
      check("page-end: the viewer is on the last loaded picture", atEnd && endState.counter === "100 / 100", JSON.stringify(endState));
      await press(KEY_DELETE);
      const advanced = await waitStem(order, order[100].stem, 8000);
      const after = await viewerState();
      check("page-end: viewer stays open", after.open, JSON.stringify(after));
      check("page-end: steps into the next page", advanced, JSON.stringify(after));
      check("page-end: counter reads 100 / 101", after.counter === "100 / 101", after.counter);
      check("page-end: the last loaded picture alone is in the trash", sameSet(await trashIds(), [order[99].id]), JSON.stringify(await trashIds()));
      await closeViewer();
    });

    // ───────────────────────────────── verdict ─────────────────────────────────
    const failed = checks.filter((entry) => !entry.ok);
    const summary = { checked: checks.length, failed: failed.length, notes };
    if (failed.length) {
      throw new Error(`viewer-delete-advance: ${failed.length} of ${checks.length} checks failed:\n${failed.map((entry) => `  - ${entry.label}${entry.detail ? ` | ${entry.detail}` : ""}`).join("\n")}\n${JSON.stringify(summary)}`);
    }
    return summary;
  });
}
