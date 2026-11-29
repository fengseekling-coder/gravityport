/**
 * Pinterest Pin images copied to the system clipboard (2026-11-28).
 *
 * Pinterest's developer terms forbid storing anything fetched through its API
 * but allow handing it to the person whose account it came from. The Pin
 * viewer's 复制图片 therefore fetches the image in memory, decodes it and puts
 * it on the clipboard: nothing is written to disk. The gate is deliberately
 * narrow — https on Pinterest's image CDN only, before and after redirects,
 * bounded in size and time — so the renderer cannot turn it into a general
 * fetch-anything bridge.
 */

export const REMOTE_IMAGE_MAX_BYTES = 30 * 1024 * 1024;
export const REMOTE_IMAGE_TIMEOUT_MS = 15_000;
const ALLOWED_HOSTS = new Set(["i.pinimg.com"]);

/** { ok: true, href } for an allowed Pin image URL, else { ok: false }. */
export function remoteClipboardImageUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return { ok: false };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return { ok: false };
  if (!ALLOWED_HOSTS.has(parsed.hostname)) return { ok: false };
  return { ok: true, href: parsed.href };
}

/**
 * Fetch an allowed image into memory. Throws an Error whose `code` is one of
 * invalid / timeout / http / not-image / too-large / network.
 */
export async function fetchRemoteImageBytes(url, {
  fetch,
  maxBytes = REMOTE_IMAGE_MAX_BYTES,
  timeoutMs = REMOTE_IMAGE_TIMEOUT_MS,
} = {}) {
  const fail = (code) => Object.assign(new Error(code), { code });
  const target = remoteClipboardImageUrl(url);
  if (!target.ok) throw fail("invalid");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetch(target.href, { signal: controller.signal, credentials: "omit", cache: "no-store" });
    } catch {
      throw fail(controller.signal.aborted ? "timeout" : "network");
    }
    // A redirect must land on the same CDN.
    if (response.url && !remoteClipboardImageUrl(response.url).ok) throw fail("invalid");
    if (!response.ok) throw fail("http");
    const type = String(response.headers.get("content-type") || "").toLowerCase();
    if (!type.startsWith("image/")) throw fail("not-image");
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > maxBytes) throw fail("too-large");
    const chunks = [];
    let total = 0;
    try {
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw fail("too-large");
          }
          chunks.push(Buffer.from(value));
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        total = buffer.byteLength;
        if (total > maxBytes) throw fail("too-large");
        chunks.push(buffer);
      }
    } catch (error) {
      if (error?.code) throw error;
      throw fail(controller.signal.aborted ? "timeout" : "network");
    }
    return Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
  }
}
