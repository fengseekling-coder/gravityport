// Conditional reads of the signed release files: ETag reuse on 304, typed
// failures for the scheduler, and what is (not) cached.
import assert from "node:assert/strict";
import test from "node:test";

import {
  UpdateFeedHttpError,
  UpdateFeedNetworkError,
  classifyUpdateFeedError,
  createConditionalCache,
  fetchTextConditionally,
  parseRetryAfter,
} from "../desktop/update-conditional.mjs";
import {
  MOSA_ANNOUNCEMENTS_URL,
  MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL,
  MOSA_UPDATE_FEED_URL,
  checkForMosaUpdate,
  updateChannelForDistribution,
} from "../desktop/update-service.mjs";
import { signReleaseManifest } from "../lib/release-manifest-signature.mjs";
import { fakeResponse, makeSigningKeys } from "./helpers/announcement-fixtures.mjs";

const URL_A = "https://example.test/releases/a.json";
const URL_B = "https://example.test/releases/b.json";

// A scripted fetch: each call takes the next response and records the request.
function scriptedFetch(responses) {
  const calls = [];
  const queue = [...responses];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, init });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

const identity = (text) => text;

test("Retry-After reads seconds or an HTTP date, and nothing else", () => {
  assert.equal(parseRetryAfter("120"), 120_000);
  assert.equal(parseRetryAfter(" 0 "), 0);
  assert.equal(parseRetryAfter("Fri, 25 Dec 2026 00:00:30 GMT", Date.UTC(2026, 11, 25, 0, 0, 0)), 30_000);
  assert.equal(parseRetryAfter("Fri, 25 Dec 2026 00:00:00 GMT", Date.UTC(2026, 11, 26)), 0, "a date in the past is no wait");
  for (const value of ["", "soon", "-5", "1e3", "12.5", null, undefined, 60]) assert.equal(parseRetryAfter(value), null, String(value));
});

test("failures are classified: 429 and 5xx slow down, 404 and others do not, no answer is the network", () => {
  const http = (status, retryAfterMs = null) => new UpdateFeedHttpError(status, { retryAfterMs });
  assert.deepEqual(classifyUpdateFeedError(http(429, 5000)), { kind: "throttle", status: 429, retryAfterMs: 5000 });
  for (const status of [500, 502, 503, 504, 599]) assert.equal(classifyUpdateFeedError(http(status)).kind, "throttle", String(status));
  for (const status of [301, 304, 400, 403, 404, 410, 499, 0]) assert.equal(classifyUpdateFeedError(http(status)).kind, "other", String(status));
  assert.equal(classifyUpdateFeedError(new UpdateFeedNetworkError(new TypeError("fetch failed"))).kind, "network");
  assert.equal(classifyUpdateFeedError(new Error("Update manifest is too large.")).kind, "other");
  assert.equal(classifyUpdateFeedError(undefined).kind, "other");
  assert.equal(http(503).message, "Update feed returned HTTP 503.", "the message older callers match on");
});

test("a 200 with an ETag is remembered and sent back as If-None-Match; a 304 reuses the body", async () => {
  const cache = createConditionalCache();
  const { fetchImpl, calls } = scriptedFetch([
    fakeResponse(200, "first body", { etag: "\"abc\"" }),
    fakeResponse(304, "", { etag: "\"abc\"" }),
    fakeResponse(200, "second body", { etag: "\"def\"" }),
    fakeResponse(304),
  ]);
  const read = () => fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: identity });

  const first = await read();
  assert.deepEqual([first.value, first.notModified], ["first body", false]);
  assert.equal(calls[0].headers["if-none-match"], undefined, "nothing to validate on the first read");

  const second = await read();
  assert.deepEqual([second.value, second.notModified], ["first body", true]);
  assert.equal(calls[1].headers["if-none-match"], "\"abc\"");

  const third = await read();
  assert.deepEqual([third.value, third.notModified], ["second body", false]);
  const fourth = await read();
  assert.deepEqual([fourth.value, fourth.notModified], ["second body", true]);
  assert.equal(calls[3].headers["if-none-match"], "\"def\"", "the newest validator is the one sent");

  for (const call of calls) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.redirect, "error");
    assert.equal(call.headers["cache-control"], "no-cache");
    assert.deepEqual(Object.keys(call.headers).filter((name) => !["accept", "cache-control", "if-none-match"].includes(name)), [], "no identifying header");
  }
});

test("the cache is per address and per process memory only", async () => {
  const cache = createConditionalCache();
  const { fetchImpl, calls } = scriptedFetch([
    fakeResponse(200, "a", { etag: "\"a1\"" }),
    fakeResponse(200, "b", { etag: "\"b1\"" }),
    fakeResponse(304),
  ]);
  await fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: identity });
  await fetchTextConditionally({ url: URL_B, fetchImpl, cache, maxBytes: 1000, parse: identity });
  assert.equal(calls[1].headers["if-none-match"], undefined, "another address never borrows a validator");
  const again = await fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: identity });
  assert.equal(again.value, "a");
  assert.equal(calls[2].headers["if-none-match"], "\"a1\"");
  assert.equal(cache.size, 2);
  cache.clear();
  assert.equal(cache.size, 0);
});

test("a body the caller rejects is never cached, and a rejected reuse drops the entry", async () => {
  const cache = createConditionalCache();
  const validate = (text) => {
    if (text === "bad") throw new Error("verification failed");
    return text;
  };
  const { fetchImpl, calls } = scriptedFetch([
    fakeResponse(200, "bad", { etag: "\"bad\"" }),
    fakeResponse(200, "good", { etag: "\"good\"" }),
    fakeResponse(304),
    fakeResponse(200, "fresh", { etag: "\"fresh\"" }),
  ]);
  await assert.rejects(fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: validate }), /verification failed/);
  assert.equal(cache.size, 0, "a damaged 200 cannot pin its ETag");

  await fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: validate });
  assert.equal(cache.size, 1);

  // The reused body now fails (for example the trusted keys changed): it is dropped.
  await assert.rejects(
    fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: () => { throw new Error("no longer trusted"); } }),
    /no longer trusted/,
  );
  assert.equal(calls[2].headers["if-none-match"], "\"good\"");
  assert.equal(cache.size, 0);
  await fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: validate });
  assert.equal(calls[3].headers["if-none-match"], undefined, "the next read is unconditional again");
});

test("a 200 without an ETag clears the entry; responses without headers still work", async () => {
  const cache = createConditionalCache();
  cache.set(URL_A, { etag: "\"old\"", text: "old" });
  const { fetchImpl } = scriptedFetch([{ status: 200, ok: true, text: async () => "no validator" }]);
  const result = await fetchTextConditionally({ url: URL_A, fetchImpl, cache, maxBytes: 1000, parse: identity });
  assert.equal(result.value, "no validator");
  assert.equal(cache.size, 0);
});

test("HTTP, network and size failures carry what the scheduler needs", async () => {
  const cache = createConditionalCache();
  const failing = (response) => fetchTextConditionally({ url: URL_A, fetchImpl: scriptedFetch([response]).fetchImpl, cache, maxBytes: 10, parse: identity });

  await assert.rejects(failing(fakeResponse(503, "", { "retry-after": "90" })), (error) => {
    assert.ok(error instanceof UpdateFeedHttpError);
    assert.equal(error.status, 503);
    assert.equal(error.retryAfterMs, 90_000);
    return true;
  });
  await assert.rejects(failing(fakeResponse(404)), (error) => error instanceof UpdateFeedHttpError && error.status === 404 && error.retryAfterMs === null);
  await assert.rejects(failing(new TypeError("fetch failed")), (error) => error instanceof UpdateFeedNetworkError && /fetch failed/.test(error.message));
  await assert.rejects(failing({ status: 200, ok: true, text: async () => { throw new Error("socket closed"); } }), UpdateFeedNetworkError);
  await assert.rejects(failing(fakeResponse(200, "x".repeat(11))), /too large/);
  // A 304 for a request that carried no validator is not an answer.
  await assert.rejects(failing(fakeResponse(304)), (error) => error instanceof UpdateFeedHttpError && error.status === 304);
});

test("a stalled request is aborted at the timeout and reads as a network failure", async () => {
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
  await assert.rejects(
    fetchTextConditionally({ url: URL_A, fetchImpl, timeoutMs: 20, maxBytes: 10, parse: identity }),
    UpdateFeedNetworkError,
  );
});

// --- the manifest reader on top of it --------------------------------------------

const keys = makeSigningKeys();
const manifestText = JSON.stringify(signReleaseManifest({
  version: "0.3.21",
  publishedAt: "2026-12-20T18:00:00.000Z",
  notes: { zh: "修复问题", en: "Fixes" },
}, { privateKey: keys.privateKey }));

test("the update check reuses a 304 body, verifies it again, and reports the same release", async () => {
  const conditional = createConditionalCache();
  const { fetchImpl, calls } = scriptedFetch([
    fakeResponse(200, manifestText, { etag: "\"m1\"" }),
    fakeResponse(304),
  ]);
  const check = (trust = keys.trust) => checkForMosaUpdate({
    currentVersion: "0.3.20", releaseManifestTrust: trust, fetchImpl, conditional,
  });
  const first = await check();
  const second = await check();
  assert.equal(first.updateAvailable, true);
  assert.deepEqual(second, first);
  assert.equal(calls[0].url, MOSA_UPDATE_FEED_URL, "no query string: nothing identifies the installation");
  assert.equal(calls[1].headers["if-none-match"], "\"m1\"");

  // The reused body is verified against the keys of the moment, not trusted for being cached.
  const { fetchImpl: laterFetch } = scriptedFetch([fakeResponse(304)]);
  await assert.rejects(
    checkForMosaUpdate({
      currentVersion: "0.3.20", releaseManifestTrust: makeSigningKeys().trust, fetchImpl: laterFetch, conditional,
    }),
    /signature key is not trusted/,
  );
  assert.equal(conditional.size, 0);
});

test("without a cache the update check sends no validator and reads the feed fresh", async () => {
  const { fetchImpl, calls } = scriptedFetch([fakeResponse(200, manifestText, { etag: "\"m1\"" }), fakeResponse(200, manifestText, { etag: "\"m1\"" })]);
  await checkForMosaUpdate({ currentVersion: "0.3.20", releaseManifestTrust: keys.trust, fetchImpl });
  await checkForMosaUpdate({ currentVersion: "0.3.20", releaseManifestTrust: keys.trust, fetchImpl });
  assert.equal(calls[1].headers["if-none-match"], undefined);
});

test("each distribution reads its own announcements address, next to its feed", () => {
  assert.equal(updateChannelForDistribution("production").announcementsUrl, MOSA_ANNOUNCEMENTS_URL);
  assert.equal(updateChannelForDistribution("preview").announcementsUrl, MOSA_ANNOUNCEMENTS_URL);
  assert.equal(updateChannelForDistribution(null).announcementsUrl, MOSA_ANNOUNCEMENTS_URL);
  assert.equal(updateChannelForDistribution("development").announcementsUrl, MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL);
  assert.equal(MOSA_ANNOUNCEMENTS_URL, "https://gravityport.azhuilab.com/releases/gravityport/announcements.json");
  assert.equal(MOSA_DEVELOPMENT_ANNOUNCEMENTS_URL, "https://gravityport.azhuilab.com/releases/gravityport-dev/announcements.json");
});
