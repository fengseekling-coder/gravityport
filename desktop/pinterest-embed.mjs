/**
 * The one foreign page the main window may hold: Pinterest's official player
 * for a single Pin, in a sandboxed iframe of the viewer.
 *
 * Kept in its own module so tests can import the rules without booting
 * Electron. The page has no bridge: the preload runs in the main frame only
 * and every IPC handler refuses other frames (renderer-trust.mjs).
 */
import { externalLinkDecision } from "./open-external-link.mjs";

const EMBED_ORIGIN = "https://assets.pinterest.com";
const EMBED_PATH = "/ext/embed.html";
const PIN_HOSTS = new Set(["www.pinterest.com", "pinterest.com"]);

/** Where a sub-frame of the main window may go; everything else is refused. */
export function isPinterestEmbedUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.origin === EMBED_ORIGIN && parsed.pathname === EMBED_PATH && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

/**
 * A window the page asked for: the address to open in the system browser, or
 * "" for nothing. Only Pinterest's own pages, and only while the player is in
 * the window (`frameUrls`: the addresses of all its frames). The caller denies
 * the in-app window either way.
 */
export function pinterestEmbedLink(url, frameUrls) {
  if (!frameUrls.some(isPinterestEmbedUrl)) return "";
  const decision = externalLinkDecision(url);
  if (decision.action !== "open") return "";
  return PIN_HOSTS.has(new URL(decision.href).hostname) ? decision.href : "";
}
