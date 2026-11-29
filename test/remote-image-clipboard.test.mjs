// 11-28: Pinterest Pin images onto the clipboard — the URL gate and the
// bounded in-memory fetch behind write-clipboard-remote-image.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchRemoteImageBytes, remoteClipboardImageUrl } from "../desktop/remote-image-clipboard.mjs";

const ok = (body, headers = {}, url = "") => {
  const response = new Response(body, { status: 200, headers: { "content-type": "image/jpeg", ...headers } });
  if (url) Object.defineProperty(response, "url", { value: url });
  return response;
};

test("only https URLs on i.pinimg.com pass the gate", () => {
  assert.deepEqual(remoteClipboardImageUrl("https://i.pinimg.com/originals/a/b/c.jpg"), { ok: true, href: "https://i.pinimg.com/originals/a/b/c.jpg" });
  for (const value of [
    "http://i.pinimg.com/a.jpg", "https://pinimg.com/a.jpg", "https://s.pinimg.com/a.jpg", "https://i.pinimg.com.evil.example/a.jpg",
    "https://user:pass@i.pinimg.com/a.jpg", "https://i.pinimg.com:8443/a.jpg", "https://evil.example/?u=https://i.pinimg.com/a.jpg",
    "data:image/png;base64,AAAA", "", 42, null, `https://i.pinimg.com/${"a".repeat(2100)}`,
  ]) {
    assert.equal(remoteClipboardImageUrl(value).ok, false, String(value).slice(0, 60));
  }
});

test("fetches an allowed image into memory with cookies omitted", async () => {
  const calls = [];
  const bytes = await fetchRemoteImageBytes("https://i.pinimg.com/x.jpg", {
    fetch: async (url, init) => { calls.push([url, init.credentials]); return ok(Buffer.from("jpeg-bytes")); },
  });
  assert.equal(bytes.toString(), "jpeg-bytes");
  assert.deepEqual(calls, [["https://i.pinimg.com/x.jpg", "omit"]]);
});

test("refuses redirects off the CDN, non-images, HTTP errors and oversized bodies", async () => {
  const code = async (fetch, options = {}) => {
    try { await fetchRemoteImageBytes("https://i.pinimg.com/x.jpg", { fetch, ...options }); return "ok"; } catch (error) { return error.code; }
  };
  assert.equal(await code(async () => ok("x", {}, "https://evil.example/x.jpg")), "invalid");
  assert.equal(await code(async () => ok("<html>", { "content-type": "text/html" })), "not-image");
  assert.equal(await code(async () => new Response("no", { status: 404, headers: { "content-type": "image/jpeg" } })), "http");
  assert.equal(await code(async () => ok("x", { "content-length": "999999999" }), { maxBytes: 10 }), "too-large");
  assert.equal(await code(async () => ok("0123456789abcdef"), { maxBytes: 10 }), "too-large");
  assert.equal(await code(async () => { throw new TypeError("offline"); }), "network");
  assert.equal(await code((url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))), { timeoutMs: 20 }), "timeout");
  assert.equal(await code(async () => ok("x")), "ok");
});
