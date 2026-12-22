// Pinterest UI tests (task 147) — compile the real sources with tsc, then
// import the emitted JS. Output goes under web/gravityport/node_modules/.cache
// so `react`, `react/jsx-runtime` and `react-dom/server` resolve from the
// web/gravityport dependency tree; the directory is removed afterwards.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire, register } from "node:module";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");
const compileRoot = join(uiRoot, "node_modules", ".cache", "pinterest-ui-test");

let layout;
let strings;
let apiModule;
let connection;
let links;
let view;
let imageViewer;
let card;
let sidebar;
let renderStatic;
let React;

const textOf = (html) => html.replace(/<[^>]+>/g, "");
const flush = () => new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
const noop = () => {};

// ---------------------------------------------------------------------------
// Compilation of the real sources
// ---------------------------------------------------------------------------

before(async () => {
  await mkdir(join(compileRoot), { recursive: true });
  const sources = [
    join(uiRoot, "src", "vite-env.d.ts"),
    join(uiRoot, "src", "mosa-api.ts"),
    join(uiRoot, "src", "desktop.ts"),
    join(uiRoot, "src", "i18n.ts"),
    join(uiRoot, "src", "pinterest-api.ts"),
    join(uiRoot, "src", "pinterest-layout.ts"),
    join(uiRoot, "src", "pinterest-strings.ts"),
    join(uiRoot, "src", "use-pinterest-connection.ts"),
    join(uiRoot, "src", "pinterest-links.tsx"),
    join(uiRoot, "src", "PinterestView.tsx"),
    join(uiRoot, "src", "PinterestConnectionCard.tsx"),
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

  // The sidebar's imports reach files outside web/gravityport (via the
  // settings dialog), so tsc nests its output: compile it on its own into a
  // sibling directory.
  execFileSync(
    join(repositoryRoot, "node_modules", ".bin", "tsc"),
    [
      join(uiRoot, "src", "vite-env.d.ts"),
      join(uiRoot, "src", "Sidebar.tsx"),
      "--outDir", join(compileRoot, "sidebar"),
      "--module", "esnext",
      "--target", "es2022",
      "--moduleResolution", "bundler",
      "--jsx", "react-jsx",
      "--skipLibCheck",
    ],
    { stdio: "pipe" }
  );

  // The components do `import "./pinterest.css"`, which Vite handles in the
  // real build; short-circuit it for Node with a resolve hook (registered
  // before any component module is imported).
  await writeFile(
    join(compileRoot, "pinterest-css-hooks.mjs"),
    [
      "export async function resolve(specifier, context, next) {",
      '  if (specifier.endsWith(".css")) {',
      '    return { url: "data:text/javascript,export default null;", shortCircuit: true };',
      "  }",
      // The shared gallery pieces (Icon, ImageViewer) import siblings without an extension.
      // Sidebar's flag modules drag in the whole settings window and
      // import.meta.env; only their constants matter here.
      '  if (specifier === "./SettingsDialog") {',
      '    return { url: "data:text/javascript,export const PINTEREST_ENTRY = true;", shortCircuit: true };',
      "  }",
      '  if (specifier === "./learning-library-entry") {',
      '    return { url: "data:text/javascript,export const LEARNING_LIBRARY_ENTRY = false;", shortCircuit: true };',
      "  }",
      "  if (/^\\.\\.?\\/[^.]*$/.test(specifier)) return next(specifier + \".js\", context);",
      "  return next(specifier, context);",
      "}",
      "",
    ].join("\n")
  );
  register(pathToFileURL(join(compileRoot, "pinterest-css-hooks.mjs")).href);

  const uiRequire = createRequire(join(uiRoot, "package.json"));
  ({ renderToStaticMarkup: renderStatic } = await import(uiRequire.resolve("react-dom/server")));
  React = await import(uiRequire.resolve("react"));

  layout = await import(join(compileRoot, "pinterest-layout.js"));
  strings = await import(join(compileRoot, "pinterest-strings.js"));
  apiModule = await import(join(compileRoot, "pinterest-api.js"));
  connection = await import(join(compileRoot, "use-pinterest-connection.js"));
  links = await import(join(compileRoot, "pinterest-links.js"));
  view = await import(join(compileRoot, "PinterestView.js"));
  imageViewer = await import(join(compileRoot, "ImageViewer.js"));
  card = await import(join(compileRoot, "PinterestConnectionCard.js"));
  sidebar = await import(join(compileRoot, "sidebar", "web", "gravityport", "src", "Sidebar.js"));
});

after(async () => {
  await rm(join(uiRoot, "node_modules", ".cache", "pinterest-ui-test"), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makePin(id, width = 100, height = 100, overrides = {}) {
  return {
    id,
    title: "",
    description: "",
    link: "",
    pin_url: `https://www.pinterest.com/pin/${id}/`,
    board_id: "1",
    created_at: "",
    media_type: "image",
    lead_media_type: "image",
    image: null,
    thumbnail: { url: `https://i.pinimg.com/600x/${id}.jpg`, width, height },
    video: null,
    video_cover_url: "",
    source_pin_id: "",
    ...overrides,
  };
}

const PIN_VIDEO_URL = "https://v1.pinimg.com/videos/iht/expMp4/d5/22/21/d52221bda196fd4e95a4ea3da0a71672_720w.mp4";

// A video Pin as the server normalizes it: the still is the cover.
function makeVideoPin(id, { video = { url: PIN_VIDEO_URL, kind: "mp4", width: 720, height: 1280, duration_ms: 15400 }, ...overrides } = {}) {
  return makePin(id, 600, 1067, {
    media_type: "video",
    lead_media_type: "video",
    image: { url: `https://i.pinimg.com/1200x/${id}-cover.jpg`, width: 1200, height: 2133 },
    thumbnail: { url: `https://i.pinimg.com/600x/${id}-cover.jpg`, width: 600, height: 1067 },
    video_cover_url: `https://i.pinimg.com/videos/thumbnails/${id}.jpg`,
    video,
    ...overrides,
  });
}

const zh = "zh";
const en = "en";

// ---------------------------------------------------------------------------
// layoutPinColumns
// ---------------------------------------------------------------------------

describe("layoutPinColumns — shortest column first", () => {
  it("balances alternating multi-image captions without moving earlier pages", () => {
    const pins = Array.from({ length: 100 }, (_, i) =>
      makePin(String(i), 100, 100, i % 2 ? {} : { media_type: "multiple_images", image_count: 3 })
    );
    const columns = layout.layoutPinColumns(pins, 2, 240);
    const counts = columns.map((column) => column.filter((pin) => pin.image_count === 3).length);
    assert.deepEqual(counts, [25, 25]);
    const page = layout.layoutPinColumns(pins.slice(0, 47), 2, 240);
    page.forEach((column, i) => assert.deepEqual(columns[i].slice(0, column.length), column));
  });

  it("measures captions in pixels against the current card width", () => {
    // First card is 10% shorter but has a 20px caption. At 100px it ends
    // below the second card, at 300px it ends above it.
    const pins = [makePin("a", 100, 90, { media_type: "multiple_images", image_count: 2 }), makePin("b"), makePin("c")];
    assert.equal(layout.layoutPinColumns(pins, 2, 100)[1][1]?.id, "c");
    assert.equal(layout.layoutPinColumns(pins, 2, 300)[0][1]?.id, "c");
    pins[0].media_type = "multiple_mixed";
    assert.equal(layout.layoutPinColumns(pins, 2, 100)[0][1]?.id, "c");
  });

  it("places each pin into the currently shortest column", () => {
    // At p5 the pictures alone would tie, but p1 + gap + p4 occupy
    // more space than p2, so the first of the two tall cards wins.
    const pins = [
      makePin("p1"),
      makePin("p2", 100, 200),
      makePin("p3", 100, 200),
      makePin("p4"),
      makePin("p5"),
    ];
    const columns = layout.layoutPinColumns(pins, 3);
    assert.deepEqual(
      columns.map((column) => column.map((item) => item.id)),
      [["p1", "p4"], ["p2", "p5"], ["p3"]]
    );
  });

  it("breaks ties by the lower column index", () => {
    const pins = ["a", "b", "c", "d", "e", "f"].map((id) => makePin(id));
    const columns = layout.layoutPinColumns(pins, 3);
    assert.deepEqual(
      columns.map((column) => column.map((item) => item.id)),
      [["a", "d"], ["b", "e"], ["c", "f"]]
    );
  });

  it("sizes a card by its video when the thumbnail has no dimensions", () => {
    const cover = makeVideoPin("vc", { thumbnail: { url: "https://i.pinimg.com/c.jpg", width: 0, height: 0 } });
    assert.equal(layout.pinAspectRatio(cover), 1280 / 720);
    assert.deepEqual(layout.pinCardDimensions(cover), { width: 720, height: 1280 });
    const html = renderStatic(
      React.createElement(view.PinterestPinGrid, { language: zh, loading: false, error: "", onOpenPin: noop, onRetry: noop, columns: [[cover]] })
    );
    assert.match(html, /aspect-ratio:720 \/ 1280/);
    // The thumbnail's own size still wins when it has one.
    assert.equal(layout.pinAspectRatio(makeVideoPin("vt")), 1067 / 600);
  });

  it("treats pins without dimensions as 1:1", () => {
    const pins = [makePin("n1", 0, 0, { thumbnail: null }), makePin("n2", 0, 0, { thumbnail: null })];
    const columns = layout.layoutPinColumns(pins, 2);
    assert.deepEqual(
      columns.map((column) => column.map((item) => item.id)),
      [["n1"], ["n2"]]
    );
  });

  it("degenerates to one column without throwing for 0, negative, NaN, or Infinity", () => {
    const pins = ["x1", "x2", "x3"].map((id) => makePin(id));
    for (const columnCount of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const columns = layout.layoutPinColumns(pins, columnCount);
      assert.equal(columns.length, 1, `columnCount ${columnCount} means 1 column`);
      assert.equal(columns[0].length, 3);
    }
  });

  it("keeps existing placements unchanged when a page is appended", () => {
    const page1 = ["a1", "a2", "a3", "a4", "a5"].map((id, index) =>
      makePin(id, 100, 100 + (index % 3) * 40)
    );
    const page2 = ["b1", "b2", "b3", "b4"].map((id, index) =>
      makePin(id, 100, 120 + (index % 2) * 60)
    );
    const first = layout.layoutPinColumns(page1, 3);
    const both = layout.layoutPinColumns([...page1, ...page2], 3);
    // Existing pins keep their exact column and position; new pins only join
    // the tails of the columns.
    first.forEach((column, index) => {
      assert.deepEqual(
        both[index].slice(0, column.length).map((item) => item.id),
        column.map((item) => item.id),
        `column ${index} prefix must stay unchanged`
      );
    });
    const appended = both.flat().map((item) => item.id);
    for (const id of page2.map((item) => item.id)) {
      assert.ok(appended.includes(id), `appended page pin ${id} still lands`);
    }
  });
});

// ---------------------------------------------------------------------------
// pinterestText / PINTEREST_EN
// ---------------------------------------------------------------------------

describe("pinterestText — table coverage", () => {
  it("resolves every PINTEREST_EN entry in English", () => {
    for (const [key, value] of Object.entries(strings.PINTEREST_EN)) {
      assert.equal(strings.pinterestText(key, en), value, `EN lookup failed for: ${key}`);
      assert.notEqual(value, key, `EN translation equals the Chinese source: ${key}`);
    }
  });

  it("returns Chinese text unchanged for zh", () => {
    for (const key of Object.keys(strings.PINTEREST_EN)) {
      assert.equal(strings.pinterestText(key, zh), key);
    }
  });

  it("covers every message pinterestErrorMessage can return", () => {
    // Read the compiled pinterest-api.js (the real source of truth, not a
    // hand-copied list) and require an English entry for each message.
    const apiSource = readFileSync(join(compileRoot, "pinterest-api.js"), "utf8");
    const messages = new Set(["无法加载 Pinterest 内容。"]);
    for (const match of apiSource.matchAll(/PINTEREST_[A-Z_]+: "([^"]+)"/g)) {
      messages.add(match[1]);
    }
    assert.ok(messages.size > 5, "expected to find the error message table");
    for (const message of messages) {
      assert.notEqual(strings.pinterestText(message, en), message, `missing EN for: ${message}`);
    }
  });

  it("substitutes {placeholders} via pinterestFormat", () => {
    assert.equal(strings.pinterestFormat("{count} 个 Pin", { count: 3 }, zh), "3 个 Pin");
    assert.equal(strings.pinterestFormat("{count} 个 Pin", { count: 3 }, en), "3 Pins");
    assert.equal(
      strings.pinterestFormat("已连接 {username}", { username: "@ada" }, en),
      "Connected as @ada"
    );
  });
});

// ---------------------------------------------------------------------------
// Presentational components
// ---------------------------------------------------------------------------

const guideBase = {
  language: zh,
  needsReconnect: false,
  connecting: false,
  error: "",
  onConnect: noop,
  onCancel: noop,
};

const cardBase = {
  language: zh,
  status: null,
  connecting: false,
  connectionError: "",
  disconnecting: false,
  disconnectError: "",
  confirmOpen: false,
  onStart: noop,
  onCancel: noop,
  onRequestDisconnect: noop,
  onConfirmDisconnect: noop,
  onCancelDisconnect: noop,
};

describe("PinterestGuide", () => {
  it("offers Connect Pinterest when not connected", () => {
    const html = renderStatic(React.createElement(view.PinterestGuide, guideBase));
    assert.match(html, /连接 Pinterest/);
    assert.doesNotMatch(html, /重新连接/);
    assert.match(html, /浏览 Pinterest 企业账号里的画板和 Pin。/);
  });

  it("switches to Reconnect copy when reconnection is required", () => {
    const html = renderStatic(
      React.createElement(view.PinterestGuide, { ...guideBase, needsReconnect: true })
    );
    assert.match(html, /Pinterest 授权已失效/);
    assert.match(html, /重新连接/);
  });

  it("never mentions MCP", () => {
    const connected = renderStatic(React.createElement(view.PinterestGuide, guideBase));
    const reconnect = renderStatic(
      React.createElement(view.PinterestGuide, { ...guideBase, needsReconnect: true })
    );
    assert.doesNotMatch(connected, /MCP/);
    assert.doesNotMatch(reconnect, /MCP/);
  });

  it("shows waiting + cancel while connecting", () => {
    const html = renderStatic(
      React.createElement(view.PinterestGuide, { ...guideBase, connecting: true })
    );
    assert.match(html, /正在等待浏览器授权…/);
    assert.match(html, /取消/);
  });

  it("explains the business account requirement with a conversion link, in both languages", () => {
    const zhHtml = renderStatic(React.createElement(view.PinterestGuide, guideBase));
    assert.match(zhHtml, /pinterest-primary/);
    assert.match(textOf(zhHtml), /浏览 Pinterest 企业账号里的画板和 Pin。个人账号可在 Pinterest 设置中免费转为企业账号。 ?转换方法/);
    assert.match(zhHtml, />转换方法<\/button>/);
    assert.doesNotMatch(zhHtml, /即将上线|Coming soon/);
    assert.ok(zhHtml.indexOf("浏览 Pinterest 企业账号") < zhHtml.indexOf("个人账号可在"), "the note sits under the intro line");
    assert.equal(zhHtml.split("<p").length - 1, 1, "intro and note are one text block");
    assert.doesNotMatch(zhHtml, /内容直接从|不变/);
    const enHtml = renderStatic(React.createElement(view.PinterestGuide, { ...guideBase, language: en }));
    assert.match(textOf(enHtml), /Browse the boards and Pins in a Pinterest business account\.\s*Personal accounts can be converted for free in Pinterest settings\./);
    assert.match(enHtml, />How to convert<\/button>/);
    assert.match(enHtml, /Connect Pinterest/);
  });

  it("offers 打开设置 only when the authorization has to be reconnected", () => {
    const open = () => {};
    const unconnected = renderStatic(React.createElement(view.PinterestGuide, { ...guideBase, onOpenSettings: open }));
    assert.doesNotMatch(unconnected, /打开设置/);
    const reconnect = renderStatic(React.createElement(view.PinterestGuide, { ...guideBase, needsReconnect: true, onOpenSettings: open }));
    assert.match(reconnect, />打开设置<\/button>/);
  });

  it("leaves the business account note off the reconnect screen", () => {
    const html = renderStatic(React.createElement(view.PinterestGuide, { ...guideBase, needsReconnect: true }));
    assert.doesNotMatch(html, /个人账号|转换方法/);
  });
});

describe("pinterestBusinessHelpUrl", () => {
  it("opens the help page of the interface language", () => {
    assert.equal(links.pinterestBusinessHelpUrl(zh), "https://help.pinterest.com/zh-hans/business/article/get-a-business-account");
    assert.equal(links.pinterestBusinessHelpUrl(en), "https://help.pinterest.com/en/business/article/get-a-business-account");
  });

  it("is allowed out of the desktop app without a confirm dialog", async () => {
    const { externalLinkDecision } = await import("../desktop/open-external-link.mjs");
    for (const language of [zh, en]) {
      assert.equal(externalLinkDecision(links.pinterestBusinessHelpUrl(language)).action, "open", language);
    }
  });
});

describe("visiblePinterestBoards", () => {
  const board = (id, pin_count, cover_url) => ({ id, name: id, description: "", privacy: "", pin_count, cover_url });

  it("hides boards with no Pins and no cover, keeps the rest in order", () => {
    const boards = [
      board("empty", 0, ""),
      board("cover-only", 0, "https://i.pinimg.com/c.jpg"),
      board("pins-no-cover", 3, ""),
      board("full", 5, "https://i.pinimg.com/d.jpg"),
    ];
    assert.deepEqual(layout.visiblePinterestBoards(boards).map((b) => b.id), ["cover-only", "pins-no-cover", "full"]);
  });

  it("returns an empty list when every board is empty", () => {
    assert.deepEqual(layout.visiblePinterestBoards([board("a", 0, ""), board("b", 0, "")]), []);
  });
});

describe("Sidebar Pinterest row", () => {
  const sidebarProps = {
    tr: (text) => text,
    projects: ["默认"],
    project: "默认",
    switchProject: noop,
    active: "所有素材",
    goTo: noop,
    setSelectedIds: noop,
    cardDropSide: null,
    navigation: { total: 7, unorganized: 1, favorites: 2, trash: 3, sourceTypes: [], groups: [], learningLibraries: [] },
    expandedSections: [true, true],
    setExpandedSections: noop,
    createNamedGroup: noop,
    createLearningLibrary: noop,
    updateReadyLine: null,
    restartPending: false,
    restartToUpdate: async () => {},
    installationId: "",
    setSettings: noop,
    preview: false,
    settings: false,
    importDroppedFiles: noop,
    openGroupMenu: noop,
    openLearningLibraryMenu: noop,
    announcementNotice: null,
  };

  it("tags the Pinterest row 企业账号 while no account is connected", () => {
    const html = renderStatic(React.createElement(sidebar.Sidebar, { ...sidebarProps, pinterestBusinessTag: true }));
    assert.match(html, /aria-label="Pinterest"/);
    assert.match(html, /<span class="nav-tag">企业账号<\/span>/);
    assert.doesNotMatch(html, /即将上线|nav-soon/);
  });

  it("shows no tag once an account is connected or the status is unknown", () => {
    const html = renderStatic(React.createElement(sidebar.Sidebar, { ...sidebarProps, pinterestBusinessTag: false }));
    assert.match(html, /aria-label="Pinterest"/);
    assert.doesNotMatch(html, /企业账号|nav-tag/);
  });
});

describe("PinterestBoardGrid", () => {
  const boardBase = {
    language: zh,
    loading: false,
    error: "",
    onOpenBoard: noop,
    onRetry: noop,
  };

  it("labels private boards and shows pin counts", () => {
    const boards = [
      { id: "1", name: "公开板", description: "", privacy: "PUBLIC", pin_count: 3, cover_url: "" },
      { id: "2", name: "秘密板", description: "", privacy: "SECRET", pin_count: 1, cover_url: "" },
      { id: "3", name: "保护板", description: "", privacy: "protected", pin_count: 0, cover_url: "" },
    ];
    const html = renderStatic(
      React.createElement(view.PinterestBoardGrid, { ...boardBase, boards })
    );
    assert.match(html, /3 个 Pin/);
    assert.match(html, /1 个 Pin/);
    assert.match(html, /私密/);
    const privateCells = html.split("pinterest-board-card").slice(1);
    assert.doesNotMatch(privateCells[0], /私密/);
    assert.match(privateCells[1], /私密/);
    assert.match(privateCells[2], /私密/);
  });

  it("renders gallery-style board covers, black empty covers, and column counts", () => {
    const boards = [
      { id: "1", name: "有图", description: "", privacy: "PUBLIC", pin_count: 2, cover_url: "https://i.pinimg.com/b.jpg" },
      { id: "2", name: "无图", description: "", privacy: "PUBLIC", pin_count: 0, cover_url: "" },
    ];
    const html = renderStatic(
      React.createElement(view.PinterestBoardGrid, { ...boardBase, boards, columns: 4 })
    );
    assert.match(html, /grid-template-columns:repeat\(4, minmax\(0, 1fr\)\)/);
    const cards = html.split("pinterest-board-card").slice(1);
    assert.match(cards[0], /<img class="black-image"/);
    assert.doesNotMatch(cards[1], /<img/);
    assert.match(cards[1], /<span class="black-image"/);
  });

  it("offers the conversion link beside Retry only when Pinterest denied access", () => {
    const denied = "Pinterest 未允许读取此账号。个人账号需先转为企业账号。";
    const shown = renderStatic(
      React.createElement(view.PinterestBoardGrid, { ...boardBase, boards: [], error: denied, errorCode: "PINTEREST_ACCESS_DENIED" })
    );
    assert.match(shown, /个人账号需先转为企业账号/);
    assert.match(shown, />重试<\/button>/);
    assert.match(shown, />转换方法<\/button>/);
    const other = renderStatic(
      React.createElement(view.PinterestBoardGrid, { ...boardBase, boards: [], error: "无法加载 Pinterest 内容。", errorCode: "PINTEREST_UNREACHABLE" })
    );
    assert.match(other, />重试<\/button>/);
    assert.doesNotMatch(other, /转换方法/);
    const withBoards = renderStatic(
      React.createElement(view.PinterestBoardGrid, {
        ...boardBase,
        boards: [{ id: "1", name: "板", description: "", privacy: "PUBLIC", pin_count: 1, cover_url: "" }],
        error: denied,
        errorCode: "PINTEREST_ACCESS_DENIED",
      })
    );
    assert.match(withBoards, /pinterest-error-row[\s\S]*转换方法/);
  });

  it("shows the empty state for a board-less account", () => {
    const html = renderStatic(
      React.createElement(view.PinterestBoardGrid, { ...boardBase, boards: [] })
    );
    assert.match(html, /Pinterest 账号中没有画板。在 Pinterest 创建画板后将显示在此处/);
  });

  it("shows loading before the first page and an error with retry", () => {
    const loading = renderStatic(
      React.createElement(view.PinterestBoardGrid, { ...boardBase, boards: [], loading: true })
    );
    assert.match(loading, /正在加载…/);
    const failed = renderStatic(
      React.createElement(view.PinterestBoardGrid, { ...boardBase, boards: [], error: "暂时连不上 Pinterest，请检查网络。" })
    );
    assert.match(failed, /重试/);
  });
});

describe("PinterestPinDetail", () => {
  const pin = makePin("77", 800, 1200, {
    title: "标题",
    description: "第一行\n第二行",
    link: "https://example.com/shop/item",
    image: { url: "https://i.pinimg.com/1200x/77.jpg", width: 1200, height: 1800 },
    thumbnail: { url: "https://i.pinimg.com/600x/77.jpg", width: 600, height: 900 },
  });

  const renderDetail = (overrides = {}) =>
    renderStatic(
      React.createElement(view.PinterestPinDetail, {
        language: zh,
        pin,
        onOpen: async () => true,
        ...overrides,
      })
    );

  it("is the gallery right column: heading, summary, source note, Open in Pinterest", () => {
    const html = renderDetail({ onClose: () => {}, onOpenViewer: () => {} });
    assert.match(html, /detail-heading/);
    assert.match(html, /素材详情/);
    assert.match(html, /asset-summary/);
    assert.match(html, /class="muted">来自 Pinterest</);
    assert.match(html, /在 Pinterest 打开/);
    assert.match(html, /src="https:\/\/i\.pinimg\.com\/600x\/77\.jpg"/);
    assert.match(html, /第一行\n第二行/);
    assert.doesNotMatch(html, /role="dialog"/);
  });

  it("omits the description section when the Pin has none", () => {
    const html = renderDetail({ pin: { ...pin, description: "" } });
    assert.doesNotMatch(html, /pinterest-detail-description/);
  });

  it("never offers library operations (favorite, tags, move to group)", () => {
    const html = renderDetail();
    assert.doesNotMatch(html, /收藏素材|添加标签|提示词|移到分组/);
  });

  it("shows Open in viewer only while the viewer is closed", () => {
    const closed = renderDetail({ onOpenViewer: () => {}, viewerOpen: false });
    assert.match(closed, /class="summary-preview">在查看器中打开/);
    const opened = renderDetail({ onOpenViewer: () => {}, viewerOpen: true });
    assert.doesNotMatch(opened, /class="summary-preview">在查看器中打开/);
  });

  it("shows the external link domain when present", () => {
    const html = renderDetail();
    assert.match(html, /example\.com/);
  });

  it("omits the external link row without a link", () => {
    const html = renderDetail({ pin: { ...pin, link: "" } });
    assert.doesNotMatch(html, /example\.com/);
    assert.match(html, /在 Pinterest 打开/);
  });
});

describe("PinterestPinGrid", () => {
  const gridBase = { language: zh, loading: false, error: "", onOpenPin: noop, onRetry: noop };

  it("offers the conversion link beside Retry only when Pinterest denied access", () => {
    const denied = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[]], error: "Pinterest 未允许读取此账号。个人账号需先转为企业账号。", errorCode: "PINTEREST_ACCESS_DENIED" })
    );
    assert.match(denied, />转换方法<\/button>/);
    const other = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[]], error: "无法加载 Pinterest 内容。", errorCode: "PINTEREST_RATE_LIMITED" })
    );
    assert.match(other, />重试<\/button>/);
    assert.doesNotMatch(other, /转换方法/);
  });

  it("renders video pins from video_cover_url with a video badge", () => {
    const videoPin = makePin("v1", 600, 600, {
      media_type: "video",
      lead_media_type: "video",
      video_cover_url: "https://i.pinimg.com/videos/v1.jpg",
    });
    const html = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[videoPin]] })
    );
    assert.match(html, /视频/);
    assert.match(html, /src="https:\/\/i\.pinimg\.com\/videos\/v1\.jpg"/);
  });

  it("draws video Pins as a still cover with the badge, never a <video>", () => {
    const html = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[makeVideoPin("g1"), makeVideoPin("g2", { video: null })]] })
    );
    assert.doesNotMatch(html, /<video/);
    assert.doesNotMatch(html, /v1\.pinimg\.com/);
    assert.equal((html.match(/class="video-mark"/g) || []).length, 2);
    assert.match(html, /src="https:\/\/i\.pinimg\.com\/videos\/thumbnails\/g1\.jpg"/);
  });

  it("badges multiple_videos and video-first multiple_mixed Pins, not image-first ones", () => {
    const badged = (pin) => /class="video-mark"/.test(renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[pin]] })
    ));
    assert.equal(badged(makeVideoPin("mv", { media_type: "multiple_videos" })), true);
    assert.equal(badged(makeVideoPin("mx", { media_type: "multiple_mixed" })), true);
    // An image-first mixed Pin carries its first video, but shows (and is) an image.
    assert.equal(badged(makePin("mi", 600, 400, { media_type: "multiple_mixed", video: { url: PIN_VIDEO_URL, kind: "mp4", width: 1, height: 1, duration_ms: 0 } })), false);
  });

  it("shows the empty state for a board without pins", () => {
    const html = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[]] })
    );
    assert.match(html, /此画板中没有 Pin。在 Pinterest 保存 Pin 后将显示在此处/);
  });

  it("puts the Pin title in the hover tooltip, never on the card", () => {
    const titled = makePin("t1", 300, 500, { title: "晨光" });
    const html = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[titled]] })
    );
    assert.match(html, /title="晨光"/);
    assert.doesNotMatch(html, />晨光</);
    assert.doesNotMatch(html, /pinterest-pin-title/);
  });

  it("labels only multi-image Pins, below the card in both languages", () => {
    const multi = makePin("multi", 300, 400, { media_type: "multiple_images", image_count: 3 });
    const single = { ...multi, id: "single", image_count: 1 };
    const mixed = { ...multi, id: "mixed", media_type: "multiple_mixed" };
    for (const [language, label] of [[zh, "共 3 张"], [en, "3 images"]]) {
      const html = renderStatic(
        React.createElement(view.PinterestPinGrid, { ...gridBase, language, columns: [[multi, single, mixed]] })
      );
      assert.ok(html.includes(`</button><span class="pinterest-image-count" aria-hidden="true">${label}</span>`));
      assert.equal((html.match(/class="pinterest-image-count"/g) || []).length, 1);
    }
  });

  it("draws Pin cards as gallery cards and outlines the selected one", () => {
    const a = makePin("s1", 300, 500);
    const b = makePin("s2", 300, 300);
    const html = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[a, b]], selectedPinId: "s2" })
    );
    assert.equal((html.match(/class="asset-card pinterest-pin-card/g) || []).length, 2);
    assert.match(html, /data-asset-id="s2"/);
    assert.equal((html.match(/asset-selected/g) || []).length, 1);
    assert.match(html, /aspect-ratio:300 \/ 500/);
  });
});

// ---------------------------------------------------------------------------
// The viewer for a Pin
// ---------------------------------------------------------------------------

describe("pinViewerMedia — what the viewer shows for a Pin", () => {
  it("prefetches adjacent pictures and up to two thumbnails each way without wrapping or loading video", () => {
    const image = (id) => makePin(id, 600, 400, { image: { url: id + ".jpg", width: 1200, height: 800 } });
    const pins = [image("a"), image("b"), image("c"), makeVideoPin("v"), image("d")];
    assert.deepEqual(view.pinViewerPrefetchSrcs(pins, 0), ["b.jpg", pins[1].thumbnail.url, pins[2].thumbnail.url]);
    assert.deepEqual(view.pinViewerPrefetchSrcs(pins, 2), ["b.jpg", pins[1].thumbnail.url, pins[4].thumbnail.url, pins[0].thumbnail.url]);
    assert.deepEqual(view.pinViewerPrefetchSrcs(pins, 4), [pins[2].thumbnail.url]);
  });

  it("plays a video Pin with an address, the card cover as poster, sized by the video", () => {
    assert.deepEqual(view.pinViewerMedia(makeVideoPin("p1")), {
      mode: "video",
      src: PIN_VIDEO_URL,
      cover: "https://i.pinimg.com/videos/thumbnails/p1.jpg",
      width: 720,
      height: 1280,
    });
    // An HLS address plays the same way (native <video>); unknown video size falls back to the still.
    const hls = view.pinViewerMedia(makeVideoPin("p2", { video: { url: "https://v1.pinimg.com/v.m3u8", kind: "hls", width: 0, height: 0, duration_ms: 0 } }));
    assert.deepEqual([hls.mode, hls.src, hls.width, hls.height], ["video", "https://v1.pinimg.com/v.m3u8", 1200, 2133]);
  });

  it("shows a video Pin without an address as its cover", () => {
    assert.deepEqual(view.pinViewerMedia(makeVideoPin("p3", { video: null })), {
      mode: "video-cover",
      src: "https://i.pinimg.com/1200x/p3-cover.jpg",
      cover: "https://i.pinimg.com/videos/thumbnails/p3.jpg",
      width: 1200,
      height: 2133,
    });
    // Only a cover: that one address is both the picture and (no) underlay.
    const coverOnly = view.pinViewerMedia(makeVideoPin("p4", { video: null, image: null, thumbnail: null, video_cover_url: "https://i.pinimg.com/c4.jpg" }));
    assert.deepEqual(coverOnly, { mode: "video-cover", src: "https://i.pinimg.com/c4.jpg", cover: "", width: 1, height: 1 });
  });

  it("plays a public video Pin without an address in Pinterest's own player, over its cover", () => {
    const pin = makeVideoPin("9000000000001", { video: null });
    assert.deepEqual(view.pinViewerMedia(pin), {
      mode: "video-embed",
      src: "https://i.pinimg.com/1200x/9000000000001-cover.jpg",
      embedSrc: "https://assets.pinterest.com/ext/embed.html?id=9000000000001",
      cover: "https://i.pinimg.com/videos/thumbnails/9000000000001.jpg",
      width: 1200,
      height: 2133,
    });
    // The player shows public Pins only: on a private board it plays the Pin this one was saved from, if any.
    const saved = makeVideoPin("9000000000001", { video: null, source_pin_id: "9000000000002" });
    assert.equal(view.pinViewerMedia(saved, true).embedSrc, "https://assets.pinterest.com/ext/embed.html?id=9000000000002");
    assert.equal(view.pinViewerMedia(saved).embedSrc, "https://assets.pinterest.com/ext/embed.html?id=9000000000001");
    assert.equal(view.pinViewerMedia({ ...saved, source_pin_id: "../x" }, true).mode, "video-cover");
    // An address always wins; an image Pin never embeds.
    assert.equal(view.pinViewerMedia(pin, true).mode, "video-cover");
    assert.equal(view.pinViewerMedia(pin, true).embedSrc, undefined);
    assert.equal(view.pinViewerMedia(makeVideoPin("9000000000001")).mode, "video");
    assert.equal(view.pinViewerMedia(makePin("9000000000001", 600, 400)).mode, "image");
    // Only Pinterest's numeric ids reach the address; no cover, no player.
    for (const id of ["", "1&grid=1", "../x", "12a"]) assert.equal(view.pinViewerMedia(makeVideoPin(id, { video: null })).mode, "video-cover", id);
    assert.equal(view.pinViewerMedia(makeVideoPin("1", { video: null, image: null, thumbnail: null, video_cover_url: "" })).mode, "video-cover");
  });

  it("fits the player's card, caption included, into the space the viewer has", async () => {
    const { embedFitScale, embedLayout, EMBED_MAX_WIDTH, EMBED_CAPTION_HEIGHT } = await import(join(compileRoot, "viewer-embed.js"));
    for (const [w, h] of [[1200, 2133], [1200, 675], [1200, 1200], [320, 568]]) {
      for (const [aw, ah] of [[800, 700], [1500, 1000], [500, 900], [2400, 1400], [200, 120]]) {
        const scale = embedFitScale(w, h, aw, ah);
        const card = embedLayout(w * scale, h * scale);
        const at = `${w}x${h} in ${aw}x${ah}`;
        assert.ok(scale > 0 && scale <= 1, at);
        if (scale === .01) continue;
        const cardHeight = h * scale + card.caption;
        assert.ok(w * scale <= aw + .01 && cardHeight <= ah + .01, at);
        assert.ok(scale === 1 || aw - w * scale < .01 || ah - cardHeight < .01, `${at}: fills one side`);
        assert.ok(card.width <= EMBED_MAX_WIDTH && Math.abs(card.height * card.zoom - cardHeight) < .01, at);
      }
    }
    assert.deepEqual(embedLayout(1200, 675), { width: 600, height: 337.5 + EMBED_CAPTION_HEIGHT, zoom: 2, caption: 196 });
  });

  it("shows an image Pin at 1200x over the card's thumbnail", () => {
    const pin = makePin("p5", 600, 900, { image: { url: "https://i.pinimg.com/1200x/p5.jpg", width: 1200, height: 1800 } });
    assert.deepEqual(view.pinViewerMedia(pin), {
      mode: "image",
      src: "https://i.pinimg.com/1200x/p5.jpg",
      cover: "https://i.pinimg.com/600x/p5.jpg",
      width: 1200,
      height: 1800,
    });
    // Without a 1200x rendition the thumbnail is the picture, sized by it, with no separate underlay.
    assert.deepEqual(view.pinViewerMedia(makePin("p6", 600, 400)), { mode: "image", src: "https://i.pinimg.com/600x/p6.jpg", cover: "", width: 600, height: 400 });
  });

  it("keeps an image-first mixed Pin an image even when it carries a video", () => {
    const pin = makePin("p7", 600, 400, { media_type: "multiple_mixed", video: { url: PIN_VIDEO_URL, kind: "mp4", width: 720, height: 1280, duration_ms: 1 } });
    assert.equal(view.pinViewerMedia(pin).mode, "image");
  });
});

describe("ViewerMissing — the viewer's failure state", () => {
  it("draws one sentence and no button without both a label and an action", () => {
    for (const props of [{ text: "无法播放此视频。" }, { text: "无法播放此视频。", actionLabel: "", onAction: noop }, { text: "无法播放此视频。", actionLabel: "打开" }]) {
      const html = renderStatic(React.createElement(imageViewer.ViewerMissing, props));
      assert.match(html, /<p>无法播放此视频。<\/p>/);
      assert.doesNotMatch(html, /<button/, JSON.stringify(props));
    }
    const withAction = renderStatic(React.createElement(imageViewer.ViewerMissing, { text: "找不到原始文件", actionLabel: "在访达中显示", onAction: noop }));
    assert.match(withAction, /<button>在访达中显示<\/button>/);
  });

  it("draws a video's poster as its own underlay under a see-through video, without a referrer", () => {
    const viewer = (props) => renderStatic(React.createElement(imageViewer.default, {
      assetKey: "pv", width: 720, height: 1280, src: "https://v1.pinimg.com/videos/pv_720w.mp4", isVideo: true,
      language: zh, disabled: false, fullscreen: false, onNavigate: noop, onToggleFullscreen: noop, onContextMenu: noop, message: "",
      ...props,
    }));
    const withPoster = viewer({ posterSrc: "https://i.pinimg.com/600x/pv.jpg" });
    const images = withPoster.match(/<img[^>]*>/g) || [];
    assert.equal(images.length, 1);
    assert.match(images[0], /class="viewer-underlay"/);
    assert.match(images[0], /src="https:\/\/i\.pinimg\.com\/600x\/pv\.jpg"/);
    assert.match(images[0], /referrerpolicy="no-referrer"/i);
    assert.match(images[0], /visibility:hidden/, "hidden until decoded");
    assert.match(withPoster, /<video[^>]*class="viewer-image over-poster"[^>]*poster="https:\/\/i\.pinimg\.com\/600x\/pv\.jpg"/);
    // A library video (no poster) keeps the plain black video box and no underlay.
    const plain = viewer({});
    assert.doesNotMatch(plain, /<img/);
    assert.doesNotMatch(plain, /over-poster/);
  });

  it("shows the notice in fit only (no is-hidden at first render)", () => {
    const html = renderStatic(React.createElement(imageViewer.default, {
      assetKey: "nt", width: 720, height: 1280, src: "https://i.pinimg.com/1200x/nt.jpg",
      notice: { text: "此视频只能在 Pinterest 中播放。" },
      language: zh, disabled: false, fullscreen: false, onNavigate: noop, onToggleFullscreen: noop, onContextMenu: noop, message: "",
    }));
    assert.match(html, /<div class="viewer-notice" role="note">/);
    assert.match(textOf(html), /此视频只能在 Pinterest 中播放。/);
  });

  it("has English for the Pin viewer's own wording", () => {
    for (const text of ["无法播放此视频。", "无法显示此图片。", "此视频只能在 Pinterest 中播放。", "Pinterest 视频播放器"]) {
      assert.notEqual(strings.pinterestText(text, en), text);
      assert.doesNotMatch(strings.pinterestText(text, en), /[\u4e00-\u9fff]/);
    }
  });
});

// 任务 312：三处 <img>（画板封面、Pin 卡片、详情大图）都不带 referrer。
describe("Pin images never leak a referrer", () => {
  const boardBase = { language: zh, loading: false, error: "", onOpenBoard: noop, onRetry: noop };
  const gridBase = { language: zh, loading: false, error: "", onOpenPin: noop, onRetry: noop };

  it("board covers opt out of referrer", () => {
    const html = renderStatic(
      React.createElement(view.PinterestBoardGrid, {
        ...boardBase,
        boards: [{ id: "1", name: "板", description: "", privacy: "PUBLIC", pin_count: 1, cover_url: "https://i.pinimg.com/c.jpg" }],
      })
    );
    assert.match(html, /<img[^>]*referrerpolicy="no-referrer"/i);
  });

  it("pin cards opt out of referrer", () => {
    const html = renderStatic(
      React.createElement(view.PinterestPinGrid, { ...gridBase, columns: [[makePin("r1")]] })
    );
    assert.match(html, /<img[^>]*referrerpolicy="no-referrer"/i);
  });

  it("the viewer's picture and underlay opt out of referrer", () => {
    const html = renderStatic(
      React.createElement(imageViewer.default, {
        assetKey: "r3",
        width: 1200,
        height: 1800,
        src: "https://i.pinimg.com/1200x/r3.jpg",
        thumbSrc: "https://i.pinimg.com/600x/r3.jpg",
        language: zh,
        disabled: false,
        fullscreen: false,
        onNavigate: noop,
        onToggleFullscreen: noop,
        onContextMenu: noop,
        message: "",
      })
    );
    const images = html.match(/<img[^>]*>/g) || [];
    assert.equal(images.length, 2);
    for (const image of images) assert.match(image, /referrerpolicy="no-referrer"/i);
  });

  it("the detail image opts out of referrer", () => {
    const html = renderStatic(
      React.createElement(view.PinterestPinDetail, {
        language: zh,
        pin: makePin("r2", 800, 1200, { image: { url: "https://i.pinimg.com/1200x/r2.jpg", width: 1200, height: 1800 } }),
        onOpen: async () => true,
      })
    );
    assert.match(html, /<img[^>]*referrerpolicy="no-referrer"/i);
  });
});

describe("PinterestConnectionCardView", () => {
  it("shows the Business badge + Connect Pinterest when disconnected", () => {
    const html = renderStatic(
      React.createElement(card.PinterestConnectionCardView, {
        ...cardBase,
        status: { connected: false },
      })
    );
    assert.match(html, /企业账号/);
    assert.match(html, /连接 Pinterest/);
  });

  it("shows the 企业账号 badge, the requirement note and a connect button when not connected", () => {
    const html = renderStatic(
      React.createElement(card.PinterestConnectionCardView, { ...cardBase, status: { connected: false } })
    );
    assert.match(html, /<span class="pinterest-status-badge">企业账号<\/span>/);
    assert.match(html, /pinterest-card-primary/);
    assert.match(html, /连接 Pinterest/);
    assert.match(html, /个人账号可在 Pinterest 设置中免费转为企业账号。/);
    assert.match(html, />转换方法<\/button>/);
    assert.doesNotMatch(html, /即将上线|未连接/);
    const enHtml = renderStatic(
      React.createElement(card.PinterestConnectionCardView, { ...cardBase, language: en, status: { connected: false } })
    );
    assert.match(enHtml, /<span class="pinterest-status-badge">Business<\/span>/);
    assert.match(enHtml, />How to convert<\/button>/);
  });

  it("shows neither badge nor note while loading, connected or needing reconnection", () => {
    for (const status of [null, { connected: true, username: "mika" }, { connected: false, needsReconnect: true }]) {
      const html = renderStatic(React.createElement(card.PinterestConnectionCardView, { ...cardBase, status }));
      assert.doesNotMatch(html, /企业账号|转换方法/, JSON.stringify(status));
    }
  });

  it("shows the username and no usage line when connected", () => {
    const html = renderStatic(
      React.createElement(card.PinterestConnectionCardView, {
        ...cardBase,
        status: { connected: true, username: "mika" },
      })
    );
    assert.match(html, /已连接 @mika/);
    assert.match(html, /断开/);
    assert.doesNotMatch(html, /今天已用|pinterest-connection-quota/);
  });

  it("shows Needs reconnection + Reconnect when stale", () => {
    const html = renderStatic(
      React.createElement(card.PinterestConnectionCardView, {
        ...cardBase,
        status: { connected: false, needsReconnect: true },
      })
    );
    assert.match(html, /需要重新连接/);
    assert.match(html, /重新连接/);
  });

  it("asks for confirmation before disconnecting", () => {
    const html = renderStatic(
      React.createElement(card.PinterestConnectionCardView, {
        ...cardBase,
        status: { connected: true, username: "mika" },
        confirmOpen: true,
      })
    );
    assert.match(html, /此电脑上保存的 Pinterest 授权将被移除，需要时可重新连接。/);
    assert.match(html, /取消/);
    // The shared confirmation dialog, not an overlay pinned to the card: the
    // card sits last on the page and an overlay taller than it got clipped.
    assert.match(html, /<dialog class="ui-dialog"/);
    assert.match(html, /<h2[^>]*>断开 Pinterest？<\/h2>/);
    const actions = /<div class="ui-dialog-actions">([\s\S]*?)<\/div>/.exec(html)?.[1] || "";
    assert.ok(actions.indexOf("取消") >= 0 && actions.indexOf("取消") < actions.indexOf("断开"), "取消 first, then the action named in the title");
    assert.match(actions, /ui-button--danger[^>]*>断开<\/button>/);
    assert.doesNotMatch(html, /pinterest-confirm/);

    const closed = renderStatic(
      React.createElement(card.PinterestConnectionCardView, { ...cardBase, status: { connected: true, username: "mika" } })
    );
    assert.doesNotMatch(closed, /<dialog/);
  });

  it("shows a failed disconnect inside the open confirmation, and on the card once it is closed", () => {
    const failed = { ...cardBase, status: { connected: true, username: "mika" }, disconnectError: "无法断开 Pinterest。请稍后重试。" };
    const open = renderStatic(React.createElement(card.PinterestConnectionCardView, { ...failed, confirmOpen: true }));
    assert.equal(open.split("无法断开 Pinterest。请稍后重试。").length - 1, 1, "the reason shows once while the dialog is open");
    assert.ok(open.indexOf("无法断开 Pinterest。请稍后重试。") > open.indexOf("<dialog"), "inside the dialog");
    const closed = renderStatic(React.createElement(card.PinterestConnectionCardView, { ...failed, confirmOpen: false }));
    assert.match(closed, /无法断开 Pinterest。请稍后重试。/);
  });

  it("never mentions MCP in any state", () => {
    for (const status of [null, { connected: false }, { connected: true, username: "mika" }, { connected: false, needsReconnect: true }]) {
      const html = renderStatic(
        React.createElement(card.PinterestConnectionCardView, { ...cardBase, status })
      );
      assert.doesNotMatch(html, /MCP/);
    }
  });
});

describe("English rendering contains no Chinese characters", () => {
  it("renders the whole surface in English", () => {
    const enBoard = { id: "1", name: "Board", description: "", privacy: "SECRET", pin_count: 2, cover_url: "" };
    const enPin = makePin("e1", 300, 500, { title: "Morning", link: "https://example.com/x" });
    const pieces = [
      renderStatic(React.createElement(view.PinterestGuide, { ...guideBase, language: en })),
      renderStatic(React.createElement(view.PinterestGuide, { ...guideBase, language: en, needsReconnect: true })),
      renderStatic(React.createElement(view.PinterestGuide, { ...guideBase, language: en, })),
      renderStatic(
        React.createElement(card.PinterestConnectionCardView, {
          ...cardBase,
          language: en,
          status: { connected: false },
        })
      ),
      renderStatic(
        React.createElement(view.PinterestBoardGrid, {
          language: en,
          boards: [enBoard],
          loading: false,
          error: "",
          onOpenBoard: noop,
          onRetry: noop,
        })
      ),
      renderStatic(
        React.createElement(view.PinterestBoardGrid, {
          language: en,
          boards: [],
          loading: false,
          error: "",
          onOpenBoard: noop,
          onRetry: noop,
        })
      ),
      renderStatic(
        React.createElement(view.PinterestPinGrid, {
          language: en,
          columns: [[enPin]],
          loading: false,
          error: "",
          onOpenPin: noop,
          onRetry: noop,
        })
      ),
      renderStatic(
        React.createElement(view.PinterestPinGrid, {
          language: en,
          columns: [[]],
          loading: false,
          error: "",
          onOpenPin: noop,
          onRetry: noop,
        })
      ),
      renderStatic(
        React.createElement(view.PinterestPinDetail, { language: en, pin: enPin, onOpen: async () => true })
      ),
      renderStatic(
        React.createElement(card.PinterestConnectionCardView, { ...cardBase, language: en })
      ),
      renderStatic(
        React.createElement(card.PinterestConnectionCardView, {
          ...cardBase,
          language: en,
          status: { connected: true, username: "ada" },
        })
      ),
      renderStatic(
        React.createElement(card.PinterestConnectionCardView, {
          ...cardBase,
          language: en,
          status: { connected: false, needsReconnect: true },
        })
      ),
    ];
    const all = pieces.join("");
    assert.doesNotMatch(all, /[一-鿿]/, `Chinese leaked into EN render: ${all.slice(0, 400)}`);
    assert.match(all, /Business/);
    assert.match(all, /How to convert/);
    assert.match(all, /Connected as @ada/);
    assert.match(all, /From Pinterest/);
    assert.match(all, /Open in Pinterest/);
  });
});

// ---------------------------------------------------------------------------
// Connection flow (pure state machine behind the hook)
// ---------------------------------------------------------------------------

describe("createPinterestConnectionFlow", () => {
  function manualWaitFor() {
    const waits = [];
    return {
      waits,
      waitFor({ signal }) {
        return new Promise((resolvePromise, reject) => {
          waits.push({ signal, resolvePromise, reject });
        });
      },
    };
  }

  it("runs only one flow at a time; a second start fires no second request", async () => {
    let startCount = 0;
    const fake = manualWaitFor();
    const connected = [];
    const flow = connection.createPinterestConnectionFlow({
      startConnect: async () => {
        startCount++;
      },
      waitFor: fake.waitFor,
      onConnected: (status) => connected.push(status),
    });
    flow.start();
    flow.start();
    flow.start();
    assert.equal(startCount, 1);
    await flush();
    assert.equal(fake.waits.length, 1);
    fake.waits[0].resolvePromise({ connected: true, username: "u" });
    await flush();
    assert.equal(connected.length, 1);
    assert.equal(flow.isBusy(), false);
  });

  it("cancel aborts the wait and returns to idle without an error", async () => {
    const fake = manualWaitFor();
    const phases = [];
    let sawConnected = false;
    let sawError = false;
    const flow = connection.createPinterestConnectionFlow({
      startConnect: async () => {},
      waitFor: fake.waitFor,
      onPhase: (phase) => phases.push(phase),
      onConnected: () => {
        sawConnected = true;
      },
      onError: () => {
        sawError = true;
      },
    });
    flow.start();
    await flush();
    assert.deepEqual(phases, [{ kind: "connecting" }]);
    flow.cancel();
    assert.equal(fake.waits[0].signal.aborted, true);
    await flush();
    assert.equal(sawConnected, false);
    assert.equal(sawError, false);
    assert.equal(phases.at(-1).kind, "idle");
  });

  it("reports failures through pinterestErrorMessage", async () => {
    let message = "";
    let sawConnected = false;
    const flow = connection.createPinterestConnectionFlow({
      startConnect: async () => {},
      waitFor: async () => {
        const error = new Error("timeout");
        error.code = "PINTEREST_CONNECT_TIMEOUT";
        throw error;
      },
      onConnected: () => {
        sawConnected = true;
      },
      onError: (next) => {
        message = next;
      },
    });
    flow.start();
    await flush();
    await flush();
    assert.equal(message, apiModule.pinterestErrorMessage({ code: "PINTEREST_CONNECT_TIMEOUT" }));
    assert.match(message, /Pinterest 授权超时，请重试。/);
    assert.equal(sawConnected, false);
  });

  it("a superseded flow that resolves after cancel must not connect", async () => {
    const fake = manualWaitFor();
    let sawConnected = false;
    const flow = connection.createPinterestConnectionFlow({
      startConnect: async () => {},
      waitFor: fake.waitFor,
      onConnected: () => {
        sawConnected = true;
      },
    });
    flow.start();
    await flush();
    flow.cancel();
    fake.waits[0].resolvePromise({ connected: true, username: "late" });
    await flush();
    await flush();
    assert.equal(sawConnected, false, "a late resolve after cancel must not fire onConnected");
  });
});

// ---------------------------------------------------------------------------
// open-external-link URL gate (imported directly, no Electron)
// ---------------------------------------------------------------------------

describe("openExternalLinkOutcome — URL gate", () => {
  let gate;
  before(async () => {
    gate = await import(pathToFileURL(join(repositoryRoot, "desktop", "open-external-link.mjs")).href);
  });

  it("accepts https and http pages", () => {
    assert.deepEqual(gate.openExternalLinkOutcome("https://www.pinterest.com/pin/1/"), { ok: true });
    assert.deepEqual(gate.openExternalLinkOutcome("http://example.com/a?b=c"), { ok: true });
  });

  it("rejects javascript:, file:, data:, empty, garbage, and non-string URLs", () => {
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hello",
      "ftp://example.com/x",
      "",
      "not a url",
      "  ",
      null,
      undefined,
      42,
    ]) {
      assert.deepEqual(
        gate.openExternalLinkOutcome(bad),
        { ok: false },
        `expected rejection for: ${String(bad)}`
      );
    }
  });
});
