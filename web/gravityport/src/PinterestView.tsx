/**
 * Pinterest main view, shown when the sidebar entry is clicked.
 *
 * PinterestView is the only component the app needs to mount; the exported
 * PinterestGuide / PinterestBoardGrid / PinterestPinGrid / PinterestPinDetail
 * are stateless presentational pieces kept separate so unit tests can render
 * them without network access. No library operations live here: nothing
 * draggable, and no Pinterest content ever reaches the asset library or
 * localStorage. A Pin can be selected (outline, shown in the gallery's right
 * column by App) and opened in the shared ImageViewer. Right-clicking a Pin
 * (card or viewer) hands it to App's context menu, which only opens and links
 * (buildPinterestPinMenu): Pinterest's API terms forbid storing its content.
 * A video Pin plays in the viewer straight from Pinterest's CDN when the API
 * supplied a playable address (pinViewerMedia); otherwise the viewer shows its
 * cover and says the video plays only on Pinterest.
 */

import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  createPinterestPager,
  fetchPinterestStatus,
  isPinterestVideoPin,
  listPinterestBoardPins,
  listPinterestBoards,
  pinterestErrorMessage,
  type PinterestBoard,
  type PinterestPagerState,
  type PinterestPin,
  type PinterestStatus,
} from "./pinterest-api.js";
import { layoutPinColumns, pinCardDimensions, pinImageCount, visiblePinterestBoards } from "./pinterest-layout.js";
import { neighbourAssetId } from "./gallery-keys.js";
import { pinterestFormat, pinterestText } from "./pinterest-strings.js";
import { usePinterestConnection } from "./use-pinterest-connection.js";
import { PinterestBusinessNote, PinterestConvertLink } from "./pinterest-links.js";
import type { Language } from "./i18n.js";
import Icon from "./Icon";
import ImageViewer from "./ImageViewer";
import { clearWarmedViewerPreviews } from "./viewer-preload.js";
import "./pinterest.css";

type BoardsPager = ReturnType<typeof createPinterestPager<PinterestBoard>>;
type PinsPager = ReturnType<typeof createPinterestPager<PinterestPin>>;

function errorCode(error: unknown): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "";
}

// ============================================================================
// Presentational components (props only, no fetching)
// ============================================================================

export type PinterestGuideProps = {
  language: Language;
  needsReconnect: boolean;
  connecting: boolean;
  error: string;
  onConnect: () => void;
  onCancel: () => void;
  onOpenSettings?: () => void;
};

export function PinterestGuide({
  language,
  needsReconnect,
  connecting,
  error,
  onConnect,
  onCancel,
  onOpenSettings,
}: PinterestGuideProps) {
  const t = (text: string) => pinterestText(text, language);
  return (
    <div className="pinterest-guide">
      {/* 任务 359（MAIN-32d）：引导页标题用名词短语，错误行另用带指令的整句。 */}
      <h2>{needsReconnect ? t("Pinterest 授权已失效") : t("连接 Pinterest")}</h2>
      <p>
        {t("浏览 Pinterest 企业账号里的画板和 Pin。")}
        {needsReconnect ? null : (
          <>
            <br />
            <PinterestBusinessNote language={language} />
          </>
        )}
      </p>
      {error ? <p className="pinterest-error-text">{error}</p> : null}
      <div className="pinterest-guide-actions">
        {connecting ? (
          <>
            <button type="button" className="pinterest-primary" disabled>{t("正在等待浏览器授权…")}</button>
            <button type="button" className="pinterest-secondary" onClick={onCancel}>{t("取消")}</button>
          </>
        ) : (
          <button type="button" className="pinterest-primary" onClick={onConnect}>
            {needsReconnect ? t("重新连接") : t("连接 Pinterest")}
          </button>
        )}
      </div>
      {needsReconnect && onOpenSettings ? (
        <button type="button" className="pinterest-link" onClick={onOpenSettings}>{t("打开设置")}</button>
      ) : null}
    </div>
  );
}

/** 重试, plus the conversion steps when Pinterest refused the account (a personal one). */
function PinterestErrorActions({ language, code, onRetry }: { language: Language; code: string; onRetry: () => void }) {
  const t = (text: string) => pinterestText(text, language);
  return (
    <div className="pinterest-error-actions">
      <button type="button" className="pinterest-secondary" onClick={onRetry}>{t("重试")}</button>
      {code === "PINTEREST_ACCESS_DENIED" ? <PinterestConvertLink language={language} /> : null}
    </div>
  );
}

export type PinterestBoardGridProps = {
  language: Language;
  boards: PinterestBoard[];
  columns?: number;
  loading: boolean;
  error: string;
  /** Code of the error behind `error`; an access denial also offers the conversion steps. */
  errorCode?: string;
  onOpenBoard: (board: PinterestBoard) => void;
  onRetry: () => void;
};

function isSecretBoard(board: PinterestBoard): boolean {
  const privacy = board.privacy.toUpperCase();
  return privacy === "SECRET" || privacy === "PROTECTED";
}

export function PinterestBoardGrid({
  language,
  boards,
  columns,
  loading,
  error,
  errorCode: code = "",
  onOpenBoard,
  onRetry,
}: PinterestBoardGridProps) {
  const t = (text: string) => pinterestText(text, language);
  if (boards.length === 0) {
    if (loading) {
      return <div className="pinterest-inline-state" role="status">{t("正在加载…")}</div>;
    }
    if (error) {
      return (
        <div className="pinterest-inline-state">
          <p className="pinterest-error-text">{error}</p>
          <PinterestErrorActions language={language} code={code} onRetry={onRetry} />
        </div>
      );
    }
    return <div className="pinterest-inline-state">{t("Pinterest 账号中没有画板。在 Pinterest 创建画板后将显示在此处。")}</div>;
  }
  return (
    <div
      className="pinterest-board-grid"
      style={columns ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } : undefined}
    >
      {error ? (
        <div className="pinterest-error-row" role="alert">
          <span>{error}</span>
          <PinterestErrorActions language={language} code={code} onRetry={onRetry} />
        </div>
      ) : null}
      {boards.map((board) => (
        <button
          type="button"
          key={board.id}
          className="pinterest-board-card"
          onClick={() => onOpenBoard(board)}
          draggable={false}
        >
          <span className="asset-card pinterest-board-cover">
            {board.cover_url ? (
              <img className="black-image" src={board.cover_url} alt="" draggable={false} loading="lazy" referrerPolicy="no-referrer" />
            ) : (
              <span className="black-image" aria-hidden="true" />
            )}
          </span>
          <span className="pinterest-board-meta">
            <span className="pinterest-board-name">{board.name}</span>
            {isSecretBoard(board) ? <span className="pinterest-badge">{t("私密")}</span> : null}
            <span>
              {board.pin_count === 1
                ? t("1 个 Pin")
                : pinterestFormat("{count} 个 Pin", { count: board.pin_count }, language)}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}

export type PinterestPinGridProps = {
  language: Language;
  columns: PinterestPin[][];
  loading: boolean;
  error: string;
  /** Code of the error behind `error`; an access denial also offers the conversion steps. */
  errorCode?: string;
  /** The selected Pin gets the gallery's selection outline. */
  selectedPinId?: string | null;
  onSelectPin?: (pin: PinterestPin) => void;
  /** Double-click: open the Pin in the shared viewer. */
  onOpenPin: (pin: PinterestPin) => void;
  /** Right-click: App's Pin context menu at the pointer. */
  onPinContextMenu?: (pin: PinterestPin, x: number, y: number) => void;
  onRetry: () => void;
};

/** The picture a Pin card shows (a video Pin's cover), also the viewer's first frame. */
function pinCardImage(pin: PinterestPin): string {
  if (isPinterestVideoPin(pin) && pin.video_cover_url) return pin.video_cover_url;
  return pin.thumbnail?.url || pin.image?.url || "";
}

/**
 * What the viewer shows for a Pin:
 * - "video": the Pin's video, played from the address Pinterest supplied,
 *   with the card's picture as the poster;
 * - "video-embed": a video Pin without a playable address — Pinterest's
 *   official player (`embedSrc`) over its cover. The player shows public Pins
 *   only, so on a private board it plays the Pin this one was saved from;
 * - "video-cover": a private board's Pin that was not saved from another — its
 *   cover, with a note that the video plays only on Pinterest;
 * - "image": the 1200x image over the card's thumbnail.
 * Sizes come from the video, then the still; 1 means unknown (the viewer
 * reads the size from the loaded media).
 */
export type PinViewerMedia = {
  mode: "video" | "video-embed" | "video-cover" | "image";
  src: string;
  /** "video-embed" only: the official player's page for this Pin. */
  embedSrc?: string;
  /** "video": the poster. Otherwise the underlay drawn until `src` has decoded ("" when it would be `src` itself). */
  cover: string;
  width: number;
  height: number;
};

/** Pinterest's official player page for a Pin id; "" for anything that is not one (digits only). */
export function pinEmbedSrc(id: string): string {
  return /^\d+$/.test(id) ? `https://assets.pinterest.com/ext/embed.html?id=${id}` : "";
}

export function pinViewerMedia(pin: PinterestPin, privateBoard = false): PinViewerMedia {
  const card = pinCardImage(pin);
  const sized = [pin.image, pin.thumbnail, pin.video].find((dims) => dims && dims.width > 0 && dims.height > 0) ?? null;
  const stillSize = { width: sized?.width || 1, height: sized?.height || 1 };
  if (isPinterestVideoPin(pin) && pin.video) {
    const video = pin.video;
    const size = video.width > 0 && video.height > 0 ? { width: video.width, height: video.height } : stillSize;
    return { mode: "video", src: video.url, cover: card, ...size };
  }
  const src = pin.image?.url || card;
  const embedSrc = isPinterestVideoPin(pin) && src ? pinEmbedSrc(privateBoard ? pin.source_pin_id : pin.id) : "";
  return {
    mode: embedSrc ? "video-embed" : isPinterestVideoPin(pin) ? "video-cover" : "image",
    src,
    ...(embedSrc ? { embedSrc } : {}),
    cover: card && card !== src ? card : "",
    ...stillSize,
  };
}

/** Board paging stops at either end. Warm only reachable image Pins, never videos. */
export function pinViewerPrefetchSrcs(pins: readonly PinterestPin[], index: number): string[] {
  const urls = new Set<string>();
  for (const step of [1, -1, 2, -2]) {
    const pin = pins[index + step];
    if (!pin || isPinterestVideoPin(pin)) continue;
    if (Math.abs(step) === 1 && pin.image?.url) urls.add(pin.image.url);
    const thumb = pinCardImage(pin);
    if (thumb) urls.add(thumb);
  }
  return [...urls];
}

export function pinImageCountText(pin: PinterestPin, language: Language): string {
  const count = pinImageCount(pin);
  return count ? pinterestFormat("共 {count} 张", { count }, language) : "";
}

function PinterestPinCard({
  pin,
  language,
  selected,
  onSelectPin,
  onOpenPin,
  onContextMenu,
}: {
  pin: PinterestPin;
  language: Language;
  selected: boolean;
  onSelectPin?: (pin: PinterestPin) => void;
  onOpenPin: (pin: PinterestPin) => void;
  onContextMenu?: (pin: PinterestPin, x: number, y: number) => void;
}) {
  const t = (text: string) => pinterestText(text, language);
  const src = pinCardImage(pin);
  const dims = pinCardDimensions(pin);
  const ratio = dims ? `${dims.width} / ${dims.height}` : "1 / 1";
  const countText = pinImageCountText(pin, language);
  // The title lives in the hover tooltip (tooltip.ts picks up `title`), never on the card.
  const card = (
    <button
      type="button"
      className={`asset-card pinterest-pin-card${selected ? " asset-selected" : ""}`}
      data-asset-id={pin.id}
      style={{ aspectRatio: ratio }}
      title={pin.title || undefined}
      aria-label={[pin.title, countText].filter(Boolean).join(" · ") || undefined}
      aria-pressed={selected}
      onFocus={(event) => {
        if (!selected && event.currentTarget.matches(":focus-visible")) onSelectPin?.(pin);
      }}
      onClick={(event) => {
        if (event.detail > 1) return;
        (onSelectPin ?? onOpenPin)(pin);
      }}
      onDoubleClick={() => onOpenPin(pin)}
      onContextMenu={onContextMenu ? (event) => {
        event.preventDefault();
        onContextMenu(pin, event.clientX, event.clientY);
      } : undefined}
      draggable={false}
    >
      {src ? (
        <img className="black-image" src={src} alt="" draggable={false} loading="lazy" referrerPolicy="no-referrer" />
      ) : (
        <span className="black-image" aria-hidden="true" />
      )}
      {isPinterestVideoPin(pin) ? (
        <span className="video-mark" title={t("视频")} aria-label={t("视频")}><Icon name="play" size={12} /></span>
      ) : null}
    </button>
  );
  return countText ? (
    <div>
      {card}
      <span className="pinterest-image-count" aria-hidden="true">{countText}</span>
    </div>
  ) : card;
}

export function PinterestPinGrid({
  language,
  columns,
  loading,
  error,
  errorCode: code = "",
  selectedPinId = null,
  onSelectPin,
  onOpenPin,
  onPinContextMenu,
  onRetry,
}: PinterestPinGridProps) {
  const t = (text: string) => pinterestText(text, language);
  const total = columns.reduce((sum, column) => sum + column.length, 0);
  if (total === 0) {
    if (loading) {
      return <div className="pinterest-inline-state" role="status">{t("正在加载…")}</div>;
    }
    if (error) {
      return (
        <div className="pinterest-inline-state">
          <p className="pinterest-error-text">{error}</p>
          <PinterestErrorActions language={language} code={code} onRetry={onRetry} />
        </div>
      );
    }
    return <div className="pinterest-inline-state">{t("此画板中没有 Pin。在 Pinterest 保存 Pin 后将显示在此处。")}</div>;
  }
  return (
    <div className="pinterest-pin-flow">
      {error ? (
        <div className="pinterest-error-row" role="alert">
          <span>{error}</span>
          <PinterestErrorActions language={language} code={code} onRetry={onRetry} />
        </div>
      ) : null}
      <div className="pinterest-pin-columns">
        {columns.map((column, index) => (
          <div className="pinterest-pin-column" key={index}>
            {column.map((pin) => (
              <PinterestPinCard
                key={pin.id}
                pin={pin}
                language={language}
                selected={pin.id === selectedPinId}
                onSelectPin={onSelectPin}
                onOpenPin={onOpenPin}
                onContextMenu={onPinContextMenu}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export type PinterestPinDetailProps = {
  language: Language;
  pin: PinterestPin;
  onOpen: (url: string) => Promise<boolean>;
  /** Open the Pin in the viewer (the summary image, like the gallery's inspector). */
  onOpenViewer?: () => void;
  /** The big-image viewer is open: hide the "open in viewer" link, like InspectorDetails. */
  viewerOpen?: boolean;
  /** Collapse the right column (its heading button, like the gallery's inspector). */
  onClose?: () => void;
};

function externalLinkHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Right-column contents for the selected Pin. Same structure and class names
 * as the gallery's InspectorDetails (detail-heading, asset-summary, asset-meta,
 * detail-section); fields a Pin does not have are simply not drawn.
 */
export function PinterestPinDetail({ language, pin, onOpen, onOpenViewer, viewerOpen = false, onClose }: PinterestPinDetailProps) {
  const [openFailed, setOpenFailed] = useState(false);
  const t = (text: string) => pinterestText(text, language);
  const thumbUrl = pinCardImage(pin);
  const externalHost = pin.link ? externalLinkHost(pin.link) : "";
  const openUrl = async (url: string) => {
    const ok = await onOpen(url);
    setOpenFailed(!ok);
  };
  return (
    <>
      <div className="detail-heading">
        <strong>{t("素材详情")}</strong>
        {onClose ? (
          <button type="button" aria-label={t("关闭素材详情")} onClick={onClose}>
            <Icon name="inspector" size={16} />
          </button>
        ) : null}
      </div>
      <div className="details-scroll">
      <div className="asset-summary">
        <button type="button" className="summary-image" aria-label={t("在查看器中打开")} onClick={onOpenViewer}>
          {thumbUrl ? (
            <img src={thumbUrl} alt="" draggable={false} referrerPolicy="no-referrer" />
          ) : null}
          {isPinterestVideoPin(pin) ? (
            <span className="video-mark" aria-hidden="true"><Icon name="play" size={12} /></span>
          ) : null}
          <Icon name="expand" />
        </button>
        <div className="asset-meta">
          {pin.title ? (
            <div className="asset-title">
              <span className="asset-name" title={pin.title}>{pin.title}</span>
            </div>
          ) : null}
          <span className="muted">{t("来自 Pinterest")}</span>
          {!viewerOpen && onOpenViewer ? (
            <button type="button" className="summary-preview" onClick={onOpenViewer}>
              {t("在查看器中打开")}
              <Icon name="right" size={12} />
            </button>
          ) : null}
        </div>
      </div>
      {pin.description ? (
        <section className="detail-section">
          <div className="detail-reading expanded">
            <p className="pinterest-detail-description">{pin.description}</p>
          </div>
        </section>
      ) : null}
      <section className="detail-section pinterest-detail-links">
        <button type="button" className="summary-preview" onClick={() => void openUrl(pin.pin_url)}>
          {t("在 Pinterest 打开")}
          <Icon name="external" size={12} />
        </button>
        {pin.link ? (
          <button type="button" className="summary-preview" onClick={() => void openUrl(pin.link)}>
            {externalHost}
            <Icon name="external" size={12} />
          </button>
        ) : null}
        {openFailed ? <p className="pinterest-error-text">{t("无法打开链接")}</p> : null}
      </section>
      </div>
    </>
  );
}

// ============================================================================
// Container
// ============================================================================

/**
 * What App's top bar and right column need to know about the view. Reported
 * through onChrome on every change; resets to PINTEREST_CHROME_IDLE on unmount.
 */
export type PinterestChrome = {
  /** Open board, null while the board list (or the guide) is shown. */
  boardName: string | null;
  pinCount: number;
  /** Selected Pin: shown in the right column. */
  pin: PinterestPin | null;
  viewing: boolean;
  viewerIndex: number;
  viewerTotal: number;
};

export const PINTEREST_CHROME_IDLE: PinterestChrome = {
  boardName: null,
  pinCount: 0,
  pin: null,
  viewing: false,
  viewerIndex: 0,
  viewerTotal: 0,
};

/** Commands App's top bar and right column send back into the view. */
export type PinterestViewHandle = {
  /** Viewer → board, board → board list. */
  back: () => void;
  openViewer: () => void;
  selectNeighbour: (key: Parameters<typeof neighbourAssetId>[2]) => void;
  /** The Pin context menu's 在查看器中打开: open this Pin of the current board. */
  openPin: (pinId: string) => void;
};

export type PinterestViewProps = {
  language: Language;
  /** Gallery column count (App owns it; its ColumnControl sits in the top bar). */
  columns: number;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  /** A dialog sits above the view: the viewer ignores keys. */
  suspended?: boolean;
  /** Clicking a Pin opens the right column if the user collapsed it. */
  onSelectPin?: () => void;
  onChrome?: (chrome: PinterestChrome) => void;
  onOpenSettings?: () => void;
  onBoardCountChange?: (count: number, complete: boolean) => void;
  /** The connection status the view settled on (for the sidebar's Business tag). */
  onStatusChange?: (status: PinterestStatus) => void;
  /** Right-click on a Pin card (inViewer false) or in the viewer (true). The
   * card's Pin is selected first, like a gallery card's right-click. */
  onPinContextMenu?: (pin: PinterestPin, x: number, y: number, inViewer: boolean) => void;
};

const EMPTY_BOARDS_STATE: PinterestPagerState<PinterestBoard> = {
  items: [],
  loading: false,
  done: false,
  error: null,
};
const EMPTY_PINS_STATE: PinterestPagerState<PinterestPin> = {
  items: [],
  loading: false,
  done: false,
  error: null,
};

export const PinterestView = forwardRef<PinterestViewHandle, PinterestViewProps>(function PinterestView(
  { language, columns, fullscreen = false, onToggleFullscreen, suspended = false, onSelectPin, onChrome, onOpenSettings, onBoardCountChange, onStatusChange, onPinContextMenu },
  handleRef
) {
  const [statusPhase, setStatusPhase] = useState<"loading" | "ready" | "error">("loading");
  const [status, setStatus] = useState<PinterestStatus | null>(null);
  const [statusError, setStatusError] = useState<unknown>(null);
  const [board, setBoard] = useState<PinterestBoard | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [viewing, setViewing] = useState(false);
  const [boardsState, setBoardsState] = useState<PinterestPagerState<PinterestBoard>>(EMPTY_BOARDS_STATE);
  const [pinsState, setPinsState] = useState<PinterestPagerState<PinterestPin>>(EMPTY_PINS_STATE);

  const visibleBoards = useMemo(() => visiblePinterestBoards(boardsState.items), [boardsState.items]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const boardsPagerRef = useRef<BoardsPager | null>(null);
  const pinsPagerRef = useRef<PinsPager | null>(null);
  const boardsSentinelRef = useRef<HTMLDivElement | null>(null);
  const pinsSentinelRef = useRef<HTMLDivElement | null>(null);
  const savedBoardsScrollTop = useRef(0);
  const savedPinsScrollTop = useRef(0);
  const onChromeRef = useRef(onChrome);
  onChromeRef.current = onChrome;
  const onBoardCountChangeRef = useRef(onBoardCountChange);
  onBoardCountChangeRef.current = onBoardCountChange;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const t = (text: string) => pinterestText(text, language);
  const connected = statusPhase === "ready" && status?.connected === true && status.needsReconnect !== true;

  const loadStatus = useCallback(async () => {
    setStatusPhase("loading");
    setStatusError(null);
    try {
      const next = await fetchPinterestStatus();
      setStatus(next);
      setStatusPhase("ready");
    } catch (error) {
      setStatusError(error);
      setStatusPhase("error");
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Board list pager lives at the container level so coming back from a board
  // keeps the loaded pages and never refetches.
  useEffect(() => {
    if (!connected) return;
    const pager = createPinterestPager(listPinterestBoards);
    boardsPagerRef.current = pager;
    const unsubscribe = pager.subscribe((state) => setBoardsState(state));
    setBoardsState(pager.state());
    void pager.loadFirst();
    return () => {
      unsubscribe();
      pager.dispose();
      boardsPagerRef.current = null;
    };
  }, [connected]);

  // One pager per board; leaving a board aborts its in-flight request so a
  // late response from an old board can never land on the new board's list.
  useEffect(() => {
    if (!board) return;
    const pager = createPinterestPager((bookmark, signal) =>
      listPinterestBoardPins(board.id, bookmark, signal)
    );
    pinsPagerRef.current = pager;
    const unsubscribe = pager.subscribe((state) => setPinsState(state));
    setPinsState(pager.state());
    void pager.loadFirst();
    return () => {
      unsubscribe();
      pager.dispose();
      pinsPagerRef.current = null;
    };
  }, [board]);

  // Reconnect / not-connected errors send the whole view back to the guide.
  const listError = board ? pinsState.error : boardsState.error;
  useEffect(() => {
    const code = errorCode(listError);
    if (code !== "PINTEREST_RECONNECT_REQUIRED" && code !== "PINTEREST_NOT_CONNECTED") return;
    // Leave the board too: after reconnecting the view starts from the board list.
    setBoard(null);
    setSelectedPinId(null);
    setViewing(false);
    setStatus(code === "PINTEREST_RECONNECT_REQUIRED" ? { connected: false, needsReconnect: true } : { connected: false });
  }, [listError]);

  useEffect(() => {
    if (statusPhase === "ready" && status) onStatusChangeRef.current?.(status);
  }, [statusPhase, status]);

  // Sidebar badge: boards loaded so far, complete once paging is exhausted.
  useEffect(() => {
    if (!connected) return;
    onBoardCountChangeRef.current?.(visibleBoards.length, boardsState.done);
  }, [connected, visibleBoards.length, boardsState.done]);

  // Restore the board-list scroll position when coming back from a board, and
  // the Pin scroll position when coming back from the viewer.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = board ? (viewing ? 0 : savedPinsScrollTop.current) : savedBoardsScrollTop.current;
  }, [board, viewing]);

  const pins = pinsState.items;
  const [columnWidth, setColumnWidth] = useState<number>();
  const gridVisible = Boolean(board && !viewing && pins.length);
  useLayoutEffect(() => {
    if (!gridVisible) return;
    const column = scrollRef.current?.querySelector(".pinterest-pin-column");
    if (!column) return;
    const measure = () => {
      const width = column.getBoundingClientRect().width;
      if (width > 0) setColumnWidth(width);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, [gridVisible]);
  const pinColumns = useMemo(() => layoutPinColumns(pins, columns, columnWidth), [pins, columns, columnWidth]);
  const selectedIndex = selectedPinId ? pins.findIndex((pin) => pin.id === selectedPinId) : -1;
  const selectedPin = selectedIndex >= 0 ? pins[selectedIndex] : null;
  // Keep neighbours across page turns, but release them on close or unmount.
  const viewerOpen = Boolean(board && viewing && selectedPin);
  useEffect(() => {
    if (viewerOpen) return clearWarmedViewerPreviews;
  }, [viewerOpen]);

  // Like the main gallery, a board always has a focused Pin: the first one once
  // the list loads, so the right column is there from the start and clicking
  // another Pin only swaps its content instead of narrowing the masonry.
  const firstPinId = pins[0]?.id ?? null;
  useEffect(() => {
    if (board && selectedIndex < 0 && firstPinId) setSelectedPinId(firstPinId);
  }, [board, selectedIndex, firstPinId]);

  const openViewerFor = useCallback((pin: PinterestPin) => {
    savedPinsScrollTop.current = scrollRef.current?.scrollTop ?? 0;
    setSelectedPinId(pin.id);
    setViewing(true);
  }, []);

  const navigateViewer = useCallback(
    (direction: number) => {
      if (pins.length === 0) return;
      const from = selectedIndex < 0 ? 0 : selectedIndex;
      const next = Math.min(pins.length - 1, Math.max(0, from + direction));
      setSelectedPinId(pins[next].id);
      // Close to the end of what is loaded: fetch the next page like scrolling does.
      const pager = pinsPagerRef.current;
      if (pager && next >= pins.length - 3) void pager.loadMore();
    },
    [pins, selectedIndex]
  );

  const openBoard = useCallback((next: PinterestBoard) => {
    savedBoardsScrollTop.current = scrollRef.current?.scrollTop ?? 0;
    // Clear the previous board's pins in the same render, before the new
    // board's pager effect runs, so they never flash under the new title.
    setPinsState(EMPTY_PINS_STATE);
    setBoard(next);
    setSelectedPinId(null);
    setViewing(false);
  }, []);

  const closeBoard = useCallback(() => {
    setBoard(null);
    setSelectedPinId(null);
    setViewing(false);
  }, []);

  useImperativeHandle(
    handleRef,
    () => ({
      back: () => {
        if (viewing) setViewing(false);
        else closeBoard();
      },
      openViewer: () => {
        if (selectedPin) openViewerFor(selectedPin);
      },
      selectNeighbour: (key) => {
        const grid = scrollRef.current;
        if (!grid || !selectedPin || viewing) return;
        // All Pins of the loaded pages are mounted. Read the actual masonry
        // boxes so differently sized cards follow the gallery's arrow rules.
        const cards = Array.from(grid.querySelectorAll<HTMLElement>(".pinterest-pin-card")).map((node) => {
          const { left, top, bottom, width, height } = node.getBoundingClientRect();
          return { node, id: node.dataset.assetId || "", left, top, bottom, centerX: left + width / 2, centerY: top + height / 2 };
        });
        const id = neighbourAssetId(cards, selectedPin.id, key);
        const next = cards.find((card) => card.id === id);
        if (!next) return;
        setSelectedPinId(next.id);
        next.node.focus({ preventScroll: true });
        next.node.scrollIntoView({ block: "nearest" });
      },
      openPin: (pinId: string) => {
        const pin = pins.find((entry) => entry.id === pinId);
        if (pin) openViewerFor(pin);
      },
    }),
    [viewing, closeBoard, selectedPin, openViewerFor, pins]
  );

  // Report the top bar / right column state to App before paint so keyboard
  // listeners reading App's ref never see a stale viewing flag.
  const boardName = board?.name ?? null;
  const boardPinCount = board?.pin_count ?? 0;
  useLayoutEffect(() => {
    onChromeRef.current?.({
      boardName,
      pinCount: boardPinCount,
      pin: selectedPin,
      viewing: viewing && selectedPin !== null,
      viewerIndex: selectedIndex + 1,
      viewerTotal: pins.length,
    });
  }, [boardName, boardPinCount, selectedPin, viewing, selectedIndex, pins.length]);
  useEffect(() => () => onChromeRef.current?.(PINTEREST_CHROME_IDLE), []);

  // Infinite scroll sentinels.
  useEffect(() => {
    if (board || !connected) return;
    const root = scrollRef.current;
    const sentinel = boardsSentinelRef.current;
    if (!root || !sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        const pager = boardsPagerRef.current;
        if (!pager) return;
        void pager.loadMore();
      },
      { root, rootMargin: "240px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [board, connected, boardsState]);

  useEffect(() => {
    if (!board) return;
    const root = scrollRef.current;
    const sentinel = pinsSentinelRef.current;
    if (!root || !sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        const pager = pinsPagerRef.current;
        if (!pager) return;
        void pager.loadMore();
      },
      { root, rootMargin: "240px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [board, pinsState, viewing]);

  const connection = usePinterestConnection({ onConnected: (next) => setStatus(next) });

  // Only this button fetches a failed page again; the pager ignores the
  // sentinel and viewer navigation until then.
  const retryList = () => {
    const pager = board ? pinsPagerRef.current : boardsPagerRef.current;
    if (pager) void pager.retry();
  };

  let body: ReactNode;
  if (statusPhase === "loading") {
    // 任务 359（MAIN-32a）：此刻只是读状态，不显示「正在连接」。
    body = <div className="pinterest-inline-state" role="status">{t("正在加载…")}</div>;
  } else if (statusPhase === "error") {
    body = (
      <div className="pinterest-inline-state">
        <p className="pinterest-error-text">{t(pinterestErrorMessage(statusError))}</p>
        <button type="button" className="pinterest-secondary" onClick={() => void loadStatus()}>
          {t("重试")}
        </button>
      </div>
    );
  } else if (!status?.connected || status.needsReconnect) {
    body = (
      <PinterestGuide
        language={language}
        needsReconnect={status?.needsReconnect === true}
        connecting={connection.phase.kind === "connecting"}
        error={connection.phase.kind === "error" ? t(connection.phase.message) : ""}
        onConnect={connection.start}
        onCancel={connection.cancel}
        onOpenSettings={onOpenSettings}
      />
    );
  } else if (board) {
    body = (
      <>
        <PinterestPinGrid
          language={language}
          columns={pinColumns}
          loading={pinsState.loading && pinsState.items.length === 0}
          error={pinsState.error ? t(pinterestErrorMessage(pinsState.error)) : ""}
          errorCode={errorCode(pinsState.error)}
          selectedPinId={selectedPinId}
          onSelectPin={(pin) => {
            setSelectedPinId(pin.id);
            onSelectPin?.();
          }}
          onOpenPin={openViewerFor}
          onPinContextMenu={onPinContextMenu ? (pin, x, y) => {
            setSelectedPinId(pin.id);
            onPinContextMenu(pin, x, y, false);
          } : undefined}
          onRetry={retryList}
        />
        {pinsState.loading && pinsState.items.length > 0 ? (
          <div className="pinterest-loading-more" role="status">{t("正在加载更多…")}</div>
        ) : null}
        <div ref={pinsSentinelRef} className="pinterest-sentinel" aria-hidden="true" />
      </>
    );
  } else {
    body = (
      <>
        <PinterestBoardGrid
          language={language}
          boards={visibleBoards}
          columns={columns}
          // A loaded page may be all hidden boards: keep showing the loading
          // state until a visible board arrives or paging ends.
          loading={!boardsState.done && !boardsState.error && visibleBoards.length === 0}
          error={boardsState.error ? t(pinterestErrorMessage(boardsState.error)) : ""}
          errorCode={errorCode(boardsState.error)}
          onOpenBoard={openBoard}
          onRetry={retryList}
        />
        {boardsState.loading && boardsState.items.length > 0 ? (
          <div className="pinterest-loading-more" role="status">{t("正在加载更多…")}</div>
        ) : null}
        <div ref={boardsSentinelRef} className="pinterest-sentinel" aria-hidden="true" />
      </>
    );
  }

  // The viewer replaces the Pin grid (as it does the gallery); the grid's
  // scroll position is restored on the way back. Pinterest content is
  // read-only: no drag; the context menu only opens and links. A failure says
  // what could not be shown and offers no button: the Pin's own page is one
  // click away in the right column and the context menu.
  if (board && viewing && selectedPin) {
    const media = pinViewerMedia(selectedPin, isSecretBoard(board));
    const isVideo = media.mode === "video";
    return (
      <ImageViewer
        assetKey={selectedPin.id}
        width={media.width}
        height={media.height}
        src={media.src || undefined}
        isVideo={isVideo}
        posterSrc={isVideo ? media.cover || undefined : undefined}
        thumbSrc={isVideo ? undefined : media.cover || undefined}
        prefetchSrcs={pinViewerPrefetchSrcs(pins, selectedIndex)}
        failure={{ text: t(isVideo ? "无法播放此视频。" : "无法显示此图片。") }}
        embed={media.embedSrc ? { src: media.embedSrc, label: t("Pinterest 视频播放器") } : undefined}
        notice={media.mode === "video-cover" ? { text: t("此视频只能在 Pinterest 中播放。") } : undefined}
        language={language}
        disabled={suspended}
        fullscreen={fullscreen}
        onNavigate={navigateViewer}
        onToggleFullscreen={() => onToggleFullscreen?.()}
        onContextMenu={(x, y) => onPinContextMenu?.(selectedPin, x, y, true)}
        message=""
      />
    );
  }
  return (
    <div
      className="pinterest-view"
      ref={scrollRef}
      onContextMenu={(event) => event.preventDefault()}
    >
      {body}
    </div>
  );
});
