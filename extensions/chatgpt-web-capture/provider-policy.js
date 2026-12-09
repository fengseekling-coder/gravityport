(function installMosaProviderPolicy(root) {
  const FLOW_PATH = /^\/(?:fx\/(?:(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})?)\/)?tools\/)?flow(?:\/|$)/;
  // Flow moved from labs.google/fx/... to its dedicated product domain. The
  // dedicated host is the Flow app itself (the same whole-host rule as the
  // Gemini and AI Studio hosts); labs.google keeps the explicit /flow route
  // gate because that host also serves unrelated Labs experiments.
  const FLOW_HOSTS = new Set(["labs.google", "flow.google.com"]);
  // The tRPC media redirect endpoint kept its procedure name across the
  // migration; only the /fx prefix may differ between the two Flow hosts.
  const FLOW_MEDIA_REDIRECT_PATHS = new Set([
    "/fx/api/trpc/media.getMediaUrlRedirect",
    "/api/trpc/media.getMediaUrlRedirect",
  ]);
  const VIDEO_PROVIDERS = new Set(["flow", "google-ai-studio", "jimeng", "midjourney"]);
  // Pinterest (2026-11-28): manual right-click saves only, never automatic.
  // The main site and its country domains; each entry also covers its
  // subdomains (www., jp., de., …). Keep in sync with manifest.json.
  const PINTEREST_DOMAINS = Object.freeze([
    "pinterest.com", "pinterest.co.uk", "pinterest.ca", "pinterest.com.au", "pinterest.de",
    "pinterest.fr", "pinterest.jp", "pinterest.es", "pinterest.it", "pinterest.ch",
    "pinterest.at", "pinterest.nz", "pinterest.ie", "pinterest.com.mx", "pinterest.pt",
    "pinterest.se", "pinterest.dk", "pinterest.cl", "pinterest.ph", "pinterest.co.kr",
  ]);
  const PINTEREST_DOCUMENT_PATTERNS = Object.freeze(PINTEREST_DOMAINS.map((domain) => `https://*.${domain}/*`));

  function isPinterestHost(host) {
    return PINTEREST_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  }

  function providerForPageUrl(value) {
    let url;
    try {
      url = new URL(String(value || ""));
    } catch {
      return "";
    }
    if (url.protocol !== "https:") return "";
    const host = url.hostname.toLowerCase();
    if (host === "chatgpt.com" || host === "chat.openai.com") return "chatgpt";
    if (host === "gemini.google.com") return "gemini";
    if (host === "aistudio.google.com") return "google-ai-studio";
    if (host === "flow.google.com") return "flow";
    if (host === "labs.google" && FLOW_PATH.test(url.pathname.toLowerCase())) return "flow";
    if (host === "jimeng.jianying.com") return "jimeng";
    if (host === "www.midjourney.com") return "midjourney";
    if (host === "www.lovart.ai") return "lovart";
    if (isPinterestHost(host)) return "pinterest";
    return "";
  }

  function isFlowMediaRedirectUrl(value) {
    let url;
    try {
      url = new URL(String(value || ""));
    } catch {
      return false;
    }
    return url.protocol === "https:"
      && FLOW_HOSTS.has(url.hostname.toLowerCase())
      && FLOW_MEDIA_REDIRECT_PATHS.has(url.pathname)
      && Boolean(url.searchParams.get("name"));
  }

  function supportsVideo(provider) {
    return VIDEO_PROVIDERS.has(String(provider || "").trim().toLowerCase());
  }

  // Flow's image editor (2026-12: /project/<id>/edit/<id> on flow.google.com,
  // the same tail under the /flow route on labs.google) paints the picture on
  // a canvas, so a right-click there is not on an image and Chrome offers no
  // image menu. The page-level menu item that saves the shown picture is
  // limited to these pages.
  const FLOW_EDITOR_PATH = /\/project\/[^/]+\/edit\/[^/]+\/?$/;
  const FLOW_EDITOR_DOCUMENT_PATTERNS = Object.freeze([
    "https://flow.google.com/project/*/edit/*",
    "https://labs.google/flow/project/*/edit/*",
    "https://labs.google/fx/*/flow/project/*/edit/*",
  ]);

  function isFlowEditorPageUrl(value) {
    if (providerForPageUrl(value) !== "flow") return false;
    try {
      return FLOW_EDITOR_PATH.test(new URL(String(value)).pathname);
    } catch {
      return false;
    }
  }

  root.MosaProviderPolicy = Object.freeze({
    FLOW_EDITOR_DOCUMENT_PATTERNS,
    FLOW_PATH,
    PINTEREST_DOCUMENT_PATTERNS,
    isFlowEditorPageUrl,
    isFlowMediaRedirectUrl,
    providerForPageUrl,
    supportsVideo,
  });
})(globalThis);
