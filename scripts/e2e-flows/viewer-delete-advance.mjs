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
//   became-cover  another window makes the shown picture a stack's cover:
//               Delete still takes that picture alone
//   became-only-card  the same with the stack as the only card: paging around
//               and the inspector thumbnail do not widen the target either
//   dialog-keys  arrows, Delete and select-all do not reach the cards behind a
//               stack's trash confirmation
//   back-in-view  the shown picture leaves the group and returns: a selection
//               made in between stands
//   inspector-open  a picture opened from the inspector with nothing picked
//               can be deleted
//   hold        a held Delete key (auto-repeat) and repeated presses while a
//               delete is in flight delete one picture per displayed picture
//   trash       restore and permanent delete inside the trash view step on
//   undo        the toast's undo is reachable over the viewer and leaves the
//               viewer on the picture it shows
//   leave-view  five operations that only take a picture out of the current
//               view (mark organized, unfavorite, leave group, leave stack,
//               remove the searched tag) keep the viewer on that picture
//   slow-image  previews and thumbnails are held back (Fetch.enable) while Delete
//               is held down: every picture the delete request names was
//               already drawn in the viewer (an underlay or the picture, never
//               just the held previous frame)
//   slow-burst  presses that land while the picture that took the deleted one's
//               place is still loading delete nothing
//   page-end    the last loaded picture with another page still on the server
//               steps into the next page instead of closing
//
// Every check is recorded; the flow fails at the end listing all of them.
// VDA_ONLY=<scenario,...> narrows a debugging run to the named scenarios.
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clickCenter, doubleClick, reloadCdpAndWaitForApp } from "./_cdp.mjs";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "viewer-delete-advance";
export const description = "real desktop input: Delete / toolbar / right-click in the open viewer trashes only the shown picture and steps to the next one (last -> previous, only -> closes, page end -> next page); multi-select, held Delete, trash restore + permanent delete, undo, and operations that only leave the view keep the viewer on its picture";

const MOD_CTRL_OR_META = process.platform === "darwin" ? 4 : 2;
const KEY_DELETE = { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 };
const KEY_ESCAPE = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
const KEY_ARROW_LEFT = { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 };
const KEY_ARROW_RIGHT = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };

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
    // Leaves nothing behind: live and trashed rows (a version parent only goes
    // once its child has) are cleared round by round, and the end state is
    // read back from the server, never assumed.
    const wipe = async () => {
      for (let round = 0; round < 6; round += 1) {
        const live = (await liveList()).map((asset) => asset.id);
        if (live.length) await api("POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: live });
        await api("DELETE", "/api/trash", { projectId: "default" });
        if (!(await liveList()).length && !(await trashIds()).length) return;
      }
      throw new Error(`wipe: the library is not empty after 6 rounds (${(await liveList()).length} live, ${(await trashIds()).length} trashed)`);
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
    // Page-side hooks. `__writes` logs every write request with what the screen
    // showed when it left (title, whether the previous frame still covered the
    // stage); `__rules` holds, delays or refuses chosen requests by name:
    // hold-before (not sent until released), hold-after (sent, the answer is
    // kept back until released), fail (the first `times` hits are refused).
    const installHooks = () => evaluate(`(() => {
      window.__batchDelay = 0;
      window.__rules = new Map();
      window.__writes = [];
      window.__trashLog = [];
      window.__inflightWrites = 0;
      window.__holdRule = (name, test, mode, times) => {
        let release;
        const promise = new Promise((resolve) => { release = resolve; });
        window.__rules.set(name, { test, mode, times: times || 0, hits: 0, promise, release });
      };
      window.__releaseRule = (name) => { window.__rules.get(name)?.release(); };
      window.__releaseAll = () => { window.__rules.forEach((rule) => rule.release()); window.__rules.clear(); };
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String(input.url || '');
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const body = String((init && init.body) || '');
        const isWrite = method !== 'GET' && !url.includes('/api/gallery-rows');
        if (isWrite) {
          const visible = (node) => node.isConnected && getComputedStyle(node).visibility !== 'hidden';
          const drawn = (node) => node.tagName === 'CANVAS' ? node.width > 1 : node.complete && node.naturalWidth > 1;
          const parts = Array.from(document.querySelectorAll('.image-viewer .viewer-stage .viewer-image, .image-viewer .viewer-stage .viewer-underlay'));
          const entry = {
            method, url, body,
            name: document.querySelector('.viewer-title strong')?.textContent || '',
            shown: parts.some((node) => visible(node) && drawn(node)),
            held: Array.from(document.querySelectorAll('.image-viewer .viewer-held')).some(visible),
          };
          window.__writes.push(entry);
          if (method === 'POST' && url.includes('/api/assets/batch') && body.includes('trash')) window.__trashLog.push(entry);
        }
        if (method === 'POST' && url.includes('/api/assets/batch') && window.__batchDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, window.__batchDelay));
        }
        let holdAfter = null;
        for (const [name, rule] of window.__rules) {
          if (!rule.test(url, method, body)) continue;
          rule.hits += 1;
          if (rule.mode === 'fail' && rule.hits <= rule.times) throw new TypeError('request refused by rule ' + name);
          if (rule.mode === 'hold-before') await rule.promise;
          if (rule.mode === 'hold-after') holdAfter = rule;
        }
        if (isWrite) window.__inflightWrites += 1;
        try {
          const response = await original(input, init);
          if (holdAfter) await holdAfter.promise;
          return response;
        } finally {
          if (isWrite) window.__inflightWrites -= 1;
        }
      };
      return true;
    })()`);
    // Rule helpers: `test` is page-side source of (url, method, body) => boolean.
    const holdRule = (ruleName, testSource, mode, times = 0) => evaluate(`(window.__holdRule(${JSON.stringify(ruleName)}, ${testSource}, ${JSON.stringify(mode)}, ${times}), true)`);
    const releaseRule = (ruleName) => evaluate(`(window.__releaseRule(${JSON.stringify(ruleName)}), true)`);
    const ruleHits = (ruleName) => evaluate(`window.__rules.get(${JSON.stringify(ruleName)})?.hits || 0`);
    const bodyHas = (id) => `(u, m, b) => b.includes(${JSON.stringify(id)})`;
    const pageRequest = `(u, m) => m === 'GET' && u.includes('/api/assets?') && /[?&]cursor=/.test(u)`;
    // Write requests the page sent, by kind, with the ids their body names.
    const writesOf = async (kind) => {
      const all = await evaluate(`window.__writes || []`);
      const pick = {
        trash: (w) => w.url.includes('/api/assets/batch') && w.body.includes('"trash"'),
        restore: (w) => w.url.includes('/restore') || (w.url.includes('/api/assets/batch') && w.body.includes('"restore"')),
        permanent: (w) => w.url.includes('/permanent'),
      }[kind];
      return all.filter(pick).map((w) => {
        let ids = [];
        try { ids = JSON.parse(w.body).assetIds || []; } catch { /* no body */ }
        if (!ids.length) { const found = /\/api\/assets\/[^/]+\/([^/]+)\/(?:restore|permanent)/.exec(w.url); if (found) ids = [decodeURIComponent(found[1])]; }
        return { ...w, ids };
      });
    };
    const settleWrites = (ms = 6000) => waitUntil(`(window.__inflightWrites || 0) === 0`, ms);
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
    // The previous picture's last frame is gone from the stage: nothing but the
    // shown picture's own layers is visible (a title can change while the old
    // frame still covers the stage).
    const frameCleared = `!Array.from(document.querySelectorAll('.image-viewer .viewer-held')).some((node) => getComputedStyle(node).visibility !== 'hidden')`;
    const waitStem = async (items, stem, ms = 4000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if ((await shownStem(items)) === stem && await evaluate(frameCleared).catch(() => false)) return true;
        await sleep(100); /* e2e-sleep: poll step of a bounded wait whose outcome is recorded, not thrown */
      }
      return false;
    };
    const titleHas = (stem) => `document.querySelector('.viewer-title strong')?.textContent.includes('${stem}')`;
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
        // Whatever the scenario started has landed before the next one begins.
        const quiet = await settleWrites(8000);
        check(`${label}: every request it sent has settled`, quiet);
      } catch (error) {
        check(`${label}: scenario ran to the end`, false, String(error?.message || error).slice(0, 400));
        // Leave nothing open for the next scenario (the key handler listens on window).
        await evaluate(`(document.querySelector('.image-viewer') && window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true)`).catch(() => {});
      } finally {
        await evaluate(`(window.__releaseAll && window.__releaseAll(), true)`).catch(() => {});
        await settleWrites(8000);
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
      await waitForValue("window.__mosaLibrarySync.selection().keys.length === 6", "all six viewer targets selected");
    };
    for (const entry of ["key", "toolbar", "menu"]) {
      await scenario(`multi-${entry}`, async () => {
        const created = await seed(`mu${entry[0]}`, 6);
        await fresh({ expectCards: 6 });
        const order = await galleryOrder(created);
        await openViewerOn(order[1]);
        // Precondition, proven for each entry: ⌘A in the viewer really selects
        // every card, so the batch is there for the delete to ignore.
        await selectAllInViewer();
        await closeViewer();
        const selectedBefore = (await ringIds()).length;
        check(`multi-${entry}: ⌘A inside the viewer selects every card (precondition)`, selectedBefore === 6, String(selectedBefore));
        await openViewerOn(order[1]);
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
      const writes = await writesOf("trash");
      const scope = writes.length === 1 ? JSON.parse(writes[0].body).scope : null;
      check("stack: one write, every member verified as part of the shown stack", Boolean(scope)
        && Object.keys(scope.stackOf || {}).length === 3 && new Set(Object.values(scope.stackOf)).size === 1, JSON.stringify(scope));
      const toast = await toastText();
      check("stack: the toast counts three", toast.includes("已将 3 个素材移到回收站"), toast);
      await closeViewer();
    });

    // Another window changes what the shown card stands for. The open picture
    // stays only itself, and never replaces a selection made in the meantime.
    const syncBaseline = () => evaluate("window.__mosaLibrarySync.baseline()");
    const syncedPast = (baseline) => waitForValue(`window.__mosaLibrarySync.baseline() > ${baseline}`, "the other window's change has arrived");
    await scenario("became-cover", async () => {
      const created = await seed("bcv", 4);
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      await openViewerOn(order[1]);
      const baseline = await syncBaseline();
      await api("POST", "/api/asset-stacks", { projectId: "default", assetIds: [order[1].id, order[3].id], coverAssetId: order[1].id });
      await syncedPast(baseline);
      await waitForValue(`document.querySelector('.viewer-title span')?.textContent === '2 / 3'`, "the other member folded into the stack");
      check("became-cover: the viewer keeps the picture", (await shownStem(order)) === order[1].stem, JSON.stringify(await viewerState()));
      await press(KEY_DELETE);
      const advanced = await waitUntil(`!${titleHas(order[1].stem)}`, 4000);
      check("became-cover: the viewer steps on without asking", advanced, JSON.stringify(await viewerState()));
      check("became-cover: only the shown picture is in the trash", sameSet(await trashIds(), [order[1].id]), JSON.stringify(await trashIds()));
      await closeViewer();
    });
    await scenario("became-only-card", async () => {
      // The stack is the one card left, so paging wraps around to its cover:
      // the picture never changes, and neither does what Delete acts on.
      const created = await seed("boc", 2);
      await fresh({ expectCards: 2 });
      const order = await galleryOrder(created);
      await openViewerOn(order[0]);
      const baseline = await syncBaseline();
      await api("POST", "/api/asset-stacks", { projectId: "default", assetIds: [order[0].id, order[1].id], coverAssetId: order[0].id });
      await syncedPast(baseline);
      await waitForValue(`document.querySelector('.viewer-title span')?.textContent === '1 / 1'`, "the stack is the only card");
      await press(KEY_ARROW_RIGHT);
      await clickCenter(cdp, `document.querySelector('.details .summary-image')`, { label: "the inspector thumbnail beside the viewer" });
      check("became-only-card: still the same picture", (await shownStem(order)) === order[0].stem, JSON.stringify(await viewerState()));
      await press(KEY_DELETE);
      const moved = await waitUntil(`!${titleHas(order[0].stem)}`, 4000);
      const asked = await evaluate(`Boolean(document.querySelector('[role="alertdialog"]'))`);
      check("became-only-card: Delete takes that picture alone, without asking", moved && !asked && sameSet(await trashIds(), [order[0].id]), JSON.stringify({ asked, trash: await trashIds() }));
      await closeViewer();
    });
    await scenario("dialog-keys", async () => {
      const members = await seed("dks", 2);
      await seed("dkp", 2);
      await api("POST", "/api/asset-stacks", { projectId: "default", assetIds: members.map((item) => item.id), coverAssetId: members[0].id });
      await fresh({ expectCards: 3 });
      await clickCenter(cdp, cardSelector(members[0].id), { button: "right", label: "right-click the stack" });
      await waitForValue(`Boolean(${menuItemExpression("移到回收站")})`, "the stack menu");
      // ⌘A is an entry of menus: it works while one is open.
      await keyDown({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, { modifiers: MOD_CTRL_OR_META });
      await keyUp({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
      const all = await waitUntil("window.__mosaLibrarySync.selection().keys.length === 3", 3000);
      check("dialog-keys: select all works while a menu is open", all, JSON.stringify(await evaluate("window.__mosaLibrarySync.selection()")));
      await press(KEY_ESCAPE);
      await press(KEY_ESCAPE);
      await clickCenter(cdp, cardSelector(members[0].id), { button: "right", label: "right-click the stack again" });
      await waitForValue(`Boolean(${menuItemExpression("移到回收站")})`, "the stack menu again");
      await clickCenter(cdp, menuItemExpression("移到回收站"), { label: "trash the stack" });
      await waitForValue(`Boolean(document.querySelector('[role="alertdialog"]'))`, "the stack confirmation");
      const before = await evaluate("window.__mosaLibrarySync.selection()");
      for (const key of [KEY_ARROW_LEFT, KEY_ARROW_RIGHT, KEY_DELETE]) await press(key);
      await keyDown({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, { modifiers: MOD_CTRL_OR_META });
      await keyUp({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
      const after = await evaluate("window.__mosaLibrarySync.selection()");
      check("dialog-keys: the cards behind the confirmation do not react", JSON.stringify(after) === JSON.stringify(before), JSON.stringify({ before, after }));
      await press(KEY_ESCAPE);
      const closed = await waitUntil(`!document.querySelector('[role="alertdialog"]')`, 3000);
      check("dialog-keys: nothing was deleted", closed && (await trashIds()).length === 0 && (await writesOf("trash")).length === 0, JSON.stringify(await trashIds()));
    });
    await scenario("back-in-view", async () => {
      const created = await seed("biv", 3);
      const setGroup = (ids, group) => api("POST", "/api/assets/batch", { action: "group", projectId: "default", assetIds: ids, group });
      await api("POST", "/api/groups", { projectId: "default", name: "返回视图组" });
      await setGroup(created.map((item) => item.id), "返回视图组");
      await fresh({ expectCards: 3 });
      const order = await galleryOrder(created);
      await clickCenter(cdp, `document.querySelector('nav[aria-label="我的分组"] [aria-label="返回视图组"]')`, { label: "the group" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 3`, "three grouped cards");
      await openViewerOn(order[0]);
      let baseline = await syncBaseline();
      await setGroup([order[0].id], "");
      await syncedPast(baseline);
      await keyDown({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, { modifiers: MOD_CTRL_OR_META });
      await keyUp({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
      await waitForValue("window.__mosaLibrarySync.selection().keys.length === 2", "the two pictures still in the group selected");
      baseline = await syncBaseline();
      await setGroup([order[0].id], "返回视图组");
      await syncedPast(baseline);
      check("back-in-view: the viewer keeps the picture", (await shownStem(order)) === order[0].stem, JSON.stringify(await viewerState()));
      const keys = await evaluate("window.__mosaLibrarySync.selection().keys");
      check("back-in-view: the newer selection stands", sameSet(keys, [order[1], order[2]].map((item) => `a:${item.id}`)), JSON.stringify(keys));
      await closeViewer();
    });
    await scenario("inspector-open", async () => {
      const created = await seed("iop", 3);
      await fresh({ expectCards: 3 });
      const order = await galleryOrder(created);
      await clickCenter(cdp, cardSelector(order[1].id), { label: "the second card" });
      await press(KEY_ESCAPE);
      await waitForValue(`(({ keys, focus, selected }) => !keys.length && !focus && !selected)(window.__mosaLibrarySync.selection()) && Boolean(document.querySelector('.details .summary-image'))`, "the inspector with nothing picked");
      await clickCenter(cdp, `document.querySelector('.details .summary-image')`, { label: "open from the inspector" });
      await waitForValue(`(() => { const img = document.querySelector('.image-viewer .viewer-image'); return Boolean(img && img.complete && img.naturalWidth > 1); })()`, "a picture in the viewer");
      const stem = await shownStem(order);
      const [shown] = order;
      check("inspector-open: the viewer opens the first card, the one the inspector shows", stem === shown.stem, stem);
      await press(KEY_DELETE);
      const advanced = await waitUntil(`!${titleHas(stem)}`, 4000);
      check("inspector-open: Delete acts on the picture opened from the inspector", advanced && sameSet(await trashIds(), [shown.id]), `${stem} ${JSON.stringify(await trashIds())}`);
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
      const lastGone = await (async () => {
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          if (!(await trashIds()).includes(trashOrder[4].id)) return true;
          await sleep(150); /* e2e-sleep: poll step of a bounded wait whose outcome is recorded, not thrown */
        }
        return false;
      })();
      check("trash: the server confirms the last picture is permanently gone", lastGone, JSON.stringify(await trashIds()));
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

    // ───────────────────────────────── slow images ─────────────────────────────────
    // Previews and thumbnails are held back by the shell's network layer.
    const slow = { delay: 0, paused: 0 };
    const slowImages = async () => {
      await cdp.send("Network.enable");
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      await cdp.send("Fetch.enable", { patterns: ["*/previews/*", "*/thumbnails/*", "*/mediums/*", "*/images/*"].map((urlPattern) => ({ urlPattern, requestStage: "Request" })) });
      return cdp.onEvent((message) => {
        if (message.method !== "Fetch.requestPaused") return;
        const requestId = message.params.requestId;
        const proceed = () => cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
        if (slow.delay > 0) { slow.paused += 1; setTimeout(proceed, slow.delay); } else void proceed();
      });
    };
    const drawnExpression = `(() => { const img = document.querySelector('.image-viewer .viewer-image'); return Boolean(img && img.complete && img.naturalWidth > 1 && getComputedStyle(img).visibility !== 'hidden'); })()`;
    const trashLog = () => evaluate(`window.__trashLog || []`);
    // The stem of the one picture a trash request names (null for a batch).
    const stemOfBody = (entry, items) => {
      let ids = [];
      try { ids = JSON.parse(entry.body).assetIds || []; } catch { /* no body */ }
      return ids.length === 1 ? items.find((item) => item.id === ids[0])?.stem || null : null;
    };
    await scenario("slow-image", async () => {
      const created = await seed("slw", 16);
      await fresh({ expectCards: 16 });
      const order = await galleryOrder(created);
      const stop = await slowImages();
      try {
        // Every picture takes 1 s. The opened one is waited for, then the
        // key goes down before the viewer's look-ahead has fetched the next.
        slow.delay = 1000;
        await openViewerOn(order[0]);
        await waitUntil(drawnExpression, 8000);
        await evaluate(`(window.__trashLog = [], true)`);
        // Phase 1: the key stays down for 3 s.
        await keyDown(KEY_DELETE);
        const holdUntil = Date.now() + 3000;
        while (Date.now() < holdUntil) {
          await sleep(30); /* e2e-sleep: auto-repeat cadence of a held key */
          await keyDown(KEY_DELETE, { autoRepeat: true });
        }
        await keyUp(KEY_DELETE);
        await sleep(1800); /* e2e-sleep: let the last in-flight delete and its picture land */
        const log = await trashLog();
        const trashed = new Set(await trashIds());
        const prefix = order.filter((item) => trashed.has(item.id));
        notes.slowDeleted = prefix.length;
        notes.slowPaused = slow.paused;
        check("slow-image: requests were really held back", slow.paused > 0, String(slow.paused));
        check("slow-image: the held key deleted several pictures", prefix.length >= 3 && log.length === prefix.length, JSON.stringify({ trashed: prefix.length, requests: log.length }));
        check("slow-image: every deleted picture had been drawn first", log.length > 0 && log.every((entry) => entry.shown && !entry.held), JSON.stringify(log.map(({ name, shown, held }) => ({ name, shown, held }))));
        check("slow-image: every request names the picture on screen", log.length > 0 && log.every((entry) => entry.name.includes(stemOfBody(entry, order) || "\0")), JSON.stringify(log.map((entry) => ({ name: entry.name, ids: entry.body }))));
        check("slow-image: the trash is an unbroken run from the first picture", prefix.every((item, index) => item.id === order[index].id) && prefix.length === trashed.size, JSON.stringify(prefix.map((item) => item.stem)));
        await closeViewer();
      } finally {
        slow.delay = 0;
        stop();
        await cdp.send("Fetch.disable").catch(() => {});
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
      }
    });
    // Presses while the picture that took the deleted one's place is still
    // loading delete nothing; once it is drawn the next one works. A fresh page
    // so no picture is warm in the browser's memory.
    await scenario("slow-burst", async () => {
      const created = await seed("slb", 8);
      await fresh({ expectCards: 8 });
      const rest = await galleryOrder(created);
      const stop = await slowImages();
      try {
        slow.delay = 1500;
        await openViewerOn(rest[0]);
        await waitUntil(drawnExpression, 8000);
        await evaluate(`(window.__trashLog = [], true)`);
        await press(KEY_DELETE);
        const stepped = await waitUntil(titleHas(rest[1].stem), 5000);
        for (let index = 0; index < 6; index += 1) { await sleep(60); /* e2e-sleep: burst cadence */ await press(KEY_DELETE); }
        await sleep(300); /* e2e-sleep: a queued delete would be on the wire by now */
        const during = await trashLog();
        check("slow-burst: the viewer stepped to the next picture", stepped);
        check("slow-burst: a burst while it loads deletes nothing", during.length === 1, JSON.stringify(during));
        const settled = await waitUntil(drawnExpression, 8000);
        slow.delay = 0;
        await press(KEY_DELETE);
        const secondGone = await waitStem(rest, rest[2].stem, 5000);
        check("slow-burst: once drawn, the next press deletes it", settled && secondGone, JSON.stringify(await viewerState()));
        const finalLog = await trashLog();
        check("slow-burst: exactly two requests in all, each of a drawn picture", finalLog.length === 2 && finalLog.every((entry) => entry.shown && !entry.held), JSON.stringify(finalLog.map(({ name, shown, held }) => ({ name, shown, held }))));
        check("slow-burst: each request names the picture on screen", finalLog.length === 2 && finalLog.every((entry) => entry.name.includes(stemOfBody(entry, rest) || "\0")), JSON.stringify(finalLog.map((entry) => ({ name: entry.name, ids: entry.body }))));
        await closeViewer();
      } finally {
        slow.delay = 0;
        stop();
        await cdp.send("Fetch.disable").catch(() => {});
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
      }
    });

    // ───────────────────────────────── toast layout ─────────────────────────────────
    // The undo notice rides over the open viewer: it must not touch the zoom
    // bar or the page buttons, and its coming and going must not move the picture.
    const boxOf = (selector) => evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return null; const r = node.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })()`);
    // Both boxes must exist: a missing button can no longer pass as "apart".
    const apart = (a, b) => Boolean(a && b) && (a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
    // The point in the middle of the button is really the button: the notice
    // does not sit over it, so a click lands.
    const hitsControl = (selector) => evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return false; const r = node.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return Boolean(hit && node.contains(hit)); })()`);
    const sameBox = (a, b) => Boolean(a && b) && ["left", "top", "right", "bottom"].every((side) => Math.abs(a[side] - b[side]) < 0.6);
    for (const [label, width] of [["wide", 0], ["narrow", 1000]]) {
      await scenario(`toast-${label}`, async () => {
        const created = await seed(`tl${label[0]}`, 5);
        await fresh({ expectCards: 5 });
        const order = await galleryOrder(created);
        const viewport = await evaluate(`({ w: innerWidth, h: innerHeight })`);
        if (width) await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: viewport.h, deviceScaleFactor: 0, mobile: false });
        try {
          await sleep(400); /* e2e-sleep: layout settles after the viewport override */
          await openViewerOn(order[1]);
          await waitUntil(drawnExpression, 8000);
          await press(KEY_DELETE);
          await waitStem(order, order[2].stem, 5000);
          const shownToast = await waitUntil(`Boolean(document.querySelector('.toast'))`, 3000);
          await sleep(500); /* e2e-sleep: the toast's entrance animation (280 ms) ends */
          const toast = await boxOf(".toast");
          const controls = await boxOf(".viewer-controls");
          const previous = await boxOf(".viewer-previous");
          const next = await boxOf(".viewer-next");
          const pictureWith = await boxOf(".viewer-stage .viewer-image");
          const gap = toast && controls ? controls.top - toast.bottom : null;
          notes[`toast-${label}`] = { toast, controls, previous, next, gap };
          check(`toast-${label}: the notice is on screen`, shownToast && Boolean(toast), JSON.stringify(toast));
          check(`toast-${label}: clear of the zoom bar`, apart(toast, controls), JSON.stringify({ toast, controls }));
          check(`toast-${label}: at least 8px above the zoom bar`, gap !== null && gap >= 8, String(gap));
          check(`toast-${label}: clear of the previous page button`, apart(toast, previous), JSON.stringify({ toast, previous }));
          check(`toast-${label}: clear of the next page button`, apart(toast, next), JSON.stringify({ toast, next }));
          for (const selector of [".viewer-previous", ".viewer-next", ".viewer-controls button[title='适合窗口']"]) {
            check(`toast-${label}: a click on ${selector} lands on it`, await hitsControl(selector), selector);
          }
          check(`toast-${label}: inside the window`, Boolean(toast) && toast.left >= 0 && toast.right <= (width || viewport.w) && toast.top >= 0, JSON.stringify(toast));
          if (process.env.VDA_SHOTS) {
            const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
            await mkdir(process.env.VDA_SHOTS, { recursive: true });
            await writeFile(join(process.env.VDA_SHOTS, `undo-toast-${label}.png`), Buffer.from(shot.data, "base64"));
          }
          const gone = await waitUntil(`!document.querySelector('.toast')`, 9000);
          await sleep(300); /* e2e-sleep: the layout after the notice left */
          const pictureWithout = await boxOf(".viewer-stage .viewer-image");
          check(`toast-${label}: the notice leaves`, gone);
          check(`toast-${label}: the picture does not move when it leaves`, sameBox(pictureWith, pictureWithout), JSON.stringify({ pictureWith, pictureWithout }));
          await closeViewer();
        } finally {
          if (width) await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
        }
      });
    }

    // ───────────────────────────────── page end ─────────────────────────────────
    await scenario("page-end", async () => {
      const created = await seed("pge", 102);
      await fresh({ expectCards: 100 });
      const order = await galleryOrder(created);
      // The first picture, then ArrowLeft wraps to the last LOADED one (the
      // 100th of the view's 102) while two more still wait on the server's
      // next page.
      await openViewerOn(order[0]);
      await press(KEY_ARROW_LEFT);
      const atEnd = await waitStem(order, order[99].stem);
      const endState = await viewerState();
      check("page-end: the viewer is on the last loaded picture", atEnd && endState.counter === "100 / 102", JSON.stringify(endState));
      // The next page is held back for a moment: the viewer waits for it
      // where it is instead of stepping back or closing.
      await holdRule("page", pageRequest, "hold-before");
      await press(KEY_DELETE);
      await sleep(900); /* e2e-sleep: the held page request is on the wire; the delete itself has landed */
      const waiting = await viewerState();
      check("page-end: the page request really was held", (await ruleHits("page")) >= 1, String(await ruleHits("page")));
      check("page-end: while the page is on its way the viewer has not stepped back or closed", waiting.open && waiting.name.includes(order[99].stem), JSON.stringify(waiting));
      await releaseRule("page");
      const advanced = await waitStem(order, order[100].stem, 8000);
      const after = await viewerState();
      check("page-end: viewer stays open", after.open, JSON.stringify(after));
      check("page-end: steps into the next page", advanced, JSON.stringify(after));
      check("page-end: counter reads 100 / 101", after.counter === "100 / 101", after.counter);
      check("page-end: the last loaded picture alone is in the trash", sameSet(await trashIds(), [order[99].id]), JSON.stringify(await trashIds()));
      await closeViewer();
    });

    // ═══════════════════════════ time-ordering scenarios (review round 2) ═══════════════════════════
    // Each of these holds a request, a picture or a page back on purpose and
    // then checks that the delete still lands on exactly the picture the user
    // saw, once, and that its result only touches the view it was started in.
    const heldVisible = `Array.from(document.querySelectorAll('.image-viewer .viewer-held')).some((node) => getComputedStyle(node).visibility !== 'hidden')`;
    const tryViewerMenu = async (label) => {
      await clickCenter(cdp, `document.querySelector('.image-viewer .viewer-stage')`, { button: "right", label: "right-click the picture" });
      await sleep(450); /* e2e-sleep: the menu opens within a frame or not at all; this is the bounded look for it */
      const present = await evaluate(`Boolean(${menuItemExpression(label)})`);
      if (present) await clickCenter(cdp, menuItemExpression(label), { label: `menu ${label}` });
      return present;
    };
    const trashFromViewer = async (entry) => {
      if (entry === "key") await press(KEY_DELETE);
      else if (entry === "toolbar") await clickCenter(cdp, `Array.from(document.querySelectorAll('header.toolbar button')).find((node) => node.textContent.trim() === '移到回收站')`, { label: "toolbar trash button" });
      else await tryViewerMenu("移到回收站");
    };
    const restoreAllTrashed = async () => {
      for (const id of await trashIds()) await api("POST", `/api/assets/default/${encodeURIComponent(id)}/restore`);
    };
    const imagePathFor = async (stem) => {
      const made = await ctx.makePng(`${stem}.png`, [60 + (stem.length * 17) % 150, 100, 160], { width: 640, height: 480 });
      const sourceDir = join(ctx.libraryDir, "assets", "_flow-sources");
      await mkdir(sourceDir, { recursive: true });
      const imagePath = join(sourceDir, `${stem}.png`);
      await copyFile(made, imagePath);
      return imagePath;
    };
    const slowOff = async (stop) => {
      slow.delay = 0; stop();
      await cdp.send("Fetch.disable").catch(() => {});
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
    };

    // ── stale frame: the delete belongs to the picture that is on screen ──
    for (const entry of ["key", "toolbar", "menu"]) {
      await scenario(`stale-frame-${entry}`, async () => {
        const created = await seed(`sf${entry[0]}`, 6);
        await fresh({ expectCards: 6 });
        const order = await galleryOrder(created);
        const stop = await slowImages();
        try {
          slow.delay = 2500;
          await openViewerOn(order[0]);
          await waitUntil(drawnExpression, 12000);
          await evaluate(`(window.__writes = [], window.__trashLog = [], true)`);
          await press(KEY_ARROW_RIGHT);
          await waitUntil(titleHas(order[1].stem), 3000);
          check(`stale-frame-${entry}: the previous frame still covers the stage (precondition)`, (await evaluate(heldVisible)) === true, String(await evaluate(heldVisible)));
          await trashFromViewer(entry);
          await sleep(500); /* e2e-sleep: a delete that slipped through is on the wire by now */
          check(`stale-frame-${entry}: nothing is deleted while the old frame still covers the stage`, (await writesOf("trash")).length === 0 && (await trashIds()).length === 0, JSON.stringify((await writesOf("trash")).map((w) => w.ids)));
          slow.delay = 0;
          const drawn = await waitUntil(`${drawnExpression} && ${frameCleared}`, 12000);
          check(`stale-frame-${entry}: the picture is drawn in the end`, drawn);
          await trashFromViewer(entry);
          await waitUntil(`(window.__trashLog || []).length >= 1`, 4000);
          const writes = await writesOf("trash");
          check(`stale-frame-${entry}: once drawn, the entry deletes that picture alone`, writes.length === 1 && sameSet(writes[0].ids, [order[1].id]) && writes[0].name.includes(order[1].stem) && !writes[0].held, JSON.stringify(writes.map((w) => ({ ids: w.ids, name: w.name, held: w.held }))));
          await closeViewer();
        } finally { await slowOff(stop); }
      });
    }
    // Paging on while the replacement is still loading must not open the gate.
    await scenario("stale-frame-page", async () => {
      const created = await seed("sfp", 6);
      await fresh({ expectCards: 6 });
      const order = await galleryOrder(created);
      const stop = await slowImages();
      try {
        slow.delay = 2500;
        await openViewerOn(order[0]);
        await waitUntil(drawnExpression, 12000);
        await evaluate(`(window.__writes = [], window.__trashLog = [], true)`);
        await press(KEY_DELETE);
        await waitUntil(titleHas(order[1].stem), 4000);
        await press(KEY_ARROW_RIGHT);
        await waitUntil(titleHas(order[2].stem), 3000);
        await press(KEY_DELETE);
        await sleep(500); /* e2e-sleep: a delete that slipped through is on the wire by now */
        const early = await writesOf("trash");
        check("stale-frame-page: paging on while the replacement loads does not open the gate", early.length === 1 && sameSet(early[0].ids, [order[0].id]), JSON.stringify(early.map((w) => w.ids)));
        slow.delay = 0;
        await waitUntil(`${drawnExpression} && ${frameCleared}`, 12000);
        await press(KEY_DELETE);
        await waitUntil(`(window.__trashLog || []).length >= 2`, 4000);
        const late = await writesOf("trash");
        check("stale-frame-page: once the picture is drawn the delete takes it alone", late.length === 2 && sameSet(late[1].ids, [order[2].id]) && late[1].name.includes(order[2].stem), JSON.stringify(late.map((w) => ({ ids: w.ids, name: w.name }))));
        await closeViewer();
      } finally { await slowOff(stop); }
    });

    // ── an old request's answer never touches a newer one ──
    await scenario("stale-op-gate", async () => {
      const created = await seed("sog", 6);
      await fresh({ expectCards: 6 });
      const order = await galleryOrder(created);
      const first = order[0];
      const second = order[2];
      await holdRule("first", bodyHas(first.id), "hold-after");
      await openViewerOn(first);
      await press(KEY_DELETE);
      await waitUntil(`window.__writes.some((w) => w.body.includes(${JSON.stringify(first.id)}))`, 3000);
      await closeViewer();
      await openViewerOn(second);
      await holdRule("second", bodyHas(second.id), "hold-before");
      await press(KEY_DELETE);
      await sleep(300); /* e2e-sleep: a second delete that was let through is on the wire by now */
      await releaseRule("first");
      await sleep(900); /* e2e-sleep: the first answer lands and runs its follow-up */
      await press(KEY_DELETE);
      await sleep(400); /* e2e-sleep: a duplicate would be on the wire by now */
      const seen = (await writesOf("trash")).map((w) => w.ids);
      const count = (id) => seen.filter((ids) => ids.includes(id)).length;
      check("stale-op-gate: the first picture was requested once", count(first.id) === 1, JSON.stringify(seen));
      check("stale-op-gate: the answer of the first request does not open the gate for a duplicate of the second", count(second.id) <= 1, JSON.stringify(seen));
      await releaseRule("second");
      await settleWrites();
      const trashed = await trashIds();
      check("stale-op-gate: the first picture is in the trash and nothing else but the second", trashed.includes(first.id) && trashed.every((id) => id === first.id || id === second.id), JSON.stringify(trashed));
      await closeViewer();
    });
    await scenario("stale-op-view", async () => {
      const created = await seed("sov", 4);
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      await holdRule("first", bodyHas(order[0].id), "hold-after");
      await openViewerOn(order[0]);
      await press(KEY_DELETE);
      await waitUntil(`window.__writes.some((w) => w.body.includes(${JSON.stringify(order[0].id)}))`, 3000);
      await closeViewer();
      // The server has moved it; the trash view lists it, and the viewer is on it there.
      await clickCenter(cdp, navRow("回收站"), { label: "the trash view" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && Boolean(${cardSelector(order[0].id)})`, "the trashed card");
      await openViewerOn(order[0]);
      await releaseRule("first");
      await sleep(900); /* e2e-sleep: the first answer lands and runs its follow-up */
      const state = await viewerState();
      check("stale-op-view: the answer from the other view leaves the trash viewer open", state.open, JSON.stringify(state));
      check("stale-op-view: it is still on the trashed picture and still counts it", state.name.includes(order[0].stem) && state.counter === "1 / 1", JSON.stringify(state));
      await closeViewer();
      const stillListed = await evaluate(`Boolean(${cardSelector(order[0].id)})`);
      check("stale-op-view: the trash list still holds the picture", stillListed);
    });

    // ── trash: permanent delete that the server refuses, overlapping restores ──
    await scenario("perm-fail", async () => {
      const created = await seed("pfa", 4);
      const parent = created[1];
      const childPath = await imagePathFor("pfc001");
      const child = (await api("POST", "/api/assets/create", { projectId: "default", imagePath: childPath, prompt: "version child", parentAssetId: parent.id, changeSummary: "child version" })).asset;
      const everyone = [...created, { id: child.id, stem: "pfc001" }];
      // The child goes first, then the rest: a version parent cannot be trashed under an active child.
      await api("POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: [child.id] });
      await api("POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: created.map((item) => item.id) });
      await fresh({ expectCards: 0 });
      await clickCenter(cdp, navRow("回收站"), { label: "the trash view" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 5`, "five trashed cards");
      const trashOrder = (await api("GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => everyone.find((item) => item.id === asset.id)).filter(Boolean);
      const at = trashOrder.findIndex((item) => item.id === parent.id);
      await openViewerOn(trashOrder[at]);
      const before = await viewerState();
      await viewerMenu("永久删除");
      await confirmDialog("永久删除");
      await waitUntil(`document.querySelector('.toast') && document.querySelector('.toast').textContent.includes('无法永久删除')`, 5000);
      await settleWrites();
      const after = await viewerState();
      check("perm-fail: the server refused (the parent is still in the trash)", (await trashIds()).includes(parent.id));
      check("perm-fail: the viewer is open on the picture the user acted on", after.open && after.name.includes(trashOrder[at].stem) && after.counter === before.counter, JSON.stringify({ before, after }));
      await closeViewer();
    });
    await scenario("trash-gate", async () => {
      const created = await seed("tgt", 5);
      await api("POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: created.map((item) => item.id) });
      await fresh({ expectCards: 0 });
      await clickCenter(cdp, navRow("回收站"), { label: "the trash view" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 5`, "five trashed cards");
      const trashOrder = (await api("GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => created.find((item) => item.id === asset.id)).filter(Boolean);
      await openViewerOn(trashOrder[1]);
      await holdRule("restore", `(u, m, b) => m === 'POST' && (u.includes('/restore') || (u.includes('/api/assets/batch') && b.includes('\\"restore\\"')))`, "hold-before");
      await viewerMenu("恢复");
      await waitUntil(`window.__rules.get('restore').hits >= 1`, 3000);
      await tryViewerMenu("恢复");
      await sleep(400); /* e2e-sleep: a second restore that was let through is on the wire by now */
      const duringRestore = await writesOf("restore");
      await releaseRule("restore");
      await settleWrites();
      check("trash-gate: a second restore while the first is in flight sends nothing", duringRestore.length === 1 && sameSet(duringRestore[0].ids, [trashOrder[1].id]), JSON.stringify(duringRestore.map((w) => w.ids)));
      await waitStem(trashOrder, trashOrder[2].stem, 4000);
      await holdRule("permanent", `(u, m) => m === 'DELETE' && u.includes('/permanent')`, "hold-before");
      await viewerMenu("永久删除");
      await confirmDialog("永久删除");
      await waitUntil(`window.__rules.get('permanent').hits >= 1`, 3000);
      await tryViewerMenu("永久删除");
      await sleep(400); /* e2e-sleep: a dialog opened over the in-flight delete would be up by now */
      if (await evaluate(`Boolean(document.querySelector('[role="alertdialog"]'))`)) await confirmDialog("永久删除");
      await sleep(400); /* e2e-sleep: a second delete that was let through is on the wire by now */
      const duringPermanent = await writesOf("permanent");
      await releaseRule("permanent");
      await settleWrites();
      check("trash-gate: a second permanent delete while the first is in flight sends nothing", duringPermanent.length === 1 && sameSet(duringPermanent[0].ids, [trashOrder[2].id]), JSON.stringify(duringPermanent.map((w) => w.ids)));
      await closeViewer();
    });

    // ── page edge: the end of the loaded list with another page on the server ──
    await scenario("page-edge", async () => {
      const created = await seed("pgx", 101);
      const order = await galleryOrder(created);
      const openAtEnd = async () => {
        await fresh({ expectCards: 100 });
        await openViewerOn(order[0]);
        await press(KEY_ARROW_LEFT);
        const there = await waitStem(order, order[99].stem);
        await waitUntil(drawnExpression, 8000);
        return there;
      };
      // (a) a page that is already on its way takes longer than any wait the viewer used to allow.
      check("page-edge: the viewer is at the end of the loaded list", await openAtEnd());
      await holdRule("page", pageRequest, "hold-before");
      await press(KEY_ARROW_RIGHT);
      await waitUntil(`window.__rules.get('page').hits >= 1`, 3000);
      await press(KEY_DELETE);
      await sleep(5200); /* e2e-sleep: longer than the four seconds the viewer used to wait for a page already on its way */
      const waiting = await viewerState();
      check("page-edge: a slow page is waited for (no step back after four seconds)", waiting.open && waiting.name.includes(order[99].stem), JSON.stringify(waiting));
      await releaseRule("page");
      check("page-edge: the viewer then steps into the page", await waitStem(order, order[100].stem, 8000), JSON.stringify(await viewerState()));
      await closeViewer();
      // (b) the page request fails once: a failure is not the end of the list.
      await restoreAllTrashed();
      check("page-edge: (b) the viewer is at the end of the loaded list", await openAtEnd());
      await holdRule("pagefail", pageRequest, "fail", 1);
      await press(KEY_DELETE);
      check("page-edge: a failed page request is retried and the viewer steps into the page", await waitStem(order, order[100].stem, 10000), JSON.stringify(await viewerState()));
      await closeViewer();
      // (c) the live sync must not decide before the local delete does.
      await restoreAllTrashed();
      check("page-edge: (c) the viewer is at the end of the loaded list", await openAtEnd());
      await holdRule("page", pageRequest, "hold-before");
      await press(KEY_DELETE);
      const seenStems = new Set();
      const until = Date.now() + 3500;
      while (Date.now() < until) {
        const state = await viewerState();
        seenStems.add(state.open ? state.name : "(closed)");
        await sleep(150); /* e2e-sleep: sampling step while the page is held back */
      }
      await releaseRule("page");
      const landed = await waitStem(order, order[100].stem, 8000);
      const strayed = [...seenStems].filter((name) => !name.includes(order[99].stem));
      check("page-edge: the sync did not move the viewer while the local delete waited for the page", strayed.length === 0, JSON.stringify([...seenStems]));
      check("page-edge: the viewer ends in the next page", landed, JSON.stringify(await viewerState()));
      // (d) undo at the 100 / 101 boundary keeps the viewer where it is.
      const toastAction = await waitUntil(`Boolean(document.querySelector('.toast .toast-action'))`, 4000);
      check("page-edge: the undo button is on screen", toastAction);
      if (toastAction) {
        await clickCenter(cdp, `document.querySelector('.toast .toast-action')`, { label: "undo" });
        await waitUntil(`(document.querySelector('.viewer-title span')?.textContent || '') === '101 / 101'`, 6000);
        const afterUndo = await viewerState();
        check("page-edge: undo keeps the viewer on the picture it shows with the full count", afterUndo.open && afterUndo.name.includes(order[100].stem) && afterUndo.counter === "101 / 101", JSON.stringify(afterUndo));
      }
      await closeViewer();
    });

    // ── live sync that was read before the user paged on ──
    await scenario("sync-stale-view", async () => {
      const created = await seed("ssv", 6);
      await fresh({ expectCards: 6 });
      const order = await galleryOrder(created);
      await openViewerOn(order[1]);
      await holdRule("rows", `(u, m) => m === 'POST' && u.includes('/api/gallery-rows')`, "hold-after");
      // Another window removes the shown picture; its sync starts reading rows.
      await api("POST", "/api/assets/batch", { action: "trash", projectId: "default", assetIds: [order[1].id] });
      await waitUntil(`window.__rules.get('rows').hits >= 1`, 6000);
      await press(KEY_ARROW_RIGHT);
      await press(KEY_ARROW_RIGHT);
      await waitUntil(titleHas(order[3].stem), 3000);
      await releaseRule("rows");
      await sleep(1200); /* e2e-sleep: the held sync answer lands and any re-run of it settles */
      const state = await viewerState();
      check("sync-stale-view: a sync read before the user paged on does not pull the viewer back", state.open && state.name.includes(order[3].stem), JSON.stringify(state));
      await closeViewer();
    });

    // ── what is shown: a missing file, a slow video ──
    await scenario("shown-error", async () => {
      const created = await seed("she", 5);
      const order = await galleryOrder(created);
      // The file is refused from the very first load, so the grid never holds a picture of it either.
      await cdp.send("Network.enable");
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      await cdp.send("Fetch.enable", { patterns: ["*/previews/*", "*/thumbnails/*", "*/mediums/*", "*/images/*"].map((urlPattern) => ({ urlPattern, requestStage: "Request" })) });
      // Whether the probe that names the reason has been answered yet: the failure must be on screen (and a delete must act) before that.
      let headAnswered = false;
      const stop = cdp.onEvent((message) => {
        if (message.method !== "Fetch.requestPaused") return;
        const { requestId, request } = message.params;
        const hit = request.url.includes(order[1].id);
        if (!hit) { cdp.send("Fetch.continueRequest", { requestId }).catch(() => {}); return; }
        notes.shownErrorRefused = (notes.shownErrorRefused || []).concat(`${request.method} ${request.url.slice(-60)}`);
        const answer = () => cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 404, body: "" }).catch((error) => { notes.shownErrorFulfillFailed = String(error?.message || error).slice(0, 120); });
        if (request.method === "HEAD") setTimeout(() => { headAnswered = true; void answer(); }, 6000); /* e2e-sleep: fixture server answers the HEAD probe slowly on purpose */
        else if (/\/(previews|images)\//.test(request.url)) setTimeout(answer, 2500); /* e2e-sleep: the picture itself fails only after a while, so a delete before that is observable */
        else void answer();
      });
      await fresh({ expectCards: 5 });
      try {
        await openViewerOn(order[0]);
        await evaluate(`(window.__writes = [], window.__trashLog = [], true)`);
        await press(KEY_DELETE);
        await waitUntil(titleHas(order[1].stem), 4000);
        await sleep(1200); /* e2e-sleep: the picture is still on its way, nothing of it is on screen yet */
        const stageNow = await evaluate(`(() => { const stage = document.querySelector('.image-viewer .viewer-stage'); return { html: stage ? stage.innerHTML.replace(/style="[^"]*"/g, '').slice(0, 400) : null, held: ${heldVisible} }; })()`);
        await press(KEY_DELETE);
        await sleep(300); /* e2e-sleep: a delete that slipped through is on the wire by now */
        const early = await writesOf("trash");
        check("shown-error: before the failure is shown on the stage a delete does nothing", early.length === 1 && sameSet(early[0].ids, [order[0].id]), JSON.stringify(early.map((w) => w.ids)) + JSON.stringify(stageNow));
        const message = await waitUntil(`Boolean(document.querySelector('.viewer-missing'))`, 12000);
        const headAnsweredAtMessage = headAnswered;
        await sleep(600); /* e2e-sleep: the viewer's render of the failure message; a press before it is ignored, not queued */
        // The failure is on screen with a general wording at once; the probe that names the reason is still out (6s).
        const probePending = await evaluate(`(document.querySelector('.viewer-missing p')?.textContent || '') !== ''`);
        check("shown-error: the failure is then shown", message && probePending);
        check("shown-error: the failure was shown before the HEAD probe was answered", message && !headAnsweredAtMessage, `head answered at message: ${headAnsweredAtMessage}`);
        await press(KEY_DELETE);
        await waitUntil(`(window.__trashLog || []).length >= 2`, 4000);
        const headAnsweredAtDelete = headAnswered;
        check("shown-error: the delete took effect before the HEAD probe was answered", !headAnsweredAtDelete, `head answered at delete: ${headAnsweredAtDelete}`);
        const late = await writesOf("trash");
        check("shown-error: once the failure is on screen the delete takes that picture", late.length === 2 && sameSet(late[1].ids, [order[1].id]), JSON.stringify(late.map((w) => w.ids)));
        await closeViewer();
      } finally {
        stop();
        await cdp.send("Fetch.disable").catch(() => {});
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => {});
      }
    });
    await scenario("shown-video", async () => {
      const tail = await seed("shv", 2);
      const sourceDir = join(ctx.libraryDir, "assets", "_flow-sources");
      await mkdir(sourceDir, { recursive: true });
      const videoPath = join(sourceDir, "shv-clip.mp4");
      await copyFile(join(ctx.rootDir, "test", "fixtures", "viewer-video-controls", "portrait.mp4"), videoPath);
      const video = (await api("POST", "/api/assets/create", { projectId: "default", imagePath: videoPath, prompt: "viewer delete video" })).asset;
      const front = await seed("shw", 1);
      const created = [...tail, { id: video.id, stem: "shv-clip" }, ...front];
      // The clip's details are read in the background; give that a moment so the viewer treats it as a video from the start.
      await sleep(6000); /* e2e-sleep: the shell reads the clip's details in the background; nothing on screen reports its end */
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      check("shown-video: the video sits right after the first picture (precondition)", order.findIndex((item) => item.id === video.id) === 1, JSON.stringify(order.map((item) => item.stem)));
      await cdp.send("Network.enable");
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      let hold = 0;
      const stop = cdp.onEvent((message) => {
        if (message.method !== "Fetch.requestPaused") return;
        const { requestId, request } = message.params;
        const proceed = () => cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
        if (hold > 0 && request.url.includes(video.id)) setTimeout(proceed, hold); else void proceed();
      });
      try {
        await openViewerOn(order[0]);
        await evaluate(`(window.__writes = [], window.__trashLog = [], true)`);
        hold = 3000;
        await press(KEY_DELETE);
        await waitUntil(titleHas("shv-clip"), 4000);
        await sleep(700); /* e2e-sleep: the video is mounted, its first frame is still on the way */
        await press(KEY_DELETE);
        await sleep(300); /* e2e-sleep: a delete that slipped through is on the wire by now */
        const early = await writesOf("trash");
        check("shown-video: before its first frame a delete does nothing", early.length === 1 && sameSet(early[0].ids, [order[0].id]), JSON.stringify(early.map((w) => w.ids)));
        hold = 0;
        const framed = await waitUntil(`(document.querySelector('.image-viewer video')?.readyState || 0) >= 2`, 8000);
        check("shown-video: the first frame arrives", framed);
        await sleep(600); /* e2e-sleep: the viewer's render of the arrived frame (slower under the throttled renderer); a press before it is ignored, not queued */
        await press(KEY_DELETE);
        await waitUntil(`(window.__trashLog || []).length >= 2`, 4000);
        const late = await writesOf("trash");
        check("shown-video: once the frame is on screen the delete takes the video", late.length === 2 && sameSet(late[1].ids, [video.id]), JSON.stringify(late.map((w) => w.ids)));
        await closeViewer();
      } finally {
        hold = 0; stop();
        await cdp.send("Fetch.disable").catch(() => {});
      }
    });
    // A picture shown again after paging away and back counts as shown again.
    await scenario("shown-again", async () => {
      const created = await seed("sha", 4);
      await fresh({ expectCards: 4 });
      const order = await galleryOrder(created);
      const stop = await slowImages();
      try {
        slow.delay = 2500;
        await openViewerOn(order[1]);
        await waitUntil(drawnExpression, 12000);
        await press(KEY_ARROW_RIGHT);
        await waitUntil(titleHas(order[2].stem), 3000);
        await press(KEY_ARROW_LEFT);
        await waitUntil(titleHas(order[1].stem), 3000);
        slow.delay = 0;
        await waitUntil(`${drawnExpression} && ${frameCleared}`, 12000);
        await evaluate(`(window.__writes = [], window.__trashLog = [], true)`);
        await sleep(600); /* e2e-sleep: the viewer's render of the redrawn picture (slower under the throttled renderer); a press before it is ignored, not queued */
        await press(KEY_DELETE);
        await waitUntil(`(window.__trashLog || []).length >= 1`, 3000);
        const writes = await writesOf("trash");
        check("shown-again: the picture shown again can be deleted at once", writes.length === 1 && sameSet(writes[0].ids, [order[1].id]), JSON.stringify(writes.map((w) => w.ids)));
        await closeViewer();
      } finally { await slowOff(stop); }
    });

    // ── a stack of two: taking the shown picture out dissolves the stack ──
    await scenario("stack-two", async () => {
      const members = await seed("sk2", 2);
      const plain = await seed("skp", 1);
      await api("POST", "/api/asset-stacks", { projectId: "default", assetIds: members.map((item) => item.id), coverAssetId: members[0].id });
      await fresh({ expectCards: 2 });
      await doubleClick(cdp, cardSelector(members[0].id), { label: "the stack card" });
      await waitForValue(`document.querySelector('.asset-grid')?.dataset.viewState === 'live' && document.querySelectorAll('.asset-card[data-asset-id]').length === 2`, "two stack members");
      const inside = await evaluate(`Array.from(document.querySelectorAll('.asset-card[data-asset-id]')).map((card) => card.getAttribute('data-asset-id'))`);
      const shownMember = members.find((item) => item.id === inside[1]);
      await openViewerOn(shownMember);
      await viewerMenu("移出堆叠");
      await sleep(1200); /* e2e-sleep: the dissolve event and the exit from the stack page settle */
      const state = await viewerState();
      check("stack-two: the viewer stays open on the picture that left", state.open && state.name.includes(shownMember.stem), JSON.stringify(state));
      await closeViewer();
      await waitUntil(`document.querySelectorAll('.asset-card[data-asset-id]').length === 3`, 4000);
      const cards = await evaluate(`Array.from(document.querySelectorAll('.asset-card[data-asset-id]')).map((card) => card.getAttribute('data-asset-id'))`);
      check("stack-two: the gallery is back in the outer view with the three pictures", sameSet(cards, [...members, ...plain].map((item) => item.id)), JSON.stringify(cards));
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
