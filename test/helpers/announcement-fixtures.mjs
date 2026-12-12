// Shared builders for the announcements tests: a throwaway ed25519 key pair
// (generated per call, never a real key), entries, and signing.
import { generateKeyPairSync } from "node:crypto";
import { createReleaseManifestTrust, signReleaseManifest } from "../../lib/release-manifest-signature.mjs";

export function makeSigningKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey,
    privateKey,
    trust: createReleaseManifestTrust(publicKey),
    privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

export function sampleEntry(overrides = {}) {
  return {
    id: "2026-12-20-community",
    level: "notice",
    title: { zh: "社区开放", en: "Community is open" },
    body: { zh: "欢迎加入社区。", en: "Welcome to the community." },
    ...overrides,
  };
}

export function announcementsDocument(entries = [sampleEntry()], extra = {}) {
  return {
    schema: "gravityport.announcements.v1",
    publishedAt: "2026-12-20T18:00:00.000Z",
    announcements: entries,
    ...extra,
  };
}

export function signedAnnouncementsText(document, keys) {
  return JSON.stringify(signReleaseManifest(document, { privateKey: keys.privateKey }));
}

// A minimal fetch response; `headers` is optional like in the older fakes.
export function fakeResponse(status, body = "", headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    text: async () => body,
  };
}
