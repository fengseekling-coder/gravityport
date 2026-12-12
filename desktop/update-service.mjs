import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { normalizeReleaseManifestTrust, verifyReleaseManifestSignature } from "../lib/release-manifest-signature.mjs";
import { normalizeDesktopDistribution } from "../lib/release-distribution.mjs";
import { fetchTextConditionally } from "./update-conditional.mjs";

// Both release products (MOSA transition build and GravityPort) check this
// new feed path; the legacy /releases/latest.json path stays frozen for
// already-shipped clients and never receives the renamed releases.
export const MOSA_UPDATE_FEED_URL = "https://gravityport.azhuilab.com/releases/gravityport/latest.json";
export const MOSA_DOWNLOAD_PAGE_URL = "https://gravityport.azhuilab.com/#download";
export const MOSA_RELEASE_DOWNLOAD_BASE_URL = "https://gravityport.azhuilab.com/downloads/";

// Task 479: the maintainer's development packages (distribution
// "development", built by scripts/dev-channel/publish.mjs) follow their own
// signed feed. Its update packages sit next to the feed under /releases/, so
// they never mix with the website's downloads/ or its download statistics.
// The website does not link this path; the app repository is public, so it is
// unlisted rather than secret, and nothing in the packages needs it to be.
export const MOSA_DEVELOPMENT_UPDATE_FEED_URL = "https://gravityport.azhuilab.com/releases/gravityport-dev/latest.json";
export const MOSA_DEVELOPMENT_DOWNLOAD_BASE_URL = "https://gravityport.azhuilab.com/releases/gravityport-dev/";

// The signed announcements file sits next to each channel's feed (R2 keys
// releases/gravityport/announcements.json and
// releases/gravityport-dev/announcements.json) and is read on the same
// cadence; desktop/announcements.mjs owns its format.
export const MOSA_ANNOUNCEMENTS_URL = "https://gravityport.azhuilab.com/releases/gravityport/announcements.json";
export const MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL = "https://gravityport.azhuilab.com/releases/gravityport-dev/announcements.json";

const RELEASE_UPDATE_CHANNEL = Object.freeze({
  channel: "release",
  feedUrl: MOSA_UPDATE_FEED_URL,
  announcementsUrl: MOSA_ANNOUNCEMENTS_URL,
  downloadBaseUrl: MOSA_RELEASE_DOWNLOAD_BASE_URL,
});
const DEVELOPMENT_UPDATE_CHANNEL = Object.freeze({
  channel: "development",
  feedUrl: MOSA_DEVELOPMENT_UPDATE_FEED_URL,
  announcementsUrl: MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL,
  downloadBaseUrl: MOSA_DEVELOPMENT_DOWNLOAD_BASE_URL,
});

// Every location an update package may be downloaded from. The updaters
// refuse any other base, whatever a caller passes.
export const MOSA_UPDATE_DOWNLOAD_BASE_URLS = Object.freeze([
  RELEASE_UPDATE_CHANNEL.downloadBaseUrl,
  DEVELOPMENT_UPDATE_CHANNEL.downloadBaseUrl,
]);

// Which feed a running build reads, from its own build identity: development
// builds read the development feed, preview and production builds the public
// release feed. A caller that does not know its distribution reads the public
// feed, as before.
export function updateChannelForDistribution(distribution) {
  if (!distribution) return RELEASE_UPDATE_CHANNEL;
  return normalizeDesktopDistribution(distribution) === "development"
    ? DEVELOPMENT_UPDATE_CHANNEL
    : RELEASE_UPDATE_CHANNEL;
}

const UPDATE_MANIFEST_MAX_BYTES = 16 * 1024;
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USAGE_EVENTS = new Set(["first_launch", "daily_active"]);
const USAGE_PLATFORMS = new Set(["macos", "windows", "other"]);
const USAGE_TELEMETRY_VERSION = 2;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
export const MACOS_TEAM_IDENTIFIER_PATTERN = /^[A-Z0-9]{10}$/;
export const MACOS_UPDATE_APP_NAMES = Object.freeze(["MOSA.app", "GravityPort.app"]);

export const MACOS_UPDATE_ARCHES = Object.freeze(["arm64", "x64"]);

// Which macOS update artifact a running client should read from the manifest.
// arm64 hosts read the arm64 package; an Intel (x64) host reads the x64
// package, unless it is running under Rosetta — that is an Intel package
// installed by mistake on an Apple-silicon Mac, and the next update moves it
// back to the arm64 package (the helper's architecture gate enforces it).
// Anything else is not a supported macOS target.
export function macosUpdateArchForHost({ arch, runningUnderARM64Translation } = {}) {
  if (arch === "arm64") return "arm64";
  if (arch === "x64") return runningUnderARM64Translation ? "arm64" : "x64";
  return null;
}

// The manifest app name is bound to the update package filename: MOSA.app
// ships as MOSA-darwin-<arch>-<version>.zip and GravityPort.app ships as
// GravityPort-darwin-<arch>-<version>.zip. Anything else is rejected.
export function macosUpdateFileNameForAppName(appName, version, arch = "arm64") {
  if (!MACOS_UPDATE_APP_NAMES.includes(appName)) throw new Error("Invalid macOS update app name.");
  if (!MACOS_UPDATE_ARCHES.includes(arch)) throw new Error("Invalid macOS update architecture.");
  return `${appName.slice(0, -4)}-darwin-${arch}-${version}.zip`;
}

function normalizeMacosTeamIdentifier(value) {
  const teamIdentifier = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!teamIdentifier) return "";
  if (!MACOS_TEAM_IDENTIFIER_PATTERN.test(teamIdentifier)) throw new Error("Invalid macOS release team identifier.");
  return teamIdentifier;
}

export const WINDOWS_UPDATE_EXE_NAMES = Object.freeze(["MOSA.exe", "GravityPort.exe"]);
export const WINDOWS_SIGNER_THUMBPRINT_PATTERN = /^[0-9A-F]{40}$/;

// The manifest payload executable is bound to the update package filename:
// MOSA.exe ships as MOSA-win32-x64-<version>.zip and GravityPort.exe ships as
// GravityPort-win32-x64-<version>.zip. Anything else is rejected.
export function windowsUpdateFileNameForPayloadExeName(payloadExeName, version) {
  if (!WINDOWS_UPDATE_EXE_NAMES.includes(payloadExeName)) throw new Error("Invalid Windows update payload executable name.");
  return `${payloadExeName.slice(0, -4)}-win32-x64-${version}.zip`;
}

export function normalizeWindowsUpdatePayloadExeName(value) {
  const exeName = value == null || String(value).trim() === "" ? "MOSA.exe" : String(value).trim();
  if (!WINDOWS_UPDATE_EXE_NAMES.includes(exeName)) throw new Error("Invalid Windows update payload executable name.");
  return exeName;
}

function normalizeWindowsSignerThumbprint(value) {
  const thumbprint = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!thumbprint) return "";
  if (!WINDOWS_SIGNER_THUMBPRINT_PATTERN.test(thumbprint)) throw new Error("Invalid Windows release signer thumbprint.");
  return thumbprint;
}

function parseVersion(value) {
  const match = VERSION_PATTERN.exec(String(value || "").trim());
  if (!match) return null;
  return {
    version: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}${match[4] ? `-${match[4]}` : ""}`,
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

// True for a version string compareVersions accepts (x.y.z with an optional
// prerelease and build suffix, a leading "v" allowed).
export function isValidMosaVersion(value) {
  return Boolean(parseVersion(value));
}

function comparePrerelease(left, right) {
  if (!left.length && !right.length) return 0;
  if (!left.length) return 1;
  if (!right.length) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return Number(a) > Number(b) ? 1 : -1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a > b ? 1 : -1;
  }
  return 0;
}

export function compareVersions(leftVersion, rightVersion) {
  const left = parseVersion(leftVersion);
  const right = parseVersion(rightVersion);
  if (!left || !right) throw new Error("Invalid MOSA version.");
  for (let index = 0; index < left.parts.length; index += 1) {
    if (left.parts[index] === right.parts[index]) continue;
    return left.parts[index] > right.parts[index] ? 1 : -1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

// Installing an update replaces the app itself, so it is allowed only when
// this build carries the release public key and therefore verified the
// manifest signature. A build packaged without it (local development
// packages) may still check and show a newer version, but must send the user
// to the download page instead of installing from an unverified manifest.
export function canInstallUpdateInApp(releaseManifestTrust) {
  if (!releaseManifestTrust) return false;
  try {
    normalizeReleaseManifestTrust(releaseManifestTrust);
    return true;
  } catch {
    return false;
  }
}

// Task 231: a package an earlier (background) download left in the staging
// root may be reused only when it is byte-for-byte the artifact the freshly
// verified manifest names: same size, then the full-file SHA-256. Any read
// error or mismatch means "not reusable" and the caller re-downloads.
export async function stagedArtifactMatches(zipPath, expectedSize, expectedSha256) {
  const size = Number(expectedSize);
  const digest = String(expectedSha256 || "").trim().toLowerCase();
  if (!zipPath || !Number.isSafeInteger(size) || size <= 0 || !/^[0-9a-f]{64}$/.test(digest)) return false;
  try {
    const info = await stat(zipPath);
    if (!info.isFile() || info.size !== size) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(zipPath)) hash.update(chunk);
    return hash.digest("hex") === digest;
  } catch {
    return false;
  }
}

export function canUpdateDistribution(currentDistribution, targetDistribution) {
  const target = normalizeDesktopDistribution(targetDistribution, { defaultValue: "preview" });
  if (!currentDistribution) return target !== "development";
  const current = normalizeDesktopDistribution(currentDistribution);
  // Task 479: the development channel is closed in both directions. A
  // development package only moves to a newer development package, so a public
  // release can never replace the maintainer's AI-enabled build; and a release
  // build never accepts a development manifest, even one signed with the
  // release key, so a misplaced development feed cannot reach users.
  if (current === "development" || target === "development") return current === target;
  if (current === target) return true;
  // The rename ships a transition release that lets every existing preview
  // user cross into the later Developer-ID-signed production channel in place.
  // Trust stays anchored to the signed manifest: production manifests must pin
  // platforms.macos.teamIdentifier and the macOS helper verifies the payload
  // against it, so this bridge never accepts an arbitrary developer signature.
  // The reverse direction stays closed: a production install must never
  // silently downgrade back to preview.
  return current === "preview" && target === "production";
}

function cleanNote(value) {
  return typeof value === "string" ? value.trim().slice(0, 3000) : "";
}

function parseBuildIdentity(value) {
  if (value == null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid release build identity.");
  const gitSha = typeof value.gitSha === "string" ? value.gitSha.trim().toLowerCase() : "";
  const uiFingerprint = typeof value.uiFingerprint === "string" ? value.uiFingerprint.trim().toLowerCase() : "";
  const runtimeFingerprint = typeof value.runtimeFingerprint === "string" ? value.runtimeFingerprint.trim().toLowerCase() : "";
  const distribution = normalizeDesktopDistribution(value.distribution, { defaultValue: "preview" });
  if (!GIT_SHA_PATTERN.test(gitSha)) throw new Error("Invalid release git SHA.");
  if (!SHA256_PATTERN.test(uiFingerprint)) throw new Error("Invalid release UI fingerprint.");
  if (!SHA256_PATTERN.test(runtimeFingerprint)) throw new Error("Invalid release runtime fingerprint.");
  return { gitSha, uiFingerprint, runtimeFingerprint, distribution };
}

function parseWindowsArtifact(value, version) {
  if (value == null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Windows update artifact.");
  const payloadExeName = normalizeWindowsUpdatePayloadExeName(value.payloadExeName);
  const expectedFile = windowsUpdateFileNameForPayloadExeName(payloadExeName, version);
  const file = typeof value.file === "string" ? value.file.trim() : "";
  const size = Number(value.size);
  const sha256 = typeof value.sha256 === "string" ? value.sha256.trim().toLowerCase() : "";
  const signerThumbprint = normalizeWindowsSignerThumbprint(value.signerThumbprint);
  if (value.platform !== "Windows" || value.arch !== "x64" || file !== expectedFile) {
    throw new Error("Invalid Windows update artifact identity.");
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > 1_500_000_000) {
    throw new Error("Invalid Windows update artifact size.");
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Invalid Windows update artifact digest.");
  return {
    platform: "Windows",
    arch: "x64",
    payloadExeName,
    file,
    size,
    sha256,
    ...(signerThumbprint ? { signerThumbprint } : {}),
  };
}

function parseMacArtifact(value, version, expectedArch = "arm64") {
  if (value == null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid macOS update artifact.");
  if (!MACOS_UPDATE_ARCHES.includes(expectedArch)) throw new Error("Invalid macOS update architecture.");
  const appName = typeof value.appName === "string" && value.appName.trim() ? value.appName.trim() : "MOSA.app";
  if (appName.includes("/") || appName.includes("\\")) throw new Error("Invalid macOS update app name.");
  const expectedFile = macosUpdateFileNameForAppName(appName, version, expectedArch);
  const file = typeof value.file === "string" ? value.file.trim() : "";
  const size = Number(value.size);
  const sha256 = typeof value.sha256 === "string" ? value.sha256.trim().toLowerCase() : "";
  const teamIdentifier = normalizeMacosTeamIdentifier(value.teamIdentifier);
  if (value.platform !== "macOS" || value.arch !== expectedArch || file !== expectedFile) {
    throw new Error("Invalid macOS update artifact identity.");
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > 1_500_000_000) {
    throw new Error("Invalid macOS update artifact size.");
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Invalid macOS update artifact digest.");
  return {
    platform: "macOS",
    arch: expectedArch,
    appName,
    file,
    size,
    sha256,
    ...(teamIdentifier ? { teamIdentifier } : {}),
  };
}

export function parseUpdateManifest(input, { macArch } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid update manifest.");
  const parsedVersion = parseVersion(input.version);
  if (!parsedVersion) throw new Error("Invalid update manifest version.");
  const publishedAt = typeof input.publishedAt === "string" && input.publishedAt.length <= 64
    ? input.publishedAt.trim()
    : "";
  const notes = typeof input.notes === "string"
    ? { zh: cleanNote(input.notes), en: cleanNote(input.notes) }
    : {
        zh: cleanNote(input.notes?.zh),
        en: cleanNote(input.notes?.en),
      };
  // Both macOS entries are always parsed and validated, whichever one this
  // host reads: a broken entry must fail the whole manifest everywhere, not
  // only on the machine it happens to affect. Callers that don't pass an
  // architecture keep reading the arm64 package (existing behavior).
  const macosArch = MACOS_UPDATE_ARCHES.includes(macArch) ? macArch : "arm64";
  const macArtifactArm64 = parseMacArtifact(input.platforms?.macos, parsedVersion.version, "arm64");
  const macArtifactX64 = parseMacArtifact(input.platforms?.macosX64, parsedVersion.version, "x64");
  const macArtifact = macosArch === "x64" ? macArtifactX64 : macArtifactArm64;
  const windowsArtifact = parseWindowsArtifact(input.platforms?.windows, parsedVersion.version);
  const buildIdentity = parseBuildIdentity(input.build);
  if ((macArtifact || windowsArtifact) && !buildIdentity) {
    throw new Error("Update artifacts require release build identity.");
  }
  // Production trust is anchored to the manifest: the pinned team identifier
  // is what the macOS installer verifies the payload against. Preview may omit
  // it because those builds are ad-hoc signed.
  for (const productionMacArtifact of [macArtifactArm64, macArtifactX64]) {
    if (buildIdentity?.distribution === "production" && productionMacArtifact && !productionMacArtifact.teamIdentifier) {
      throw new Error("Production macOS releases require a release team identifier.");
    }
  }
  // Task 479: development packages are Developer ID signed and notarized, and
  // the macOS helper installs one only through its team-identifier branch (the
  // branch without a team identifier accepts preview payloads only), so a
  // development manifest must pin it as well. The development channel carries
  // no Windows package yet; a manifest that names one is refused whole rather
  // than offering a download the Windows updater cannot fetch.
  if (buildIdentity?.distribution === "development") {
    for (const developmentMacArtifact of [macArtifactArm64, macArtifactX64]) {
      if (developmentMacArtifact && !developmentMacArtifact.teamIdentifier) {
        throw new Error("Development macOS packages require a release team identifier.");
      }
    }
    if (windowsArtifact) throw new Error("Development update manifests do not carry Windows packages.");
  }
  // Windows production trust mirrors macOS: the pinned signer thumbprint is
  // what the installer verifies every payload signature against. Preview may
  // omit it because those builds ship unsigned.
  if (buildIdentity?.distribution === "production" && windowsArtifact && !windowsArtifact.signerThumbprint) {
    throw new Error("Production Windows releases require a release signer thumbprint.");
  }
  return {
    version: parsedVersion.version,
    publishedAt,
    notes,
    buildIdentity,
    macArtifact,
    windowsArtifact,
  };
}

export function buildUpdateFeedUrl(anonymousUsage = null) {
  if (!anonymousUsage || typeof anonymousUsage !== "object" || Array.isArray(anonymousUsage)) return MOSA_UPDATE_FEED_URL;
  const event = String(anonymousUsage.event || "");
  const telemetryVersion = Number(anonymousUsage.telemetryVersion);
  const installationId = String(anonymousUsage.installationId || "");
  const platform = String(anonymousUsage.platform || "");
  const arch = String(anonymousUsage.arch || "");
  const version = String(anonymousUsage.version || "");
  if (!USAGE_EVENTS.has(event)
    || telemetryVersion !== USAGE_TELEMETRY_VERSION
    || !INSTALLATION_ID_PATTERN.test(installationId)
    || !USAGE_PLATFORMS.has(platform)
    || !/^[0-9A-Za-z._-]{1,24}$/.test(arch)
    || !VERSION_PATTERN.test(version)) return MOSA_UPDATE_FEED_URL;

  const url = new URL(MOSA_UPDATE_FEED_URL);
  url.searchParams.set("event", event);
  url.searchParams.set("telemetry_version", String(USAGE_TELEMETRY_VERSION));
  url.searchParams.set("install_id", installationId);
  url.searchParams.set("platform", platform);
  url.searchParams.set("arch", arch);
  url.searchParams.set("version", version.replace(/^v/i, ""));
  return url.toString();
}

export async function reportAnonymousUsage({ anonymousUsage, fetchImpl = globalThis.fetch, timeoutMs = 8_000 } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("Usage report fetch is unavailable.");
  const url = buildUpdateFeedUrl(anonymousUsage);
  if (url === MOSA_UPDATE_FEED_URL) return { reported: false, reason: "invalid-telemetry" };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    // Usage reporting is intentionally independent from update-manifest parsing.
    // A HEAD request reaches the same first-party endpoint (and therefore the
    // existing Nginx usage log) without downloading the manifest body. This
    // lets every packaged MOSA build report a stable anonymous installation ID
    // regardless of whether the app was obtained from the website, GitHub, or
    // a directly shared package.
    const response = await fetchImpl(url, {
      method: "HEAD",
      headers: {
        accept: "application/json",
        "cache-control": "no-cache",
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response?.ok) throw new Error(`Usage report returned HTTP ${response?.status || 0}.`);
    return { reported: true };
  } finally {
    clearTimeout(timeout);
  }
}

export async function checkForMosaUpdate({
  currentVersion,
  currentDistribution = null,
  anonymousUsage = null,
  releaseManifestTrust = null,
  macArch,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
  // A per-address ETag cache (desktop/update-conditional.mjs). The background
  // scheduler passes one so most checks end in a bodyless 304; manual checks
  // and installs pass none and always read the feed fresh.
  conditional = null,
} = {}) {
  const current = parseVersion(currentVersion);
  if (!current) throw new Error("Invalid current MOSA version.");
  if (typeof fetchImpl !== "function") throw new Error("Update fetch is unavailable.");
  const updateChannel = updateChannelForDistribution(currentDistribution);
  const developmentChannel = updateChannel === DEVELOPMENT_UPDATE_CHANNEL;

  // The development feed never carries usage parameters; usage reports go
  // to the public feed only (see reportAnonymousUsage).
  const feedUrl = developmentChannel ? updateChannel.feedUrl : buildUpdateFeedUrl(anonymousUsage);
  const { value: release } = await fetchTextConditionally({
    url: feedUrl,
    fetchImpl,
    cache: conditional,
    timeoutMs,
    maxBytes: UPDATE_MANIFEST_MAX_BYTES,
    label: "Update feed",
    tooLargeMessage: "Update manifest is too large.",
    // Runs on a fresh body and on a body reused after a 304 alike.
    parse: (text) => {
      const document = JSON.parse(text);
      const trusts = Array.isArray(releaseManifestTrust) ? releaseManifestTrust : [releaseManifestTrust].filter(Boolean);
      if (trusts.length) verifyReleaseManifestSignature(document, trusts);
      return parseUpdateManifest(document, { macArch });
    },
  });
  // A development build reads only the development feed, which in turn
  // only carries development manifests; anything else is refused here too.
  const distributionAllowed = developmentChannel
    ? release.buildIdentity?.distribution === "development"
    : !release.buildIdentity || canUpdateDistribution(currentDistribution, release.buildIdentity.distribution);
  // The development channel has no download page to fall back on: it offers
  // an update only to a host it carries a package for (an Intel Mac or a
  // Windows development build sees no update rather than a dead end).
  const hostArtifact = platform === "darwin" ? release.macArtifact
    : platform === "win32" ? release.windowsArtifact
      : null;
  const hostSupported = !developmentChannel || Boolean(hostArtifact);
  return {
    currentVersion: current.version,
    latestVersion: release.version,
    updateAvailable: compareVersions(release.version, current.version) > 0 && distributionAllowed && hostSupported,
    distributionAllowed,
    channel: updateChannel.channel,
    downloadBaseUrl: updateChannel.downloadBaseUrl,
    publishedAt: release.publishedAt,
    notes: release.notes,
    buildIdentity: release.buildIdentity,
    macArtifact: release.macArtifact,
    windowsArtifact: release.windowsArtifact,
  };
}
