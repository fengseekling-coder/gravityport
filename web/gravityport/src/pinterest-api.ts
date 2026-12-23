/**
 * Pinterest data layer — independent of React.
 *
 * Provides types, API functions, connection flow, paging, and error messages.
 * All requests route through mosa-api.ts requestJson.
 */

import { requestJson } from "./mosa-api.js";
import { desktopAPI } from "./desktop.js";

const e = encodeURIComponent;

// ============================================================================
// Types
// ============================================================================

export type PinterestStatus = {
  connected: boolean;
  username?: string;
  needsReconnect?: boolean;
};

export type PinterestBoard = {
  id: string;
  name: string;
  description: string;
  privacy: string;
  pin_count: number;
  cover_url: string;
};

/** A Pin video address the server let through (0 = unknown dimension or duration). */
export type PinterestPinVideo = {
  url: string;
  kind: "mp4" | "hls";
  width: number;
  height: number;
  duration_ms: number;
};

export type PinterestPin = {
  id: string;
  title: string;
  description: string;
  link: string;
  pin_url: string;
  board_id: string;
  created_at: string;
  media_type: string;
  /** Total images in a multiple_images Pin. Only its lead image is delivered. */
  image_count?: number;
  /** What the Pin shows first: a video for video and multiple_videos Pins, and for multiple_mixed Pins that open on a video. */
  lead_media_type: "image" | "video";
  /** Still of the lead item (a video's cover for a video lead). */
  image: { url: string; width: number; height: number } | null;
  thumbnail: { url: string; width: number; height: number } | null;
  /** Playable address of the Pin's video, when Pinterest provides one. */
  video: PinterestPinVideo | null;
  video_cover_url: string;
  /** The Pin this one was saved from; "" for an original. */
  source_pin_id: string;
};

export type PinterestPage<T> = {
  items: T[];
  bookmark: string;
};

// ============================================================================
// API Functions
// ============================================================================

export async function fetchPinterestStatus(signal?: AbortSignal): Promise<PinterestStatus> {
  const data = await requestJson<PinterestStatus>("/api/pinterest/status", { signal });
  return data || { connected: false };
}

export async function disconnectPinterest(): Promise<void> {
  // 任务 359：断开失败有自己的文案（SET-07x），不再落进「加载内容失败」兜底。
  try {
    await requestJson<{ ok?: boolean }>("/api/pinterest/disconnect", { method: "POST" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error
    const coded = error as { code?: string }
    if (!coded.code) coded.code = "PINTEREST_DISCONNECT_FAILED"
    throw error
  }
}

export async function listPinterestBoards(
  bookmark = "",
  signal?: AbortSignal
): Promise<PinterestPage<PinterestBoard>> {
  const params = new URLSearchParams();
  if (bookmark) params.set("bookmark", bookmark);
  const data = await requestJson<{ items?: unknown; bookmark?: unknown }>(
    `/api/pinterest/boards${params.toString() ? "?" + params : ""}`,
    { signal }
  );
  return normalizePinterestPage(data, normalizeBoard);
}

export async function listPinterestBoardPins(
  boardId: string,
  bookmark = "",
  signal?: AbortSignal
): Promise<PinterestPage<PinterestPin>> {
  if (!/^\d{1,32}$/.test(boardId)) {
    const error = new Error("Invalid board ID");
    (error as Error & { code?: string }).code = "PINTEREST_BAD_ID";
    throw error;
  }

  const params = new URLSearchParams();
  if (bookmark) params.set("bookmark", bookmark);
  const data = await requestJson<{ items?: unknown; bookmark?: unknown }>(
    `/api/pinterest/boards/${e(boardId)}/pins${params.toString() ? "?" + params : ""}`,
    { signal }
  );
  return normalizePinterestPage(data, normalizePin);
}

export async function startPinterestConnect(): Promise<{ opened: true }> {
  const response = await requestJson<{ authorizeUrl?: string }>("/api/pinterest/connect", {
    method: "POST",
  });
  const authorizeUrl = response?.authorizeUrl;
  if (!authorizeUrl) throw new Error("No authorize URL returned");

  // Validate URL
  let url: URL;
  try {
    url = new URL(authorizeUrl);
  } catch {
    const error = new Error("Invalid authorize URL");
    (error as Error & { code?: string }).code = "PINTEREST_BAD_AUTHORIZE_URL";
    throw error;
  }

  if (url.protocol !== "https:") {
    const error = new Error("Invalid authorize URL protocol");
    (error as Error & { code?: string }).code = "PINTEREST_BAD_AUTHORIZE_URL";
    throw error;
  }

  if (url.hostname !== "www.pinterest.com") {
    const error = new Error("Invalid authorize URL host");
    (error as Error & { code?: string }).code = "PINTEREST_BAD_AUTHORIZE_URL";
    throw error;
  }

  if (url.pathname !== "/oauth/") {
    const error = new Error("Invalid authorize URL path");
    (error as Error & { code?: string }).code = "PINTEREST_BAD_AUTHORIZE_URL";
    throw error;
  }

  // Try to open
  const desktop = desktopAPI();
  if (desktop?.openPinterestAuthorize) {
    const result = await desktop.openPinterestAuthorize(authorizeUrl);
    if (!result?.ok) {
      const error = new Error("Failed to open authorization page");
      (error as Error & { code?: string }).code = "PINTEREST_OPEN_FAILED";
      throw error;
    }
  } else {
    const opened = window.open(authorizeUrl, "_blank", "noopener,noreferrer");
    if (!opened) {
      const error = new Error("Failed to open authorization page");
      (error as Error & { code?: string }).code = "PINTEREST_OPEN_FAILED";
      throw error;
    }
  }

  return { opened: true };
}

export async function waitForPinterestConnection({
  intervalMs = 2000,
  timeoutMs = 5 * 60_000,
  signal,
  fetchStatus = fetchPinterestStatus,
  sleep,
}: {
  intervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchStatus?: (signal?: AbortSignal) => Promise<PinterestStatus>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
} = {}): Promise<PinterestStatus> {
  const startTime = Date.now();
  const defaultSleep = async (ms: number, sig?: AbortSignal) => {
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timeout);
        reject(new DOMException("Aborted", "AbortError"));
      };
      // Drop the listener once the wait ends so a long poll does not pile up
      // one abort listener per round on the caller's signal.
      const timeout = setTimeout(() => {
        sig?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      sig?.addEventListener("abort", onAbort, { once: true });
    });
  };
  const sleepFn = sleep || defaultSleep;

  for (;;) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    try {
      const status = await fetchStatus(signal);
      // An expired authorization still reports connected (the stale token is
      // on disk) together with needsReconnect; returning on that would end
      // the wait before the user has authorized again.
      if (status?.connected && !status.needsReconnect) {
        return status;
      }
    } catch (error) {
      // Single poll error does not interrupt; continue next round
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
    }

    const elapsed = Date.now() - startTime;
    if (elapsed >= timeoutMs) {
      const error = new Error("Connection timeout");
      (error as Error & { code?: string }).code = "PINTEREST_CONNECT_TIMEOUT";
      throw error;
    }

    try {
      await sleepFn(intervalMs, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      throw error;
    }
  }
}

// ============================================================================
// Pager
// ============================================================================

export type PinterestPagerState<T> = {
  items: T[];
  loading: boolean;
  done: boolean;
  error: Error | null;
};

export function createPinterestPager<T extends { id: string }>(
  fetchPage: (bookmark: string, signal: AbortSignal) => Promise<PinterestPage<T>>
) {
  let items: T[] = [];
  let loading = false;
  let done = false;
  let error: Error | null = null;
  let lastBookmark = "";
  let generation = 0;
  let disposed = false;
  let currentRequest: Promise<void> | null = null;
  let currentController: AbortController | null = null;
  const listeners = new Set<(state: PinterestPagerState<T>) => void>();

  function notifyListeners() {
    const state = { items, loading, done, error };
    listeners.forEach((listener) => listener(state));
  }

  function state(): PinterestPagerState<T> {
    return { items, loading, done, error };
  }

  /** Abort whatever is in flight, clear the list and fetch page one. */
  function loadFirst(): Promise<void> {
    if (disposed) return Promise.resolve();
    generation++;
    if (currentController) {
      currentController.abort();
    }
    items = [];
    lastBookmark = "";
    done = false;
    error = null;
    loading = false;
    currentRequest = null;
    currentController = null;
    return loadMore();
  }

  /**
   * Fetch the next page. The automatic callers (the scroll sentinel, viewer
   * navigation) come through here, so a page that failed is not fetched again
   * until retry(). Otherwise each failure re-renders the list, the sentinel is
   * observed anew and fires at once, and a refused request repeats without
   * end while the message flickers (2026-12-09, a 403 on the board list).
   */
  function loadMore(): Promise<void> {
    if (disposed || done || loading || error) {
      return currentRequest || Promise.resolve();
    }

    const gen = generation;
    const controller = new AbortController();
    currentController = controller;

    const request = (async () => {
      try {
        loading = true;
        error = null;
        notifyListeners();

        const page = await fetchPage(lastBookmark, controller.signal);
        if (gen !== generation) return; // Response from old generation

        // A new array every time: subscribers keep the one they were handed
        // (PinterestView memoizes the visible boards on it), so appending to
        // it in place would leave them showing the list as it was before this
        // page arrived (2026-12-09: "no boards" once a real request finished
        // after the loading render).
        const newItems = Array.isArray(page?.items) ? page.items : [];
        const merged = items.slice();
        const seenIds = new Set<string>(merged.map((item) => item.id));
        for (const item of newItems) {
          if (!seenIds.has(item.id)) {
            merged.push(item);
            seenIds.add(item.id);
          }
        }
        items = merged;

        lastBookmark = typeof page?.bookmark === "string" ? page.bookmark : "";
        done = !lastBookmark;
        error = null;
      } catch (err) {
        // A failure from a superseded generation (aborted or not) must not
        // surface as an error on the list that replaced it.
        if (gen !== generation) return;
        error = err instanceof Error ? err : new Error(String(err));
      } finally {
        if (gen === generation) {
          loading = false;
          currentRequest = null;
          notifyListeners();
        }
      }
    })();

    currentRequest = request;
    return request;
  }

  /** The retry button: fetch the page that failed again, keeping what loaded. */
  function retry(): Promise<void> {
    if (disposed || loading) {
      return currentRequest || Promise.resolve();
    }
    error = null;
    return loadMore();
  }

  function subscribe(listener: (state: PinterestPagerState<T>) => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * Abort the in-flight request, drop every listener, and freeze the pager:
   * late responses from a disposed pager never land and it never fetches
   * again. Used when a board view goes away so an old board's results cannot
   * bleed into a new board's pager.
   */
  function dispose() {
    if (disposed) return;
    disposed = true;
    generation++;
    if (currentController) {
      currentController.abort();
      currentController = null;
    }
    currentRequest = null;
    loading = false;
    done = true;
    error = null;
    items = [];
    listeners.clear();
  }

  return { state, loadFirst, loadMore, retry, subscribe, dispose };
}

// ============================================================================
// Error Messages
// ============================================================================

export function pinterestErrorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") {
    return "";
  }

  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;

  // 任务 359：错误文字照定稿（文案审查 SET-07m~x）。中文键在
  // pinterest-strings.ts 里有对应英文。
  const messages: Record<string, string> = {
    PINTEREST_NOT_CONNECTED: "尚未连接 Pinterest",
    PINTEREST_RECONNECT_REQUIRED: "Pinterest 授权已失效。请重新连接。",
    PINTEREST_ACCESS_DENIED: "Pinterest 未允许读取此账号。个人账号需先转为企业账号。",
    PINTEREST_RATE_LIMITED: "Pinterest 请求过于频繁，请稍后重试。",
    PINTEREST_PORT_MISMATCH: "无法连接 Pinterest。本机服务所用的端口已被占用。",
    PINTEREST_UNAVAILABLE: "无法连接 Pinterest。连接服务暂不可用，请稍后重试。",
    PINTEREST_UNREACHABLE: "无法连接 Pinterest。请检查网络连接。",
    PINTEREST_BAD_ID: "无法打开画板。画板链接无效。",
    PINTEREST_BAD_AUTHORIZE_URL: "无法打开 Pinterest 授权页面。",
    PINTEREST_OPEN_FAILED: "无法打开 Pinterest 授权页面。",
    PINTEREST_CONNECT_TIMEOUT: "Pinterest 授权超时，请重试。",
    PINTEREST_DISCONNECT_FAILED: "无法断开 Pinterest。请稍后重试。",
  };

  if (typeof code === "string" && Object.prototype.hasOwnProperty.call(messages, code)) {
    return messages[code];
  }

  return "无法加载 Pinterest 内容。";
}

// ============================================================================
// Helpers
// ============================================================================

function normalizePinterestPage<T>(
  data: unknown,
  normalize: (item: unknown) => T
): PinterestPage<T> {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const items = Array.isArray(obj.items)
    ? obj.items.map(normalize)
    : [];
  const bookmark = typeof obj.bookmark === "string" ? obj.bookmark : "";
  return { items, bookmark };
}

function normalizeBoard(item: unknown): PinterestBoard {
  const obj = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
  return {
    id: String(obj.id || ""),
    name: String(obj.name || ""),
    description: String(obj.description || ""),
    privacy: String(obj.privacy || ""),
    pin_count: Number(obj.pin_count || 0),
    cover_url: String(obj.cover_url || ""),
  };
}

/** A positive finite number, else 0. */
function finiteDimension(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Structural checks only. Which hosts may serve a Pin video is decided by the
 * server's allowlist and enforced by CSP media-src; the renderer does not
 * repeat the host rule.
 */
function normalizePinVideo(value: unknown): PinterestPinVideo | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.url !== "string" || !obj.url) return null;
  return {
    url: obj.url,
    kind: obj.kind === "hls" ? "hls" : "mp4",
    width: finiteDimension(obj.width),
    height: finiteDimension(obj.height),
    duration_ms: finiteDimension(obj.duration_ms),
  };
}

/** The Pin shows a video first (its grid card carries the video badge). */
export function isPinterestVideoPin(pin: PinterestPin): boolean {
  return pin.lead_media_type === "video";
}

/**
 * The Pin menu offers 复制图片: the desktop clipboard bridge is there
 * (`hasRemoteClipboard`), the Pin shows an image first (a video Pin's still
 * is only its cover) and it has a still to copy.
 */
export function canCopyPinterestImage(pin: PinterestPin, hasRemoteClipboard: boolean): boolean {
  return hasRemoteClipboard && !isPinterestVideoPin(pin) && Boolean(pin.image?.url || pin.thumbnail?.url);
}

function normalizePin(item: unknown): PinterestPin {
  const obj = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
  const image = obj.image && typeof obj.image === "object" ? (obj.image as Record<string, unknown>) : null;
  const thumbnail = obj.thumbnail && typeof obj.thumbnail === "object" ? (obj.thumbnail as Record<string, unknown>) : null;

  return {
    id: String(obj.id || ""),
    title: String(obj.title || ""),
    description: String(obj.description || ""),
    link: String(obj.link || ""),
    pin_url: String(obj.pin_url || ""),
    board_id: String(obj.board_id || ""),
    created_at: String(obj.created_at || ""),
    media_type: String(obj.media_type || ""),
    ...(obj.media_type === "multiple_images" && typeof obj.image_count === "number" && Number.isSafeInteger(obj.image_count)
      ? { image_count: obj.image_count } : {}),
    lead_media_type: obj.lead_media_type === "video" ? "video" : "image",
    image: image
      ? {
          url: String(image.url || ""),
          width: Number(image.width || 0),
          height: Number(image.height || 0),
        }
      : null,
    thumbnail: thumbnail
      ? {
          url: String(thumbnail.url || ""),
          width: Number(thumbnail.width || 0),
          height: Number(thumbnail.height || 0),
        }
      : null,
    video: normalizePinVideo(obj.video),
    video_cover_url: String(obj.video_cover_url || ""),
    source_pin_id: String(obj.source_pin_id || ""),
  };
}
