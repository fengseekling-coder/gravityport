/**
 * Pinterest (pinterest.com and its country domains) adapter — manual saves
 * only (2026-11-28). The user right-clicks a Pin image and picks
 * 保存图片到 GravityPort; nothing is captured automatically, nothing is
 * observed while browsing, and nothing is read beyond that image and the Pin
 * page it belongs to. The page shows /236x/ or /736x/ renditions from
 * i.pinimg.com; the extension background fetches the /originals/ file
 * (falling back to /736x/, marked as a preview). Pinterest images are not AI generations: the
 * capture carries no prompt and records no generation.
 */
(() => {
  const providerPolicy = globalThis.MosaProviderPolicy;
  if (!providerPolicy) return;

  const IMAGE_HOST = "i.pinimg.com";
  // i.pinimg.com/<size>/ab/cd/ef/<32 hex>.<ext>; the hash names the image
  // itself, so the same picture saved from two Pins is one asset.
  const IMAGE_FILE_PATTERN = /^([0-9a-f]{32})\.(jpe?g|png|webp|gif)$/i;
  const PIN_PATH_PATTERN = /^\/pin\/([0-9A-Za-z_-]{1,64})\/?/;

  let lastContextImage = null;
  let toastTimer = null;

  function parsePinImageUrl(value) {
    const raw = String(value || "").trim();
    if (!raw.startsWith("https://")) return null;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.hostname.toLowerCase() !== IMAGE_HOST) return null;
    const segments = url.pathname.split("/").filter(Boolean);
    const file = IMAGE_FILE_PATTERN.exec(segments[segments.length - 1] || "");
    if (!file || segments.length < 2) return null;
    return { url: url.href, hash: file[1].toLowerCase() };
  }

  function sameImage(img, info) {
    if (!(img instanceof HTMLImageElement)) return false;
    const urls = [img.currentSrc, img.src, ...String(img.srcset || "").split(",").map((part) => part.trim().split(/\s+/)[0])];
    return urls.some((candidate) => parsePinImageUrl(candidate)?.hash === info.hash);
  }

  // The Pin the image belongs to: this page when it is a Pin page, otherwise
  // the nearest enclosing Pin link (grids on boards, search and home).
  function pinPageUrl(img) {
    const here = PIN_PATH_PATTERN.exec(location.pathname);
    if (here) return `${location.origin}/pin/${here[1]}/`;
    const link = img?.closest?.('a[href*="/pin/"]');
    if (!link) return "";
    try {
      const url = new URL(link.getAttribute("href") || "", location.href);
      const match = PIN_PATH_PATTERN.exec(url.pathname);
      if (!match || providerPolicy.providerForPageUrl(url.href) !== "pinterest") return "";
      return `${url.origin}/pin/${match[1]}/`;
    } catch {
      return "";
    }
  }

  function showToast(message, isError = false, durationMs = 3600) {
    let toast = document.getElementById("mosa-provider-capture-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "mosa-provider-capture-toast";
      Object.assign(toast.style, {
        position: "fixed",
        right: "20px",
        bottom: "20px",
        zIndex: "2147483647",
        maxWidth: "360px",
        padding: "10px 12px",
        borderRadius: "10px",
        font: "13px/1.45 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif",
        boxShadow: "0 8px 30px rgba(0,0,0,.22)",
        color: "#fff",
      });
      (document.body || document.documentElement).appendChild(toast);
    }
    toast.replaceChildren(document.createTextNode(String(message || "")));
    toast.style.background = isError ? "#991b1b" : "#18181b";
    toast.setAttribute("role", isError ? "alert" : "status");
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = durationMs > 0 ? setTimeout(() => { toast.hidden = true; }, durationMs) : null;
  }

  // Same mapping as the other adapters: background and server wording stays in
  // diagnostics, the page shows the product sentence.
  function friendlyCaptureError(message) {
    const text = String(message || "");
    const rules = [
      [/exceeds GravityPort capture size limit|exceeds the supported size limit|Image exceeds 15 MiB limit/, "无法保存：图片超过 15 MB 上限"],
      [/Pinterest original/, "无法保存：未获取到这张图的原图，请稍后重试"],
      [/Unsupported web (image|video) provider|Unsupported web capture provider/, "无法保存：请更新 GravityPort 后重试"],
      [/Unauthorized web capture token/, "无法保存：与 GravityPort 的连接已失效，请重新打开 GravityPort 后重试"],
      [/Web capture is disabled until/, "无法保存：GravityPort 未启用浏览器扩展收录"],
      [/Image exceeds \d+ pixel limit/, "无法保存：图片尺寸超过上限"],
      [/Image bytes are invalid/, "无法保存：图片数据无效或不完整"],
      [/Web capture is busy/, "GravityPort 正忙，请稍后重试"],
      [/GravityPort returned non-JSON \((\d+)\)/, "无法保存：GravityPort 返回了无法识别的内容（HTTP $1）。请更新 GravityPort 后重试。"],
      [/GravityPort ingest failed \((\d+)\)/, "无法保存：GravityPort 返回错误（HTTP $1）"],
      [/Extension context invalidated|Receiving end does not exist/, "扩展已更新，请刷新此页面后重试"],
      [/Unknown extension error/, "无法保存：扩展出现未知错误"],
    ];
    // The whole message becomes the product sentence (only HTTP codes carry over).
    for (const [pattern, replacement] of rules) {
      const match = pattern.exec(text);
      if (match) return match[0].replace(pattern, replacement);
    }
    return text;
  }

  async function saveImage(info) {
    const img = sameImage(lastContextImage, info)
      ? lastContextImage
      : Array.from(document.images || []).find((candidate) => sameImage(candidate, info)) || null;
    let original = null;
    try {
      original = await chrome.runtime.sendMessage({ type: "mosa.fetchPinterestOriginal", imageUrl: info.url });
    } catch (error) {
      original = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!original?.ok || typeof original.imageBase64 !== "string" || !original.imageBase64) {
      return { ok: false, error: original?.error || "Pinterest original download failed." };
    }
    const payload = {
      provider: "pinterest",
      mediaKind: "image",
      mimeType: original.mimeType || "image/jpeg",
      imageBase64: original.imageBase64,
      pageUrl: pinPageUrl(img) || location.href,
      providerAssetId: info.hash,
      sourceMediaUrl: info.url,
      finalMediaUrl: original.finalUrl || info.url,
      mediaVariant: original.variant === "original" ? "original" : "preview",
      promptStatus: "not-available",
      promptSource: "provider-visible-image",
      captureMode: "manual",
      capturedAt: new Date().toISOString(),
      generationStatus: "unknown",
    };
    const response = await chrome.runtime.sendMessage({ type: "mosa.ingest", payload });
    return response || { ok: false };
  }

  document.addEventListener("contextmenu", (event) => {
    const target = event.target;
    lastContextImage = target instanceof HTMLImageElement ? target : null;
  }, true);

  chrome.runtime?.onMessage?.addListener?.((message, _sender, sendResponse) => {
    if (!message || !["mosa.capture.saveImageWithPrompt", "mosa.capture.saveVideoWithPrompt"].includes(message.type)) return false;
    (async () => {
      if (message.type === "mosa.capture.saveVideoWithPrompt") {
        const text = "无法保存：Pinterest 目前只支持保存图片";
        showToast(text, true);
        sendResponse({ ok: false, error: text });
        return;
      }
      const info = parsePinImageUrl(message.imageUrl);
      if (!info) {
        const text = "无法保存：请在 Pin 的图片上右键";
        showToast(text, true);
        sendResponse({ ok: false, error: text });
        return;
      }
      const response = await saveImage(info);
      showToast(response?.ok ? "已保存到 GravityPort" : friendlyCaptureError(response?.error || "无法保存"), !response?.ok);
      sendResponse(response);
    })().catch((error) => {
      const errorText = friendlyCaptureError(error instanceof Error ? error.message : String(error));
      showToast(errorText, true);
      sendResponse({ ok: false, error: errorText });
    });
    return true;
  });
})();
