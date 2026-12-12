// announcements.mjs — remote announcements (batch 2026-12-11b): the alert
// dialog and the quiet notice card, driven through the REAL desktop shell
// (desktop/main.mjs + preload), so getPendingAnnouncements /
// onAnnouncementsChanged / dismissAnnouncement run for real.
//
// The announcements come from MOSA_QA_ANNOUNCEMENTS_FIXTURE: an unsigned
// announcement file this flow writes itself. The main process reads it only in
// a QA run, skips the signature check and keeps its own parsing, filtering and
// "seen" record, so what the renderer shows is what the real channel would
// hand it.
//
// Launch 1 (interface language zh):
//   - the two alerts come first, newest first, one dialog at a time and never
//     together with a notice; the dialog is a modal alertdialog with the
//     title, the body kept as plain text (line breaks kept, "<b>" shown as
//     characters, no element created), the link button and 好 (no borders),
//     initial focus on 好; Escape and a press on the veil leave it open;
//   - the link button calls dismissAnnouncement(id, "link"): the main process
//     opens the announcement's own https address (the QA screen guard logs
//     QA_UI_SUPPRESSED: openExternal instead of opening a browser) and the
//     dialog closes; 好 closes the next one without opening anything;
//   - then the notices: a quiet card at the top of the sidebar footer (above
//     the settings button, inside the sidebar) that does not take focus, does not
//     disappear on its own, ignores Escape, steps aside while the settings
//     window is open and returns when it closes; its link button works like
//     the dialog's; × closes it; the en-only notice never shows in zh;
//   - the last notice is left open on purpose.
// Launch 2 (interface language en, a third alert added to the file):
//   - closed ones stay closed across the restart, the one left open comes
//     back; the main process's pending list proves both;
//   - the third alert shows in English first, then the en-only notice, then
//     the notice left open; the zh-only notices never show; closing records.
// Screenshots (zh/en, alert and notice) land in the flow artifacts.
import { DISABLEABLE_BRIDGES } from "../../lib/runtime-bridges.mjs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { launchDesktopGui } from "../desktop-gui-launcher.mjs";
import { ensureElectronExecutablePath } from "../desktop-runtime-paths.mjs";
import { writeFlowArtifact } from "./_artifacts.mjs";
import { clickAndWait, clickCenter, connectCdp, dispatchMouse, reloadCdpAndWaitForApp, waitFor, waitForRendererReady } from "./_cdp.mjs";

export const name = "announcements";
export const description =
  "real desktop shell + MOSA_QA_ANNOUNCEMENTS_FIXTURE: alerts first and one at a time (modal, plain text, focus on 好, Esc and veil keep it, link -> dismissAnnouncement(id, link) opens the announcement's own https address, 好 opens nothing) -> notices (no focus, no auto-dismiss, steps aside for settings, link/close) -> language filter zh/en -> restart keeps closed ones closed and brings the open one back";

// The QA screen guard opens nothing and logs the address instead. The official
// host is on the external-link allowlist, so the main process opens it
// without a confirmation dialog.
const LINK_BASE = "https://gravityport.azhuilab.com/e2e-announcements";

const ALERT_BODY = "第一行：公告正文\n<b>第二行</b>，不是 HTML";

function fixtureFile(extra = []) {
  return {
    schema: "gravityport.announcements.v1",
    publishedAt: "2026-12-11T14:00:00.000Z",
    checkIntervalMinutes: 15,
    announcements: [
      {
        id: "e2e-alert-1", level: "alert", publishedAt: "2026-12-11T10:00:00.000Z",
        title: { zh: "E2E 弹窗一", en: "E2E Alert one" },
        body: { zh: ALERT_BODY, en: "First line: the announcement body\n<b>Second line</b>, not HTML" },
        link: { url: `${LINK_BASE}/alert-1`, label: { zh: "前往社区", en: "Visit the community" } },
      },
      {
        id: "e2e-alert-2", level: "alert", publishedAt: "2026-12-11T09:00:00.000Z",
        title: { zh: "E2E 弹窗二", en: "E2E Alert two" },
        body: { zh: "没有链接的弹窗。", en: "An alert without a link." },
      },
      {
        id: "e2e-notice-1", level: "notice", publishedAt: "2026-12-11T12:00:00.000Z",
        title: { zh: "E2E 轻提示一", en: "E2E Notice one" },
        body: { zh: "轻提示正文\n<b>不是 HTML</b>", en: "Notice body\n<b>not HTML</b>" },
        link: { url: `${LINK_BASE}/notice-1`, label: { zh: "查看详情", en: "View details" } },
      },
      {
        id: "e2e-zh-only", level: "notice", publishedAt: "2026-12-11T11:00:00.000Z", languages: ["zh"],
        title: { zh: "E2E 仅中文提示" }, body: { zh: "只给中文界面。" },
      },
      {
        id: "e2e-notice-2", level: "notice", publishedAt: "2026-12-11T08:00:00.000Z",
        title: { zh: "E2E 轻提示二", en: "E2E Notice two" },
        body: { zh: "第二条轻提示。", en: "The second notice." },
      },
      {
        id: "e2e-zh-only-2", level: "notice", publishedAt: "2026-12-11T07:00:00.000Z", languages: ["zh"],
        title: { zh: "E2E 仅中文提示二" }, body: { zh: "只给中文界面，且始终没有显示过。" },
      },
      {
        id: "e2e-en-only", level: "notice", publishedAt: "2026-12-11T13:00:00.000Z", languages: ["en"],
        title: { en: "E2E English-only notice" }, body: { en: "For the English interface only." },
      },
      ...extra,
    ],
  };
}

// In-page probe, installed after every page load: which announcements were on
// screen in what order, and how many were ever up at the same time.
const PROBE_SOURCE = `(() => {
  if (window.__announceProbe) return true;
  const probe = { shown: [], maxVisible: 0 };
  const read = () => {
    const modal = document.querySelector('.announcement-modal');
    const notice = document.querySelector('.announcement-notice');
    const visible = (modal ? 1 : 0) + (notice ? 1 : 0);
    if (visible > probe.maxVisible) probe.maxVisible = visible;
    const node = modal || notice;
    if (!node) return;
    const kind = modal ? 'alert' : 'notice';
    const title = (node.querySelector('h3') || {}).textContent || '';
    const last = probe.shown[probe.shown.length - 1];
    if (!last || last.kind !== kind || last.title !== title) probe.shown.push({ kind, title });
  };
  new MutationObserver(read).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  read();
  window.__announceProbe = probe;
  return true;
})()`;

// What is on screen right now, or null.
const CURRENT = `(() => {
  const modal = document.querySelector('.announcement-modal');
  const notice = document.querySelector('.announcement-notice');
  const node = modal || notice;
  return node ? { kind: modal ? 'alert' : 'notice', title: (node.querySelector('h3') || {}).textContent || '' } : null;
})()`;

const SCENE = `({ current: ${CURRENT}, probe: window.__announceProbe || null, settingsOpen: Boolean(document.querySelector('.settings-modal')) })`;

function isShown(kind, title) {
  return `(() => { const c = ${CURRENT}; return Boolean(c) && c.kind === ${JSON.stringify(kind)} && c.title === ${JSON.stringify(title)}; })()`;
}

export async function run(ctx) {
  await ctx.prepare();
  const fixturePath = join(ctx.fixturesDir, "announcements-fixture.json");
  await mkdir(ctx.fixturesDir, { recursive: true });
  const summary = { launch1: null, launch2: null };

  // ---- Launch 1: zh ---------------------------------------------------------
  await writeFile(fixturePath, JSON.stringify(fixtureFile()));
  const first = await launchApp(ctx, { tag: "1", fixturePath });
  try {
    const { cdp } = first;
    await cdp.evaluate(PROBE_SOURCE);

    // The first announcement: the newest alert, as a modal dialog.
    await waitFor(cdp, isShown("alert", "E2E 弹窗一"), "the first alert (zh)", { scene: SCENE, timeoutMs: 30000 });
    const alert1 = await cdp.evaluate(`(() => {
      const modal = document.querySelector('.announcement-modal');
      const body = modal.querySelector('.announcement-body');
      const primary = modal.querySelector('.primary-button');
      const link = modal.querySelector('.neutral-button');
      return {
        role: modal.getAttribute('role'), ariaModal: modal.getAttribute('aria-modal'),
        title: modal.querySelector('h3').textContent, body: body.textContent,
        bodyElements: body.children.length, hasBold: Boolean(modal.querySelector('b')),
        whiteSpace: getComputedStyle(body).whiteSpace,
        buttons: Array.from(modal.querySelectorAll('button')).map((button) => button.textContent.trim()),
        focusOnPrimary: document.activeElement === primary,
        borders: [getComputedStyle(primary).borderTopWidth, getComputedStyle(link).borderTopWidth],
        noticeAlsoUp: Boolean(document.querySelector('.announcement-notice')),
        alertCount: document.querySelectorAll('.announcement-modal').length,
      };
    })()`);
    expect(alert1.role === "alertdialog" && alert1.ariaModal === "true", `alert is a modal alertdialog: ${JSON.stringify(alert1)}`);
    expect(alert1.body === ALERT_BODY, `alert body is kept verbatim, line break included: ${JSON.stringify(alert1.body)}`);
    expect(alert1.bodyElements === 0 && !alert1.hasBold, "alert body is plain text: no element was created from the markup in it");
    expect(alert1.whiteSpace === "pre-wrap", `alert body keeps its line breaks (white-space ${alert1.whiteSpace})`);
    expect(JSON.stringify(alert1.buttons) === JSON.stringify(["前往社区", "好"]), `alert buttons are the link then 好: ${JSON.stringify(alert1.buttons)}`);
    expect(alert1.focusOnPrimary, "initial focus is on the primary button");
    expect(alert1.borders.every((width) => width === "0px"), `alert buttons have no border: ${JSON.stringify(alert1.borders)}`);
    expect(!alert1.noticeAlsoUp && alert1.alertCount === 1, "only one announcement is up at a time");
    await shoot(ctx, cdp, "announcement-alert-zh.png");

    // Escape and a press on the veil do not close it.
    await pressKey(cdp, "Escape", "Escape", 27);
    const height = await cdp.evaluate("window.innerHeight");
    await clickPoint(cdp, 8, height - 8, "a press on the veil in the bottom-left corner, away from the dialog");
    await sleep(500); /* e2e-sleep: 确认按 Esc 和点遮罩之后弹窗仍然在 */
    const stillThere = await cdp.evaluate(`(() => ({ shown: Boolean(document.querySelector('.announcement-modal')), focusOnPrimary: document.activeElement === document.querySelector('.announcement-modal .primary-button') }))()`);
    expect(stillThere.shown, "Escape and a press on the veil leave the alert open");
    expect(stillThere.focusOnPrimary, "a press on the veil leaves focus on the primary button");

    // The link button: dismissAnnouncement(id, "link") -> the main process opens the address.
    await clickCenter(cdp, `document.querySelector('.announcement-modal .neutral-button')`, { label: "alert-1 link button" });
    await waitForOpened(first.logFile, `${LINK_BASE}/alert-1`);
    await waitFor(cdp, isShown("alert", "E2E 弹窗二"), "the second alert after the link closed the first", { scene: SCENE });
    const alert2 = await cdp.evaluate(`Array.from(document.querySelectorAll('.announcement-modal button')).map((button) => button.textContent.trim())`);
    expect(JSON.stringify(alert2) === JSON.stringify(["好"]), `an alert without a link has only 好: ${JSON.stringify(alert2)}`);

    // 好 closes without opening anything.
    await clickCenter(cdp, `document.querySelector('.announcement-modal .primary-button')`, { label: "alert-2 好" });
    await waitFor(cdp, isShown("notice", "E2E 轻提示一"), "the first notice after both alerts", { scene: SCENE });

    // The notice: a quiet card. Measured once its entry animation has settled.
    await waitFor(cdp, `document.getAnimations().every((animation) => animation.playState !== 'running')`, "notice entry animation settled", { scene: SCENE, timeoutMs: 10000 });
    const notice1 = await cdp.evaluate(`(() => {
      const notice = document.querySelector('.announcement-notice');
      const body = notice.querySelector('.announcement-notice-body');
      return {
        role: notice.getAttribute('role'), tag: notice.tagName.toLowerCase(),
        body: body.textContent, bodyElements: body.children.length, hasBold: Boolean(notice.querySelector('b')),
        focusInside: notice.contains(document.activeElement),
        veil: Boolean(document.querySelector('.announcement-layer')),
        buttons: Array.from(notice.querySelectorAll('button')).map((button) => (button.getAttribute('aria-label') || button.textContent).trim()),
        borders: Array.from(notice.querySelectorAll('button')).map((button) => getComputedStyle(button).borderTopWidth),
        alertAlsoUp: Boolean(document.querySelector('.announcement-modal')),
        // Same family as the update-ready line: flat, the accent dot, no icon, no shadow.
        look: {
          dot: Boolean(notice.querySelector('.announcement-notice-dot')),
          icons: notice.querySelectorAll(':scope > svg').length,
          shadow: getComputedStyle(notice).boxShadow,
        },
        placement: (() => {
          const rect = (node) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
          const sidebar = document.querySelector('.sidebar');
          const footer = document.querySelector('.sidebar-footer');
          const userButton = footer && footer.querySelector('.user-button');
          return {
            inFooter: Boolean(footer && footer.contains(notice) && footer.firstElementChild === notice),
            notice: rect(notice), sidebar: sidebar && rect(sidebar), userButton: userButton && rect(userButton),
            position: getComputedStyle(notice).position,
          };
        })(),
      };
    })()`);
    // The notice is a card at the top of the sidebar footer: inside the sidebar, above the settings button.
    const place = notice1.placement;
    expect(place.inFooter && place.position !== "fixed" && place.sidebar && place.userButton
      && place.notice.left >= place.sidebar.left && place.notice.right <= place.sidebar.right
      && place.notice.bottom <= place.userButton.top && place.notice.top >= place.sidebar.top,
      `notice sits in the sidebar footer above the settings button: ${JSON.stringify(place)}`);
    expect(notice1.role === "status" && !notice1.veil && !notice1.alertAlsoUp, `notice is a status card without a veil: ${JSON.stringify(notice1)}`);
    expect(notice1.body === "轻提示正文\n<b>不是 HTML</b>" && notice1.bodyElements === 0 && !notice1.hasBold, "notice body is plain text");
    expect(!notice1.focusInside, "the notice does not take focus");
    expect(JSON.stringify(notice1.buttons) === JSON.stringify(["查看详情", "关闭"]), `notice has the link and × buttons: ${JSON.stringify(notice1.buttons)}`);
    expect(notice1.look.dot && notice1.look.icons === 0 && notice1.look.shadow === "none", `notice is a flat message with the accent dot: ${JSON.stringify(notice1.look)}`);
    expect(notice1.borders.every((width) => width === "0px"), `notice buttons have no border: ${JSON.stringify(notice1.borders)}`);
    await shoot(ctx, cdp, "announcement-notice-zh.png");

    // It does not go away on its own (longer than an ordinary toast) and ignores Escape.
    await sleep(3500); /* e2e-sleep: 轻提示不会自动消失，要等过普通提示条的时长 */
    await pressKey(cdp, "Escape", "Escape", 27);
    await sleep(400); /* e2e-sleep: 确认按 Esc 之后轻提示仍然在 */
    await waitFor(cdp, isShown("notice", "E2E 轻提示一"), "the notice after the wait and Escape", { scene: SCENE, timeoutMs: 2000 });

    // It steps aside while another modal (the settings window) is open and returns after.
    await clickAndWait(
      cdp,
      `document.querySelector('.user-button')`,
      `Boolean(document.querySelector('.settings-modal'))`,
      "settings open over the notice",
      { retryOnce: "左下角的用户按钮第一次点击可能没接住（同 settings-ai），3 秒未开记下 hit 后再点一次", scene: SCENE, clickTimeoutMs: 20000 },
    );
    await waitFor(cdp, `!document.querySelector('.announcement-notice')`, "the notice stepped aside for the settings window", { scene: SCENE });
    await pressKey(cdp, "Escape", "Escape", 27);
    await waitFor(cdp, `!document.querySelector('.settings-modal')`, "settings closed by Escape", { scene: SCENE });
    await waitFor(cdp, isShown("notice", "E2E 轻提示一"), "the notice back after the settings window closed", { scene: SCENE });

    // The whole notice opens its link: a press on the body text, not on the link label,
    // makes the same call; then the next notice (zh-only shows, en-only never does).
    const bodyPoint = await cdp.evaluate(`(() => {
      const rect = document.querySelector('.announcement-notice-body').getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x, y, hitIsLink: Boolean(hit && hit.closest('.announcement-notice-link')) };
    })()`);
    expect(bodyPoint.hitIsLink, `a press on the body lands on the link (its ::after covers the block): ${JSON.stringify(bodyPoint)}`);
    await clickPoint(cdp, bodyPoint.x, bodyPoint.y, "notice-1 body (whole block opens the link)");
    await waitForOpened(first.logFile, `${LINK_BASE}/notice-1`);
    await waitFor(cdp, isShown("notice", "E2E 仅中文提示"), "the zh-only notice after the link", { scene: SCENE });

    // × closes it; the last notice stays open for the restart.
    await clickCenter(cdp, `document.querySelector('.announcement-notice-close')`, { label: "notice close button" });
    await waitFor(cdp, isShown("notice", "E2E 轻提示二"), "the second notice after closing the zh-only one", { scene: SCENE });

    const probe1 = await cdp.evaluate("window.__announceProbe");
    const order1 = probe1.shown.map((entry) => entry.title);
    expect(JSON.stringify(order1) === JSON.stringify(["E2E 弹窗一", "E2E 弹窗二", "E2E 轻提示一", "E2E 仅中文提示", "E2E 轻提示二"]),
      `zh order: alerts first, then notices newest first, no English-only notice: ${JSON.stringify(order1)}`);
    expect(probe1.maxVisible === 1, `never more than one announcement up at once (max ${probe1.maxVisible})`);
    const opened = await openedLinks(first.logFile);
    expect(JSON.stringify(opened) === JSON.stringify([`${LINK_BASE}/alert-1`, `${LINK_BASE}/notice-1`]),
      `exactly the two link clicks opened an address, 好 and × opened nothing: ${JSON.stringify(opened)}`);
    summary.launch1 = { order: order1, opened };
  } finally {
    await first.stop();
  }

  // ---- Launch 2: restart, en, a third alert --------------------------------
  await writeFile(fixturePath, JSON.stringify(fixtureFile([{
    id: "e2e-alert-3", level: "alert", publishedAt: "2026-12-11T14:00:00.000Z",
    title: { zh: "E2E 弹窗三", en: "E2E Alert three" },
    body: { zh: "重启后新增的弹窗。", en: "An alert added for the restart." },
  }])));
  const second = await launchApp(ctx, { tag: "2", fixturePath });
  try {
    const { cdp } = second;
    // The language preference is read when the App mounts: set it, then reload.
    await cdp.evaluate(`localStorage.setItem("gravityport.preferences", JSON.stringify({ language: "en" }))`);
    await reloadCdpAndWaitForApp(cdp, { label: "app shell in English" });
    await cdp.evaluate(PROBE_SOURCE);

    // Closed ones stayed closed; the notice left open came back. Language is the renderer's job,
    // so the language-restricted ones that never showed are still pending.
    const pendingAtStart = await pendingIds(cdp);
    expect(JSON.stringify(pendingAtStart) === JSON.stringify(["e2e-alert-3", "e2e-en-only", "e2e-notice-2", "e2e-zh-only-2"]),
      `after the restart the main process lists only what was not closed: ${JSON.stringify(pendingAtStart)}`);

    await waitFor(cdp, isShown("alert", "E2E Alert three"), "the new alert in English", { scene: SCENE, timeoutMs: 30000 });
    const alert3 = await cdp.evaluate(`(() => {
      const modal = document.querySelector('.announcement-modal');
      return { body: modal.querySelector('.announcement-body').textContent, buttons: Array.from(modal.querySelectorAll('button')).map((button) => button.textContent.trim()) };
    })()`);
    expect(alert3.body === "An alert added for the restart." && JSON.stringify(alert3.buttons) === JSON.stringify(["OK"]),
      `English alert text and button: ${JSON.stringify(alert3)}`);
    await shoot(ctx, cdp, "announcement-alert-en.png");
    await clickCenter(cdp, `document.querySelector('.announcement-modal .primary-button')`, { label: "alert-3 OK" });

    await waitFor(cdp, isShown("notice", "E2E English-only notice"), "the en-only notice", { scene: SCENE });
    const label = await cdp.evaluate(`document.querySelector('.announcement-notice-close').getAttribute('aria-label')`);
    expect(label === "Close", `English close label: ${label}`);
    await shoot(ctx, cdp, "announcement-notice-en.png");
    await clickCenter(cdp, `document.querySelector('.announcement-notice-close')`, { label: "en-only close button" });
    await waitFor(cdp, isShown("notice", "E2E Notice two"), "the notice left open before the restart, in English", { scene: SCENE });
    await clickCenter(cdp, `document.querySelector('.announcement-notice-close')`, { label: "notice-2 close button" });
    await waitFor(cdp, `!(${CURRENT})`, "nothing left to show in English", { scene: SCENE });

    // The main process recorded both closings; the zh-only one never showed and is still pending.
    await waitForPending(cdp, ["e2e-zh-only-2"], "the closings were recorded");
    await sleep(1000); /* e2e-sleep: 语言不符的公告不会在关掉其他公告之后补出来 */
    const probe2 = await cdp.evaluate("window.__announceProbe");
    const order2 = probe2.shown.map((entry) => entry.title);
    expect(JSON.stringify(order2) === JSON.stringify(["E2E Alert three", "E2E English-only notice", "E2E Notice two"]),
      `en order: the alert, then the notices, no zh-only notice: ${JSON.stringify(order2)}`);
    expect(probe2.maxVisible === 1, `never more than one announcement up at once (max ${probe2.maxVisible})`);
    const current = await cdp.evaluate(CURRENT);
    expect(current === null, `nothing appears after the last one closed: ${JSON.stringify(current)}`);
    summary.launch2 = { pendingAtStart, order: order2 };
  } finally {
    await second.stop();
  }

  return summary;
}

// ---- helpers ---------------------------------------------------------------

function expect(condition, message) {
  if (!condition) throw new Error(`announcements: ${message}`);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function pressKey(cdp, key, code, windowsVirtualKeyCode) {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
}

async function clickPoint(cdp, x, y, reason) {
  await dispatchMouse(cdp, { type: "mouseMoved", x, y, pointerType: "mouse" }, { reason });
  await dispatchMouse(cdp, { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" }, { reason });
  await dispatchMouse(cdp, { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" }, { reason });
}

// A screenshot once the entry animations have finished.
async function shoot(ctx, cdp, fileName) {
  await waitFor(cdp, `document.getAnimations().every((animation) => animation.playState !== 'running')`, `animations settled before ${fileName}`, { timeoutMs: 10000 });
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  if (!shot?.data) throw new Error(`Page.captureScreenshot returned no data for ${fileName}`);
  return writeFlowArtifact(ctx, fileName, Buffer.from(shot.data, "base64"));
}

// The ids the main process still lists as pending, in its order.
async function pendingIds(cdp) {
  const list = await cdp.evaluate(`window.electronAPI.getPendingAnnouncements().then((list) => list.map((item) => item.id))`);
  return [...list].sort();
}

async function waitForPending(cdp, expected, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await pendingIds(cdp);
    if (JSON.stringify(last) === JSON.stringify(expected)) return;
    await sleep(150);
  }
  throw new Error(`announcements: timed out waiting for the pending list to be ${JSON.stringify(expected)} (${label}); last ${JSON.stringify(last)}`);
}

// What the QA screen guard logged as opened: "QA_UI_SUPPRESSED: openExternal <address>".
async function openedLinks(logFile) {
  const text = await readFile(logFile, "utf8").catch(() => "");
  return text.split("\n")
    .map((line) => /QA_UI_SUPPRESSED: openExternal (\S+)/.exec(line)?.[1])
    .filter(Boolean);
}

async function waitForOpened(logFile, address, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    last = await openedLinks(logFile);
    if (last.includes(address)) return;
    await sleep(150);
  }
  throw new Error(`announcements: the main process never opened ${address} (opened: ${JSON.stringify(last)})`);
}

async function launchApp(ctx, { tag, fixturePath }) {
  const port = await freePort();
  const cdpPort = await freePort();
  const guiRoot = join(ctx.userDataDir, "..", `announcements-gui-${tag}`);
  await mkdir(guiRoot, { recursive: true });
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
      MOSA_QA_ANNOUNCEMENTS_FIXTURE: fixturePath,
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
  const stop = async () => {
    if (cdp) cdp.close();
    let pid = 0;
    try { pid = Number.parseInt(await readFile(pidFile, "utf8"), 10) || 0; } catch { pid = 0; }
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, "SIGTERM"); } catch {}
      // The next launch reuses this userData: wait until the process is really gone.
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && isAlive(pid)) await sleep(200);
      if (isAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
        while (isAlive(pid)) await sleep(100);
      }
    }
    if (launched.waiter && launched.waiter.exitCode === null) {
      try { launched.waiter.kill("SIGTERM"); } catch {}
    }
    await rm(guiRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {});
  };
  try {
    await waitForHealthFile(healthFile);
    cdp = await connectCdp(cdpPort, `http://127.0.0.1:${port}`);
    await waitForRendererReady(cdp, {
      ready: "Boolean(window.electronAPI && typeof window.electronAPI.getPendingAnnouncements === 'function' && typeof window.electronAPI.dismissAnnouncement === 'function')",
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { cdp, logFile, stop };
}

async function waitForHealthFile(filePath, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = JSON.parse(await readFile(filePath, "utf8"));
      if (health?.product === "mosa") return health;
    } catch {}
    await sleep(250);
  }
  throw new Error("announcements: desktop health file timeout");
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Ask the OS for a port that is free right now (random picks collided with
// the runner's ephemeral ports).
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
