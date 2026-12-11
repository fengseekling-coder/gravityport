// The announcement service: reading the signed file, what the window is told,
// read state on disk, the link flow, the QA-only fixture and the IPC surface.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAnnouncementService, readQaAnnouncementsFixture } from "../desktop/announcement-service.mjs";
import { ANNOUNCEMENTS_SEEN_LIMIT, AnnouncementsRejectedError } from "../desktop/announcements.mjs";
import { registerAnnouncementIpc } from "../desktop/ipc/announcements.mjs";
import { UpdateFeedHttpError, UpdateFeedNetworkError, createConditionalCache } from "../desktop/update-conditional.mjs";
import { MOSA_ANNOUNCEMENTS_URL, MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL } from "../desktop/update-service.mjs";
import { makeFakeIpcMain } from "./helpers/fake-ipc-main.mjs";
import {
  announcementsDocument,
  fakeResponse,
  makeSigningKeys,
  sampleEntry,
  signedAnnouncementsText,
} from "./helpers/announcement-fixtures.mjs";
import { removeTestPath } from "./test-cleanup.mjs";

const keys = makeSigningKeys();
const NOW = Date.parse("2026-12-25T00:00:00.000Z");
const LINK_URL = "https://example.com/community?from=app";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "gp-announcements-"));
  t.after(() => removeTestPath(dir, { recursive: true, force: true }));
  return dir;
}

// A served file the test can swap: the fetch answers 200 with an ETag, or 304
// when the validator matches, like gp-edge does.
function servedFile(initialText) {
  const state = { text: initialText, etag: 1, status: 200, requests: [], failure: null };
  state.fetchImpl = async (url, init) => {
    state.requests.push({ url, headers: init.headers });
    if (state.failure) throw state.failure;
    if (state.status !== 200) return fakeResponse(state.status, "", state.retryAfter ? { "retry-after": state.retryAfter } : {});
    const etag = `"v${state.etag}"`;
    if (init.headers["if-none-match"] === etag) return fakeResponse(304, "", { etag });
    return fakeResponse(200, state.text, { etag });
  };
  state.publish = (text) => { state.text = text; state.etag += 1; };
  return state;
}

function makeService(t, { served, dir, overrides = {} } = {}) {
  const changes = [];
  const opened = [];
  const warnings = [];
  const service = createAnnouncementService({
    getCurrentVersion: () => "0.3.21",
    getDistribution: () => "production",
    platform: "darwin",
    getTrusts: () => [keys.trust],
    fetchImpl: served?.fetchImpl,
    conditional: createConditionalCache(),
    seenPath: join(dir, "announcements-seen.json"),
    now: () => NOW,
    openExternal: async (href) => { opened.push(href); },
    onChanged: (list) => changes.push(list),
    warn: (line) => warnings.push(line),
    ...overrides,
  });
  return { service, changes, opened, warnings };
}

const signed = (entries, extra) => signedAnnouncementsText(announcementsDocument(entries, extra), keys);

test("refresh reads the signed file, tells the window what is pending, and sends no identifier", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([
    sampleEntry({ id: "with-link", link: { url: LINK_URL, label: { zh: "加入", en: "Join" } } }),
    sampleEntry({ id: "future-version", minVersion: "0.4.0" }),
    sampleEntry({ id: "other-system", platforms: ["win32"] }),
    sampleEntry({ id: "expired", endsAt: "2026-12-24T00:00:00Z" }),
  ], { checkIntervalMinutes: 60 }));
  const { service, changes } = makeService(t, { served, dir });

  const result = await service.refresh();
  assert.deepEqual(result, { status: "ok", checkIntervalMinutes: 60 });
  assert.equal(served.requests[0].url, MOSA_ANNOUNCEMENTS_URL);
  assert.deepEqual(Object.keys(served.requests[0].headers).sort(), ["accept", "cache-control"]);

  const pending = await service.getPending();
  assert.deepEqual(pending.map((entry) => entry.id), ["with-link"]);
  assert.deepEqual(pending[0].link, { label: { zh: "加入", en: "Join" } });
  assert.doesNotMatch(JSON.stringify([pending, changes]), /example\.com/, "the address never leaves the main process");
  assert.equal(changes.length, 1, "the first read announces the list");
});

test("an unchanged file ends in a 304 and does not wake the window; a changed file does", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "first" })]));
  const { service, changes } = makeService(t, { served, dir });

  await service.refresh();
  await service.refresh();
  assert.equal(served.requests[1].headers["if-none-match"], "\"v1\"");
  assert.equal(changes.length, 1);

  served.publish(signed([sampleEntry({ id: "first" }), sampleEntry({ id: "second", level: "alert" })]));
  await service.refresh();
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1].map((entry) => entry.id), ["second", "first"], "the alert leads");

  // Taking an announcement down is a new file without it.
  served.publish(signed([]));
  await service.refresh();
  assert.deepEqual(changes[2], []);
});

test("development builds read the development address", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([]));
  const { service } = makeService(t, { served, dir, overrides: { getDistribution: () => "development" } });
  await service.refresh();
  assert.equal(served.requests[0].url, MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL);
});

test("404 means no announcements, not an error; the interval request goes with it", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry()], { checkIntervalMinutes: 120 }));
  const { service, changes } = makeService(t, { served, dir });
  assert.equal((await service.refresh()).checkIntervalMinutes, 120);
  assert.equal((await service.getPending()).length, 1);

  served.status = 404;
  const result = await service.refresh();
  assert.deepEqual(result, { status: "none", checkIntervalMinutes: null });
  assert.deepEqual(await service.getPending(), []);
  assert.deepEqual(changes.at(-1), []);

  // The cache forgot the old file: when it is published again it is read fresh.
  served.status = 200;
  assert.equal((await service.refresh()).status, "ok");
  assert.equal(served.requests.at(-1).headers["if-none-match"], undefined);
});

test("a file that cannot be read keeps the last accepted list and fails loudly to the scheduler", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "kept" })]));
  const { service, changes } = makeService(t, { served, dir });
  await service.refresh();

  served.publish(signed([sampleEntry({ id: "kept" })]).replace("Welcome", "Hacked"));
  await assert.rejects(service.refresh(), (error) => error instanceof AnnouncementsRejectedError && error.code === "bad-signature");

  served.publish(signedAnnouncementsText(announcementsDocument([sampleEntry({ id: "forged" })]), makeSigningKeys()));
  await assert.rejects(service.refresh(), { code: "bad-signature" });

  served.publish("not json");
  await assert.rejects(service.refresh(), { code: "not-json" });

  served.status = 503;
  served.retryAfter = "120";
  await assert.rejects(service.refresh(), (error) => error instanceof UpdateFeedHttpError && error.status === 503 && error.retryAfterMs === 120_000);

  served.status = 200;
  served.failure = new TypeError("fetch failed");
  await assert.rejects(service.refresh(), UpdateFeedNetworkError);

  assert.deepEqual((await service.getPending()).map((entry) => entry.id), ["kept"]);
  assert.equal(changes.length, 1, "none of the failures reached the window");
});

test("read state survives a restart; closing writes the id, quitting without closing writes nothing", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "one" }), sampleEntry({ id: "two" })]));
  const first = makeService(t, { served, dir });
  await first.service.refresh();

  assert.deepEqual(await first.service.dismiss("one", "dismissed"), { ok: true });
  assert.deepEqual((await first.service.getPending()).map((entry) => entry.id), ["two"]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "announcements-seen.json"), "utf8")), ["one"]);

  // Restart: "two" was never closed, so it is still pending.
  const second = makeService(t, { served, dir });
  await second.service.refresh();
  assert.deepEqual((await second.service.getPending()).map((entry) => entry.id), ["two"]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "announcements-seen.json"), "utf8")), ["one"]);
});

test("the dismissal itself does not broadcast, but a later change compares against the new state", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "one" }), sampleEntry({ id: "two" })]));
  const { service, changes } = makeService(t, { served, dir });
  await service.refresh();
  assert.equal(changes.length, 1);
  await service.dismiss("one", "dismissed");
  await service.refresh();
  assert.equal(changes.length, 1, "the window already knows about its own dismissal");
  served.publish(signed([sampleEntry({ id: "one" }), sampleEntry({ id: "two" }), sampleEntry({ id: "three" })]));
  await service.refresh();
  assert.deepEqual(changes[1].map((entry) => entry.id), ["two", "three"]);
});

test("the read list keeps the newest 200 ids and ignores a damaged file", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "fresh" })]));
  await writeFile(join(dir, "announcements-seen.json"), "{ this is not a list");
  const damaged = makeService(t, { served, dir });
  await damaged.service.refresh();
  assert.equal((await damaged.service.getPending()).length, 1);

  const ids = Array.from({ length: ANNOUNCEMENTS_SEEN_LIMIT + 20 }, (_, index) => `old-${index}`);
  await writeFile(join(dir, "announcements-seen.json"), JSON.stringify([...ids, 42, "Bad Id", null]));
  const { service } = makeService(t, { served, dir });
  await service.refresh();
  await service.dismiss("fresh", "dismissed");
  const saved = JSON.parse(await readFile(join(dir, "announcements-seen.json"), "utf8"));
  assert.equal(saved.length, ANNOUNCEMENTS_SEEN_LIMIT);
  assert.equal(saved.at(-1), "fresh");
  assert.equal(saved[0], "old-21");
});

test("a failed write still hides the entry for this session", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "one" })]));
  // The read-state path sits under a file, so it can never be created.
  await writeFile(join(dir, "blocker"), "x");
  const { service, warnings } = makeService(t, { served, dir, overrides: { seenPath: join(dir, "blocker", "announcements-seen.json") } });
  await service.refresh();
  assert.deepEqual(await service.dismiss("one", "dismissed"), { ok: true });
  assert.deepEqual(await service.getPending(), []);
  assert.match(warnings.join("\n"), /could not save announcement read state/);
});

test("a link choice opens the entry's own https address at once, then records the read", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([
    sampleEntry({ id: "with-link", link: { url: LINK_URL, label: { en: "Join" } } }),
    sampleEntry({ id: "no-link" }),
    sampleEntry({ id: "windows-only", platforms: ["win32"], link: { url: "https://example.com/win", label: { en: "Win" } } }),
  ]));
  const { service, opened } = makeService(t, { served, dir });
  await service.refresh();

  // The window supplies an id and an action; a third argument is not a thing.
  assert.deepEqual(await service.dismiss("with-link", "link", "https://evil.example/phish"), { ok: true });
  assert.deepEqual(opened, [LINK_URL]);
  assert.deepEqual((await service.getPending()).map((entry) => entry.id), ["no-link"]);

  // Nothing to open: refused, still pending, nothing opened, nothing written.
  assert.deepEqual(await service.dismiss("no-link", "link"), { ok: false });
  assert.deepEqual(await service.dismiss("windows-only", "link"), { ok: false });
  assert.deepEqual(await service.dismiss("not-in-the-file", "link"), { ok: false });
  assert.deepEqual(opened, [LINK_URL]);
  assert.deepEqual((await service.getPending()).map((entry) => entry.id), ["no-link"]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "announcements-seen.json"), "utf8")), ["with-link"]);
});

test("a link on a host outside the external-link allowlist opens without any confirmation", async (t) => {
  const dir = await tempDir(t);
  const community = "https://chat.example.org/join/gravityport-community?from=app";
  const served = servedFile(signed([sampleEntry({ id: "community", link: { url: community, label: { en: "Join" } } })]));
  // The only injected opener is the system browser; there is no dialog to call.
  const { service, opened } = makeService(t, { served, dir });
  await service.refresh();
  assert.deepEqual(await service.dismiss("community", "link"), { ok: true });
  assert.deepEqual(opened, [new URL(community).href]);
});

test("a link that fails to open is not recorded as read", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([
    sampleEntry({ id: "fails", link: { url: LINK_URL, label: { en: "Join" } } }),
    sampleEntry({ id: "throws", link: { url: LINK_URL, label: { en: "Join" } } }),
  ]));
  const { service, warnings } = makeService(t, {
    served, dir,
    overrides: { openExternal: async () => { throw new Error("shell failed"); } },
  });
  await service.refresh();
  for (const id of ["fails", "throws"]) {
    assert.deepEqual(await service.dismiss(id, "link"), { ok: false }, id);
  }
  assert.deepEqual((await service.getPending()).map((entry) => entry.id).sort(), ["fails", "throws"]);
  assert.match(warnings.join("\n"), /shell failed/);
  await assert.rejects(readFile(join(dir, "announcements-seen.json"), "utf8"), { code: "ENOENT" });
});

test("only https links ever reach the opener: other schemes and embedded credentials are dropped with the entry", async (t) => {
  const dir = await tempDir(t);
  const bad = {
    "plain-http": "http://example.com/join",
    "script": "javascript:alert(1)",
    "file": "file:///etc/hosts",
    "credentials": "https://user:secret@example.com/join",
  };
  const served = servedFile(signed([
    ...Object.entries(bad).map(([id, url]) => sampleEntry({ id, link: { url, label: { en: "Join" } } })),
    sampleEntry({ id: "good", link: { url: LINK_URL, label: { en: "Join" } } }),
  ]));
  const { service, opened } = makeService(t, { served, dir });
  await service.refresh();
  assert.deepEqual((await service.getPending()).map((entry) => entry.id), ["good"]);
  for (const id of Object.keys(bad)) assert.deepEqual(await service.dismiss(id, "link"), { ok: false }, id);
  assert.deepEqual(opened, []);
  assert.deepEqual(await service.dismiss("good", "link"), { ok: true });
  assert.deepEqual(opened, [LINK_URL]);
});

test("dismissal arguments are validated: only a well-formed id and a known action write anything", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "one" })]));
  const { service } = makeService(t, { served, dir });
  await service.refresh();
  for (const [id, action] of [["../escape", "dismissed"], ["One", "dismissed"], ["", "dismissed"], [7, "dismissed"], [null, "link"], ["one", "open"], ["one", undefined], ["one", "LINK"]]) {
    assert.deepEqual(await service.dismiss(id, action), { ok: false }, JSON.stringify([id, action]));
  }
  assert.equal((await service.getPending()).length, 1);
  await assert.rejects(readFile(join(dir, "announcements-seen.json"), "utf8"), { code: "ENOENT" });
  // A well-formed id the file no longer carries is simply recorded: the window may still be showing it.
  assert.deepEqual(await service.dismiss("gone-from-the-file", "dismissed"), { ok: true });
});

// --- QA fixture -------------------------------------------------------------------

test("the fixture variable is honoured only in a QA run, and only as an absolute path", async (t) => {
  const dir = await tempDir(t);
  const fixturePath = join(dir, "fixture.json");
  await writeFile(fixturePath, JSON.stringify(announcementsDocument([sampleEntry({ id: "fixture-entry" })])));
  const env = { MOSA_QA_ANNOUNCEMENTS_FIXTURE: fixturePath };

  const reads = [];
  const spy = (path, encoding) => { reads.push(path); return readFileSync(path, encoding); };
  assert.equal(readQaAnnouncementsFixture({ env, qaRun: false, readFile: spy }), null);
  assert.equal(readQaAnnouncementsFixture({ env, qaRun: undefined, readFile: spy }), null);
  assert.deepEqual(reads, [], "a normal run never even opens the file");

  const text = readQaAnnouncementsFixture({ env, qaRun: true, readFile: spy });
  assert.deepEqual(reads, [fixturePath]);
  assert.equal(JSON.parse(text).announcements[0].id, "fixture-entry");

  const warnings = [];
  assert.equal(readQaAnnouncementsFixture({ env: { MOSA_QA_ANNOUNCEMENTS_FIXTURE: "relative/fixture.json" }, qaRun: true, warn: (line) => warnings.push(line) }), null);
  assert.equal(readQaAnnouncementsFixture({ env: { MOSA_QA_ANNOUNCEMENTS_FIXTURE: join(dir, "missing.json") }, qaRun: true, warn: (line) => warnings.push(line) }), null);
  assert.equal(readQaAnnouncementsFixture({ env: {}, qaRun: true }), null);
  assert.equal(warnings.length, 2);
});

test("a fixture is unsigned, goes through the same parsing, filters and read state, and never touches the network", async (t) => {
  const dir = await tempDir(t);
  let fetches = 0;
  const { service } = makeService(t, {
    served: { fetchImpl: async () => { fetches += 1; throw new Error("no network in a fixture run"); } },
    dir,
  });
  const parsed = service.useFixture(JSON.stringify(announcementsDocument([
    sampleEntry({ id: "shown", level: "alert", link: { url: LINK_URL, label: { en: "Join" } } }),
    sampleEntry({ id: "future-version", minVersion: "9.0.0" }),
    sampleEntry({ id: "Bad Id" }),
  ])));
  assert.equal(parsed.dropped.length, 1);
  assert.deepEqual((await service.getPending()).map((entry) => entry.id), ["shown"]);

  assert.deepEqual(await service.refresh(), { status: "ok", checkIntervalMinutes: null });
  assert.equal(fetches, 0);

  assert.deepEqual(await service.dismiss("shown", "link"), { ok: true });
  assert.deepEqual(await service.getPending(), []);

  // The fixture is read like any file: a wrong schema is refused.
  const other = makeService(t, { served: { fetchImpl: async () => { throw new Error("unused"); } }, dir });
  assert.throws(() => other.service.useFixture(JSON.stringify({ ...announcementsDocument(), schema: "other" })), { code: "bad-schema" });
});

test("a signed file still has to verify, while the fixture path is the only unsigned one", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(JSON.stringify(announcementsDocument([sampleEntry()])));
  const { service } = makeService(t, { served, dir });
  await assert.rejects(service.refresh(), { code: "bad-signature" });
});

test("main reads the fixture only when the run is a QA run", () => {
  const main = readFileSync(new URL("../desktop/main.mjs", import.meta.url), "utf8");
  assert.match(main, /readQaAnnouncementsFixture\(\{[^}]*qaRun: Boolean\(isolationContext\.qaRun\)/);
  assert.match(main, /announcementGatesPass: \(\) => announcementGatesPass\(\{[^}]*qaRun: Boolean\(isolationContext\.qaRun\)/);
});

// --- IPC ---------------------------------------------------------------------------

test("the announcement channels answer only the trusted window and pass arguments to the service", async () => {
  const calls = [];
  const announcementService = {
    getPending: async () => { calls.push(["getPending"]); return [{ id: "x" }]; },
    dismiss: async (id, action) => { calls.push(["dismiss", id, action]); return { ok: true }; },
  };
  const ipc = makeFakeIpcMain();
  registerAnnouncementIpc({ ipcMain: ipc, trustedRendererEvent: (event) => event?.trusted === true, announcementService });
  assert.deepEqual(ipc.channels().sort(), ["announcements:dismiss", "announcements:get-pending"]);

  const pending = ipc.handlers.get("announcements:get-pending");
  const dismiss = ipc.handlers.get("announcements:dismiss");
  assert.deepEqual(await pending({ trusted: false }), []);
  assert.deepEqual(await dismiss({ trusted: false }, "x", "dismissed"), { ok: false });
  assert.deepEqual(calls, []);
  assert.deepEqual(await pending({ trusted: true }), [{ id: "x" }]);
  assert.deepEqual(await dismiss({ trusted: true }, "x", "link"), { ok: true });
  assert.deepEqual(calls, [["getPending"], ["dismiss", "x", "link"]]);
});

test("entries the App drops are reported once per distinct file, not on every re-read", async (t) => {
  const dir = await tempDir(t);
  const served = servedFile(signed([sampleEntry({ id: "good" }), sampleEntry({ id: "Bad Id" })]));
  const { service, warnings } = makeService(t, { served, dir });
  await service.refresh();
  await service.refresh();
  await service.refresh();
  assert.equal(warnings.filter((line) => /ignored/.test(line)).length, 1);
  served.publish(signed([sampleEntry({ id: "good" }), sampleEntry({ id: "Other Bad" })]));
  await service.refresh();
  assert.equal(warnings.filter((line) => /ignored/.test(line)).length, 2);
});
