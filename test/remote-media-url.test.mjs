// The shared remote media address rule (lib/remote-media-url.mjs): Pin images
// on the clipboard (desktop/remote-image-clipboard.mjs) and Pin video
// addresses (lib/pinterest/client.mjs) both go through it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { REMOTE_MEDIA_URL_MAX_LENGTH, remoteMediaUrl } from "../lib/remote-media-url.mjs";

const HOSTS = new Set(["v1.pinimg.com"]);

test("passes https addresses on an allowed host, from a Set or an array", () => {
  const url = "https://v1.pinimg.com/videos/iht/expMp4/d5/22/21/d52221bda196fd4e95a4ea3da0a71672_720w.mp4";
  assert.deepEqual(remoteMediaUrl(url, HOSTS), { ok: true, href: url });
  assert.deepEqual(remoteMediaUrl(url, ["v1.pinimg.com"]), { ok: true, href: url });
  // Normalized by the URL parser: case-folded host, the default port dropped.
  assert.deepEqual(remoteMediaUrl("https://V1.PINIMG.COM:443/a.mp4", HOSTS), { ok: true, href: "https://v1.pinimg.com/a.mp4" });
});

test("refuses other schemes, hosts, ports, userinfo, oversized and non-string values", () => {
  for (const value of [
    "http://v1.pinimg.com/a.mp4",
    "https://pinimg.com/a.mp4",
    "https://i.pinimg.com/a.mp4",
    "https://x.v1.pinimg.com/a.mp4",
    "https://v1.pinimg.com.evil.example/a.mp4",
    "https://v1.pinimg.com./a.mp4",
    "https://v1.pinimg.com:8443/a.mp4",
    "https://user:pass@v1.pinimg.com/a.mp4",
    "https://user@v1.pinimg.com/a.mp4",
    "https://evil.example/?u=https://v1.pinimg.com/a.mp4",
    "blob:https://v1.pinimg.com/0f1e",
    "data:video/mp4;base64,AAAA",
    "//v1.pinimg.com/a.mp4",
    "not a url",
    "",
    null,
    undefined,
    42,
    { href: "https://v1.pinimg.com/a.mp4" },
  ]) {
    assert.deepEqual(remoteMediaUrl(value, HOSTS), { ok: false }, String(value));
  }
  assert.deepEqual(remoteMediaUrl("https://v1.pinimg.com/a.mp4", new Set()), { ok: false }, "an empty allowlist allows nothing");
});

test("caps the address at 2048 characters", () => {
  const prefix = "https://v1.pinimg.com/";
  const atLimit = prefix + "a".repeat(REMOTE_MEDIA_URL_MAX_LENGTH - prefix.length);
  assert.equal(atLimit.length, 2048);
  assert.equal(remoteMediaUrl(atLimit, HOSTS).ok, true);
  assert.equal(remoteMediaUrl(atLimit + "a", HOSTS).ok, false);
});

test("caps the normalized address too: percent-encoding cannot stretch it past 2048", () => {
  const prefix = "https://v1.pinimg.com/";
  // 600 non-ASCII characters are 600 characters as given but 5400 once
  // percent-encoded (three UTF-8 bytes each, "%XX" per byte).
  const wide = prefix + "视".repeat(600);
  assert.ok(wide.length <= REMOTE_MEDIA_URL_MAX_LENGTH);
  assert.ok(new URL(wide).href.length > REMOTE_MEDIA_URL_MAX_LENGTH);
  assert.deepEqual(remoteMediaUrl(wide, HOSTS), { ok: false });
  // Encoded exactly up to the limit still passes, and the href it returns is within it.
  const fits = prefix + "视".repeat(Math.floor((REMOTE_MEDIA_URL_MAX_LENGTH - prefix.length) / 9));
  const checked = remoteMediaUrl(fits, HOSTS);
  assert.equal(checked.ok, true);
  assert.ok(checked.href.length <= REMOTE_MEDIA_URL_MAX_LENGTH);
});
