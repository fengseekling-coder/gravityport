#!/usr/bin/env node
// Remote announcements publisher: validates a draft with the same parser the
// App uses, signs it with the release manifest key and uploads it to R2, where
// gp-edge serves it byte for byte at
//   https://gravityport.azhuilab.com/releases/gravityport/announcements.json      (release)
//   https://gravityport.azhuilab.com/releases/gravityport-dev/announcements.json  (development)
//
// Usage:
//   npm run announcements:publish -- --draft <file> --channel release|development [options]
//
// Options:
//   --draft <file>      the unsigned announcements file (format in
//                       desktop/announcements.mjs). Keep drafts in a private
//                       folder outside this repository; one inside is refused.
//   --channel <name>    release | development
//   --dry-run           validate and sign, write the result to --out, upload nothing
//   --out <file>        where --dry-run writes the signed file (outside the repository)
//   --live-file <file>  with --dry-run: take this file as the one now live
//                       instead of reading it from the public address (offline)
//   --allow-warnings    publish even when the check reports warnings (unknown
//                       platform or language values, an empty list, a window that
//                       never opens, an interval outside 15-360 minutes)
//
// A draft with any entry the App would drop is refused: nothing is published
// half-valid. `publishedAt` is filled in when missing, for the file and for
// each entry: an entry the file now live already carries keeps the time it has
// there, so publishing again never makes an old announcement look new; an id
// that is not live yet gets the current time. The live file is read from the
// public address (read-only, also in --dry-run); when it cannot be read it
// counts as empty and one line says so. To take an announcement down, publish
// the draft without it; an empty list is fine.
//
// Machine-specific settings stay outside the repository, as for the
// development channel (~/.config/mosa/release.env and dev-channel.env):
// MOSA_RELEASE_MANIFEST_PUBLIC_KEY_FILE, MOSA_RELEASE_MANIFEST_PRIVATE_KEY_FILE
// and, for uploading, MOSA_RELEASE_R2_ENDPOINT, MOSA_RELEASE_R2_BUCKET,
// MOSA_RELEASE_R2_ACCESS_KEY_ID, MOSA_RELEASE_R2_CLIENT. Keys are only ever
// named by path; the private key is read in this process to sign and is never
// printed.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  ANNOUNCEMENTS_MAX_BYTES,
  ANNOUNCEMENTS_SCHEMA,
  parseAnnouncementsDocument,
  parseAnnouncementsText,
} from "../../desktop/announcements.mjs";
import { MOSA_ANNOUNCEMENTS_URL, MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL } from "../../desktop/update-service.mjs";
import {
  createReleaseManifestTrust,
  releaseManifestBackupTrustFromRepository,
  releaseManifestTrustSet,
  signReleaseManifest,
} from "../../lib/release-manifest-signature.mjs";
import { loadDevChannelConfig } from "../dev-channel/publish.mjs";

const SCRIPT_REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const log = (...parts) => console.log(`[announcements ${new Date().toISOString().slice(11, 19)}]`, ...parts);
class PublishError extends Error {}
const die = (message) => { throw new PublishError(message); };

// --- channels ----------------------------------------------------------------

const CHANNELS = Object.freeze({
  release: { url: MOSA_ANNOUNCEMENTS_URL },
  development: { url: MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL },
});

// The R2 key follows from the public address (gp-edge serves /releases/<key>
// from the same key), so the publisher and the App cannot disagree.
export function announcementsTarget(channel) {
  const entry = CHANNELS[channel];
  if (!entry) die(`--channel must be release or development (got ${JSON.stringify(channel)})`);
  const key = new URL(entry.url).pathname.slice(1);
  if (key !== "releases/gravityport/announcements.json" && key !== "releases/gravityport-dev/announcements.json") {
    die(`unexpected announcements key ${key}`);
  }
  return { channel, url: entry.url, key };
}

// --- the file ----------------------------------------------------------------

// Draft text to the signed file text, with every check the App will apply.
// Throws PublishError on anything that would publish a damaged or half-valid
// file. `liveTimes` maps the id of each entry now live to its publishedAt.
export function prepareAnnouncementsFile({
  draftText,
  privateKeyPem,
  primaryTrust,
  backupTrust = null,
  liveTimes = new Map(),
  now = new Date(),
  allowWarnings = false,
}) {
  if (Buffer.byteLength(draftText, "utf8") > ANNOUNCEMENTS_MAX_BYTES) die("the draft is over 64 KB");
  let draft;
  try {
    draft = JSON.parse(draftText);
  } catch (error) {
    die(`the draft is not valid JSON: ${error.message}`);
  }
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) die("the draft must be a JSON object");
  if (draft.schema !== undefined && draft.schema !== ANNOUNCEMENTS_SCHEMA) die(`schema must be ${ANNOUNCEMENTS_SCHEMA}`);

  const document = { ...draft, schema: ANNOUNCEMENTS_SCHEMA };
  delete document.signature;
  if (document.publishedAt === undefined || document.publishedAt === null) document.publishedAt = now.toISOString();
  // An entry without its own publishedAt keeps the time it has in the live
  // file, or is dated now when its id is new. A time the draft wrote itself
  // (even a broken one, which the check below refuses) is left alone.
  const keptIds = [];
  const newIds = [];
  if (Array.isArray(document.announcements)) {
    document.announcements = document.announcements.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      if (entry.publishedAt !== undefined && entry.publishedAt !== null) return entry;
      const liveTime = typeof entry.id === "string" ? liveTimes.get(entry.id) : undefined;
      (liveTime ? keptIds : newIds).push(entry.id);
      return { ...entry, publishedAt: liveTime ?? now.toISOString() };
    });
  }
  if (document.announcements === undefined) document.announcements = [];

  const checked = parseAnnouncementsDocument(document);
  if (checked.dropped.length) {
    die(`the App would drop ${checked.dropped.length} entr${checked.dropped.length === 1 ? "y" : "ies"}:\n${checked.dropped
      .map((item) => `  #${item.index + 1} ${item.id ?? "(no id)"}: ${item.reason}`).join("\n")}`);
  }
  if (checked.warnings.length && !allowWarnings) {
    die(`the check has warnings (fix them or pass --allow-warnings):\n${checked.warnings.map((line) => `  ${line}`).join("\n")}`);
  }

  const signed = signReleaseManifest(document, { privateKey: privateKeyPem, expectedTrust: primaryTrust });
  const text = `${JSON.stringify(signed, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > ANNOUNCEMENTS_MAX_BYTES) die("the signed file is over 64 KB");

  // Read it back with the App's own parser and the keys the App trusts.
  const trusts = releaseManifestTrustSet(primaryTrust, backupTrust);
  const reread = parseAnnouncementsText(text, { trusts });
  if (JSON.stringify(reread.announcements) !== JSON.stringify(checked.announcements) || reread.dropped.length) {
    die("the signed file does not read back as the draft");
  }
  return {
    text,
    announcements: reread.announcements,
    checkIntervalMinutes: reread.checkIntervalMinutes,
    warnings: checked.warnings,
    keptIds,
    newIds,
  };
}

// The publishedAt of each entry in the file now live, by id. Read-only: the
// public address, or `liveFile` in an offline dry run. A file that is missing,
// cannot be fetched or does not verify counts as empty, with one line saying
// so, and every entry without a time of its own is then dated now.
export async function readLiveAnnouncementTimes({
  target,
  trusts,
  fetchImpl = globalThis.fetch,
  liveFile = null,
  readText = readFileSync,
  timeoutMs = 10_000,
  say = log,
}) {
  try {
    let text;
    if (liveFile) {
      text = readText(liveFile, "utf8");
    } else {
      const response = await fetchImpl(target.url, {
        headers: { "cache-control": "no-cache" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 404) {
        say("no announcements file is live on this channel yet; every entry without a publishedAt is dated now");
        return new Map();
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      text = await response.text();
    }
    const live = parseAnnouncementsText(text, { trusts });
    return new Map(live.announcements.filter((entry) => entry.publishedAt).map((entry) => [entry.id, entry.publishedAt]));
  } catch (error) {
    say(`could not read the file now live (${error?.message || error}); treating it as empty, so every entry without a publishedAt is dated now`);
    return new Map();
  }
}

// --- repository boundary -------------------------------------------------------

function realpathOrSelf(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

// Drafts and dry-run output are private working files; none may sit in this
// repository.
export function assertOutsideRepository(path, label, repo = SCRIPT_REPO) {
  const resolved = resolve(path);
  const real = existsSync(resolved) ? realpathOrSelf(resolved) : join(realpathOrSelf(dirname(resolved)), basename(resolved));
  const root = realpathOrSelf(repo);
  if (real === root || real.startsWith(root + sep)) die(`${label} must live outside this repository (got ${path})`);
  return real;
}

// --- R2 ------------------------------------------------------------------------

function r2Env(config) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    MOSA_RELEASE_R2_ENDPOINT: config.r2Endpoint,
    MOSA_RELEASE_R2_BUCKET: config.r2Bucket,
    MOSA_RELEASE_R2_ACCESS_KEY_ID: config.r2AccessKeyId,
  };
  if (process.env.MOSA_RELEASE_R2_SECRET_ACCESS_KEY) env.MOSA_RELEASE_R2_SECRET_ACCESS_KEY = process.env.MOSA_RELEASE_R2_SECRET_ACCESS_KEY;
  return env;
}

function createR2Runner(config) {
  return (command, ...args) => {
    // Only the two announcements keys may be written.
    if (command !== "get" && command !== "head" && command !== "put") die(`R2 command ${command} is not used by this publisher`);
    const key = command === "put" ? args[1] : args[0];
    if (key !== "releases/gravityport/announcements.json" && key !== "releases/gravityport-dev/announcements.json") {
      die(`refusing to touch ${JSON.stringify(key)}`);
    }
    const result = spawnSync(process.execPath, [config.r2Client, command, ...args], {
      env: r2Env(config), encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) die(`R2 ${command} ${key} failed (exit ${result.status}): ${(result.stderr || "").trim()}`);
    return result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
}

// Upload, then read the file back the way the App will and compare. `r2` runs
// one r2-client command and returns its JSON lines; `fetchImpl` is the public
// read. Both are injected so the whole sequence runs without a network in tests.
export async function publishAnnouncementsFile({
  target,
  text,
  announcements,
  trusts,
  r2,
  fetchImpl = globalThis.fetch,
  workDir,
  readbackAttempts = 3,
  readbackDelayMs = 1000,
  say = log,
}) {
  const filePath = join(workDir, "announcements.json");
  writeFileSync(filePath, text);

  // What is live now, for the record; a broken or missing file is no obstacle.
  const [existing] = r2("get", target.key, join(workDir, "previous.json"));
  if (existing?.status === 200) {
    try {
      const previous = parseAnnouncementsText(readFileSync(join(workDir, "previous.json"), "utf8"), { trusts });
      say("replacing", previous.announcements.length, "published entr" + (previous.announcements.length === 1 ? "y" : "ies"), previous.announcements.map((item) => item.id).join(", ") || "(none)");
    } catch (error) {
      say("the file now live does not verify (", error.message, "); replacing it");
    }
  } else {
    say("no announcements file is published on this channel yet");
  }

  r2("put", filePath, target.key);
  const [head] = r2("head", target.key);
  if (head?.status !== 200 || head.size !== Buffer.byteLength(text, "utf8")) {
    die(`R2 does not hold the uploaded file intact: ${JSON.stringify(head)}`);
  }
  say("uploaded", target.key, `${Buffer.byteLength(text, "utf8")} bytes`);

  // What the Apps will actually read, through gp-edge.
  let liveText = "";
  let status = 0;
  for (let attempt = 1; attempt <= readbackAttempts; attempt += 1) {
    const response = await fetchImpl(target.url, { headers: { "cache-control": "no-cache" } });
    status = response.status;
    liveText = response.ok ? await response.text() : "";
    if (liveText === text) break;
    if (attempt < readbackAttempts) await new Promise((resolveWait) => setTimeout(resolveWait, readbackDelayMs));
  }
  if (liveText !== text) die(`${target.url} does not serve the uploaded file (HTTP ${status})`);
  const live = parseAnnouncementsText(liveText, { trusts });
  if (JSON.stringify(live.announcements) !== JSON.stringify(announcements)) die("the live file does not read back as the draft");
  say("live file verified against the App's parser");
  return { bytes: Buffer.byteLength(text, "utf8") };
}

// --- main ----------------------------------------------------------------------

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      draft: { type: "string" },
      channel: { type: "string" },
      out: { type: "string" },
      "dry-run": { type: "boolean" },
      "live-file": { type: "string" },
      "allow-warnings": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  return values;
}

function summarize(prepared, target) {
  log("channel", target.channel, "->", target.key);
  log("entries", prepared.announcements.length, prepared.announcements.map((item) => `${item.id} (${item.level})`).join(", ") || "(none; this takes every announcement down)");
  log("checkIntervalMinutes", prepared.checkIntervalMinutes ?? "(not set; the App keeps its 15 minutes)");
  if (prepared.keptIds.length) log("publishedAt kept from the live file:", prepared.keptIds.join(", "));
  if (prepared.newIds.length) log("publishedAt set to now:", prepared.newIds.join(", "));
  for (const line of prepared.warnings) log("warning:", line);
}

async function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  const options = parseOptions(argv);
  if (options.help) {
    const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
    console.log(lines.slice(0, lines.findIndex((line) => !line.startsWith("//"))).map((line) => line.replace(/^\/\/ ?/, "")).join("\n"));
    return;
  }
  if (!options.draft) die("--draft <file> is required");
  const target = announcementsTarget(options.channel);
  const dryRun = Boolean(options["dry-run"]);
  if (dryRun && !options.out) die("--dry-run needs --out <file>");
  if (!dryRun && options.out) die("--out belongs to --dry-run");
  if (!dryRun && options["live-file"]) die("--live-file belongs to --dry-run");
  const draftPath = assertOutsideRepository(options.draft, "the draft");
  const outPath = dryRun ? assertOutsideRepository(options.out, "--out") : null;

  const config = loadDevChannelConfig(env);
  const missing = [
    !config.publicKeyFile && "MOSA_RELEASE_MANIFEST_PUBLIC_KEY_FILE",
    !config.privateKeyFile && "MOSA_RELEASE_MANIFEST_PRIVATE_KEY_FILE",
    ...(dryRun ? [] : [
      !config.r2Endpoint && "MOSA_RELEASE_R2_ENDPOINT",
      !config.r2AccessKeyId && "MOSA_RELEASE_R2_ACCESS_KEY_ID",
      !config.r2Client && "MOSA_RELEASE_R2_CLIENT",
    ]),
  ].filter(Boolean);
  if (missing.length) die(`missing settings: ${missing.join(", ")} (environment or ~/.config/mosa/*.env)`);
  for (const file of [config.publicKeyFile, config.privateKeyFile, ...(dryRun ? [] : [config.r2Client])]) {
    if (!existsSync(file)) die(`a configured file is missing: ${file}`);
  }

  const primaryTrust = createReleaseManifestTrust(readFileSync(config.publicKeyFile, "utf8"));
  let backupTrust = null;
  try {
    backupTrust = releaseManifestBackupTrustFromRepository(SCRIPT_REPO);
  } catch {
    // A test checkout without the committed backup key still signs and verifies
    // with the primary key alone.
  }
  const trusts = releaseManifestTrustSet(primaryTrust, backupTrust);
  const liveTimes = await readLiveAnnouncementTimes({
    target,
    trusts,
    liveFile: options["live-file"] ? resolve(options["live-file"]) : null,
  });
  const prepared = prepareAnnouncementsFile({
    draftText: readFileSync(draftPath, "utf8"),
    privateKeyPem: readFileSync(config.privateKeyFile, "utf8"),
    primaryTrust,
    backupTrust,
    liveTimes,
    allowWarnings: Boolean(options["allow-warnings"]),
  });
  summarize(prepared, target);

  if (dryRun) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, prepared.text);
    log("dry run: signed file written to", outPath, "; nothing was uploaded");
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), "gp-announcements-"));
  try {
    await publishAnnouncementsFile({
      target,
      text: prepared.text,
      announcements: prepared.announcements,
      trusts,
      r2: createR2Runner(config),
      workDir,
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  log("published", target.channel, target.url);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(`[announcements] failed: ${error instanceof PublishError ? error.message : error?.stack || error}`);
    process.exitCode = 1;
  });
}
