/**
 * The one rule for a remote media address the app loads or fetches from a
 * third-party CDN (Pinterest Pin images on the clipboard, Pinterest video
 * addresses shown in the viewer): https only, at most 2048 characters both as
 * given and once normalized (percent-encoding can make it longer), no
 * userinfo, no explicit port, and a hostname that is exactly one of
 * `allowedHosts` (no suffix or subdomain matching). Callers name their own
 * hosts; the rule itself lives only here.
 */

export const REMOTE_MEDIA_URL_MAX_LENGTH = 2048;

/**
 * @param {unknown} value - Address to check.
 * @param {ReadonlySet<string>|readonly string[]} allowedHosts - Exact hostnames.
 * @returns {{ ok: true, href: string } | { ok: false }}
 */
export function remoteMediaUrl(value, allowedHosts) {
  if (typeof value !== "string" || value.length === 0 || value.length > REMOTE_MEDIA_URL_MAX_LENGTH) return { ok: false };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return { ok: false };
  const allowed = allowedHosts instanceof Set ? allowedHosts.has(parsed.hostname) : Array.from(allowedHosts || []).includes(parsed.hostname);
  if (!allowed || parsed.href.length > REMOTE_MEDIA_URL_MAX_LENGTH) return { ok: false };
  return { ok: true, href: parsed.href };
}
