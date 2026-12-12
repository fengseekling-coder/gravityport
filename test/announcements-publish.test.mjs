// The announcements publisher: draft checks, signing with a throwaway key,
// the repository boundary, the upload-and-read-back sequence (with fakes for
// R2 and the public read) and the command line in --dry-run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseAnnouncementsText } from "../desktop/announcements.mjs";
import {
  announcementsTarget,
  assertOutsideRepository,
  prepareAnnouncementsFile,
  publishAnnouncementsFile,
  readLiveAnnouncementTimes,
} from "../scripts/announcements/publish.mjs";
import { assertDevChannelKey, selectDevChannelRetention } from "../scripts/dev-channel/channel.mjs";
import {
  announcementsDocument,
  fakeResponse,
  makeSigningKeys,
  sampleEntry,
  signedAnnouncementsText,
} from "./helpers/announcement-fixtures.mjs";
import { removeTestPath } from "./test-cleanup.mjs";

const root = resolve(import.meta.dirname, "..");
const script = join(root, "scripts", "announcements", "publish.mjs");
const keys = makeSigningKeys();
const NOW = new Date("2026-12-20T18:00:00.000Z");

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "gp-announce-publish-"));
  t.after(() => removeTestPath(dir, { recursive: true, force: true }));
  return dir;
}

const prepare = (document, overrides = {}) => prepareAnnouncementsFile({
  draftText: JSON.stringify(document),
  privateKeyPem: keys.privatePem,
  primaryTrust: keys.trust,
  now: NOW,
  ...overrides,
});

test("channels map to the addresses and R2 keys the App reads", () => {
  assert.deepEqual(announcementsTarget("release"), {
    channel: "release",
    url: "https://gravityport.azhuilab.com/releases/gravityport/announcements.json",
    key: "releases/gravityport/announcements.json",
  });
  assert.equal(announcementsTarget("development").key, "releases/gravityport-dev/announcements.json");
  assert.throws(() => announcementsTarget("preview"), /--channel must be release or development/);
  assert.throws(() => announcementsTarget(undefined), /--channel/);
});

test("a draft becomes a signed file the App's own parser accepts, with publishedAt and schema filled in", () => {
  const { schema, publishedAt, ...rest } = announcementsDocument([sampleEntry({ id: "first" }), sampleEntry({ id: "second", level: "alert" })], { checkIntervalMinutes: 30 });
  assert.ok(schema && publishedAt);
  const prepared = prepare(rest);
  const reread = parseAnnouncementsText(prepared.text, { trusts: [keys.trust] });
  assert.deepEqual(reread.announcements.map((entry) => entry.id), ["first", "second"]);
  assert.equal(reread.publishedAt, NOW.toISOString());
  assert.equal(reread.checkIntervalMinutes, 30);
  assert.deepEqual(reread.dropped, []);
  assert.ok(prepared.text.endsWith("\n"));
  // A stale signature in the draft is replaced, not kept.
  const again = prepare({ ...announcementsDocument(), signature: { algorithm: "ed25519", keyId: "0".repeat(64), value: "x".repeat(86) } });
  assert.equal(JSON.parse(again.text).signature.keyId, keys.trust.keyId);
  parseAnnouncementsText(again.text, { trusts: [keys.trust] });
  // A draft's own publishedAt is kept.
  assert.equal(JSON.parse(prepare(announcementsDocument()).text).publishedAt, "2026-12-20T18:00:00.000Z");
});

test("an entry without a publishedAt keeps the time it has in the live file, a new id is dated now, a time the draft wrote stays", () => {
  const liveTimes = new Map([
    ["kept", "2026-12-01T09:00:00.000Z"],
    ["also-live", "2026-12-02T10:00:00.000Z"],
  ]);
  const draft = {
    announcements: [
      sampleEntry({ id: "kept" }),
      sampleEntry({ id: "brand-new" }),
      sampleEntry({ id: "also-live", publishedAt: "2026-12-15T00:00:00Z" }),
      sampleEntry({ id: "scheduled", startsAt: "2027-01-05T00:00:00Z" }),
    ],
  };
  const prepared = prepare(draft, { liveTimes });
  const times = Object.fromEntries(JSON.parse(prepared.text).announcements.map((entry) => [entry.id, entry.publishedAt]));
  assert.deepEqual(times, {
    kept: "2026-12-01T09:00:00.000Z",
    "brand-new": NOW.toISOString(),
    "also-live": "2026-12-15T00:00:00Z",
    scheduled: NOW.toISOString(),
  }, "the entry's own time outranks its start and the live one");
  assert.deepEqual(prepared.keptIds, ["kept"]);
  assert.deepEqual(prepared.newIds, ["brand-new", "scheduled"]);
  // What the App sees is exactly that time.
  const reread = parseAnnouncementsText(prepared.text, { trusts: [keys.trust] });
  assert.deepEqual(reread.announcements.map((entry) => entry.publishedAt), ["2026-12-01T09:00:00.000Z", NOW.toISOString(), "2026-12-15T00:00:00Z", NOW.toISOString()]);
  // Nothing is changed in the draft's own object, and with no live file every entry is dated now.
  const fresh = prepare(draft);
  assert.deepEqual(JSON.parse(fresh.text).announcements.map((entry) => entry.publishedAt), [NOW.toISOString(), NOW.toISOString(), "2026-12-15T00:00:00Z", NOW.toISOString()]);
  assert.equal(draft.announcements[0].publishedAt, undefined);
  // The current time, not the file-level publishedAt the draft may carry.
  const withFileTime = prepare({ publishedAt: "2026-12-01T00:00:00.000Z", announcements: [sampleEntry({ id: "brand-new" })] });
  assert.equal(JSON.parse(withFileTime.text).publishedAt, "2026-12-01T00:00:00.000Z");
  assert.equal(JSON.parse(withFileTime.text).announcements[0].publishedAt, NOW.toISOString());
});

test("a time the draft wrote that is not a valid time is refused, never replaced by the live one", () => {
  assert.throws(
    () => prepare({ announcements: [sampleEntry({ id: "kept", publishedAt: "yesterday" })] }, { liveTimes: new Map([["kept", "2026-12-01T09:00:00.000Z"]]) }),
    /kept: bad-time/,
  );
});

test("publishing the same announcements again later does not make the old ones look new", () => {
  const draft = { announcements: [sampleEntry({ id: "old-one" }), sampleEntry({ id: "second" })] };
  const first = prepare(draft, { now: new Date("2026-12-20T18:00:00.000Z") });
  const liveTimes = new Map(parseAnnouncementsText(first.text, { trusts: [keys.trust] }).announcements.map((entry) => [entry.id, entry.publishedAt]));
  const later = prepare({ announcements: [sampleEntry({ id: "newer" }), ...draft.announcements] }, { liveTimes, now: new Date("2026-12-27T08:00:00.000Z") });
  const times = Object.fromEntries(JSON.parse(later.text).announcements.map((entry) => [entry.id, entry.publishedAt]));
  assert.deepEqual(times, {
    newer: "2026-12-27T08:00:00.000Z",
    "old-one": "2026-12-20T18:00:00.000Z",
    second: "2026-12-20T18:00:00.000Z",
  });
});

// --- reading the file now live ------------------------------------------------------

const liveTarget = announcementsTarget("release");
const liveText = signedAnnouncementsText(announcementsDocument([
  sampleEntry({ id: "live-a", publishedAt: "2026-12-03T08:00:00Z" }),
  sampleEntry({ id: "live-b", startsAt: "2026-12-04T00:00:00Z" }),
  sampleEntry({ id: "live-c" }),
]), keys);

const readLive = (options) => {
  const lines = [];
  return readLiveAnnouncementTimes({ target: liveTarget, trusts: [keys.trust], say: (...parts) => lines.push(parts.join(" ")), ...options })
    .then((times) => ({ times, lines }));
};

test("the live file is read from the public address, read-only and with no identifier", async () => {
  const requests = [];
  const { times, lines } = await readLive({
    fetchImpl: async (url, init) => { requests.push({ url, init }); return fakeResponse(200, liveText); },
  });
  assert.deepEqual([...times], [
    ["live-a", "2026-12-03T08:00:00Z"],
    ["live-b", "2026-12-04T00:00:00Z"],
    ["live-c", "2026-12-20T18:00:00.000Z"],
  ], "each entry's ordering time as the App computes it");
  assert.deepEqual(lines, []);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, liveTarget.url);
  assert.deepEqual(Object.keys(requests[0].init).sort(), ["headers", "signal"]);
  assert.deepEqual(requests[0].init.headers, { "cache-control": "no-cache" });
  assert.equal(requests[0].init.method, undefined, "a plain GET");
});

test("a live file that is missing, unreachable or does not verify counts as empty, with one line saying so", async () => {
  const other = makeSigningKeys();
  const cases = {
    "404": async () => fakeResponse(404),
    "503": async () => fakeResponse(503, "busy"),
    "network": async () => { throw new Error("getaddrinfo ENOTFOUND"); },
    "not json": async () => fakeResponse(200, "<html>captive portal</html>"),
    "wrong key": async () => fakeResponse(200, signedAnnouncementsText(announcementsDocument(), other)),
  };
  for (const [name, fetchImpl] of Object.entries(cases)) {
    const { times, lines } = await readLive({ fetchImpl });
    assert.equal(times.size, 0, name);
    assert.equal(lines.length, 1, `${name}: ${lines.join(" | ")}`);
    assert.match(lines[0], name === "404" ? /no announcements file is live/ : /could not read the file now live/, name);
    assert.match(lines[0], /dated now/, name);
  }
});

test("a draft is dated now throughout when the live file cannot be read, and the old entries' times are not kept", async () => {
  const { times } = await readLive({ fetchImpl: async () => { throw new Error("offline"); } });
  const prepared = prepare({ announcements: [sampleEntry({ id: "live-a" })] }, { liveTimes: times });
  assert.deepEqual(prepared.newIds, ["live-a"]);
  assert.equal(JSON.parse(prepared.text).announcements[0].publishedAt, NOW.toISOString());
});

test("--live-file replaces the public read, and a file that cannot be read gets the same one-line answer", async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, "live.json");
  await writeFile(file, liveText);
  const never = async () => { throw new Error("the network must not be used"); };
  const read = await readLive({ fetchImpl: never, liveFile: file });
  assert.deepEqual([...read.times.keys()], ["live-a", "live-b", "live-c"]);
  const missing = await readLive({ fetchImpl: never, liveFile: join(dir, "nope.json") });
  assert.equal(missing.times.size, 0);
  assert.match(missing.lines.join("\n"), /could not read the file now live/);
});

test("an empty list publishes: that is how everything is taken down", () => {
  const prepared = prepare({ announcements: [] });
  assert.deepEqual(parseAnnouncementsText(prepared.text, { trusts: [keys.trust] }).announcements, []);
  assert.equal(prepare({}).announcements.length, 0);
});

test("a draft the App would partly drop is refused whole, naming every dropped entry", () => {
  const bad = announcementsDocument([
    sampleEntry({ id: "fine" }),
    sampleEntry({ id: "Bad ID" }),
    sampleEntry({ id: "http-link", link: { url: "http://example.com", label: { en: "Open" } } }),
  ]);
  assert.throws(() => prepare(bad), (error) => {
    assert.match(error.message, /would drop 2 entries/);
    assert.match(error.message, /#2 Bad ID: bad-id/);
    assert.match(error.message, /#3 http-link: bad-link/);
    return true;
  });
  const tooMany = announcementsDocument(Array.from({ length: 21 }, (_, index) => sampleEntry({ id: `n-${index}` })));
  assert.throws(() => prepare(tooMany), /#21 n-20: over-limit/);
  assert.throws(() => prepare(announcementsDocument([sampleEntry({ id: "a" }), sampleEntry({ id: "a" })])), /duplicate-id/);
});

test("warnings stop a publish unless they are allowed", () => {
  const odd = announcementsDocument([sampleEntry({ platforms: ["windows"] })], { checkIntervalMinutes: 5 });
  assert.throws(() => prepare(odd), (error) => {
    assert.match(error.message, /has warnings/);
    assert.match(error.message, /platforms lists "windows"/);
    assert.match(error.message, /checkIntervalMinutes is limited/);
    return true;
  });
  const allowed = prepare(odd, { allowWarnings: true });
  assert.equal(allowed.warnings.length, 2);
  parseAnnouncementsText(allowed.text, { trusts: [keys.trust] });
});

test("a draft with another schema, broken JSON, a wrong key or too much text is refused", () => {
  assert.throws(() => prepare({ ...announcementsDocument(), schema: "gravityport.announcements.v9" }), /schema must be/);
  assert.throws(() => prepareAnnouncementsFile({ draftText: "{nope", privateKeyPem: keys.privatePem, primaryTrust: keys.trust }), /not valid JSON/);
  assert.throws(() => prepareAnnouncementsFile({ draftText: "[]", privateKeyPem: keys.privatePem, primaryTrust: keys.trust }), /must be a JSON object/);
  assert.throws(() => prepareAnnouncementsFile({ draftText: JSON.stringify({ padding: "x".repeat(70_000) }), privateKeyPem: keys.privatePem, primaryTrust: keys.trust }), /over 64 KB/);
  // A private key that does not belong to the packaged public key never signs.
  const other = makeSigningKeys();
  assert.throws(() => prepare(announcementsDocument(), { privateKeyPem: other.privatePem }), /does not match packaged trust key/);
});

test("drafts and dry-run output must live outside the repository", async (t) => {
  const dir = await tempDir(t);
  assert.throws(() => assertOutsideRepository(join(root, "announcements-draft.json"), "the draft"), /outside this repository/);
  assert.throws(() => assertOutsideRepository(join(root, "docs", "new", "draft.json"), "--out"), /outside this repository/);
  assert.throws(() => assertOutsideRepository(root, "the draft"), /outside this repository/);
  assert.doesNotThrow(() => assertOutsideRepository(join(dir, "draft.json"), "the draft"));
  assert.doesNotThrow(() => assertOutsideRepository(join(dir, "nested", "later", "out.json"), "--out"));
});

// --- upload and read-back ------------------------------------------------------------

function fakeR2(initial = {}) {
  const objects = new Map(Object.entries(initial));
  const calls = [];
  const r2 = (command, ...args) => {
    calls.push([command, ...args]);
    if (command === "get") {
      const [key, outputFile] = args;
      if (!objects.has(key)) return [{ ok: true, op: "get", key, status: 404 }];
      writeFileSync(outputFile, objects.get(key));
      return [{ ok: true, op: "get", key, status: 200 }];
    }
    if (command === "put") {
      const [file, key] = args;
      objects.set(key, readFileSync(file, "utf8"));
      return [{ ok: true, op: "put", key }];
    }
    if (command === "head") {
      const [key] = args;
      return [objects.has(key) ? { ok: true, op: "head", key, status: 200, size: Buffer.byteLength(objects.get(key)) } : { ok: true, op: "head", key, status: 404 }];
    }
    throw new Error(`unexpected R2 command ${command}`);
  };
  return { r2, objects, calls };
}

test("an upload is read back through the public address and verified with the App's parser", async (t) => {
  const dir = await tempDir(t);
  const target = announcementsTarget("release");
  const prepared = prepare(announcementsDocument([sampleEntry({ id: "live" })]));
  const { r2, objects, calls } = fakeR2();
  const messages = [];
  await publishAnnouncementsFile({
    target,
    text: prepared.text,
    announcements: prepared.announcements,
    trusts: [keys.trust],
    r2,
    fetchImpl: async (url) => {
      assert.equal(url, target.url);
      return fakeResponse(200, objects.get(target.key));
    },
    workDir: dir,
    readbackDelayMs: 0,
    say: (...parts) => messages.push(parts.join(" ")),
  });
  assert.equal(objects.get(target.key), prepared.text);
  assert.deepEqual(calls.map(([command]) => command), ["get", "put", "head"]);
  assert.ok(messages.some((line) => /no announcements file is published/.test(line)));

  // A second publish names what it replaces.
  const next = prepare(announcementsDocument([]));
  const replaced = [];
  await publishAnnouncementsFile({
    target, text: next.text, announcements: next.announcements, trusts: [keys.trust], r2,
    fetchImpl: async () => fakeResponse(200, objects.get(target.key)), workDir: dir, readbackDelayMs: 0,
    say: (...parts) => replaced.push(parts.join(" ")),
  });
  assert.ok(replaced.some((line) => /replacing 1 published entry live/.test(line)), replaced.join("\n"));
});

test("an upload that is not served back intact fails, after retrying the read", async (t) => {
  const dir = await tempDir(t);
  const target = announcementsTarget("development");
  const prepared = prepare(announcementsDocument([sampleEntry({ id: "live" })]));
  const { r2 } = fakeR2();
  let reads = 0;
  await assert.rejects(publishAnnouncementsFile({
    target, text: prepared.text, announcements: prepared.announcements, trusts: [keys.trust], r2,
    fetchImpl: async () => { reads += 1; return fakeResponse(200, "{\"stale\":true}"); },
    workDir: dir, readbackAttempts: 3, readbackDelayMs: 0, say: () => {},
  }), /does not serve the uploaded file \(HTTP 200\)/);
  assert.equal(reads, 3);

  await assert.rejects(publishAnnouncementsFile({
    target, text: prepared.text, announcements: prepared.announcements, trusts: [keys.trust],
    r2: (command, ...args) => (command === "head" ? [{ status: 200, size: 3 }] : fakeR2().r2(command, ...args)),
    fetchImpl: async () => fakeResponse(200, prepared.text), workDir: dir, readbackDelayMs: 0, say: () => {},
  }), /does not hold the uploaded file intact/);
});

test("the development publisher can neither write nor delete the announcements file", () => {
  assert.throws(() => assertDevChannelKey("releases/gravityport-dev/announcements.json"), /only writes under/);
  const listing = [
    "releases/gravityport-dev/announcements.json",
    "releases/gravityport-dev/latest.json",
    ...Array.from({ length: 6 }, (_, index) => `releases/gravityport-dev/GravityPort-darwin-arm64-0.3.19-dev.20261127${String(2130 + index).padStart(4, "0")}.zip`),
  ];
  assert.equal(selectDevChannelRetention(listing).includes("releases/gravityport-dev/announcements.json"), false);
});

// --- command line ----------------------------------------------------------------------

async function cliSetup(t) {
  const dir = await tempDir(t);
  const home = join(dir, "home");
  await mkdir(home);
  const publicKeyFile = join(dir, "release-public.pem");
  const privateKeyFile = join(dir, "release-private.pem");
  await writeFile(publicKeyFile, keys.publicPem);
  await writeFile(privateKeyFile, keys.privatePem, { mode: 0o600 });
  // A dry run reads the file now live from the public address unless told
  // otherwise; every test here names a local file (or a missing one) instead,
  // so no command line in this suite touches the network.
  const liveFile = join(dir, "live.json");
  const run = (args) => spawnSync(process.execPath, [script, ...args.concat(args.includes("--dry-run") && !args.includes("--live-file") ? ["--live-file", liveFile] : [])], {
    // HOME points at an empty folder: the real ~/.config/mosa settings are never read.
    env: {
      PATH: process.env.PATH,
      HOME: home,
      MOSA_RELEASE_MANIFEST_PUBLIC_KEY_FILE: publicKeyFile,
      MOSA_RELEASE_MANIFEST_PRIVATE_KEY_FILE: privateKeyFile,
    },
    encoding: "utf8",
  });
  return { dir, run, liveFile };
}

test("--dry-run signs the draft into --out, readable by the App with the release key, and uploads nothing", async (t) => {
  const { dir, run } = await cliSetup(t);
  const draft = join(dir, "draft.json");
  const out = join(dir, "out", "announcements.json");
  await writeFile(draft, JSON.stringify({ announcements: [sampleEntry({ id: "dry-run" })], checkIntervalMinutes: 45 }));
  const result = run(["--draft", draft, "--channel", "release", "--dry-run", "--out", out]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /releases\/gravityport\/announcements\.json/);
  assert.match(result.stdout, /dry run: signed file written/);
  const parsed = parseAnnouncementsText(readFileSync(out, "utf8"), { trusts: [keys.trust] });
  assert.deepEqual(parsed.announcements.map((entry) => entry.id), ["dry-run"]);
  assert.equal(parsed.checkIntervalMinutes, 45);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE|privateKey/i);
});

test("--dry-run keeps the live time of an old entry and dates a new one now, reading only the file it is given", async (t) => {
  const { dir, run, liveFile } = await cliSetup(t);
  await writeFile(liveFile, liveText);
  const draft = join(dir, "draft.json");
  const out = join(dir, "out.json");
  await writeFile(draft, JSON.stringify({ announcements: [sampleEntry({ id: "live-a" }), sampleEntry({ id: "fresh-one" })] }));
  const before = Date.now();
  const result = run(["--draft", draft, "--channel", "release", "--dry-run", "--out", out]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /publishedAt kept from the live file: live-a/);
  assert.match(result.stdout, /publishedAt set to now: fresh-one/);
  const [kept, fresh] = parseAnnouncementsText(readFileSync(out, "utf8"), { trusts: [keys.trust] }).announcements;
  assert.equal(kept.publishedAt, "2026-12-03T08:00:00Z");
  assert.ok(Date.parse(fresh.publishedAt) >= before - 1000 && Date.parse(fresh.publishedAt) <= Date.now() + 1000, fresh.publishedAt);
});

test("--dry-run with a live file that cannot be read says so in one line and dates every entry now", async (t) => {
  const { dir, run } = await cliSetup(t);
  const draft = join(dir, "draft.json");
  const out = join(dir, "out.json");
  await writeFile(draft, JSON.stringify({ announcements: [sampleEntry({ id: "live-a" })] }));
  const result = run(["--draft", draft, "--channel", "release", "--dry-run", "--out", out]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stdout.split("\n").filter((line) => line.includes("could not read the file now live")).length, 1);
  assert.match(result.stdout, /publishedAt set to now: live-a/);
  assert.ok(Date.now() - Date.parse(parseAnnouncementsText(readFileSync(out, "utf8"), { trusts: [keys.trust] }).announcements[0].publishedAt) < 60_000);
});

test("the command line refuses what it should: a draft in the repository, a damaged draft, missing options", async (t) => {
  const { dir, run } = await cliSetup(t);
  const draft = join(dir, "draft.json");
  const out = join(dir, "out.json");
  await writeFile(draft, JSON.stringify({ announcements: [sampleEntry({ id: "Not Valid" })] }));

  const damaged = run(["--draft", draft, "--channel", "release", "--dry-run", "--out", out]);
  assert.equal(damaged.status, 1);
  assert.match(damaged.stderr, /would drop 1 entry[\s\S]*bad-id/);
  assert.equal(existsSync(out), false, "nothing is written for a damaged draft");

  const inRepo = run(["--draft", join(root, "package.json"), "--channel", "release", "--dry-run", "--out", out]);
  assert.equal(inRepo.status, 1);
  assert.match(inRepo.stderr, /the draft must live outside this repository/);
  const outInRepo = run(["--draft", draft, "--channel", "release", "--dry-run", "--out", join(root, "signed.json")]);
  assert.match(outInRepo.stderr, /--out must live outside this repository/);
  assert.equal(existsSync(join(root, "signed.json")), false);

  assert.match(run(["--channel", "release"]).stderr, /--draft <file> is required/);
  assert.match(run(["--draft", draft, "--channel", "nightly", "--dry-run", "--out", out]).stderr, /--channel must be/);
  assert.match(run(["--draft", draft, "--channel", "release", "--dry-run"]).stderr, /--dry-run needs --out/);
  assert.match(run(["--draft", draft, "--channel", "release", "--out", out]).stderr, /--out belongs to --dry-run/);
  assert.match(run(["--draft", draft, "--channel", "release", "--live-file", out]).stderr, /--live-file belongs to --dry-run/);
  // Without R2 settings a real publish stops before reading or signing anything.
  await writeFile(draft, JSON.stringify({ announcements: [] }));
  const noR2 = run(["--draft", draft, "--channel", "release"]);
  assert.equal(noR2.status, 1);
  assert.match(noR2.stderr, /missing settings: MOSA_RELEASE_R2_ENDPOINT/);
});
