import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import Icon from "./Icon"
import { translate, type Language } from "./i18n"
import { shouldSwapViewerOriginal } from "./original-display"
import { warmViewerPreviews, type ViewerWarmItem } from "./viewer-preload"
import { captureCardFrame, drawCardFrame } from "./viewer-card-frame"
import { EMBED_CORNER_RADIUS, EMBED_EDGE, embedFitScale, embedLayout } from "./viewer-embed"

// Long edge of the provisional box for an asset whose size is not known yet.
const PROVISIONAL_EDGE = 4096
const LOADING_HINT_MS = 150
const CONTROLS_IDLE_MS = 2000
// An embedded player loads once its cover has stayed on screen this long, so a run
// of arrow-key flips does not load a page for every Pin on the way.
const EMBED_DELAY_MS = 300
// Focus that reaches the player this soon after a Tab key came from the keyboard.
const TAB_PASS_MS = 250
// Vertical breathing room around the fitted media: 16px top (the top half of
// the old flat 32px margin) and the floating zoom bar plus this gap at the
// bottom, so fit never tucks the picture under the bar.
const FIT_PAD_TOP = 16
// UI 审查 11-16：「适合窗口」时画面下沿离缩放条 16px（原来 8px，实测只剩 6px 显挤）。
const CONTROLS_GAP = 16

/** What an inner viewer hands the wrapper as it goes away. `null`: nothing of it
 * was ever really on screen, so the held layer keeps what was shown before.
 * Otherwise exactly the layer that was on screen: its picture, card picture,
 * thumbnail or video poster element (moved over as it is), a video (its
 * current frame is drawn), or nothing (an error message, an asset without a
 * file, a picture too thin to be worth holding), which empties the layer so an
 * older picture can never come back. */
type ViewerLeaving =
  | { kind: "element"; element: HTMLElement | null }
  | { kind: "video"; video: HTMLVideoElement | null }
  | { kind: "empty" }

/** The one layer of an asset that is on screen: "none" until something of it
 * really shows. `layer !== "none"` is THE display fact: it releases the held
 * frame, lets a delete act on the asset, and says what a flip hands on.
 * "poster": a video's poster (the caller's still) before its first frame. */
type ViewerLayer = "none" | "empty" | "failure" | "video" | "poster" | "card" | "thumb" | "image"

/** The caller's own failure wording (a source that is not a library file):
 * replaces the library wording and its HEAD probe. An action button is drawn
 * only when both a label and a handler are given. */
type ViewerFailure = { text: string; actionLabel?: string; onAction?: () => void }

/** The stage's failure state (DESIGN.md empty-state shape): icon, one
 * sentence, and one button only when it has both a label and an action, so
 * the stage never shows an empty button. */
export function ViewerMissing({ text, actionLabel, onAction }: ViewerFailure) {
  return <div className="viewer-missing" role="status">
    <Icon name="image" size={32} />
    <p>{text}</p>
    {actionLabel && onAction ? <button onClick={onAction}>{actionLabel}</button> : null}
  </div>
}

function ImageViewerInner({ viewerKey, holding, onDisplayed, onHoldable, onGone, width, height, src, originalSrc, isVideo, animated, language, disabled, fullscreen, onNavigate, onToggleFullscreen, onContextMenu, onOpenLocation, message, openLocationLabel, thumbSrc, thumbSrcSet, thumbSizes, prefetchSrcs, posterSrc, embed, failure, notice }: {
  /** The previous asset's last frame, drawn over this viewer until its own picture has painted. */
  viewerKey: string | undefined
  /** A previous picture is being held over this viewer: no placeholder or loading hint is drawn under it. */
  holding: boolean
  /** Something of this viewer is really on screen (its card picture, thumbnail or
   * decoded picture, a video's first frame, the failure message, or nothing to
   * show for an asset without a file): the held frame goes and the asset may be
   * acted on. Reported once per mount. */
  /** `holdable`: what is on screen can be handed on as the next held frame (a picture or a video frame, not a message). */
  onDisplayed: (key: string | undefined, holdable: boolean) => void
  onHoldable: (key: string | undefined, holdable: boolean) => void
  /** This viewer is going away; says what was on screen (see ViewerLeaving). */
  onGone: (key: string | undefined, leaving: ViewerLeaving | null) => void
  width: number; height: number; src?: string; originalSrc?: string; isVideo?: boolean; animated?: boolean; language: Language; disabled: boolean
  fullscreen: boolean
  onNavigate: (direction: number) => void
  onToggleFullscreen: () => void
  onContextMenu: (x: number, y: number) => void
  /** The failure state's button (a library file's location); no button without both. */
  onOpenLocation?: () => void
  message: string
  /** 任务 359（EMPTY-11b）：按平台给「在访达/文件资源管理器中显示」，由 App 传入。 */
  openLocationLabel?: string
  /** A small rendition of this picture that is already in the browser cache
   * (the grid card's thumbnail). It sits under the image until the preview has
   * decoded, so paging shows a soft picture instead of an empty frame. */
  thumbSrc?: string
  /** The gallery card's own candidates and size hint, so the underlay is the file the card loaded. */
  thumbSrcSet?: string
  thumbSizes?: string
  /** Previews of the neighbouring assets to decode ahead once this one is on
   * screen, so the next arrow-key flip lands on a sharp picture at once. */
  prefetchSrcs?: (string | ViewerWarmItem)[]
  /** A still shown in the video box until the first frame (the grid card's
   * picture). Once decoded it counts as on screen: the previous asset's held
   * frame goes, so a stalled video never leaves the last asset's picture up. */
  posterSrc?: string
  /** An official web player for this item (Pinterest), drawn over the picture,
   * which stays underneath as its cover: a player that shows nothing leaves
   * the cover. `label` names the frame for assistive technology. */
  embed?: { src: string; label: string }
  /** Failure wording for a source that is not a library file (see ViewerFailure). */
  failure?: ViewerFailure
  /** A standing note about what is shown, drawn above the zoom bar and outside
   * the media. Shown only in fit, which keeps the media clear of it; any zoom
   * fades it out, so it never lies on the media. */
  notice?: { text: string }
}) {
  const stage = useRef<HTMLDivElement>(null)
  const controlsBar = useRef<HTMLDivElement>(null)
  const noticeBar = useRef<HTMLDivElement>(null)
  const noticeText = notice?.text || ""
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [manualScale, setManualScale] = useState<number | null>(null)
  // Where "fit" may render, measured from the real zoom bar: `height` is the
  // usable band between FIT_PAD_TOP and the bar's top edge, `lift` shifts the
  // media's center up into that band (the media centers in the band, not the
  // stage, so the top pad stays 16px while the bottom clears the bar). Null
  // until the first measurement falls back to the old flat 32px margin.
  const [fitBox, setFitBox] = useState<{ height: number; lift: number } | null>(null)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  // normalizeAsset fills missing dimensions with 1, so a props pair ≤1 means
  // "size unknown". The media still renders (and still fires load events), and
  // the real dimensions are read from the element once it decodes, so
  // fit-scale, pan bounds and the rendered size use them. Known props
  // dimensions never touch this path.
  const [probed, setProbed] = useState<{ src: string; width: number; height: number } | null>(null)
  const propsSizeKnown = width > 1 && height > 1
  // The original replaces the preview only after it has decoded. `loadedOriginal`
  // names the originalSrc that is ready, and `previewMeasure` the preview's long
  // edge measured for `src`, so neither can leak onto a different source.
  const [loadedOriginal, setLoadedOriginal] = useState<string | null>(null)
  const [previewMeasure, setPreviewMeasure] = useState<{ src: string; edge: number } | null>(null)
  // Task 316: a missing original used to leave a bare stage. The media's own
  // error event flips this on; switching sources (new selection) clears it.
  const [mediaError, setMediaError] = useState(false)
  useEffect(() => { setMediaError(false) }, [src])
  const displaySrc = originalSrc && loadedOriginal === originalSrc ? originalSrc : src
  // Task 413: once the media errors, one HEAD probe against the same URL tells
  // "file present but undecodable" (ok) from "file gone" (not ok / failed) so
  // the stage says which one happened instead of always "file not found".
  const [errorProbe, setErrorProbe] = useState<{ src: string; undecodable: boolean } | null>(null)
  useEffect(() => { setErrorProbe(null) }, [src])
  // A caller's own failure wording needs no probe (its source is not a library file).
  const ownFailure = Boolean(failure)
  useEffect(() => {
    if (!mediaError || !displaySrc || ownFailure) return
    let cancelled = false
    fetch(displaySrc, { method: "HEAD", credentials: "same-origin" })
      .then((response) => { if (!cancelled) setErrorProbe({ src: displaySrc, undecodable: response.ok }) })
      .catch(() => { if (!cancelled) setErrorProbe({ src: displaySrc, undecodable: false }) })
    return () => { cancelled = true }
  }, [mediaError, displaySrc, ownFailure])
  const previewEdge = previewMeasure && previewMeasure.src === src ? previewMeasure.edge : 0
  // The measured size belongs to this asset (the viewer remounts per asset), so
  // it survives the preview giving way to the original: a picture that has been
  // drawn once is never hidden again while the next file loads.
  const probedForSrc = !propsSizeKnown && probed ? probed : null
  // The card's picture the gallery was showing a moment ago (see
  // viewer-card-frame.ts): the first frame of this viewer. It is found while the
  // grid is still in the document, drawn once into one canvas at the size the
  // stage shows, and let go as soon as another layer has taken over. While the
  // asset's real size is unknown, the aspect of the card gives a provisional box
  // (long edge large enough that "fit" fills the stage the way the real size
  // will), replaced in the same frame once the size is read. A thumbnail never
  // sizes the box: its whole-pixel sides would put equal-aspect assets in boxes
  // half a pixel apart, so without a card the stage waits for the real size.
  const [captured] = useState(() => isVideo ? null : captureCardFrame(viewerKey))
  const provisional = !propsSizeKnown && !probedForSrc && captured
    ? (captured.width >= captured.height ? { width: PROVISIONAL_EDGE, height: PROVISIONAL_EDGE * captured.height / captured.width } : { width: PROVISIONAL_EDGE * captured.width / captured.height, height: PROVISIONAL_EDGE })
    : null
  const usedWidth = propsSizeKnown ? width : (probedForSrc?.width || provisional?.width || width)
  const usedHeight = propsSizeKnown ? height : (probedForSrc?.height || provisional?.height || height)
  const probeSize = (element: HTMLImageElement | HTMLVideoElement) => {
    if (propsSizeKnown || !displaySrc) return
    const measuredWidth = element instanceof HTMLVideoElement ? element.videoWidth : element.naturalWidth
    const measuredHeight = element instanceof HTMLVideoElement ? element.videoHeight : element.naturalHeight
    if (measuredWidth > 0 && measuredHeight > 0) setProbed({ src: displaySrc, width: measuredWidth, height: measuredHeight })
  }
  // The preview whose pixels have been decoded: decode() succeeded for it.
  const [paintedSrc, setPaintedSrc] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const imageRef = useRef<HTMLImageElement>(null)
  // Decoding is what makes a picture "painted": a rejected decode is not, and a
  // callback for an element that is gone (or no longer this viewer's picture)
  // changes nothing.
  const settleDecode = (element: HTMLImageElement) => {
    const loadedSrc = displaySrc
    // One commit: the decoded picture shows and every layer under it goes.
    element.decode().then(() => {
      if (!mounted.current || element !== imageRef.current) return
      flushSync(() => setPaintedSrc(loadedSrc ?? null))
    }, () => {
      // The element being replaced or removed mid-decode also rejects, and the
      // next load reports for itself; a file this element still holds but
      // cannot decode is a failed picture.
      if (element.isConnected && element.getAttribute("src") === loadedSrc && element.complete) setMediaError(true)
    })
  }
  const onImageLoad = (element: HTMLImageElement) => {
    // The real size is read in the same commit that may show the picture: it never appears in a provisional box.
    flushSync(() => {
      probeSize(element)
      if (!underlayPendingRef.current && !heldOver) setLoadedBare(true)
    })
    if (src && displaySrc === src) setPreviewMeasure({ src, edge: Math.max(element.naturalWidth, element.naturalHeight) })
    settleDecode(element)
  }
  // The media stays invisible while its size is unknown (stage unmeasured, or
  // dimensions not yet read from the file): a 1x1 or mis-placed box is never drawn.
  const sizeKnown = size.width > 0 && (propsSizeKnown || Boolean(probedForSrc) || Boolean(isVideo) || Boolean(provisional))
  // Exactly one layer of this asset is visible at any moment: the copied card
  // picture, the thumbnail or the plain block under a decoded picture, then
  // the picture itself. The picture stays hidden until it is decoded and its
  // size is known, and in that same commit every layer beneath it goes, so a
  // picture with transparency never shows another layer through its holes
  // (or darkens where two layers stack), and no frame is left empty.
  // The one exception to "hidden until decoded": a picture that is ready while
  // no other layer of this asset is up shows at once (nothing is under it to
  // double with, and the layers that could come later stay off for good). That
  // is a picture already complete at mount (warmed ahead), or one that loads
  // with nothing of the previous asset held over it. Behind a held frame a
  // picture that arrives later waits for its decode, so it never shows around
  // the held frame. Visible is displayed: the moment the picture shows it
  // counts as on screen (below), and the held frame goes in that same commit.
  const [loadedBare, setLoadedBare] = useState(false)
  const imageDecoded = paintedSrc === src || paintedSrc === displaySrc
  const imageShown = (imageDecoded || loadedBare) && sizeKnown
  const showThumb = Boolean(thumbSrc) && !isVideo && !imageShown
  const [underlayDone, setUnderlayDone] = useState(false)
  // The copied card picture counts as something to show: it is drawn in the
  // very first frame (when the size is known or provisional).
  const [cardFailed, setCardFailed] = useState(false)
  const showCard = Boolean(captured?.source) && !cardFailed && !mediaError && !underlayDone && !imageShown
  // With no picture to copy, a plain block marks the place once the size is known.
  const [heldOver] = useState(holding)
  const showPlaceholder = !heldOver && !captured && Boolean(src) && !isVideo && sizeKnown && !underlayDone && !imageShown
  // A restrained hint only if nothing at all is up (no block either) for a moment.
  const nothingShown = !heldOver && Boolean(src) && !isVideo && !mediaError && !captured && !underlayDone && !imageDecoded && !showPlaceholder
  // Is some other layer of this asset up (or about to be) that the picture
  // must replace in one commit?
  const underlayPendingRef = useRef(false)
  underlayPendingRef.current = !imageShown && (
    (showCard && !underlayDone)
    || (!heldOver && !captured && Boolean(src) && !isVideo && !underlayDone)
    || (Boolean(thumbSrc) && !isVideo && underlayDone))
  const [slowLoad, setSlowLoad] = useState(false)
  useEffect(() => {
    if (!nothingShown) { setSlowLoad(false); return }
    const timer = window.setTimeout(() => setSlowLoad(true), LOADING_HINT_MS)
    return () => window.clearTimeout(timer)
  }, [nothingShown])
  // An image the cache had ready at mount needs no load event to show.
  useLayoutEffect(() => {
    const element = imageRef.current
    if (!element || !element.complete || element.naturalWidth <= 0) return
    probeSize(element)
    // Ready at mount (warmed ahead, or seen before): it shows in this very
    // frame, also over a held frame, which goes in the same commit.
    if (!underlayPendingRef.current) setLoadedBare(true)
    settleDecode(element)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // A video counts with its first presentable frame (loadeddata).
  const [videoFramed, setVideoFramed] = useState(false)
  // A video with a poster (a remote video, which may take long or stall) counts
  // as soon as its poster has decoded: the poster is drawn as an underlay
  // element of its own (decoded, measurable, handed on like the thumbnail),
  // and the video above it stays transparent until its first frame. The
  // video's own poster attribute paints the same picture over the underlay, so
  // the first frame replaces it without a gap. Without a poster (library
  // videos) the previous frame stays until the first frame, as before.
  const posterRef = useRef<HTMLImageElement>(null)
  const [posterDone, setPosterDone] = useState(false)
  const showPoster = Boolean(isVideo && posterSrc) && !videoFramed && !mediaError
  // THE display fact. What of this asset is on screen right now, one layer:
  // the failure message (a generic wording the moment the media fails; the
  // reason refines it later), an asset without a file, a video's first frame
  // or its decoded poster, the copied card picture, the thumbnail, or the
  // decoded picture. It decides together, in one report, that the held frame
  // goes and that the asset may be acted on. How big the picture is plays no
  // part: a sliver is shown like any picture (its size only decides whether it
  // is worth handing on).
  const layer: ViewerLayer = !src ? "empty"
    : mediaError ? "failure"
      : isVideo ? (videoFramed ? "video" : showPoster && posterDone && sizeKnown ? "poster" : "none")
        : imageShown ? "image"
          : showCard && sizeKnown ? "card"
            : showThumb && underlayDone && sizeKnown ? "thumb" : "none"
  const displayedReported = useRef(false)
  // A layout effect: the new asset appearing and the held frame going are one frame.
  useLayoutEffect(() => {
    if (layer !== "none" && !displayedReported.current) {
      displayedReported.current = true
      onDisplayed(viewerKey, layer !== "empty" && layer !== "failure" && boxHoldable)
    }
  }, [layer]) // eslint-disable-line react-hooks/exhaustive-deps
  // What this viewer hands the wrapper as it unmounts: exactly the layer that
  // is on screen, read now while it is still laid out. A viewer that never
  // showed anything hands nothing, so a held arrow key keeps the last real picture.
  const videoRef = useRef<HTMLVideoElement>(null)
  const cardCanvas = useRef<HTMLCanvasElement>(null)
  const thumbRef = useRef<HTMLImageElement>(null)
  const leaveLayer = useRef<ViewerLayer>("none")
  leaveLayer.current = layer
  useLayoutEffect(() => () => {
    // Only what was reported as shown counts (a dev-mode strict remount is not a leave).
    const shown = displayedReported.current ? leaveLayer.current : "none"
    onGone(viewerKey, shown === "none" ? null
      : shown === "empty" || shown === "failure" ? { kind: "empty" }
        : shown === "video" ? { kind: "video", video: videoRef.current }
          : { kind: "element", element: shown === "image" ? imageRef.current : shown === "card" ? cardCanvas.current : shown === "poster" ? posterRef.current : thumbRef.current })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // Once this picture is on screen, decode the neighbours' pictures ahead.
  const prefetchKey = JSON.stringify(prefetchSrcs ?? [])
  const currentReady = Boolean(src) && (isVideo || paintedSrc === src)
  useEffect(() => {
    if (!currentReady || prefetchKey === "[]" || !src) return
    warmViewerPreviews(JSON.parse(prefetchKey) as (string | ViewerWarmItem)[], src)
  }, [currentReady, prefetchKey, src])
  const [dragging, setDragging] = useState(false)
  // The zoom bar floats over the picture and fades out after the pointer rests
  // for CONTROLS_IDLE_MS; any pointer movement, wheel zoom or zoom key brings
  // it back. It never fades while the pointer is on it or it holds focus.
  const [controlsIdle, setControlsIdle] = useState(false)
  const idleTimer = useRef<number | null>(null)
  const pointerOnControls = useRef(false)
  const revealControls = () => {
    setControlsIdle(false)
    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => {
      if (!pointerOnControls.current) setControlsIdle(true)
    }, CONTROLS_IDLE_MS)
  }
  useEffect(() => {
    revealControls()
    return () => { if (idleTimer.current !== null) window.clearTimeout(idleTimer.current) }
  }, [])
  const tr = (text: string) => translate(text, language)
  const fitHeight = fitBox ? fitBox.height : size.height - FIT_PAD_TOP * 2
  const fitScale = embed
    ? embedFitScale(usedWidth, usedHeight, size.width - 48, fitHeight)
    : Math.max(.01, Math.min((size.width - 48) / usedWidth, fitHeight / usedHeight, 1))
  const scale = manualScale ?? fitScale
  // The player's card is the media box plus its caption; the two are placed as one.
  const player = embed ? embedLayout(usedWidth * scale, usedHeight * scale) : null
  const caption = player?.caption ?? 0
  // A sliver (2px or less on a side) is shown like any picture but is not worth handing on (see onGone).
  const boxHoldable = usedWidth * scale > 2 && usedHeight * scale > 2
  // Zooming a shown sliver in (or a picture out) changes whether it is worth
  // handing on: the wrapper is kept up to date, so the next asset knows
  // whether a frame will really be held under it.
  const holdableNow = layer !== "none" && layer !== "empty" && layer !== "failure" && boxHoldable
  useLayoutEffect(() => {
    if (displayedReported.current) onHoldable(viewerKey, holdableNow)
  }, [holdableNow]) // eslint-disable-line react-hooks/exhaustive-deps
  // The copied card picture is drawn at the size the stage shows it (device
  // pixels, never above the source), again if that size changes while it is
  // up, and let go once another layer has taken over.
  const cardShownWidth = Math.round(usedWidth * scale)
  const cardShownHeight = Math.round(usedHeight * scale)
  useLayoutEffect(() => {
    const canvas = cardCanvas.current
    if (!showCard || !canvas || !captured || size.width === 0) return
    if (!drawCardFrame(canvas, captured, usedWidth * scale, usedHeight * scale, window.devicePixelRatio)) setCardFailed(true)
  }, [showCard, size.width, cardShownWidth, cardShownHeight]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (captured && !showCard) captured.source = null
  }, [showCard]) // eslint-disable-line react-hooks/exhaustive-deps
  // Swap to the original only while the preview is on screen, when the original
  // is bigger than the preview and this view needs more device pixels than the
  // preview holds — or when the original animates or is scalable, regardless of
  // size: the still 1600 preview shows first, the original replaces it once
  // decoded and plays. Fit mode and manual zoom share the same rule. Task 413:
  // originals the browser cannot decode (TIFF/HEIC) never swap at all.
  const originalEdge = Math.max(usedWidth, usedHeight)
  const needsOriginal = !isVideo && !!originalSrc && originalSrc !== src && displaySrc === src
    && shouldSwapViewerOriginal(originalSrc, animated, originalEdge, previewEdge, scale * window.devicePixelRatio)
  // Manual zoom recenters on the stage again — once the picture is bigger than
  // (or freed from) the fit band, panning math owns the placement and the bar
  // is allowed to sit on top of it.
  const fitLift = manualScale === null ? fitBox?.lift ?? 0 : 0
  const clampPan = (x: number, y: number, zoom = scale) => {
    const maxX = Math.max(0, (usedWidth * zoom - size.width) / 2)
    const extra = embed ? embedLayout(usedWidth * zoom, usedHeight * zoom).caption : 0
    const maxY = Math.max(0, (usedHeight * zoom + extra - size.height) / 2)
    return { x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) }
  }
  const renderedPan = clampPan(pan.x, pan.y)
  // fitLift is a signed y-offset (negative = up): add it after the -50%
  // centering so fit mode rests 16px from the top and reserve from the bottom.
  const mediaTransform = `translate(-50%, calc(-50% + ${fitLift - caption / 2}px)) translate(${renderedPan.x}px, ${renderedPan.y}px)`
  const fit = () => { setManualScale(null); setPan({ x: 0, y: 0 }) }
  const zoomTo = (next: number, point = { x: 0, y: 0 }) => {
    const zoom = Math.min(4, Math.max(.05, next))
    setPan(clampPan(point.x - (point.x - renderedPan.x) * zoom / scale, point.y - (point.y - renderedPan.y) * zoom / scale, zoom))
    setManualScale(zoom)
  }
  // Measured before the first paint: a viewer that mounts per asset would
  // otherwise draw one frame with an unmeasured stage (a tiny, mis-placed
  // picture box) and then jump to its fitted place.
  useLayoutEffect(() => {
    const element = stage.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    setSize(old => old.width === rect.width && old.height === rect.height ? old : { width: rect.width, height: rect.height })
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect
      setSize(old => old.width === width && old.height === height ? old : { width, height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const stageElement = stage.current
    const controlsElement = controlsBar.current
    if (!stageElement || !controlsElement) return
    // A notice sits above the zoom bar: fit ends above the higher of the two,
    // so the note never covers the picture.
    const noticeElement = noticeBar.current
    const measure = () => {
      const stageRect = stageElement.getBoundingClientRect()
      const barTop = Math.min(controlsElement.getBoundingClientRect().top, noticeElement ? noticeElement.getBoundingClientRect().top : Infinity)
      const bottomEdge = barTop - stageRect.top - CONTROLS_GAP
      if (!(bottomEdge > 0)) return
      const next = { height: bottomEdge - FIT_PAD_TOP, lift: (FIT_PAD_TOP - (stageRect.height - bottomEdge)) / 2 }
      setFitBox(old => old && old.height === next.height && old.lift === next.lift ? old : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(stageElement)
    observer.observe(controlsElement)
    if (noticeElement) observer.observe(noticeElement)
    return () => observer.disconnect()
  }, [noticeText])
  useEffect(() => {
    // This Chromium build still renders the media controls' fullscreen button
    // despite controlsList="nofullscreen". The app's own 全屏 is CSS-only, so
    // an OS fullscreen reached from those controls is always wrong — leave it.
    const exitForeignFullscreen = () => {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    }
    document.addEventListener("fullscreenchange", exitForeignFullscreen)
    return () => document.removeEventListener("fullscreenchange", exitForeignFullscreen)
  }, [])
  useEffect(() => {
    const element = stage.current
    if (!element || disabled) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1)
      zoomTo(scale * Math.exp(-delta * .002), { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 })
      revealControls()
    }
    element.addEventListener("wheel", wheel, { passive: false })
    return () => element.removeEventListener("wheel", wheel)
  }, [scale, pan, size, disabled])
  useEffect(() => {
    if (disabled) return
    const key = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest("input, textarea, select"))) return
      if (event.key === "ArrowLeft") onNavigate(-1)
      else if (event.key === "ArrowRight") onNavigate(1)
      else if (event.key === "+" || event.key === "=") zoomTo(scale * 1.25)
      else if (event.key === "-") zoomTo(scale / 1.25)
      else if (event.key === "0") fit()
      else if (event.key === "1") zoomTo(1)
      else return
      event.preventDefault()
      revealControls()
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  }, [scale, pan, size, disabled, onNavigate])
  // The original is requested at most once per asset, even if its decode fails.
  // Manual zoom loads at once; fit waits 200ms so a run of arrow-key flips does
  // not pull every original on the way. Once the request has started, input
  // changes cancel nothing: the decode must still land (unmount clears it).
  const originalRequested = useRef<string | null>(null)
  const originalLoader = useRef<HTMLImageElement | null>(null)
  useEffect(() => {
    if (!needsOriginal || !originalSrc || originalRequested.current === originalSrc) return
    const load = (url: string) => {
      const image = new Image()
      originalRequested.current = url
      originalLoader.current = image
      image.src = url
      image.decode().then(() => {
        if (originalLoader.current === image) setLoadedOriginal(url)
      }, () => {})
    }
    if (manualScale !== null) {
      load(originalSrc)
      return
    }
    const timer = window.setTimeout(() => load(originalSrc), 200)
    return () => window.clearTimeout(timer)
  }, [needsOriginal, manualScale, scale, originalSrc])
  useEffect(() => () => {
    if (originalLoader.current) originalLoader.current.src = ""
    originalLoader.current = null
  }, [])
  const pannable = usedWidth * scale > size.width || usedHeight * scale + caption > size.height
  const embedRef = useRef<HTMLIFrameElement>(null)
  const embedSrc = embed?.src || ""
  const coverShown = layer === "image"
  const [embedDue, setEmbedDue] = useState(false)
  const [embedLoaded, setEmbedLoaded] = useState(false)
  useEffect(() => {
    if (!embedSrc || !coverShown) return
    const timer = window.setTimeout(() => setEmbedDue(true), EMBED_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [embedSrc, coverShown])
  // A click in the player moves the keyboard into its page, where the viewer's
  // keys (arrows, zoom, Esc) are not heard: take it back. Tab only passes
  // through the page on its way to the next control and is left alone. (What
  // happens in the page never reaches this document, not even as :hover.)
  useEffect(() => {
    if (!embedDue) return
    let tabAt = -Infinity
    const onKey = (event: KeyboardEvent) => { if (event.key === "Tab") tabAt = event.timeStamp }
    const onBlur = (event: FocusEvent) => {
      if (event.timeStamp - tabAt < TAB_PASS_MS) return
      window.setTimeout(() => {
        const frame = embedRef.current
        if (!frame || document.activeElement !== frame) return
        frame.blur()
        window.focus()
      }, 0)
    }
    window.addEventListener("keydown", onKey, true)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("blur", onBlur)
    }
  }, [embedDue])
  // Under the player the cover takes the card's corners and stays inside its
  // hairline edge, so nothing of it shows around the card.
  const coverClip = player && embedLoaded ? `inset(${EMBED_EDGE * player.zoom}px round ${EMBED_CORNER_RADIUS * player.zoom}px)` : undefined
  return <div className="viewer-body" onPointerMove={revealControls}>
    <div ref={stage} className={`viewer-stage ${pannable ? "pannable" : ""} ${dragging ? "dragging" : ""}`} aria-label={tr("素材预览")}
      onDoubleClick={event => {
        // Native video controls own their surface: a double-click there must
        // not toggle fit/1:1 (and Chromium's controls add no fullscreen of
        // their own — asserted in the viewer-video-controls e2e).
        if (event.target instanceof HTMLVideoElement) return
        manualScale === null ? zoomTo(1) : fit()
      }}
      onContextMenu={event => { event.preventDefault(); onContextMenu(event.clientX, event.clientY) }}
      onPointerDown={event => {
        // Pressing on the video would setPointerCapture on the stage and steal
        // every later pointer event from the native controls (scrubber, volume).
        if (event.target instanceof HTMLVideoElement) return
        if (!pannable || event.button !== 0 || disabled) return
        stage.current?.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, y: event.clientY, panX: renderedPan.x, panY: renderedPan.y }
        setDragging(true)
      }}
      onPointerMove={event => {
        if (!drag.current) return
        setPan(clampPan(drag.current.panX + event.clientX - drag.current.x, drag.current.panY + event.clientY - drag.current.y))
      }}
      onPointerUp={() => { drag.current = null; setDragging(false) }}
      onPointerCancel={() => { drag.current = null; setDragging(false) }}
      onLostPointerCapture={() => { drag.current = null; setDragging(false) }}>
      {src && mediaError
        // The failure is on screen the moment the media fails, in a general
        // wording; the HEAD probe then says which one happened (present but
        // undecodable, or gone) and only the wording changes, never the place.
        // A caller's own failure wording replaces all of that.
        ? failure
          ? <ViewerMissing text={failure.text} actionLabel={failure.actionLabel} onAction={failure.onAction} />
          : <ViewerMissing
            text={errorProbe && errorProbe.src === displaySrc
              ? errorProbe.undecodable
                ? tr(isVideo ? "这个视频的编码 App 播放不了" : "这个文件 App 显示不了")
                : tr("找不到原始文件")
              : tr("这个素材暂时显示不了")}
            actionLabel={openLocationLabel}
            onAction={onOpenLocation} />
        : src && isVideo
          ? <>
            {showPoster && <img ref={posterRef} className="viewer-underlay" onLoad={event => {
              const element = event.currentTarget
              // A video of unknown size takes the poster's shape until its metadata says otherwise.
              if (!probedForSrc) probeSize(element)
              element.decode().then(() => { if (mounted.current && element === posterRef.current) flushSync(() => setPosterDone(true)) }, () => {})
            }} src={posterSrc} alt="" draggable={false} aria-hidden="true" referrerPolicy="no-referrer" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform, objectFit: "contain", visibility: sizeKnown && posterDone ? "visible" : "hidden" }} />}
            <video ref={videoRef} className={showPoster ? "viewer-image over-poster" : "viewer-image"} src={src} poster={posterSrc || undefined} controls autoPlay loop controlsList="nofullscreen nodownload noremoteplayback" disablePictureInPicture onLoadedMetadata={event => probeSize(event.currentTarget)} onLoadedData={() => setVideoFramed(true)} onError={() => setMediaError(true)} style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform }} />
          </>
          : src
            ? <>
              {showCard && <canvas ref={cardCanvas} className="viewer-underlay viewer-card" aria-hidden="true" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform, objectFit: "contain", visibility: sizeKnown ? "visible" : "hidden" }} />}
              {showPlaceholder && <div className="viewer-underlay viewer-placeholder" aria-hidden="true" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform }} />}
              {showThumb && <img ref={thumbRef} className="viewer-underlay" onLoad={event => {
                const element = event.currentTarget
                element.decode().then(() => { if (mounted.current && element === thumbRef.current) flushSync(() => setUnderlayDone(true)) }, () => {})
              }} src={thumbSrc} srcSet={thumbSrcSet || undefined} sizes={thumbSizes || undefined} alt="" draggable={false} aria-hidden="true" referrerPolicy="no-referrer" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform, objectFit: "contain", visibility: sizeKnown && underlayDone ? "visible" : "hidden" }} />}
              <img ref={imageRef} className="viewer-image" src={displaySrc} alt="" draggable={false} referrerPolicy="no-referrer" onLoad={event => onImageLoad(event.currentTarget)} onError={() => setMediaError(true)} style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform, objectFit: "contain", clipPath: coverClip, visibility: imageShown ? "visible" : "hidden" }} />
              {embedDue && player && <iframe ref={embedRef} className="viewer-embed" src={embedSrc} aria-label={embed?.label} referrerPolicy="no-referrer" scrolling="no"
                // Its links open outside; it may not navigate this page. credentialless:
                // the page starts from empty storage, never from a Pinterest sign-in.
                // (A boolean for React: "" would drop the attribute.)
                sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" {...{ credentialless: true }}
                onLoad={() => setEmbedLoaded(true)}
                style={{ width: player.width, height: player.height, visibility: embedLoaded ? "visible" : "hidden",
                  transform: `translate(${renderedPan.x - usedWidth * scale / 2}px, ${renderedPan.y + fitLift - (usedHeight * scale + caption) / 2}px) scale(${player.zoom})` }} />}
            </>
            : <div className="viewer-image" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform }} />}
    </div>
    {slowLoad && <div className="viewer-loading" role="status" aria-label={tr("正在加载…")} />}
    <button className="viewer-nav viewer-previous" aria-label={tr("上一个素材")} onClick={() => onNavigate(-1)}><Icon name="left" size={24} /></button>
    <button className="viewer-nav viewer-next" aria-label={tr("下一个素材")} onClick={() => onNavigate(1)}><Icon name="right" size={24} /></button>
    <div ref={controlsBar} className={`viewer-controls ${controlsIdle ? "is-idle" : ""}`} role="group" aria-label={tr("缩放控制")}
      onPointerEnter={() => { pointerOnControls.current = true; setControlsIdle(false) }}
      onPointerLeave={() => { pointerOnControls.current = false; revealControls() }}>
      <button aria-label={tr("缩小")} title={tr("缩小")} disabled={scale <= .05} onClick={() => zoomTo(scale / 1.25)}><Icon name="minus" size={16} /></button>
      <output aria-live="polite">{Math.round(scale * 100)}%</output>
      <button aria-label={tr("放大")} title={tr("放大")} disabled={scale >= 4} onClick={() => zoomTo(scale * 1.25)}><Icon name="plus" size={16} /></button>
      <span className="viewer-divider" />
      <button className={manualScale === null ? "active" : ""} aria-pressed={manualScale === null} onClick={fit} title={tr("适合窗口")}><Icon name="expand" size={16} /><span>{tr("适合窗口")}</span></button>
      <button className={manualScale === 1 ? "active" : ""} aria-pressed={manualScale === 1} title={tr("实际大小")} onClick={() => zoomTo(1)}>1:1</button>
      <span className="viewer-divider" />
      <button aria-pressed={fullscreen} title={tr(fullscreen ? "退出全屏" : "全屏")} onClick={onToggleFullscreen}>
        <Icon name={fullscreen ? "fullscreen-exit" : "fullscreen"} size={16} />
        <span>{tr(fullscreen ? "退出全屏" : "全屏")}</span>
      </button>
    </div>
    {/* Fit keeps the media clear of the note; a zoomed picture may reach under it, so it fades out until fit returns. */}
    {noticeText && <div ref={noticeBar} className={manualScale !== null ? "viewer-notice is-hidden" : "viewer-notice"} role="note"><Icon name="info" size={16} /><span>{noticeText}</span></div>}
    {message && <div className="viewer-event" role="status" aria-live="polite"><Icon name="info" size={16} /><span>{message}</span></div>}
  </div>
}

type ViewerProps = Omit<Parameters<typeof ImageViewerInner>[0], "viewerKey" | "holding" | "onDisplayed" | "onHoldable" | "onGone">

/** Pages through assets: each asset gets a fresh inner viewer (`assetKey`). What
 * was on screen a moment ago stays in one held layer of this wrapper: when a
 * viewer that really showed something unmounts, the element of the layer it was
 * showing (its decoded picture, its copied card picture or its thumbnail) is
 * moved into the layer, so the hand-over needs no second request and no second
 * decode, whatever the network or cache does. A video that was on screen hands
 * over its current frame (drawn into a canvas no bigger than its box in device
 * pixels). The layer becomes visible the moment the asset changes and hides
 * again in the same report that says the new asset is really on screen (see
 * ViewerLayer: the one display fact). It is driven straight on the element, not
 * through state: a flip must never depend on a render landing in time.
 * The layer only ever holds the layer that was on screen last. A viewer that
 * never showed anything (a held arrow key) hands nothing over, so the layer
 * keeps what was on screen before it; one that showed an error message or had
 * no address, or whose picture is too thin to be worth holding, empties the
 * layer, so an older picture never comes back behind the next one. */
export default function ImageViewer({ assetKey, onShown, ...props }: ViewerProps & {
  assetKey: string | undefined
  /** `null`: a new asset took the stage and nothing of it is shown yet; a key: that asset is now really on screen. */
  onShown?: (assetKey: string | undefined | null) => void
}) {
  const slot = useRef<HTMLDivElement>(null)
  const layer = useRef<HTMLElement | null>(null)
  const currentKey = useRef(assetKey)
  const lastKey = useRef(assetKey)
  const hasFrame = useRef(false)
  const onScreenHoldable = useRef(false)
  // The asset whose viewer has reported itself on screen (see `displayed`).
  const reported = useRef<{ key: string | undefined } | null>(null)
  currentKey.current = assetKey
  const onShownRef = useRef(onShown)
  onShownRef.current = onShown
  // Every new asset (and the first mount) starts as "nothing of it shown yet";
  // its own viewer reports it once it really is (a fresh viewer per asset, so
  // paging away and back reports again).
  useLayoutEffect(() => {
    // A viewer that has something up in its very first commit (an asset
    // without a file) reports before this runs (a child's layout effect comes
    // first): its report stands.
    if (!(reported.current && reported.current.key === assetKey)) {
      reported.current = null
      onShownRef.current?.(null)
    }
    if (lastKey.current === assetKey) return
    lastKey.current = assetKey
    if (layer.current && hasFrame.current) layer.current.style.visibility = "visible"
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetKey])
  // The new asset is really on screen: the held frame goes, the asset is acted on.
  const displayed = useRef((key: string | undefined, holdable: boolean) => {
    if (key !== currentKey.current) return
    reported.current = { key }
    // Known before the next asset renders: its viewer is told a frame will be held for it.
    onScreenHoldable.current = holdable
    // The new asset is up: whatever the layer held is of no further use (when
    // this one leaves it hands over its own picture or empties the layer).
    // `onScreenHoldable` stays: it says what the next asset will find under it.
    slot.current?.replaceChildren()
    layer.current = null
    hasFrame.current = false
    onShownRef.current?.(key)
  })
  const holdable = useRef((key: string | undefined, value: boolean) => {
    if (key === currentKey.current) onScreenHoldable.current = value
  })
  // Puts `element` (sized and placed like the thing it replaces, measured now,
  // while that is still laid out) into the held layer, hidden until the next flip.
  const holdElement = (element: HTMLElement, box: DOMRect, holder: HTMLElement) => {
    const origin = holder.getBoundingClientRect()
    element.className = "viewer-held"
    element.removeAttribute("style")
    element.setAttribute("aria-hidden", "true")
    Object.assign(element.style, { visibility: "hidden", left: `${box.left - origin.left}px`, top: `${box.top - origin.top}px`, width: `${box.width}px`, height: `${box.height}px` })
    holder.replaceChildren(element)
    layer.current = element
    hasFrame.current = true
  }
  const emptyLayer = () => {
    slot.current?.replaceChildren()
    layer.current = null
    hasFrame.current = false
    onScreenHoldable.current = false
  }
  const onGone = useRef((_key: string | undefined, leaving: ViewerLeaving | null) => {
    if (!leaving) return
    const holder = slot.current
    if (!holder || leaving.kind === "empty") { emptyLayer(); return }
    if (leaving.kind === "element") {
      const element = leaving.element
      // Measured now, while the element is still laid out: zoom, pan, a resized
      // window or fullscreen since it showed all move the picture on screen. A
      // sliver (2px or less on a side) was shown, but is not worth holding.
      const box = element?.isConnected ? element.getBoundingClientRect() : null
      if (!element || !box || box.width <= 2 || box.height <= 2) { emptyLayer(); return }
      holdElement(element, box, holder)
      return
    }
    const video = leaving.video
    const box = video?.isConnected ? video.getBoundingClientRect() : null
    if (!video || !box || box.width <= 2 || box.height <= 2 || video.readyState < 2 || !video.videoWidth || !video.videoHeight) { emptyLayer(); return }
    // The frame is copied at the size the stage shows it (device pixels, never above the video's own).
    const ratio = Math.max(1, window.devicePixelRatio || 1)
    const fit = Math.min(1, (box.width * ratio) / video.videoWidth, (box.height * ratio) / video.videoHeight)
    const frame = document.createElement("canvas")
    frame.width = Math.max(1, Math.floor(video.videoWidth * fit))
    frame.height = Math.max(1, Math.floor(video.videoHeight * fit))
    const context = frame.getContext("2d")
    if (!context) { emptyLayer(); return }
    try { context.drawImage(video, 0, 0, frame.width, frame.height) } catch { emptyLayer(); return }
    holdElement(frame, box, holder)
  })
  return <div className="image-viewer">
    <ImageViewerInner key={assetKey} viewerKey={assetKey} holding={hasFrame.current || onScreenHoldable.current} {...props} onDisplayed={displayed.current} onHoldable={holdable.current} onGone={onGone.current} />
    <div ref={slot} className="viewer-held-slot" />
  </div>
}
