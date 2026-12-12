// gravityport-announcements.test.mjs — unit tests for the remote announcement
// renderer logic (batch 2026-12-11b): which language a text shows in, which
// announcements belong to the interface language, the queue order, which one
// stays on screen, and when nothing may be shown. The module is TypeScript, so
// it is compiled to a temp dir first (same approach as the empty-state tests).
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

let logic;
let compileRoot;

before(async () => {
  compileRoot = await mkdtemp(join(tmpdir(), "mosa-gp-announcements-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(uiRoot, "src", "announcements.ts"),
    "--outDir", compileRoot,
    "--module", "esnext",
    "--target", "es2022",
    "--moduleResolution", "bundler",
    "--skipLibCheck",
  ], { stdio: "pipe" });
  logic = await import(join(compileRoot, "announcements.js"));
});

after(async () => {
  await rm(compileRoot, { recursive: true, force: true });
});

const notice = (id, extra = {}) => ({ id, level: "notice", title: { zh: `标题 ${id}`, en: `Title ${id}` }, body: { zh: `正文 ${id}`, en: `Body ${id}` }, ...extra });
const alertItem = (id, extra = {}) => ({ ...notice(id), level: "alert", ...extra });
const ids = (list) => list.map((item) => item.id);

describe("normalizeAnnouncements", () => {
  it("answers an empty list for anything that is not an array", () => {
    for (const raw of [undefined, null, {}, "x", 7]) assert.deepEqual(logic.normalizeAnnouncements(raw), []);
  });

  it("keeps well-formed entries and drops entries without an id or with an unknown level", () => {
    const list = logic.normalizeAnnouncements([
      notice("ok"),
      null,
      "text",
      { ...notice("no-level"), level: "banner" },
      { ...notice(""), id: "" },
      { ...notice("x"), id: 5 },
    ]);
    assert.deepEqual(ids(list), ["ok"]);
  });

  it("keeps the first of two entries with the same id", () => {
    const list = logic.normalizeAnnouncements([notice("same", { title: { zh: "第一" } }), notice("same", { title: { zh: "第二" } })]);
    assert.equal(list.length, 1);
    assert.equal(list[0].title.zh, "第一");
  });

  it("keeps only non-empty string texts and only the two known languages", () => {
    const [item] = logic.normalizeAnnouncements([{
      id: "t", level: "notice",
      title: { zh: "好", en: "  ", fr: "Bonjour", de: 3 },
      body: "not an object",
    }]);
    assert.deepEqual(item.title, { zh: "好" });
    assert.deepEqual(item.body, {});
  });

  it("keeps the link as its label only and filters the language list", () => {
    const [item] = logic.normalizeAnnouncements([{
      ...notice("l"),
      link: { url: "https://example.test/", label: { zh: "前往", en: "Go" } },
      languages: ["zh", "fr", "en", 3],
      publishedAt: "2026-12-20T18:00:00.000Z",
    }]);
    assert.deepEqual(item.link, { label: { zh: "前往", en: "Go" } });
    assert.ok(!("url" in item.link), "the renderer never keeps a link address");
    assert.deepEqual(item.languages, ["zh", "en"]);
    assert.equal(item.publishedAt, "2026-12-20T18:00:00.000Z");
  });
});

describe("pickAnnouncementText and announcementView", () => {
  it("uses the interface language and falls back to the other one", () => {
    assert.equal(logic.pickAnnouncementText({ zh: "中", en: "En" }, "zh"), "中");
    assert.equal(logic.pickAnnouncementText({ zh: "中", en: "En" }, "en"), "En");
    assert.equal(logic.pickAnnouncementText({ zh: "只有中文" }, "en"), "只有中文");
    assert.equal(logic.pickAnnouncementText({ en: "English only" }, "zh"), "English only");
    assert.equal(logic.pickAnnouncementText({}, "zh"), "");
    assert.equal(logic.pickAnnouncementText(undefined, "en"), "");
  });

  it("skips a blank text in the interface language instead of showing nothing", () => {
    assert.equal(logic.pickAnnouncementText({ zh: "   ", en: "En" }, "zh"), "En");
  });

  it("passes markup through as plain characters, newlines included", () => {
    const text = "第一行\n<b>粗体</b> <script>alert(1)</script>\n\n第三行";
    assert.equal(logic.pickAnnouncementText({ zh: text }, "zh"), text);
  });

  it("resolves a view with title, body and the link label; no link means no label", () => {
    const view = logic.announcementView(notice("v", { link: { label: { zh: "前往", en: "Go" } } }), "en");
    assert.deepEqual(view, { id: "v", level: "notice", title: "Title v", body: "Body v", linkLabel: "Go" });
    assert.equal(logic.announcementView(notice("v"), "en").linkLabel, null);
  });

  it("answers an empty label when a link has no label in either language (the component supplies the default)", () => {
    assert.equal(logic.announcementView(notice("v", { link: { label: {} } }), "zh").linkLabel, "");
  });

  it("has no view when neither title nor body has any text", () => {
    assert.equal(logic.announcementView({ id: "e", level: "notice", title: {}, body: {} }, "zh"), null);
    assert.ok(logic.announcementView({ id: "e", level: "notice", title: { zh: "只有标题" }, body: {} }, "zh"));
  });
});

describe("language filter", () => {
  it("hides an announcement whose language list lacks the interface language", () => {
    assert.equal(logic.announcementForLanguage(notice("a", { languages: ["zh"] }), "en"), false);
    assert.equal(logic.announcementForLanguage(notice("a", { languages: ["zh"] }), "zh"), true);
    assert.equal(logic.announcementForLanguage(notice("a", { languages: ["zh", "en"] }), "en"), true);
  });

  it("does not restrict without a language list (or with an empty one)", () => {
    assert.equal(logic.announcementForLanguage(notice("a"), "en"), true);
    assert.equal(logic.announcementForLanguage(notice("a", { languages: [] }), "en"), true);
  });
});

describe("orderAnnouncements", () => {
  it("puts alerts before notices, newest first inside each", () => {
    const ordered = logic.orderAnnouncements([
      notice("n-old", { publishedAt: "2026-12-01T00:00:00Z" }),
      alertItem("a-old", { publishedAt: "2026-12-02T00:00:00Z" }),
      notice("n-new", { publishedAt: "2026-12-10T00:00:00Z" }),
      alertItem("a-new", { publishedAt: "2026-12-12T00:00:00Z" }),
    ]);
    assert.deepEqual(ids(ordered), ["a-new", "a-old", "n-new", "n-old"]);
  });

  it("keeps the incoming order for equal or missing dates, and puts undated after dated", () => {
    const ordered = logic.orderAnnouncements([
      notice("u1"),
      notice("d", { publishedAt: "2026-12-01T00:00:00Z" }),
      notice("u2", { publishedAt: "not a date" }),
      notice("u3"),
    ]);
    assert.deepEqual(ids(ordered), ["d", "u1", "u2", "u3"]);
  });

  it("does not change the list it was given", () => {
    const input = [notice("b"), alertItem("a")];
    logic.orderAnnouncements(input);
    assert.deepEqual(ids(input), ["b", "a"]);
  });
});

describe("announcementQueue", () => {
  it("drops closed ids, other languages' entries and entries without any text; alerts lead", () => {
    const queue = logic.announcementQueue([
      notice("closed"),
      notice("only-zh", { languages: ["zh"] }),
      { id: "empty", level: "notice", title: {}, body: {} },
      notice("shown", { publishedAt: "2026-12-01T00:00:00Z" }),
      alertItem("first", { publishedAt: "2026-11-01T00:00:00Z" }),
    ], "en", new Set(["closed"]));
    assert.deepEqual(ids(queue), ["first", "shown"]);
  });

  it("brings an entry back when its language list matches after the interface language changes", () => {
    const list = [notice("only-zh", { languages: ["zh"] })];
    assert.deepEqual(ids(logic.announcementQueue(list, "en")), []);
    assert.deepEqual(ids(logic.announcementQueue(list, "zh")), ["only-zh"]);
  });
});

describe("chooseDisplayedAnnouncement", () => {
  it("shows nothing for an empty queue and the head when nothing was shown yet", () => {
    assert.equal(logic.chooseDisplayedAnnouncement([], null), null);
    assert.equal(logic.chooseDisplayedAnnouncement([], "gone"), null);
    const queue = [alertItem("a"), notice("n")];
    assert.equal(logic.chooseDisplayedAnnouncement(queue, null).id, "a");
  });

  it("one at a time: the displayed one stays when a newer notice sorts ahead of it", () => {
    const queue = [notice("newer"), notice("shown")];
    assert.equal(logic.chooseDisplayedAnnouncement(queue, "shown").id, "shown");
  });

  it("keeps a displayed alert when another alert arrives ahead of it", () => {
    const queue = [alertItem("newer"), alertItem("shown")];
    assert.equal(logic.chooseDisplayedAnnouncement(queue, "shown").id, "shown");
  });

  it("lets an alert take the place of a notice, and the notice returns after the alert closes", () => {
    const withAlert = [alertItem("a"), notice("n")];
    assert.equal(logic.chooseDisplayedAnnouncement(withAlert, "n").id, "a");
    const afterAlert = [notice("n")];
    assert.equal(logic.chooseDisplayedAnnouncement(afterAlert, "a").id, "n", "the closed alert's id no longer matches");
  });

  it("falls back to the head when the displayed one left the queue", () => {
    assert.equal(logic.chooseDisplayedAnnouncement([notice("next")], "closed").id, "next");
  });
});

describe("announcementMayShow", () => {
  it("waits for the first screen and for every other dialog", () => {
    assert.equal(logic.announcementMayShow({ firstScreenPending: false, overlayOpen: false }), true);
    assert.equal(logic.announcementMayShow({ firstScreenPending: true, overlayOpen: false }), false);
    assert.equal(logic.announcementMayShow({ firstScreenPending: false, overlayOpen: true }), false);
    assert.equal(logic.announcementMayShow({ firstScreenPending: true, overlayOpen: true }), false);
  });
});
