// gravityport-announcement-layer.test.mjs — contract tests for the remote
// announcement alert and notice (batch 2026-12-11b). The test environment has
// no DOM, so the component is bundled with the web app's own rolldown and
// rendered through react-dom/server for structure, while the interactive
// promises (Esc and the veil do not close the alert, focus, link goes through
// dismissAnnouncement(id, "link"), text never becomes markup) are pinned
// against the component, hook and App sources. The behavior itself is covered
// end to end by the announcements e2e flow.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let render;
let tempRoot;
let layerSource;
let hookSource;
let appSource;
let sidebarSource;
let noticeCss;

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-announcement-layer-"));
  await symlink(join(uiRoot, "node_modules"), join(tempRoot, "node_modules"), "dir");
  const entry = join(tempRoot, "entry.tsx");
  await writeFile(entry, [
    `import { renderToStaticMarkup } from "react-dom/server"`,
    `import { AnnouncementLayer } from ${JSON.stringify(join(uiRoot, "src", "AnnouncementLayer.tsx"))}`,
    `import { translate } from ${JSON.stringify(join(uiRoot, "src", "i18n.ts"))}`,
    `export function render(announcement, language = "zh") {`,
    `  return renderToStaticMarkup(<AnnouncementLayer announcement={announcement} tr={(text) => translate(text, language)} onDismiss={() => {}} />)`,
    `}`,
  ].join("\n"));
  const rolldownModule = await import(pathToFileURL(join(uiRoot, "node_modules", "rolldown", "dist", "index.mjs")).href);
  // The component imports its stylesheet, which Vite handles in the real
  // build; rolldown does not bundle CSS, so the import becomes an empty module.
  const stubCss = {
    name: "stub-css",
    resolveId: (id) => (id.endsWith(".css") ? { id: "\0stub-css" } : null),
    load: (id) => (id === "\0stub-css" ? "export default null" : null),
  };
  const bundle = await rolldownModule.rolldown({ input: entry, platform: "node", plugins: [stubCss] });
  const { output } = await bundle.generate({ format: "esm" });
  const outFile = join(tempRoot, "bundle.mjs");
  await writeFile(outFile, output.find((chunk) => chunk.type === "chunk").code);
  ({ render } = await import(pathToFileURL(outFile).href));

  [layerSource, hookSource, appSource, sidebarSource, noticeCss] = await Promise.all([
    readFile(join(uiRoot, "src", "AnnouncementLayer.tsx"), "utf8"),
    readFile(join(uiRoot, "src", "use-announcements.ts"), "utf8"),
    readFile(join(uiRoot, "src", "App.tsx"), "utf8"),
    readFile(join(uiRoot, "src", "Sidebar.tsx"), "utf8"),
    readFile(join(uiRoot, "src", "announcements.css"), "utf8"),
  ]);
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

const view = (level, extra = {}) => ({ id: `${level}-1`, level, title: "标题", body: "正文第一行\n正文第二行", linkLabel: null, ...extra });

describe("announcement alert structure", () => {
  it("renders the confirmation-dialog shell with title, body and the single 好 button", () => {
    const html = render(view("alert"));
    assert.match(html, /class="modal-layer delete-layer announcement-layer"/);
    assert.match(html, /class="delete-modal announcement-modal" role="alertdialog" aria-modal="true"/);
    assert.match(html, /<div class="delete-icon">/);
    assert.match(html, /<h3 id="[^"]+">标题<\/h3>/);
    assert.match(html, /<p id="[^"]+" class="announcement-body">正文第一行\n正文第二行<\/p>/, "line breaks survive for pre-wrap");
    assert.equal((html.match(/<button/g) || []).length, 1);
    assert.match(html, /<button class="primary-button">好<\/button>/);
  });

  it("names the dialog by its title and describes it by its body", () => {
    const html = render(view("alert"));
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1];
    const describedBy = /aria-describedby="([^"]+)"/.exec(html)?.[1];
    assert.ok(labelledBy && html.includes(`<h3 id="${labelledBy}">`));
    assert.ok(describedBy && html.includes(`<p id="${describedBy}"`));
  });

  it("puts the link button before the primary button, labelled by the announcement", () => {
    const html = render(view("alert", { linkLabel: "前往社区" }));
    const link = html.indexOf('<button class="neutral-button">前往社区</button>');
    const primary = html.indexOf('<button class="primary-button">好</button>');
    assert.ok(link >= 0 && primary > link);
  });

  it("falls back to a default link label when the announcement gave none", () => {
    assert.match(render(view("alert", { linkLabel: "" })), /<button class="neutral-button">了解详情<\/button>/);
    assert.match(render(view("alert", { linkLabel: "" }), "en"), /<button class="neutral-button">Learn more<\/button>/);
  });

  it("uses the interface language for its fixed texts", () => {
    assert.match(render(view("alert"), "en"), /<button class="primary-button">OK<\/button>/);
  });

  it("shows markup in a title or body as characters, never as elements", () => {
    const html = render(view("alert", { title: "<img src=x onerror=alert(1)>", body: "<b>粗体</b> & <script>x</script>" }));
    assert.doesNotMatch(html, /<img/);
    assert.doesNotMatch(html, /<b>/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;b&gt;粗体&lt;\/b&gt; &amp; &lt;script&gt;x&lt;\/script&gt;/);
  });
});

describe("announcement notice structure", () => {
  it("renders a quiet status card with icon, title, close button and body", () => {
    const html = render(view("notice"));
    assert.match(html, /<aside class="announcement-notice" role="status" aria-live="polite"/);
    assert.doesNotMatch(html, /role="alertdialog"|aria-modal/, "a notice is not a dialog");
    assert.doesNotMatch(html, /modal-layer/, "a notice has no veil");
    assert.match(html, /<h3 id="[^"]+" class="announcement-notice-title">标题<\/h3>/);
    assert.match(html, /<p id="[^"]+" class="announcement-notice-body">正文第一行\n正文第二行<\/p>/);
    assert.match(html, /<button aria-label="关闭"[^>]*class="[^"]*announcement-notice-close[^"]*"/);
  });

  it("is a flat message with the accent dot, not an icon card", () => {
    const html = render(view("notice"));
    assert.match(html, /^<aside class="announcement-notice" role="status"[^>]*><span class="announcement-notice-dot" aria-hidden="true"><\/span>/);
    assert.doesNotMatch(html, /ui-icon--16/, "no info icon");
  });

  it("has no link without a link; with one, the action is text and the whole block opens it", () => {
    const plain = render(view("notice"));
    assert.doesNotMatch(plain, /announcement-notice-link|has-link/);
    const html = render(view("notice", { linkLabel: "查看指南" }));
    assert.match(html, /<aside class="announcement-notice has-link"/);
    assert.match(html, /<button class="announcement-notice-link">查看指南<svg[^>]*>.*<\/svg><\/button>/);
    assert.match(render(view("notice", { linkLabel: "" }), "en"), /<button class="announcement-notice-link">Learn more<svg/);
    // The link's ::after covers the block; the close button sits above it.
    assert.match(noticeCss, /\.announcement-notice-link::after \{\s+content: "";\s+position: absolute;\s+inset: 0;/);
    assert.match(noticeCss, /\.announcement-notice-close \{[^}]*position: relative;\s+z-index: 1;/);
    // A press must not move the link: the global button:active transform would shrink
    // the ::after back to the button mid-press and the release would miss it.
    assert.match(noticeCss, /\.announcement-notice-link:active \{\s+transform: none;\s+\}/);
    // Hovering × does not light the block up as if the press would open the link.
    assert.match(noticeCss, /\.announcement-notice\.has-link:hover:not\(:has\(\.announcement-notice-close:hover\)\) \{/);
  });

  it("labels the close button in the interface language", () => {
    assert.match(render(view("notice"), "en"), /aria-label="Close"/);
  });

  it("shows markup as characters", () => {
    const html = render(view("notice", { body: "<a href=\"https://example.test\">点这里</a>" }));
    assert.doesNotMatch(html, /<a /);
    assert.match(html, /&lt;a href=/);
  });
});

describe("announcement layer renders nothing without an announcement", () => {
  it("returns an empty string", () => {
    assert.equal(render(null), "");
  });
});

describe("announcement interaction contract (source pins)", () => {
  it("never renders announcement text as markup", () => {
    for (const source of [layerSource, hookSource]) {
      assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|outerHTML/);
    }
  });

  it("the alert has no way to close except its buttons: no veil click, no Escape handling", () => {
    const alertBlock = layerSource.slice(layerSource.indexOf("function AnnouncementAlert"), layerSource.indexOf("function AnnouncementNotice"));
    assert.doesNotMatch(alertBlock, /Escape/);
    assert.doesNotMatch(alertBlock, /onClick=\{event|onClick=\{\(event|currentTarget\) onDismiss/);
    // The veil only keeps focus on the dialog; the two dismissals are the two buttons.
    assert.match(alertBlock, /onMouseDown=\{event => \{ if \(event\.target === event\.currentTarget\) event\.preventDefault\(\) \}\}/);
    assert.equal((alertBlock.match(/onDismiss\(/g) || []).length, 2);
  });

  it("the alert takes initial focus on its primary button and keeps focus inside", () => {
    assert.match(layerSource, /primaryRef\.current\?\.focus\(/);
    assert.match(layerSource, /ref=\{primaryRef\} className="primary-button"/);
    assert.match(layerSource, /addEventListener\("focusin", keepFocusInside\)/);
  });

  it("the notice never takes focus", () => {
    const noticeBlock = layerSource.slice(layerSource.indexOf("function AnnouncementNotice"));
    assert.doesNotMatch(noticeBlock, /\.focus\(|autoFocus/);
  });

  it("the link buttons report the announcement id with the link action, the others with dismissed", () => {
    assert.equal((layerSource.match(/onDismiss\(announcement\.id, "link"\)/g) || []).length, 2, "alert and notice");
    assert.equal((layerSource.match(/onDismiss\(announcement\.id, "dismissed"\)/g) || []).length, 2, "好 and the notice's close");
  });

  it("the hook closes optimistically and tolerates a main process without the channel", () => {
    assert.match(hookSource, /api\?\.getPendingAnnouncements/);
    assert.match(hookSource, /desktopAPI\(\)\?\.dismissAnnouncement\?\.\(id, action\)/);
    assert.match(hookSource, /closedRef\.current\.add\(id\)/);
  });

  it("App keeps the keyboard away from the page behind an open alert", () => {
    assert.match(appSource, /if \(announcementAlertRef\.current\) return/);
    // The alert is not part of App's Escape chain: Esc must not close it.
    const chain = appSource.slice(appSource.indexOf('if (e.key === "Escape")'));
    const chainEnd = chain.indexOf("// Find works from inside a text field too");
    assert.ok(chainEnd > 0);
    assert.doesNotMatch(chain.slice(0, chainEnd), /announcement/i);
  });

  it("App holds announcements back during the first load and behind every other overlay", () => {
    assert.match(appSource, /firstScreenPending: !firstScreenShown/);
    assert.match(appSource, /overlayOpen: Boolean\(importReviewBlocked \|\| activeImportReview \|\| canvasOpen \|\| menu\s+\|\| learningLibraryCreate \|\| learningLibraryRename \|\| learningLibraryDeleteConfirm\)/);
  });

  it("the hook also holds back for any open native dialog, including ones whose state lives in a panel", () => {
    assert.match(hookSource, /dialog\[open\]/);
    assert.match(hookSource, /attributeFilter: \["open"\]/);
    assert.match(hookSource, /overlayOpen: gate\.overlayOpen \|\| nativeDialogOpen/);
  });
  it("the alert stays a window-level dialog; a notice goes into the sidebar footer above the update line", () => {
    assert.match(appSource, /<AnnouncementLayer announcement=\{announcementAlertOpen \? announcements\.current : null\}/);
    assert.match(appSource, /announcementNotice=\{announcements\.current\?\.level === "notice"\s+\? <AnnouncementLayer announcement=\{announcements\.current\}/);
    assert.equal((appSource.match(/<AnnouncementLayer /g) || []).length, 2);
    const footer = sidebarSource.slice(sidebarSource.indexOf('<div className="sidebar-footer">'));
    assert.ok(footer.indexOf("{announcementNotice}") > 0, "the notice is rendered in the footer");
    assert.ok(footer.indexOf("{announcementNotice}") < footer.indexOf("update-ready-slot"), "above the update-ready line");
    // Only a narrow window floats the notice over the gallery; the toast then steps above it.
    assert.match(appSource, /announcements\.current\?\.level === "notice" \? "toast toast-above-notice" : "toast"/);
    assert.match(layerSource, /setProperty\("--announcement-notice-height"/);
  });
});
