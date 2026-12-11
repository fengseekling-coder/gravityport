// Remote announcements: the parser (whole-file refusals, per-entry drops),
// the filters, ordering, the interval limits and the read-state list.
import assert from "node:assert/strict";
import test from "node:test";

import {
  ANNOUNCEMENTS_MAX_BYTES,
  ANNOUNCEMENTS_SCHEMA,
  ANNOUNCEMENTS_SEEN_LIMIT,
  AnnouncementsRejectedError,
  announcementForRenderer,
  clampCheckIntervalMinutes,
  parseAnnouncementsDocument,
  parseAnnouncementsText,
  rememberAnnouncementId,
  selectPendingAnnouncements,
} from "../desktop/announcements.mjs";
import { checkForMosaUpdate } from "../desktop/update-service.mjs";
import { signReleaseManifest } from "../lib/release-manifest-signature.mjs";
import {
  announcementsDocument,
  fakeResponse,
  makeSigningKeys,
  sampleEntry,
  signedAnnouncementsText,
} from "./helpers/announcement-fixtures.mjs";

const keys = makeSigningKeys();
const trusts = [keys.trust];

function parseEntries(entries, extra = {}) {
  return parseAnnouncementsDocument(announcementsDocument(entries, extra));
}

function dropReason(entry) {
  const result = parseEntries([entry]);
  assert.equal(result.announcements.length, 0, `expected the entry to be dropped: ${JSON.stringify(entry)}`);
  return result.dropped[0].reason;
}

test("a signed file parses; every optional field may be absent", () => {
  const result = parseAnnouncementsText(signedAnnouncementsText(announcementsDocument(), keys), { trusts });
  assert.equal(result.announcements.length, 1);
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.warnings, []);
  const [entry] = result.announcements;
  assert.equal(entry.id, "2026-12-20-community");
  assert.equal(entry.minVersion, undefined);
  assert.equal(entry.platforms, undefined);
  assert.equal(entry.languages, undefined);
  assert.equal(entry.startsAt, undefined);
  assert.equal(entry.link, undefined);
  assert.equal(entry.publishedAt, "2026-12-20T18:00:00.000Z", "falls back to the file publication time");
});

test("a whole file is refused: tampered or wrongly signed, wrong schema, too large, not an object, not JSON", () => {
  const good = signedAnnouncementsText(announcementsDocument(), keys);
  const expectRejected = (text, code, options = { trusts }) => {
    assert.throws(() => parseAnnouncementsText(text, options), (error) => {
      assert.ok(error instanceof AnnouncementsRejectedError, String(error));
      assert.equal(error.code, code);
      return true;
    });
  };

  // Signature: tampered body, another key, no signature, no trusted key at all.
  expectRejected(good.replace("Welcome to the community.", "Send your password."), "bad-signature");
  const otherKeys = makeSigningKeys();
  expectRejected(signedAnnouncementsText(announcementsDocument(), otherKeys), "bad-signature");
  expectRejected(JSON.stringify(announcementsDocument()), "bad-signature");
  expectRejected(good, "bad-signature", { trusts: [] });

  // Schema: signed with the right key, but not the announcements schema.
  expectRejected(signedAnnouncementsText({ ...announcementsDocument(), schema: "gravityport.announcements.v2" }, keys), "bad-schema");
  const { schema, ...withoutSchema } = announcementsDocument();
  assert.equal(schema, ANNOUNCEMENTS_SCHEMA);
  expectRejected(signedAnnouncementsText(withoutSchema, keys), "bad-schema");

  // Size is counted in bytes, before parsing.
  const filler = "界".repeat(Math.ceil(ANNOUNCEMENTS_MAX_BYTES / 3) + 1);
  expectRejected(JSON.stringify({ ...announcementsDocument(), padding: filler }), "too-large");
  expectRejected("x".repeat(ANNOUNCEMENTS_MAX_BYTES + 1), "too-large");

  // Not an object, not JSON.
  expectRejected("[]", "not-an-object");
  expectRejected("null", "not-an-object");
  expectRejected("\"text\"", "not-an-object");
  expectRejected("{broken", "not-json");
});

test("a signed update manifest is not announcements, and signed announcements are not a manifest", async () => {
  const manifestLike = {
    version: "0.3.99",
    publishedAt: "2026-12-20T18:00:00.000Z",
    notes: { zh: "x", en: "x" },
    announcements: [sampleEntry()],
  };
  // Right key, wrong document kind.
  const signedManifest = JSON.stringify(signReleaseManifest(manifestLike, { privateKey: keys.privateKey }));
  assert.throws(() => parseAnnouncementsText(signedManifest, { trusts }), { code: "bad-schema" });

  // The reverse: announcements fed to the manifest reader are not a release.
  const signedAnnouncements = signedAnnouncementsText(announcementsDocument(), keys);
  await assert.rejects(
    checkForMosaUpdate({
      currentVersion: "0.3.20",
      releaseManifestTrust: keys.trust,
      fetchImpl: async () => fakeResponse(200, signedAnnouncements),
    }),
    /Invalid update manifest version/,
  );
});

test("entries are dropped one by one for every invalid field, the rest stand", () => {
  assert.equal(dropReason(sampleEntry({ id: "Bad_ID" })), "bad-id");
  assert.equal(dropReason(sampleEntry({ id: "-leading-dash" })), "bad-id");
  assert.equal(dropReason(sampleEntry({ id: "a".repeat(65) })), "bad-id");
  assert.equal(dropReason(sampleEntry({ id: 7 })), "bad-id");
  assert.equal(dropReason(sampleEntry({ level: "critical" })), "bad-level");
  assert.equal(dropReason(sampleEntry({ level: undefined })), "bad-level");

  assert.equal(dropReason(sampleEntry({ title: {} })), "no-title");
  assert.equal(dropReason(sampleEntry({ title: { zh: "  ", en: "" } })), "no-title");
  assert.equal(dropReason(sampleEntry({ title: undefined })), "no-title");
  assert.equal(dropReason(sampleEntry({ title: "plain string" })), "no-title");
  assert.equal(dropReason(sampleEntry({ title: { zh: 5 } })), "no-title");
  assert.equal(dropReason(sampleEntry({ title: { fr: "Bonjour" } })), "no-title");
  assert.equal(dropReason(sampleEntry({ body: {} })), "no-body");
  assert.equal(dropReason(sampleEntry({ body: undefined })), "no-body");

  assert.equal(dropReason(sampleEntry({ title: { zh: "字".repeat(81) } })), "title-too-long");
  assert.equal(dropReason(sampleEntry({ title: { zh: "ok", en: "e".repeat(81) } })), "title-too-long");
  assert.equal(dropReason(sampleEntry({ body: { en: "b".repeat(601) } })), "body-too-long");

  assert.equal(dropReason(sampleEntry({ link: { url: "http://example.com/a", label: { en: "Open" } } })), "bad-link");
  assert.equal(dropReason(sampleEntry({ link: { url: "javascript:alert(1)", label: { en: "Open" } } })), "bad-link");
  assert.equal(dropReason(sampleEntry({ link: { url: "https://user:pw@example.com/", label: { en: "Open" } } })), "bad-link");
  assert.equal(dropReason(sampleEntry({ link: { url: "not a url", label: { en: "Open" } } })), "bad-link");
  assert.equal(dropReason(sampleEntry({ link: { url: "https://example.com/", label: {} } })), "bad-link");
  assert.equal(dropReason(sampleEntry({ link: "https://example.com/" })), "bad-link");

  assert.equal(dropReason(sampleEntry({ startsAt: "tomorrow" })), "bad-time");
  assert.equal(dropReason(sampleEntry({ endsAt: "2027-01-20" })), "bad-time");
  assert.equal(dropReason(sampleEntry({ startsAt: 1766253600000 })), "bad-time");
  assert.equal(dropReason(sampleEntry({ publishedAt: "yesterday" })), "bad-time");
  assert.equal(dropReason(sampleEntry({ publishedAt: "2026-12-20" })), "bad-time");
  assert.equal(dropReason(sampleEntry({ publishedAt: 1766253600000 })), "bad-time");
  assert.equal(dropReason(sampleEntry({ publishedAt: "" })), "bad-time");
  assert.equal(dropReason(sampleEntry({ minVersion: "0.3" })), "bad-version");
  assert.equal(dropReason(sampleEntry({ maxVersion: "latest" })), "bad-version");
  assert.equal(dropReason(sampleEntry({ minVersion: 3 })), "bad-version");
  assert.equal(dropReason(sampleEntry({ platforms: "darwin" })), "bad-platforms");
  assert.equal(dropReason(sampleEntry({ languages: [1] })), "bad-languages");

  assert.equal(parseEntries(["a string", null, 7, []]).dropped.map((item) => item.reason).join(), "not-an-object,not-an-object,not-an-object,not-an-object");

  // One bad entry does not take the good ones with it.
  const mixed = parseEntries([sampleEntry({ id: "good-1" }), sampleEntry({ id: "Bad ID" }), sampleEntry({ id: "good-2" })]);
  assert.deepEqual(mixed.announcements.map((entry) => entry.id), ["good-1", "good-2"]);
  assert.deepEqual(mixed.dropped.map((item) => [item.index, item.reason]), [[1, "bad-id"]]);
});

test("limits are counted in characters and at most the first 20 entries are read", () => {
  assert.equal(parseEntries([sampleEntry({ title: { zh: "字".repeat(80) } })]).announcements.length, 1);
  assert.equal(parseEntries([sampleEntry({ title: { en: "😀".repeat(80) } })]).announcements.length, 1, "an emoji is one character");
  assert.equal(parseEntries([sampleEntry({ body: { zh: "字".repeat(600) } })]).announcements.length, 1);

  const many = Array.from({ length: 25 }, (_, index) => sampleEntry({ id: `entry-${index}` }));
  const result = parseEntries(many);
  assert.equal(result.announcements.length, 20);
  assert.equal(result.announcements.at(-1).id, "entry-19");
  assert.deepEqual(result.dropped.map((item) => item.reason), Array(5).fill("over-limit"));

  const duplicate = parseEntries([sampleEntry({ id: "same" }), sampleEntry({ id: "same", level: "alert" })]);
  assert.equal(duplicate.announcements.length, 1);
  assert.equal(duplicate.announcements[0].level, "notice", "the first one wins");
  assert.equal(duplicate.dropped[0].reason, "duplicate-id");
});

test("text is cleaned for plain display: controls removed, line breaks normalized, an unknown language ignored", () => {
  const [entry] = parseEntries([sampleEntry({
    title: { zh: " 标题\u0007 ", en: "Title", fr: "Titre" },
    body: { en: "Line one\r\nLine two\u0000\tTabbed" },
  })]).announcements;
  assert.deepEqual(entry.title, { zh: "标题", en: "Title" });
  assert.equal(entry.body.en, "Line one\nLine two\tTabbed");
  assert.equal(entry.body.zh, undefined);

  // Markup is data: it is carried as text, never interpreted here.
  const [html] = parseEntries([sampleEntry({ body: { en: "<img src=x onerror=alert(1)>" } })]).announcements;
  assert.equal(html.body.en, "<img src=x onerror=alert(1)>");
});

test("link, version and window fields are read as written", () => {
  const [entry] = parseEntries([sampleEntry({
    link: { url: "https://example.com/community?from=app", label: { zh: "加入", en: "Join" } },
    minVersion: "v0.3.21",
    maxVersion: "0.3.22",
    platforms: ["darwin", "win32"],
    languages: ["zh"],
    startsAt: "2026-12-20T18:00:00.000Z",
    endsAt: "2027-01-20T00:00:00+08:00",
  })]).announcements;
  assert.equal(entry.link.url, "https://example.com/community?from=app");
  assert.deepEqual(entry.link.label, { zh: "加入", en: "Join" });
  assert.equal(entry.minVersion, "v0.3.21");
  assert.deepEqual(entry.platforms, ["darwin", "win32"]);
  assert.deepEqual(entry.languages, ["zh"]);
});

test("suspicious but readable fields keep the entry and raise a warning for the publisher", () => {
  const result = parseEntries([sampleEntry({ platforms: ["windows"], languages: [], startsAt: "2027-02-01T00:00:00Z", endsAt: "2027-01-01T00:00:00Z", minVersion: "0.4.0", maxVersion: "0.3.0" })]);
  assert.equal(result.announcements.length, 1);
  assert.equal(result.warnings.length, 4);
  assert.deepEqual(parseEntries([sampleEntry()], { publishedAt: "yesterday" }).warnings, ["publishedAt is missing or not a valid time"]);
  assert.deepEqual(parseEntries([sampleEntry()], { announcements: "nope" }).announcements, []);
});

test("check interval is limited to 15-360 minutes; anything else is no request", () => {
  assert.equal(clampCheckIntervalMinutes(15), 15);
  assert.equal(clampCheckIntervalMinutes(60), 60);
  assert.equal(clampCheckIntervalMinutes(360), 360);
  assert.equal(clampCheckIntervalMinutes(5), 15, "never faster than the default");
  assert.equal(clampCheckIntervalMinutes(0), 15);
  assert.equal(clampCheckIntervalMinutes(-30), 15);
  assert.equal(clampCheckIntervalMinutes(1000), 360);
  assert.equal(clampCheckIntervalMinutes(Infinity), null);
  assert.equal(clampCheckIntervalMinutes(Number.NaN), null);
  assert.equal(clampCheckIntervalMinutes("60"), null);
  assert.equal(clampCheckIntervalMinutes(null), null);
  assert.equal(clampCheckIntervalMinutes(undefined), null);
  assert.equal(parseEntries([], { checkIntervalMinutes: 90 }).checkIntervalMinutes, 90);
  assert.equal(parseEntries([], { checkIntervalMinutes: "soon" }).checkIntervalMinutes, null);
  assert.equal(parseEntries([], {}).checkIntervalMinutes, null);
});

const NOW = Date.parse("2026-12-25T00:00:00.000Z");
const context = { version: "0.3.21", platform: "darwin", now: NOW, seenIds: [] };

function pendingIds(entries, overrides = {}) {
  const parsed = parseEntries(entries).announcements;
  return selectPendingAnnouncements(parsed, { ...context, ...overrides }).map((entry) => entry.id);
}

test("version limits are closed ranges, and an entry without limits shows on every version", () => {
  const entries = [
    sampleEntry({ id: "unlimited" }),
    sampleEntry({ id: "from-21", minVersion: "0.3.21" }),
    sampleEntry({ id: "to-21", maxVersion: "0.3.21" }),
    sampleEntry({ id: "only-22", minVersion: "0.3.22", maxVersion: "0.3.22" }),
    sampleEntry({ id: "between", minVersion: "0.3.20", maxVersion: "0.3.22" }),
  ];
  assert.deepEqual(pendingIds(entries, { version: "0.3.21" }).sort(), ["between", "from-21", "to-21", "unlimited"]);
  assert.deepEqual(pendingIds(entries, { version: "0.3.20" }).sort(), ["between", "to-21", "unlimited"]);
  assert.deepEqual(pendingIds(entries, { version: "0.3.22" }).sort(), ["between", "from-21", "only-22", "unlimited"]);
  assert.deepEqual(pendingIds(entries, { version: "0.3.23" }).sort(), ["from-21", "unlimited"]);
  assert.deepEqual(pendingIds(entries, { version: "not-a-version" }), ["unlimited"], "an unreadable version cannot satisfy a limit");
});

test("operating system, time window and read state filter the list", () => {
  const entries = [
    sampleEntry({ id: "everywhere" }),
    sampleEntry({ id: "mac-only", platforms: ["darwin"] }),
    sampleEntry({ id: "windows-only", platforms: ["win32"] }),
    sampleEntry({ id: "not-yet", startsAt: "2026-12-26T00:00:00Z" }),
    sampleEntry({ id: "started", startsAt: "2026-12-25T00:00:00Z" }),
    sampleEntry({ id: "ended", endsAt: "2026-12-25T00:00:00Z" }),
    sampleEntry({ id: "ending", endsAt: "2026-12-25T00:00:01Z" }),
  ];
  assert.deepEqual(pendingIds(entries).sort(), ["ending", "everywhere", "mac-only", "started"]);
  assert.deepEqual(pendingIds(entries, { platform: "win32" }).sort(), ["ending", "everywhere", "started", "windows-only"]);
  assert.deepEqual(pendingIds(entries, { now: Date.parse("2026-12-26T00:00:00Z") }).sort(), ["everywhere", "mac-only", "not-yet", "started"]);
  assert.deepEqual(pendingIds(entries, { seenIds: ["everywhere", "started", "unrelated"] }).sort(), ["ending", "mac-only"]);
});

test("alerts come first, then newest first, then file order", () => {
  const entries = [
    sampleEntry({ id: "old-notice", startsAt: "2026-12-01T00:00:00Z" }),
    sampleEntry({ id: "new-notice", startsAt: "2026-12-21T00:00:00Z" }),
    sampleEntry({ id: "old-alert", level: "alert", startsAt: "2026-12-02T00:00:00Z" }),
    sampleEntry({ id: "new-alert", level: "alert", startsAt: "2026-12-21T00:00:00Z" }),
    sampleEntry({ id: "undated-1" }),
    sampleEntry({ id: "undated-2" }),
  ];
  // The undated entries take the file time (2026-12-20T18:00), between the two dated notices.
  assert.deepEqual(pendingIds(entries), ["new-alert", "old-alert", "new-notice", "undated-1", "undated-2", "old-notice"]);
});

test("the ordering time is the entry's publishedAt, else its startsAt, else the file's publishedAt", () => {
  const fileTime = "2026-12-20T18:00:00.000Z";
  const parsed = parseEntries([
    sampleEntry({ id: "own", publishedAt: "2026-12-05T08:00:00Z", startsAt: "2026-12-10T00:00:00Z" }),
    sampleEntry({ id: "start-only", startsAt: "2026-12-10T00:00:00Z" }),
    sampleEntry({ id: "own-only", publishedAt: "2026-12-07T09:30:00+08:00" }),
    sampleEntry({ id: "neither" }),
  ]);
  assert.deepEqual(parsed.dropped, []);
  assert.deepEqual(
    Object.fromEntries(parsed.announcements.map((entry) => [entry.id, entry.publishedAt])),
    { own: "2026-12-05T08:00:00Z", "start-only": "2026-12-10T00:00:00Z", "own-only": "2026-12-07T09:30:00+08:00", neither: fileTime },
  );
  // The window gets exactly that key.
  assert.deepEqual(parsed.announcements.map((entry) => announcementForRenderer(entry).publishedAt), [
    "2026-12-05T08:00:00Z", "2026-12-10T00:00:00Z", "2026-12-07T09:30:00+08:00", fileTime,
  ]);
  // A file without a valid publishedAt leaves an entry with neither field unplaced, and it sorts last.
  const noFileTime = parseAnnouncementsDocument({ ...announcementsDocument([sampleEntry({ id: "unplaced" }), sampleEntry({ id: "own", publishedAt: "2026-12-05T08:00:00Z" })]), publishedAt: "soon" });
  assert.equal(noFileTime.announcements[0].publishedAt, null);
  assert.deepEqual(selectPendingAnnouncements(noFileTime.announcements, context).map((entry) => entry.id), ["own", "unplaced"]);
});

test("each entry's own publishedAt orders the list, whatever the other times say", () => {
  // The same file time and start for everyone: only the entries' own times differ.
  const entries = [
    sampleEntry({ id: "morning", publishedAt: "2026-12-11T08:00:00Z", startsAt: "2026-12-01T00:00:00Z" }),
    sampleEntry({ id: "afternoon", publishedAt: "2026-12-11T13:00:00Z", startsAt: "2026-12-01T00:00:00Z" }),
    sampleEntry({ id: "alert-old", level: "alert", publishedAt: "2026-12-10T08:00:00Z" }),
    sampleEntry({ id: "alert-new", level: "alert", publishedAt: "2026-12-11T01:00:00Z" }),
    sampleEntry({ id: "only-start", startsAt: "2026-12-11T10:00:00Z" }),
  ];
  assert.deepEqual(pendingIds(entries), ["alert-new", "alert-old", "afternoon", "only-start", "morning"]);
});

test("the window sees no link address, only that a link exists and what its button says", () => {
  const [entry] = parseEntries([sampleEntry({
    link: { url: "https://example.com/secret-path", label: { zh: "查看", en: "View" } },
    languages: ["en"],
    platforms: ["darwin"],
    minVersion: "0.3.0",
    endsAt: "2027-01-01T00:00:00Z",
  })]).announcements;
  const view = announcementForRenderer(entry);
  assert.deepEqual(view, {
    id: "2026-12-20-community",
    level: "notice",
    title: { zh: "社区开放", en: "Community is open" },
    body: { zh: "欢迎加入社区。", en: "Welcome to the community." },
    link: { label: { zh: "查看", en: "View" } },
    languages: ["en"],
    publishedAt: "2026-12-20T18:00:00.000Z",
  });
  assert.doesNotMatch(JSON.stringify(view), /example\.com|secret-path|minVersion|platforms|endsAt/);
  assert.equal("link" in announcementForRenderer(parseEntries([sampleEntry()]).announcements[0]), false);
});

test("the read list keeps the newest 200 ids and moves a re-read id to the end", () => {
  let ids = [];
  for (let index = 0; index < ANNOUNCEMENTS_SEEN_LIMIT + 25; index += 1) ids = rememberAnnouncementId(ids, `id-${index}`);
  assert.equal(ids.length, ANNOUNCEMENTS_SEEN_LIMIT);
  assert.equal(ids[0], "id-25");
  assert.equal(ids.at(-1), `id-${ANNOUNCEMENTS_SEEN_LIMIT + 24}`);
  const again = rememberAnnouncementId(ids, "id-100");
  assert.equal(again.length, ANNOUNCEMENTS_SEEN_LIMIT);
  assert.equal(again.at(-1), "id-100");
  assert.equal(again.filter((id) => id === "id-100").length, 1);
});
