// Shared GET helper for the two signed files the app reads from the release
// host: the update manifest and the announcements file. It adds what the
// frequent cadence needs and nothing else:
//   - conditional requests: a per-address ETag cache (in memory only) sends
//     If-None-Match and, on 304, hands back the previous body so the caller
//     verifies and parses it again exactly as if it had just arrived;
//   - typed failures: an HTTP status error that carries Retry-After and a
//     network error, so the scheduler can tell "slow down" from "offline".
// Nothing identifies the installation: no cookies, no query parameters, no
// extra headers beyond the cache validator.

export class UpdateFeedHttpError extends Error {
  constructor(status, { label = "Update feed", retryAfterMs = null } = {}) {
    super(`${label} returned HTTP ${status || 0}.`);
    this.name = "UpdateFeedHttpError";
    this.status = Number(status) || 0;
    this.retryAfterMs = retryAfterMs;
  }
}

export class UpdateFeedNetworkError extends Error {
  constructor(error, label = "Update feed") {
    super(`${label} request failed: ${error?.message || error}`, { cause: error });
    this.name = "UpdateFeedNetworkError";
  }
}

// Retry-After is either a number of seconds or an HTTP date. Anything else,
// negative values and absurdly large numbers read as "not given".
export function parseRetryAfter(value, now = Date.now()) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  if (/^\d{1,9}$/.test(text)) return Number(text) * 1000;
  // An HTTP date has a month name and a time of day; Date.parse alone also
  // reads stray strings such as "-5" or "12.5" as dates.
  if (!/[A-Za-z]{3}/.test(text) || !/\d{1,2}:\d{2}/.test(text)) return null;
  const date = Date.parse(text);
  if (!Number.isFinite(date)) return null;
  return Math.max(0, date - now);
}

// How the scheduler reads a failure. "throttle" (HTTP 429 or any 5xx) means the
// server asked to be called less often; "network" means no HTTP answer at all;
// everything else (a 404, a bad signature, a malformed file) is neither.
export function classifyUpdateFeedError(error) {
  if (error instanceof UpdateFeedHttpError) {
    if (error.status === 429 || (error.status >= 500 && error.status <= 599)) {
      return { kind: "throttle", status: error.status, retryAfterMs: error.retryAfterMs ?? null };
    }
    return { kind: "other", status: error.status, retryAfterMs: null };
  }
  if (error instanceof UpdateFeedNetworkError) return { kind: "network", status: 0, retryAfterMs: null };
  return { kind: "other", status: 0, retryAfterMs: null };
}

// Per-address validator cache. Only a body that the caller accepted (signature
// verified, parsed) is ever stored, so a damaged response can never be pinned
// by its ETag.
export function createConditionalCache({ maxEntries = 16 } = {}) {
  const entries = new Map();
  return {
    get(url) {
      return entries.get(url) ?? null;
    },
    set(url, entry) {
      entries.delete(url);
      entries.set(url, entry);
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    delete(url) {
      entries.delete(url);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

function headerValue(response, name) {
  try {
    const value = response?.headers?.get?.(name);
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

// GET `url` and return `parse(text)`. `parse` runs on every body, fresh or
// reused after a 304, and is where signature checks belong: a throw there
// leaves the cache without that body (and drops a reused one, so the next
// request is unconditional again).
export async function fetchTextConditionally({
  url,
  fetchImpl,
  cache = null,
  timeoutMs = 8_000,
  maxBytes,
  parse,
  label = "Update feed",
  tooLargeMessage = `${label} is too large.`,
} = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const cached = cache?.get(url) ?? null;
    const headers = { accept: "application/json", "cache-control": "no-cache" };
    if (cached?.etag) headers["if-none-match"] = cached.etag;

    let response;
    try {
      response = await fetchImpl(url, { method: "GET", headers, redirect: "error", signal: controller.signal });
    } catch (error) {
      throw new UpdateFeedNetworkError(error, label);
    }

    let text;
    let notModified = false;
    if (response?.status === 304 && cached) {
      text = cached.text;
      notModified = true;
    } else {
      if (!response?.ok) {
        throw new UpdateFeedHttpError(response?.status, {
          label,
          retryAfterMs: parseRetryAfter(headerValue(response, "retry-after")),
        });
      }
      try {
        text = await response.text();
      } catch (error) {
        throw new UpdateFeedNetworkError(error, label);
      }
      if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(tooLargeMessage);
    }

    let value;
    try {
      value = parse(text);
    } catch (error) {
      if (notModified) cache?.delete(url);
      throw error;
    }
    if (!notModified && cache) {
      const etag = headerValue(response, "etag").trim();
      if (etag) cache.set(url, { etag, text });
      else cache.delete(url);
    }
    return { value, text, notModified };
  } finally {
    clearTimeout(timeout);
  }
}
