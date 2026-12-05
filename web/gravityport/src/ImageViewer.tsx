import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import Icon from "./Icon"
import { translate, type Language } from "./i18n"
import { browserCanDisplayOriginal } from "./original-display"
import { warmViewerPreviews, type ViewerWarmItem } from "./viewer-preload"
import { captureCardFrame } from "./viewer-card-frame"

// Long edge of the provisional box for an asset whose size is not known yet.
const PROVISIONAL_EDGE = 4096
const LOADING_HINT_MS = 150
const CONTROLS_IDLE_MS = 2000
// Vertical breathing room around the fitted media: 16px top (the top half of
// the old flat 32px margin) and the floating zoom bar plus this gap at the
// bottom, so fit never tucks the picture under the bar.
const FIT_PAD_TOP = 16
// UI 审查 11-16：「适合窗口」时画面下沿离缩放条 16px（原来 8px，实测只剩 6px 显挤）。
const CONTROLS_GAP = 16

/** What a viewer that never painted a picture was showing when it went away.
 * A video hands over its current frame (the element is still laid out); an
 * error message or an empty asset hands over nothing, and the held layer is
 * cleared so an older picture can never come back. */
type ViewerLeaving = { kind: "video"; video: HTMLVideoElement | null } | { kind: "empty" }

function ImageViewerInner({ viewerKey, holding, onReady, onDisplayed, onFrame, onGone, width, height, src, originalSrc, isVideo, animated, language, disabled, fullscreen, onNavigate, onToggleFullscreen, onContextMenu, onOpenLocation, message, openLocationLabel, thumbSrc, thumbSrcSet, thumbSizes, prefetchSrcs }: {
  /** The previous asset's last frame, drawn over this viewer until its own picture has painted. */
  viewerKey: string | undefined
  /** A previous picture is being held over this viewer: no placeholder or loading hint is drawn under it. */
  holding: boolean
  /** This viewer has something to show (or failed): the held frame may go. */
  onReady: (key: string | undefined) => void
  /** What this viewer shows is really on screen: its picture (or card frame, or
   * thumbnail), a video's first frame, the failure message, or nothing for an
   * asset without a file. Reported once per mount. */
  onDisplayed: (key: string | undefined) => void
  onFrame: (key: string | undefined, element: HTMLImageElement) => void
  /** This viewer is going away: its painted picture may be handed on as the held frame.
   * `leaving` says what a picture-less viewer was showing (see ViewerLeaving). */
  onGone: (key: string | undefined, leaving: ViewerLeaving | null) => void
  width: number; height: number; src?: string; originalSrc?: string; isVideo?: boolean; animated?: boolean; language: Language; disabled: boolean
  fullscreen: boolean
  onNavigate: (direction: number) => void
  onToggleFullscreen: () => void
  onContextMenu: (x: number, y: number) => void
  onOpenLocation: () => void
  message: string
  /** 任务 359（EMPTY-11b）：按平台给「在访达/文件资源管理器中显示」，由 App 传入。 */
  openLocationLabel: string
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
}) {
  const stage = useRef<HTMLDivElement>(null)
  const controlsBar = useRef<HTMLDivElement>(null)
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
  useEffect(() => {
    if (!mediaError || !displaySrc) return
    let cancelled = false
    fetch(displaySrc, { method: "HEAD", credentials: "same-origin" })
      .then((response) => { if (!cancelled) setErrorProbe({ src: displaySrc, undecodable: response.ok }) })
      .catch(() => { if (!cancelled) setErrorProbe({ src: displaySrc, undecodable: false }) })
    return () => { cancelled = true }
  }, [mediaError, displaySrc])
  const previewEdge = previewMeasure && previewMeasure.src === src ? previewMeasure.edge : 0
  // The measured size belongs to this asset (the viewer remounts per asset), so
  // it survives the preview giving way to the original: a picture that has been
  // drawn once is never hidden again while the next file loads.
  const probedForSrc = !propsSizeKnown && probed ? probed : null
  // The card's picture the gallery was showing a moment ago, copied while the
  // grid was still in the document (see viewer-card-frame.ts). It is the first
  // frame of this viewer, and while the asset's real size is unknown its aspect
  // gives a provisional box (long edge large enough that "fit" fills the stage
  // the way the real size will), replaced in the same frame once the size is read.
  const [card] = useState(() => isVideo ? null : captureCardFrame(viewerKey))
  const provisional = !propsSizeKnown && !probedForSrc && card
    ? (card.width >= card.height ? { width: PROVISIONAL_EDGE, height: PROVISIONAL_EDGE * card.height / card.width } : { width: PROVISIONAL_EDGE * card.width / card.height, height: PROVISIONAL_EDGE })
    : null
  const usedWidth = propsSizeKnown ? width : (probedForSrc?.width || provisional?.width || width)
  const usedHeight = propsSizeKnown ? height : (probedForSrc?.height || provisional?.height || height)
  const probeSize = (element: HTMLImageElement | HTMLVideoElement) => {
    if (propsSizeKnown || !displaySrc) return
    const measuredWidth = element instanceof HTMLVideoElement ? element.videoWidth : element.naturalWidth
    const measuredHeight = element instanceof HTMLVideoElement ? element.videoHeight : element.naturalHeight
    if (measuredWidth > 0 && measuredHeight > 0) setProbed({ src: displaySrc, width: measuredWidth, height: measuredHeight })
  }
  // The preview whose pixels have been decoded and are on screen. Until it
  // matches `src`, the thumbnail underlay keeps the frame filled; clearing it
  // only after decode() means the swap never shows a blank frame, and a
  // picture with transparency never shows the thumbnail through its holes.
  const [paintedSrc, setPaintedSrc] = useState<string | null>(null)
  // Tells the wrapper this picture is on screen at a real box: the held frame
  // may go, and the picture is what a following flip hands on.
  const reportFrame = (element: HTMLImageElement) => {
    if (element.isConnected && getComputedStyle(element).visibility !== "hidden") {
      const box = element.getBoundingClientRect()
      // A box that is not laid out yet (size unknown) is never a frame worth holding.
      if (box.width > 2 && box.height > 2) onFrame(viewerKey, element)
    }
  }
  const imageRef = useRef<HTMLImageElement>(null)
  const onImageLoad = (element: HTMLImageElement) => {
    if (!underlayPendingRef.current) flushSync(() => setLoadedBare(true))
    if (src && displaySrc === src) setPreviewMeasure({ src, edge: Math.max(element.naturalWidth, element.naturalHeight) })
    probeSize(element)
    const loadedSrc = displaySrc
    const painted = () => {
      // One commit: the decoded picture shows and every layer under it goes.
      flushSync(() => setPaintedSrc(loadedSrc ?? null))
      reportFrame(element)
    }
    // A failed decode is not a painted picture. The element being replaced or
    // removed mid-decode also rejects, and the next load reports for itself; a
    // file this element still holds but cannot decode is a failed picture.
    element.decode().then(painted, () => {
      if (element.isConnected && element.getAttribute("src") === loadedSrc && element.complete) setMediaError(true)
    })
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
  // The one exception to "hidden until decoded": a picture that loads while no
  // other layer of this asset is up (a flip behind the held frame, a warm
  // cache) shows at once, as it always did; nothing is under it to double with,
  // and the layers that could come later (thumbnail, block) stay off for good.
  const [loadedBare, setLoadedBare] = useState(false)
  const imageShown = (paintedSrc === src || paintedSrc === displaySrc || loadedBare) && sizeKnown
  const showThumb = Boolean(thumbSrc) && !isVideo && !imageShown
  // Only what this very viewer shows may release the held frame: its picture
  // painted (reported by the decode callback), a video or an empty asset
  // (nothing to wait for), or a failure.
  const [underlayDone, setUnderlayDone] = useState(false)
  // The copied card picture counts as something to show: it is drawn in the
  // very first frame (when the size is known or provisional).
  const showCard = Boolean(card) && !underlayDone && !imageShown
  const nothingToWait = !src || Boolean(isVideo) || mediaError || (underlayDone && sizeKnown && Boolean(thumbSrc)) || (showCard && sizeKnown)
  // With no picture to copy, a plain block marks the place once the size is known.
  const [heldOver] = useState(holding)
  const showPlaceholder = !heldOver && !card && Boolean(src) && !isVideo && sizeKnown && !underlayDone && !imageShown
  // A restrained hint only if nothing at all has been drawable for a moment.
  const nothingShown = !heldOver && Boolean(src) && !isVideo && !mediaError && !card && !underlayDone && paintedSrc !== src && paintedSrc !== displaySrc
  // Is some other layer of this asset up (or about to be) that the picture
  // must replace in one commit?
  const underlayPendingRef = useRef(false)
  underlayPendingRef.current = !imageShown && (
    (Boolean(card) && !underlayDone)
    || (!heldOver && !card && Boolean(src) && !isVideo && !underlayDone)
    || (Boolean(thumbSrc) && !isVideo && underlayDone))
  const [slowLoad, setSlowLoad] = useState(false)
  useEffect(() => {
    if (!nothingShown) { setSlowLoad(false); return }
    const timer = window.setTimeout(() => setSlowLoad(true), LOADING_HINT_MS)
    return () => window.clearTimeout(timer)
  }, [nothingShown])
  const drawCard = useCallback((node: HTMLCanvasElement | null) => {
    if (!node || !card) return
    node.width = card.width
    node.height = card.height
    node.getContext("2d")?.drawImage(card.canvas, 0, 0)
  }, [card])
  // An image the cache had ready at mount needs no load event to show.
  useLayoutEffect(() => {
    const element = imageRef.current
    if (element && element.complete && element.naturalWidth > 0 && !underlayPendingRef.current) setLoadedBare(true)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // A picture whose size was only learnt after it was decoded is reported as
  // soon as it can be seen (the decode callback ran while it was still hidden).
  useLayoutEffect(() => {
    if (imageShown && imageRef.current) reportFrame(imageRef.current)
  }, [imageShown]) // eslint-disable-line react-hooks/exhaustive-deps
  // The picture this viewer painted is handed to the wrapper as it unmounts;
  // so is what a viewer without a picture was showing (a video's current
  // frame, an error message), read now while the media is still laid out.
  const videoRef = useRef<HTMLVideoElement>(null)
  const leaveState = useRef({ src, isVideo, mediaError })
  leaveState.current = { src, isVideo, mediaError }
  useLayoutEffect(() => () => {
    const { src: leavingSrc, isVideo: leavingVideo, mediaError: leavingError } = leaveState.current
    onGone(viewerKey, !leavingSrc || leavingError ? { kind: "empty" } : leavingVideo ? { kind: "video", video: videoRef.current } : null)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (nothingToWait) onReady(viewerKey)
  }, [nothingToWait]) // eslint-disable-line react-hooks/exhaustive-deps
  // "Shown" is stricter than "the held frame may go": it is true only while
  // something of this very asset is visible on the stage. A video counts with
  // its first frame, a failed file once the failure message is up, a picture
  // once one of its layers is up: the copied card picture, the thumbnail, or
  // the picture itself (which waits for its decode). Reported once per mount.
  const [videoFramed, setVideoFramed] = useState(false)
  const failureShown = Boolean(src) && mediaError && errorProbe !== null && errorProbe.src === displaySrc
  const layerShown = imageShown || (showCard && sizeKnown) || (showThumb && underlayDone && sizeKnown)
  const displayed = !src
    || (mediaError ? failureShown : isVideo ? videoFramed : layerShown)
  const displayedReported = useRef(false)
  useEffect(() => {
    if (displayed && !displayedReported.current) {
      displayedReported.current = true
      onDisplayed(viewerKey)
    }
  }, [displayed]) // eslint-disable-line react-hooks/exhaustive-deps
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
  const fitScale = Math.max(.01, Math.min((size.width - 48) / usedWidth, fitHeight / usedHeight, 1))
  const scale = manualScale ?? fitScale
  // Swap to the original only while the preview is on screen, when the original
  // is bigger than the preview and this view needs more device pixels than the
  // preview holds — or (task 412) when the original animates, regardless of
  // size: the still 1600 preview shows first, the original replaces it once
  // decoded and plays. Fit mode and manual zoom share the same rule. Task 413:
  // originals the browser cannot decode (TIFF/HEIC) never swap at all.
  const originalEdge = Math.max(usedWidth, usedHeight)
  const needsOriginal = !isVideo && !!originalSrc && browserCanDisplayOriginal(originalSrc) && originalSrc !== src && displaySrc === src && previewEdge > 0
    && (animated === true || (originalEdge > previewEdge && originalEdge * scale * window.devicePixelRatio > previewEdge * 1.05))
  // Manual zoom recenters on the stage again — once the picture is bigger than
  // (or freed from) the fit band, panning math owns the placement and the bar
  // is allowed to sit on top of it.
  const fitLift = manualScale === null ? fitBox?.lift ?? 0 : 0
  const clampPan = (x: number, y: number, zoom = scale) => {
    const maxX = Math.max(0, (usedWidth * zoom - size.width) / 2)
    const maxY = Math.max(0, (usedHeight * zoom - size.height) / 2)
    return { x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) }
  }
  const renderedPan = clampPan(pan.x, pan.y)
  // fitLift is a signed y-offset (negative = up): add it after the -50%
  // centering so fit mode rests 16px from the top and reserve from the bottom.
  const mediaTransform = `translate(-50%, calc(-50% + ${fitLift}px)) translate(${renderedPan.x}px, ${renderedPan.y}px)`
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
    const measure = () => {
      const stageRect = stageElement.getBoundingClientRect()
      const controlsRect = controlsElement.getBoundingClientRect()
      const bottomEdge = controlsRect.top - stageRect.top - CONTROLS_GAP
      if (!(bottomEdge > 0)) return
      const next = { height: bottomEdge - FIT_PAD_TOP, lift: (FIT_PAD_TOP - (stageRect.height - bottomEdge)) / 2 }
      setFitBox(old => old && old.height === next.height && old.lift === next.lift ? old : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(stageElement)
    observer.observe(controlsElement)
    return () => observer.disconnect()
  }, [])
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
  const pannable = usedWidth * scale > size.width || usedHeight * scale > size.height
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
        // Until the HEAD probe answers, the stage stays empty: showing "file
        // not found" first and then switching to the codec message flashed the
        // wrong reason on screen.
        ? errorProbe && errorProbe.src === displaySrc
          ? <div className="viewer-missing" role="status">
            <Icon name="image" size={32} />
            <p>{errorProbe.undecodable
              ? tr(isVideo ? "这个视频的编码 App 播放不了" : "这个文件 App 显示不了")
              : tr("找不到原始文件")}</p>
            <button onClick={onOpenLocation}>{openLocationLabel}</button>
          </div>
          : null
        : src && isVideo
          ? <video ref={videoRef} className="viewer-image" src={src} controls autoPlay loop controlsList="nofullscreen nodownload noremoteplayback" disablePictureInPicture onLoadedMetadata={event => probeSize(event.currentTarget)} onLoadedData={() => setVideoFramed(true)} onError={() => setMediaError(true)} style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform }} />
          : src
            ? <>
              {showCard && <canvas ref={drawCard} className="viewer-underlay viewer-card" aria-hidden="true" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform, objectFit: "contain", visibility: sizeKnown ? "visible" : "hidden" }} />}
              {showPlaceholder && <div className="viewer-underlay viewer-placeholder" aria-hidden="true" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform }} />}
              {showThumb && <img className="viewer-underlay" onLoad={event => { const element = event.currentTarget; element.decode().then(() => flushSync(() => setUnderlayDone(true)), () => {}) }} src={thumbSrc} srcSet={thumbSrcSet || undefined} sizes={thumbSizes || undefined} alt="" draggable={false} aria-hidden="true" style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform, objectFit: "contain", visibility: sizeKnown && underlayDone ? "visible" : "hidden" }} />}
              <img ref={imageRef} className="viewer-image" src={displaySrc} alt="" draggable={false} onLoad={event => onImageLoad(event.currentTarget)} onError={() => setMediaError(true)} style={{ width: usedWidth * scale, height: usedHeight * scale, transform: mediaTransform, objectFit: "contain", visibility: imageShown ? "visible" : "hidden" }} />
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
    {message && <div className="viewer-event" role="status" aria-live="polite"><Icon name="info" size={16} /><span>{message}</span></div>}
  </div>
}

type ViewerProps = Omit<Parameters<typeof ImageViewerInner>[0], "viewerKey" | "holding" | "onReady" | "onDisplayed" | "onFrame" | "onGone">

/** Pages through assets: each asset gets a fresh inner viewer (`assetKey`). The
 * last picture painted stays in one held layer of this wrapper: when a painted
 * viewer unmounts, its own `<img>` (already decoded, on screen a moment ago) is
 * moved into the layer, so the hand-over needs no second request and no second
 * decode, whatever the network or cache does. The layer becomes visible the
 * moment the asset changes and hides again once the new asset has something to
 * show (its thumbnail underlay or its picture decoded, size known) or has
 * failed. It is driven straight on the element, not through state: a flip must
 * never depend on a render landing in time. The layer only ever holds the
 * picture that was on screen a moment ago. Keys that never showed anything
 * (held arrow key) hand nothing over, so the layer keeps the last real
 * picture; a video that was on screen hands over its current frame (drawn
 * into a canvas); an asset that showed an error message, or had no address,
 * empties the layer, so an older picture never comes back behind the next one.
 * "On screen" is the same fact the `onShown` report carries. */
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
  currentKey.current = assetKey
  const hide = () => { if (layer.current) layer.current.style.visibility = "hidden" }
  const onShownRef = useRef(onShown)
  onShownRef.current = onShown
  // Every new asset (and the first mount) starts as "nothing of it shown yet";
  // its own viewer reports it once it really is (a fresh viewer per asset, so
  // paging away and back reports again).
  // The asset whose own viewer reported "displayed" (the one source of truth
  // for what was on screen when it goes away).
  const shownKey = useRef<string | undefined | null>(null)
  useLayoutEffect(() => {
    shownKey.current = null
    onShownRef.current?.(null)
    if (lastKey.current === assetKey) return
    lastKey.current = assetKey
    if (layer.current && hasFrame.current && !props.isVideo) layer.current.style.visibility = "visible"
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetKey])
  const release = useRef((key: string | undefined) => {
    if (key !== currentKey.current) return
    hide()
  })
  const displayed = useRef((key: string | undefined) => {
    if (key !== currentKey.current) return
    shownKey.current = key
    onShownRef.current?.(key)
  })
  const painted = useRef<{ key: string | undefined; element: HTMLImageElement } | null>(null)
  const onFrame = useRef((key: string | undefined, element: HTMLImageElement) => {
    if (key === currentKey.current) painted.current = { key, element }
    release.current(key)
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
  }
  const onGone = useRef((key: string | undefined, leaving: ViewerLeaving | null) => {
    // Something that was really on screen but is not a painted picture.
    if (leaving && shownKey.current === key) {
      painted.current = null
      const holder = slot.current
      const video = leaving.kind === "video" ? leaving.video : null
      const box = video?.isConnected ? video.getBoundingClientRect() : null
      if (!holder || !video || !box || box.width <= 2 || box.height <= 2 || video.readyState < 2 || !video.videoWidth || !video.videoHeight) { emptyLayer(); return }
      const frame = document.createElement("canvas")
      frame.width = video.videoWidth
      frame.height = video.videoHeight
      try { frame.getContext("2d")?.drawImage(video, 0, 0) } catch { emptyLayer(); return }
      holdElement(frame, box, holder)
      return
    }
    const mine = painted.current
    if (!mine || mine.key !== key) return
    painted.current = null
    const holder = slot.current
    const { element } = mine
    if (!holder || !element.isConnected || element.naturalWidth === 0) return
    // Measured now, while the element is still laid out: zoom, pan, a resized
    // window or fullscreen since it painted all move the picture on screen.
    const box = element.getBoundingClientRect()
    if (box.width <= 2 || box.height <= 2) return
    holdElement(element, box, holder)
  })
  return <div className="image-viewer">
    <ImageViewerInner key={assetKey} viewerKey={assetKey} holding={hasFrame.current || painted.current !== null} {...props} onReady={release.current} onDisplayed={displayed.current} onFrame={onFrame.current} onGone={onGone.current} />
    <div ref={slot} className="viewer-held-slot" />
  </div>
}
