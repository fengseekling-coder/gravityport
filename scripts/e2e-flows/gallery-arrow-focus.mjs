// GravityPort desktop flow: in a windowed gallery (> 320 cards) the arrow keys
// move the inspected card, and the keyboard focus must follow it. Cards in the
// warm zone can be non-focusable placeholders for a few frames; Space, Enter
// and Delete pressed right after an arrow burst must act on the card the ring
// shows, never on a stale focused card. All input is trusted CDP key input
// into the REAL desktop shell (hidden window).
import { DISABLEABLE_BRIDGES } from "../../lib/runtime-bridges.mjs";
import { createServer } from "node:http";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopGui } from "../desktop-gui-launcher.mjs";
import { ensureElectronExecutablePath } from "../desktop-runtime-paths.mjs";
import { clickCenter, connectCdp, reloadCdpAndWaitForApp, waitFor as waitForCdp } from "./_cdp.mjs";

export const name = "gallery-arrow-focus";
export const description =
  "340 cards, 2 and 3 columns, real desktop shell with trusted keys: 30-key arrow bursts (plain, mixed, grouped) and a held ArrowDown leave keyboard focus on the ringed card in view; Enter, Space and Delete sent right after a burst act on the ringed card (viewer opens on it, dialog names it, Space keeps it)";

const TOTAL = 340; // > GALLERY_MOUNT_ALL_THRESHOLD (320): windowing on
const COLUMN_COUNTS = [2, 3];

const KEYS = {
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};

export async function run(ctx) {
  await ctx.prepare();
  const guiRoot = join(ctx.userDataDir, "..", "desktop-gui");
  for (const dir of ["generated-images", "codex-sessions", "grok-sessions", "cowart-data"]) {
    await mkdir(join(guiRoot, dir), { recursive: true });
  }
  const plainPath = await ctx.makePng("arrow-focus.png", [74, 127, 181]);
  const port = await freePort();
  const cdpPort = await freePort();
  const pidFile = join(guiRoot, "pid.txt");
  const healthFile = join(guiRoot, "health.json");
  const executable = ensureElectronExecutablePath({ rootDir: ctx.rootDir });
  const qaFlags = process.platform === "win32" ? ["--disable-gpu"] : [];
  const launched = await launchDesktopGui({
    platform: process.platform,
    rootDir: guiRoot,
    executable,
    args: [...qaFlags, "desktop/main.mjs", `--user-data-dir=${ctx.userDataDir}`, `--remote-debugging-port=${cdpPort}`],
    env: {
      ...process.env,
      MOSA_RUNTIME_MODE: "qa",
      MOSA_QA_RUN: "1",
      MOSA_CLIENT_TOKEN: ctx.token,
      MOSA_LIBRARY_DIR: ctx.libraryDir,
      MOSA_USER_DATA: ctx.userDataDir,
      MOSA_DISABLE_BRIDGES: DISABLEABLE_BRIDGES.join(","),
      MOSA_PROJECT_DIR: ctx.rootDir,
      MOSA_DESKTOP_PORT: String(port),
      CODEX_GENERATED_IMAGES_DIR: join(guiRoot, "generated-images"),
      CODEX_SESSIONS_DIR: join(guiRoot, "codex-sessions"),
      GROK_SESSIONS_DIR: join(guiRoot, "grok-sessions"),
      COWART_MOSA_CANVAS_DIR: join(guiRoot, "cowart-data"),
      MOSA_COWART_REGISTRY_PATH: join(guiRoot, "cowart-data", "registry.json"),
    },
    cwd: ctx.rootDir,
    pidFile,
    logFile: join(guiRoot, "main.log"),
    healthUrl: `http://127.0.0.1:${port}/api/health`,
    healthFile,
  });

  let cdp = null;
  try {
    await waitForHealthFile(healthFile);
    const origin = `http://127.0.0.1:${port}`;
    await seed(ctx, origin, await readFile(plainPath));
    const order = await listOrder(ctx, origin);
    if (order.length < TOTAL) throw new Error(`seeded ${order.length}/${TOTAL}`);

    cdp = await connectCdp(cdpPort, origin);
    // Page up (after start or a reload): helpers installed, all cards loaded.
    // Windowing only starts above 320 loaded cards.
    const bootPage = async () => {
      await waitForCdp(cdp, `document.querySelector(".asset-grid") && Number(document.querySelector(".asset-grid").getAttribute("data-loaded-assets") || 0) >= 100`, "first page", 60000);
      await cdp.evaluate(PAGE_HELPERS);
      await waitForCdp(cdp, `(() => {
        const grid = document.querySelector(".asset-grid");
        if (grid) grid.scrollTop = grid.scrollHeight;
        return Number(grid?.getAttribute("data-loaded-assets") || 0) >= ${TOTAL};
      })()`, "every card loaded", 90000);
    };
    await bootPage();

    const failures = [];
    const stats = { presses: 0, scenarios: 0, mismatches: 0, droppedPresses: 0, byScenario: [] };
    const fail = (message) => { failures.push(message); stats.mismatches += 1; };

    // ── page / input plumbing ──
    const pageErrors = [];
    cdp.onEvent((event) => {
      if (event?.method === "Runtime.exceptionThrown") pageErrors.push(String(event.params?.exceptionDetails?.exception?.description || event.params?.exceptionDetails?.text).slice(0, 600));
      if (event?.method === "Runtime.consoleAPICalled" && event.params?.type === "error") pageErrors.push("console.error " + JSON.stringify(event.params.args?.map((a) => a.value || a.description)).slice(0, 600));
    });
    await cdp.send("Runtime.enable");
    // A render crash blanks the page: say so with the page's own error.
    const isAlive = (needGrid = true) => cdp.evaluate(`Boolean(document.querySelector(".app") && (${!needGrid} || document.querySelector(".asset-grid")))`).catch(() => false);
    const assertAlive = async (where, needGrid = true) => {
      if (!(await isAlive(needGrid))) throw new Error(`gallery-arrow-focus: the page went blank ${where}; page errors: ${JSON.stringify(pageErrors)} :: ${JSON.stringify(stats)} :: failures ${JSON.stringify(failures)}`);
    };
    const send = (type, key, extra = {}) => cdp.send("Input.dispatchKeyEvent", { type, ...KEYS[key], ...extra });
    // Queues every event without awaiting any reply in between: one burst.
    const burst = async (keys) => {
      const pending = [];
      for (const key of keys) {
        pending.push(send("keyDown", key), send("keyUp", key));
        stats.presses += 1;
      }
      await Promise.all(pending);
    };
    const settle = (timeoutMs = 8000) => cdp.evaluate(`window.__af.settleFocus(${timeoutMs})`);
    const trackCount = () => cdp.evaluate(`getComputedStyle(document.querySelector(".asset-grid")).gridTemplateColumns.split(/\\s+/).filter(Boolean).length`);
    const setColumns = async (count) => {
      if ((await trackCount()) === count) return;
      await clickCenter(cdp, `document.querySelector(".column-trigger")`, { label: "column trigger" });
      await waitForCdp(cdp, `document.querySelector(".column-popover")`, "column popover");
      await clickCenter(cdp, `Array.from(document.querySelectorAll(".column-ticks button")).find((b) => b.textContent.trim() === "${count}")`, { label: `column tick ${count}` });
      await waitForCdp(cdp, `getComputedStyle(document.querySelector(".asset-grid")).gridTemplateColumns.split(/\\s+/).filter(Boolean).length === ${count}`, `tracks = ${count}`);
      await clickCenter(cdp, `document.querySelector(".column-trigger")`, { label: "column trigger (close)" });
      await waitForCdp(cdp, `!document.querySelector(".column-popover")`, "column popover closed");
      await cdp.evaluate(`window.__af.frames(4)`);
    };
    // Fresh start: the top card selected by a real click.
    const freshStart = async () => {
      await assertAlive("before a fresh start");
      await waitForCdp(cdp, `document.querySelector(".asset-grid")`, "gallery grid", { timeoutMs: 20000, scene: `({ text: document.body.innerText.slice(0, 300), classes: Array.from(document.querySelectorAll("main, .workspace, .gallery, [class*=grid]")).map((el) => el.className).slice(0, 8), url: location.href.slice(0, 60) })` });
      await cdp.evaluate(`(() => { document.querySelector(".asset-grid").scrollTop = 0; return window.__af.frames(3); })()`);
      await waitForCdp(cdp, `document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="${order[0].id}"]')`, "top card mounted");
      await clickCenter(cdp, `document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="${order[0].id}"]')`, { label: "top card" });
      await waitForCdp(cdp, `window.__af.ringIds().length === 1 && window.__af.ringIds()[0] === "${order[0].id}"`, "top card ringed");
      await cdp.evaluate(`window.__af.frames(3)`);
      await cdp.evaluate(`window.__af.resetKeyLog()`);
    };

    // Model: the seeded cards are identical 4:3 tiles, so the masonry is
    // row-major and arrows move by +-1 / +-columns in list order.
    const planKeys = (kind, count, columns) => {
      let index = 0;
      const out = [];
      const pattern = kind === "down" ? ["ArrowDown"]
        : ["ArrowDown", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowDown", "ArrowRight", "ArrowDown"];
      for (let i = 0; out.length < count && i < count * 6; i += 1) {
        const key = pattern[i % pattern.length];
        const col = index % columns;
        if (key === "ArrowRight" && (col === columns - 1 || index + 1 >= TOTAL)) continue;
        if (key === "ArrowLeft" && col === 0) continue;
        if (key === "ArrowUp" && index - columns < 0) continue;
        if (key === "ArrowDown" && index + columns >= TOTAL) continue;
        index += key === "ArrowDown" ? columns : key === "ArrowUp" ? -columns : key === "ArrowRight" ? 1 : -1;
        out.push(key);
      }
      return { keys: out, finalIndex: index };
    };
    const verify = (label, result, expectedIndex) => {
      const row = { label, ok: result.ok, ms: result.ms, ring: result.ringId?.slice(0, 8), active: result.activeId?.slice(0, 8), reason: result.reason };
      if (!result.ok) fail(`${label}: focus/ring ${result.reason} ${JSON.stringify(result)}`);
      if (expectedIndex !== undefined && result.ringId && result.ringId !== order[expectedIndex]?.id) {
        stats.droppedPresses += 1;
        fail(`${label}: dropped presses, ring ${order.findIndex((entry) => entry.id === result.ringId)} != expected ${expectedIndex}`);
        row.model = `ring index ${order.findIndex((entry) => entry.id === result.ringId)} != expected ${expectedIndex}`;
      }
      stats.byScenario.push(row);
      stats.scenarios += 1;
    };

    for (const columns of COLUMN_COUNTS) {
      await setColumns(columns);
      const tag = `${columns}col`;

      // a1: 30 back-to-back ArrowDown, no waiting.
      await freshStart();
      {
        const plan = planKeys("down", 30, columns);
        await burst(plan.keys);
        verify(`${tag} burst 30x ArrowDown`, await settle(), plan.finalIndex);
      }
      // a2: 30 mixed presses, no waiting.
      await freshStart();
      {
        const plan = planKeys("mixed", 30, columns);
        await burst(plan.keys);
        verify(`${tag} burst 30x mixed`, await settle(), plan.finalIndex);
      }
      // a3: press groups; every group is verified once frames settle.
      await freshStart();
      {
        const plan = planKeys("mixed", 36, columns);
        const sizes = [1, 2, 3, 5, 1, 4, 2, 3, 6, 1, 4, 5];
        let cursor = 0;
        let index = 0;
        for (let group = 0; cursor < plan.keys.length; group += 1) {
          const slice = plan.keys.slice(cursor, cursor + sizes[group % sizes.length]);
          cursor += slice.length;
          for (const key of slice) index += key === "ArrowDown" ? columns : key === "ArrowUp" ? -columns : key === "ArrowRight" ? 1 : -1;
          await burst(slice);
          verify(`${tag} group ${group} (${slice.length} keys)`, await settle(), index);
        }
      }
      // b: holding ArrowDown (autoRepeat keyDown every ~30ms), keyUp at the end.
      await freshStart();
      {
        const held = KEYS.ArrowDown;
        const deadline = Date.now() + 3000;
        let repeats = 0;
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...held });
        while (Date.now() < deadline) {
          await sleep(30);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...held, autoRepeat: true });
          repeats += 1;
        }
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...held });
        stats.presses += repeats + 1;
        const result = await settle();
        const moved = order.findIndex((entry) => entry.id === result.ringId);
        verify(`${tag} hold ArrowDown (${repeats + 1} events)`, result);
        stats.byScenario.at(-1).movedTo = moved;
        // Every repeat is a press: the ring walks one row each, to the last row at most.
        const wanted = Math.min((repeats + 1) * columns, TOTAL - 1);
        if (!(moved === wanted || (moved + columns >= TOTAL && wanted + columns >= TOTAL))) {
          stats.droppedPresses += 1;
          fail(`${tag} hold ArrowDown reached index ${moved}, expected ${wanted}`);
        }
      }

      // c: Enter / Space / Delete sent in the same burst as the arrows.
      for (const action of ["Space", "Delete", "Enter"]) {
        await freshStart();
        const plan = planKeys("mixed", 6, columns);
        const expected = order[plan.finalIndex];
        await burst([...plan.keys, action]);
        const label = `${tag} ${action} right after a 6-key burst`;
        const mark = (extra) => { stats.byScenario.push({ label, expected: expected.id.slice(0, 8), ...extra }); stats.scenarios += 1; };
        if (action === "Enter") {
          try {
            await waitForCdp(cdp, `document.querySelector(".workspace")?.classList.contains("preview-open")`, "viewer open", 8000);
          } catch (error) {
            if (!(await isAlive(false))) {
              // The page crashed: record it, reload, carry on with the rest.
              fail(`${label}: the page went blank when the viewer opened; page errors ${JSON.stringify(pageErrors.slice(-2))}`);
              mark({ ok: false, crashed: true });
              await reloadCdpAndWaitForApp(cdp);
              await bootPage();
              continue;
            }
            fail(`${label}: viewer never opened (${error.message.slice(0, 160)})`);
            mark({ ok: false });
            continue;
          }
          await cdp.evaluate(`window.__af.frames(4)`);
          await assertAlive(`with the viewer open (${label})`, false);
          const viewed = await cdp.evaluate(`window.__af.viewerInfo()`);
          const keyLog = await cdp.evaluate(`window.__af.keyLog()`);
          // The viewer shows the inspected asset; URLs tell the assets apart
          // only when the library serves per-asset URLs.
          // Library URLs carry the asset id.
          const urlOk = Boolean(viewed.src) && viewed.src.includes(expected.id);
          // The grid may not render behind the viewer; then the ring is checked after closing it.
          const ok = (viewed.ring === expected.id || viewed.ringCount === 0) && urlOk;
          if (!ok) fail(`${label}: viewer shows ${JSON.stringify(viewed)} expected ${expected.id} keys=${JSON.stringify(keyLog.slice(-4))}`);
          mark({ ok, viewed });
          await send("keyDown", "Escape"); await send("keyUp", "Escape");
          await cdp.evaluate(`window.__af.frames(4)`);
          await assertAlive(`after closing the viewer (${label})`);
          // Closing the viewer hands focus back to the ringed card.
          const closed = await settle();
          if (!closed.ok || closed.ringId !== expected.id) fail(`${label}: after closing the viewer ${JSON.stringify(closed)} expected ${expected.id}`);
          mark({ ok: closed.ok && closed.ringId === expected.id, afterClose: true, ms: closed.ms });
          await waitForCdp(cdp, `!document.querySelector(".workspace")?.classList.contains("preview-open")`, "viewer closed", 8000);
        } else if (action === "Delete") {
          try {
            await waitForCdp(cdp, `document.querySelector(".delete-modal")`, "delete dialog", 8000);
          } catch (error) {
            const ring = await cdp.evaluate(`window.__af.ringIds()`);
            fail(`${label}: no confirmation dialog (ring ${JSON.stringify(ring.map((id) => id.slice(0, 8)))})`);
            mark({ ok: false });
            continue;
          }
          const subject = await cdp.evaluate(`document.querySelector(".delete-subject")?.textContent || ""`);
          // The library keeps a hashed file name; the dialog shows the seeded one.
          const stem = (String(expected.name || "").match(/arrowfocus\d{3}/) || [""])[0];
          const ok = Boolean(stem) && subject.includes(stem);
          if (!ok) fail(`${label}: dialog subject ${JSON.stringify(subject)} expected asset ${expected.id} (${expected.name})`);
          mark({ ok, subject });
          await send("keyDown", "Escape"); await send("keyUp", "Escape");
          await waitForCdp(cdp, `!document.querySelector(".delete-modal")`, "delete dialog closed", 8000);
          const still = await ctx.api(origin, "GET", `/api/assets?project=default&view=gallery&limit=1`);
          if (!still?.assets?.length) fail(`${label}: library empty after cancelled delete`);
        } else {
          // Space on the ringed, focused card re-selects that same card: the
          // ring stays on the expected card, nothing opens, nothing clears.
          const result = await settle();
          const info = await cdp.evaluate(`({ preview: Boolean(document.querySelector(".workspace")?.classList.contains("preview-open")), dialog: Boolean(document.querySelector(".delete-modal")), ring: window.__af.ringIds() })`);
          const ok = result.ok && info.ring.length === 1 && info.ring[0] === expected.id && !info.preview && !info.dialog;
          if (!ok) fail(`${label}: ${JSON.stringify({ result, info, expected: expected.id })}`);
          mark({ ok, ring: info.ring.map((id) => id.slice(0, 8)), ms: result.ms });
        }
        // After every action the focus rule still holds.
        const after = await settle();
        if (!after.ok) fail(`${label}: focus/ring after action ${after.reason} ${JSON.stringify(after)}`);
      }

      // d: the viewer closes with Escape and the next key follows at once, in
      // the same burst; focus must already be back on the ringed card.
      const openViewerAfterBurst = async (plan, label) => {
        await burst([...plan.keys, "Enter"]);
        await waitForCdp(cdp, `document.querySelector(".workspace")?.classList.contains("preview-open")`, `viewer open (${label})`, 8000);
        await cdp.evaluate(`window.__af.frames(4)`);
      };
      const viewerId = async () => {
        const src = (await cdp.evaluate(`window.__af.viewerInfo()`)).src;
        return (src.match(/previews\/([^./?]+)/) || [])[1] || "";
      };
      for (const follow of ["Space", "ArrowDown", "Enter", "Delete"]) {
        await freshStart();
        const plan = planKeys("mixed", 6, columns);
        const expected = order[plan.finalIndex];
        const label = `${tag} viewer Escape then ${follow} at once`;
        await openViewerAfterBurst(plan, label);
        await burst(["Escape", follow]);
        let ok = false;
        let detail = {};
        if (follow === "Space") {
          const r = await settle();
          const info = await cdp.evaluate(`({ preview: Boolean(document.querySelector(".workspace")?.classList.contains("preview-open")), dialog: Boolean(document.querySelector(".delete-modal")), ring: window.__af.ringIds() })`);
          ok = r.ok && r.ringId === expected.id && !info.preview && !info.dialog && info.ring.length === 1;
          detail = { r, info };
        } else if (follow === "ArrowDown") {
          const target = order[plan.finalIndex + columns];
          const r = await settle();
          ok = r.ok && r.ringId === target.id;
          detail = { r, target: target.id };
        } else if (follow === "Enter") {
          try { await waitForCdp(cdp, `document.querySelector(".workspace")?.classList.contains("preview-open")`, "viewer reopened", 8000); } catch { /* checked below */ }
          await cdp.evaluate(`window.__af.frames(4)`);
          const id = await viewerId();
          ok = id === expected.id;
          detail = { id };
          await send("keyDown", "Escape"); await send("keyUp", "Escape");
          const r = await settle();
          ok = ok && r.ok && r.ringId === expected.id;
          detail.after = r;
        } else {
          try { await waitForCdp(cdp, `document.querySelector(".delete-modal")`, "delete dialog", 8000); } catch { /* checked below */ }
          const subject = await cdp.evaluate(`document.querySelector(".delete-subject")?.textContent || ""`);
          const stem = (String(expected.name || "").match(/arrowfocus\d{3}/) || [""])[0];
          ok = Boolean(stem) && subject.includes(stem);
          detail = { subject };
          await send("keyDown", "Escape"); await send("keyUp", "Escape");
          const r = await settle();
          ok = ok && r.ok && r.ringId === expected.id;
          detail.after = r;
        }
        if (!ok) fail(`${label}: ${JSON.stringify(detail)} expected ${expected.id}`);
        stats.byScenario.push({ label, ok, expected: expected.id.slice(0, 8) });
        stats.scenarios += 1;
      }
      // d2: paging inside the viewer, then close: focus returns to the card
      // the selection ring is on (whether the ring follows the paging is recorded).
      {
        await freshStart();
        const plan = planKeys("mixed", 6, columns);
        const expected = order[plan.finalIndex];
        const label = `${tag} viewer paging then close`;
        await openViewerAfterBurst(plan, label);
        await burst(["ArrowRight", "ArrowRight", "ArrowRight"]);
        await cdp.evaluate(`window.__af.frames(8)`);
        const viewed = await viewerId();
        await send("keyDown", "Escape"); await send("keyUp", "Escape");
        const r = await settle();
        const ok = r.ok && viewed !== expected.id;
        if (!ok) fail(`${label}: viewed ${viewed} opened on ${expected.id} after close ${JSON.stringify(r)}`);
        stats.pagingFollowsRing = r.ringId === viewed;
        stats.byScenario.push({ label, ok, openedOn: expected.id.slice(0, 8), viewedAfterPaging: viewed.slice(0, 8), ringAfterClose: (r.ringId || "").slice(0, 8), ringFollowsPaging: r.ringId === viewed });
        stats.scenarios += 1;
      }
      // e: menus and dialogs hand the focus back to the ringed card.
      {
        const menuCard = order[2];
        const cardExpr = `document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="${menuCard.id}"]')`;
        for (const closer of ["Escape", "click outside"]) {
          await freshStart();
          const label = `${tag} context menu closed by ${closer}`;
          await clickCenter(cdp, cardExpr, { button: "right", label: "card for the context menu" });
          await waitForCdp(cdp, `document.querySelector(".context-menu")`, "context menu open");
          if (closer === "Escape") { await send("keyDown", "Escape"); await send("keyUp", "Escape"); }
          else await clickCenter(cdp, `document.querySelector(".detail-heading")`, { label: "blank area" });
          await waitForCdp(cdp, `!document.querySelector(".context-menu")`, "context menu closed");
          const r = await settle();
          const ok = r.ok && r.ringId === menuCard.id;
          if (!ok) fail(`${label}: ${JSON.stringify(r)} expected ${menuCard.id}`);
          stats.byScenario.push({ label, ok, ms: r.ms, reason: r.reason });
          stats.scenarios += 1;
        }
        await freshStart();
        const label = `${tag} delete dialog closed by Cancel`;
        await send("keyDown", "Delete"); await send("keyUp", "Delete");
        await waitForCdp(cdp, `document.querySelector(".delete-modal")`, "delete dialog");
        await clickCenter(cdp, `document.querySelector(".delete-modal .neutral-button")`, { label: "dialog Cancel" });
        await waitForCdp(cdp, `!document.querySelector(".delete-modal")`, "delete dialog closed");
        const r = await settle();
        const ok = r.ok && r.ringId === order[0].id;
        if (!ok) fail(`${label}: ${JSON.stringify(r)} expected ${order[0].id}`);
        stats.byScenario.push({ label, ok, ms: r.ms, reason: r.reason });
        stats.scenarios += 1;
      }
      // f: detail-pane controls (prompt, note, tag input): Escape keeps its
      // meaning and hands the focus back to the ringed card, also when the next
      // key follows in the same batch.
      const serverAsset = async (id) => {
        const payload = await ctx.api(origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`);
        return payload?.asset ?? payload;
      };
      const snap = async () => {
        const a = await serverAsset(order[0].id);
        return JSON.stringify({ prompt: a.prompt || "", note: a.note || "", tags: a.tags || [] });
      };
      const typeText = async (text) => {
        for (const ch of text) {
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
        }
      };
      const CONTROLS = {
        prompt: { open: `document.querySelector("#asset-prompt")`, field: `textarea.detail-editor[aria-label="编辑提示词"]` },
        note: { open: `document.querySelector("#asset-note")`, field: `textarea.detail-editor[aria-label="编辑备注"]` },
        tag: { open: `document.querySelector(".add-tag:not([data-tag-measure-add])")`, field: `input[aria-label="标签名称"]` },
      };
      const openControl = async (ctl, text = "zz") => {
        const def = CONTROLS[ctl];
        await clickCenter(cdp, def.open, { label: `${ctl} control` });
        await waitForCdp(cdp, `document.querySelector('${def.field}') && document.activeElement === document.querySelector('${def.field}')`, `${ctl} control focused`);
        if (text) {
          await typeText(text);
          await waitForCdp(cdp, `document.querySelector('${def.field}').value.endsWith(${JSON.stringify(text)})`, `${ctl} text typed`);
        }
      };
      const activeInfo = () => cdp.evaluate(`(() => { const a = document.activeElement; return { tag: a?.tagName || "", cls: String(a?.className || "").slice(0, 40), label: a?.getAttribute?.("aria-label") || "", ringCard: Boolean(a?.classList?.contains("asset-card") && a.classList.contains("asset-selected") && !a.classList.contains("asset-card-virtual-placeholder")), ring: window.__af.ringIds().length }; })()`);
      // The key after Escape (already sent in the same batch) acted on the ringed card?
      const checkFollow = async (follow, expectedIndex) => {
        const expected = order[expectedIndex];
        if (follow === "Space") {
          const r = await settle();
          const info = await cdp.evaluate(`({ preview: Boolean(document.querySelector(".workspace")?.classList.contains("preview-open")), dialog: Boolean(document.querySelector(".delete-modal")), ring: window.__af.ringIds() })`);
          return { ok: r.ok && r.ringId === expected.id && !info.preview && !info.dialog && info.ring.length === 1, r, info };
        }
        if (follow === "ArrowDown") {
          const target = order[expectedIndex + columns];
          const r = await settle();
          return { ok: r.ok && r.ringId === target.id, r, target: target.id };
        }
        if (follow === "Enter") {
          try { await waitForCdp(cdp, `document.querySelector(".workspace")?.classList.contains("preview-open")`, "viewer open", 8000); } catch { /* checked below */ }
          await cdp.evaluate(`window.__af.frames(4)`);
          const id = await viewerId();
          await send("keyDown", "Escape"); await send("keyUp", "Escape");
          const r = await settle();
          return { ok: id === expected.id && r.ok && r.ringId === expected.id, id, after: r };
        }
        try { await waitForCdp(cdp, `document.querySelector(".delete-modal")`, "delete dialog", 8000); } catch { /* checked below */ }
        const subject = await cdp.evaluate(`document.querySelector(".delete-subject")?.textContent || ""`);
        const stem = (String(expected.name || "").match(/arrowfocus\d{3}/) || [""])[0];
        await send("keyDown", "Escape"); await send("keyUp", "Escape");
        const r = await settle();
        return { ok: Boolean(stem) && subject.includes(stem) && r.ok && r.ringId === expected.id, subject, after: r };
      };
      const record = (label, ok, extra = {}) => { stats.byScenario.push({ label, ok, ...extra }); stats.scenarios += 1; };
      for (const ctl of Object.keys(CONTROLS)) {
        // Escape alone: focus on the ringed card, old Escape meaning intact.
        await freshStart();
        const before = await snap();
        await openControl(ctl);
        await burst(["Escape"]);
        await waitForCdp(cdp, `!document.querySelector('${CONTROLS[ctl].field}')`, `${ctl} control closed`);
        const r = await settle();
        const after = await snap();
        const hint = await cdp.evaluate(`Boolean(document.querySelector(".detail-editor-hint"))`);
        const seen = await activeInfo();
        stats.detailEscape = { ...(stats.detailEscape || {}), [`${tag} ${ctl}`]: seen };
        const labelA = `${tag} Escape in the ${ctl} control`;
        const okA = r.ok && r.ringId === order[0].id && before === after && !hint;
        if (!okA) fail(`${labelA}: focus ${JSON.stringify(r)} server before/after ${before} / ${after} draft hint ${hint}`);
        record(labelA, okA, { ms: r.ms, unchanged: before === after });
        // Escape and the next key in one batch.
        for (const follow of ["ArrowDown", "Space", "Enter", "Delete"]) {
          await freshStart();
          await openControl(ctl);
          await burst(["Escape", follow]);
          const result = await checkFollow(follow, 0);
          const labelB = `${tag} ${ctl} Escape then ${follow} at once`;
          if (!result.ok) fail(`${labelB}: ${JSON.stringify(result)}`);
          record(labelB, result.ok);
        }
      }
      // a: Enter in the tag input adds the tag and the focus goes to the card.
      {
        await freshStart();
        const newTag = `fx${columns}c${Date.now() % 100000}`;
        await openControl("tag", newTag);
        await send("keyDown", "Enter"); await send("keyUp", "Enter");
        const r = await settle();
        let added = false;
        for (let i = 0; i < 40 && !added; i += 1) {
          added = ((await serverAsset(order[0].id)).tags || []).includes(newTag);
          if (!added) await sleep(100);
        }
        const labelA = `${tag} tag Enter adds the tag`;
        if (!(r.ok && r.ringId === order[0].id && added)) fail(`${labelA}: focus ${JSON.stringify(r)} tag added ${added}`);
        record(labelA, r.ok && added, { ms: r.ms });
      }
      // b: Ctrl+Enter in the note editor: recorded only.
      {
        await freshStart();
        await openControl("note", "nb");
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
        await cdp.evaluate(`window.__af.frames(8)`);
        const seen = await activeInfo();
        const savedNote = (await serverAsset(order[0].id)).note || "";
        stats.noteCtrlEnter = { ...(stats.noteCtrlEnter || {}), [tag]: { ...seen, savedNote } };
        record(`${tag} note Ctrl+Enter (recorded)`, true, { ...seen, savedNote });
      }
      // c: a click on another inspector input keeps the focus there.
      {
        await freshStart();
        await openControl("note", "");
        await clickCenter(cdp, CONTROLS.tag.open, { label: "tag button while the note is focused" });
        await waitForCdp(cdp, `document.querySelector('${CONTROLS.tag.field}')`, "tag input");
        await cdp.evaluate(`window.__af.frames(6)`);
        const seen = await activeInfo();
        const okC = seen.label === "标签名称";
        if (!okC) fail(`${tag} click on another inspector input lost focus: ${JSON.stringify(seen)}`);
        record(`${tag} click on another input keeps the focus there`, okC, seen);
        await burst(["Escape"]);
        const r = await settle();
        if (!r.ok) fail(`${tag} focus after cleanup Escape: ${JSON.stringify(r)}`);
      }
      // d: switching the view from the sidebar while an inspector input holds focus.
      {
        await freshStart();
        await openControl("tag", "x");
        await clickCenter(cdp, `Array.from(document.querySelectorAll(".nav-row")).find((b) => b.getAttribute("aria-current") !== "page")`, { label: "another sidebar view" });
        await cdp.evaluate(`window.__af.frames(10)`);
        const seen = await cdp.evaluate(`(() => { const a = document.activeElement; return { tag: a?.tagName || "", cls: String(a?.className || "").slice(0, 40), isNavRow: Boolean(a?.closest?.(".nav-row")), ringCard: Boolean(a?.classList?.contains("asset-card")), current: document.querySelector('.nav-row[aria-current="page"]')?.getAttribute("aria-label") || "" }; })()`);
        const okD = seen.tag !== "BODY";
        if (!okD) fail(`${tag} view switch with an inspector input focused left focus on BODY: ${JSON.stringify(seen)}`);
        stats.viewSwitchFocus = { ...(stats.viewSwitchFocus || {}), [tag]: seen };
        record(`${tag} view switch while an inspector input is focused`, okD, seen);
        await reloadCdpAndWaitForApp(cdp);
        await bootPage();
        await setColumns(columns);
      }
      // g: multi-selection guard. Three cards (one far outside the mounted
      // range) are selected; a context-menu Escape, a dialog Escape or an
      // inspector-input Escape is followed at once by Space, Delete or an arrow.
      {
        const selectionCount = async () => {
          await send("keyDown", "Delete"); await send("keyUp", "Delete");
          try { await waitForCdp(cdp, `document.querySelector(".delete-modal")`, "count dialog", 3000); } catch { return 0; }
          const subject = await cdp.evaluate(`document.querySelector(".delete-subject")?.textContent || ""`);
          await send("keyDown", "Escape"); await send("keyUp", "Escape");
          await waitForCdp(cdp, `!document.querySelector(".delete-modal")`, "count dialog closed");
          const count = (subject.match(/^(\d+) 个素材/) || [])[1];
          return count ? Number(count) : (subject ? 1 : 0);
        };
        const multiSelect = async () => {
          await freshStart();
          await clickCenter(cdp, `document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="${order[1].id}"]')`, { modifiers: 4, label: "second card (cmd)" });
          await cdp.evaluate(`(() => { const g = document.querySelector(".asset-grid"); g.scrollTop = g.scrollHeight * 0.5; return window.__af.frames(6); })()`);
          const farId = await cdp.evaluate(`(() => { const g = document.querySelector(".asset-grid").getBoundingClientRect(); const c = Array.from(document.querySelectorAll(".asset-card:not(.asset-card-virtual-placeholder)")).find((el) => { const r = el.getBoundingClientRect(); return r.top > g.top + 20 && r.bottom < g.bottom - 20; }); return c ? c.getAttribute("data-asset-id") : ""; })()`);
          if (!farId || order.findIndex((entry) => entry.id === farId) < 20) throw new Error(`multi-select: no far card found (${farId})`);
          await clickCenter(cdp, `document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="${farId}"]')`, { modifiers: 4, label: "far card (cmd)" });
          const count = await selectionCount();
          if (count !== 3) throw new Error(`multi-select setup holds ${count} cards, expected 3`);
          return farId;
        };
        const multiRule = { arrows: "App.tsx returns early for arrows while more than one card is selected: selection must stay" };
        stats.multiSelectRule = multiRule.arrows;
        for (const event of ["context menu Escape", "delete dialog Escape", "detail input Escape"]) {
          for (const follow of ["Space", "Delete", "ArrowDown"]) {
            const farId = await multiSelect();
            const label = `${tag} multi-select: ${event} then ${follow} at once`;
            const ringBefore = await cdp.evaluate(`window.__af.ringIds()`);
            const farCard = `document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="${farId}"]')`;
            if (event === "context menu Escape") {
              await clickCenter(cdp, farCard, { button: "right", label: "far card (right click)" });
              await waitForCdp(cdp, `document.querySelector(".context-menu")`, "context menu open");
            } else if (event === "delete dialog Escape") {
              await send("keyDown", "Delete"); await send("keyUp", "Delete");
              await waitForCdp(cdp, `document.querySelector(".delete-modal")`, "delete dialog open");
            } else {
              const field = await cdp.evaluate(`Boolean(document.querySelector(".details textarea, .details input[type=text], .details .detail-editor"))`);
              if (!field) { stats.multiDetailInputs = false; record(`${label} (no detail input in a multi-selection, skipped)`, true, { skipped: true }); continue; }
            }
            const activeBefore = await activeInfo();
            await burst(["Escape", follow]);
            await cdp.evaluate(`window.__af.frames(8)`);
            const steps = { event, follow, activeBefore, activeAfterKeys: await activeInfo() };
            let ok = true;
            if (follow === "Delete") {
              try { await waitForCdp(cdp, `document.querySelector(".delete-modal")`, "delete dialog", 5000); } catch { ok = false; steps.noDialog = true; }
              const subject = await cdp.evaluate(`document.querySelector(".delete-subject")?.textContent || ""`);
              steps.dialogSubject = subject;
              ok = ok && /^3 个素材/.test(subject);
              await send("keyDown", "Escape"); await send("keyUp", "Escape");
              await waitForCdp(cdp, `!document.querySelector(".delete-modal")`, "dialog closed", 5000).catch(() => {});
            }
            const countAfter = await selectionCount();
            const ringAfter = await cdp.evaluate(`window.__af.ringIds()`);
            steps.count = countAfter;
            steps.ringSame = JSON.stringify(ringBefore) === JSON.stringify(ringAfter);
            steps.activeAtEnd = await activeInfo();
            ok = ok && countAfter === 3 && steps.ringSame;
            if (!ok) fail(`${label}: ${JSON.stringify({ ...steps, ringBefore: ringBefore.map((id) => id.slice(0, 8)), ringAfter: ringAfter.map((id) => id.slice(0, 8)) })}`);
            record(label, ok, steps);
          }
        }
        // A programmatic or assistive-technology click (no pointer, detail 0)
        // is a real activation: in a multi-selection it selects just that card.
        {
          const farId = await multiSelect();
          const label = `${tag} multi-select: programmatic click() selects only that card`;
          await cdp.evaluate(`document.querySelector('.asset-card:not(.asset-card-virtual-placeholder)[data-asset-id="${farId}"]').click()`);
          await cdp.evaluate(`window.__af.frames(8)`);
          const ring = await cdp.evaluate(`window.__af.ringIds()`);
          const count = await selectionCount();
          const ok = count === 1 && ring.length === 1 && ring[0] === farId;
          if (!ok) fail(`${label}: ${JSON.stringify({ count, ring: ring.map((id) => id.slice(0, 8)), farId: farId.slice(0, 8) })}`);
          record(label, ok, { count });
        }
      }
    }

    // Everything above was trusted CDP input; the page counted the keys.
    const trustedKeys = await cdp.evaluate(`window.__af.trustedKeyCount()`);
    const untrusted = await cdp.evaluate(`window.__af.untrustedKeyCount()`);
    if (untrusted !== 0) failures.push(`untrusted key events reached the page: ${untrusted}`);
    if (failures.length) {
      throw new Error(`gallery-arrow-focus: ${failures.length} failure(s): ${failures.join(" | ")} :: ${JSON.stringify(stats)}`);
    }
    return { ok: true, trustedKeyEvents: trustedKeys, ...stats };
  } finally {
    if (cdp) cdp.close();
    const pid = Number.parseInt(await readFile(pidFile, "utf8").catch(() => "0"), 10);
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, "SIGTERM"); } catch {}
      await sleep(1500); /* e2e-sleep: grace period for the desktop shell to exit before SIGKILL */
      try { process.kill(pid, 0); process.kill(pid, "SIGKILL"); } catch {}
    }
    if (launched.waiter && launched.waiter.exitCode === null) {
      try { launched.waiter.kill("SIGTERM"); } catch {}
    }
    await rm(guiRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {});
  }
}

// The desktop shell only reads staged uploads: stage the bytes, then create.
async function stageAndCreate(ctx, origin, bytes, n) {
  const staged = await fetch(`${origin}/api/import/stage`, {
    method: "POST",
    headers: {
      "content-type": "image/png",
      "x-mosa-file-name": encodeURIComponent(`arrowfocus${n}.png`),
      "x-mosa-client-token": ctx.token,
    },
    body: bytes,
  });
  if (!staged.ok) throw new Error(`import stage failed (${staged.status}) for ${n}`);
  const { path } = await staged.json();
  return ctx.api(origin, "POST", "/api/assets/create", {
    projectId: "default", imagePath: path, prompt: `arrow focus ${n}`, asset: `arrowfocus${n}.png`,
  });
}

async function seed(ctx, origin, bytes) {
  const workers = 6;
  for (let created = 0; created < TOTAL; created += workers) {
    const batch = Math.min(workers, TOTAL - created);
    await Promise.all(Array.from({ length: batch }, (_, offset) => {
      const n = String(created + offset).padStart(3, "0");
      return stageAndCreate(ctx, origin, bytes, n);
    }));
  }
  // Every asset must carry its final dimensions before the page measures:
  // cards render as 1:1 placeholders until the real ratios land.
  for (let i = 0; i < 120; i += 1) {
    if ((await listOrder(ctx, origin, true)) >= TOTAL) return;
    await sleep(500); /* e2e-sleep: polling the server-side dimension backfill, no page event to wait on */
  }
  throw new Error("import dimension backfill never settled");
}

// Gallery order (what the page lists); with `countReady` only counts assets
// that already hold their dimensions.
async function listOrder(ctx, origin, countReady = false) {
  const out = [];
  let cursor = "";
  do {
    const data = await ctx.api(origin, "GET",
      `/api/assets?project=default&view=gallery&limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const asset of data.assets || []) {
      const fields = asset.business_fields || {};
      if (countReady && !(Number(fields.width) > 0 && Number(fields.height) > 0)) return -1;
      out.push({ id: asset.id, name: asset.name || asset.asset || "", urls: [asset.preview_url, asset.image_url].filter(Boolean) });
    }
    cursor = data.page?.nextCursor || "";
  } while (cursor);
  return countReady ? out.length : out;
}

// Installed once in the renderer. Reads only; the keys come from CDP.
const PAGE_HELPERS = `(() => {
  const frames = async (count = 2) => { for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve)); };
  const grid = () => document.querySelector(".asset-grid");
  const ringIds = () => Array.from(document.querySelectorAll(".asset-card.asset-selected")).map((el) => el.getAttribute("data-asset-id"));
  const keyLog = [];
  let trusted = 0, untrusted = 0;
  window.addEventListener("keydown", (event) => {
    if (event.isTrusted) trusted += 1; else untrusted += 1;
    keyLog.push({ key: event.key, t: Math.round(performance.now()), ring: ringIds()[0] || "", active: document.activeElement?.getAttribute?.("data-asset-id") || "" });
  }, true);
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    const g = grid().getBoundingClientRect();
    const visible = Math.min(r.bottom, g.bottom) - Math.max(r.top, g.top);
    return r.width > 0 && visible >= r.height * 0.5;
  };
  // Waits for the focus to follow the ring: the focused element is the real
  // (non-placeholder) card of the ringed asset, in view, steady for 3 frames.
  async function settleFocus(timeoutMs) {
    const t0 = performance.now();
    await frames(2);
    let steady = 0, last = null;
    for (;;) {
      const ring = ringIds();
      const active = document.activeElement;
      const activeId = active?.getAttribute?.("data-asset-id") || "";
      let reason = "";
      if (ring.length !== 1) reason = "ring count " + ring.length;
      else if (!active || !active.classList.contains("asset-card") || active.classList.contains("asset-card-virtual-placeholder")) reason = "active is not a real card (" + (active?.tagName || "none") + "." + (active?.className || "") + ")";
      else if (activeId !== ring[0]) reason = "active card " + activeId.slice(0, 8) + " != ring " + ring[0].slice(0, 8);
      else if (!inView(active)) reason = "ring card not in view";
      const state = { ok: !reason, reason, ringId: ring[0] || "", activeId, ms: Math.round(performance.now() - t0) };
      if (state.ok && last && last.ringId === state.ringId) steady += 1; else steady = state.ok ? 1 : 0;
      last = state;
      if (steady >= 3) return state;
      if (performance.now() - t0 > timeoutMs) return state;
      await frames(1);
    }
  }
  // The viewer's asset: what the inspector shows is the selection ring after
  // the viewer opened, and the displayed image URL carries the asset.
  function viewerInfo() {
    const img = document.querySelector(".viewer-image");
    return { ring: ringIds()[0] || "", ringCount: ringIds().length, src: img?.getAttribute("src") || "" };
  }
  window.__af = { frames, ringIds, settleFocus, viewerInfo, keyLog: () => keyLog.slice(), resetKeyLog: () => { keyLog.length = 0; }, trustedKeyCount: () => trusted, untrustedKeyCount: () => untrusted };
  return "installed";
})()`;

async function waitForHealthFile(filePath, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = JSON.parse(await readFile(filePath, "utf8"));
      if (health?.product === "mosa") return health;
    } catch {}
    await sleep(250);
  }
  throw new Error("desktop health file timeout");
}

function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolvePort(address.port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
