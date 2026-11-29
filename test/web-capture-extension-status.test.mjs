// Task 225: the Settings → 连接 browser extension card.
//
// Backend: an accepted capture records the reporting extension's version and
// status() serves it as lastExtensionVersion. UI: the real card sources are
// compiled with tsc and the emitted JS is imported — the connection window,
// the version compare, and every rendered state (connected/not connected,
// outdated hint, retry row, last error, English rendering) are asserted
// against renderToStaticMarkup output.

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire, register } from "node:module";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { createWebCaptureIngest } from "../lib/web-capture-ingest.js";

// High-entropy raster so compressed size exceeds the ~20KiB ingest floor.
const CAPTURE_JPEG_BASE64 = await (async () => {
  const width = 720;
  const height = 960;
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 37 + (i % 251)) & 255;
  const buf = await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 88 }).toBuffer();
  return buf.toString("base64");
})();

test("an accepted capture records the extension version and status serves it", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-web-ext-version-"));
  const libraryDir = join(root, "library");
  await mkdir(libraryDir, { recursive: true });
  const store = createSqliteAssetStore({ projectRoot: root, managerDir: root, libraryDir });
  try {
    await store.ensureProject("default");
    const capture = createWebCaptureIngest({
      store,
      libraryDir,
      projectId: "default",
      token: "test-token",
      allowedOrigins: ["chrome-extension://test"],
    });
    assert.equal(capture.status().lastExtensionVersion, null, "no version before any capture");

    await capture.ingest({
      provider: "chatgpt",
      imageBase64: CAPTURE_JPEG_BASE64,
      mimeType: "image/jpeg",
      extensionVersion: "0.15.36",
    }, "test-token");
    assert.equal(capture.status().lastExtensionVersion, "0.15.36");

    // A later capture with a newer version replaces it; the snake_case input
    // name is accepted the same way.
    await capture.ingest({
      provider: "chatgpt",
      imageBase64: CAPTURE_JPEG_BASE64,
      mimeType: "image/jpeg",
      extension_version: "0.15.37",
    }, "test-token");
    assert.equal(capture.status().lastExtensionVersion, "0.15.37");

    // A capture without a version (very old extension) keeps the last value.
    const duplicate = await capture.ingest({
      provider: "chatgpt",
      imageBase64: CAPTURE_JPEG_BASE64,
      mimeType: "image/jpeg",
    }, "test-token");
    assert.notEqual(duplicate.status, "imported");
    assert.equal(capture.status().lastExtensionVersion, "0.15.37");

    // 0.15.38+ also reports the version with each queue status, so it shows
    // before any capture after a restart; a status without one keeps it.
    capture.updateClientStatus({ extensionVersion: "0.15.38", pending: 0, items: [] }, "test-token");
    assert.equal(capture.status().lastExtensionVersion, "0.15.38");
    capture.updateClientStatus({ pending: 0, items: [] }, "test-token");
    assert.equal(capture.status().lastExtensionVersion, "0.15.38");
    capture.updateClientStatus({
      extensionId: "e".repeat(80), managedInstall: { installId: "m".repeat(80) },
    }, "test-token");
    assert.equal(capture.status().lastExtensionId, "e".repeat(64));
    assert.equal(capture.status().lastManagedInstallId, "m".repeat(64));
    capture.updateClientStatus({ managedInstall: null }, "test-token");
    assert.equal(capture.status().lastManagedInstallId, "");
  } finally {
    store.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// UI: compile the real card sources and render them
// ---------------------------------------------------------------------------

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");
const compileRoot = join(uiRoot, "node_modules", ".cache", "web-capture-status-test");

let card;
let bundledVersionModule;
let React;
let renderStatic;

before(async () => {
  await mkdir(compileRoot, { recursive: true });
  const sources = [
    join(uiRoot, "src", "vite-env.d.ts"),
    join(uiRoot, "src", "mosa-api.ts"),
    join(uiRoot, "src", "i18n.ts"),
    join(uiRoot, "src", "bundled-extension-version.ts"),
    join(uiRoot, "src", "WebCaptureStatusCard.tsx"),
  ];
  execFileSync(
    join(repositoryRoot, "node_modules", ".bin", "tsc"),
    [
      ...sources,
      "--outDir", compileRoot,
      "--module", "esnext",
      "--target", "es2022",
      "--moduleResolution", "bundler",
      "--jsx", "react-jsx",
      "--skipLibCheck",
    ],
    { stdio: "pipe" }
  );

  // The card does `import "./web-capture-status.css"`, which Vite handles in
  // the real build; short-circuit it for Node with a resolve hook.
  await writeFile(
    join(compileRoot, "web-capture-status-css-hooks.mjs"),
    [
      "export async function resolve(specifier, context, next) {",
      '  if (specifier.endsWith(".css")) {',
      '    return { url: "data:text/javascript,export default null;", shortCircuit: true };',
      "  }",
      "  return next(specifier, context);",
      "}",
      "",
    ].join("\n")
  );
  register(pathToFileURL(join(compileRoot, "web-capture-status-css-hooks.mjs")).href);

  const uiRequire = createRequire(join(uiRoot, "package.json"));
  ({ renderToStaticMarkup: renderStatic } = await import(uiRequire.resolve("react-dom/server")));
  React = await import(uiRequire.resolve("react"));
  card = await import(join(compileRoot, "WebCaptureStatusCard.js"));
  bundledVersionModule = await import(join(compileRoot, "bundled-extension-version.js"));
  assert.equal(typeof card.WebCaptureStatusCardView, "function");
  assert.equal(typeof card.isExtensionRecentlyActive, "function");
  assert.equal(typeof card.compareExtensionVersions, "function");
  // The extension ships with the App only (2026-11-28): the card links no website download.
  assert.equal(card.DOWNLOAD_PAGE_URL, undefined);
  // Outside the bundler there is no injected version.
  assert.equal(bundledVersionModule.bundledExtensionVersion(), "");
});

after(async () => {
  await rm(compileRoot, { recursive: true, force: true });
});

const noop = () => {};

function bridgeStatus(overrides = {}) {
  return {
    enabled: true,
    tokenConfigured: true,
    lastIngestAt: null,
    lastExtensionVersion: "",
    totalImported: 0,
    lastError: null,
    queue: { reportedAt: null, pending: 0, failed: 0, items: [] },
    retryRequestId: 0,
    ...overrides,
  };
}

const viewBase = {
  language: "zh",
  status: bridgeStatus(),
  active: false,
  bundledVersion: "",
  refreshing: false,
  retrying: false,
  retried: false,
  onRefresh: noop,
  onRetry: noop,
};

const renderCard = (overrides = {}) =>
  renderStatic(React.createElement(card.WebCaptureStatusCardView, { ...viewBase, ...overrides }));

test("connection window: one minute before the edge is active, one minute after is not", () => {
  const now = Date.parse("2026-10-23T12:00:00.000Z");
  const reportedAt = (msAgo) => new Date(now - msAgo).toISOString();
  const reporting = (msAgo) => bridgeStatus({
    queue: { reportedAt: reportedAt(msAgo), pending: 0, failed: 0, items: [] },
  });
  const window = card.EXTENSION_ACTIVE_WINDOW_MS;
  assert.equal(card.isExtensionRecentlyActive(reporting(window - 60_000), now), true, "just inside the window");
  assert.equal(card.isExtensionRecentlyActive(reporting(window + 60_000), now), false, "just outside the window");
  // A capture alone also counts as recent activity.
  assert.equal(
    card.isExtensionRecentlyActive(bridgeStatus({ lastIngestAt: reportedAt(60_000) }), now),
    true,
    "recent capture counts"
  );
  assert.equal(card.isExtensionRecentlyActive(bridgeStatus(), now), false, "never reported");
});

test("version compare: lower, equal, higher, missing, non-numeric", () => {
  assert.equal(card.compareExtensionVersions("0.15.36", "0.15.37"), -1);
  assert.equal(card.compareExtensionVersions("0.15.37", "0.15.37"), 0);
  assert.equal(card.compareExtensionVersions("0.15.38", "0.15.37"), 1);
  assert.equal(card.compareExtensionVersions("0.16.0", "0.15.37"), 1);
  assert.equal(card.compareExtensionVersions("1.0", "0.15.37"), 1);
  assert.equal(card.compareExtensionVersions("", "0.15.37"), null);
  assert.equal(card.compareExtensionVersions("0.15.37", ""), null);
  assert.equal(card.compareExtensionVersions("0.15.37-beta", "0.15.37"), null);
});

test("loading state shows 正在加载… and neither verdict", () => {
  const html = renderCard({ status: undefined });
  assert.match(html, /正在加载…/);
  assert.doesNotMatch(html, /已连接/);
  assert.doesNotMatch(html, /未连接/);
});

test("not connected without the App's own extension asks to reinstall GravityPort, with no website link", () => {
  const html = renderCard({ active: false });
  assert.match(html, /未连接/);
  assert.match(html, /<p class="settings-card-desc">未找到 GravityPort 自带的浏览器扩展，请重新安装 GravityPort。<\/p>/);
  assert.doesNotMatch(html, /gravityport\.azhuilab\.com|前往官网/);
  assert.doesNotMatch(html, /v0\.15\.36/);
  const en = renderCard({ language: "en", active: false });
  assert.match(en, /GravityPort’s built-in browser extension was not found\. Reinstall GravityPort\./);
});

test("managed folder when disconnected shows one-time loading instructions", () => {
  const html = renderCard({ status: bridgeStatus({ managedExtension: {
    available: true, path: "/private/test/chrome", version: "0.15.46", installId: "abc", extensionManaged: false,
  } }) });
  assert.match(html, /复制位置/);
  assert.match(html, /加载已解压的扩展程序/);
  assert.doesNotMatch(html, /有新版扩展/);
});

test("connected unmanaged developer extension is guided without deleting queued data", () => {
  const managedExtension = { available: true, path: "/private/test/chrome", version: "0.15.46", installId: "abc", extensionManaged: false };
  const html = renderCard({ active: true, bundledVersion: "0.15.47",
    status: bridgeStatus({ lastExtensionId: "hjcildpmialbefmcdpdooenlojecjpli", lastExtensionVersion: "0.15.45", managedExtension }) });
  assert.match(html, /不要先移除旧扩展/);
  assert.doesNotMatch(html, /有新版扩展/);
  const store = renderCard({ active: true, status: bridgeStatus({
    lastExtensionId: "bhjibabaiccjjfcdbimeeaoaikhcfncc", lastExtensionVersion: "0.15.45", managedExtension,
  }) });
  assert.doesNotMatch(store, /不要先移除旧扩展/);
});

test("connected managed extension shows automatic update status", () => {
  const html = renderCard({ active: true, status: bridgeStatus({
    lastExtensionVersion: "0.15.45",
    managedExtension: { available: true, path: "/private/test/chrome", version: "0.15.46", installId: "abc", extensionManaged: true },
  }) });
  assert.match(html, /跟随 App 自动更新/);
  assert.match(html, /正在更新扩展/);
  assert.doesNotMatch(html, /有新版扩展/);
  // The parenthesis follows the state and version inside the title row.
  assert.match(html, /<span class="web-capture-badge is-connected">已连接 · v0\.15\.45<\/span><span class="web-capture-managed-note">（跟随 App 自动更新）<\/span><\/div>/);
});

test("connected shows the verdict and the version row", () => {
  const html = renderCard({
    active: true,
    status: bridgeStatus({ lastExtensionVersion: "0.15.36" }),
  });
  assert.match(html, /已连接 · v0\.15\.36/);
  assert.doesNotMatch(html, /有新版扩展/);
});

test("an older extension the App cannot replace asks to reinstall GravityPort, with no website link", () => {
  const html = renderCard({
    active: true,
    bundledVersion: "0.15.37",
    status: bridgeStatus({ lastExtensionVersion: "0.15.36" }),
  });
  assert.match(html, /有新版扩展，请重新安装 GravityPort 后按提示重新加载扩展。/);
  assert.doesNotMatch(html, /<a [^>]*web-capture-update|gravityport\.azhuilab\.com/);
  // A store-installed extension updates itself through the store: no hint.
  const store = renderCard({
    active: true,
    bundledVersion: "0.15.47",
    status: bridgeStatus({
      lastExtensionId: "bhjibabaiccjjfcdbimeeaoaikhcfncc",
      lastExtensionVersion: "0.15.45",
      managedExtension: { available: true, path: "/private/test/chrome", version: "0.15.47", installId: "abc", extensionManaged: false },
    }),
  });
  assert.doesNotMatch(store, /有新版扩展/);
});

test("equal or newer extension versions, a missing bundled version, or a missing report never hint", () => {
  const renders = [
    renderCard({ active: true, bundledVersion: "0.15.37", status: bridgeStatus({ lastExtensionVersion: "0.15.37" }) }),
    renderCard({ active: true, bundledVersion: "0.15.37", status: bridgeStatus({ lastExtensionVersion: "0.16.0" }) }),
    renderCard({ active: true, bundledVersion: "", status: bridgeStatus({ lastExtensionVersion: "0.15.36" }) }),
    renderCard({ active: true, bundledVersion: "0.15.37", status: bridgeStatus() }),
  ];
  for (const html of renders) {
    assert.doesNotMatch(html, /有新版扩展/);
  }
  // A connected extension that never sent a version shows 未知, no hint.
  assert.match(renders[3], /未知/);
});

test("the version row hides again once the extension is no longer active", () => {
  const html = renderCard({
    active: false,
    status: bridgeStatus({ lastExtensionVersion: "0.15.36", lastIngestAt: "2026-10-23T10:00:00.000Z" }),
  });
  assert.match(html, /未连接/);
  assert.doesNotMatch(html, /已连接 · v0\.15\.36/);
  assert.doesNotMatch(html, /v0\.15\.36/);
});

test("pending > 0 shows the count and the retry button; pending 0 shows neither", () => {
  const withPending = renderCard({
    active: true,
    status: bridgeStatus({ queue: { reportedAt: "2026-10-23T11:59:00.000Z", pending: 2, failed: 0, items: [] } }),
  });
  assert.match(withPending, /2 个素材等待重试/);
  assert.match(withPending, />重试</);
  assert.doesNotMatch(withPending, /已请求重试/);

  const withoutPending = renderCard({
    active: true,
    status: bridgeStatus({ lastIngestAt: "2026-10-23T11:59:00.000Z" }),
  });
  assert.doesNotMatch(withoutPending, /重试/);
});

test("a completed retry shows the confirmation", () => {
  const html = renderCard({
    active: true,
    retried: true,
    status: bridgeStatus({ queue: { reportedAt: "2026-10-23T11:59:00.000Z", pending: 2, failed: 0, items: [] } }),
  });
  assert.match(html, /已请求重试/);
});

test("lastError is shown once, capped at 120 characters", () => {
  const longError = "e".repeat(200) + "TAIL-MUST-NOT-APPEAR";
  const html = renderCard({
    active: true,
    status: bridgeStatus({ lastError: longError }),
  });
  assert.match(html, /最近一次收录无法完成（e+）/);
  assert.ok(html.includes("e".repeat(120)), "first 120 characters shown");
  assert.ok(!html.includes("TAIL-MUST-NOT-APPEAR"), "nothing past 120 characters");
});

test("English rendering contains no Chinese characters in any state", () => {
  const zhStatus = bridgeStatus({
    lastExtensionVersion: "0.15.36",
    lastError: "ingest refused",
    queue: { reportedAt: "2026-10-23T11:59:00.000Z", pending: 2, failed: 0, items: [] },
  });
  const pieces = [
    renderCard({ language: "en", status: undefined }),
    renderCard({ language: "en", status: null, active: false }),
    renderCard({ language: "en", active: true, bundledVersion: "0.15.37", status: zhStatus }),
    renderCard({
      language: "en",
      active: true,
      retried: true,
      bundledVersion: "0.15.37",
      status: bridgeStatus({ lastExtensionVersion: "0.15.36", queue: { reportedAt: "2026-10-23T11:59:00.000Z", pending: 2, failed: 0, items: [] } }),
    }),
  ];
  const all = pieces.join("");
  assert.doesNotMatch(all, /[一-鿿]/, `Chinese leaked into EN render: ${all.slice(0, 400)}`);
  assert.match(pieces[1], /Not connected/);
  assert.match(pieces[2], /Connected · v0\.15\.36/);
  assert.match(pieces[2], /A newer extension is available/);
  assert.match(pieces[2], /2 assets waiting to retry/);
  assert.match(pieces[2], /The latest capture couldn’t be collected \(/);
  assert.match(pieces[3], /Retry requested/);
});

test("refresh stays enabled after the promise settles (no stuck disabled state)", async () => {
  // The container is covered by e2e; here only the view contract is pinned:
  // refreshing disables the button, the idle state does not.
  assert.match(renderCard({ refreshing: true }), /disabled/);
  const idle = renderCard({ status: bridgeStatus() });
  assert.doesNotMatch(idle, /disabled/);
});

// Jimeng delete sync was removed (2026-11-28): the card carries no switch for it.
test("the extension card has no Jimeng deletion sync switch", () => {
  for (const language of ["zh", "en"]) {
    const html = renderCard({ language });
    assert.doesNotMatch(html, /同步即梦中的删除|Sync Jimeng deletions|在即梦网站中删除|deleted on the Jimeng website/);
  }
});

// ---- Task 310: offline-queue storage diagnostics ----

test("updateClientStatus keeps the storage diagnostics and cleans hostile values", async () => {
  const root = await mkdtemp(join(tmpdir(), "mosa-web-ext-storage-"));
  const libraryDir = join(root, "library");
  await mkdir(libraryDir, { recursive: true });
  const store = createSqliteAssetStore({ projectRoot: root, managerDir: root, libraryDir });
  try {
    await store.ensureProject("default");
    const capture = createWebCaptureIngest({
      store,
      libraryDir,
      projectId: "default",
      token: "test-token",
      allowedOrigins: ["chrome-extension://test"],
    });

    capture.updateClientStatus({
      extensionVersion: "0.15.44",
      pending: 300,
      failed: 2,
      storageBytes: 480 * 1024 * 1024,
      storageLimitBytes: 512 * 1024 * 1024,
      urlOnly: 3,
      evicted: 7,
      items: [],
    }, "test-token");
    let queue = capture.status().queue;
    // The extension has no item cap anymore, so 300 pending must survive.
    assert.equal(queue.pending, 300, "pending above the old 256 clamp is preserved");
    assert.equal(queue.failed, 2);
    assert.equal(queue.storageBytes, 480 * 1024 * 1024);
    assert.equal(queue.storageLimitBytes, 512 * 1024 * 1024);
    assert.equal(queue.urlOnly, 3);
    assert.equal(queue.evicted, 7);

    capture.updateClientStatus({
      pending: -5,
      failed: "12",
      storageBytes: -1,
      storageLimitBytes: "not-a-number",
      urlOnly: Number.MAX_SAFE_INTEGER + 1,
      evicted: 3.9,
      items: [],
    }, "test-token");
    queue = capture.status().queue;
    assert.equal(queue.pending, 0, "negative pending clamps to 0");
    assert.equal(queue.failed, 12, "numeric strings are accepted");
    assert.equal(queue.storageBytes, 0, "negative bytes clamp to 0");
    assert.equal(queue.storageLimitBytes, 0, "non-numeric bytes clamp to 0");
    assert.equal(queue.urlOnly, 100_000, "out-of-range counts truncate to the bound");
    assert.equal(queue.evicted, 3, "fractional counts truncate");

    // An old extension reports none of the new fields: everything stays 0.
    capture.updateClientStatus({ pending: 1, items: [] }, "test-token");
    queue = capture.status().queue;
    assert.equal(queue.storageBytes, 0);
    assert.equal(queue.storageLimitBytes, 0);
    assert.equal(queue.urlOnly, 0);
    assert.equal(queue.evicted, 0);
  } finally {
    store.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

const QUEUE_WITH_HINTS = {
  reportedAt: "2026-10-30T11:59:00.000Z",
  pending: 12,
  failed: 0,
  storageBytes: 480 * 1024 * 1024,
  storageLimitBytes: 512 * 1024 * 1024,
  urlOnly: 3,
  evicted: 2,
  items: [],
};

test("the three storage hints appear only when their condition holds", () => {
  const full = (overrides = {}) => renderCard({
    active: true,
    status: bridgeStatus({ queue: { ...QUEUE_WITH_HINTS, ...overrides } }),
  });

  // Nearly full (>= 90%), evicted and url-only each show their own line.
  const withHints = full();
  assert.match(withHints, /浏览器扩展的离线空间即将用尽（已用 480MB \/ 512MB）。GravityPort 打开后将自动收录暂存的素材。/);
  assert.match(withHints, /2 个素材因离线空间不足，仅保留了网址或已被移除。<\/p>/);
  assert.match(withHints, /3 个素材仅保存了网址。网址过期后可能无法收录。/);

  // Under 90% the fullness line hides; zero counters hide their lines.
  const calm = full({ storageBytes: 100 * 1024 * 1024, evicted: 0, urlOnly: 0 });
  assert.doesNotMatch(calm, /离线空间快满/);
  assert.doesNotMatch(calm, /因离线空间不足/);
  assert.doesNotMatch(calm, /只存了网址/);

  // Exactly at 90% counts as nearly full.
  const exact = full({ storageBytes: Math.round(512 * 1024 * 1024 * 0.9) });
  assert.match(exact, /离线空间即将用尽（已用 461MB \/ 512MB）/);

  // Rounding: 0.4MB up and 0.4MB down both show as whole MB.
  const rounding = full({ storageBytes: 512 * 1024 * 1024 - 419 * 1024 });
  assert.match(rounding, /已用 512MB \/ 512MB/);

  // An extension that never reported the fields (zeros) shows nothing.
  const legacy = renderCard({ active: true, status: bridgeStatus() });
  assert.doesNotMatch(legacy, /离线空间快满/);
  assert.doesNotMatch(legacy, /因离线空间不足/);
  assert.doesNotMatch(legacy, /只存了网址/);

  // The hints never show while the extension is not connected.
  const inactive = renderCard({
    active: false,
    status: bridgeStatus({ queue: QUEUE_WITH_HINTS }),
  });
  assert.doesNotMatch(inactive, /离线空间快满/);
  assert.doesNotMatch(inactive, /因离线空间不足/);
  assert.doesNotMatch(inactive, /只存了网址/);
});

test("the storage hints render in English without leaking Chinese", () => {
  const html = renderCard({
    language: "en",
    active: true,
    status: bridgeStatus({ queue: QUEUE_WITH_HINTS }),
  });
  // React escapes the apostrophe in static markup (\&#x27;).
  assert.match(html, /The extension’s offline storage is almost full \(480MB of 512MB used\)/);
  assert.match(html, /2 captures were kept as URLs only or removed because offline storage ran out./);
  assert.match(html, /3 captures were saved as URLs only./);
  assert.doesNotMatch(html, /[一-鿿]/, `Chinese leaked into EN render: ${html.slice(0, 400)}`);
});

// ---- 连接页重排: card head, grouped notices, switch rows ----

test("the head row carries the name, the state and 刷新 only; the update link sits on the next line", () => {
  const html = renderCard({
    active: true,
    bundledVersion: "0.15.37",
    status: bridgeStatus({ lastExtensionVersion: "0.15.36" }),
  });
  const head = /<div class="settings-card-head">([\s\S]*?)<p /.exec(html)?.[1] || "";
  assert.match(head, /浏览器扩展/);
  assert.match(head, /已连接 · v0\.15\.36/);
  assert.match(head, /刷新/);
  assert.doesNotMatch(head, /有新版扩展/, "the update hint no longer wraps inside the title row");
  assert.match(html, /<p class="settings-card-desc web-capture-update-note">有新版扩展，请重新安装 GravityPort 后按提示重新加载扩展。<\/p>/);
  // The card and its buttons use the shared settings-card pieces.
  assert.match(html, /<section class="settings-section settings-card web-capture-status-card"/);
  assert.match(html, /class="settings-action-btn web-capture-refresh"/);
});

test("pending, storage and error notices form one group between the head and the switch rows", () => {
  const switchRow = React.createElement("div", { className: "settings-card-sub", "data-row": "background-capture" }, "后台收录");
  const html = renderStatic(React.createElement(card.WebCaptureStatusCardView, {
    ...viewBase,
    active: true,
    status: bridgeStatus({
      lastExtensionVersion: "0.15.36",
      lastError: "ingest rejected",
      queue: { reportedAt: null, pending: 2, failed: 0, storageBytes: 480 * 1024 * 1024, storageLimitBytes: 512 * 1024 * 1024, urlOnly: 3, evicted: 2, items: [] },
    }),
  }, switchRow));
  const group = /<div class="web-capture-messages">([\s\S]*?)<\/div>/.exec(html)?.[1] || "";
  for (const line of ["2 个素材等待重试", "离线空间即将用尽", "2 个素材因离线空间不足", "3 个素材仅保存了网址", "最近一次收录无法完成（ingest rejected）"]) {
    assert.ok(group.includes(line), `${line} is inside the notice group`);
  }
  assert.match(group, /class="settings-action-btn web-capture-retry"/);
  assert.ok(html.indexOf("web-capture-messages") < html.indexOf("settings-card-sub"), "notices come before the switch rows");
  // Nothing to report: no empty group.
  assert.doesNotMatch(renderCard({ active: true, status: bridgeStatus({ lastExtensionVersion: "0.15.36" }) }), /web-capture-messages/);
});

test("extra switch rows (后台收录) render inside the card, as its last part", () => {
  const row = React.createElement("div", { className: "settings-card-sub", "data-row": "background-capture" }, "后台收录");
  const html = renderStatic(React.createElement(card.WebCaptureStatusCardView, { ...viewBase }, row));
  const section = /<section[\s\S]*<\/section>/.exec(html)?.[0] || "";
  assert.ok(section.includes('data-row="background-capture"'), "the row is inside the extension card");
  assert.ok(section.trimEnd().endsWith('后台收录</div></section>'), "the row closes the card");
  assert.equal(section.split('class="settings-card-sub"').length - 1, 1, "the row is the card's only sub-section");
  // Without it the card has no sub-section at all.
  assert.equal(renderCard({}).split('class="settings-card-sub"').length - 1, 0);
});

// ---- 2026-11-26 copy changes ----

test("the URL-expiry consequence is said once, on the line it applies to", () => {
  const both = renderCard({
    active: true,
    status: bridgeStatus({ lastExtensionVersion: "0.15.36", queue: { reportedAt: null, pending: 0, failed: 0, storageBytes: 0, storageLimitBytes: 512 * 1024 * 1024, urlOnly: 3, evicted: 2, items: [] } }),
  });
  assert.equal(both.split("网址过期后可能无法收录。").length - 1, 1, "the consequence appears once when both lines show");
  assert.match(both, /<p class="web-capture-error">3 个素材仅保存了网址。网址过期后可能无法收录。<\/p>/);

  // Every evicted ticket was removed outright: no URL is left to expire, so
  // the consequence is not claimed at all.
  const removedOnly = renderCard({
    active: true,
    status: bridgeStatus({ lastExtensionVersion: "0.15.36", queue: { reportedAt: null, pending: 1, failed: 0, storageBytes: 0, storageLimitBytes: 512 * 1024 * 1024, urlOnly: 0, evicted: 1, items: [] } }),
  });
  assert.match(removedOnly, /<p class="web-capture-error">1 个素材因离线空间不足，仅保留了网址或已被移除。<\/p>/);
  assert.doesNotMatch(removedOnly, /网址过期后可能无法收录/);

  const english = renderCard({
    language: "en",
    active: true,
    status: bridgeStatus({ lastExtensionVersion: "0.15.36", queue: { reportedAt: null, pending: 0, failed: 0, storageBytes: 0, storageLimitBytes: 512 * 1024 * 1024, urlOnly: 3, evicted: 2, items: [] } }),
  });
  assert.match(english, /<p class="web-capture-error">2 captures were kept as URLs only or removed because offline storage ran out\.<\/p>/);
  assert.equal(english.split("may not be recoverable").length - 1, 1);
});

test("the last failed capture is a sentence with the raw reason in brackets", () => {
  const zh = renderCard({ active: true, status: bridgeStatus({ lastError: "image exceeds 64MB limit" }) });
  assert.match(zh, /<p class="web-capture-error">最近一次收录无法完成（image exceeds 64MB limit）<\/p>/);
  assert.doesNotMatch(zh, /最近一次错误/);
  const en = renderCard({ language: "en", active: true, status: bridgeStatus({ lastError: "image exceeds 64MB limit" }) });
  assert.match(en, /The latest capture couldn’t be collected \(image exceeds 64MB limit\)/);
});

test("the install notes link the website's illustrated guide and offer no download", () => {
  const managed = { available: true, path: "/private/test/chrome", version: "0.15.46", installId: "abc", extensionManaged: false };
  const guideLine = (url, text) => new RegExp(
    `<p class="web-capture-guide"><a href="${url.replace(/[.\/]/g, "\\$&")}" target="_blank" rel="noreferrer">${text}</a></p></div>`
  );
  assert.equal(card.extensionGuideUrl("zh"), "https://gravityport.azhuilab.com/guide/");
  assert.equal(card.extensionGuideUrl("en"), "https://gravityport.azhuilab.com/en/guide/");

  // First install: the guide is the last line under the three steps.
  const zh = renderCard({ status: bridgeStatus({ managedExtension: managed }) });
  assert.match(zh, /加载已解压的扩展程序/);
  assert.match(zh, guideLine("https://gravityport.azhuilab.com/guide/", "查看图文安装教程"));
  assert.doesNotMatch(zh, /其他安装方式|前往官网|#download|downloads\//);
  const en = renderCard({ language: "en", status: bridgeStatus({ managedExtension: managed }) });
  assert.match(en, guideLine("https://gravityport.azhuilab.com/en/guide/", "See the illustrated install guide"));
  assert.doesNotMatch(en, /Other ways to install|Download from website|#download/);

  // Switching from an older unpacked copy: the guide follows the keep-queued tip.
  const migrate = renderCard({ active: true, status: bridgeStatus({
    lastExtensionId: "hjcildpmialbefmcdpdooenlojecjpli", lastExtensionVersion: "0.15.45", managedExtension: managed,
  }) });
  assert.match(migrate, /旧的扩展文件夹可以删掉。<\/p><p class="web-capture-guide">/);
  assert.equal(migrate.split("查看图文安装教程").length - 1, 1);

  // Nothing to install from here: no guide line.
  const followsApp = renderCard({ active: true, status: bridgeStatus({
    lastExtensionVersion: "0.15.46", managedExtension: { ...managed, extensionManaged: true },
  }) });
  assert.doesNotMatch(followsApp, /web-capture-guide|gravityport\.azhuilab\.com/);
  assert.doesNotMatch(renderCard({ active: false }), /web-capture-guide/);
});
