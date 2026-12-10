// GravityPort desktop-window input flow (task 127): launches the REAL desktop
// shell (desktop/main.mjs with preload) and drives the UI exclusively through
// CDP mouse/keyboard helpers (_cdp.mjs) — trusted browser input that
// goes through Chromium's hit-testing, not element.click(). This is the layer
// the web-driver flows (plain Electron window, no desktop chain) never cover:
// preload wiring, the brandbar safe area, the real toolbar layout.
//
// What this flow deliberately cannot see: a window-server drag region that
// eats OS-level input before Chromium (the task-127 startup.html regression).
// CDP input bypasses that layer, so the guard for it lives in
// test/desktop-shell-contract.test.mjs plus the OS-level
// scripts/packaged-input-smoke.mjs check.
import { DISABLEABLE_BRIDGES } from "../../lib/runtime-bridges.mjs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { readFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopGui } from "../desktop-gui-launcher.mjs";
import { ensureElectronExecutablePath } from "../desktop-runtime-paths.mjs";
import { clickCenter, connectCdp, dispatchMouse, doubleClick, pointOf, waitFor as waitForCdp } from "./_cdp.mjs";

export const name = "desktop-input";
export const description = "real desktop window: trusted CDP input drives nav/cards/viewer/search/sort/settings/scroll/context-menu/keyboard; 56px top strip, no simulated traffic lights";
// Task 461: exactly one step puts real files on the system clipboard
// (write-clipboard-files bridge); without MOSA_E2E_SYSTEM_CLIPBOARD=1 that
// one step skips loudly and everything else runs as usual.
export const systemClipboard = "steps";

const SEED_COUNT = 60;

export async function run(ctx) {
  await ctx.prepare();
  const guiRoot = join(ctx.userDataDir, "..", "desktop-gui");
  await mkdir(join(guiRoot, "generated-images"), { recursive: true });
  await mkdir(join(guiRoot, "codex-sessions"), { recursive: true });
  await mkdir(join(guiRoot, "grok-sessions"), { recursive: true });
  await mkdir(join(guiRoot, "cowart-data"), { recursive: true });

  const port = await freePort();
  const cdpPort = await freePort();
  const pidFile = join(guiRoot, "pid.txt");
  const logFile = join(guiRoot, "main.log");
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
    logFile,
    healthUrl: `http://127.0.0.1:${port}/api/health`,
    healthFile,
  });

  let cdp = null;
  try {
    await waitForHealthFile(healthFile);
    const origin = `http://127.0.0.1:${port}`;
    const seededIds = await seedAssets(ctx, port);
    cdp = await connectCdp(cdpPort, `http://127.0.0.1:${port}`);
    await cdp.evaluate(`(() => {
      window.__inputLog = [];
      for (const type of ["pointerdown", "mousedown", "mouseup", "click", "dblclick", "keydown", "wheel", "contextmenu"]) {
        document.addEventListener(type, (event) => {
          window.__inputLog.push({ type, trusted: event.isTrusted });
        }, true);
      }
      return "probe installed";
    })()`);

    const failures = [];
    const step = async (label, fn) => {
      try {
        await fn();
        console.log(`[desktop-input] ok: ${label}`);
      } catch (error) {
        failures.push(`${label}: ${error.message}`);
        console.error(`[desktop-input] FAIL: ${label}: ${error.message}`);
      }
    };
    // Wraps a step so it fails unless at least one trusted input event reached
    // the DOM while it ran — the point of this flow is real input, and a
    // silently-dead input path must not pass by way of some fallback.
    const trusted = (fn) => async () => {
      const before = await cdp.evaluate(`window.__inputLog.filter((e) => e.trusted).length`);
      await fn();
      await sleep(250);
      const after = await cdp.evaluate(`window.__inputLog.filter((e) => e.trusted).length`);
      if (after <= before) throw new Error("no trusted input event reached the DOM during this step");
    };
    // Task 461: a step that drives the REAL system clipboard only runs when
    // the runner granted it; otherwise it is skipped loudly (the verdict
    // records the skip).
    const systemStep = (label, fn) => (ctx.systemClipboard ? step(label, fn) : ctx.skipStep(label, "system-clipboard"));

    await step("top strip is 56px with no simulated traffic lights", async () => {
      const layout = await cdp.evaluate(`(() => {
        const rect = (selector) => {
          const el = document.querySelector(selector);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, height: r.height };
        };
        return {
          traffic: document.querySelectorAll(".traffic").length,
          brandbar: rect(".brandbar"),
          toolbar: rect(".toolbar"),
          detail: rect(".detail-heading"),
        };
      })()`);
      if (layout.traffic !== 0) throw new Error(`simulated traffic lights present: ${layout.traffic}`);
      if (!layout.brandbar || !layout.toolbar) throw new Error(`layout missing: ${JSON.stringify(layout)}`);
      if (Math.round(layout.brandbar.height) !== 56 || Math.round(layout.brandbar.top) !== 0) {
        throw new Error(`brandbar ${JSON.stringify(layout.brandbar)}`);
      }
      if (Math.round(layout.toolbar.height) !== 56 || Math.round(layout.toolbar.top) !== 0) {
        throw new Error(`toolbar ${JSON.stringify(layout.toolbar)}`);
      }
      if (layout.detail && (Math.round(layout.detail.height) !== 56 || Math.round(layout.detail.top) !== 0)) {
        throw new Error(`detail-heading ${JSON.stringify(layout.detail)}`);
      }
    });

    await step("sidebar overflow (40 groups): brandbar and settings stay put while only the middle scrolls", async () => {
      // Real libraries have long sidebars; a flex column without scroll
      // protection squeezes the brandbar down to its 16px text (task 127 on
      // the production library), which shoves the nav under the native
      // traffic lights. And when the whole sidebar was the scroller, scrolling
      // carried the nav under the traffic lights and pushed the settings entry
      // below the fold (11-27, the maintainer's library). Only .sidebar-scroll
      // may scroll: the brandbar (drag region) and the footer stay fixed.
      for (let index = 0; index < 40; index += 1) {
        const name = `desktop-input-group-${index}`;
        await ctx.api(origin, "POST", "/api/groups", { projectId: "default", name });
        await ctx.api(origin, "POST", "/api/assets/batch", {
          action: "group", projectId: "default", assetIds: [seededIds[index % seededIds.length]], group: name,
        });
      }
      // The new groups reach the sidebar through the live refresh; a fixed
      // 500ms pause sometimes measured before they rendered (macOS CI).
      await waitForUi(cdp, `(() => { const s = document.querySelector(".sidebar-scroll"); return Boolean(s) && s.scrollHeight > s.clientHeight; })()`, "sidebar overflow from 40 groups");
      const measure = `(() => {
        const rect = (selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; };
        const scroller = document.querySelector(".sidebar-scroll");
        const user = document.querySelector(".user-button");
        const u = user.getBoundingClientRect();
        // What sits under the traffic lights (x 16..75, centred on y 25) and
        // under the settings entry's centre.
        const underLights = document.elementFromPoint(40, 25);
        const underUser = document.elementFromPoint(u.left + u.width / 2, u.top + u.height / 2);
        return {
          brandbar: rect(".brandbar"),
          scroller: rect(".sidebar-scroll"),
          user: rect(".user-button"),
          viewport: window.innerHeight,
          scrollTop: scroller.scrollTop,
          asideScrollTop: document.querySelector(".sidebar").scrollTop,
          lightsInBrandbar: Boolean(underLights && underLights.closest(".brandbar")),
          userReachable: Boolean(underUser && user.contains(underUser)),
        };
      })()`;
      const check = (layout, label) => {
        if (Math.round(layout.brandbar.height) !== 56 || Math.round(layout.brandbar.top) !== 0) {
          throw new Error(`${label}: brandbar moved or squashed ${JSON.stringify(layout)}`);
        }
        if (Math.round(layout.scroller.top) < 56) throw new Error(`${label}: the scrolling list starts under the titlebar ${JSON.stringify(layout)}`);
        if (!layout.lightsInBrandbar) throw new Error(`${label}: something other than the brandbar sits under the traffic lights ${JSON.stringify(layout)}`);
        if (layout.user.bottom > layout.viewport + 0.5 || layout.user.top < layout.scroller.bottom - 0.5 || !layout.userReachable) {
          throw new Error(`${label}: settings entry not fully visible below the list ${JSON.stringify(layout)}`);
        }
        if (layout.asideScrollTop !== 0) throw new Error(`${label}: the whole sidebar scrolled ${JSON.stringify(layout)}`);
      };
      const before = await cdp.evaluate(measure);
      check(before, "before scrolling");
      await cdp.evaluate(`(() => { const s = document.querySelector(".sidebar-scroll"); s.scrollTop = s.scrollHeight; })()`);
      await waitForUi(cdp, `document.querySelector(".sidebar-scroll").scrollTop > 0`, "sidebar list scrolled");
      const after = await cdp.evaluate(measure);
      check(after, "scrolled to the bottom");
      if (Math.round(after.user.top) !== Math.round(before.user.top)) {
        throw new Error(`settings entry moved while the list scrolled ${JSON.stringify({ before: before.user, after: after.user })}`);
      }
      // Later steps click rows near the top of the list.
      await cdp.evaluate(`document.querySelector(".sidebar-scroll").scrollTop = 0`);
    });

    // The 40-group setup above journals ~80 library changes; while that
    // stream is still arriving the sidebar re-renders continuously, and a
    // trusted click measured mid-stream can land on a node that a re-render
    // replaces before mouseReleased (352: this step lost its click on macOS
    // and Windows CI in the same run, then every later step passed). Wait for
    // the library to go quiet first, then retry the trusted click the way the
    // sort-menu step below does — the assertions themselves never move.
    const waitForLibraryQuiet = async (label) => {
      const deadline = Date.now() + 30000;
      let lastRevision = null;
      let stableSince = Date.now();
      for (;;) {
        if (Date.now() >= deadline) throw new Error(`library never went quiet before ${label}`);
        const { revision } = await ctx.api(origin, "GET", "/api/library-revision?project=default");
        if (revision !== lastRevision) { lastRevision = revision; stableSince = Date.now(); }
        else if (Date.now() - stableSince >= 1500) { await sleep(300); return; }
        await sleep(250);
      }
    };
    const trustedClickWithRetry = async (elementExpression, waitExpression, label) => {
      let lastError = null;
      for (let round = 1; round <= 4; round += 1) {
        try {
          await clickCenter(cdp, elementExpression);
          await waitForUi(cdp, waitExpression, label, 2500);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      // 352 diagnostics on the final failure: a lost click shows as few or no
      // trusted click events and/or another element under the measured point;
      // a delivered click that changes nothing points at the app instead.
      const point = await pointOf(cdp, elementExpression).catch(() => null);
      const probeExpression = "(() => {"
        + " const nav = document.querySelector('.nav-row[aria-current=\"page\"]');"
        + " const rect = nav ? nav.getBoundingClientRect() : null;"
        + " const el = document.elementFromPoint(" + (point ? `${point.x}, ${point.y}` : "-1, -1") + ");"
        + " const trusted = {};"
        + " for (const e of window.__inputLog) { if (e.trusted) trusted[e.type] = (trusted[e.type] || 0) + 1; }"
        + " return JSON.stringify({"
        + " active: nav ? nav.getAttribute('aria-label') : 'none',"
        + " navRect: rect ? [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)] : null,"
        + " elementAtPoint: el ? (el.className || el.tagName) : 'none',"
        + " trustedEvents: trusted,"
        + " });"
        + "})()";
      const probe = await cdp.evaluate(probeExpression).catch(() => "probe failed");
      throw new Error(`${label} after 4 trusted-click rounds: ${lastError?.message || "unknown"}; probe=${probe}`);
    };

    await step("trusted click switches nav to 收藏 and back to 所有素材", trusted(async () => {
      await waitForLibraryQuiet("the trusted nav click");
      await trustedClickWithRetry(
        `document.querySelector('.nav-row[aria-label="收藏"]')`,
        `document.querySelector('.nav-row[aria-current="page"]')?.getAttribute('aria-label') === '收藏'`,
        "nav 收藏 active");
      await trustedClickWithRetry(
        `document.querySelector('.nav-row[aria-label="所有素材"]')`,
        `document.querySelector('.nav-row[aria-current="page"]')?.getAttribute('aria-label') === '所有素材'`,
        "nav 所有素材 active");
    }));

    await step("trusted click selects a card and updates the inspector", trusted(async () => {
      await clickCenter(cdp, `document.querySelector(".asset-card")`, { label: "first asset card" });
      await waitForUi(cdp, `document.querySelectorAll(".asset-card.asset-selected").length === 1`, "card selected");
      await waitForUi(cdp, `Boolean(document.querySelector(".detail-heading"))`, "inspector heading visible");
    }));

    await step("trusted double click opens the preview and Escape closes it", trusted(async () => {
      await doubleClick(cdp, `document.querySelector(".asset-card.asset-selected") || document.querySelector(".asset-card")`, { label: "selected asset card" });
      await waitForUi(cdp, `document.querySelector(".workspace")?.classList.contains("preview-open")`, "preview open");
      await pressEscape(cdp);
      await waitForUi(cdp, `!document.querySelector(".workspace")?.classList.contains("preview-open")`, "preview closed");
    }));

    await step("a system move that reports the button up ends a card press: no drag, no stack", trusted(async () => {
      // On the Windows CI runner the test window is shown, so a real mouse
      // move with no button held can land between CDP's press and release.
      // The card drag used to follow that move, and the release then stacked
      // the pressed card onto the card under it. A CDP mouseMoved with
      // buttons 0 is exactly such a move: trusted, primary button up.
      const stackedCount = async () => ((await ctx.api(origin, "GET", "/api/assets?project=default&limit=250")).assets || []).filter((asset) => asset.stack).length;
      const stackedBefore = await stackedCount();
      const pressed = await pointOf(cdp, `document.querySelector(".asset-card.asset-selected")`, { label: "selected card" });
      const other = await pointOf(cdp, `[...document.querySelectorAll(".asset-card")].find((card) => !card.classList.contains("asset-selected"))`, { label: "another card" });
      const reason = "press the selected card, move onto another card with the button reported up, release where pressed";
      await dispatchMouse(cdp, { type: "mouseMoved", x: pressed.x, y: pressed.y, pointerType: "mouse" }, { reason });
      await dispatchMouse(cdp, { type: "mousePressed", x: pressed.x, y: pressed.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" }, { reason });
      await dispatchMouse(cdp, { type: "mouseMoved", x: other.x, y: other.y, buttons: 0, pointerType: "mouse" }, { reason });
      const dragging = await cdp.evaluate(`document.body.classList.contains("gp-card-dragging")`);
      await dispatchMouse(cdp, { type: "mouseReleased", x: pressed.x, y: pressed.y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" }, { reason });
      await sleep(600); /* e2e-sleep: a stack the release would create lands through an async request; give it time before reading the server */
      const stackedAfter = await stackedCount();
      if (dragging) throw new Error("the card drag followed a move that reported the button up");
      if (stackedAfter !== stackedBefore) throw new Error(`a stack appeared: ${stackedBefore} -> ${stackedAfter} stacked assets`);
    }));

    await step("trusted click focuses search and keyboard types into it", trusted(async () => {
      await clickCenter(cdp, `document.querySelector(".search input")`);
      await waitForUi(cdp, `document.activeElement === document.querySelector(".search input")`, "search focused");
      for (const char of "g1") {
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
      }
      await waitForUi(cdp, `document.querySelector(".search input").value === "g1"`, "search value g1");
      for (let i = 0; i < 2; i += 1) {
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      }
      await waitForUi(cdp, `document.querySelector(".search input").value === ""`, "search cleared");
    }));

    await step("trusted click opens the sort menu and selects an option", trusted(async () => {
      // The sort menu is a ToolbarSelect: any scroll closes it, so a late
      // scroll can shut the menu between open and option click (tasks 222
      // and 223). Reopen-and-retry like the shared chooseProject, 4 rounds.
      const open = `Boolean(document.querySelector(".toolbar-select-menu"))`;
      let lastError = null;
      for (let round = 1; round <= 4; round += 1) {
        if (!(await cdp.evaluate(`Boolean(${open})`))) {
          await clickCenter(cdp, `document.querySelector('.toolbar-select[aria-haspopup="listbox"]')`);
        }
        try {
          await waitForUi(cdp, open, "sort menu open", 2500);
          await clickCenter(cdp, `document.querySelector(".toolbar-select-option")`);
          await waitForUi(cdp, `!document.querySelector(".toolbar-select-menu")`, "sort menu closed");
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError;
    }));

    await step("trusted click opens settings and Escape closes them", trusted(async () => {
      // The sidebar still overflows from the 40 groups above, with its list at
      // the top: the settings entry sits in the fixed footer, so the trusted
      // click reaches it without any scrolling.
      // 11-16：左下角显示安装编号（前 8 位…后 4 位，悬停看完整编号），点它仍打开设置。
      await waitForUi(cdp, `/^[0-9a-f]{8}…[0-9a-f]{4}$/.test(document.querySelector(".user-button > span")?.textContent || "")`, "nav shows the short installation id");
      const navId = await cdp.evaluate(`(() => { const b = document.querySelector(".user-button"); return { short: b.querySelector("span").textContent, title: b.getAttribute("title") || "" }; })()`);
      if (!/^安装编号 [0-9a-f-]{36}$/.test(navId.title) || !navId.title.includes(navId.short.slice(0, 8)) || !navId.title.endsWith(navId.short.slice(-4))) {
        throw new Error(`nav installation id mismatch: ${JSON.stringify(navId)}`);
      }
      await clickCenter(cdp, `document.querySelector(".user-button")`);
      await waitForUi(cdp, `Boolean(document.querySelector(".settings-modal"))`, "settings open");
      await pressEscape(cdp);
      await waitForUi(cdp, `!document.querySelector(".settings-modal")`, "settings closed");
    }));

    await step("mouse wheel scrolls the gallery", async () => {
      const center = await cdp.evaluate(`(() => {
        const grid = document.querySelector(".asset-grid");
        const r = grid.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: Math.min(r.y + r.height / 2, innerHeight - 40) };
      })()`);
      await dispatchMouse(
        cdp,
        { type: "mouseMoved", x: center.x, y: center.y, pointerType: "mouse" },
        { reason: "position mouse over asset grid center before wheel scroll" },
      );
      for (let tick = 0; tick < 3; tick += 1) {
        await dispatchMouse(
          cdp,
          { type: "mouseWheel", x: center.x, y: center.y, deltaX: 0, deltaY: 400, pointerType: "mouse" },
          { reason: "dispatch wheel scroll at asset grid center" },
        );
        await sleep(120);
      }
      await sleep(300);
      const scrolled = await cdp.evaluate(`(() => {
        const grid = document.querySelector(".asset-grid");
        return { scrollTop: grid.scrollTop, scrollHeight: grid.scrollHeight, clientHeight: grid.clientHeight };
      })()`);
      if (!(scrolled.scrollTop > 0)) throw new Error(`gallery did not scroll: ${JSON.stringify(scrolled)}`);
    });

    await step("right click opens the context menu and Escape closes it", trusted(async () => {
      const onScreenCardExpr = `[...document.querySelectorAll(".asset-card")].find((c) => { const r = c.getBoundingClientRect(); return r.top > 60 && r.bottom < innerHeight - 20; })`;
      await clickCenter(cdp, onScreenCardExpr, { button: "right", label: "on-screen card to right-click" });
      await waitForUi(cdp, `Boolean(document.querySelector(".context-menu"))`, "context menu open");
      await pressEscape(cdp);
      await waitForUi(cdp, `!document.querySelector(".context-menu")`, "context menu closed");
    }));

    await step("trusted Tab moves keyboard focus", trusted(async () => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await sleep(150);
      const focused = await cdp.evaluate(`document.activeElement ? document.activeElement.tagName : "none"`);
      if (focused === "BODY" || focused === "none") throw new Error(`focus stayed on ${focused}`);
    }));

    // Task 198: the real preload + main bridge puts several library files on
    // the system clipboard and refuses paths outside the library.
    await systemStep("write-clipboard-files puts library files on the system clipboard", async () => {
      const page = await ctx.api(origin, "GET", "/api/assets?project=default&limit=2");
      const paths = (page.assets || []).map((asset) => asset.image_path).filter(Boolean);
      if (paths.length !== 2) throw new Error(`expected 2 library paths, got ${JSON.stringify(paths)}`);
      const outside = await ctx.makePng("desktop-input-outside.png", [10, 20, 30]);
      const callBridge = () => cdp.evaluate(`window.electronAPI.writeClipboardFiles(${JSON.stringify([...paths, outside])})`);
      let result = await callBridge();
      // The Windows CI clipboard service is occasionally unavailable; one
      // short retry rides out that flake (task 223). Every other failure
      // keeps failing exactly as before.
      if (result?.ok === false && result?.reason === "unavailable") {
        await sleep(300);
        result = await callBridge();
      }
      if (process.platform !== "darwin" && process.platform !== "win32") {
        if (result?.ok !== false || result?.reason !== "unsupported") throw new Error(`expected unsupported, got ${JSON.stringify(result)}`);
        return;
      }
      if (result?.ok !== true || result.count !== 2 || result.skipped !== 1) throw new Error(`bridge result ${JSON.stringify(result)}`);
      const expected = paths.map((path) => realpathSync.native(path));
      const actual = readSystemClipboardFiles().map((path) => realpathSync.native(path));
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`clipboard files ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
      }
    });

    if (failures.length) throw new Error(`${failures.length} desktop-input step(s) failed:\n- ${failures.join("\n- ")}`);
    return { seeded: SEED_COUNT, steps: "all passed" };
  } catch (error) {
    const log = await readFile(logFile, "utf8").catch(() => "");
    throw new Error(`${error.message}${log ? `\n[desktop-input] main.log tail:\n${log.slice(-2000)}` : ""}`, { cause: error });
  } finally {
    if (cdp) cdp.close();
    const pid = Number.parseInt(await readFile(pidFile, "utf8").catch(() => "0"), 10);
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, "SIGTERM"); } catch {}
      await sleep(1500);
      try { process.kill(pid, 0); process.kill(pid, "SIGKILL"); } catch {}
    }
    if (launched.waiter && launched.waiter.exitCode === null) {
      try { launched.waiter.kill("SIGTERM"); } catch {}
    }
    await rm(guiRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {});
  }
}

// The file list on the OS clipboard, read the way other apps see it.
function readSystemClipboardFiles() {
  if (process.platform === "darwin") {
    const script = 'ObjC.import("AppKit"); var u = $.NSPasteboard.generalPasteboard.readObjectsForClassesOptions($([$.NSURL]), $({})); var out = []; for (var i = 0; i < u.count; i++) out.push(u.objectAtIndex(i).path.js); JSON.stringify(out)';
    return JSON.parse(execFileSync("osascript", ["-l", "JavaScript", "-e", script], { encoding: "utf8" }));
  }
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; ConvertTo-Json -Compress @(Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName })";
  return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { encoding: "utf8" }));
}

async function seedAssets(ctx, port) {
  const origin = `http://127.0.0.1:${port}`;
  const seededIds = [];
  for (let index = 0; index < SEED_COUNT; index += 1) {
    const tint = [(index * 37) % 256, (index * 71 + 30) % 256, (index * 113 + 90) % 256];
    const imagePath = await ctx.makePng(`desktop-input-${index}.png`, tint);
    const bytes = await readFile(imagePath);
    const staged = await fetch(`${origin}/api/import/stage`, {
      method: "POST",
      headers: {
        "content-type": "image/png",
        "x-mosa-file-name": encodeURIComponent(`desktop-input-${index}.png`),
        "x-mosa-client-token": ctx.token,
      },
      body: bytes,
    });
    if (!staged.ok) throw new Error(`import stage failed (${staged.status}) for seed ${index}`);
    const { path } = await staged.json();
    const created = await ctx.api(origin, "POST", "/api/assets/create", {
      projectId: "default",
      imagePath: path,
      prompt: `desktop-input seed ${index}`,
    });
    if (!created?.asset?.id) throw new Error(`asset create failed for seed ${index}`);
    seededIds.push(created.asset.id);
  }
  // Give the derivative worker a moment so the grid has real thumbnails.
  await sleep(1500);
  return seededIds;
}

const DESKTOP_INPUT_SCENE = `(() => ({
  active: document.querySelector('.nav-row[aria-current="page"]')?.getAttribute('aria-label') || 'none',
  cards: document.querySelectorAll('.asset-card').length,
  selected: document.querySelectorAll('.asset-card.asset-selected').length,
  bodyClass: document.body.className,
}))()`;

async function pressEscape(cdp) {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
}

async function waitForUi(cdp, expression, label, timeoutMs = 12000) {
  await waitForCdp(cdp, expression, label, { timeoutMs, scene: DESKTOP_INPUT_SCENE });
}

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
