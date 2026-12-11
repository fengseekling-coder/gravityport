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
} from "../scripts/announcements/publish.mjs";
import { assertDevChannelKey, selectDevChannelRetention } from "../scripts/dev-channel/channel.mjs";
import {
  announcementsDocument,
  fakeResponse,
  makeSigningKeys,
  sampleEntry,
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
  const run = (args) => spawnSync(process.execPath, [script, ...args], {
    // HOME points at an empty folder: the real ~/.config/mosa settings are never read.
    env: {
      PATH: process.env.PATH,
      HOME: home,
      MOSA_RELEASE_MANIFEST_PUBLIC_KEY_FILE: publicKeyFile,
      MOSA_RELEASE_MANIFEST_PRIVATE_KEY_FILE: privateKeyFile,
    },
    encoding: "utf8",
  });
  return { dir, run };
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
  // Without R2 settings a real publish stops before reading or signing anything.
  await writeFile(draft, JSON.stringify({ announcements: [] }));
  const noR2 = run(["--draft", draft, "--channel", "release"]);
  assert.equal(noR2.status, 1);
  assert.match(noR2.stderr, /missing settings: MOSA_RELEASE_R2_ENDPOINT/);
});
