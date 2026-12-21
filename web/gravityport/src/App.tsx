import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import Icon from "./Icon"
import ToolbarSelect from "./ToolbarSelect"
import ColumnControl from "./ColumnControl"
import ImageViewer from "./ImageViewer"
import { clearWarmedViewerPreviews, neighborPreviewSources, neighborThumbSources, type ViewerWarmItem } from "./viewer-preload"
import { PINTEREST_CHROME_IDLE, PinterestPinDetail, PinterestView, pinImageCountText, type PinterestChrome, type PinterestViewHandle } from "./PinterestView"
import { openExternalPinterestLink } from "./pinterest-links"
import { pinterestFormat, pinterestText } from "./pinterest-strings"
import { canCopyPinterestImage, fetchPinterestStatus, type PinterestPin, type PinterestStatus } from "./pinterest-api"
import { translate, type Language } from "./i18n"
import { buildContextMenu, buildGroupMenu, buildLearningLibraryMenu, buildPinterestPinMenu, type MenuContext, type MenuEntry } from "./context-menus"
import { createStack, renameStack, dissolveStack, removeAssetsFromStack, addAssetsToStack, reorderStack, moveStackMembers, assignStackToGroup, trashStack, restoreAssets, permanentlyDeleteAssets, emptyTrash, listStackMemberIds, listStackMemberPaths, dropAssetsOnCard } from "./library-actions"
import { planStackDropUndo, runStackDropUndo } from "./stack-drop-undo"
import { describeError, importFailureTail, messageForErrorCode, errorMessage } from "./error-messages"
import {
  dragIdsForCard, dragGhostCount, pointOutsideWindow, nativeDragPaths,
  createNativeDragController, moveBlockRelative, stackMemberPaths, undoPlanForStackDrop, planStackMerge,
  collectDragOutPaths, type DragOutUnit,
  type StackUndoPlan,
} from "./card-drag"
import { runImport, collectDroppedFiles, excludeLibraryFiles } from "./import-pipeline"
import { groupNameForActive } from "./import-target"
import { importVisibleInActiveView, pasteImportDecision, renameSynthesizedPasteFiles } from "./paste-import"
import { trashRemainingDays } from "./trash-ui"
import { desktopAPI, isClipboardTurn, takeClipboardTurn, writeTextToClipboard as writeText, type UpdateReadyState } from "./desktop"
import { AnnouncementLayer } from "./AnnouncementLayer"
import { useAnnouncements } from "./use-announcements"
import { focusSelection, logicalSelection, pruneSelection, replaceSelection, syncSelectionDropped, syncSelectionKeep, syncSelectionPrune, toggleModifierSelection } from "./selection"
import { captureMenuTarget, deleteSubject, expandDeleteTargets, galleryViewKey, galleryViewState, menuTargetStillValid, type DeleteSubject, type MenuTarget } from "./operation-target"
import { boxFromPoints, boxesIntersect, marqueeAutoScrollDelta, marqueeAutoScrollStep, marqueeSelection, masonryCardBoxes, MARQUEE_AUTO_SCROLL_TICK_MS, MARQUEE_DRAG_THRESHOLD_PX, type Box } from "./marquee"
import { resolvePromptSaveTarget, type PromptDraft } from "./prompt-edit"
import { isEditableTarget } from "./keyboard"
import { galleryKeyAction, isFocusSearchKey, menuSelectAllTarget, mouseNavDirection, neighbourAssetId, resolveNavHistoryShortcut } from "./gallery-keys"
import { type GenerationDisplay } from "./version-tree"
import { VERSION_CANVAS_ENTRY, historyForAsset, versionCanvasOffered } from "./version-canvas-model"
import { LEARNING_LIBRARY_ENTRY, learningLibraryIdForActive, learningLibraryIdFromDropRow } from "./learning-library-entry"
import { learningFilterParams, type LearningFilter } from "./learning-guide-model"
import { LearningLibraryPanel } from "./LearningLibraryPanel"
import { computeConversationRounds } from "./conversation-rounds"
import { groupExportFilename, sanitizeAssetForExport } from "./feature-parity"
import { describeSource, inspectorHeaderLine, promptNotice, trashReasonNotice, SOURCE_LABEL_MAP, humanSize } from "./inspector-info"
import { vendorLabelFor, visibleTags, fitTagsInTwoLines } from "./tag-display"
import {
  buildMasonryModel, galleryImageSizes, galleryModelSignature, locateMasonryWindow, masonryCardCss, masonryExtentCss,
  type MasonryModel,
} from "./gallery-window"
import { readStoredColumns, resolveInitialColumns, writeStoredColumns } from "./gallery-columns"
import {
  buildScrollRecord, GalleryScrollMemory, isGalleryScrollKey, listAppended, listChangedInPlace, pickLayoutAnchor, resolveLayoutAnchorScrollTop,
  resolveRestoredScrollTop, revealCardScrollTop, shouldSmoothScrollToTop,
  type GalleryScrollRecord, type LayoutAnchor,
} from "./gallery-scroll-memory"
import { deriveEmptyState } from "./empty-state"
import { describeGroupStats } from "./group-stats"
import { createLibrarySync, parseRevisionCounter, type LibrarySyncCommit, type LibrarySyncController, type LibrarySyncHooks, type LibrarySyncView } from "./library-sync"
import { applyStackPositions, focusAfterRemoval, followedGroupRename, mergeNextPage, pageTotalIsCurrent, removedCardCount, stackViewDead, viewCardTotal, viewerSuccessorAfterRemoval } from "./gallery-reconcile"
import {
  checkVersionConsistency,
  createReadyGate,
  fill,
  installResultFeedback,
  libraryLocationFailureText,
  mapUpdateResult,
  type UpdateUiState,
} from "./app-lifecycle"
import {
  fetchAssetPage, fetchAssetSelectionPage, fetchAsset, fetchAssetDetail, fetchNavigation, fetchLibraryLocation, fetchHealth,
  fetchProjects, fetchAssetVersions, fetchAssetGenerationHistory, setAssetsFavorite, setAssetsCurated,
  toggleAssetFavorite, updateAssetMetadata, uploadVideoPoster, moveAssetsToTrash, setAssetsGroup,
  createGroup, renameGroup, recolorGroup, reorderGroups, fetchGroupStats, deleteGroupKeepingAssets, mergeGroups, fetchRawGroupAssets,
  createLearningLibrary, renameLearningLibrary, deleteLearningLibrary, fetchLearningLibrary, fetchLearningState, addToLearningLibrary as addAssetsToLearningLibrary, removeFromLearningLibrary as removeAssetsFromLearningLibrary,
  moveAssetsToStack, openLibraryFolder,
  fetchSchemaUpgradeNotice, acknowledgeSchemaUpgradeNotice,
  fetchLibraryRevision, fetchLibraryChanges, fetchGalleryRows, readMutationState,
  mosaMutationHeaders, mergeDetailAnswer, mergeHistoryAsset, keepLoadedTexts, loadedTextKey, takeCompleteAnswer, withCompleteText, revisionIsNewer, galleryImageSrcSet, type MosaAsset, type MosaNavigation, type MosaLibraryLocation,
  type AssetQuery, type AssetPage, type MosaVersionRow, type MosaGenerationHistory, type MosaRecipeHistory,
  fetchAssetRecipes,
  fetchImportSimilarCheck, resolveImportDuplicates, type ImportSimilarState,
  fetchWebCapturePairRequests, decideWebCapturePairRequest, type MosaWebCapturePairRequest,
  fetchLiveDeletionRequests, decideLiveDeletionRequest, reportViewerPresence, type MosaLiveDeletionRequest,
} from "./mosa-api"
import { assetNoteDrafts } from "./asset-note-drafts"
import { createAssetResponseGate, isCardOf, mergeAssetField, type AssetField } from "./asset-responses"
import { type AuthorizationResult } from "./AuthorizationModal"
import { ConfirmDialogs } from "./ConfirmDialogs"
import ImportReviewDialog, { type ImportReviewData, type ImportReviewDecision } from "./ImportReviewDialog"
import type { AlreadyInLibraryEntry } from "./import-pipeline"
import { VideoPosterQueue } from "./video-poster"
import { MenuRow } from "./MenuRow"
import { isVideoUrl, ThumbMedia, VideoMark } from "./ThumbMedia"
import { needsImagePlaceholder } from "./original-display"
import { GroupDialogs } from "./GroupDialogs"
import { PINTEREST_ENTRY, SettingsDialog } from "./SettingsDialog"
import { VersionSection } from "./VersionSection"
import VersionCanvas from "./VersionCanvas"
import { InspectorDetails } from "./InspectorDetails"
import { Sidebar } from "./Sidebar"
import {
  INSPECTOR_SECONDARY_DELAY_MS, INSPECTOR_SECONDARY_IMPLICIT_MIN_MS, INSPECTOR_SECONDARY_IMPLICIT_IDLE_TIMEOUT_MS, createInspectorSecondaryCache, startInspectorSecondaryLoad, type InspectorSecondaryLoad,
} from "./inspector-secondary"
import { createViewPending, viewPendingDimmed, type ViewPendingPhase } from "./view-pending"
import { loadWithRetry } from "./navigation-retry"

type Scope = "all" | "favorite" | "unorganized" | "trash"

function loadPreferences() {
  try {
    const value = JSON.parse(localStorage.getItem("gravityport.preferences") || "{}")
    return {
      appearance: ["跟随系统", "浅色", "深色"].includes(value.appearance) ? value.appearance : "跟随系统",
      cardInfo: value.cardInfo === true,
      language: value.language === "en" ? "en" as const : "zh" as const,
      skipTrashConfirm: localStorage.getItem("gravityport.skip-trash-confirm") === "1",
    }
  } catch {
    return { appearance: "跟随系统", cardInfo: false, language: "zh" as const, skipTrashConfirm: false }
  }
}

/** Inspector header line "kind · source · date". Whole-sentence templates keep
 *  the kind word singular — the bare "图片" key is the filter buttons' plural. */
// 任务 359（写死文字 2）：版本树副行里的 provider 原值（chatgpt 等小写代号）
// 过一遍显示名；型号是设备数据，保留原文。
const PROVIDER_LABELS: Record<string, string> = {
  chatgpt: "ChatGPT", gemini: "Gemini", flow: "Flow", "google-ai-studio": "Google AI Studio",
  jimeng: "即梦", midjourney: "Midjourney", codex: "Codex", cowart: "Cowart", grok: "Grok",
}

// Task 146 card dragging.
const CARD_DRAG_THRESHOLD_PX = 8
const NATIVE_DRAG_MAX_FILES = 512

// A press can end without this window seeing its release (released over
// another window, or a system mouse move arriving between another input
// source's press and release). A system move that reports the primary button
// up means the press is over, so a card drag or marquee must end rather than
// follow the cursor. Script-dispatched events carry no button state and are
// left alone.
const primaryPressEnded = (event: PointerEvent) => event.isTrusted && (event.buttons & 1) === 0

type CardDragGesture = {
  pointerId: number
  startX: number; startY: number; lastX: number; lastY: number
  pressedId: string
  dragIds: string[]
  /** Root-gallery stack cards among the dragged cards (their stack ids): each
   *  stack travels as one unit, to the sidebar or out of the window. */
  stackIds: string[]
  insideStack: boolean
  /** Inside a stack, some dragged members are not loaded (a cross-page
   *  selection): the drag still hands off out of the window, but cannot
   *  reorder. Set once the user has been told. */
  reorderBlockedNoted?: boolean
  dragging: boolean
  /** True while a hand-off with stacks waits for their member paths. */
  awaitingPaths: boolean
  frame: number | null
  pathsOverLimit: boolean
  nativeController: ReturnType<typeof createNativeDragController>
  membersAbort: AbortController | null
  membersPromise: Promise<{ paths: string[]; overLimit: boolean }> | null
}
type CardDragFinish = { dragIds: string[]; pressedId: string; stackIds: string[]; insideStack: boolean }

type CardDropTarget = { cardId: string; placement: "before" | "after"; mode: "stack-target" | "reorder" }
type CardSideTarget = { kind: "group"; name: string } | { kind: "ungrouped" } | { kind: "learning-library"; id: string }

function sideDropTargetAt(x: number, y: number): CardSideTarget | null {
  const element = document.elementFromPoint(x, y)
  const groupRow = element?.closest?.("[data-drop-group]")
  if (groupRow) {
    const name = groupRow.getAttribute("data-drop-group") || ""
    return name ? { kind: "group", name } : null
  }
  // 任务 459：拖到侧栏学习库行是「加入」，不是移动；堆叠整叠加入。访达拖文件
  // 到学习库行不支持（行上没有原生 drop 处理，自然不响应）。
  const libraryRowId = learningLibraryIdFromDropRow(element)
  if (libraryRowId) return { kind: "learning-library", id: libraryRowId }
  if (element?.closest?.("[data-drop-ungroup]")) return { kind: "ungrouped" }
  return null
}

function cardElementAt(x: number, y: number): HTMLElement | null {
  return document.elementFromPoint(x, y)?.closest?.(".asset-card:not(.asset-card-virtual-placeholder)") || null
}

const GALLERY_PAGE_SIZE = 100
// The stack move endpoint takes at most this many dragged members (A2).
const STACK_MOVE_MAX_IDS = 20_000
// Virtualization thresholds mirror the gallery QA budgets: below this many
// loaded assets every card mounts; above it only the viewport window stays in
// the DOM (real cards in the hydrate zone, same-geometry placeholders in the
// warm zone) and top/bottom spacers preserve the scroll extent.
const GALLERY_MOUNT_ALL_THRESHOLD = 320
/** Duration of the back-to-top glide (a trip of up to three screens). */
const GALLERY_TO_TOP_GLIDE_MS = 360
const GALLERY_WINDOW_WARMUP_PX = 1200
const GALLERY_HYDRATE_WARMUP_PX = 400
const GALLERY_MAX_MOUNTED_CARDS = 380
const GALLERY_MAX_HYDRATED_CARDS = 320

// View return cache (11-28): leaving a gallery view keeps its list, the sync
// baseline it was exact at, and the thumbnails that were on screen. Coming
// back while the library revision still equals that baseline shows the list
// at once instead of re-fetching every loaded page in series, and the
// on-screen thumbnails are decoded before the swap, so the remounted cards
// never flash their black background. Stack views are not kept: their page
// carries the live stack summary the empty-stack exit reads.
// A prompt edit or version canvas started on a card row, waiting for the
// complete row (see awaitingComplete in App).
type AwaitingComplete = { action: "edit-prompt" | "open-canvas"; project: string; assetId: string }
// Waits before reading an inspected card's complete row again after a failed
// read; one more try after each.
const COMPLETE_LOAD_RETRY_MS = [500, 1500]
// How long a card's complete-row read waits for a detail request already on
// its way (the selection's, a live sync's) before asking itself.
const COMPLETE_DETAIL_WAIT_MS = 2000
// A read of a complete row that has not answered by then counts as failed,
// so a request that hangs still reaches the retries and the failure notice.
const COMPLETE_LOAD_TIMEOUT_MS = 15000
// A prompt edit or version canvas waiting on a card row gives up after this
// long, whatever its reads are doing (a hung sign-in, a card that keeps
// changing).
const COMPLETE_WAIT_MS = 20000

type ViewReturnSnapshot = {
  assets: MosaAsset[]
  nextCursor: string | null
  total: number | null
  /** Sync baseline the list was exact at; null when it was not (a sync in
   * flight, a card pinned by the viewer) — such a view always re-fetches. */
  revision: number | null
  /** currentSrc of the thumbnails on screen when the view was left. */
  warm: string[]
}
const VIEW_RETURN_CACHE_LIMIT = 3
const WARM_DECODE_BUDGET_MS = 150
const WARM_DECODE_MAX_IMAGES = 48
const IMPORT_REVIEW_EARLY_RETRIES_MS = [100, 200, 400, 800]

function onScreenThumbSources(grid: HTMLElement | null): string[] {
  if (!grid) return []
  const box = grid.getBoundingClientRect()
  const sources: string[] = []
  for (const image of grid.querySelectorAll<HTMLImageElement>(".asset-card img")) {
    const rect = image.getBoundingClientRect()
    if (rect.bottom <= box.top || rect.top >= box.bottom || rect.width === 0) continue
    if (image.currentSrc && image.complete && image.naturalWidth > 0) sources.push(image.currentSrc)
    if (sources.length >= WARM_DECODE_MAX_IMAGES) break
  }
  return sources
}

/** A thumbnail to decode ahead of its card: either a resolved URL (a card
 * that was on screen) or the card's own src/srcset/sizes, so the browser
 * picks the very file the card will ask for. */
type WarmSource = { src: string; srcSet?: string; sizes?: string }

/** The grid's live column tracks — the inputs of the masonry model. */
function readGalleryTracks(grid: HTMLElement): { columns: number; columnWidth: number; gap: number } | null {
  const styles = getComputedStyle(grid)
  const tracks = styles.gridTemplateColumns.split(/\s+/).map(value => Number.parseFloat(value)).filter(Number.isFinite)
  const columnWidth = tracks[0] || 0
  if (!(columnWidth > 0)) return null
  return { columns: tracks.length, columnWidth, gap: Number.parseFloat(styles.columnGap) || 0 }
}

/** The thumbnails `list` will show on its first screen once it replaces the
 * grid's content: lay it out with the grid's current tracks, at the restored
 * position when the view has one (else the top), and describe each card's
 * image exactly as the card renders it. Videos and undisplayable originals
 * paint no decodable still, so they are skipped. */
function firstScreenThumbs(list: MosaAsset[], grid: HTMLElement | null, record: GalleryScrollRecord | null | undefined): WarmSource[] {
  if (!grid || !list.length) return []
  const tracks = readGalleryTracks(grid)
  if (!tracks) return []
  const model = buildMasonryModel(list.map(a => a.height / a.width), tracks.columns, tracks.columnWidth, tracks.gap, { spanWide: true })
  const styles = getComputedStyle(grid)
  const padding = (Number.parseFloat(styles.paddingTop) || 0) + (Number.parseFloat(styles.paddingBottom) || 0)
  const maxScrollTop = Math.max(0, model.totalHeight + padding - grid.clientHeight)
  const ids = list.map(a => a.id)
  const scrollTop = record ? resolveRestoredScrollTop(model, ids, record, grid.clientHeight, maxScrollTop) : 0
  const sources: WarmSource[] = []
  for (const index of locateMasonryWindow(model, scrollTop, grid.clientHeight, 0, WARM_DECODE_MAX_IMAGES)) {
    const a = list[index]
    const src = a.thumbnail_url
    if (!src || isVideoUrl(src) || needsImagePlaceholder(src)) continue
    sources.push({ src, srcSet: galleryImageSrcSet(a) || undefined, sizes: galleryImageSizes(model.placements[index].width) })
  }
  return sources
}

/** Decode `sources` off-DOM, waiting at most `budgetMs`. The images stay
 * referenced in `keep` until the next warm-up so their decoded bitmaps are
 * still cached when the real cards mount. */
async function warmDecode(sources: WarmSource[], budgetMs: number, keep: { current: HTMLImageElement[] }): Promise<void> {
  const images = sources.map(source => {
    const image = new Image()
    image.decoding = "async"
    // sizes and srcset before src, so the selection never starts on src alone.
    if (source.sizes) image.sizes = source.sizes
    if (source.srcSet) image.srcset = source.srcSet
    image.src = source.src
    return image
  })
  keep.current = images
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.allSettled(images.map(image => image.decode())),
    new Promise(resolve => { timer = setTimeout(resolve, budgetMs) }),
  ])
  if (timer !== undefined) clearTimeout(timer)
}

type NavSnapshot = {
  active: string
  stackId: string
  stackName: string
  query: string
  sortOrder: string
  assetType: string
}

/** One toast action button (task 142): the undo affordance on trash toasts. */
type ToastAction = { label: string; run: () => void; valid?: () => boolean }

type ToastState = { text: string; action?: ToastAction; duration?: number; overViewer?: boolean } | null

/** localStorage for the remembered column count; blocked storage (privacy
 * mode, denied access) just means the choice is not remembered. */
function columnsStorage(): { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void } {
  try { return window.localStorage } catch { return { getItem: () => null, setItem: () => {} } }
}

export default function App() {
  // macOS already draws the native window buttons with titleBarStyle=hiddenInset;
  // Windows also owns its native caption buttons. Only the browser mockup
  // needs the decorative circles from the original GravityPort design.
  const desktop = desktopAPI()
  const nativeChromeClass = desktop && navigator.platform.startsWith("Mac")
    ? "native-desktop native-darwin"
    : desktop ? "native-desktop" : ""
  const [assets, setAssets] = useState<MosaAsset[]>([])
  const [navigation, setNavigation] = useState<MosaNavigation | null>(null)
  const [library, setLibrary] = useState<MosaLibraryLocation | null>(null)
  const [health, setHealth] = useState<{ productVersion: string; gitSha: string; distribution: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [importing, setImporting] = useState(false)
  // Task 291: finished imports queue their review lists; the first one shows
  // once settings/viewer/confirmation dialogs are closed.
  const [importReviewQueue, setImportReviewQueue] = useState<ImportReviewData[]>([])
  const [importReviewBusy, setImportReviewBusy] = useState(false)
// 任务 359（S-03 / EMPTY-02）：loadError 存错误本身，渲染时再翻译——
// version-mismatch 与 project-switch 各有固定句且前者不显示「重试」。
type NextPageResult =
  | { status: "merged"; merged: MosaAsset[] }
  | { status: "end" | "busy" | "stale" | "failed" }
type ViewerOp = { id: number; project: string; viewKey: string; session: number; assetId: string }
type LoadErrorState = { kind: "version-mismatch" } | { kind: "project-switch" } | { kind: "load"; error: unknown } | null
  const [loadError, setLoadError] = useState<LoadErrorState>(null)
  // The view key of the list the grid holds (set when a load commits). The
  // cards take gestures only while it equals the view the sidebar, search and
  // filters ask for right now; see operation-target.ts.
  const [cardsViewKey, setCardsViewKey] = useState("")
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [pageTotal, setPageTotal] = useState<number | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [project, setProject] = useState("default")
  const [projects, setProjects] = useState<string[]>([])
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const [navHistory, setNavHistory] = useState<{ stack: NavSnapshot[]; index: number }>(() => ({
    stack: [{ active: "所有素材", stackId: "", stackName: "", query: "", sortOrder: "newest", assetType: "all" }],
    index: 0,
  }))
  const [assetType, setAssetType] = useState("all")
  const [sortOrder, setSortOrder] = useState("newest")
  const [active, setActive] = useState("所有素材")
  const [stackId, setStackId] = useState("")
  const [stackName, setStackName] = useState("")
  const [selected, setSelected] = useState("")
  const [settings, setSettings] = useState(false)
  // 11-16 用户定：左下角显示安装编号（和官网后台安装明细一样取前 8 位…后 4 位），
  // 点它仍打开设置；浏览器预览、旧主进程拿不到编号时照旧写「设置」。
  const [installationId, setInstallationId] = useState("")
  useEffect(() => {
    desktopAPI()?.getInstallationId?.()
      .then((id) => setInstallationId(typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : ""))
      .catch(() => {})
  }, [])
  const [settingTab, setSettingTab] = useState("常规与外观")
  // Set by entries that open Settings for one 连接 card (the Pinterest guide);
  // cleared when the window closes so a later plain open starts at the top.
  const [settingsRevealCard, setSettingsRevealCard] = useState<"pinterest" | null>(null)
  useEffect(() => {
    if (!settings) setSettingsRevealCard(null)
  }, [settings])
  const [backgroundCapture, setBackgroundCapture] = useState<{ supported: boolean; enabled: boolean }>({ supported: false, enabled: true })
  const [backgroundCaptureBusy, setBackgroundCaptureBusy] = useState(false)
  useEffect(() => {
    if (!settings || settingTab !== "连接") return
    let active = true
    desktopAPI()?.getBackgroundCaptureState?.().then(state => {
      if (active) setBackgroundCapture({ supported: state.supported === true, enabled: state.enabled === true })
    }).catch(() => {
      if (active) setBackgroundCapture({ supported: false, enabled: true })
    })
    return () => { active = false }
  }, [settings, settingTab])
  // A connect/disconnect from Settings remounts PinterestView so it rereads
  // the status instead of showing boards of an account that is gone.
  const [pinterestViewKey, setPinterestViewKey] = useState(0)
  // What the Pinterest view reports for the top bar and right column, and the handle it answers to.
  const [pinterestChrome, setPinterestChrome] = useState<PinterestChrome>(PINTEREST_CHROME_IDLE)
  const pinterestChromeRef = useRef<PinterestChrome>(PINTEREST_CHROME_IDLE)
  pinterestChromeRef.current = pinterestChrome
  const pinterestViewRef = useRef<PinterestViewHandle>(null)
  const pinterestConnectedRef = useRef<boolean | null>(null)
  // True once the status is known and no account is connected (nor waiting to
  // be reconnected): the sidebar row then carries the 企业账号 tag. One local
  // status read at launch, then whatever the view or Settings report.
  const [pinterestUnconnected, setPinterestUnconnected] = useState(false)
  const reportPinterestStatus = (status: PinterestStatus) => setPinterestUnconnected(!status.connected && !status.needsReconnect)
  const onPinterestStatus = (status: PinterestStatus) => {
    reportPinterestStatus(status)
    const connected = status.connected && !status.needsReconnect
    if (pinterestConnectedRef.current !== null && pinterestConnectedRef.current !== connected) setPinterestViewKey(k => k + 1)
    pinterestConnectedRef.current = connected
  }
  useEffect(() => {
    if (!PINTEREST_ENTRY) return
    const controller = new AbortController()
    fetchPinterestStatus(controller.signal).then(reportPinterestStatus).catch(() => {})
    return () => controller.abort()
  }, [])
  const [preferences] = useState(loadPreferences)
  const [appearance, setAppearance] = useState<string>(preferences.appearance)
  const [cardInfo, setCardInfo] = useState(preferences.cardInfo)
  const [language, setLanguage] = useState<Language>(preferences.language)
  const tr = (text: string) => translate(text, language)
  // 任务 359（HC-16）：分组统计「按来源」的原始来源码过显示名。
  const sourceDisplayLabel = (code: string) => {
    const known = SOURCE_LABEL_MAP[code]
    return known ? tr(known) : code
  }
  const providerDisplayLabel = (provider: string) => {
    const known = PROVIDER_LABELS[provider]
    return known ? tr(known) : provider
  }
  const [savedLocally, setSavedLocally] = useState(true)
  useEffect(() => {
    try {
      localStorage.setItem("gravityport.preferences", JSON.stringify({ appearance, cardInfo, language }))
      setSavedLocally(true)
    } catch { setSavedLocally(false) }
    document.documentElement.lang = language === "en" ? "en" : "zh-CN"
  }, [appearance, cardInfo, language])
  // The desktop shell rebuilds its menu and notification language from this.
  useEffect(() => {
    desktopAPI()?.setLocale?.(language === "en" ? "en" : "zh")
  }, [language])
  const [detail, setDetail] = useState(true)
  const [expandedPrompt, setExpandedPrompt] = useState(false)
  const [promptVariant, setPromptVariant] = useState<1 | 2>(1)
  const [expandedIntro, setExpandedIntro] = useState(false)
  const [expandedInstruction, setExpandedInstruction] = useState(false)
  const [expandedTags, setExpandedTags] = useState(false)
  // Collapsed tag-row capacity: how many items (vendor name + visible tags)
  // fit on two lines with "+N" and "添加标签" at the end. Measured, not guessed.
  const [tagFitCount, setTagFitCount] = useState(0)
  const tagsRowRef = useRef<HTMLDivElement>(null)
  const tagsMeasureRef = useRef<HTMLDivElement>(null)
  const [addingTag, setAddingTag] = useState(false)
  const [tagDraft, setTagDraft] = useState("")
  const [tagError, setTagError] = useState("")
  const [preview, setPreview] = useState(false)
  // Mirrors of the viewer for async work that finishes after the user has
  // moved on: whether it is open now, and the picture a delete started from
  // while its request is still in flight (a second delete waits for the next
  // picture to be on screen).
  const previewRef = useRef(false)
  previewRef.current = preview
  // The one operation (delete, restore, permanent delete) the viewer has in
  // flight. Everything an operation does when its request answers is judged by
  // its own record: the project and view it started in, and the viewer
  // session. Only the operation that holds this slot can free it.
  const viewerOpRef = useRef<ViewerOp | null>(null)
  const viewerOpSeqRef = useRef(0)
  const viewerSessionRef = useRef(0)
  // The latest page-turn of the viewer, and the picture and session a delete
  // confirmation was opened for (see navigateAsset and confirmDelete).
  const navigateSeqRef = useRef(0)
  // The page-boundary fetch a press has on its way: the viewer session, the picture it started from and the list it saw.
  const crossingPageRef = useRef<{ session: number; fromId: string | undefined; cursor: string | null; page: Promise<MosaAsset[] | null> } | null>(null)
  const deleteViewerRef = useRef<{ session: number; assetId: string } | null>(null)
  // The asset the open viewer has really drawn (or whose failure it shows):
  // null from the moment another asset takes the stage until it is on screen.
  // Delete, restore and permanent delete in the viewer act on this one only.
  const viewerShownIdRef = useRef<string | null>(null)
  // The picture really on screen in the open viewer (the last one reported shown), for the presence report.
  const [viewerShownId, setViewerShownId] = useState<string | null>(null)
  // Rows this client has removed from the view (trash, restore, permanent
  // delete) since the list was last loaded: a page that was already on its way
  // never puts them back.
  const removedLocallyRef = useRef<Set<string>>(new Set())
  // A video the viewer lets go of before its file is deleted (a playing video
  // holds its file open, which blocks the delete on Windows).
  const [releasedMediaId, setReleasedMediaId] = useState("")
  // Task 177: in-app viewer fullscreen (window stays a window — the OS
  // fullscreen API is deliberately untouched). Never persisted: it resets
  // whenever the viewer closes.
  const [viewerFullscreen, setViewerFullscreen] = useState(false)
  // The context menu carries its target with it: stack menus act on the
  // right-clicked stack without touching the selection, so the handlers read
  // the menu state instead of guessing from the focused asset.
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[]; target: MenuContext["target"] | "group" | "learning-library" | "pinterest-pin"; selectionCount: number; stackId: string; stackName: string; stackCount: number; groupName?: string; learningLibrary?: { id: string; name: string }; pin?: PinterestPin; frozen?: { target: MenuTarget; asset?: MosaAsset } } | null>(null)
  // The menu clamps into the window by its real rendered size, not a row
  // estimate: the effect measures after mount and corrects before paint.
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    if (!menu) { setMenuPos(null); return }
    const node = menuRef.current
    setMenuPos({
      left: Math.max(8, Math.min(menu.x, window.innerWidth - (node?.offsetWidth || 192) - 8)),
      top: Math.max(8, Math.min(menu.y, window.innerHeight - (node?.offsetHeight || 320) - 8)),
    })
  }, [menu])
  const [deleting, setDeleting] = useState(false)
  // The ids the move-to-trash confirmation was opened for. The dialog names
  // them and confirming moves exactly them, whatever is selected by then.
  const [deleteTargetIds, setDeleteTargetIds] = useState<string[]>([])
  // What the open confirmation names, fixed together with its target.
  const [deleteSubjectNow, setDeleteSubjectNow] = useState<DeleteSubject | null>(null)
  const [query, setQuery] = useState("")
  const [debouncedQuery, setDebouncedQuery] = useState("")
  const [searchComposing, setSearchComposing] = useState(false)
  const [columns, setColumns] = useState(() => resolveInitialColumns(readStoredColumns(columnsStorage()), window.innerWidth))
  const [foregroundToast, setToast] = useState<ToastState>(null)
  // A background save must not replace an undo action or restart its timer.
  const [exportToasts, setExportToasts] = useState<{ text: string }[]>([])
  const toast: ToastState = foregroundToast ?? exportToasts[0] ?? null
  const [expandedSections, setExpandedSections] = useState([true, true, true])
  const [groupRename, setGroupRename] = useState<{ original: string; draft: string } | null>(null)
  const [stackRename, setStackRename] = useState<{ stackId: string; initialName: string; draft: string } | null>(null)
  const [stackDissolveConfirm, setStackDissolveConfirm] = useState<{ stackId: string; stackCount: number } | null>(null)
  const [stackTrashConfirm, setStackTrashConfirm] = useState<{ stackId: string; stackCount: number } | null>(null)
  // Task 142: the trash's own confirmations — permanent delete carries the ids
  // captured at menu time; neither shares state with the move-to-trash dialog
  // and neither honors the 「不再提醒」 suppression.
  const [permanentDeleteIds, setPermanentDeleteIds] = useState<string[] | null>(null)
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState(false)
  const [groupCreateWithSelection, setGroupCreateWithSelection] = useState<{ target: "asset" | "stack"; targetStackId?: string; ids?: string[]; draft: string } | null>(null)
  const [groupCreateError, setGroupCreateError] = useState("")
  const [groupStats, setGroupStats] = useState<{ name: string; values: Record<string, unknown> } | null>(null)
  const [groupDeleteConfirm, setGroupDeleteConfirm] = useState<string | null>(null)
  const [groupMerge, setGroupMerge] = useState<{ source: string; target: string } | null>(null)
  const [exportingGroup, setExportingGroup] = useState("")
  // 任务 459：学习库对话框三件套（照分组的填写框/确认框），加上学习库视图右栏
  // 页签的当前项与顶栏就地改名的编辑态。
  const [learningLibraryCreate, setLearningLibraryCreate] = useState<{
    draft: string
    error: string
    // 新建后接着把这份来源加进去：右键「新建学习库…」带来的所选 / 堆叠 / 整组。
    pending: { assetIds?: string[]; stackIds?: string[]; groupName?: string } | null
  } | null>(null)
  const [learningLibraryRename, setLearningLibraryRename] = useState<{ id: string; original: string; draft: string; error: string } | null>(null)
  const [learningLibraryDeleteConfirm, setLearningLibraryDeleteConfirm] = useState<{ id: string; name: string } | null>(null)
  const [learnTab, setLearnTab] = useState<"guide" | "details">("guide")
  const learnTabUserSetRef = useRef(false)
  const [learnLibraryNameEditing, setLearnLibraryNameEditing] = useState(false)
  const [learnLibraryNameDraft, setLearnLibraryNameDraft] = useState("")
  // 任务 464：学习手册的图墙过滤（条目来源 / 单次学习）、未学习张数与设置关闭触发重报价。
  const [learnFilter, setLearnFilter] = useState<LearningFilter | null>(null)
  const suppressLearnAutoFocusRef = useRef(false)
  const [learnPendingCount, setLearnPendingCount] = useState(0)
  const [learnSettingsRefreshKey, setLearnSettingsRefreshKey] = useState(0)
  const [learnMetaRefreshTick, setLearnMetaRefreshTick] = useState(0)
  const prevSettingsOpenRef = useRef(false)
  useEffect(() => {
    if (prevSettingsOpenRef.current && !settings) setLearnSettingsRefreshKey(k => k + 1)
    prevSettingsOpenRef.current = settings
  }, [settings])
  const [skipConfirm, setSkipConfirm] = useState(preferences.skipTrashConfirm)
  // 「不再提醒」persists across sessions like the preference it is.
  useEffect(() => {
    try { localStorage.setItem("gravityport.skip-trash-confirm", skipConfirm ? "1" : "0") } catch { /* session-only */ }
  }, [skipConfirm])
  // Update check state machine (app-lifecycle).
  const [updateState, setUpdateState] = useState<UpdateUiState>({ phase: "idle" })
  // Task 231 — the main process owns update checks and staged a verified
  // package; the sidebar and the about panel keep a restart-to-update button.
  const [updateReady, setUpdateReady] = useState<UpdateReadyState | null>(null)
  const [restartPending, setRestartPending] = useState(false)
  // Rename notice (task 116): shown once at first-screen render.
  const [renameNoticeOpen, setRenameNoticeOpen] = useState(false)
  // Task 350: post-upgrade check failure notice. Shown after the first screen
  // (or live, when the background check fails while the App is open); one
  // 「知道了」 latch lives on the failed verify record server-side.
  const [schemaNotice, setSchemaNotice] = useState<{ backupPath: string; targetVersion: number | null; checkedAt: string | null } | null>(null)
  const schemaNoticeOpen = schemaNotice !== null
  // Task 333 — browser extension pairing requests awaiting the user's decision.
  // The server's list is authoritative; SSE only signals a refetch.
  const [pairRequests, setPairRequests] = useState<MosaWebCapturePairRequest[]>([])
  const pairRequestsRef = useRef<MosaWebCapturePairRequest[]>([])
  pairRequestsRef.current = pairRequests
  const pairDecidingRef = useRef<Set<string>>(new Set())
  const pairRefreshRef = useRef<() => void>(() => {})
  const pairDecideRef = useRef<(id: string, result: AuthorizationResult) => void>(() => {})
  // Task 385 — live deletion requests (an MCP AI assistant asking before it
  // trashes the asset the viewer shows). Same authoritative-list shape as
  // the pairing queue; both feed one authorization dialog queue.
  const [liveDeleteRequests, setLiveDeleteRequests] = useState<MosaLiveDeletionRequest[]>([])
  // The service clock the queue was fetched against: the countdown computes
  // from it, not from this machine's Date.now (task 385 rule 20).
  const [liveDeleteServerNow, setLiveDeleteServerNow] = useState(0)
  const liveDeleteRequestsRef = useRef<MosaLiveDeletionRequest[]>([])
  liveDeleteRequestsRef.current = liveDeleteRequests
  const liveDecidingRef = useRef<Set<string>>(new Set())
  const liveRefreshRef = useRef<() => void>(() => {})
  const liveDecideRef = useRef<(id: string, result: AuthorizationResult) => void>(() => {})
  // The merged authorization queue: pairing first, deletions behind. Every
  // "an authorization dialog is up" check reads this, so the dialogs layer
  // correctly no matter which kind is showing (task 385 rule 21).
  const authorizationQueue: Array<{ kind: "pair"; row: MosaWebCapturePairRequest } | { kind: "delete"; row: MosaLiveDeletionRequest }> = [
    ...pairRequests.map(row => ({ kind: "pair" as const, row })),
    ...liveDeleteRequests.map(row => ({ kind: "delete" as const, row })),
  ]
  const authorizationQueueRef = useRef(authorizationQueue)
  authorizationQueueRef.current = authorizationQueue
  const authorizationActive = authorizationQueue.length > 0
  const activeImportReview = importReviewQueue[0]
  const importReviewBlocked = Boolean(
    settings || preview || deleting || permanentDeleteIds || emptyTrashConfirm || renameNoticeOpen
    || schemaNoticeOpen
    || groupRename || groupDeleteConfirm || groupMerge || groupStats || stackRename || groupCreateWithSelection
    || stackDissolveConfirm || stackTrashConfirm || authorizationActive,
  )
  const [versions, setVersions] = useState<MosaVersionRow[] | null>(null)
  const [generationHistory, setGenerationHistory] = useState<MosaGenerationHistory | null>(null)
  const menuRequestRef = useRef(0)
  const [relationBusy, setRelationBusy] = useState(false)
  const [relationDrafts, setRelationDrafts] = useState<Record<string, string>>({})
  const [newRelation, setNewRelation] = useState<{ anchor: string; other: string; direction: string; type: string } | null>(null)
  // Task 148: the related-generation picker shows six rows until expanded.
  const [showAllRelationChoices, setShowAllRelationChoices] = useState(false)
  // undefined: the recipe history has not answered for this asset yet;
  // null: it answered with none. Web captures keep their references there.
  const [recipeHistory, setRecipeHistory] = useState<MosaRecipeHistory | null | undefined>(undefined)
  // Task 316: the three inspector fetches below used to swallow failures, so
  // a broken endpoint looked identical to "no data". One flag per fetch; the
  // affected section shows 加载失败 instead of its empty text.
  const [inspectorFetchError, setInspectorFetchError] = useState({ versions: false, history: false, recipes: false })
  const [versionTreeOpen, setVersionTreeOpen] = useState(false)
  const [canvasOpen, setCanvasOpen] = useState(false)
  const [canvasSession, setCanvasSession] = useState(0)
  // Remote announcements (batch 2026-12-11b): an alert is a modal dialog, a
  // notice a quiet card. Neither shows before the first screen, nor over the
  // viewer, the settings window, the version canvas, the import review, a
  // context menu or any other dialog (importReviewBlocked already lists most
  // of those; native dialogs opened inside a panel are watched by the hook);
  // they take their turn when those close.
  // `loading` is true again on every view change; only the very first load
  // counts here, or a notice would blink out whenever the user navigates.
  const [firstScreenShown, setFirstScreenShown] = useState(false)
  useEffect(() => { if (!loading) setFirstScreenShown(true) }, [loading])
  const announcements = useAnnouncements(language, {
    firstScreenPending: !firstScreenShown,
    overlayOpen: Boolean(importReviewBlocked || activeImportReview || canvasOpen || menu
      || learningLibraryCreate || learningLibraryRename || learningLibraryDeleteConfirm),
  })
  const announcementAlertOpen = announcements.current?.level === "alert"
  // The key, copy and paste listeners are armed by effects; they read the ref
  // so an alert that just opened is already in force (same reason as the
  // rename and upgrade notices above).
  const announcementAlertRef = useRef(announcementAlertOpen)
  announcementAlertRef.current = announcementAlertOpen
  // The version compare keeps its selection inside the block (task 217); the
  // blocks remount per asset, so switching assets resets both to defaults.
  // The prompt draft is bound to one concrete asset; it never outlives the
  // asset (or project) it was opened for.
  // `base` is the complete prompt the draft started from (a card row's prompt
  // is only a prefix, see MosaAsset.complete).
  const [promptEdit, setPromptEdit] = useState<PromptDraft | null>(null)
  // The detail requests in flight (`project\0id` → the answer or null;
  // selection and live sync) and the complete-row loads
  // (`project\0id\0updated_at`), so one asset version is asked for once.
  const detailInFlightRef = useRef(new Map<string, Promise<MosaAsset | null>>())
  const completeLoadsRef = useRef(new Map<string, Promise<MosaAsset>>())
  // The texts this window read can be out of date with no update time
  // moving: a server repair keeps updated_at (library-repaired), and so may
  // a backfill or a writer the live sync could not follow. Each reload for
  // such a change (reloadWithFreshTexts) starts a new text epoch: a read
  // still on its way from before never lands, the inspected asset is read
  // again (detailEpoch), and the reload does not keep the complete texts
  // the window held (staleTextKeysRef, loadedTextKey) — only those read
  // since.
  const textEpochRef = useRef(0)
  const staleTextKeysRef = useRef<Set<string> | null>(null)
  const [detailEpoch, setDetailEpoch] = useState(0)
  // A complete row whose texts were read in the current text epoch: what an
  // edit, a copy or the version canvas may start from. One read before the
  // library changed under it counts as a card until it is read again.
  const textIsCurrent = (row: MosaAsset) => row.complete && !staleTextKeysRef.current?.has(loadedTextKey(row))
  // The selection the detail effect last read for (`project\0id`): a new
  // text epoch reads the same one again without blanking its sections.
  const detailTargetRef = useRef("")
  // The inspector's secondary sections (versions, generation history, recipe
  // references) are read after the selection holds still, and an asset read a
  // moment ago answers from this cache (inspector-secondary.ts). Anything that
  // says the library changed empties it.
  const [inspectorSecondaryCache] = useState(() => createInspectorSecondaryCache())
  // True from a selection change until the history request answers (or
  // failed): the history section shows no "暂无生成记录" meanwhile, since
  // "not read yet" is not "none".
  const [historyPending, setHistoryPending] = useState(false)
  // Whose sections the three states below hold. A selection change renders
  // once before its effect resets them: that frame still holds the previous
  // asset's sections, whose own "none" line must not stand under this one.
  const [sectionsOwner, setSectionsOwner] = useState("")
  // The running read of the inspected asset's sections, so an action that
  // needs its lineage right now (the card menu) can start it without waiting
  // for the selection to settle.
  const secondaryLoadRef = useRef<{ key: string; load: InspectorSecondaryLoad } | null>(null)
  // The recipe history the inspected asset's own detail row carried, with the
  // text epoch it was read in: the recipes section takes it instead of asking
  // `/recipes` for the same snapshots.
  const detailRecipesRef = useRef<{ key: string; epoch: number; recipes: MosaRecipeHistory } | null>(null)
  // A prompt edit or version canvas started on a card row (MosaAsset.complete
  // false) waits here until the inspected row is complete, then starts from
  // that very row; a selection or project change drops it. Each start is its
  // own object: the latest one wins, and a failure or deadline only ends the
  // start it was recorded for.
  const [awaitingComplete, setAwaitingComplete] = useState<AwaitingComplete | null>(null)
  // The start that went on or gave up last: it does so once only.
  const settledAwaitingRef = useRef<AwaitingComplete | null>(null)
  // The inspected card whose complete row could not be read after the
  // retries (`key` as inspectorCardKey), with the start the reads ran for.
  const [completeLoadFailed, setCompleteLoadFailed] = useState<{ key: string; waiting: AwaitingComplete | null } | null>(null)
  // A start past COMPLETE_WAIT_MS.
  const [awaitingExpired, setAwaitingExpired] = useState<AwaitingComplete | null>(null)
  const [savingPromptId, setSavingPromptId] = useState<string | null>(null)
  // Masonry placements retain each original image's intrinsic aspect ratio.
  // Only items intersecting the viewport's warm/hydrate bands are mounted.
  const [galleryWindow, setGalleryWindow] = useState<{
    model: MasonryModel; mounted: number[]; hydrated: number[];
  } | null>(null)
  const appRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement | null>(null)
  // The grid element itself, as state: every listener that belongs to the grid
  // is bound to this node (its mount and unmount), never to what a view toggle
  // (the viewer, Pinterest, the version canvas) happens to leave in `preview`.
  const [gridNode, setGridNode] = useState<HTMLDivElement | null>(null)
  const bindGrid = useCallback((node: HTMLDivElement | null) => { gridRef.current = node; setGridNode(node) }, [])
  const assetsRef = useRef<MosaAsset[]>([])
  // Task 248 — one serial poster queue per app run; it tracks which assets
  // were already attempted so nothing retries within this run.
  const videoPosterQueueRef = useRef<VideoPosterQueue | null>(null)
  if (!videoPosterQueueRef.current) {
    videoPosterQueueRef.current = new VideoPosterQueue((target, blob) =>
      uploadVideoPoster(target.project_id, target.id, blob))
  }
  const viewKeyRef = useRef("")
  // Task 152 scroll restore. committedViewKeyRef is the view key of the cards
  // actually displayed: the load effect's viewKeyRef flips the moment a switch
  // starts, while the grid still shows the old view — recording against it
  // there would file the old cards' position under the new view (browser
  // clamp-scrolls during the swap would poison it too). liveScrollRef holds
  // the freshest record of the displayed view; the load effect folds it into
  // the table when the view changes. pendingScrollRestoreRef is the restore
  // the next committed load owes: every cross-view switch sets it, a preview
  // open re-arms it for the close.
  const scrollMemoryRef = useRef<GalleryScrollMemory>(new GalleryScrollMemory(30))
  const committedViewKeyRef = useRef("")
  const liveScrollRef = useRef<{ key: string; record: GalleryScrollRecord } | null>(null)
  const pendingScrollRestoreRef = useRef<{ viewKey: string; reveal: boolean } | null>(null)
  const restoringScrollRef = useRef(false)
  const viewReturnCacheRef = useRef(new Map<string, ViewReturnSnapshot>())
  const warmImagesRef = useRef<HTMLImageElement[]>([])
  // The bottom-right "back to top" button shows once the gallery is more than
  // one screen down.
  const [showToTop, setShowToTop] = useState(false)
  // The view identity the current selection was made in (same key as the
  // load effect's viewKey); a mismatch resets the selection.
  const selectionViewKeyRef = useRef("")
  // One-shot inspection target ("show in library") that survives the
  // selection reset of the view change it causes.
  const pendingInspectRef = useRef("")
  // The open viewer's picture moving with the next view switch (see
  // exitStackReplace): that view's kept list is reused only if it holds it.
  const viewerHandoffRef = useRef("")
  const cutIdsRef = useRef<string[]>([])
  // One-up token per blank-menu open: the async clipboard answer may only
  // patch the menu that asked for it, never one opened later in its place.
  const blankMenuTokenRef = useRef(0)
  const readyGateRef = useRef<ReturnType<typeof createReadyGate> | null>(null)
  if (!readyGateRef.current) {
    readyGateRef.current = createReadyGate(() => {
      desktopAPI()?.reportRendererReady?.().catch(() => {})
    })
  }
  const versionOkRef = useRef(false)
  const firstPageOkRef = useRef(false)
  const sseOpenRef = useRef(false)
  const deletingRef = useRef(deleting)
  const settingsRef = useRef(settings)
  const renameNoticeRef = useRef(renameNoticeOpen)
  const schemaNoticeRef = useRef(schemaNoticeOpen)
  const loadingRef = useRef(loading)
  deletingRef.current = deleting
  const permanentDeleteRef = useRef(permanentDeleteIds)
  permanentDeleteRef.current = permanentDeleteIds
  settingsRef.current = settings
  renameNoticeRef.current = renameNoticeOpen
  schemaNoticeRef.current = schemaNoticeOpen
  loadingRef.current = loading
  const dismissRenameNotice = () => {
    setRenameNoticeOpen(false)
    desktopAPI()?.acknowledgeRenameNotice?.().catch(() => {})
  }
  // Task 350: ask the local service whether the failed post-upgrade check
  // still owes the user its dialog. The rename notice opens first when both
  // are due; this one waits for it to close. Never opens over another dialog.
  const maybeShowSchemaUpgradeNotice = () => {
    if (loadingRef?.current) return
    if (deletingRef.current || settingsRef.current || renameNoticeRef.current || schemaNoticeRef.current || authorizationQueueRef.current.length > 0) return
    fetchSchemaUpgradeNotice().then((notice) => {
      if (notice?.shouldShow !== true) return
      if (deletingRef.current || settingsRef.current || renameNoticeRef.current || schemaNoticeRef.current || authorizationQueueRef.current.length > 0) return
      setSchemaNotice({
        backupPath: String(notice.backupPath || ""),
        targetVersion: notice.targetVersion ?? null,
        checkedAt: notice.checkedAt ?? null,
      })
    }).catch(() => {})
  }
  const dismissSchemaUpgradeNotice = () => {
    setSchemaNotice(null)
    acknowledgeSchemaUpgradeNotice().catch(() => {})
  }

  const [systemDark, setSystemDark] = useState(false)
  useEffect(() => {
    setExpandedPrompt(false)
    setRecipeHistory(undefined)
    setRelationDrafts({})
    setNewRelation(null)
    setPromptVariant(1)
    setExpandedIntro(false)
    setExpandedInstruction(false)
    setExpandedTags(false)
    setAddingTag(false)
    setTagDraft("")
    setTagError("")
    // A draft belongs to the asset it was opened for: selecting another asset
    // discards it instead of letting it drain into the new selection.
    setPromptEdit(null)
  }, [selected])
  // Keep ordinary keystrokes debounced, and wait for the IME to commit.
  useEffect(() => {
    if (searchComposing || query === debouncedQuery) return
    const timer = setTimeout(() => setDebouncedQuery(query), 180)
    return () => clearTimeout(timer)
  }, [query, debouncedQuery, searchComposing])
  const scope: Scope = active === "收藏" ? "favorite" : active === "待整理" ? "unorganized" : active === "回收站" ? "trash" : "all"
  // The Pinterest row browses the user's live boards (PinterestView), not
  // local assets; the gallery underneath stays mounted but out of reach.
  const pinterestActive = PINTEREST_ENTRY && active === "Pinterest"
  const source = active.startsWith("source:") ? active.slice(7) : undefined
  const group = active.startsWith("group:") ? active.slice(6) : undefined
  // 任务 459：learn:<id> 是学习库视图——图墙按 learningLibrary 过滤、堆叠不折叠，
  // 搜索和类型筛选照常可用（都在这个学习库的范围内）。
  const learningLibraryId = learningLibraryIdForActive(active) || undefined
  const learnFilterQuery = learningLibraryId ? learningFilterParams(learnFilter) : {}
  const learnFilterKey = learningLibraryId && learnFilter ? `${learnFilter.kind}:${learnFilter.id}` : ""
  const mediaKind = assetType === "image" ? "img" : assetType === "video" ? "video" : "all"
  // A2: inside a stack the default order is the stack's own (manual) order;
  // 名称排序 stays available. The page request, the view key, the live sync
  // query, import insertion and stack reorder all read this one value.
  const gallerySort: AssetQuery["sort"] = stackId && sortOrder !== "name" ? "manual" : sortOrder as AssetQuery["sort"]
  const buildQuery = (cursor?: string): AssetQuery => ({
    project, q: debouncedQuery, scope, mediaKind, sort: gallerySort,
    ...(source ? { source } : {}), ...(group ? { group } : {}),
    ...(learningLibraryId ? { learningLibrary: learningLibraryId, ...learnFilterQuery } : {}),
    ...(stackId ? { stackId } : {}),
    ...(cursor ? { cursor } : {}),
  })
  // ── Review 2-6: incremental library sync ──
  // One controller owns the gallery's reconciliation baseline. Pushes,
  // reconnects, the app's own mutations and freshly committed pages all just
  // schedule a sync; the merge result lands through applySyncCommit below.
  // The old viewer-pending reload and the 292 SSE gate are gone: the viewer
  // stays open while syncs run, and its card is pinned/stepped per commit.
  const importingRef = useRef(false)
  const galleryLoadingRef = useRef(false)
  const librarySyncRef = useRef<LibrarySyncController | null>(null)
  if (!librarySyncRef.current) {
    librarySyncRef.current = createLibrarySync({
      hooks: () => syncHooksRef.current as LibrarySyncHooks,
      fetchRevision: project => fetchLibraryRevision(project),
      fetchChanges: (project, since) => fetchLibraryChanges(project, since),
      fetchRows: (query, assetIds, boundaryCursor, stackIds) => fetchGalleryRows(query, assetIds, boundaryCursor, stackIds),
      readMutationState: () => readMutationState(),
      readView: () => syncViewProviderRef.current(),
      isPaused: () => galleryLoadingRef.current || importingRef.current || viewerOpRef.current !== null,
    })
  }
  // The view snapshot the controller reads at request and commit time; the
  // provider is re-bound every render so it always sees the current state.
  const syncViewProviderRef = useRef<() => LibrarySyncView>(() => {
    throw new Error("library sync view provider not ready")
  })
  const syncHooksRef = useRef<LibrarySyncHooks | null>(null)
  // Import batches that arrived while the user was scrolled away from the top
  // of an insert-eligible view; the toast's 查看 button (or the next batch
  // landing while the user is back at the top) flushes them at the front.
  const pendingImportCardsRef = useRef<MosaAsset[]>([])
  // Project-switch transaction: the last project whose gallery actually
  // loaded, plus the view snapshot to restore when a later switch fails.
  const lastGoodProjectRef = useRef(project)
  const projectRevertRef = useRef<(() => void) | null>(null)
  const projectRevertKeyRef = useRef("")
  // In-flight background work that a view change invalidates. The load
  // effect's cleanup aborts all of them, so a stale response can never land.
  const paginationAbortRef = useRef<AbortController | null>(null)
  const selectAllAbortRef = useRef<AbortController | null>(null)
  // Bumped on every committed gallery (re)load; pagination compares it so a
  // window that reloaded under an in-flight page discards that page.
  const loadGenerationRef = useRef(0)
  useEffect(() => {
    const controller = new AbortController()
    // A same-view refresh (a sync fallback, the 刷新 menu) must re-fetch the
    // WHOLE loaded window: collapsing back to the first page would throw away
    // the user's scrolled pages. Incremental syncs never come through here.
    const viewKey = galleryViewKey({ project, active, query: debouncedQuery, sortOrder: gallerySort, assetType, stackId, learnFilterKey })
    const windowRefresh = viewKeyRef.current === viewKey && assetsRef.current.length > GALLERY_PAGE_SIZE
    // Task 152 scroll restore: a real view switch owes the next committed load
    // a restore (recorded position, or the top when the view was never
    // visited). Before the key is overwritten, fold the displayed view's live
    // record — the last scrolled anchor plus the still-current loaded count
    // and focused card — into the memory table. Recording keys off the
    // committed view key, not this one: until the new data commits, the grid
    // still shows the outgoing view.
    const isViewSwitch = viewKeyRef.current !== viewKey
    const revealId = isViewSwitch ? pendingInspectRef.current : ""
    const revealMember = stackId ? revealId : ""
    // Set below when the open viewer's picture is handed to this view.
    let handoffTarget = ""
    if (isViewSwitch) {
      const leavingKey = committedViewKeyRef.current
      // Return cache — before reset(), while the baseline still belongs to
      // the leaving view and its cards are still on screen.
      const leavingStackId = (() => {
        try { return String((JSON.parse(leavingKey || "[]") as unknown[])[5] ?? "") } catch { return "?" }
      })()
      // Not while texts read before a library change are still on screen
      // (reloadWithFreshTexts): returning would bring them back.
      if (leavingKey && assetsRef.current.length && !leavingStackId && !staleTextKeysRef.current) {
        const sync = librarySyncRef.current
        const cache = viewReturnCacheRef.current
        cache.delete(leavingKey)
        cache.set(leavingKey, {
          assets: assetsRef.current,
          nextCursor: nextCursorRef.current,
          total: pageTotalRef.current,
          revision: sync?.quiescent() ? sync.getBaseline() : null,
          warm: onScreenThumbSources(gridRef.current),
        })
        while (cache.size > VIEW_RETURN_CACHE_LIMIT) {
          const oldest = cache.keys().next()
          if (oldest.done) break
          cache.delete(oldest.value)
        }
      }
      // The sync baseline belongs to the view it merged into; the fresh view
      // establishes its own.
      librarySyncRef.current?.reset()
      const live = liveScrollRef.current
      if (leavingKey) {
        // No live record means the view was never scrolled (it sits at the
        // top): still remember it, or its focused card is lost on return.
        const base = live && live.key === leavingKey
          ? live.record
          : { anchorId: "", anchorOffset: 0, scrollTop: 0, loaded: 0, selected: "" }
        // switchProject empties assets before this effect runs; the record's
        // own loaded count is still the one the leaving view displayed.
        scrollMemoryRef.current.set(leavingKey, {
          ...base,
          loaded: assetsRef.current.length || base.loaded,
          // A focus the app picked is not remembered as the user's: coming
          // back lands on the first card again, still implicit.
          selected: selectionRef.current.selected === implicitFocusRef.current ? "" : selectionRef.current.selected,
        })
      }
      liveScrollRef.current = null
      if (leavingKey) pendingScrollRestoreRef.current = { viewKey, reveal: Boolean(revealId) }
    }
    viewKeyRef.current = viewKey
    // Selection is bound to the view it was made in. A project, search,
    // filter, sort or stack change resets it here — before anything loads —
    // so Delete/favorite/group can never reach assets that the current view
    // no longer shows. Pagination and same-view refreshes keep the entries
    // that are still visible (pruned after the fetch below). A pending
    // explicit inspection ("show in library") survives the reset once.
    if (selectionViewKeyRef.current !== viewKey) {
      selectionViewKeyRef.current = viewKey
      // Task 152: a view remembered with a focused card re-inspects it instead
      // of falling back to the first card; "show in library" still wins.
      const preserve = pendingInspectRef.current
        || scrollMemoryRef.current.get(viewKey)?.selected
        || ""
      pendingInspectRef.current = ""
      handoffTarget = viewerHandoffRef.current
      viewerHandoffRef.current = ""
      // A select-all started in the old view is stale now: drop it so the
      // post-load prune below can seat the new view's implicit single card.
      selectAllAbortRef.current?.abort()
      pendingSelectAllRef.current = null
      applySelection([], preserve)
      anchorIdRef.current = ""
    }
    setLoading(true)
    galleryLoadingRef.current = true
    setLoadError(null)
    const run = async () => {
      try {
        // Review 2-6 D.1: a view with no baseline yet pins one from the
        // server's revision counter before the first page is requested.
        const baselineAtStart = await librarySyncRef.current?.ensureBaseline(project) ?? null
        if (controller.signal.aborted) return
        // Back to a kept view: its list is exactly the library at the revision
        // it was left at, so it commits at once without fetching a page. When
        // the library has moved on since, the sync baseline drops back to that
        // revision below and the journal since then is replayed into the list
        // like any live change (a gap the journal cannot cover falls back to
        // a same-view reload, which keeps the cards live). Re-fetching the
        // whole remembered window instead held an active library's every
        // return behind the dimmed loading state.
        // A view the viewer's picture is handed to reuses its kept list only
        // when the list holds that picture; otherwise it reads its page (a
        // member taken out of a dissolved stack is not in the kept list).
        const cachedView = isViewSwitch ? viewReturnCacheRef.current.get(viewKey) : undefined
        const returning = cachedView && (!handoffTarget || cachedView.assets.some(item => item.id === handoffTarget))
          ? cachedView : undefined
        const reuse = returning && returning.revision !== null && baselineAtStart !== null
          && returning.revision <= baselineAtStart
          // A freshly detached asset can still be folded into a cached
          // stack. Pruning against that snapshot would drop the reveal.
          && (!revealId || returning.revision === baselineAtStart)
          ? returning : null
        let page: AssetPage = reuse
          ? { assets: reuse.assets, nextCursor: reuse.nextCursor, total: reuse.total, revision: null, stack: null }
          : await fetchAssetPage(buildQuery(), { signal: controller.signal })
        let collected = reuse ? [...reuse.assets] : page.assets
        // The window is as current as its OLDEST page: a later page read
        // after another write must not vouch for the earlier ones. A page
        // with no revision leaves the window without one (the revision read
        // before the load stands in).
        let windowRevision: string | null = page.revision
        const noteWindowPage = (revision: string | null) => {
          const next = parseRevisionCounter(revision)
          const kept = parseRevisionCounter(windowRevision)
          windowRevision = next == null || kept == null ? null : next < kept ? revision : windowRevision
        }
        // Follow-up pages until `target` items are collected — shared by the
        // same-view window refresh and the scroll restore (a remembered view
        // must come back with at least the window it was left with, or the
        // remembered anchor card would not exist yet).
        const followUpPages = async (target: number) => {
          // A fixed 30-page ceiling silently truncated a 4,249-item loaded
          // gallery to 3,100 items on every same-view SSE refresh. Derive the
          // work budget from the previously loaded window instead, allowing
          // partial/duplicate pages without permitting an unbounded loop.
          const budget = revealMember ? Math.max(target, page.stack?.count ?? 0) : target
          const maxFollowupPages = Math.max(30, Math.ceil(budget / GALLERY_PAGE_SIZE) * 2)
          const seenIds = new Set(collected.map(item => item.id))
          const seenCursors = new Set<string>()
          let cursor: string | undefined = page.nextCursor ?? undefined
          let followupPages = 0
          // A search result can point past the first page of its stack.
          while (cursor && (collected.length < target || (revealMember && !seenIds.has(revealMember)))) {
            if (followupPages >= maxFollowupPages || seenCursors.has(cursor)) {
              throw new Error("Gallery refresh pagination could not restore the previously loaded window")
            }
            seenCursors.add(cursor)
            followupPages += 1
            // Fetch only the remaining window tail. Fetching a full final
            // page overshot the old window size (4,249 -> 4,250) and would
            // make the next cursor skip unseen results if we sliced locally.
            page = await fetchAssetPage(buildQuery(cursor), {
              cursor, limit: collected.length >= target ? GALLERY_PAGE_SIZE : Math.min(GALLERY_PAGE_SIZE, target - collected.length),
              signal: controller.signal,
            })
            if (controller.signal.aborted) return
            noteWindowPage(page.revision)
            for (const item of page.assets) {
              if (seenIds.has(item.id)) continue
              seenIds.add(item.id)
              collected.push(item)
            }
            cursor = page.nextCursor ?? undefined
          }
        }
        if (windowRefresh) {
          await followUpPages(Math.max(assetsRef.current.length, GALLERY_PAGE_SIZE))
        } else if (isViewSwitch && !reuse) {
          const remembered = scrollMemoryRef.current.get(viewKey)
          const target = Math.max(GALLERY_PAGE_SIZE, remembered?.loaded ?? 0)
          if (target > collected.length || revealMember) await followUpPages(target)
        }
        if (controller.signal.aborted) return
        // Decode the thumbnails the view's first frame shows before the swap,
        // so the fresh cards never paint their black background: coming back
        // to a kept view, the ones that were on screen when it was left (the
        // restored position shows them again); entering a stack, the members
        // that land on its first screen — mostly never downloaded, since only
        // the cover showed outside, and lazy images would only start loading
        // after that first frame. A hidden window shows no flash, and defers
        // decoding anyway.
        const warm = !isViewSwitch || document.visibilityState !== "visible" ? []
          : returning?.warm.length ? returning.warm.map(src => ({ src }))
            : stackId ? firstScreenThumbs(collected, gridRef.current, scrollMemoryRef.current.get(viewKey))
              : []
        if (warm.length) {
          await warmDecode(warm, WARM_DECODE_BUDGET_MS, warmImagesRef)
          if (controller.signal.aborted) return
        }
        // 355: a sync fallback's same-view reload can land on a stack view
        // whose members were all removed while this batch was dropped. The
        // reload itself succeeds (the stack row survives with 0 members), so
        // the STACK_NOT_FOUND catch below never runs — the live summary the
        // stack page already carries is the verdict, same as the incremental
        // path's. Exit before committing the empty window.
        if (stackId && stackViewDead(page.stack)) {
          exitStackReplace()
          return
        }
        // Cross-page selections outrun the loaded window, so only ids the
        // PREVIOUS window contained can be re-judged against the fresh one:
        // a member that left the view is dropped, off-page members are kept
        // (no information about them changed).
        const previousIds = new Set(assetsRef.current.map(item => item.id))
        // The displayed view becomes this key only now — scroll recording and
        // restore consumption key off it, so anything still in flight files
        // under the outgoing view.
        committedViewKeyRef.current = viewKey
        setCardsViewKey(viewKey)
        // Card rows of unchanged assets keep the complete texts the window
        // already read (keepLoadedTexts): the inspector must not drop to a
        // prefix that a selection could copy by hand. Not those read before
        // the library changed without their update time moving
        // (reloadWithFreshTexts): this reload drops them all.
        const stale = staleTextKeysRef.current
        staleTextKeysRef.current = null
        setAssets(old => keepLoadedTexts(old, collected, stale))
        setNextCursor(page.nextCursor)
        setPageTotal(page.total)
        loadGenerationRef.current += 1
        // The list now comes straight from the server: nothing this client
        // removed earlier can reappear in it, so the page filter starts over.
        removedLocallyRef.current = new Set()
        // Keep only the selection entries the fresh view still contains; the
        // inspector re-lands on a member of the surviving selection, or —
        // when the view change emptied it — on the view's first card, the
        // design's implicit single selection.
        const validIds = new Set(collected.map(item => item.id))
        const kept = selectionRef.current
        const pruned = pruneSelection(
          kept.selectedIds,
          kept.selected,
          id => validIds.has(id) || !previousIds.has(id),
        )
        // A background refresh must not touch the selection while a
        // select-all is running or queued: applySelection bumps the selection
        // revision, which the select-all loop reads as "the user took over"
        // and silently drops the whole run. The commit replaces the selection
        // wholesale anyway; a real view switch is reset above, not here.
        const selectAllBusy = selectAllInFlightRef.current || pendingSelectAllRef.current !== null
        // 任务 464：学习库里点了「来自 N 张」或学习记录行（或正过滤着），换出来的
        // 图墙不隐式选第一张——459 的规则会因此把右栏切到「详情」，收走用户刚
        // 点的手册。不在图墙里了的选中照常剪掉。
        const keepUnselectedForLearn = Boolean(learnFilterKey) || suppressLearnAutoFocusRef.current
        suppressLearnAutoFocusRef.current = false
        const firstCardFallback = keepUnselectedForLearn ? "" : collected[0]?.id
        if (!selectAllBusy && (pruned.changed || (!keepUnselectedForLearn && !pruned.selectedIds.length && !pruned.selected))) {
          const fallback = pruned.selected
            || (pruned.selectedIds.length ? pruned.selectedIds[0] : firstCardFallback)
            || ""
          // The first card, or a kept focus that was already the app's pick,
          // stays implicit (see implicitFocusRef).
          const implicit = !pruned.selectedIds.length
            && (!pruned.selected || pruned.selected === implicitFocusRef.current)
          applySelection(pruned.selectedIds, fallback, implicit)
        }
        lastGoodProjectRef.current = project
        if (!firstPageOkRef.current) {
          firstPageOkRef.current = true
          readyGateRef.current?.markFirstPageOk()
        }
        // The committed window now reflects the library as of this revision:
        // fold it into the baseline and reconcile whatever came after. A kept
        // list is exact at the revision it was left at, not at today's.
        librarySyncRef.current?.notePageRevision(windowRevision, reuse ? reuse.revision : baselineAtStart)
        // No revision at all (none read before the load, none on the pages):
        // the window cannot be kept in sync, so read it again.
        if (librarySyncRef.current && librarySyncRef.current.getBaseline() == null) scheduleReloadRetry(viewKey)
        else cancelReloadRetry()
        // Sidebar counts after a view switch: the switch reset the sync
        // baseline, so a batch still in flight for the outgoing view (trash
        // a card, click 回收站 at once) is discarded and its navigation
        // refresh never runs. The page above already shows that change; the
        // counts (and the 清空回收站 button that hangs off trash > 0) must
        // match it, so re-read them once the new view has committed.
        if (isViewSwitch) {
          loadWithRetry(() => fetchNavigation(project, controller.signal), { signal: controller.signal }).then(data => {
            if (!controller.signal.aborted) setNavigation(data)
          }).catch(() => {})
        }
      } catch (error) {
        if (controller.signal.aborted) return
        // A failed load for a freshly switched-to project is a failed switch:
        // restore the last project that actually loaded, with its view state.
        if (project !== lastGoodProjectRef.current) {
          revertProjectSwitch()
          return
        }
        // Review 中10: back/forward (or a delayed exit) landed on a stack the
        // library no longer has. Leave it instead of showing an error view —
        // the history entry is replaced, so going back again never returns.
        if ((error as { code?: string }).code === "STACK_NOT_FOUND") {
          exitStackReplace()
          return
        }
        // A same-view reload (a live-sync fallback, a refresh) failed: the
        // old window stays on screen with no sync baseline behind it, so
        // nothing would bring it up to date. Retry on a backoff.
        if (committedViewKeyRef.current === viewKey) scheduleReloadRetry(viewKey)
        setLoadError({ kind: "load", error })
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
          galleryLoadingRef.current = false
          // Syncs were paused behind this load; whatever queued up runs now.
          librarySyncRef.current?.schedule()
        }
      }
    }
    void run()
    return () => {
      controller.abort()
      paginationAbortRef.current?.abort()
      // A background refresh (same view) must not cancel the user's explicit
      // selection work: the cross-page select-all and a history select carry
      // their own view/intent/revision guards, so they land safely or discard
      // themselves — aborting them here only dropped in-flight actions
      // whenever a derivative landed mid-click.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, active, debouncedQuery, sortOrder, assetType, stackId, learnFilterKey, refreshKey])
  // Opening the preview unmounts the grid: re-arm the restore so closing it —
  // even after the viewer paged and re-focused — returns to the pre-preview
  // position and only reveals the focused card (task 152).
  useEffect(() => {
    if (!preview) return
    pendingScrollRestoreRef.current = { viewKey: committedViewKeyRef.current, reveal: true }
  }, [preview])
  // Closing the viewer, or moving it to another picture, releases the pin:
  // the kept card reconciles against the view once and disappears (or moves
  // to its place) if it no longer matches there (review 2-6 B.5).
  useEffect(() => {
    librarySyncRef.current?.releaseViewer(preview ? selected : undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, selected])
  const refreshNavigation = () => setRefreshKey(value => value + 1)
  // Backoff for a failed same-view reload: 1 s, 2 s, 4 s … capped at 30 s.
  // Bound to the view it was scheduled for: another view's failure replaces
  // it (and starts its own count), a committed window cancels it.
  const reloadRetryRef = useRef<{ attempts: number; viewKey: string; timer: ReturnType<typeof setTimeout> | null }>({ attempts: 0, viewKey: "", timer: null })
  const cancelReloadRetry = () => {
    const retry = reloadRetryRef.current
    if (retry.timer) clearTimeout(retry.timer)
    retry.timer = null
    retry.attempts = 0
  }
  const scheduleReloadRetry = (viewKey: string) => {
    const retry = reloadRetryRef.current
    if (retry.viewKey !== viewKey) {
      cancelReloadRetry()
      retry.viewKey = viewKey
    }
    if (retry.timer) return
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(retry.attempts, 5))
    retry.attempts += 1
    retry.timer = setTimeout(() => {
      retry.timer = null
      if (viewKeyRef.current === viewKey && librarySyncRef.current?.getBaseline() == null) refreshNavigation()
    }, delay)
  }
  useEffect(() => () => { if (reloadRetryRef.current.timer) clearTimeout(reloadRetryRef.current.timer) }, [])
  // A full reload after a change the update times may not show (a live-sync
  // fallback: a server repair, a backfill, a change it could not follow; a
  // refresh the user asked for; another library): see textEpochRef.
  const reloadWithFreshTexts = () => {
    textEpochRef.current += 1
    const stale = staleTextKeysRef.current ?? new Set<string>()
    staleTextKeysRef.current = stale
    const markStale = (list: readonly MosaAsset[]) => { for (const item of list) if (item.complete) stale.add(loadedTextKey(item)) }
    markStale(assetsRef.current)
    // And the texts already on their way into the list (queued, not yet
    // rendered): the updater sees the list with them, before any read made
    // in the new epoch lands.
    setAssets(old => { markStale(old); return old })
    // Kept view lists hold texts read before as well.
    viewReturnCacheRef.current.clear()
    completeLoadsRef.current.clear()
    inspectorSecondaryCache.invalidate()
    setDetailEpoch(value => value + 1)
    refreshNavigation()
  }
  // A mutation finished: reconcile its effect instead of reloading the window
  // (review 2-6 E.2). Everything the old refreshNavigation() did after a
  // successful mutation now goes through here; the 刷新 menu, the error
  // retry button and the sync's own fallback keep the full reload.
  const scheduleSync = () => {
    // The app's own write: what the inspector read a moment ago may be out of date.
    inspectorSecondaryCache.invalidate()
    librarySyncRef.current?.schedule()
  }
  const lastMetaProjectRef = useRef("")
  useEffect(() => {
    const controller = new AbortController()
    // Project-scoped metadata is dropped the moment the project changes —
    // before any request is issued. If a fetch then fails or is slow, the UI
    // shows empty counters and no library path, never the previous project's.
    if (lastMetaProjectRef.current !== project) {
      lastMetaProjectRef.current = project
      setNavigation(null)
      setLibrary(null)
    }
    fetchProjects(controller.signal).then(list => {
      if (!controller.signal.aborted) setProjects(list)
    }).catch(() => {})
    // The only read of the counts until the next library change: retried, so
    // a failed first read does not leave the sidebar without its groups.
    loadWithRetry(() => fetchNavigation(project, controller.signal), { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return
      setNavigation(data)
      // Review 中10: the current view may name a group that no longer exists
      // (back/forward onto it, or the delete happened elsewhere). Fresh
      // sidebar stats are the source of truth; a rename recorded by the last
      // sync batch follows the new name, anything else falls back to 所有素材.
      groupLivenessRef.current?.(data)
    }).catch(() => {})
    fetchLibraryLocation(project, controller.signal).then(data => {
      if (!controller.signal.aborted && data.path) setLibrary(data)
    }).catch(() => {})
    fetchHealth(controller.signal).then(data => {
      if (!controller.signal.aborted) setHealth(data)
    }).catch(() => {})
    // Task 333: pick up pairing requests that accumulated before the window
    // opened (the background runtime holds the queue with no UI to ask).
    pairRefreshRef.current()
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, refreshKey])
  // SSE stream setup (combined with sseOpenRef tracking).
  useEffect(() => {
    // Review 2-6: pushes feed the incremental sync directly. A push carries
    // the journaled delta (reused when it covers the baseline gap); a
    // reconnect schedules a sync so the replayed history fills the outage.
    const sync = librarySyncRef.current
    const stream = new EventSource(`/api/library-events?project=${encodeURIComponent(project)}`)
    const parsePayload = (event: Event): Record<string, unknown> => {
      try { return JSON.parse((event as MessageEvent).data) as Record<string, unknown> } catch { return {} }
    }
    stream.addEventListener("open", () => {
      if (sseOpenRef.current) {
        // Pushes missed while the stream was down: nothing read before counts.
        inspectorSecondaryCache.invalidate()
        sync?.schedule()
        // Task 333: events missed while the stream was down are not replayed
        // (the push carries no backlog), so a reconnect refetches the pairing
        // queue like a first open does.
        pairRefreshRef.current()
        // Task 385: the deletion queue refetches the same way.
        liveRefreshRef.current()
        return
      }
      sseOpenRef.current = true
      pairRefreshRef.current()
      liveRefreshRef.current()
      readyGateRef.current?.markSseOpen()
    })
    stream.addEventListener("web-capture-pair-requests", () => {
      pairRefreshRef.current()
    })
    // Task 385 — the live deletion queue signals the same way: refetch only.
    stream.addEventListener("live-deletion-requests", () => {
      liveRefreshRef.current()
    })
    stream.addEventListener("ready", event => {
      const payload = parsePayload(event)
      sync?.notePush({ revision: typeof payload.revision === "string" ? payload.revision : null })
    })
    stream.addEventListener("library-changed", event => {
      const payload = parsePayload(event)
      inspectorSecondaryCache.invalidate()
      sync?.notePush({
        revision: typeof payload.revision === "string" ? payload.revision : null,
        fromRevision: typeof payload.fromRevision === "string" ? payload.fromRevision : null,
        complete: payload.complete === true,
        changes: Array.isArray(payload.changes) ? payload.changes as Parameters<LibrarySyncController["notePush"]>[0]["changes"] : [],
      })
      sync?.schedule()
      // Task 350: the background check failed while the App is open — the
      // maintenance pass announced it via library-backfilled; ask the notice
      // endpoint so the dialog opens without a restart.
      const changes = Array.isArray(payload.changes) ? payload.changes as Array<Record<string, unknown>> : []
      if (changes.some(change =>
        change?.kind === "library-backfilled"
        && (change?.detail as Record<string, unknown> | undefined)?.reason === "schema_upgrade_verify_failed",
      )) {
        window.setTimeout(() => maybeShowSchemaUpgradeNotice(), 0)
      }
    })
    return () => {
      stream.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project])
  // Task 248 — video posters. Only mounted video cards whose thumbnail_url
  // still falls back to the video file itself lack a stored poster; hand each
  // to the serial extraction queue. The gallery window keeps this naturally
  // bounded: only cards near the viewport are mounted, so scrolling in is
  // what schedules an old video, and once a poster is stored the SSE
  // "derivatives" flush reloads the view and the card renders an <img>.
  useEffect(() => {
    const grid = gridRef.current
    const queue = videoPosterQueueRef.current
    if (!grid || !queue || preview) return
    const mounted = grid.querySelectorAll<HTMLElement>(".asset-card[data-asset-id]")
    const byId = new Map(assets.map((asset) => [asset.id, asset]))
    for (const card of mounted) {
      const asset = byId.get(card.dataset.assetId || "")
      if (asset && asset.mediaKind === "video" && isVideoUrl(asset.thumbnail_url)) {
        queue.enqueue({
          id: asset.id,
          project_id: asset.project_id,
          thumbnail_url: asset.thumbnail_url,
          duration_seconds: asset.duration_seconds,
        })
      }
    }
  }, [assets, galleryWindow, preview])
  // Version-consistency check: runs once at startup. On mismatch, the gallery
  // shows an error state and reportRendererReady is never called so the
  // main-process update machinery does not roll back the installed update.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const mismatch = await checkVersionConsistency(
        () => fetchHealth().then(d => d ?? {}),
        () => fetch("/build-identity.json", { cache: "no-store" }).then(r => r.ok ? r.json() : {}),
      )
      if (cancelled) return
      if (mismatch) {
        setLoadError({ kind: "version-mismatch" })
        return
      }
      if (!versionOkRef.current) {
        versionOkRef.current = true
        readyGateRef.current?.markVersionOk()
      }
    })()
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Task 231 — the main process checks for updates on its own cadence now.
  // The renderer only mirrors the "verified package staged" state: query it
  // once (the window may have opened after the announcement) and subscribe for
  // live announcements; the button never disappears on its own.
  useEffect(() => {
    const api = desktopAPI()
    if (!api?.getUpdateReady) return
    api.getUpdateReady().then(payload => {
      if (payload?.version) setUpdateReady(payload)
    }).catch(() => {})
    api.onUpdateReady?.(payload => {
      if (payload?.version) setUpdateReady(payload)
    })
  }, [])
  // Listen for update download progress.
  useEffect(() => {
    const api = desktopAPI()
    if (!api?.onUpdateDownloadProgress) return
    api.onUpdateDownloadProgress(progress => {
      const pct = Number(progress?.percent)
      setUpdateState(current => current.phase === "downloading"
        ? { ...current, percent: Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0 }
        : current)
    })
  }, [])
  // Task 116 — Rename notice: fire once at first-screen render after the initial
  // load completes. Skips silently in browser (no electronAPI). Waits until the
  // gallery has actually rendered (loading=false) so we know whether another
  // alertdialog is already open; does not count as read if another modal is open.
  useEffect(() => {
    if (loading || !desktopAPI()?.getRenameNoticeState) return
    // The notice must fire after the first asset page resolves. Without a
    // loading check, the modal could open before any other dialog's state is
    // readable and the synchronous pre-check in maybeShowRenameNotice would be
    // too early.
    const api = desktopAPI()
    api?.getRenameNoticeState?.().then(notice => {
      if (notice?.shouldShow !== true) return
      // Guard against dialogs that opened while the async state request was pending.
      if (deletingRef.current || settingsRef.current || renameNoticeRef.current) return
      setRenameNoticeOpen(true)
    }).catch(() => {})
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading])
  // Task 350 — post-upgrade check failure notice. First ask after the first
  // screen renders; ask again whenever the rename notice closes (it opens
  // first when both are due) so this dialog follows it instead of stacking.
  useEffect(() => {
    if (loading) return
    const timer = window.setTimeout(() => maybeShowSchemaUpgradeNotice(), 0)
    return () => window.clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, renameNoticeOpen, authorizationActive])
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    const sync = () => setSystemDark(media.matches)
    sync()
    media.addEventListener("change", sync)
    return () => media.removeEventListener("change", sync)
  }, [])
  useEffect(() => {
    // Task 384 (审查低-14): the group/stack dialogs join the settings window
    // and the delete confirm in the focus trap. When several are open the
    // topmost one wins (DESIGN.md hierarchy: 填写框 105 > 确认框 45 > 设置 20).
    const formDialogOpen = Boolean(groupRename || groupMerge || groupCreateWithSelection || groupDeleteConfirm
      || learningLibraryCreate || learningLibraryRename || learningLibraryDeleteConfirm)
    const confirmDialogOpen = Boolean(deleting || stackDissolveConfirm || stackTrashConfirm || emptyTrashConfirm || permanentDeleteIds)
    if (!settings && !formDialogOpen && !confirmDialogOpen) return
    const dialog = appRef.current?.querySelector<HTMLElement>(
      formDialogOpen ? ".group-dialog" : confirmDialogOpen ? '[role="alertdialog"]' : '[role="dialog"]',
    )
    const previous = document.activeElement as HTMLElement | null
    const controls = () => Array.from(dialog?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input, select, [tabindex="0"]',
    ) || [])
    // A dialog can name the control that takes the focus first
    // (data-initial-focus: the move-to-trash button, whose reversible action
    // is the one to confirm with Enter); without one, the first control does.
    const initial = dialog?.querySelector<HTMLElement>("[data-initial-focus]") || controls()[0]
    if (formDialogOpen || confirmDialogOpen) {
      // The focus a dialog sets itself shows no focus ring, as in a native Mac
      // dialog (the filled main button already says what Enter does); the ring
      // comes with the first Tab or Shift+Tab (:focus-visible as usual). The
      // typings of this TypeScript do not know the focusVisible option yet.
      initial?.focus({ focusVisible: false } as FocusOptions)
      // 带输入框的小框（重命名分组、新建分组并移入）落在输入框上并全选
      // 现有文字；只有按钮的确认框和合并分组的下拉框落在第一个控件（取消/下拉）。
      if (initial instanceof HTMLInputElement && initial.type === "text") initial.select()
    } else {
      dialog?.focus()
    }
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return
      const list = controls()
      const first = list[0]
      const last = list[list.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first?.focus()
      }
    }
    document.addEventListener("keydown", trap)
    return () => {
      document.removeEventListener("keydown", trap)
      previous?.focus()
    }
  }, [settings, deleting, groupRename, groupMerge, groupCreateWithSelection, groupDeleteConfirm,
    learningLibraryCreate, learningLibraryRename, learningLibraryDeleteConfirm,
    stackDissolveConfirm, stackTrashConfirm, emptyTrashConfirm, permanentDeleteIds])
  // A detail request for the inspected asset, kept while it is on its way
  // (see detailInFlightRef); it resolves to the answer, or null when it failed.
  const trackDetailRequest = (requestProject: string, assetId: string, request: Promise<MosaAsset | null>) => {
    const key = `${requestProject}\u0000${assetId}`
    const tracked = request.catch(() => null)
    detailInFlightRef.current.set(key, tracked)
    void tracked.then(() => { if (detailInFlightRef.current.get(key) === tracked) detailInFlightRef.current.delete(key) })
  }
  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    const epoch = textEpochRef.current
    trackDetailRequest(project, selected, fetchAssetDetail(project, selected, controller.signal).then(({ asset: full, recipes }) => {
      if (controller.signal.aborted || epoch !== textEpochRef.current) return null
      if (recipes) {
        detailRecipesRef.current = { key: `${project}\u0000${selected}`, epoch: detailEpoch, recipes }
        // Stamped with its owner (resolveReferences), so it shows for this
        // asset only; the references need no second request.
        setRecipeHistory(recipes)
      }
      // Never an older version over a newer row (mergeDetailAnswer).
      setAssets(old => old.map(item => item.id === full.id ? mergeDetailAnswer(item, full) : item))
      // Read in this epoch: a reload may keep it.
      staleTextKeysRef.current?.delete(loadedTextKey(full))
      return full
    }))
    return () => controller.abort()
    // detailEpoch: the library changed under the inspector (reloadWithFreshTexts).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, selected, detailEpoch])
  // The sections under the details (version family, generation history,
  // recipe references) are secondary: they wait until the selection has held
  // still for INSPECTOR_SECONDARY_DELAY_MS, so a pass-through selection never
  // asks for them and the click's own work (the page, its images) goes first.
  // An asset read a moment ago answers from the cache and sends nothing.
  useEffect(() => {
    if (!selected) { setHistoryPending(false); return }
    // A new text epoch reads the same selection again (detailEpoch), and so
    // does a selection that was cleared for a moment and comes back (a stack
    // opened over its own cover): the sections keep what they show until the
    // new answers arrive and a failed re-read leaves them as they are. The
    // wait is the same as for a new selection: nothing on screen is missing.
    const target = `${project}\u0000${selected}`
    const reread = detailTargetRef.current === target
    detailTargetRef.current = target
    const updatedAt = assetsRef.current.find(item => item.id === selected)?.updated_at
    if (!reread) {
      setSectionsOwner(target)
      const cached = inspectorSecondaryCache.get(project, selected, updatedAt)
      if (cached) {
        setVersions(cached.versions)
        setGenerationHistory(cached.history)
        setRecipeHistory(cached.recipes)
        setInspectorFetchError({ versions: false, history: false, recipes: false })
        setHistoryPending(false)
        return
      }
      setVersions(null)
      setGenerationHistory(null)
      setInspectorFetchError({ versions: false, history: false, recipes: false })
      setHistoryPending(true)
    }
    const readAtEpoch = inspectorSecondaryCache.epoch()
    const loadEpoch = detailEpoch
    // A card the view picked by itself is nobody's click: its sections wait
    // for the first screen to settle (see inspector-secondary.ts).
    const implicit = implicitFocusRef.current === selected
    const load = startInspectorSecondaryLoad({
      delayMs: INSPECTOR_SECONDARY_DELAY_MS,
      idle: implicit ? { minMs: INSPECTOR_SECONDARY_IMPLICIT_MIN_MS, timeoutMs: INSPECTOR_SECONDARY_IMPLICIT_IDLE_TIMEOUT_MS } : undefined,
      reread,
      fetchers: {
        versions: signal => fetchAssetVersions(project, selected, signal),
        history: signal => fetchAssetGenerationHistory(project, selected, signal),
        recipes: async signal => {
          // The detail row carries the recipe snapshots: wait for the detail
          // request still on its way and take them from it. Only a detail that
          // failed, or came from a store without snapshots, sends `/recipes`.
          await detailInFlightRef.current.get(target)
          const carried = detailRecipesRef.current
          if (carried && carried.key === target && carried.epoch === loadEpoch) return carried.recipes
          return fetchAssetRecipes(project, selected, signal)
        },
      },
      hooks: {
        versions: setVersions,
        history: setGenerationHistory,
        recipes: setRecipeHistory,
        failed: section => setInspectorFetchError(old => ({ ...old, [section]: true })),
        historySettled: () => setHistoryPending(false),
        complete: value => inspectorSecondaryCache.put(project, selected, updatedAt, value, readAtEpoch),
      },
    })
    secondaryLoadRef.current = { key: target, load }
    return () => {
      load.cancel()
      if (secondaryLoadRef.current?.load === load) secondaryLoadRef.current = null
    }
    // detailEpoch: the library changed under the inspector (reloadWithFreshTexts).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, selected, detailEpoch])
  // History/round switching: an in-flight response is invalidated by a newer
  // history click, any explicit focus switch, a selection takeover, or a view
  // change — the guards below discard it, so a late response can neither
  // append its asset to, nor move the selection of, a view it no longer
  // belongs to. Background same-view refreshes leave it alone: an explicit
  // click must not be silently dropped by unrelated churn.
  const historySelectAbortRef = useRef<AbortController | null>(null)
  const historyIntentRef = useRef(0)
  const relationSelectionRef = useRef("")
  relationSelectionRef.current = `${project}\u0000${selected}`
  const mutateRelation = async (action: () => Promise<unknown>) => {
    if (relationBusy || !selected) return
    const identity = relationSelectionRef.current
    setRelationBusy(true)
    try {
      await action()
      inspectorSecondaryCache.invalidate()
      if (identity !== relationSelectionRef.current) return
      const history = await fetchAssetGenerationHistory(project, selected)
      if (identity === relationSelectionRef.current) {
        setGenerationHistory(history)
        setRelationDrafts({})
        setNewRelation(null)
      }
    } catch (error) { if (identity === relationSelectionRef.current) notify(errorMessage(error, language)) }
    finally { setRelationBusy(false) }
  }
  const selectHistoryAsset = (id: string) => {
    if (!id) return
    // Invalidation runs on every history click, including a re-click of the
    // currently focused version: the latest intent is "stay here", so an
    // in-flight fetch for another version must never retake the focus (or
    // collapse the batch) afterwards.
    historyIntentRef.current += 1
    historySelectAbortRef.current?.abort()
    historySelectAbortRef.current = null
    if (id === selected) return
    const requestViewKey = viewKeyRef.current
    const requestIntent = historyIntentRef.current
    const requestRevision = selectionRevisionRef.current
    const controller = new AbortController()
    historySelectAbortRef.current = controller
    const read = (): Promise<void> => {
      const epoch = textEpochRef.current
      return fetchAsset(project, id, controller.signal).then(full => {
      if (controller.signal.aborted || viewKeyRef.current !== requestViewKey
        || historyIntentRef.current !== requestIntent
        || selectionRevisionRef.current !== requestRevision) return
      // Read before the library changed under it (a new text epoch): the
      // click still stands, so read again.
      if (epoch !== textEpochRef.current) return read()
      // A loaded row keeps its sort keys (stack_position, node_sort): a detail
      // answer carries none, and a manual-order stack re-sorts on every echo.
      setAssets(old => mergeHistoryAsset(old, full))
      // The revision guard above pins the selection to the click-time one, so
      // focusSelection resolves against exactly the state the user acted on:
      // a version focused from a multi-selection collapses the batch onto it
      // instead of leaving hidden A/B members as batch targets.
      const committed = focusSelection(selectionRef.current.selectedIds, selectionRef.current.selected, id)
      applySelection(committed.selectedIds, committed.selected)
      })
    }
    read().catch(error => {
      if (!controller.signal.aborted) notify(errorMessage(error, language))
    })
  }
  assetsRef.current = assets
  const nextCursorRef = useRef<string | null>(null)
  nextCursorRef.current = nextCursor
  const pageTotalRef = useRef<number | null>(null)
  pageTotalRef.current = pageTotal
  // Do the cards on screen belong to the view the user asked for? A switch
  // that has not returned yet, or one whose read failed, leaves the previous
  // view's cards in the grid: they stay visible (so the wait does not flash)
  // but take no gesture, and the loading or error state sits over them.
  const requestedViewKey = galleryViewKey({ project, active, query: debouncedQuery, sortOrder: gallerySort, assetType, stackId, learnFilterKey })
  const viewState = galleryViewState({ cardsViewKey, requestedViewKey, loadFailed: !loading && loadError !== null })
  const cardsStale = viewState !== "live"
  // A wait that ends within a beat should not flash anything: the dimming and
  // the loading line show up only after 350 ms, and once up they stay for at
  // least 300 ms, also when the view arrives sooner (view-pending.ts). A
  // failed read shows at once. Only a wait over cards that stay on screen
  // counts: with no cards the loading line sits in the empty grid instead.
  const [pendingPhase, setPendingPhase] = useState<ViewPendingPhase>("idle")
  const [viewPending] = useState(() => createViewPending({ onChange: setPendingPhase }))
  const pendingWanted = viewState === "loading" && assets.length > 0
  useEffect(() => { viewPending.update(pendingWanted, requestedViewKey) }, [viewPending, pendingWanted, requestedViewKey])
  useEffect(() => () => viewPending.dispose(), [viewPending])
  // The view is already in, and the dimming and the line still hold for the
  // rest of their minimum time (or fade out): the cards are the new view's,
  // interactive from the start. Read from the phase as it stands in the very
  // render that lands the view ("visible" still, the controller moves it on
  // right after), so nothing blinks between the wait and the hold.
  const pendingTail = viewState === "live" && !loading
    && (pendingPhase === "visible" || pendingPhase === "held" || pendingPhase === "fading")
  const pendingVisible = viewState === "failed" || (viewPendingDimmed(pendingPhase) && (viewState === "loading" || pendingTail))
  // The same question for event handlers, read from the refs the load effect
  // flips the moment a switch starts (state would lag a render behind).
  const cardsLiveNow = () => committedViewKeyRef.current !== "" && committedViewKeyRef.current === viewKeyRef.current
  // Answers of tag and note writes are put onto the card field by field (see
  // asset-responses.ts): a slow answer never undoes a newer one, and an answer
  // for another project's asset with the same id never reaches the grid.
  const projectRef = useRef(project)
  projectRef.current = project
  const [assetResponseGate] = useState(createAssetResponseGate)
  const applyAssetResponse = (requestProject: string, updated: MosaAsset, field: AssetField): boolean => {
    if (projectRef.current !== requestProject) return false
    if (!assetResponseGate.accept(requestProject, updated, field)) return false
    setAssets(old => old.map(a => isCardOf(a, requestProject, updated.id) ? mergeAssetField(a, updated, field) : a))
    return true
  }
  const asset = assets.find((a) => a.id === selected) || assets[0]
  // Gallery cards are card rows (MosaAsset.complete === false: long texts cut
  // to a prefix). Text that is copied, edited or exported comes from a
  // complete row — the card itself when it already is one, else the single
  // asset, whose texts then go onto the card so the inspector shows it whole.
  // They go onto the card when they are at least as new as it
  // (takeCompleteAnswer): a late answer never overwrites a newer card, and
  // the card keeps its own sort keys and stack annotations.
  const loadCompleteAsset = (target: MosaAsset): Promise<MosaAsset> => {
    if (target.complete) return Promise.resolve(target)
    const key = `${target.project_id}\u0000${target.id}\u0000${target.updated_at}`
    const pending = completeLoadsRef.current.get(key)
    if (pending) return pending
    // The whole read is bounded (a re-sign-in inside it included), so a
    // hung request still ends in the retries and the failure notice. One
    // that started before the library changed under it (a new text epoch)
    // asks again.
    const read = (): Promise<MosaAsset> => {
      const epoch = textEpochRef.current
      return Promise.race([
        fetchAsset(target.project_id, target.id, AbortSignal.timeout(COMPLETE_LOAD_TIMEOUT_MS)),
        new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error("complete row read timed out")), COMPLETE_LOAD_TIMEOUT_MS)),
      ]).then(full => {
        if (epoch !== textEpochRef.current) return read()
        // Read in this epoch: over a row whose texts were read before the
        // library changed under it, the same version's texts are these.
        const wasStale = staleTextKeysRef.current?.delete(loadedTextKey(full)) ?? false
        setAssets(old => old.map(item => {
          if (item.id !== full.id || item.project_id !== full.project_id) return item
          if (wasStale && item.complete && item.updated_at === full.updated_at) return withCompleteText({ ...item, complete: false }, full)
          return takeCompleteAnswer(item, full)
        }))
        return full
      })
    }
    const load = read().finally(() => { if (completeLoadsRef.current.get(key) === load) completeLoadsRef.current.delete(key) })
    completeLoadsRef.current.set(key, load)
    return load
  }
  // Before the asset's history arrives the version canvas shows the asset as
  // its one node, prompt and copy button included (version-canvas-model):
  // open it on the complete row.
  const openCanvasNow = () => { setCanvasSession(old => old + 1); setCanvasOpen(true) }
  const beginPromptEdit = (full: MosaAsset) => setPromptEdit({ project: full.project_id, assetId: full.id, draft: full.prompt || "", base: full.prompt || "" })
  // A menu's card is only where to look: the row as it is now decides.
  const openVersionCanvas = (target: MosaAsset | null | undefined) => {
    const current = target
      ? assetsRef.current.find(item => item.id === target.id && item.project_id === target.project_id) ?? target
      : target
    if (!current || textIsCurrent(current)) { setAwaitingComplete(null); openCanvasNow(); return }
    setAwaitingComplete({ action: "open-canvas", project: current.project_id, assetId: current.id })
  }
  // The inspector's asset (also the version canvas's) stays a complete row
  // while either is open. The selection effect loads it when the selection
  // changes; this covers a card row that replaced it later (a reload, or a
  // changed asset reconciled in) and the unselected first card. One request
  // per card version, and only after a detail request for the same asset
  // (the selection's, a live sync's) still on its way has not done it.
  const inspectorCardKey = (detail || canvasOpen || awaitingComplete) && asset && !textIsCurrent(asset)
    ? `${asset.project_id}\u0000${asset.id}\u0000${asset.updated_at}`
    : ""
  // Runs again for every new card version of the asset and every new start
  // waiting on it (not for a mere new copy of the same card); requests for
  // one version are shared (completeLoadsRef). A failed read is tried again
  // (COMPLETE_LOAD_RETRY_MS); after the last try the inspector says it shows
  // only the openings and the start these reads ran for gives up
  // (completeLoadFailed).
  useEffect(() => {
    const target = asset
    const key = inspectorCardKey
    const waiting = awaitingComplete
    if (!key || !target || textIsCurrent(target)) return
    // A new start on this card begins a new round: the inspector waits again
    // instead of saying the last round failed.
    if (waiting) setCompleteLoadFailed(old => old?.key === key && old.waiting !== waiting ? null : old)
    let left = false
    void (async () => {
      // A detail request for this asset already on its way goes first, for a
      // short while; an answer at least as new as this card completed it (the
      // selection effect lays it over the card). A slow one keeps going and
      // still lands, but no longer holds this read back.
      const pending = detailInFlightRef.current.get(`${target.project_id}\u0000${target.id}`)
      const detail = pending
        ? await Promise.race([pending, new Promise<null>(resolve => window.setTimeout(() => resolve(null), COMPLETE_DETAIL_WAIT_MS))])
        : null
      if (detail && !revisionIsNewer(target.updated_at, detail.updated_at)) return
      for (let attempt = 0; ; attempt += 1) {
        if (left) return
        // A row read before the library changed under it is read again.
        const full = await loadCompleteAsset(target.complete ? { ...target, complete: false } : target).catch(() => null)
        // An answer older than the card cannot complete it
        // (takeCompleteAnswer): that try failed too.
        if (full && !revisionIsNewer(target.updated_at, full.updated_at)) return
        if (left) return
        if (attempt >= COMPLETE_LOAD_RETRY_MS.length) break
        await new Promise(resolve => window.setTimeout(resolve, COMPLETE_LOAD_RETRY_MS[attempt]))
      }
      setCompleteLoadFailed({ key, waiting })
    })()
    return () => { left = true }
    // `asset` is read for this key only: a new copy of the same card version
    // (a favorite, a live sync) must not restart the tries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspectorCardKey, awaitingComplete])
  useEffect(() => {
    const waiting = awaitingComplete
    if (!waiting) return
    const timer = window.setTimeout(() => setAwaitingExpired(waiting), COMPLETE_WAIT_MS)
    return () => window.clearTimeout(timer)
  }, [awaitingComplete])
  // A waiting start is decided here, after the render that commits whatever
  // the reads (the inspector's, the selection's, a live sync's, a copy's)
  // and a reload did to the list: every complete answer at least as new as
  // the card lands on the inspected row (takeCompleteAnswer,
  // mergeDetailAnswer), so the start goes on with that row — the one the
  // editor and the version canvas then show — and an older answer never
  // starts it. It gives up when the reads it ran for failed, or at its
  // deadline. A selection or project change drops it.
  useEffect(() => {
    const waiting = awaitingComplete
    if (!waiting) return
    if (!asset || asset.id !== waiting.assetId || asset.project_id !== waiting.project) { setAwaitingComplete(null); return }
    if (waiting === settledAwaitingRef.current) return
    const failed = (completeLoadFailed?.waiting === waiting && completeLoadFailed.key === inspectorCardKey)
      || awaitingExpired === waiting
    const ready = textIsCurrent(asset)
    if (!ready && !failed) return
    settledAwaitingRef.current = waiting
    setAwaitingComplete(null)
    if (!ready) notify("无法加载")
    else if (waiting.action === "edit-prompt") beginPromptEdit(asset)
    else openCanvasNow()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaitingComplete, asset, completeLoadFailed, awaitingExpired])
  // A project switch and any copy the system makes (⌘C/⌘X in a field, the
  // menu's 拷贝) outdate a text copy still loading (copyCompleteText).
  useEffect(() => { takeClipboardTurn() }, [project])
  useEffect(() => {
    const outdate = (event: ClipboardEvent) => {
      if (!isClipboardTurn(takeClipboardTurn("prepare"))) event.preventDefault()
    }
    document.addEventListener("copy", outdate, true)
    document.addEventListener("cut", outdate, true)
    return () => {
      document.removeEventListener("copy", outdate, true)
      document.removeEventListener("cut", outdate, true)
    }
  }, [])
  // The picture the viewer shows right now, read from the refs so a handler
  // that runs between renders still names the picture on screen.
  const shownAssetNow = (): MosaAsset | undefined => {
    const list = assetsRef.current
    return list.find(item => item.id === selectionRef.current.selected) || list[0]
  }
  // What the viewer reports about its stage (see ImageViewer): `null` while the
  // asset that just took the stage has nothing on screen yet.
  const viewerPictureShown = (key: string | undefined | null) => {
    viewerShownIdRef.current = key ?? null
    if (key) setViewerShownId(key)
  }
  // The one rule behind the viewer's delete, restore and permanent delete: they
  // act on the picture that is really on screen, never on one that is only
  // selected and still loading behind the previous frame. A press or click
  // that finds nothing on screen does nothing (it is not queued).
  const viewerShownAsset = (): MosaAsset | null => {
    if (!previewRef.current) return null
    const current = shownAssetNow()
    return current && viewerShownIdRef.current === current.id ? current : null
  }
  // ... and only while no other viewer operation is still waiting for its answer.
  const viewerActionTarget = (): MosaAsset | null => viewerOpRef.current ? null : viewerShownAsset()
  const beginViewerOp = (assetId: string): ViewerOp => {
    const op: ViewerOp = { id: ++viewerOpSeqRef.current, project: projectRef.current, viewKey: viewKeyRef.current, session: viewerSessionRef.current, assetId }
    viewerOpRef.current = op
    return op
  }
  const endViewerOp = (op: ViewerOp | null) => {
    if (!op || viewerOpRef.current !== op) return
    viewerOpRef.current = null
    // The sync was held back while the operation decided where the viewer goes.
    librarySyncRef.current?.schedule()
  }
  useEffect(() => {
    if (preview) viewerSessionRef.current += 1
    else { viewerShownIdRef.current = null; setViewerShownId(null) }
  }, [preview])
  useEffect(() => {
    if (canvasOpen && !asset) setCanvasOpen(false)
  }, [canvasOpen, asset])
  // 版本树（任务 144）：有对话时行来自对话轮次计算——默认当前素材前后共三行，
  // 「查看」展开全部；无对话时列表回退到 events（rounds.rows 为空）。
  const versionRounds = useMemo(
    () => computeConversationRounds(generationHistory, asset?.id || ""),
    [generationHistory, asset?.id],
  )
  const currentTags = asset ? asset.tags : []
  // Source type read the same way inspector-info reads it; the smart-group
  // sources get a vendor chip first, everything else just shows stored tags.
  const tagSourceType = asset ? String(asset.source?.type || (asset as MosaAsset & { source_type?: string }).source_type || "") : ""
  const tagVendor = vendorLabelFor(tagSourceType)
  // Task 316: the vendor chip renders its label raw, so translate here — the
  // sidebar rows already translate group names the same way (tr(g.name)).
  const tagItems = [...(tagVendor ? [tr(tagVendor)] : []), ...visibleTags(currentTags, tagSourceType)]
  const tagItemsKey = tagItems.join("\n")
  const collapsedTagCount = expandedTags ? tagItems.length : Math.max(1, Math.min(tagFitCount, tagItems.length))
  const visible = assets
  const viewerList = visible
  // What "3 / N" and "N 个素材" count: the whole view, not just the pages
  // loaded so far.
  const viewTotal = viewCardTotal(visible.length, Boolean(nextCursor), pageTotal)
  // The stack's own count for its title. Until the members arrive (or when
  // reading them failed) the grid still holds the view the stack was opened
  // from: its card for this stack carries the count, and with no such card the
  // title shows the name alone rather than a number from another view.
  const stackTitleCount = !cardsStale ? viewTotal : (visible.find(a => a.stack?.id === stackId)?.stack?.count ?? null)
  // Previews of the assets the arrow keys reach next, decoded ahead by the viewer.
  const shownModelRef = useRef<MasonryModel | null>(null)
  // The gallery card's own picture (same src, candidates and size hint), so the
  // viewer's underlay and warm-ups are files the card already loaded.
  const cardWarmItem = (a: MosaAsset, index: number): ViewerWarmItem | null => {
    if (!a.thumbnail_url || a.mediaKind === "video") return null
    return { src: a.thumbnail_url, srcSet: galleryImageSrcSet(a) || undefined, sizes: galleryImageSizes(shownModelRef.current?.placements[index]?.width ?? 0) }
  }
  const viewerPrefetchKey = preview && asset
    ? JSON.stringify([
      ...neighborPreviewSources(visible, asset.id),
      ...neighborThumbSources(visible, asset.id, cardWarmItem),
    ])
    : ""
  const viewerPrefetchSrcs = useMemo(() => viewerPrefetchKey ? JSON.parse(viewerPrefetchKey) as (string | ViewerWarmItem)[] : [], [viewerPrefetchKey])
  const viewerAssetIndex = preview && asset ? visible.findIndex(item => item.id === asset.id) : -1
  const viewerUnderlay = viewerAssetIndex >= 0 && asset ? cardWarmItem(asset, viewerAssetIndex) : null
  useEffect(() => {
    if (!preview) clearWarmedViewerPreviews()
  }, [preview])
  const notify = (text: string) => setToast({ text: tr(text) })
  const notifyExport = (text: string) => setExportToasts(queue => [...queue, { text }])
  useEffect(() => desktopAPI()?.onExportResult?.(result => {
    const message = result === "failed" ? "无法导出" : result === "group" ? "已导出分组" : "已导出"
    notifyExport(translate(message, language))
  }), [language])
  // A toast whose action stopped being valid (a note retry whose submission
  // was superseded or given up) is taken down.
  useEffect(() => assetNoteDrafts.subscribeChanges(() => {
    setToast(old => old?.action?.valid && !old.action.valid() ? null : old)
  }), [])
  const notifyWithAction = (text: string, action: ToastAction, duration = 6000, overViewer = false) =>
    setToast({ text: tr(text), action, duration, ...(overViewer ? { overViewer: true } : {}) })
  // Task 333 — pairing queue refetch and decision. Every server-side change
  // (create, decide, expire) pushes web-capture-pair-requests; the list is
  // refetched and the dialog shows the head of the queue. When the request
  // currently on display disappears without one of our own decisions in
  // flight, its 120-second window ran out on the server.
  const applyPairRequests = (rows: MosaWebCapturePairRequest[]) => {
    const activeId = pairRequestsRef.current[0]?.id || ""
    if (activeId && !pairDecidingRef.current.has(activeId) && !rows.some(row => row.id === activeId)) {
      notify(tr("浏览器扩展的连接请求已过期，请在扩展里重试"))
    }
    pairRequestsRef.current = rows
    setPairRequests(rows)
  }
  pairRefreshRef.current = () => {
    fetchWebCapturePairRequests().then(rows => applyPairRequests(rows)).catch(() => {})
  }
  const handlePairDecision = (id: string, result: AuthorizationResult) => {
    if (pairDecidingRef.current.has(id)) return
    pairDecidingRef.current.add(id)
    const settle = () => {
      pairDecidingRef.current.delete(id)
      setPairRequests(old => old.filter(row => row.id !== id))
      pairRequestsRef.current = pairRequestsRef.current.filter(row => row.id !== id)
    }
    if (result !== "allow") {
      // Deny and timeout still reach the server so a polling extension stops
      // waiting; a racing expiry (404) is the same outcome for the user.
      decideWebCapturePairRequest(id, false).catch(() => {})
      settle()
      return
    }
    decideWebCapturePairRequest(id, true).then(() => {
      notify(tr("已允许浏览器扩展连接"))
      settle()
      pairRefreshRef.current()
    }).catch(() => {
      // The request stays pending server-side until its TTL expires; it is
      // only dropped from the local queue so the dialog closes instead of
      // looping on a save that just failed.
      notify(tr("没能保存连接设置"))
      settle()
    })
  }
  pairDecideRef.current = handlePairDecision
  // Task 385 — the live deletion queue's refetch and decision. The dialog's
  // countdown reaching zero posts "timeout" so the server writes the same
  // state its own expiry would; deny stays silent per the design; a 409 means
  // the window closed under us and reads as the timeout toast.
  const applyLiveDeleteRequests = (rows: MosaLiveDeletionRequest[]) => {
    // The request on display vanished without one of our own decisions in
    // flight: the window ran out on the server (its poll flips expired rows
    // before the dialog's countdown necessarily does) — same wording as the
    // countdown's own timeout toast (task 385 rule 20).
    const activeId = liveDeleteRequestsRef.current[0]?.id || ""
    if (activeId && !liveDecidingRef.current.has(activeId) && !rows.some(row => row.id === activeId)) {
      const vanished = liveDeleteRequestsRef.current.find(row => row.id === activeId)
      if (vanished) notifyOverViewer(liveDeleteTimeoutToast(vanished))
    }
    liveDeleteRequestsRef.current = rows
    setLiveDeleteRequests(rows)
  }
  liveRefreshRef.current = () => {
    fetchLiveDeletionRequests().then(({ rows, serverNow }) => {
      if (Number.isFinite(serverNow) && serverNow > 0) setLiveDeleteServerNow(serverNow)
      applyLiveDeleteRequests(rows)
    }).catch(() => {})
  }
  const liveDeleteTimeoutToast = (row: MosaLiveDeletionRequest) => {
    if (!row.requesterName) return tr("已拒绝 AI 助手的删除请求（超时）")
    return fillNamed("已拒绝 {name} 的删除请求（超时）", { name: row.requesterName })
  }
  // The timeout toast lands while the user is looking at the image in the
  // viewer — exactly the moment the regular toast layer hides (gallery-scoped
  // toasts stay under the viewer). Only this toast is allowed over it.
  const notifyOverViewer = (text: string) => setToast({ text: tr(text), overViewer: true })
  const handleLiveDeleteDecision = (id: string, result: AuthorizationResult) => {
    if (liveDecidingRef.current.has(id)) return
    liveDecidingRef.current.add(id)
    const row = liveDeleteRequestsRef.current.find(candidate => candidate.id === id) || null
    const settle = () => {
      liveDecidingRef.current.delete(id)
      setLiveDeleteRequests(old => old.filter(candidate => candidate.id !== id))
      liveDeleteRequestsRef.current = liveDeleteRequestsRef.current.filter(candidate => candidate.id !== id)
    }
    decideLiveDeletionRequest(id, result).then(() => {
      if (result === "timeout" && row) notifyOverViewer(liveDeleteTimeoutToast(row))
      // allow and deny stay quiet: the gallery sync already shows what happened.
      settle()
    }).catch(() => {
      // The window closed server-side before this answer landed: 409 expired,
      // or 404 once the requester removed its decided file. Either way the
      // user watched the countdown run out — the timeout toast still shows;
      // allow/deny on a vanished request stay quiet.
      if (result === "timeout" && row) notifyOverViewer(liveDeleteTimeoutToast(row))
      settle()
    })
  }
  liveDecideRef.current = handleLiveDeleteDecision
  // Task 385 — viewer presence: the service (and, through the shared .live/
  // files, an asking MCP process) needs to know which asset the viewer shows.
  // Post on open and on every image switch, refresh every 10 s while open
  // (same image included — it refreshes updatedAt), and report null when the
  // viewer closes. Every failure stays silent: a missed report only means the
  // next ask skips the dialog.
  useEffect(() => {
    if (!preview) return
    // The picture that is on screen, not the one only selected and still loading behind the previous frame.
    const assetId = viewerShownId
    if (!assetId) return
    reportViewerPresence(project, assetId).catch(() => {})
    const refresh = setInterval(() => {
      reportViewerPresence(project, assetId).catch(() => {})
    }, 10_000)
    return () => clearInterval(refresh)
  }, [preview, project, viewerShownId])
  useEffect(() => {
    if (preview) return
    reportViewerPresence(project, null).catch(() => {})
  }, [preview, project])
  useEffect(() => {
    // An import in progress holds the toast on screen; the timer resumes with
    // the toast's own duration once the import settles. A newer toast replaces
    // the old one together with its timer (the effect re-runs on the object).
    if (!toast || importing) return
    const timer = setTimeout(() => {
      if (foregroundToast) setToast(old => old === toast ? null : old)
      else setExportToasts(queue => queue[0] === toast ? queue.slice(1) : queue)
    }, toast.duration ?? 2600)
    return () => clearTimeout(timer)
  }, [toast, foregroundToast, importing])
  // Collapsed tag-row fitting: measure every item's natural width in a hidden
  // copy of the row, then solve how many fit on two lines with "+N" and
  // "添加标签" trailing. Re-runs when the container resizes, the tags change,
  // or the fit count itself moves — the "+N" label width depends on it, and
  // the sequence converges because a shorter label never fits fewer items.
  useLayoutEffect(() => {
    const row = tagsRowRef.current
    const measureLayer = tagsMeasureRef.current
    if (!row || !measureLayer || expandedTags) return
    const solve = () => {
      const gapValue = Number.parseFloat(getComputedStyle(row).columnGap)
      const itemWidths = Array.from(measureLayer.querySelectorAll<HTMLElement>("[data-tag-measure-item]")).map(el => el.offsetWidth)
      const toggleWidth = measureLayer.querySelector<HTMLElement>("[data-tag-measure-toggle]")?.offsetWidth ?? 0
      const addWidth = measureLayer.querySelector<HTMLElement>("[data-tag-measure-add]")?.offsetWidth ?? 0
      setTagFitCount(fitTagsInTwoLines({
        itemWidths,
        containerWidth: row.clientWidth,
        gap: Number.isFinite(gapValue) ? gapValue : 0,
        toggleWidth,
        addWidth,
      }))
    }
    solve()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(solve)
    observer.observe(row)
    return () => observer.disconnect()
  }, [expandedTags, tagItemsKey, tagFitCount])
  // The same refresh the blank-area 刷新 menu entries run: a visible notice
  // plus a navigation-key reload of the current view (an explicit user
  // request — full reload on purpose, review 2-6 E.2).
  const refreshCurrentView = () => {
    notify("正在刷新…")
    refreshNavigation()
  }
  // Translate, then fill the named placeholders ({count}, {completed}, …).
  const fillNamed = (text: string, values: Record<string, string | number>) => fill(tr(text), values)
  // roundLine's translate callback: optional params, filled after translation.
  const roundText = (text: string, params?: Record<string, string | number>) => (params ? fillNamed(text, params) : tr(text))
  // Task 148: the right-hand text of a confirmed/proposed relation pair — the
  // two validated turns when both exist, otherwise both prompts clipped to 12
  // characters. Generation ids never appear here.
  const relationPairLine = (upstream: GenerationDisplay, downstream: GenerationDisplay): string => {
    if (upstream.turnIndex != null && downstream.turnIndex != null) {
      return `${fillNamed(tr("第 {n} 轮"), { n: upstream.turnIndex })} → ${fillNamed(tr("第 {n} 轮"), { n: downstream.turnIndex })}`
    }
    // UI 审查 11-16：用文件名（去扩展名）认图，截断的提示词看不出是哪两张。
    const clip = (display: GenerationDisplay) =>
      display.asset?.name ? display.asset.name.replace(/\.[^.]+$/, "") : display.prompt ? display.prompt.slice(0, 12) : tr("无提示词记录")
    return `${clip(upstream)} → ${clip(downstream)}`
  }
  // Batch outcomes share one toast grammar (任务 359 TOAST-13~15): a full
  // failure shows the action's own fixed sentence (never the server's raw
  // text), a partial failure uses the named {count}/{failed} template, and a
  // full success picks the singular or counted line by number.
  const notifyBatchOutcome = (doneCount: number, failed: number, texts: {
    single: string; multi: string; partialSingle: string; partialMulti: string; allFailed: string
  }) => {
    if (failed && !doneCount) { notify(texts.allFailed); return }
    if (failed) {
      notify(doneCount === 1
        ? fillNamed(texts.partialSingle, { failed })
        : fillNamed(texts.partialMulti, { count: doneCount, failed }))
      return
    }
    notify(doneCount === 1 ? texts.single : fillNamed(texts.multi, { count: doneCount }))
  }
  // The in-flight lock lives in a ref: the render-state flag is stale inside
  // same-tick re-entrancy (scroll listener + IntersectionObserver firing
  // together), which used to send duplicate page requests with one cursor.
  const loadingMoreRef = useRef(false)
  // The next page, with an answer that says what happened: merged (the rows are
  // in the list), end (no cursor left), busy (a page is already on its way),
  // stale (the view changed under the request), failed (the request failed:
  // that is not the end of the list).
  const loadNextPage = async (): Promise<NextPageResult> => {
    const requestCursor = nextCursorRef.current
    if (!requestCursor) return { status: "end" }
    if (loadingMoreRef.current || galleryLoadingRef.current) return { status: "busy" }
    // The request is pinned to the view it was issued for: a project, search,
    // filter or sort change (or a same-view window reload) aborts it outright
    // and the post-await checks discard anything that still slipped through,
    // so a late page can never merge into — or move the cursor of — a view it
    // no longer belongs to.
    const requestViewKey = viewKeyRef.current
    const requestGeneration = loadGenerationRef.current
    const baselineAtStart = librarySyncRef.current?.getBaseline() ?? null
    const epochAtRequest = readMutationState().epoch
    const controller = new AbortController()
    paginationAbortRef.current = controller
    loadingMoreRef.current = true
    setLoadingMore(true)
    try {
      // Every page asks for the view's count: the check below takes it when it
      // is current, so the count does not wait for the live sync.
      const page = await fetchAssetPage(buildQuery(requestCursor), { cursor: requestCursor, signal: controller.signal })
      if (controller.signal.aborted || viewKeyRef.current !== requestViewKey
        || loadGenerationRef.current !== requestGeneration) return { status: "stale" }
      // Compute outside setState: the updater runs at render time, long after
      // the viewer needs the merged list to step across the boundary. Rows this
      // client has since removed never come back with a page that was already
      // on its way.
      // A loaded row the page repeats moves to where the page has it when the
      // page is read at or after the sync baseline (it knows where every row
      // belongs now), or when the row is the viewer's card kept past its
      // place (no merge since has placed it). Otherwise — an older page
      // repeating a row a newer merge moved into the window — it stays.
      // The page's sort keys win even when the loaded copy is newer.
      const pageRevision = parseRevisionCounter(page.revision)
      const baselineNow = librarySyncRef.current?.getBaseline() ?? null
      const pageIsCurrent = pageRevision != null && baselineNow != null && pageRevision >= baselineNow
      const merged = mergeNextPage(assetsRef.current, page.assets, removedLocallyRef.current, (loaded, fromPage) => {
        if (!pageIsCurrent && !(librarySyncRef.current?.isPinned(loaded.id) ?? false)) return null
        return revisionIsNewer(loaded.updated_at, fromPage.updated_at)
          ? { ...loaded, stack_position: fromPage.stack_position, node_sort: fromPage.node_sort ?? loaded.node_sort }
          : fromPage
      })
      assetsRef.current = merged
      nextCursorRef.current = page.nextCursor
      // A complete row read meanwhile, not yet in assetsRef, keeps its texts.
      setAssets(old => keepLoadedTexts(old, merged))
      setNextCursor(page.nextCursor)
      // The page counted the view as well: take its count when it is at least
      // as fresh as the list, so "101 / N" does not wait for the live sync.
      if (page.total != null && pageTotalIsCurrent({
        pageRevision: parseRevisionCounter(page.revision),
        baseline: librarySyncRef.current?.getBaseline() ?? null,
        epochAtRequest,
        epochNow: readMutationState().epoch,
      })) setPageTotal(page.total)
      // The window now covers the library up to this page's revision too.
      librarySyncRef.current?.notePageRevision(page.revision, baselineAtStart, { append: true })
      return { status: "merged", merged }
    } catch (error) {
      if (controller.signal.aborted) return { status: "stale" }
      notify(errorMessage(error, language))
      return { status: "failed" }
    }
    finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }
  const fetchNextPage = async (): Promise<MosaAsset[] | null> => {
    const result = await loadNextPage()
    return result.status === "merged" ? result.merged : null
  }
  // Async work that outlives a render (a delete stepping the viewer onto the
  // next page) always calls the freshest closure, never the one it started in.
  const loadNextPageRef = useRef(loadNextPage)
  loadNextPageRef.current = loadNextPage
  // ── gallery windowing ──
  // Above the threshold only masonry items near the viewport stay mounted.
  const windowingActive = assets.length > GALLERY_MOUNT_ALL_THRESHOLD
  const isWindowSettled = !windowingActive || (galleryWindow !== null && galleryWindow.model.placements.length === assets.length)

  const loadMore = () => {
    if (!isWindowSettled) return
    void fetchNextPage()
  }
  useEffect(() => {
    const node = sentinelRef.current
    const grid = gridRef.current
    if (!node || !grid || !nextCursor || !isWindowSettled) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void loadMore()
    }, { root: grid, rootMargin: "600px 0px" })
    observer.observe(node)
    // 重排完成后，若当前视口已处于底部哨兵区域，主动检查并触发一次翻页（防止相交事件漏检导致卡死）
    if (grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 600) {
      void loadMore()
    }
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextCursor, loadingMore, loading, preview, isWindowSettled, gridNode])
  // The grid is its own scroll container; a scroll-position check makes
  // pagination deterministic even where IntersectionObserver timing is not.
  // The same handler re-derives the mounted gallery window. preview rides the
  // dep list like the observers above: the grid remounts on every preview
  // toggle, and a page pulled from inside the viewer changes nextCursor while
  // the grid is unmounted — without re-running here, the fresh grid would
  // keep no pagination listener at all.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid || !nextCursor) return
    const onScroll = () => {
      updateGalleryWindowRef.current()
      if (grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 400) void loadMore()
    }
    grid.addEventListener("scroll", onScroll, { passive: true })
    if (isWindowSettled) onScroll()
    return () => grid.removeEventListener("scroll", onScroll)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextCursor, loadingMore, loading, preview, isWindowSettled, gridNode])
  const rowModelRef = useRef<{ key: string; model: MasonryModel } | null>(null)
  // The model the window was last derived from: while the grid is being
  // resized it is still the layout the user was looking at.
  const gridWidthRef = useRef(0)
  const layoutAnchorFnsRef = useRef<{ holdForWidth: () => void; landNow: () => void }>({ holdForWidth: () => {}, landNow: () => {} })
  const updateGalleryWindowRef = useRef<() => void>(() => {})
  const galleryRowModel = (): MasonryModel | null => {
    const grid = gridRef.current
    if (!grid) return null
    const tracks = readGalleryTracks(grid)
    if (!tracks) return null
    const { columns: trackCount, columnWidth: colWidth, gap } = tracks
    const ratios = assets.map(a => a.height / a.width)
    const signature = galleryModelSignature(ratios, trackCount, colWidth) + `|${gap}`
    if (rowModelRef.current?.key === signature) return rowModelRef.current.model
    const model = buildMasonryModel(ratios, trackCount, colWidth, gap, { spanWide: true })
    rowModelRef.current = { key: signature, model }
    return model
  }
  const updateGalleryWindow = () => {
    const grid = gridRef.current
    if (!grid) return
    const model = galleryRowModel()
    if (!model) return
    shownModelRef.current = model
    if (!windowingActive || model.placements.length === 0) {
      if (model.placements.length === 0) {
        setGalleryWindow(old => old === null ? old : null)
        return
      }
      const full = model.placements.map((_, index) => index)
      setGalleryWindow(old => (
        old && old.model === model
          ? old : { model, mounted: full, hydrated: full }
      ))
      return
    }
    // A content-shrinking change (narrower window, a smaller loaded window)
    // leaves the browser's scrollTop beyond the new content end until the
    // spacers shrink — deriving there finds no rows and would leave a dead
    // window of placeholders. Derive for the clamped position the browser is
    // about to land on instead.
    const maxScroll = Math.max(0, model.totalHeight - grid.clientHeight)
    const scrollTop = Math.min(grid.scrollTop, maxScroll)
    // The card keyboard focus is being handed back to stays mounted wherever it is.
    const pinned = focusPinRef.current && focusPinRef.current === selectionRef.current.selected
      ? assets.findIndex(item => item.id === focusPinRef.current) : -1
    const withPinned = (list: number[]) => pinned >= 0 && !list.includes(pinned) ? [...list, pinned].sort((a, b) => a - b) : list
    const mounted = withPinned(locateMasonryWindow(model, scrollTop, grid.clientHeight,
      GALLERY_WINDOW_WARMUP_PX, GALLERY_MAX_MOUNTED_CARDS))
    const hydrated = withPinned(locateMasonryWindow(model, scrollTop, grid.clientHeight,
      GALLERY_HYDRATE_WARMUP_PX, GALLERY_MAX_HYDRATED_CARDS))
    const same = (left: number[], right: number[]) =>
      left.length === right.length && left.every((value, index) => value === right[index])
    setGalleryWindow(old => (
      old && old.model === model
        && same(old.mounted, mounted) && same(old.hydrated, hydrated)
        ? old : { model, mounted, hydrated }
    ))
  }
  updateGalleryWindowRef.current = updateGalleryWindow
  // Task 152: capture the displayed view's live position as the user scrolls
  // (every event: a throttle would drop the final position of a short flick;
  // recording resumes only after a restore has settled).
  const recordLiveGalleryScroll = () => {
    if (restoringScrollRef.current) return
    const grid = gridRef.current
    const key = committedViewKeyRef.current
    if (!grid || !key) return
    const model = galleryRowModel()
    if (!model || !model.placements.length) return
    const record = buildScrollRecord(model, assetsRef.current.map(item => item.id), grid.scrollTop,
      assetsRef.current.length, selectionRef.current.selected)
    if (record) liveScrollRef.current = { key, record }
  }
  const recordLiveGalleryScrollRef = useRef<() => void>(() => {})
  recordLiveGalleryScrollRef.current = recordLiveGalleryScroll
  // Settle an owed restore once the grid displays the target view's data and
  // the masonry model matches it — in the layout pass, before first paint, so
  // the restored position is the only one the user ever sees. The virtual
  // window re-derives from the restored (or revealed) position, so the landing
  // shows real cards instead of placeholders.
  const consumeGalleryScrollRestore = () => {
    const pending = pendingScrollRestoreRef.current
    const grid = gridRef.current
    if (!pending || !grid) return
    if (pending.viewKey !== committedViewKeyRef.current) return
    const ids = assetsRef.current.map(item => item.id)
    if (!ids.length) {
      pendingScrollRestoreRef.current = null
      return
    }
    const model = galleryRowModel()
    if (!model || model.placements.length !== ids.length) return
    pendingScrollRestoreRef.current = null
    const live = liveScrollRef.current
    // The live record (still scrolling after a restore, or freshly fetched
    // pages) is fresher than the table entry for the displayed view.
    const record = live && live.key === pending.viewKey
      ? live.record
      : scrollMemoryRef.current.get(pending.viewKey)
    // The masonry extent (the spacer that carries the real scroll height)
    // commits one render late: updateGalleryWindow above queued the new
    // window state inside this same layout pass, and the scroller's full
    // height — without which the browser clamps any large scrollTop to 0 —
    // only exists after React's synchronous re-render. Apply the restore in
    // this frame's animation callback: still before the first paint, so no
    // top-of-gallery flash ever reaches the screen. The guard stays up until
    // the callback has written the restored position.
    restoringScrollRef.current = true
    requestAnimationFrame(() => {
      try {
        if (committedViewKeyRef.current !== pending.viewKey) return
        // First visit to this view: start at the top explicitly instead of
        // inheriting whatever the outgoing content left in the scroller.
        const maxScrollTop = grid.scrollHeight - grid.clientHeight
        grid.scrollTop = record ? resolveRestoredScrollTop(model, ids, record, grid.clientHeight, maxScrollTop) : 0
        if (pending.reveal) {
          // Also when the view sat untouched at the top: a card paged to in
          // the viewer still has to come into view.
          const index = ids.indexOf(selectionRef.current.selected)
          if (index >= 0) grid.scrollTop = revealCardScrollTop(model, index, grid.scrollTop, grid.clientHeight, undefined, maxScrollTop)
        }
        // Re-read scrollTop: the browser may have clamped the write.
        const landed = buildScrollRecord(model, ids, grid.scrollTop, ids.length, selectionRef.current.selected)
        liveScrollRef.current = landed ? { key: pending.viewKey, record: landed } : null
        setShowToTop(grid.scrollTop > grid.clientHeight)
        // Render the window for the restored position in this same frame:
        // a plain state update lands after the paint, which showed one frame
        // of empty viewport (the window still derived for the old position).
        flushSync(() => updateGalleryWindow())
      } finally {
        restoringScrollRef.current = false
      }
    })
  }
  // Task 197: a list change inside the displayed view (trash, undo, stack
  // edits, live arrivals) must leave the user where they were reading. The
  // position has been seen to jump up around the commit that drops a card
  // (once, in a real library; cause not pinned down). The position is read
  // during render, before React touches the DOM (a scroll-event record can be
  // stale: hidden windows throttle scroll events and animation frames), and
  // written back after the list commits, again once the masonry window (one
  // render late) commits, and once more in the next frame. Cards before a
  // removed one keep their placement, so the same scrollTop is the same view.
  const scrollBeforeListRef = useRef<{ assets: MosaAsset[]; scrollTop: number; clientHeight: number } | null>(null)
  if (scrollBeforeListRef.current?.assets !== assets) {
    scrollBeforeListRef.current = { assets, scrollTop: gridRef.current?.scrollTop ?? 0, clientHeight: gridRef.current?.clientHeight ?? 0 }
  }
  const pendingHoldRef = useRef<{ viewKey: string; scrollTop: number } | null>(null)
  const applyGalleryHold = () => {
    const hold = pendingHoldRef.current
    const grid = gridRef.current
    if (!hold || !grid) return
    if (committedViewKeyRef.current !== hold.viewKey) { pendingHoldRef.current = null; return }
    const target = Math.min(hold.scrollTop, Math.max(0, grid.scrollHeight - grid.clientHeight))
    if (Math.abs(grid.scrollTop - target) > 1) grid.scrollTop = target
    recordLiveGalleryScroll()
    setShowToTop(grid.scrollTop > grid.clientHeight)
  }
  // The ids the last layout pass laid out, with the view they belonged to.
  const laidOutListRef = useRef<{ viewKey: string; ids: string[] }>({ viewKey: "", ids: [] })
  useLayoutEffect(() => {
    const viewKey = committedViewKeyRef.current
    const ids = assets.map(item => item.id)
    const previous = laidOutListRef.current
    laidOutListRef.current = { viewKey, ids }
    const owed = pendingScrollRestoreRef.current
    const before = scrollBeforeListRef.current?.scrollTop ?? 0
    // A restore owed to the viewer closing (reveal) keeps priority; at the
    // top there is nothing to hold.
    const hold = viewKey && previous.viewKey === viewKey && listChangedInPlace(previous.ids, ids)
      && !owed?.reveal && before > 0
    // A page appended at the end leaves every earlier card where it was, so
    // the reader's place is the same scrollTop. On the macOS runners the
    // browser was still seen to move it 8px up within the commit that lands
    // the page (reader at the bottom, no script write, scroll anchoring off),
    // so the place is held through this commit and the masonry window commit
    // that follows it, both before paint. Not into the next frame: pages land
    // while the reader is scrolling on, and a write then would pull them back.
    // A restore owed to the view decides the place itself.
    const holdAppend = !hold && viewKey && previous.viewKey === viewKey && listAppended(previous.ids, ids)
      && !owed && before > 0
    if (hold || holdAppend) {
      // A plain restore still owed to this view is stale: the user has
      // scrolled here since, and it would land on an anchor the change moved.
      if (owed?.viewKey === viewKey) pendingScrollRestoreRef.current = null
      pendingHoldRef.current = { viewKey, scrollTop: before }
    }
    updateGalleryWindow()
    consumeGalleryScrollRestore()
    if (hold) {
      applyGalleryHold()
      const held = pendingHoldRef.current
      requestAnimationFrame(() => {
        if (pendingHoldRef.current !== held) return
        applyGalleryHold()
        pendingHoldRef.current = null
        updateGalleryWindow()
      })
    } else if (holdAppend) {
      applyGalleryHold()
      const held = pendingHoldRef.current
      // The masonry window queued above commits synchronously at the end of
      // this commit and re-applies the hold in its layout pass; a microtask
      // runs after that and before the next frame.
      queueMicrotask(() => {
        if (pendingHoldRef.current === held) pendingHoldRef.current = null
      })
    }
    // preview toggles remount the grid, so the window must be re-derived for
    // the fresh (top-of-gallery) scroll position — and any restore owed by the
    // toggle settles before the first paint.
  }, [assets, columns, windowingActive, preview, gridNode])
  // The masonry window for a changed list commits one render after the list:
  // only then does the scroller have its full extent, so re-apply a held
  // position here, still before paint.
  useLayoutEffect(() => {
    applyGalleryHold()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [galleryWindow])
  // The user scrolling (wheel, scrollbar drag, paging keys) takes the place
  // back from a hold that has not run yet: the hold restores where the user
  // was, never where they have just gone.
  useEffect(() => {
    const grid = gridNode
    if (!grid) return
    const cancel = () => { pendingHoldRef.current = null }
    const key = (event: KeyboardEvent) => {
      if (isGalleryScrollKey(event.key)) cancel()
    }
    grid.addEventListener("wheel", cancel, { passive: true })
    grid.addEventListener("pointerdown", cancel, { passive: true })
    grid.addEventListener("touchstart", cancel, { passive: true })
    grid.addEventListener("keydown", key)
    return () => {
      grid.removeEventListener("wheel", cancel)
      grid.removeEventListener("pointerdown", cancel)
      grid.removeEventListener("touchstart", cancel)
      grid.removeEventListener("keydown", key)
    }
  }, [gridNode])
  // The observer is bound to the grid element, which is replaced by the viewer,
  // the Pinterest view and the version canvas: it follows the node's own mount
  // (`gridNode`) or a fresh grid keeps no size observer and window updates go blind.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid || typeof ResizeObserver === "undefined") return
    // Mounted card coordinates are CSS container-relative, so native window
    // resizes cannot leave a stale absolute pixel width while Electron is
    // backgrounded. JS only recalculates shortest columns and virtual range.
    gridWidthRef.current = grid.clientWidth
    const onResize = () => {
      // A change of the grid's width (detail pane, window edge) re-flows every
      // card like a column change does: the card in view is anchored from the
      // layout still shown, and put back before this frame paints.
      const width = grid.clientWidth
      const widthChanged = width !== gridWidthRef.current
      const hadWidth = gridWidthRef.current > 0
      gridWidthRef.current = width
      if (widthChanged && hadWidth) layoutAnchorFnsRef.current.holdForWidth()
      updateGalleryWindowRef.current()
      if (layoutAnchorRef.current) layoutAnchorFnsRef.current.landNow()
    }
    const observer = new ResizeObserver(onResize)
    observer.observe(grid)
    window.addEventListener("resize", onResize)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", onResize)
    }
  }, [gridNode])
  // A column-count change re-lays the whole masonry out, so the same scrollTop
  // would show other cards (or clamp to the bottom). The anchor is read
  // synchronously before the change, from the model's placements, and the card
  // is scrolled back to the same offset once the new layout is in. During a
  // slider drag the anchor of the FIRST step is kept (re-reading it after each
  // step would accumulate the rounding and clamping of every step); it expires
  // after the drag goes quiet or the user scrolls.
  const arrowFocusTokenRef = useRef(0)
  // A card that stays mounted although it sits outside the gallery window (focus is handed back to it).
  const focusPinRef = useRef("")
  const layoutAnchorRef = useRef<{ anchor: LayoutAnchor; timer: number; selected: string } | null>(null)
  const layoutAnchorTokenRef = useRef(0)
  const layoutAnchorWrittenRef = useRef<number | null>(null)
  const holdLayoutAnchor = () => {
    const grid = gridRef.current
    if (!grid || pinterestActive) return
    let held = layoutAnchorRef.current
    // A selection moved since the anchor was taken (a click or arrow key
    // between two column steps): the card the user now follows is the anchor.
    if (held && held.selected !== selectionRef.current.selected) { window.clearTimeout(held.timer); layoutAnchorRef.current = null; held = null }
    let anchor = held?.anchor ?? null
    if (!anchor) {
      const model = galleryRowModel()
      if (!model) return
      anchor = pickLayoutAnchor(model, assetsRef.current.map(item => item.id), grid.scrollTop, grid.clientHeight, selectionRef.current.selected)
    }
    if (!anchor) return
    if (held) window.clearTimeout(held.timer)
    if (!held) layoutAnchorWrittenRef.current = null
    layoutAnchorRef.current = { anchor, selected: selectionRef.current.selected, timer: window.setTimeout(() => { layoutAnchorRef.current = null }, 1500) }
  }
  const releaseLayoutAnchor = () => {
    if (layoutAnchorRef.current) window.clearTimeout(layoutAnchorRef.current.timer)
    layoutAnchorRef.current = null
  }
  const changeColumns = (value: number) => {
    // A back-to-top glide in flight would write its old start over the new layout.
    glideRef.current = null
    holdLayoutAnchor()
    setColumns(value)
    writeStoredColumns(columnsStorage(), value)
  }
  // Land the held anchor in the new layout: after the masonry extent has
  // committed (one render late), in the animation callback and before paint,
  // then render the window for the landing position in the same frame.
  const landLayoutAnchor = (held: { anchor: LayoutAnchor }, grid: HTMLElement, attempt = 0) => {
    // The model and the ids come from the same list: this render's.
    const ids = assets.map(item => item.id)
    const model = galleryRowModel()
    if (!model || model.placements.length !== ids.length) return
    // The scroller's real limit can still be the old layout's: derive it from
    // the new model (plus the grid padding) so the target is not clamped short.
    const gridStyle = getComputedStyle(grid)
    const padY = (Number.parseFloat(gridStyle.paddingTop) || 0) + (Number.parseFloat(gridStyle.paddingBottom) || 0)
    const maxScrollTop = Math.max(grid.scrollHeight - grid.clientHeight, model.totalHeight + padY - grid.clientHeight)
    const target = resolveLayoutAnchorScrollTop(model, ids, held.anchor, grid.scrollTop, grid.clientHeight, maxScrollTop)
    grid.scrollTop = target
    layoutAnchorWrittenRef.current = grid.scrollTop
    // Clamped short because the extent is not committed yet: land again next frame.
    if (grid.scrollTop < target - 1 && attempt < 6) {
      const token = ++layoutAnchorTokenRef.current
      restoringScrollRef.current = true
      requestAnimationFrame(() => {
        if (token !== layoutAnchorTokenRef.current) return
        try {
          // The latest render's version: a page that arrived meanwhile is part of the model it lands against.
          if (gridRef.current === grid && layoutAnchorRef.current === held) landLayoutAnchorRef.current(held, grid, attempt + 1)
        } finally {
          if (token === layoutAnchorTokenRef.current) restoringScrollRef.current = false
        }
      })
    }
    const landed = buildScrollRecord(model, ids, grid.scrollTop, ids.length, selectionRef.current.selected)
    if (landed && committedViewKeyRef.current) liveScrollRef.current = { key: committedViewKeyRef.current, record: landed }
    setShowToTop(grid.scrollTop > grid.clientHeight)
    flushSync(() => updateGalleryWindow())
  }
  const landLayoutAnchorRef = useRef(landLayoutAnchor)
  landLayoutAnchorRef.current = landLayoutAnchor
  const applyLayoutAnchor = () => {
    const held = layoutAnchorRef.current
    const grid = gridRef.current
    if (!held || !grid) return
    const token = ++layoutAnchorTokenRef.current
    restoringScrollRef.current = true
    requestAnimationFrame(() => {
      if (token !== layoutAnchorTokenRef.current) return
      try {
        if (gridRef.current !== grid || layoutAnchorRef.current?.anchor !== held.anchor) return
        landLayoutAnchorRef.current(held, grid)
      } finally {
        if (token === layoutAnchorTokenRef.current) restoringScrollRef.current = false
      }
    })
  }
  // Width changes arrive from a resize callback that runs before paint, with
  // the layout already new but the scroll position still the old number: the
  // anchor comes from the model last shown (and the scroll position recorded
  // before the change, since the browser may already have clamped the live
  // one), and the landing is synchronous. The first anchor of a run of
  // resizes is kept, like the first step of a slider drag.
  layoutAnchorFnsRef.current = {
    holdForWidth: () => {
      const grid = gridRef.current
      if (!grid || pinterestActive) return
      let held = layoutAnchorRef.current
      if (held && held.selected !== selectionRef.current.selected) { window.clearTimeout(held.timer); layoutAnchorRef.current = null; held = null }
      let anchor = held?.anchor ?? null
      if (!anchor) {
        const ids = assetsRef.current.map(item => item.id)
        const model = shownModelRef.current
        if (!model || model.placements.length !== ids.length) return
        const live = liveScrollRef.current
        const scrollTop = live && live.key === committedViewKeyRef.current ? live.record.scrollTop : grid.scrollTop
        anchor = pickLayoutAnchor(model, ids, scrollTop, grid.clientHeight, selectionRef.current.selected)
      }
      if (!anchor) return
      if (held) window.clearTimeout(held.timer)
      if (!held) layoutAnchorWrittenRef.current = null
      layoutAnchorRef.current = { anchor, selected: selectionRef.current.selected, timer: window.setTimeout(() => { layoutAnchorRef.current = null }, 1500) }
    },
    landNow: () => {
      const held = layoutAnchorRef.current
      const grid = gridRef.current
      if (!held || !grid) return
      ++layoutAnchorTokenRef.current
      restoringScrollRef.current = true
      try {
        flushSync(() => updateGalleryWindow())
        landLayoutAnchor(held, grid)
      } finally {
        restoringScrollRef.current = false
      }
    },
  }
  useLayoutEffect(() => {
    applyLayoutAnchor()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns])
  // The user taking the scroller over (wheel, keys, a jump button) ends any
  // held anchor: a scroll that does not land where the anchor write left the
  // scroller is not ours.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    const onScroll = () => {
      // Scrolls the layout change itself provokes (the browser's clamp) arrive
      // while the anchor write is still owed.
      if (restoringScrollRef.current) return
      const written = layoutAnchorWrittenRef.current
      if (layoutAnchorRef.current && (written === null || Math.abs(grid.scrollTop - written) > 2)) releaseLayoutAnchor()
    }
    grid.addEventListener("scroll", onScroll, { passive: true })
    return () => grid.removeEventListener("scroll", onScroll)
  }, [gridNode])
  // Back to top: a short trip glides; a long one jumps, because a glide through
  // many screens mounts and decodes every card on the way and crawls. The
  // window is rendered for the top in the same frame, so no blank screen. The
  // glide is driven here (a fixed 360ms ease-out) instead of by the browser's
  // smooth scroll, whose duration grows with distance and passes a second for
  // three screens. The user scrolling meanwhile takes the scroller back.
  const glideRef = useRef<{ token: number; written: number } | null>(null)
  const scrollGalleryToTop = () => {
    const grid = gridRef.current
    if (!grid) return
    releaseLayoutAnchor()
    pendingHoldRef.current = null
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    if (shouldSmoothScrollToTop(grid.scrollTop, grid.clientHeight, reduced)) {
      const from = grid.scrollTop
      const startedAt = performance.now()
      const token = (glideRef.current?.token ?? 0) + 1
      glideRef.current = { token, written: from }
      const step = (now: number) => {
        const glide = glideRef.current
        if (!glide || glide.token !== token || gridRef.current !== grid) return
        if (Math.abs(grid.scrollTop - glide.written) > 2) { glideRef.current = null; return }
        const progress = Math.min(1, (now - startedAt) / GALLERY_TO_TOP_GLIDE_MS)
        grid.scrollTop = from * Math.pow(1 - progress, 3)
        glide.written = grid.scrollTop
        if (progress < 1) requestAnimationFrame(step)
        else glideRef.current = null
      }
      requestAnimationFrame(step)
      return
    }
    glideRef.current = null
    grid.scrollTop = 0
    flushSync(() => updateGalleryWindow())
    setShowToTop(false)
  }
  // The window must follow the scroll position even after pagination is done
  // (nextCursor exhausted): a gallery-wide jump otherwise lands the viewport
  // on nothing but spacer rows. Bound to the grid node, like every listener here.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    const onScroll = () => {
      // The user taking the scroller over lets go of a card that was kept mounted for focus.
      focusPinRef.current = ""
      updateGalleryWindowRef.current()
    }
    grid.addEventListener("scroll", onScroll, { passive: true })
    return () => grid.removeEventListener("scroll", onScroll)
  }, [gridNode])
  // Task 152: the recording listener rides the same element — rebind with it.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    const onScroll = () => {
      recordLiveGalleryScrollRef.current()
      setShowToTop(grid.scrollTop > grid.clientHeight)
    }
    grid.addEventListener("scroll", onScroll, { passive: true })
    setShowToTop(grid.scrollTop > grid.clientHeight)
    return () => grid.removeEventListener("scroll", onScroll)
  }, [gridNode])
  // Project switching is a transaction: everything project-scoped reloads
  // through the project-keyed effects, view-scoped state resets first, and a
  // failed load for the new project restores the previous project verbatim.
  const revertProjectSwitch = () => {
    const revert = projectRevertRef.current
    projectRevertRef.current = null
    if (!revert) {
      setLoadError({ kind: "project-switch" })
      return
    }
    // The restored view is the SAME view that was interrupted: prime the
    // view keys so the reload treats it as a same-view refresh and keeps the
    // snapshot's selection instead of resetting it.
    viewKeyRef.current = projectRevertKeyRef.current
    selectionViewKeyRef.current = projectRevertKeyRef.current
    revert()
    notify("无法切换项目。已恢复原项目。")
  }
  const switchProject = (next: string) => {
    if (!next || next === project) return
    // Only a switch away from a project that actually loaded replaces the
    // restorable snapshot; bailing out of a project that never loaded keeps
    // the older snapshot so rapid switching still restores the last good view.
    if (project === lastGoodProjectRef.current) {
      const snapshot = {
        project, navHistory, stackId, stackName, active, query, debouncedQuery,
        sortOrder, assetType, selected, selectedIds, preview,
      }
      projectRevertKeyRef.current = JSON.stringify([
        snapshot.project, snapshot.active, snapshot.debouncedQuery,
        snapshot.sortOrder, snapshot.assetType, snapshot.stackId,
      ])
      projectRevertRef.current = () => {
        setNavHistory(snapshot.navHistory)
        setStackId(snapshot.stackId); setStackName(snapshot.stackName)
        setActive(snapshot.active); setQuery(snapshot.query); setDebouncedQuery(snapshot.debouncedQuery)
        setSortOrder(snapshot.sortOrder); setAssetType(snapshot.assetType)
        applySelection(snapshot.selectedIds, snapshot.selected)
        setPreview(snapshot.preview)
        setLoadError(null)
        setProject(snapshot.project)
      }
    }
    setNavHistory({ stack: [{ active: "所有素材", stackId: "", stackName: "", query: "", sortOrder, assetType }], index: 0 })
    setStackId(""); setStackName(""); setActive("所有素材")
    setQuery(""); setDebouncedQuery("")
    applySelection([], "")
    setVersions(null); setGenerationHistory(null)
    setPromptEdit(null)
    // Old-project rows must never linger under the new project, not even
    // while the new project's first page is still in flight.
    setAssets([]); setNextCursor(null)
    setLoadError(null)
    setPreview(false)
    setCanvasOpen(false)
    setAwaitingComplete(null)
    setProject(next)
  }
  // ── navigation history ──
  // goTo records the TARGET snapshot (deduped) and applies it, so the current
  // state at each stack position is what back/forward restores. With
  // { replace: true } the target overwrites the CURRENT entry instead of
  // pushing: a view that died under the user (stack dissolved, group deleted
  // or renamed elsewhere) rewrites itself into its exit target, so going back
  // never returns to the dead view (review 中10).
  const goTo = (partial: Partial<NavSnapshot>, options?: { replace?: boolean; keepViewer?: boolean }) => {
    setNavHistory(old => {
      const next: NavSnapshot = { active, stackId, stackName, query: debouncedQuery, sortOrder, assetType, ...partial }
      if (options?.replace) {
        const stack = [...old.stack]
        if (stack[old.index] && JSON.stringify(stack[old.index]) === JSON.stringify(next)) return old
        stack[old.index] = next
        return { stack, index: old.index }
      }
      const stack = old.stack.slice(0, old.index + 1)
      if (stack[old.index] && JSON.stringify(stack[old.index]) === JSON.stringify(next)) return old
      stack.push(next)
      return { stack, index: stack.length - 1 }
    })
    if (partial.stackId !== undefined) { setStackId(partial.stackId); setStackName(partial.stackName ?? "") }
    if (partial.active !== undefined) setActive(partial.active)
    if (partial.query !== undefined) { setQuery(partial.query); setDebouncedQuery(partial.query) }
    if (partial.sortOrder !== undefined) setSortOrder(partial.sortOrder)
    if (partial.assetType !== undefined) setAssetType(partial.assetType)
    if (!options?.keepViewer) setPreview(false)
    if (partial.active !== undefined || partial.stackId !== undefined || partial.query !== undefined) {
      setCanvasOpen(false)
      setAwaitingComplete(null)
    }
  }
  // The stack view is gone (dissolved, emptied, or was never there again):
  // back to the pre-stack view — same active/search/sort, stackId cleared —
  // replacing the current history entry.
  const exitStackReplace = (keepViewer = false) => {
    if (!stackId) return
    // The viewer's picture is handed to the outer page as the one to show, so
    // the view change does not reset the selection off it.
    if (keepViewer && selectionRef.current.selected) {
      pendingInspectRef.current = selectionRef.current.selected
      viewerHandoffRef.current = selectionRef.current.selected
    }
    goTo({ stackId: "", stackName: "" }, { replace: true, keepViewer })
  }
  // The viewed group no longer exists (deleted elsewhere, or renamed away by
  // a batch this client dropped): fall back to 所有素材, replacing the
  // history entry. Shared by the incremental commit's deleted-group branch
  // and the fresh-sidebar-stats liveness check the reload path leans on.
  const exitDeletedGroupView = () => goTo({ active: "所有素材" }, { replace: true })
  // Back while the viewer is open closes the viewer only (task 384): the
  // toolbar arrow, ⌘[/⌘] and the mouse side buttons all come through here, so
  // one branch keeps all three from stepping back twice. Forward keeps the old
  // close-and-step behavior.
  const navigateHistory = (direction: -1 | 1) => {
    if (direction === -1 && preview) {
      setViewerFullscreen(false)
      setPreview(false)
      return
    }
    const next = navHistory.index + direction
    if (next < 0) {
      // The design's back arrow also resets a filtered workspace at the
      // history's edge.
      goTo({ active: "所有素材", stackId: "", stackName: "", query: "" })
      return
    }
    if (next >= navHistory.stack.length) {
      notify("已在最新位置")
      return
    }
    let snap = navHistory.stack[next]
    // 320 补充 6（原单 E.5 第三条）：后退/前进落到一个已经不存在的分组上，
    // 用当前已有的侧栏统计判断一次并替换成「所有素材」（替换当前条目，后退
    // 不会绕回幽灵分组）；统计还没拉到（null）时不判断。堆叠由 STACK_NOT_FOUND
    // 在加载失败时退出，这里不用重复。
    if (snap.active.startsWith("group:") && navigation) {
      const name = snap.active.slice("group:".length)
      const alive = navigation.groups.some(entry => entry.name.toLowerCase() === name.toLowerCase())
      if (!alive) {
        const stack = [...navHistory.stack]
        stack[next] = { ...snap, active: "所有素材", stackId: "", stackName: "" }
        setNavHistory(old => ({ stack, index: next }))
        snap = stack[next]
      }
    }
    applySelection([], selectionRef.current.selected)
    setNavHistory(old => ({ ...old, index: next }))
    setStackId(snap.stackId); setStackName(snap.stackName)
    setActive(snap.active); setQuery(snap.query); setDebouncedQuery(snap.query)
    setSortOrder(snap.sortOrder); setAssetType(snap.assetType)
    setPreview(false)
  }
  // Keyboard ⌘[/⌘] and the mouse side buttons live in long-lived listeners
  // that do not re-register when navHistory moves; they read the latest
  // navigateHistory through this ref (same pattern as focusSearchRef below).
  const navigateHistoryRef = useRef<(direction: -1 | 1) => void>(() => {})
  navigateHistoryRef.current = navigateHistory
  // A settled search commit records its own entry; applying a history entry
  // reproduces its snapshot verbatim, so the dedupe keeps the stack clean.
  useEffect(() => {
    goTo({ query: debouncedQuery })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQuery])

  // ── multi-selection ──
  // The Shift-click range anchor is a card ID, not an index: a reorder or a
  // live-sync merge moves cards, and an index would then point elsewhere.
  const anchorIdRef = useRef<string>("")
  // Mirror of the current selection so consecutive same-tick interactions
  // (rapid ctrl-clicks) compose instead of reading stale render state. The
  // revision counter rises on every commit; long-running selection work
  // (cross-page select-all) compares it to detect a user taking over.
  const selectionRef = useRef({ selectedIds: [] as string[], selected: "" })
  const selectionRevisionRef = useRef(0)
  selectionRef.current = { selectedIds, selected }
  // The card the app focused on its own (a view's first card after a load or
  // a trash move), not one the user picked. The inspector still shows it, but
  // it never joins a ⌘-click batch or answers the Delete key: after trashing
  // cards deep in the gallery the focus falls back to the newest card, out of
  // sight at the top, and the next ⌘-click batch used to carry it into the
  // trash too.
  const implicitFocusRef = useRef("")
  const applySelection = (nextIds: string[], nextSelected: string, implicit = false) => {
    selectionRevisionRef.current += 1
    // The user takes the card the app had focused on its own: its sections
    // follow the click rule from here (the effect does not run again, the
    // selected card is the same one).
    const takesOverImplicit = !implicit && nextSelected !== "" && nextSelected === selectionRef.current.selected
      && implicitFocusRef.current === nextSelected
    implicitFocusRef.current = implicit && !nextIds.length ? nextSelected : ""
    if (takesOverImplicit) secondaryLoadRef.current?.load.promote()
    selectionRef.current = { selectedIds: nextIds, selected: nextSelected }
    setSelectedIds(nextIds)
    setSelected(nextSelected)
  }
  const clearSelection = () => applySelection([], selectionRef.current.selected)
  // A batch action is done: the batch is dropped. The viewer keeps its picture
  // (it is the selected one), the gallery drops the focus as it always did.
  const clearBatchSelection = () => applySelection([], previewRef.current ? selectionRef.current.selected : "")
  // Every explicit focus switch outside the version fetch (related
  // recommendation, double-click preview, viewer arrows, right-click refocus)
  // commits through here: the inspector lands on an asset the batch selection
  // contains, and an in-flight history fetch is invalidated. The invalidation
  // also covers a re-click of the current focus (right-clicking the
  // inspected card keeps its menu's batch target honest): the latest intent
  // is "stay here", so a late version response can never retake the focus or
  // collapse the batch afterwards.
  const focusAsset = (id: string) => {
    if (!id) return
    historyIntentRef.current += 1
    historySelectAbortRef.current?.abort()
    historySelectAbortRef.current = null
    if (id === selectionRef.current.selected) return
    const next = focusSelection(selectionRef.current.selectedIds, selectionRef.current.selected, id)
    applySelection(next.selectedIds, next.selected)
  }
  // Keyboard focus and the selection ring are one thing. A card that Tab (or
  // Shift+Tab) lands on becomes the focused card, so Enter, Delete and the
  // other card keys act on the card that shows the ring; before, the ring
  // stayed on the previously clicked card while the DOM focus sat on another.
  // Only focus that arrives while a Tab key is held counts: focus handed back
  // by a closing dialog or set by a script does not move the selection.
  const tabNavigationRef = useRef(false)
  useEffect(() => {
    const down = (event: KeyboardEvent) => { if (event.key === "Tab") tabNavigationRef.current = true }
    const clear = () => { tabNavigationRef.current = false }
    window.addEventListener("keydown", down, true)
    window.addEventListener("keyup", clear, true)
    window.addEventListener("pointerdown", clear, true)
    window.addEventListener("blur", clear)
    return () => {
      window.removeEventListener("keydown", down, true)
      window.removeEventListener("keyup", clear, true)
      window.removeEventListener("pointerdown", clear, true)
      window.removeEventListener("blur", clear)
    }
  }, [])
  const focusAssetFromKeyboard = (id: string) => {
    anchorIdRef.current = id
    // Tabbing onto the card the app had focused on its own makes it the user's
    // pick: the ring was already there, but Delete ignored it until now.
    if (id === selectionRef.current.selected && implicitFocusRef.current === id) { applySelection([], id); return }
    focusAsset(id)
  }
  // When the viewer, a card menu or the delete confirmation closes, keyboard
  // focus returns to the card the ring shows (waiting for it to mount when the
  // grid was rebuilt or the card sits outside the window), so Space, Enter,
  // Delete and the arrows keep acting on that card. Focus the user put
  // somewhere real (a text field, a button) is left alone.
  const overlayOpen = Boolean(preview || menu || deleting)
  const overlayWasOpenRef = useRef(false)
  // The one rule for handing keyboard focus to the selected card, whether an
  // arrow key moved the selection ("arrow") or an overlay or an edit ended
  // ("return"): the card takes focus as soon as it is a real, mounted card; a
  // newer hand-over voids this one; and a field the user focused meanwhile (a
  // search box, a detail-pane input, any control) is never taken back. For
  // "return" any control holding focus is the user's own; for "arrow" it is
  // only the focus that moved after the key (a control that already had it
  // when the key came is what the key leaves). A "return" whose card is not
  // mounted (a long list outside the window) asks for it to be mounted where it
  // is, without moving the scroll position.
  const focusCardWhenMounted = (mode: "arrow" | "return", cardId: string | null, frames: number) => {
    const token = ++arrowFocusTokenRef.current
    const startedOn = document.activeElement
    const userHasFocus = () => {
      const active = document.activeElement
      if (!active || active === document.body || active === document.documentElement || active.closest?.(".asset-grid [data-asset-id]")) return false
      return mode === "return" || active !== startedOn
    }
    const attempt = (left: number) => {
      if (token !== arrowFocusTokenRef.current || userHasFocus()) return
      const id = cardId ?? selectionRef.current.selected
      if (!id || (mode === "return" && selectionRef.current.selectedIds.length > 1)) return
      const find = () => Array.from(gridRef.current?.querySelectorAll<HTMLElement>("[data-asset-id]") || []).find(node => node.dataset.assetId === id)
      let card = find()
      if (mode === "return" && (!card || card.classList.contains("asset-card-virtual-placeholder")) && focusPinRef.current !== id && id === selectionRef.current.selected) {
        focusPinRef.current = id
        flushSync(() => updateGalleryWindowRef.current())
        card = find()
      }
      if (card && card.isConnected && !card.classList.contains("asset-card-virtual-placeholder")) { card.focus({ preventScroll: true }); return }
      if (left > 0) requestAnimationFrame(() => attempt(left - 1))
    }
    return attempt.bind(null, frames)
  }
  const restoreCardFocus = () => {
    const start = focusCardWhenMounted("return", null, 30)
    requestAnimationFrame(start)
  }
  // Long-lived listeners call the latest closure: the one from the first render
  // would derive a window from an empty list.
  const restoreCardFocusRef = useRef(restoreCardFocus)
  restoreCardFocusRef.current = restoreCardFocus
  useEffect(() => {
    const wasOpen = overlayWasOpenRef.current
    overlayWasOpenRef.current = overlayOpen
    if (!wasOpen || overlayOpen) return
    restoreCardFocus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayOpen])
  // Ending an edit in the detail pane (Escape cancels, Enter commits) hands
  // focus back to the selected card once the control has finished its own
  // handling and left the page. A control that stays (an Escape that only
  // closed a suggestion list) keeps its focus; a blur from clicking elsewhere
  // never takes focus. The controls' own Escape/Enter meaning is untouched:
  // this only observes, after them.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Enter") return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (!target || !target.closest(".details") || !target.matches("input, textarea, select, [contenteditable='true']")) return
      window.setTimeout(() => requestAnimationFrame(() => {
        if (!target.isConnected) restoreCardFocusRef.current()
      }), 0)
    }
    document.addEventListener("keydown", onKey, true)
    return () => document.removeEventListener("keydown", onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Switching view rebuilds the grid and the detail pane: focus that was in
  // the pane must not fall to the page body.
  useEffect(() => {
    if (document.activeElement === document.body || !document.activeElement) restoreCardFocus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedViewKey])
  // An open card menu is void the moment the view or the selection it was
  // opened for changes: it closes, it is never re-pointed at the new state.
  useEffect(() => {
    const frozen = menu?.frozen
    if (!frozen) return
    if (!menuTargetStillValid(frozen.target, { viewKey: viewKeyRef.current, selectionRevision: selectionRevisionRef.current })) setMenu(null)
  }, [menu, requestedViewKey, selectedIds, selected])
  // A confirmation names cards of the view it was opened in. When another
  // view lands (search text, filter, group, project) it is void: it closes and
  // is never re-pointed, so confirming can no longer move a card that has left
  // the result on screen.
  const confirmedViewKeyRef = useRef(requestedViewKey)
  const deleteRequestRef = useRef(0)
  useEffect(() => {
    if (confirmedViewKeyRef.current === requestedViewKey) return
    confirmedViewKeyRef.current = requestedViewKey
    deleteRequestRef.current += 1
    setDeleting(false)
    setPermanentDeleteIds(null)
  }, [requestedViewKey])
  // Whichever confirmation is open, a card menu that was still on its way is
  // withdrawn: it must not open on top of the dialog.
  const confirmOpen = deleting || permanentDeleteIds !== null || emptyTrashConfirm || stackDissolveConfirm !== null
    || stackTrashConfirm !== null || groupDeleteConfirm !== null || learningLibraryDeleteConfirm !== null
  useEffect(() => {
    if (!confirmOpen) return
    menuRequestRef.current += 1
    setMenu(null)
  }, [confirmOpen])
  // ── Review 2-6: applying an incremental sync commit ──
  const refreshNavigationStatsRef = useRef<() => void>(() => {})
  const groupLivenessRef = useRef<((nav: MosaNavigation) => void) | null>(null)
  // Called with fresh sidebar stats: the viewed group may have been deleted
  // elsewhere while it was on screen (back/forward onto it). No journal batch
  // carries the evidence, so the stats are the source of truth; falls back to
  // 所有素材 with the history entry replaced.
  const groupLivenessCheck = (nav: MosaNavigation) => {
    // 任务 459：正在看的学习库被删了 → 退回「所有素材」，替换当前历史条目
    // （照分组被删的做法，走同一个 exitDeletedGroupView 出口）。
    if (active.startsWith("learn:")) {
      const id = active.slice("learn:".length)
      if ((nav.learningLibraries || []).some(entry => entry.id === id)) return
      return exitDeletedGroupView()
    }
    if (!active.startsWith("group:")) return
    const name = active.slice("group:".length)
    if (nav.groups.some(entry => entry.name.toLowerCase() === name.toLowerCase())) return
    exitDeletedGroupView()
  }
  // The one merge result landing spot. Runs only while the view, the loaded
  // window and the app's own mutations are exactly what the sync saw.
  const applySyncCommit = (commit: LibrarySyncCommit) => {
    const previousIds = assetsRef.current.map(item => item.id)
    const followed = (id: string) => commit.selectionFollow[id] ?? id
    // A complete row read meanwhile, not yet in assetsRef, keeps its texts.
    setAssets(old => keepLoadedTexts(old, commit.cards))
    if (commit.pageTotal != null) setPageTotal(commit.pageTotal)
    // A row this client removed (trash, restore, delete) that the server now
    // places in the view again — another window restored it — is a member
    // like any other: a later page must not filter it out.
    for (const id of [...commit.cards.map(item => item.id), ...commit.pastWindowIds]) removedLocallyRef.current.delete(id)
    // Selection prunes like a full reload (loaded-and-gone drops, off-page
    // stays), with stack-cover swaps followed to the card that now stands for
    // the stack. The rows answer decides cards it names: one still in the
    // view past the loaded window stays selected, one that left the view
    // drops even if it was never loaded (a cross-page selection).
    const validIds = new Set(commit.cards.map(item => item.id))
    const keepSelected = syncSelectionKeep({
      mergedIds: commit.cards.map(item => item.id),
      previousIds,
      pastWindowIds: commit.pastWindowIds,
      leftViewIds: commit.leftViewIds,
    })
    // A kept selection past the loaded window still acts as what it is: a
    // stack card deletes as a stack, a drag out carries its file.
    rememberOffWindowCards(commit.pastWindowRows)
    const kept = selectionRef.current
    const selectAllBusy = selectAllInFlightRef.current || pendingSelectAllRef.current !== null
    if (selectAllBusy) {
      // The select-all answer in flight may have been read before this merge:
      // whatever the merge settles as gone from the view must not come back
      // with it.
      const dropped = syncSelectionDropped({ leftViewIds: commit.leftViewIds, previousIds, follow: followed, keep: keepSelected })
      for (const id of dropped) selectAllDroppedRef.current.add(id)
    } else {
      const mappedSelected = kept.selected ? followed(kept.selected) : ""
      const pruned = syncSelectionPrune({
        selectedIds: kept.selectedIds,
        selected: kept.selected,
        follow: followed,
        keep: keepSelected,
        loaded: id => validIds.has(id),
      })
      if (pruned.changed || (!pruned.selectedIds.length && !pruned.selected)) {
        const focus = pruned.selected
          || focusAfterRemoval(previousIds, commit.cards.map(item => item.id), mappedSelected)
          || pruned.selectedIds.find(id => validIds.has(id))
          || commit.cards[0]?.id
          || ""
        // A kept focus that was already the app's pick stays implicit.
        const implicit = !pruned.selectedIds.length
          && (!pruned.selected || pruned.selected === implicitFocusRef.current)
        applySelection(pruned.selectedIds, focus, implicit)
      }
    }
    // Viewer: step off a card that really left the library, keep showing (and
    // pin) one that merely left this view.
    if (commit.viewer.action === "close") setPreview(false)
    else if (commit.viewer.action === "move") focusAsset(commit.viewer.id)
    // The inspected card was among the touched ids (favorites, metadata,
    // derivatives): re-fetch its detail instead of waiting for a re-selection.
    if (commit.inspectorRefreshNeeded) {
      const targetId = followed(selectionRef.current.selected)
      if (targetId && validIds.has(targetId)) {
        const epoch = textEpochRef.current
        trackDetailRequest(project, targetId, fetchAsset(project, targetId).then(full => {
          // Read before the library changed under it: the selection reads
          // again (detailEpoch).
          if (epoch !== textEpochRef.current) return null
          // A late answer lands only on its own project's row, and never
          // puts an older version over a newer one (mergeDetailAnswer).
          setAssets(old => old.map(item => item.id === full.id ? mergeDetailAnswer(item, full) : item))
          staleTextKeysRef.current?.delete(loadedTextKey(full))
          return full
        }))
      }
    }
    // Sidebar counts and the project list move with any non-derivative
    // change; the library location and health do not.
    if (commit.classify.needsNavigation) refreshNavigationStatsRef.current()
    // View exits (review 中10): the stack we are inside dissolved or emptied;
    // the group we are inside was deleted or renamed — follow or leave, each
    // replacing the current history entry.
    if (stackId) {
      const stackDead = stackViewDead(commit.stack)
        || commit.classify.dissolvedStacks.includes(stackId)
      // The stack page is gone, the picture the viewer shows is not: it stays
      // open on that picture while the view behind it moves to the outer page.
      if (stackDead) exitStackReplace(previewRef.current)
    } else if (active.startsWith("group:")) {
      const name = active.slice("group:".length)
      if (commit.classify.deletedGroups.includes(name)) {
        exitDeletedGroupView()
      } else if (commit.classify.groupRenames.has(name)) {
        let target: string = name
        while (commit.classify.groupRenames.has(target)) {
          target = commit.classify.groupRenames.get(target) as string
        }
        if (target !== name) goTo({ active: `group:${target}` }, { replace: true })
      }
    }
  }
  // Per-render wiring: the controller always talks to the freshest closures.
  syncViewProviderRef.current = (): LibrarySyncView => ({
    viewKey: viewKeyRef.current,
    generation: loadGenerationRef.current,
    nextCursor: nextCursorRef.current,
    project,
    cards: assetsRef.current,
    loadedCardIds: assetsRef.current.map(item => item.id),
    query: {
      project, scope, query: debouncedQuery, sort: gallerySort, mediaKind,
      ...(source ? { source } : {}), ...(group ? { group } : {}),
      ...(learningLibraryId ? { learningLibrary: learningLibraryId, ...learnFilterQuery } : {}),
      ...(stackId ? { stackId } : {}),
    },
    viewedId: selected,
    viewerOpen: preview,
  })
  syncHooksRef.current = {
    onCommit: applySyncCommit,
    // 355: a fallback's reload re-fetches the CURRENT view, so evidence that
    // only exists in the dropped batch must be applied first — a viewed group
    // renamed away would otherwise reload as the old name's empty page and
    // the fresh-stats liveness check would then exit to 所有素材, losing the
    // follow the incremental path keeps. Jump to the new name, then reload.
    onFallback: (reason, changes) => {
      if (changes && !stackId && active.startsWith("group:")) {
        const target = followedGroupRename(changes, active.slice("group:".length))
        if (target) goTo({ active: `group:${target}` }, { replace: true })
      }
      // The batch it dropped may have changed texts without moving their
      // update times (library-repaired keeps them so the order stays).
      reloadWithFreshTexts()
    },
  }
  refreshNavigationStatsRef.current = () => {
    fetchProjects().then(list => setProjects(list)).catch(() => {})
    fetchNavigation(project).then(data => setNavigation(data)).catch(() => {})
  }
  groupLivenessRef.current = groupLivenessCheck
  // e2e and review tooling read the sync's counters through CDP.
  ;(window as unknown as { __mosaLibrarySync?: unknown }).__mosaLibrarySync = {
    stats: () => librarySyncRef.current?.stats() ?? {},
    baseline: () => librarySyncRef.current?.getBaseline() ?? null,
    selection: () => ({ selectedIds: [...selectionRef.current.selectedIds], selected: selectionRef.current.selected }),
  }
  // One Space gesture: the card it went down on. Focus leaving that card, the
  // key coming up somewhere else, the window losing focus or the view changing
  // ends it, so an old record is never consumed by a later press.
  const spaceDownCardRef = useRef<string | null>(null)
  useEffect(() => {
    const clear = () => { spaceDownCardRef.current = null }
    const keyUp = (event: KeyboardEvent) => {
      if (event.key !== " " || !spaceDownCardRef.current) return
      const card = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-asset-id]") : null
      if (card?.dataset.assetId !== spaceDownCardRef.current) clear()
    }
    window.addEventListener("keyup", keyUp, true)
    window.addEventListener("blur", clear)
    return () => {
      window.removeEventListener("keyup", keyUp, true)
      window.removeEventListener("blur", clear)
    }
  }, [])
  useEffect(() => { spaceDownCardRef.current = null }, [requestedViewKey])
  const selectCard = (id: string, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    const index = assets.findIndex(a => a.id === id)
    const anchorIndex = anchorIdRef.current ? assets.findIndex(a => a.id === anchorIdRef.current) : -1
    if (event.shiftKey && anchorIndex >= 0 && index >= 0) {
      const [from, to] = [Math.min(anchorIndex, index), Math.max(anchorIndex, index)]
      const range = assets.slice(from, to + 1).map(a => a.id)
      applySelection(range, replaceSelection(range, selectionRef.current.selected))
      return
    }
    if (event.metaKey || event.ctrlKey) {
      // The inspected card is the implicit selection: the first ⌘-click adds
      // to it instead of replacing it — unless the app picked it, not the user.
      const { selectedIds: current, selected: focused } = selectionRef.current
      const base = !current.length && focused === implicitFocusRef.current ? [] : logicalSelection(current, focused)
      const toggled = toggleModifierSelection(base, focused, id)
      applySelection(toggled.selectedIds, toggled.selected)
      anchorIdRef.current = id
      return
    }
    anchorIdRef.current = id
    applySelection([], id)
    setDetail(true)
  }
  // Select-all takes stack cards too: a root-gallery stack card stands for
  // the whole stack in every batch action (splitSelectionStacks).
  const selectAllLoaded = () => {
    const ids = assets.map(a => a.id).filter(Boolean)
    applySelection(ids, replaceSelection(ids, selectionRef.current.selected))
  }
  // What a cross-page select-all learned about the cards it fetched but the
  // grid has not loaded: which ids are stack covers (and of which stack), and
  // each card's file path for a drag out of the window. Bound to the view it
  // was fetched in; a loaded card always wins over this snapshot.
  const selectAllPagesRef = useRef<{ viewKey: string; stackOf: Map<string, string>; pathOf: Map<string, string> } | null>(null)
  // Cross-page select-all reads only the fields needed to act on the selection.
  // Keep the 50,000-item cap and commit once. Any selection change, view change or Escape
  // cancels it mid-flight; when everything is already loaded it reduces to
  // the synchronous path above. A ⌘A landing while a load is in flight is
  // queued for the settled view instead of being silently swallowed — bound
  // to the view identity and selection revision it was pressed in, so a
  // same-view refresh lets it through while a project, search, filter, sort
  // or stack switch (or any selection takeover) invalidates the stale intent.
  const selectAllInFlightRef = useRef(false)
  const pendingSelectAllRef = useRef<{ viewKey: string; revision: number } | null>(null)
  // Ids a live-sync merge settled as gone from the view while a select-all
  // was reading: its answer may predate the merge and must not re-add them.
  const selectAllDroppedRef = useRef<Set<string>>(new Set())
  // Stack and file path of cards kept selected past the loaded window, in the
  // same per-view snapshot a cross-page select-all fills.
  const rememberOffWindowCards = (rows: readonly MosaAsset[]) => {
    if (!rows.length) return
    const viewKey = viewKeyRef.current
    const current = selectAllPagesRef.current
    const snapshot = current && current.viewKey === viewKey
      ? current
      : { viewKey, stackOf: new Map<string, string>(), pathOf: new Map<string, string>() }
    for (const row of rows) {
      if (row.stack?.id && !stackId) snapshot.stackOf.set(row.id, row.stack.id)
      else snapshot.stackOf.delete(row.id)
      if (row.image_path) snapshot.pathOf.set(row.id, row.image_path)
    }
    selectAllPagesRef.current = snapshot
  }
  const selectAllAcrossPages = async (attempt = 0) => {
    if (selectAllInFlightRef.current) return
    if (loading) {
      pendingSelectAllRef.current = { viewKey: viewKeyRef.current, revision: selectionRevisionRef.current }
      return
    }
    // The grid still holds the previous view's cards (the requested list
    // failed to load): there is nothing of the requested view to select.
    if (!cardsLiveNow()) return
    if (!nextCursor) { selectAllLoaded(); return }
    const requestViewKey = viewKeyRef.current
    const startRevision = selectionRevisionRef.current
    const startGeneration = loadGenerationRef.current
    const controller = new AbortController()
    selectAllAbortRef.current = controller
    selectAllInFlightRef.current = true
    selectAllDroppedRef.current = new Set()
    let retry = false
    setToast({ text: tr("正在全选…") })
    try {
      const collected: string[] = []
      const seen = new Set<string>()
      const stackOf = new Map<string, string>()
      const pathOf = new Map<string, string>()
      let cursor: string | undefined
      let total: number | null = null
      const selectionLimit = 50_000
      let morePages = false
      let guard = 0
      // Older runtimes may return ordinary 250-card pages. Retain the
      // existing request guard while using larger pages when supported.
      while (guard < 200 && collected.length < selectionLimit) {
        guard += 1
        const page = await fetchAssetSelectionPage(buildQuery(cursor), {
          cursor, limit: selectionLimit - collected.length,
          includeTotal: !cursor, signal: controller.signal,
        })
        if (controller.signal.aborted || viewKeyRef.current !== requestViewKey
          || selectionRevisionRef.current !== startRevision) return
        for (const item of page.assets) {
          if (!item.id || seen.has(item.id)) continue
          seen.add(item.id)
          collected.push(item.id)
          if (item.stack?.id && !stackId) stackOf.set(item.id, item.stack.id)
          if (item.image_path) pathOf.set(item.id, item.image_path)
        }
        total = page.total ?? total
        setToast({ text: total
          ? fillNamed("正在全选 {count} / {total}…", { count: collected.length, total })
          : fillNamed("正在全选 {count}…", { count: collected.length }) })
        morePages = Boolean(page.nextCursor)
        if (!morePages) break
        cursor = page.nextCursor ?? undefined
      }
      if (controller.signal.aborted || viewKeyRef.current !== requestViewKey
        || selectionRevisionRef.current !== startRevision) return
      // The window was reloaded from scratch meanwhile (the live sync fell
      // back): no merge recorded what left the view, so read again.
      if (loadGenerationRef.current !== startGeneration) { retry = attempt < 2; return }
      const dropped = selectAllDroppedRef.current
      const kept = dropped.size ? collected.filter(id => !dropped.has(id)) : collected
      if (kept.length) {
        selectAllPagesRef.current = { viewKey: requestViewKey, stackOf, pathOf }
        applySelection(kept, replaceSelection(kept, selectionRef.current.selected))
        setToast({ text: morePages
          ? fillNamed("已选择前 {count} 项。已达选择上限。", { count: collected.length })
          : fillNamed("已选择 {count} 项", { count: kept.length }) })
      }
    } catch (error) {
      if (!controller.signal.aborted) notify(errorMessage(error, language))
    } finally {
      if (selectAllAbortRef.current === controller) selectAllAbortRef.current = null
      selectAllInFlightRef.current = false
      selectAllDroppedRef.current = new Set()
      // In finally: the early return above that asks for the retry skips
      // anything after the try statement.
      if (retry) void selectAllAcrossPages(attempt + 1)
    }
  }
  // A ⌘A queued behind an in-flight load fires once the view settles — but
  // only if the settled view is still the one it was pressed in and no
  // selection takeover happened meanwhile. A switched view simply consumes
  // the stale intent: the queue never selects a gallery the user moved away
  // from.
  useEffect(() => {
    const pending = pendingSelectAllRef.current
    if (loading || !pending) return
    pendingSelectAllRef.current = null
    if (pending.viewKey !== viewKeyRef.current
      || selectionRevisionRef.current !== pending.revision) return
    void selectAllAcrossPages()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading])
  // Marquee selection: a drag that starts on the grid background or on an
  // unselected card selects every card (stacks included) whose box hits the rubber
  // band; a press on a highlighted card drags the selection instead (task 155:
  // left mouse only, no modifier needed). Shift-drag starts an additive
  // marquee even on a selected card. Near the grid's top or bottom edge the
  // sweep auto-scrolls, and hits come from the masonry model, so cards the
  // virtualized window has unmounted still join the selection.
  const galleryWindowRef = useRef(galleryWindow)
  galleryWindowRef.current = galleryWindow
  const marqueeRef = useRef<{ pointerId: number } | null>(null)
  const cardIsSelected = (id: string) =>
    Boolean(id) && logicalSelection(selectionRef.current.selectedIds, selectionRef.current.selected).includes(id)
  const onGridPointerDown = (event: React.PointerEvent) => {
    const grid = gridRef.current
    if (!grid || marqueeRef.current || event.button !== 0 || event.pointerType === "touch" || preview || settings || !cardsLiveNow()) return
    const startCard = (event.target as HTMLElement).closest<HTMLElement>(".asset-card")
    if (startCard && !event.shiftKey && cardIsSelected(startCard.dataset.assetId || "")) return
    // A leftover native text selection would keep painting cards blue in DOM
    // order, which has nothing to do with where they sit in the masonry.
    window.getSelection()?.removeAllRanges()
    const gesture = { pointerId: event.pointerId }
    marqueeRef.current = gesture
    const pressX = event.clientX
    const pressY = event.clientY
    // Shift adds to the selection — never to a focus the app picked itself
    // (see implicitFocusRef).
    const { selectedIds: heldIds, selected: heldFocus } = selectionRef.current
    const base = !event.shiftKey ? []
      : !heldIds.length && heldFocus === implicitFocusRef.current ? [] : logicalSelection(heldIds, heldFocus)
    const startId = startCard?.dataset.assetId || ""
    const toContent = (clientX: number, clientY: number) => {
      const bounds = grid.getBoundingClientRect()
      return {
        x: Math.min(Math.max(clientX, bounds.left), bounds.right) - bounds.left + grid.scrollLeft,
        y: Math.min(Math.max(clientY, bounds.top), bounds.bottom) - bounds.top + grid.scrollTop,
      }
    }
    const origin = toContent(pressX, pressY)
    let dragging = false
    let lastX = pressX
    let lastY = pressY
    let timer = 0
    let lastTick = 0
    let candidates: { id: string; box: Box }[] = []
    let candidatesKey: unknown = null
    const refreshCandidates = () => {
      const items = assetsRef.current
      const win = galleryWindowRef.current
      const key = win && win.model.placements.length === items.length ? win.model : items
      if (key === candidatesKey) return
      candidatesKey = key
      const bounds = grid.getBoundingClientRect()
      const domBox = (node: HTMLElement): Box => {
        const r = node.getBoundingClientRect()
        const left = r.left - bounds.left + grid.scrollLeft
        const top = r.top - bounds.top + grid.scrollTop
        return { left, top, right: left + r.width, bottom: top + r.height }
      }
      const mounted = Array.from(grid.querySelectorAll<HTMLElement>(".asset-card:not(.asset-card-virtual-placeholder)"))
      if (key === items) {
        candidates = mounted.filter(node => node.dataset.assetId)
          .map(node => ({ id: node.dataset.assetId!, box: domBox(node) }))
        return
      }
      const model = win!.model
      const styles = getComputedStyle(grid)
      const contentWidth = grid.clientWidth - (Number.parseFloat(styles.paddingLeft) || 0) - (Number.parseFloat(styles.paddingRight) || 0)
      const boxes = masonryCardBoxes(model, (contentWidth - (model.columns - 1) * model.gap) / model.columns)
      // Anchor the model origin on a mounted card so grid padding and the
      // containing block never shift the boxes off the rendered cards.
      let dx = 0
      let dy = 0
      const anchor = mounted.find(node => node.dataset.assetId)
      const anchorIndex = anchor ? items.findIndex(a => a.id === anchor.dataset.assetId) : -1
      if (anchor && anchorIndex >= 0) {
        const box = domBox(anchor)
        dx = box.left - boxes[anchorIndex].left
        dy = box.top - boxes[anchorIndex].top
      }
      candidates = items.flatMap((a, index) => !a.id ? [] : [{
        id: a.id,
        box: { left: boxes[index].left + dx, top: boxes[index].top + dy, right: boxes[index].right + dx, bottom: boxes[index].bottom + dy },
      }])
    }
    const update = () => {
      refreshCandidates()
      const current = toContent(lastX, lastY)
      const rect = boxFromPoints(origin.x, origin.y, current.x, current.y)
      const bounds = grid.getBoundingClientRect()
      const clipX = (x: number) => Math.min(Math.max(bounds.left + x - grid.scrollLeft, bounds.left), bounds.right)
      const clipY = (y: number) => Math.min(Math.max(bounds.top + y - grid.scrollTop, bounds.top), bounds.bottom)
      setMarquee({ x0: clipX(origin.x), y0: clipY(origin.y), x1: clipX(current.x), y1: clipY(current.y) })
      const hits = candidates.filter(entry => boxesIntersect(entry.box, rect)).map(entry => entry.id)
      const ids = marqueeSelection({ base, startId, hits })
      applySelection(ids, replaceSelection(ids, selectionRef.current.selected))
    }
    const autoScroll = () => {
      timer = 0
      if (marqueeRef.current !== gesture) return
      const bounds = grid.getBoundingClientRect()
      const step = marqueeAutoScrollStep(lastY, bounds.top, bounds.bottom)
      if (!step) return
      const now = performance.now()
      const before = grid.scrollTop
      grid.scrollTop += marqueeAutoScrollDelta(step, lastTick ? now - lastTick : MARQUEE_AUTO_SCROLL_TICK_MS)
      lastTick = now
      if (grid.scrollTop !== before) update()
      timer = window.setTimeout(autoScroll, MARQUEE_AUTO_SCROLL_TICK_MS)
    }
    const move = (e: PointerEvent) => {
      if (e.pointerId !== gesture.pointerId || marqueeRef.current !== gesture) return
      if (primaryPressEnded(e)) { up(e); return }
      lastX = e.clientX
      lastY = e.clientY
      if (!dragging) {
        if (Math.hypot(lastX - pressX, lastY - pressY) < MARQUEE_DRAG_THRESHOLD_PX) return
        dragging = true
      }
      e.preventDefault()
      update()
      if (!timer) { lastTick = 0; timer = window.setTimeout(autoScroll, MARQUEE_AUTO_SCROLL_TICK_MS) }
    }
    const up = (e: PointerEvent) => {
      if (e.pointerId !== gesture.pointerId) return
      if (timer) window.clearTimeout(timer)
      timer = 0
      // A sweep that started on a card can end on that same card, and the
      // click the browser then fires must not reselect it (or Shift-range from
      // it). A sweep from the background never clicks a card.
      if (dragging && startCard) suppressCardDragClickRef.current = true
      // 任务 459：学习库视图里点图墙空白处（无位移的空白按下）取消选择，右栏
      // 随之从「详情」切回「手册」；其他视图保持原行为（点空白不清选择）。
      if (!dragging && !startCard && learningLibraryId) applySelection([], "")
      marqueeRef.current = null
      setMarquee(null)
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", up)
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", up)
  }
  // Batch helpers: every action in the context menu applies to the whole
  // selection once more than one card is marked.
  const selectionIds = logicalSelection(selectedIds, selected)
  const selectionSet = new Set(selectionIds)
  const batchIds = selectionIds
  // Root-gallery stack cards in a batch, keyed by their cover asset id. Inside
  // a stack view every card is a plain member. Ids a cross-page select-all
  // picked up beyond the loaded pages resolve through its snapshot.
  const pagesSnapshot = () => {
    const snapshot = selectAllPagesRef.current
    return snapshot && snapshot.viewKey === viewKeyRef.current ? snapshot : null
  }
  const stackOfCard = () => {
    const loaded = new Map(assetsRef.current.map(item => [item.id, item]))
    const stackOf = pagesSnapshot()?.stackOf
    return (id: string): string => {
      if (stackId) return ""
      const item = loaded.get(id)
      return item ? item.stack?.id || "" : stackOf?.get(id) || ""
    }
  }
  const splitSelectionStacks = (ids: string[]) => {
    const plainIds: string[] = []
    const stackIds: string[] = []
    const stackOf = stackOfCard()
    for (const id of ids) {
      const stack = stackOf(id)
      if (stack) { if (!stackIds.includes(stack)) stackIds.push(stack) } else plainIds.push(id)
    }
    return { plainIds, stackIds }
  }
  // File paths for a batch, in selection order with each root-gallery stack
  // card expanded to its members (all pages, stack order), duplicates
  // collapsed. Shared by the system drag-out and the menu's copy actions.
  const batchFilePaths = (ids: string[], { limit = Number.POSITIVE_INFINITY, signal }: { limit?: number; signal?: AbortSignal } = {}) => {
    const loaded = new Map(assetsRef.current.map(item => [item.id, item]))
    const pathOf = pagesSnapshot()?.pathOf
    const stackOf = stackOfCard()
    const units: DragOutUnit[] = ids.map(id => {
      const stack = stackOf(id)
      return stack ? { kind: "stack", stackId: stack } : { kind: "asset", path: loaded.get(id)?.image_path || pathOf?.get(id) || "" }
    })
    return stackFilePaths(units, signal, limit)
  }
  const stackFilePaths = (units: DragOutUnit[], signal?: AbortSignal, limit = Number.POSITIVE_INFINITY) =>
    collectDragOutPaths(units, id => listStackMemberPaths(project, id, signal).then(members => stackMemberPaths(members)), { limit })
  // Group assignment for a batch: plain cards in one request, each stack card
  // through the stack's own endpoint (all members follow). The outcome counts
  // one per stack, like a plain card.
  const assignBatchToGroup = async (targetProject: string, ids: string[], name: string) => {
    const { plainIds, stackIds } = splitSelectionStacks(ids)
    const assignStacks = async () => {
      let failed = 0
      let firstError = ""
      for (const id of stackIds) {
        try { await assignStackToGroup(targetProject, id, name) } catch (error) { failed += 1; firstError ||= errorMessage(error, language) }
      }
      return { succeeded: stackIds.length - failed, failed, firstError }
    }
    const [plain, stacks] = await Promise.all([
      plainIds.length ? setAssetsGroup(targetProject, plainIds, name) : Promise.resolve({ succeeded: 0, failed: 0, firstError: "" }),
      assignStacks(),
    ])
    return {
      succeeded: plain.succeeded + stacks.succeeded,
      failed: plain.failed + stacks.failed,
      firstError: plain.firstError || stacks.firstError,
      stackCount: stackIds.length,
    }
  }
  const clearSelectionAndReload = () => { clearSelection(); refreshNavigation() }
  // ─── Card dragging (task 146): press a card and move ≥8px to drag. Drop on
  // ─── another card to build/join a stack (6s undo), on a sidebar group row /
  // ─── 待整理 to regroup, leave the window to hand off to the system drag, or
  // ─── reorder inside an unfiltered stack view. All mutable gesture state
  // ─── lives in refs; the highlight states only update when the target
  // ─── actually changes, so a moving pointer never re-renders the gallery.
  const cardDragRef = useRef<CardDragGesture | null>(null)
  const cardDragMutationRef = useRef(false)
  const suppressCardDragClickRef = useRef(false)
  const ghostRef = useRef<HTMLDivElement | null>(null)
  const dropRef = useRef<CardDropTarget | null>(null)
  const sideDropRef = useRef<CardSideTarget | null>(null)
  const cardDragMoveRef = useRef<(event: PointerEvent) => void>(() => {})
  const cardDragUpRef = useRef<(event: PointerEvent) => void>(() => {})
  const cardDragCancelRef = useRef<(drag: CardDragGesture) => void>(() => {})
  const cardDragFinishRef = useRef<(drop: CardDropTarget | null, side: CardSideTarget | null, gesture: CardDragFinish) => void>(() => {})
  const [cardDropTarget, setCardDropTarget] = useState<CardDropTarget | null>(null)
  const [cardDropSide, setCardDropSide] = useState<CardSideTarget | null>(null)
  const [cardDragGhost, setCardDragGhost] = useState<{ src: string; count: number } | null>(null)
  const setCardDrop = (next: CardDropTarget | null) => {
    const prev = dropRef.current
    if (prev?.cardId === next?.cardId && prev?.placement === next?.placement && prev?.mode === next?.mode) return
    dropRef.current = next
    setCardDropTarget(next)
  }
  const setSideDrop = (next: CardSideTarget | null) => {
    if (JSON.stringify(sideDropRef.current) === JSON.stringify(next)) return
    sideDropRef.current = next
    setCardDropSide(next)
  }
  const cancelCardDrag = (drag: CardDragGesture) => {
    if (drag.frame !== null) { cancelAnimationFrame(drag.frame); drag.frame = null }
    drag.membersAbort?.abort()
    cardDragRef.current = null
    setCardDrop(null)
    setSideDrop(null)
    setCardDragGhost(null)
    document.body.classList.remove("gp-card-dragging")
  }
  const clearCardDragVisuals = () => {
    setCardDrop(null)
    setSideDrop(null)
    document.body.classList.remove("gp-card-dragging")
  }
  const onCardDragPointerDown = (a: MosaAsset, event: React.PointerEvent<HTMLButtonElement>) => {
    if (cardDragMutationRef.current || active === "回收站" || preview || settings) return
    if (event.button !== 0 || event.pointerType === "touch" || event.shiftKey) return
    const pressedId = a.id
    if (!pressedId) return
    // Only a highlighted card drags (task 155): a press on an unselected card
    // is a marquee, owned by onGridPointerDown.
    if (!cardIsSelected(pressedId)) return
    const insideStack = Boolean(stackId)
    // The whole selection drags in the root gallery and inside a stack alike
    // (task 308): in the root each stack card stands for its whole stack
    // (never just its cover), inside a stack the selected members drag out and
    // reorder as one block. A single (or implicit) selection still drags that
    // one card alone — dragIdsForCard returns [pressedId] for it, and a press
    // on an unselected card never reaches here (task 155).
    const dragIds = dragIdsForCard(new Set(selectionIds), pressedId)
    const stackOf = stackOfCard()
    const stackIds = insideStack ? [] : [...new Set(dragIds.map(stackOf).filter(Boolean))]
    const nativeController = createNativeDragController({
      api: desktopAPI(),
      onError: () => notify("无法将素材拖到其他应用"),
    })
    let pathsOverLimit = false
    // A plain card's file is already known: hand it to the controller now. A
    // stack card stands for its members, whose paths cost a read of the whole
    // stack; that read starts only once the press turns into a drag
    // (startMemberPrefetch), so a click, a double-click into the stack or a
    // press that never moves asks for nothing.
    if (nativeController.supported() && !stackIds.length) {
      // Paths in selection order; cards a cross-page select-all fetched but
      // the grid has not loaded come from its snapshot.
      const loaded = new Map(assetsRef.current.map(item => [item.id, item]))
      const pathOf = pagesSnapshot()?.pathOf
      const pathOfCard = (id: string) => loaded.get(id)?.image_path || pathOf?.get(id) || ""
      const paths = nativeDragPaths(dragIds.map(id => ({ id, image_path: pathOfCard(id) })), dragIds)
      if (paths.length > NATIVE_DRAG_MAX_FILES) { paths.length = NATIVE_DRAG_MAX_FILES; pathsOverLimit = true }
      nativeController.begin(dragIds, paths)
    }
    cardDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY,
      lastX: event.clientX, lastY: event.clientY,
      pressedId, dragIds, stackIds, insideStack,
      dragging: false, awaitingPaths: false, frame: null, pathsOverLimit,
      nativeController, membersAbort: null, membersPromise: null,
    }
    // Keep the gesture alive while the pointer leaves the window — that is the
    // moment the system drag takes over, and it needs the moves to detect it.
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* window listeners keep the gesture alive */ }
  }
  // The member paths of the dragged stacks (all pages, stack order,
  // deduplicated), read once the press has become a drag so that leaving the
  // window waits on the network no longer than it must. The gesture is
  // abandoned silently if the button is released while the read is running.
  // Started from the first move past the drag threshold, not from the press:
  // a click or a double-click on a stack card is a press too, and the read
  // holds the local service (and so the first screen of the stack the click
  // opens) for as long as it runs.
  const startMemberPrefetch = (drag: CardDragGesture) => {
    if (drag.membersPromise || !drag.stackIds.length || !drag.nativeController.supported()) return
    const abort = new AbortController()
    drag.membersAbort = abort
    drag.membersPromise = batchFilePaths(drag.dragIds, { limit: NATIVE_DRAG_MAX_FILES, signal: abort.signal })
    drag.membersPromise.catch(() => {})
  }
  const handOffToNativeDrag = (drag: CardDragGesture, event: PointerEvent): boolean => {
    const controller = drag.nativeController
    if (drag.awaitingPaths) return true
    if (!controller.supported() || !pointOutsideWindow(event, window)) return false
    if (!drag.stackIds.length) {
      if (!controller.startIfOutside(event, window)) return false
      if (drag.pathsOverLimit) notify(fillNamed("已拖出前 {limit} 个素材，已达单次上限", { limit: NATIVE_DRAG_MAX_FILES }))
      cancelCardDrag(drag)
      suppressCardDragClickRef.current = true
      return true
    }
    // Hand-off with stacks: wait for the member paths (prefetch started on
    // press); a release during the wait aborts the fetch and the gesture
    // quietly.
    drag.awaitingPaths = true
    clearCardDragVisuals()
    startMemberPrefetch(drag)
    drag.membersPromise?.then(({ paths, overLimit }) => {
      if (cardDragRef.current !== drag) return
      if (!paths.length || !controller.begin(drag.dragIds, paths) || !controller.startIfOutside(event, window)) {
        notify("无法将素材拖到其他应用")
      } else if (overLimit) {
        notify(fillNamed("已拖出前 {limit} 个素材，已达单次上限", { limit: NATIVE_DRAG_MAX_FILES }))
      }
      cancelCardDrag(drag)
      suppressCardDragClickRef.current = true
    }).catch(() => {
      if (cardDragRef.current !== drag) return
      notify("无法将素材拖到其他应用")
      cancelCardDrag(drag)
      suppressCardDragClickRef.current = true
    })
    return true
  }
  // A2: a drag inside a stack is a relative move ("these members go just
  // before / after that one"), resolved against the server's current order in
  // one transaction. It names only the dragged members and the anchor, so
  // the live sync need not be idle and later pages need not be loaded — but
  // every dragged member must be (checked per gesture). Only the stack's own
  // order can be edited (no name sort), and only on the unfiltered list: a
  // search, a type, a filtering scope (favorites, 待整理), a source, a
  // learning library or a group may each show just part of the stack.
  const stackReorderAllowed = () => {
    if (!stackId || gallerySort !== "manual") return false
    if (debouncedQuery || query.trim() || assetType !== "all") return false
    if (scope !== "all" || source || learningLibraryId) return false
    // A group filter may show only part of the stack (members can sit in
    // different groups): reordering a subset would rewrite the whole order
    // around members the user cannot see. Two counts read at different times
    // cannot prove the view complete, so a group view never reorders.
    if (group) return false
    return cardsLiveNow()
  }
  const flushCardDragMove = (drag: CardDragGesture) => {
    if (!drag.dragging || drag.awaitingPaths || cardDragRef.current !== drag) return
    const x = drag.lastX
    const y = drag.lastY
    if (ghostRef.current) ghostRef.current.style.transform = `translate3d(${x + 14}px, ${y + 14}px, 0)`
    // Sidebar targets win over gallery cards. Inside a stack the sidebar does
    // not accept drops at all (same as the legacy gallery).
    const side = drag.insideStack ? null : sideDropTargetAt(x, y)
    if (side) {
      setSideDrop(side)
      setCardDrop(null)
      return
    }
    setSideDrop(null)
    const card = cardElementAt(x, y)
    if (!card) { setCardDrop(null); return }
    const cardId = card.getAttribute("data-asset-id") || ""
    if (!cardId) { setCardDrop(null); return }
    // A drag carrying stacks merges into the card under it (task 196), but
    // never into one of its own cards.
    if (drag.stackIds.length && drag.dragIds.includes(cardId)) { setCardDrop(null); return }
    if (drag.insideStack) {
      // Reorder insertion line; no line while over the dragged cards. With a
      // search term or an incomplete view the drag only serves the hand-off.
      if (!stackReorderAllowed() || drag.dragIds.includes(cardId)) { setCardDrop(null); return }
      // A reorder moves only members this window shows: with any dragged
      // member not loaded the line never appears, and the user is told why
      // the first time a card is under the pointer.
      const loadedIds = new Set(assetsRef.current.map(item => item.id))
      if (drag.dragIds.some(id => !loadedIds.has(id))) {
        setCardDrop(null)
        if (!drag.reorderBlockedNoted) {
          drag.reorderBlockedNoted = true
          notify(errorMessage({ code: "STACK_MOVE_UNLOADED" }, language))
        }
        return
      }
      const rect = card.getBoundingClientRect()
      const placement: "before" | "after" = x < rect.left + rect.width / 2 ? "before" : "after"
      setCardDrop({ cardId, placement, mode: "reorder" })
      return
    }
    setCardDrop({ cardId, placement: "before", mode: "stack-target" })
  }
  cardDragMoveRef.current = (event: PointerEvent) => {
    const drag = cardDragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    if (primaryPressEnded(event)) { cancelCardDrag(drag); return }
    drag.lastX = event.clientX
    drag.lastY = event.clientY
    if (!drag.dragging) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < CARD_DRAG_THRESHOLD_PX) return
      drag.dragging = true
      startMemberPrefetch(drag)
      document.body.classList.add("gp-card-dragging")
      const pressed = assetsRef.current.find(item => item.id === drag.pressedId)
      setCardDragGhost({
        src: pressed?.thumbnail_url || "",
        count: dragGhostCount({ assetIds: drag.dragIds }),
      })
    }
    if (handOffToNativeDrag(drag, event)) return
    event.preventDefault()
    if (drag.frame === null) drag.frame = requestAnimationFrame(() => { drag.frame = null; flushCardDragMove(drag) })
  }
  cardDragCancelRef.current = cancelCardDrag
  cardDragUpRef.current = (event: PointerEvent) => {
    const drag = cardDragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    // A fast release can land before the coalesced frame runs: resolve the
    // latest pointer position synchronously so the drop target is never lost.
    if (drag.frame !== null) { cancelAnimationFrame(drag.frame); drag.frame = null }
    flushCardDragMove(drag)
    const completed = drag.dragging && !drag.awaitingPaths
    const drop = dropRef.current
    const side = sideDropRef.current
    const gesture: CardDragFinish = { dragIds: [...drag.dragIds], pressedId: drag.pressedId, stackIds: [...drag.stackIds], insideStack: drag.insideStack }
    cancelCardDrag(drag)
    if (!completed) return
    suppressCardDragClickRef.current = true
    cardDragFinishRef.current(drop, side, gesture)
  }
  useEffect(() => {
    const move = (event: PointerEvent) => cardDragMoveRef.current(event)
    const up = (event: PointerEvent) => cardDragUpRef.current(event)
    const cancel = (event: PointerEvent) => {
      const drag = cardDragRef.current
      if (drag && event.pointerId === drag.pointerId) cardDragCancelRef.current(drag)
    }
    const blur = () => {
      const drag = cardDragRef.current
      if (drag) cardDragCancelRef.current(drag)
    }
    const click = (event: MouseEvent) => {
      // The browser fires a synthetic click after pointerup; a finished drag
      // must not turn it into "select the pressed card".
      if (!suppressCardDragClickRef.current) return
      suppressCardDragClickRef.current = false
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    // A hand-off to the system drag never gets its pointerup or click back,
    // so a pending suppression must not outlive the gesture: the next real
    // press starts fresh and its click goes through.
    const press = () => { suppressCardDragClickRef.current = false }
    window.addEventListener("pointerdown", press, true)
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    window.addEventListener("pointercancel", cancel)
    window.addEventListener("blur", blur)
    window.addEventListener("click", click, true)
    return () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      window.removeEventListener("pointercancel", cancel)
      window.removeEventListener("blur", blur)
      window.removeEventListener("click", click, true)
      window.removeEventListener("pointerdown", press, true)
    }
  }, [])
  const runStackUndo = async (undo: StackUndoPlan | null) => {
    if (!undo) return
    try {
      if (undo.kind === "dissolve-stack") await dissolveStack(undo.project, undo.stackId)
      else if (undo.kind === "remove-from-stack") await removeAssetsFromStack(undo.project, undo.stackId, undo.assetIds)
      else if (undo.kind === "stack-drop") {
        await runStackDropUndo(undo.plan, {
          moveAssetsToStack,
          createStack,
          renameStack,
          reorderStack,
          listStackMemberIds,
          dissolveStack,
        })
      } else {
        // Unmerge: loosen everything the merge moved, then rebuild each
        // dragged stack with its old order, cover (first member) and name.
        if (undo.createdStackId) await dissolveStack(undo.project, undo.createdStackId)
        else if (undo.movedIds.length) {
          const loosened = await moveAssetsToStack(undo.project, undo.movedIds, null)
          if (loosened.failed) throw new Error(loosened.firstError || "undo failed")
        }
        for (const source of undo.sources) {
          if (source.memberIds.length < 2) continue
          const rebuilt = await createStack(undo.project, source.memberIds, source.memberIds[0])
          if (source.name && rebuilt.name !== source.name) await renameStack(undo.project, rebuilt.id, source.name)
        }
      }
      notify("已撤销")
      refreshCurrentView()
    } catch {
      // 任务 359（TOAST-26b）：撤销失败显示固定句，不再透出服务器原文。
      notify("无法撤销")
      refreshCurrentView()
    }
  }
  const runSideDrop = async (side: CardSideTarget, gesture: CardDragFinish) => {
    // 任务 459：拖到侧栏学习库行 = 加入（不挪动原分组和堆叠）；拖的是堆叠就
    // 整叠加入。计数提示条与右键「加入学习库」共用一个拼句。
    if (side.kind === "learning-library") {
      cardDragMutationRef.current = true
      try {
        const libraryName = (navigation?.learningLibraries || []).find(entry => entry.id === side.id)?.name || ""
        const outcome = await addAssetsToLearningLibrary(project, side.id, {
          assetIds: gesture.dragIds,
          stackIds: gesture.stackIds,
        })
        notify(learningLibraryAddedMessage(outcome, libraryName))
        scheduleSync()
      } catch (error) { notify(learningLibraryFailureText("无法加入学习库", error)) }
      finally { cardDragMutationRef.current = false }
      return
    }
    const groupName = side.kind === "group" ? side.name : ""
    cardDragMutationRef.current = true
    try {
      if (gesture.dragIds.length === 1 && gesture.stackIds.length === 1) {
        await assignStackToGroup(project, gesture.stackIds[0], groupName)
        notify(groupName ? fillNamed("已将堆叠移到「{group}」", { group: groupName }) : "已将堆叠移出分组")
      } else if (gesture.stackIds.length) {
        // A selection with stacks: every stack moves whole, plain cards as
        // themselves; the count is one per card, like the menu's batch.
        const outcome = await assignBatchToGroup(project, gesture.dragIds, groupName)
        if (!outcome.succeeded) { notify(groupName ? fillNamed("无法将素材移到「{group}」", { group: groupName }) : "无法将素材移出分组"); return }
        notify(outcome.failed
          ? (groupName
              ? (outcome.succeeded === 1
                  ? fillNamed("已将 1 项移到「{group}」，{failed} 项无法移动", { group: groupName, failed: outcome.failed })
                  : fillNamed("已将 {count} 项移到「{group}」，{failed} 项无法移动", { count: outcome.succeeded, group: groupName, failed: outcome.failed }))
              : (outcome.succeeded === 1
                  ? fillNamed("已将 1 项移出分组，{failed} 项无法移出", { failed: outcome.failed })
                  : fillNamed("已将 {count} 项移出分组，{failed} 项无法移出", { count: outcome.succeeded, failed: outcome.failed })))
          : groupName
            ? (outcome.succeeded === 1
                ? fillNamed("已将 1 项移到「{group}」", { group: groupName })
                : fillNamed("已将 {count} 项移到「{group}」", { count: outcome.succeeded, group: groupName }))
            : (outcome.succeeded === 1
                ? "已将 1 项移出分组"
                : fillNamed("已将 {count} 项移出分组", { count: outcome.succeeded })))
      } else {
        const outcome = await setAssetsGroup(project, gesture.dragIds, groupName)
        if (!outcome.succeeded) { notify(groupName ? fillNamed("无法将素材移到「{group}」", { group: groupName }) : "无法将素材移出分组"); return }
        notify(groupName
          ? (outcome.succeeded === 1
              ? fillNamed("已将 1 个素材移到「{group}」", { group: groupName })
              : fillNamed("已将 {count} 个素材移到「{group}」", { count: outcome.succeeded, group: groupName }))
          : (outcome.succeeded === 1
              ? "已将 1 个素材移出分组"
              : fillNamed("已将 {count} 个素材移出分组", { count: outcome.succeeded })))
      }
      applySelection([], "")
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)) }
    finally { cardDragMutationRef.current = false }
  }
  // Task 196: a drag carrying stacks merges. Onto a stack card, every
  // dragged stack's members (each in its own order) and the plain cards join
  // after the target's own members; the target keeps its name and cover.
  // Onto a plain card, they all form a new stack with that card as cover.
  // The server dissolves a stack once it is moved empty.
  const runStackMergeDrop = async (drop: CardDropTarget, gesture: CardDragFinish) => {
    if (!drop.cardId || gesture.dragIds.includes(drop.cardId)) return
    const targetAsset = assetsRef.current.find(item => item.id === drop.cardId)
    if (!targetAsset) return
    const originProject = targetAsset.project_id || project
    const stackOfCard = new Map<string, { id: string; name: string }>()
    for (const item of assetsRef.current) {
      if (item.stack?.id && gesture.dragIds.includes(item.id)) stackOfCard.set(item.id, { id: item.stack.id, name: item.stack.name || "" })
    }
    cardDragMutationRef.current = true
    try {
      const stackIds = [...new Set([...stackOfCard.values()].map(stack => stack.id))]
      const membersOf = new Map(await Promise.all(stackIds.map(async id => [id, await listStackMemberIds(originProject, id)] as const)))
      const { movedIds, sources } = planStackMerge(gesture.dragIds, stackOfCard, membersOf)
      const targetStack = targetAsset.stack?.id ? targetAsset.stack : null
      if (targetStack) {
        const outcome = await moveAssetsToStack(originProject, movedIds, targetStack.id)
        if (!outcome.succeeded) { notify("无法合并堆叠"); return }
        const moved = movedIds.filter(id => !outcome.failedIds.includes(id))
        const undo: StackUndoPlan = { kind: "unmerge", project: originProject, movedIds: moved, sources }
        notifyWithAction(outcome.failed
          ? fillNamed("已将 {count} 个素材合并到堆叠，{failed} 个无法合并", { count: outcome.succeeded, failed: outcome.failed })
          : targetStack.name
            ? fillNamed("已将 {count} 个素材合并到堆叠「{name}」", { name: targetStack.name, count: moved.length })
            : fillNamed("已将 {count} 个素材合并到堆叠", { count: moved.length }), {
          label: tr("撤销"),
          run: () => { void runStackUndo(undo) },
        })
      } else {
        // A new stack only takes loose assets: free the dragged stacks' members
        // first (their stacks dissolve), then stack everything on the target.
        const sourceIds = sources.flatMap(source => source.memberIds)
        const loosened = await moveAssetsToStack(originProject, sourceIds, null)
        if (loosened.failed) {
          notify("无法合并堆叠")
          scheduleSync()
          return
        }
        const ids = [drop.cardId, ...movedIds]
        const stack = await createStack(originProject, ids, drop.cardId)
        const undo: StackUndoPlan = { kind: "unmerge", project: originProject, movedIds: [], sources, createdStackId: stack.id }
        notifyWithAction(ids.length === 1 ? tr("已堆叠 1 个素材") : fillNamed("已堆叠 {count} 个素材", { count: ids.length }), {
          label: tr("撤销"),
          run: () => { void runStackUndo(undo) },
        })
      }
      applySelection([], "")
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)); scheduleSync() }
    finally { cardDragMutationRef.current = false }
  }
  const runRootStackDrop = async (drop: CardDropTarget, gesture: CardDragFinish) => {
    if (gesture.stackIds.length) { void runStackMergeDrop(drop, gesture); return }
    if (!drop.cardId || gesture.dragIds.includes(drop.cardId)) return
    // Dropping a multi-selection back onto one of its own members is a common
    // tiny mouse-jitter path — treat it as a no-op instead of surprising the
    // user with a new stack.
    const targetAsset = assetsRef.current.find(item => item.id === drop.cardId)
    if (!targetAsset) return
    // The undo closes over the project the drop ran in, even if the user has
    // switched away by the time the button is pressed.
    const originProject = targetAsset.project_id || project
    cardDragMutationRef.current = true
    try {
      const result = await dropAssetsOnCard(originProject, gesture.dragIds, drop.cardId)
      if (result.mode === "noop" || !result.movedAssetIds.length) {
        notify("素材已在此堆叠中")
      } else {
        const movedCount = result.movedAssetIds.length
        let message = ""
        if (result.mode === "joined") {
          const hasFromOtherStack = result.sources.some(s => s.movedAssetIds.length > 0)
          if (hasFromOtherStack) {
            message = result.stack?.name
              ? fillNamed("已将 {count} 个素材移到堆叠「{name}」", { count: movedCount, name: result.stack.name })
              : fillNamed("已将 {count} 个素材移到堆叠", { count: movedCount })
          } else {
            message = fillNamed("已将 {count} 个素材移到堆叠", { count: movedCount })
          }
        } else {
          const totalCount = result.stack?.count ?? (movedCount + 1)
          message = totalCount === 1 ? tr("已堆叠 1 个素材") : fillNamed("已堆叠 {count} 个素材", { count: totalCount })
        }
        const plan = planStackDropUndo(originProject, result)
        if (plan) {
          const undo: StackUndoPlan = { kind: "stack-drop", plan }
          notifyWithAction(message, {
            label: tr("撤销"),
            run: () => { void runStackUndo(undo) },
          })
        } else {
          notify(message)
        }
      }
      applySelection([], "")
      scheduleSync()
    } catch (error) {
      notify(errorMessage(error, language))
      scheduleSync()
    } finally {
      cardDragMutationRef.current = false
    }
  }
  const runReorderDrop = async (drop: CardDropTarget, gesture: { dragIds: string[] }) => {
    if (!drop.cardId || gesture.dragIds.includes(drop.cardId) || !stackReorderAllowed()) return
    // Nothing visible would move (and no dragged member is off the loaded
    // pages): skip the request.
    const currentIds = assetsRef.current.map(item => item.id)
    const loaded = new Set(currentIds)
    // Only loaded members reorder (the drop line never shows otherwise; this
    // covers a member that left the window during the gesture).
    if (gesture.dragIds.some(id => !loaded.has(id))) {
      notify(errorMessage({ code: "STACK_MOVE_UNLOADED" }, language))
      return
    }
    if (gesture.dragIds.length > STACK_MOVE_MAX_IDS) {
      notify(errorMessage({ code: "STACK_MOVE_TOO_LARGE" }, language))
      return
    }
    const nextIds = moveBlockRelative(currentIds, gesture.dragIds, drop.cardId, drop.placement)
    if (nextIds.every((id, i) => id === currentIds[i])) return
    cardDragMutationRef.current = true
    const view = viewKeyRef.current
    const generation = loadGenerationRef.current
    const cursorAtRequest = nextCursorRef.current
    try {
      const moved = await moveStackMembers(project, stackId, gesture.dragIds, drop.cardId, drop.placement, cursorAtRequest)
      // Local echo of the server's answer, through the same order keys the
      // live sync merges. The answer describes the loaded window as it was
      // at the request (its page cursor): it applies only while that window
      // is still on screen unchanged — same view, same load, no page added
      // since — and only while the sync has not merged this revision (or a
      // later one) itself. Otherwise the live sync settles it.
      const baseline = librarySyncRef.current?.getBaseline() ?? null
      if (view === viewKeyRef.current && generation === loadGenerationRef.current
        && nextCursorRef.current === cursorAtRequest && cardsLiveNow()
        && (baseline == null || baseline < moved.revision)) {
        // The picture the open viewer shows stays in the list (the sync pins
        // it there) even when its new place lies past the loaded window.
        const viewer = syncViewProviderRef.current?.()
        const viewedId = viewer?.viewerOpen ? viewer.viewedId : ""
        const pastIds = viewedId ? moved.afterCursorIds.filter(id => id !== viewedId) : moved.afterCursorIds
        const echoed = applyStackPositions(assetsRef.current, moved.positions, pastIds)
        if (echoed) {
          assetsRef.current = echoed
          setAssets(echoed)
        }
        if (moved.nextCursor) {
          nextCursorRef.current = moved.nextCursor
          setNextCursor(moved.nextCursor)
        }
      }
      scheduleSync()
    } catch (error) {
      // The dragged members or the anchor left the stack meanwhile; nothing
      // was written. The live sync brings the list up to date.
      if ((error as { code?: string })?.code === "STACK_MOVE_STALE") {
        notify("堆叠内容已变化，请重新拖动。")
      } else notify(errorMessage(error, language))
      scheduleSync()
    } finally { cardDragMutationRef.current = false }
  }
  cardDragFinishRef.current = (drop, side, gesture) => {
    if (side) { void runSideDrop(side, gesture); return }
    if (!drop) return
    if (gesture.insideStack) void runReorderDrop(drop, gesture)
    else void runRootStackDrop(drop, gesture)
  }
  const cardDropClassFor = (id: string) => {
    const drop = cardDropTarget
    if (drop?.cardId !== id) return ""
    if (drop.mode === "reorder") {
      return drop.placement === "before" ? "stack-reorder-target stack-reorder-before" : "stack-reorder-target stack-reorder-after"
    }
    return "card-drop-target"
  }
  // ⌘F / Ctrl+F, "/" and the desktop menu's Find all land here. The viewer
  // hides the toolbar, so Find from the viewer closes it first.
  const searchInputRef = useRef<HTMLInputElement>(null)
  const focusSearchRef = useRef<() => void>(() => {})
  focusSearchRef.current = () => {
    if (settings || pinterestActive || announcementAlertRef.current) return
    if (preview) setPreview(false)
    window.setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, preview ? 50 : 0)
  }
  useEffect(() => {
    desktopAPI()?.onMenuSearch?.(() => focusSearchRef.current())
    desktopAPI()?.onMenuSelectAll?.(() => menuSelectAllRef.current())
  }, [])
  // The desktop menu's 全选 (task 384): without the role it can no longer
  // outrun the page's own keydown, so both paths converge here. A text field
  // keeps select-all for itself; the idle gallery runs the cross-page
  // select-all unless a keydown ⌘A handled the same press within 500ms.
  const keySelectAllAtRef = useRef(0)
  const menuSelectAllRef = useRef<() => void>(() => {})
  menuSelectAllRef.current = () => {
    const target = menuSelectAllTarget({
      activeIsEditable: isEditableTarget(document.activeElement),
      // The Pinterest view hides the gallery; its keydown ⌘A returns early
      // without preventDefault, so this menu path must refuse it too.
      galleryIdle: !preview && !settings && !menu && !deleting && !renameNoticeOpen && !schemaNoticeOpen && !authorizationActive && !pinterestActive && !canvasOpen && !announcementAlertOpen,
      msSinceKeySelectAll: keySelectAllAtRef.current ? Date.now() - keySelectAllAtRef.current : null,
    })
    if (target === "text") document.execCommand("selectAll")
    else if (target === "gallery") void selectAllAcrossPages(0)
  }
  useEffect(() => {
    // Task 384: the small dialogs join the overlay set for copy/cut and
    // back/forward (the older galleryIdle list below never knew them). The
    // viewer does not count: copying the image being viewed and back-closing
    // the viewer stay live.
    const overlaysUp = Boolean(menu || deleting || renameNoticeOpen || schemaNoticeOpen || authorizationActive || settings
      || announcementAlertRef.current
      || groupRename || stackRename || groupMerge || groupCreateWithSelection || groupDeleteConfirm || groupStats
      || learningLibraryCreate || learningLibraryRename || learningLibraryDeleteConfirm
      || stackDissolveConfirm || stackTrashConfirm || emptyTrashConfirm || permanentDeleteIds)
    // Back inside Pinterest (⌘[ / Alt+← / mouse side button) mirrors the
    // toolbar ‹ there: viewer → Pin grid → board list; at the board list it
    // falls through to the app history, exactly like that button.
    const pinterestBack = () => {
      const chrome = pinterestChromeRef.current
      if (chrome.viewing || chrome.boardName !== null) pinterestViewRef.current?.back()
      else navigateHistoryRef.current(-1)
    }
    const copyPinterestSelection = (event: Event) => {
      const { pin, viewing } = pinterestChromeRef.current
      if (viewing || !pin || window.getSelection()?.toString()) return
      if (!canCopyPinterestImage(pin, typeof desktopAPI()?.writeClipboardRemoteImage === "function")) return
      event.preventDefault()
      // Suppress the native copy event too when the shortcut is held down.
      if ("repeat" in event && event.repeat) return
      runPinterestPinMenuAction(pin, "pinterest-copy-image")
    }
    const key = (e: KeyboardEvent) => {
      if (canvasOpen) return
      // A remote announcement alert owns the keyboard: Esc does not close it
      // (only its buttons do), and no gallery shortcut may act behind it.
      if (announcementAlertRef.current) return
      // Composition input (an input method choosing text) owns Enter and Space.
      if (e.isComposing && (e.key === "Enter" || e.key === " ")) return
      if (e.key === "Escape") {
        // A live card drag consumes Escape on its own: cancel the gesture,
        // leave selection and dialogs alone.
        if (cardDragRef.current) {
          // The release after a cancelled drag must not select the pressed card.
          if (cardDragRef.current.dragging) suppressCardDragClickRef.current = true
          cancelCardDrag(cardDragRef.current)
          return
        }
        selectAllAbortRef.current?.abort()
        pendingSelectAllRef.current = null
        // A card menu that has been requested but is not open yet is withdrawn.
        menuRequestRef.current += 1
        // Task 384 (审查低-14): the group/stack dialogs join this chain, each
        // Escape equal to clicking 取消. The authorization dialog sits at
        // layer 110, above every overlay here, so its Escape comes first
        // (DESIGN.md hierarchy); the 填写框 (105) follow, then the 确认框 (45).
        // Task 385: the queue may hold pairing and deletion requests — Escape
        // denies exactly the head, whichever kind it is. Read the queue ref,
        // not this closure's authorizationActive: the dialog is painted at
        // commit, but this listener is only re-armed by the passive effect
        // after it, so an Escape landing in between saw the stale "no
        // dialog" and was swallowed (CI run 43613554996, slow macOS runner).
        if (authorizationQueueRef.current.length > 0) {
          const head = authorizationQueueRef.current[0]
          if (head?.kind === "delete") liveDecideRef.current(head.row.id, "deny")
          else pairDecideRef.current(head?.row.id || "", "deny")
        }
        else if (groupRename) setGroupRename(null)
        else if (stackRename) setStackRename(null)
        else if (groupCreateWithSelection) setGroupCreateWithSelection(null)
        else if (groupMerge) setGroupMerge(null)
        else if (groupDeleteConfirm) setGroupDeleteConfirm(null)
        else if (groupStats) setGroupStats(null)
        // 任务 459：学习库的三个小框加入同一条 Esc 链，每个 Esc 等于点「取消」。
        else if (learningLibraryRename) setLearningLibraryRename(null)
        else if (learningLibraryCreate) setLearningLibraryCreate(null)
        else if (learningLibraryDeleteConfirm) setLearningLibraryDeleteConfirm(null)
        // The two notices open on their own (startup check, live post-upgrade
        // verdict), not from a key or click, so like the authorization queue
        // they read the render-time refs: an Escape between the notice's
        // paint and this listener's re-arm saw the stale closure and was
        // swallowed (task 428, CI run 43628176321, Windows runner).
        else if (renameNoticeRef.current) dismissRenameNotice()
        else if (schemaNoticeRef.current) dismissSchemaUpgradeNotice()
        else if (deleting) setDeleting(false)
        else if (stackDissolveConfirm) setStackDissolveConfirm(null)
        else if (stackTrashConfirm) setStackTrashConfirm(null)
        else if (permanentDeleteIds) setPermanentDeleteIds(null)
        else if (emptyTrashConfirm) setEmptyTrashConfirm(false)
        else if (menu) setMenu(null)
        // Fullscreen sits above the viewer in the chain: Esc first leaves the
        // in-app fullscreen, and only a second Esc closes the viewer itself.
        else if (viewerFullscreen) setViewerFullscreen(false)
        else if (settings) setSettings(false)
        else if (preview) setPreview(false)
        else if (pinterestActive) {
          if (pinterestChromeRef.current.viewing) pinterestViewRef.current?.back()
          return
        }
        // A user selection clears first. Inside a stack without one, Esc
        // leaves the stack — a plain goTo, so 后退 can come back to it. Only
        // the app's implicit focus falls through to being cleared.
        else if (selectedIds.length || (selected && selected !== implicitFocusRef.current)) applySelection([], "")
        else if (stackId && !isEditableTarget(e.target)) goTo({ stackId: "", stackName: "" })
        else applySelection([], "")
      }
      // Find works from inside a text field too (the desktop menu's Find is
      // the same key and arrives through onMenuSearch instead).
      if (isFocusSearchKey(e, {
        viewIsLibrary: !preview && !settings && !pinterestActive,
        hasBlockingOverlay: Boolean(menu || deleting || renameNoticeOpen || schemaNoticeOpen || authorizationActive),
        targetIsTextEntry: isEditableTarget(e.target),
        platform: isMacPlatform() ? "mac" : "other",
      })) {
        e.preventDefault()
        focusSearchRef.current()
        return
      }
      // Text surfaces own select-all, delete, cut and paste: Backspace in the
      // prompt editor, ⌘A in the search field and typing anywhere must never
      // trigger a gallery shortcut.
      if (isEditableTarget(e.target)) return
      const plainKey = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
      const copyKey = isMacPlatform() ? Boolean(e.metaKey) && !e.ctrlKey : Boolean(e.ctrlKey) && !e.metaKey
      // Keep back and Pin actions separate from the hidden gallery.
      if (pinterestActive) {
        if (overlaysUp) return
        if (resolveNavHistoryShortcut(e, isMacPlatform() ? "mac" : "other") === -1) {
          e.preventDefault()
          pinterestBack()
          return
        }
        const { pin, viewing } = pinterestChromeRef.current
        if (viewing || !pin || e.defaultPrevented || e.isComposing) return
        if (plainKey && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")) {
          e.preventDefault()
          pinterestViewRef.current?.selectNeighbour(e.key)
        } else if (plainKey && e.key === "Enter") {
          const target = e.target instanceof HTMLElement ? e.target : null
          if (target?.closest("button, a, [role='menuitem']") && !target.closest(".pinterest-pin-card")) return
          e.preventDefault()
          pinterestViewRef.current?.openViewer()
        } else if (copyKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
          copyPinterestSelection(e)
        }
        return
      }
      const galleryIdle = !preview && !settings && !menu && !deleting && !renameNoticeOpen && !schemaNoticeOpen && !authorizationActive
      // Back/forward (task 384): ⌘[/⌘] on macOS, Alt+←/→ elsewhere. The
      // editable and Pinterest guards above already returned; the viewer stays
      // eligible — back there closes the viewer only (navigateHistory).
      const navDirection = resolveNavHistoryShortcut(e, isMacPlatform() ? "mac" : "other")
      if (navDirection !== 0) {
        if (!overlaysUp && !cardDragRef.current) {
          e.preventDefault()
          navigateHistoryRef.current(navDirection)
        }
        return
      }
      // Everything below acts on cards. While the grid still holds the
      // previous view's cards (the requested list is loading or failed) no key
      // reaches them; ⌘A alone is queued for the view that lands.
      if (!cardsLiveNow() && !((e.metaKey || e.ctrlKey) && (e.key === "a" || e.key === "A"))) return
      // Gallery keyboard navigation: arrows move the inspected card by its
      // on-screen neighbours, Enter opens it (or enters its stack). Off while
      // the viewer, Settings, a menu or a dialog is up, and for a batch.
      if (plainKey && galleryIdle && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const grid = gridRef.current
        const current = selectionRef.current.selected || asset?.id || ""
        if (!grid || !current || selectionRef.current.selectedIds.length > 1) return
        // Neighbours come from the layout model, not from the cards that happen
        // to be mounted: in a windowed list the next card (or the whole next
        // row) may not exist in the DOM yet when keys arrive back to back.
        const win = galleryWindowRef.current
        const model = win && win.model.placements.length === assets.length ? win.model : null
        let cards: { id: string; left: number; top: number; bottom: number; centerX: number; centerY: number }[]
        if (model) {
          const gridStyle = getComputedStyle(grid)
          const contentWidth = grid.clientWidth - (Number.parseFloat(gridStyle.paddingLeft) || 0) - (Number.parseFloat(gridStyle.paddingRight) || 0)
          const boxes = masonryCardBoxes(model, (contentWidth - (model.columns - 1) * model.gap) / model.columns)
          cards = assets.map((item, index) => ({
            id: item.id, left: boxes[index].left, top: boxes[index].top, bottom: boxes[index].bottom,
            centerX: (boxes[index].left + boxes[index].right) / 2, centerY: (boxes[index].top + boxes[index].bottom) / 2,
          }))
        } else {
          cards = Array.from(grid.querySelectorAll<HTMLElement>("[data-asset-id]")).map(element => {
            const rect = element.getBoundingClientRect()
            return { id: element.dataset.assetId || "", left: rect.left, top: rect.top, bottom: rect.bottom,
              centerX: rect.left + rect.width / 2, centerY: rect.top + rect.height / 2 }
          }).filter(card => card.id)
        }
        // Nothing inspected yet: the first arrow press lands on that card.
        const next = selectionRef.current.selected ? neighbourAssetId(cards, current, e.key) : current
        if (!next) return
        e.preventDefault()
        // Arrow navigation scrolls the gallery itself: a position hold still
        // waiting for its frame must not pull the view back afterwards.
        pendingHoldRef.current = null
        anchorIdRef.current = next
        applySelection([], next)
        // The ring and the keyboard focus move together: Space or Enter right
        // after an arrow press acts on the card the ring shows.
        const nextIndex = assets.findIndex(item => item.id === next)
        if (model && nextIndex >= 0) {
          // Scroll the model's position into view and mount that window in this
          // same event, so the card exists (and takes focus) before the next key.
          grid.scrollTop = revealCardScrollTop(model, nextIndex, grid.scrollTop, grid.clientHeight, undefined, grid.scrollHeight - grid.clientHeight)
          flushSync(() => updateGalleryWindow())
        } else {
          Array.from(grid.querySelectorAll<HTMLElement>("[data-asset-id]")).find(node => node.dataset.assetId === next)
            ?.scrollIntoView({ block: "nearest" })
        }
        // A windowed list may hand back a same-geometry placeholder that is
        // not focusable: wait for the real card to mount, then focus it (a
        // newer arrow press voids this wait, a field focused meanwhile keeps its focus).
        focusCardWhenMounted("arrow", next, 30)()
        return
      }
      if (plainKey && galleryIdle && e.key === "Enter") {
        // A focused toolbar or sidebar button keeps Enter for itself.
        const target = e.target instanceof HTMLElement ? e.target : null
        if (target?.closest("button, a, [role='menuitem']") && !target.closest("[data-asset-id]")) return
        const action = galleryKeyAction(e, {
          viewIsLibrary: true,
          hasSelection: selectionRef.current.selectedIds.length > 1,
          targetIsTextEntry: false,
          insideStack: Boolean(stackId),
          currentAsset: asset ? { stackId: asset.stack?.id } : null,
        })
        if (action === "none" || !asset) return
        e.preventDefault()
        if (action === "enter-stack" && asset.stack) goTo({ stackId: asset.stack.id, stackName: asset.stack.name || asset.name })
        else {
          focusAsset(asset.id)
          setPreview(true)
        }
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "a" || e.key === "A")) {
        e.preventDefault()
        keySelectAllAtRef.current = Date.now()
        void selectAllAcrossPages()
        return
      }
      if (
        (e.key === "Delete" || e.key === "Backspace") &&
        !settings && !deleting && selectionIds.length > 0 && active !== "回收站"
        && (preview || selectedIds.length > 0 || selected !== implicitFocusRef.current)
      )
        // Same entry as the menu's 移至回收站: 不再提醒 skips the dialog.
        requestDelete()
      // ⌘C copies the selection as files (task 384). A text selection keeps
      // the browser's own copy; the desktop menu's 拷贝 role lands in the
      // `copy` listener below — one entry, either path.
      if (copyKey && (e.key === "c" || e.key === "C")) {
        if (overlaysUp || cardDragRef.current || active === "回收站") return
        if (window.getSelection()?.toString()) return
        if (!selectionIds.length && !preview) return
        e.preventDefault()
        copySelection()
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "x" || e.key === "X")) {
        if (!overlaysUp && !cardDragRef.current && cutSelection()) e.preventDefault()
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "v" || e.key === "V")) {
        if (!cutIdsRef.current.length) return
        e.preventDefault()
        // Same entry as the menu paste: inside a stack the cut assets move
        // into it, anywhere else they move back out to loose assets.
        pasteCut(stackId || null)
      }
    }
    window.addEventListener("keydown", key)
    // Mouse side buttons (task 384): button 3 back, 4 forward — same guards as
    // the keyboard shortcut, but a focused text field does not block them.
    // preventDefault on both phases keeps Chromium from running its own web
    // history navigation on top (and app-command is deliberately not listened
    // to: on Windows it would double the step).
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) e.preventDefault()
    }
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      const direction = mouseNavDirection(e.button)
      if (!direction || overlaysUp || cardDragRef.current || canvasOpen) return
      if (pinterestActive) {
        if (direction === -1) pinterestBack()
        return
      }
      navigateHistoryRef.current(direction)
    }
    // The web `copy`/`cut` events carry the desktop menu's 拷贝/剪切 roles
    // (plus any raw ⌘C/⌘X the keydown above did not preventDefault). Same
    // guards, one entry — a preventDefault'ed key never produces the event.
    const onCopy = (event: ClipboardEvent) => {
      if (overlaysUp || cardDragRef.current || canvasOpen) return
      if (isEditableTarget(event.target)) return
      if (pinterestActive) return copyPinterestSelection(event)
      if (active === "回收站" || !cardsLiveNow()) return
      if (window.getSelection()?.toString()) return
      if (!selectionIds.length && !preview) return
      event.preventDefault()
      copySelection()
    }
    const onCut = (event: ClipboardEvent) => {
      if (overlaysUp || cardDragRef.current || pinterestActive || canvasOpen || !cardsLiveNow()) return
      if (isEditableTarget(event.target)) return
      if (cutSelection()) event.preventDefault()
    }
    window.addEventListener("mousedown", onMouseDown)
    window.addEventListener("mouseup", onMouseUp)
    window.addEventListener("copy", onCopy)
    window.addEventListener("cut", onCut)
    return () => {
      window.removeEventListener("keydown", key)
      window.removeEventListener("mousedown", onMouseDown)
      window.removeEventListener("mouseup", onMouseUp)
      window.removeEventListener("copy", onCopy)
      window.removeEventListener("cut", onCut)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, deleting, menu, viewerFullscreen, assets, asset, stackId, active, language, selectedIds, selected, selectionIds, preview, skipConfirm, renameNoticeOpen, schemaNoticeOpen, authorizationActive,
    groupRename, stackRename, groupMerge, groupCreateWithSelection, groupDeleteConfirm, groupStats, stackDissolveConfirm, stackTrashConfirm, emptyTrashConfirm, permanentDeleteIds, canvasOpen,
    learningLibraryCreate, learningLibraryRename, learningLibraryDeleteConfirm])
  // Fullscreen belongs to the open viewer, never outlives it: the back button,
  // Esc, a view switch, a project switch or a deleted asset all close the
  // viewer through setPreview(false), and the next viewer opens windowed.
  useEffect(() => {
    if (!preview && !pinterestChrome.viewing) setViewerFullscreen(false)
  }, [preview, pinterestChrome.viewing])
  // ── Task 292: live import cards ──
  // A finished batch puts its cards straight into the loaded gallery instead
  // of waiting for the end-of-import refresh, but only where prepending is
  // what the next real refresh would show anyway: the all-assets view (the
  // stack being imported into counts), newest-first, no search, and a type
  // filter that admits the batch. The check reads the live view key, not the
  // closure — the user can switch views while a long import still runs.
  const importLiveInsertView = (batch: MosaAsset[]) => {
    let view: unknown[] = []
    try { view = JSON.parse(viewKeyRef.current || "[]") as unknown[] } catch { return false }
    const [viewProject, viewActive, viewQuery, viewSort, viewType, viewStackId] = view as string[]
    const typeAdmits = (item: MosaAsset) => viewType === "all"
      || (viewType === "image" ? item.mediaKind === "image" : item.mediaKind === "video")
    return viewProject === project
      && viewActive === "所有素材"
      && !viewQuery
      && viewSort === "newest"
      && (stackId ? viewStackId === stackId : !viewStackId)
      && batch.every(typeAdmits)
  }
  // Only a viewport-top opinion, deliberately: the grid is unmounted while
  // the viewer is open, which then reads as "scrolled away" and holds cards.
  const galleryNearTop = () => {
    const grid = gridRef.current
    return grid != null && grid.scrollTop < grid.clientHeight
  }
  // Prepends at the front of the loaded window (newest-first), dropping ids
  // the window already shows — a viewer-close refresh may have delivered the
  // same batch first. The layout effects own windowing and scroll holding.
  const prependImportAssets = (incoming: MosaAsset[]) => {
    if (!incoming.length) return
    setAssets(old => {
      const seen = new Set(old.map(item => item.id))
      const fresh = incoming.filter(item => !seen.has(item.id))
      return fresh.length ? [...fresh, ...old] : old
    })
  }
  const flushHeldImportCards = () => {
    const held = pendingImportCardsRef.current
    pendingImportCardsRef.current = []
    prependImportAssets(held)
    return held.length
  }
  // Local file import through the staged pipeline (task 130): 40-file batches
  // of stage → create → cleanup, optional target stack and group, live
  // progress in the toast.
  const importFiles = async (files: File[], groupName?: string): Promise<string[]> => {
    if (!files.length) return []
    if (importing) { notify("无法开始导入。请等待当前导入完成。"); return [] }
    const supported = library?.supportedMediaExtensions
    const isSupported = (name: string) => {
      if (!supported || !supported.length) return true
      const lower = name.toLowerCase()
      return supported.some(ext => lower.endsWith(ext.toLowerCase()))
    }
    pendingImportCardsRef.current = []
    importingRef.current = true
    setImporting(true)
    try {
      const result = await runImport(files, {
        project,
        ...(stackId ? { stackId } : {}),
        ...(groupName ? { groupName } : {}),
        isSupported,
        onProgress: progress => {
          const arrived = progress.assets
          // Held cards belong to the insert-eligible view; once the user left
          // it, its own reload (or the next visit) fetches them from the server.
          if (!importLiveInsertView([])) pendingImportCardsRef.current = []
          if (arrived.length && importLiveInsertView(arrived)) {
            if (galleryNearTop()) {
              // Back at (or near) the top: held cards and this batch land now.
              const held = pendingImportCardsRef.current
              pendingImportCardsRef.current = []
              prependImportAssets([...held, ...arrived])
            } else {
              // Scrolled away: inserting at the front would reshuffle the
              // whole grid under the user's eyes, so hold and offer 查看.
              pendingImportCardsRef.current.push(...arrived)
            }
          }
          // 任务 359（TOAST-09a/b）：进度只讲进行中；有失败才补一句失败数。
          const text = progress.failed > 0
            ? fillNamed("正在导入 {completed} / {total}…，{failed} 个无法导入", {
                completed: progress.completed, total: progress.total, failed: progress.failed,
              })
            : fillNamed("正在导入 {completed} / {total}…", {
                completed: progress.completed, total: progress.total,
              })
          if (pendingImportCardsRef.current.length) {
            notifyWithAction(text, { label: tr("查看"), run: () => {
              // The toast can outlive the view the cards were held for.
              if (!importLiveInsertView(pendingImportCardsRef.current)) {
                pendingImportCardsRef.current = []
                return
              }
              flushHeldImportCards()
              // Write the scroll position before the prepend's re-render
              // reads it: the layout hold keys off the pre-change scrollTop,
              // and 0 there means "at the top, nothing to hold".
              const grid = gridRef.current
              if (grid) grid.scrollTop = 0
            } })
          } else {
            notify(text)
          }
        },
      })
      // 任务 359（TOAST-10a~j）：结果按「成功数 / 失败数 / 重复 / 不支持」
      // 组合出整句；{reason} 只在能按错误码翻译时填入（缺省只显示前半句），
      // 服务器英文原文不再上屏；失败提示不被「正在检查相似素材」盖掉。
      const dupCount = result.alreadyInLibrary.length
      const firstReasonCode = result.errors[0]?.code || ""
      const firstReason = firstReasonCode ? messageForErrorCode(firstReasonCode, language) : ""
      // 任务 369：这三个导入码有用户定稿的整句，全部失败只显示整句，部分失败
      // 接「{failed} 个导入失败，」+ 原因尾巴，不再和外层「无法导入」连说两遍。
      const firstTail = firstReasonCode ? importFailureTail(firstReasonCode, language) : ""
      let baseText = ""
      if (!result.imported && !result.failed && dupCount > 0) {
        baseText = result.skipped > 0
          ? fillNamed(dupCount === 1 ? "1 个文件已在素材库中，{skipped} 个文件格式不支持，未导入" : "{count} 个文件已在素材库中，{skipped} 个文件格式不支持，未导入", { count: dupCount, skipped: result.skipped })
          : fillNamed(dupCount === 1 ? "1 个文件已在素材库中，未导入" : "{count} 个文件已在素材库中，未导入", { count: dupCount })
      } else if (result.imported > 0 && dupCount > 0) {
        baseText = result.skipped > 0
          ? (result.imported === 1
              ? fillNamed("已导入 1 个素材，{count} 个文件已在素材库中，{skipped} 个文件格式不支持", { count: dupCount, skipped: result.skipped })
              : fillNamed("已导入 {imported} 个素材，{count} 个文件已在素材库中，{skipped} 个文件格式不支持", { imported: result.imported, count: dupCount, skipped: result.skipped }))
          : (result.imported === 1
              ? fillNamed("已导入 1 个素材，{count} 个文件已在素材库中", { count: dupCount })
              : fillNamed("已导入 {imported} 个素材，{count} 个文件已在素材库中", { imported: result.imported, count: dupCount }))
      } else if (!result.imported && !result.failed) {
        // 全是格式不支持时不再只说笼统的「导入失败」，带上数量（TOAST-10b）。
        notify(result.skipped > 0 ? fillNamed("无法导入。{skipped} 个文件格式不支持。", { skipped: result.skipped }) : fillNamed("无法导入素材。{reason}", { reason: "" }))
        baseText = ""
      } else if (result.failed && firstTail) {
        baseText = result.imported > 0
          ? (result.imported === 1
              ? fillNamed("已导入 1 个素材，{failed} 个导入失败，{tail}", { failed: result.failed, tail: firstTail })
              : fillNamed("已导入 {imported} 个素材，{failed} 个导入失败，{tail}", { imported: result.imported, failed: result.failed, tail: firstTail }))
          : firstReason
      } else if (result.failed) {
        baseText = result.imported > 0
          ? (result.imported === 1
              ? fillNamed("已导入 1 个素材，{failed} 个无法导入。{reason}", { failed: result.failed, reason: firstReason })
              : fillNamed("已导入 {imported} 个素材，{failed} 个无法导入。{reason}", { imported: result.imported, failed: result.failed, reason: firstReason }))
          : fillNamed("无法导入素材。{reason}", { reason: firstReason })
      } else if (result.skipped) {
        baseText = result.imported === 1
          ? fillNamed("已导入 1 个素材，{skipped} 个文件格式不支持，已跳过", { skipped: result.skipped })
          : fillNamed("已导入 {imported} 个素材，{skipped} 个文件格式不支持，已跳过", { imported: result.imported, skipped: result.skipped })
      } else {
        baseText = result.imported === 1 ? tr("已导入 1 个素材") : fillNamed("已导入 {imported} 个素材", { imported: result.imported })
      }
      // Review 2-6: the sync reconciles the import's changes (the per-batch
      // inserts already carried the cards); no navigation-key reload here.
      if (result.createdIds.length) {
        // 失败提示保持原样，不被「正在检查相似素材」后缀盖掉（TOAST-10e）。
        notify(result.failed ? baseText : fillNamed("{result} · 正在检查相似素材…", { result: baseText }))
        void queueImportReview(project, result.createdIds, groupName || "", stackId, stackName, result.alreadyInLibrary)
      } else if (baseText) {
        notify(baseText)
      }
      return result.createdIds
    } catch (error) {
      notify(errorMessage(error, language))
      return []
    } finally {
      importingRef.current = false
      setImporting(false)
      // Syncs paused behind the import run once now, from the pre-import
      // baseline — the replay covers every push the pause held back.
      librarySyncRef.current?.schedule()
    }
  }

  // Task 291: check soon after import so a completed thumbnail can open
  // review promptly. Back off for large or slow imports. Once every asset
  // has a perceptual hash (or is proven never to get one), move
  // pixel-identical copies to Trash, then queue the review list. The list
  // itself only renders once settings/viewer/confirmation dialogs are closed,
  // and two imports queue up instead of overlapping.
  const queueImportReview = async (
    reviewProject: string,
    assetIds: string[],
    targetGroupName: string,
    targetStackId: string,
    targetStackName: string,
    alreadyInLibrary: AlreadyInLibraryEntry[],
  ) => {
    try {
      let state: ImportSimilarState | null = null
      for (let attempt = 0; attempt < 149 + IMPORT_REVIEW_EARLY_RETRIES_MS.length; attempt += 1) {
        state = await fetchImportSimilarCheck(reviewProject, assetIds)
        if (!state.pending.length) break
        await new Promise((resolve) => setTimeout(resolve, IMPORT_REVIEW_EARLY_RETRIES_MS[attempt] ?? 2000))
      }
      // Give up silently when the check never settles; the toast already told
      // the user the import landed.
      if (!state || state.pending.length) return
      if (state.identical.length) {
        await resolveImportDuplicates(reviewProject, state.identical.map(({ newAssetId, existingAssetId }) => ({
          kind: "trash-new" as const, newAssetId, existingAssetId, reason: "duplicate-import:identical" as const,
        })))
        scheduleSync()
      }
      const elsewhereKept = alreadyInLibrary.filter(({ existingAsset }) => (
        targetGroupName
          ? existingAsset.groupName !== targetGroupName
          : targetStackId
            ? existingAsset.stackId !== targetStackId
            : false
      ))
      if (!state.matches.length && !elsewhereKept.length) return
      const fetchIds = [...new Set([
        ...state.matches.flatMap((entry) => [entry.newAssetId, entry.existingAssetId]),
        ...elsewhereKept.map((entry) => entry.existingAsset.id),
      ])]
      const fetched = await Promise.all(fetchIds.map((id) => fetchAsset(reviewProject, id).catch(() => null)))
      const assetById = new Map(fetched.filter((asset): asset is MosaAsset => Boolean(asset)).map((asset) => [asset.id, asset]))
      const matches = state.matches
        .map((entry) => {
          const newAsset = assetById.get(entry.newAssetId)
          const existingAsset = assetById.get(entry.existingAssetId)
          return newAsset && existingAsset ? { newAsset, existingAsset, clearer: entry.clearer } : null
        })
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      const elsewhere = elsewhereKept
        .map(({ fileName, existingAsset }) => {
          const asset = assetById.get(existingAsset.id)
          if (!asset) return null
          const locationLabel = existingAsset.stackId
            ? fillNamed("堆叠「{stack}」", { stack: existingAsset.stackName || existingAsset.stackId })
            : existingAsset.groupName
              ? fillNamed("当前位置：「{group}」", { group: existingAsset.groupName })
              : tr("未分组")
          return {
            existingAssetId: existingAsset.id,
            fileName,
            thumbnailUrl: asset.thumbnail_url,
            locationLabel,
            archived: existingAsset.archived,
          }
        })
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      if (!matches.length && !elsewhere.length) return
      setImportReviewQueue((queue) => [...queue, {
        key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        project: reviewProject,
        targetGroupName,
        targetStackId,
        targetStackName,
        identicalCount: state!.identical.length,
        elsewhere,
        matches,
      }])
    } catch (error) {
      console.warn(`[MOSA] import review failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const dismissImportReview = () => setImportReviewQueue((queue) => queue.slice(1))

  const applyImportReview = async (data: ImportReviewData, decision: ImportReviewDecision) => {
    setImportReviewBusy(true)
    try {
      if (decision.elsewhereMoves.length) {
        if (data.targetGroupName) await setAssetsGroup(data.project, decision.elsewhereMoves, data.targetGroupName)
        else if (data.targetStackId) await moveAssetsToStack(data.project, decision.elsewhereMoves, data.targetStackId)
      }
      if (decision.matchChoices.length) {
        const response = await resolveImportDuplicates(data.project, decision.matchChoices.map(({ newAssetId, existingAssetId, choice }) => (
          choice === "replace-with-new"
            ? { kind: "replace-with-new" as const, newAssetId, existingAssetId }
            : { kind: "trash-new" as const, newAssetId, existingAssetId, reason: "duplicate-import:user" as const }
        )))
        const results = Array.isArray((response as { results?: unknown }).results)
          ? (response as { results: Array<{ ok?: boolean }> }).results
          : []
        const failed = results.filter((entry) => entry.ok === false).length
        if (failed > 0) {
          notify(language === "en" && failed === 1
            ? tr("1 项所选操作无法应用")
            : fillNamed("有 {failed} 项所选操作无法应用", { failed }))
        }
      }
      dismissImportReview()
      scheduleSync()
    } catch (error) {
      notify(errorMessage(error, language))
    } finally {
      setImportReviewBusy(false)
    }
  }

  // Drop entry: collectDroppedFiles must be invoked synchronously inside the
  // drop handler — dataTransfer.items die after the event tick — and the scan
  // promise is awaited afterwards. A folder over the scan limit surfaces as a
  // toast and nothing imports. Files that already live in the library (a card
  // dragged out of the window and dropped back) are skipped, never re-imported.
  const importDroppedFiles = (dataTransfer: DataTransfer | null, groupName?: string) => {
    // Task 292 bridge: from the user's point of view the import starts at the
    // drop, but the multi-second entry scan precedes importFiles — an SSE
    // refresh landing in that window would still churn the gallery for
    // nothing. Hold the gate open across the scan; importFiles re-sets it and
    // every path below either reaches importFiles (whose finally clears it)
    // or clears it here.
    importingRef.current = true
    // A scan that ends without reaching importFiles releases the pause and
    // lets the queued sync run (review 2-6: the 292 SSE gate is gone).
    const releaseDropScanGate = () => {
      if (importing) return
      importingRef.current = false
      librarySyncRef.current?.schedule()
    }
    const topLevel = Array.from(dataTransfer?.files || [])
    const scan = collectDroppedFiles(dataTransfer, {
      onScanProgress: count => notify(fillNamed("正在扫描文件… 已找到 {count} 个", { count })),
    })
    const flagLibrary = desktopAPI()?.libraryFileFlags
    const flags: Promise<boolean[]> = flagLibrary && topLevel.length
      ? flagLibrary(topLevel).catch(() => [])
      : Promise.resolve([])
    void Promise.all([scan, flags])
      .then(([result, flagged]) => {
        const { files, skipped } = excludeLibraryFiles(result.files, topLevel.filter((_, index) => flagged[index] === true))
        if (!files.length) {
          // importFiles returns early on an empty list without touching the
          // gate, so release it here or every later SSE refresh stays held.
          releaseDropScanGate()
          if (skipped) notify(skipped === 1
            ? tr("1 个文件已在素材库中，未导入")
            : fillNamed("{count} 个文件已在素材库中，未导入", { count: skipped }))
          return
        }
        return importFiles(files, groupName)
      })
      .catch(error => {
        releaseDropScanGate()
        notify(errorMessage(error, language))
      })
  }
  // Paste-to-import continuation (task 239): mirrors importDroppedFiles —
  // folders expand through the entry scan when the paste offers entries,
  // library files are skipped, raw image data is renamed — then points at
  // 「所有素材」 when the current view cannot show the fresh imports.
  const runPasteImport = async (topFiles: File[], entryScan: ReturnType<typeof collectDroppedFiles> | null) => {
    try {
      let scanned = topFiles
      let folderNotice = false
      if (entryScan) {
        scanned = (await entryScan).files
      } else {
        // Paste DataTransfers carry no entries (the entry API is drag-only):
        // a pasted folder arrives as one unreadable File. A one-byte read
        // probe separates folders from real files; folders cannot expand in
        // a paste, so they are skipped with a pointer to drag import.
        const unreadable = await Promise.all(topFiles.map(file =>
          file.slice(0, 1).arrayBuffer().then(() => false, () => true)))
        folderNotice = unreadable.some(Boolean)
        const files = topFiles.filter((_, index) => !unreadable[index])
        if (!files.length) {
          if (folderNotice) notify("无法粘贴文件夹。请将文件夹拖入窗口导入。")
          return
        }
        scanned = files
      }
      const flagLibrary = desktopAPI()?.libraryFileFlags
      const flags: Promise<boolean[]> = flagLibrary && scanned.length
        ? flagLibrary(scanned).catch(() => [])
        : Promise.resolve([])
      const flagged = await flags
      const { files: kept, skipped } = excludeLibraryFiles(scanned, scanned.filter((_, index) => flagged[index] === true))
      if (skipped && !kept.length) {
        notify(skipped === 1
          ? tr("1 个文件已在素材库中，未导入")
          : fillNamed("{count} 个文件已在素材库中，未导入", { count: skipped }))
        return
      }
      const createdIds = await importFiles(renameSynthesizedPasteFiles(kept, language, new Date()), groupNameForActive(active))
      if (createdIds.length && !importVisibleInActiveView({ active, query: debouncedQuery, assetType, stackId })) {
        notify(createdIds.length === 1
          ? tr("已导入 1 个素材，可在「所有素材」中查看")
          : fillNamed("已导入 {count} 个素材，可在「所有素材」中查看", { count: createdIds.length }))
      } else if (folderNotice) {
        notify("无法粘贴文件夹。请将文件夹拖入窗口导入。")
      }
    } catch (error) {
      notify(errorMessage(error, language))
    }
  }
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      const dataTransfer = event.clipboardData
      const topFiles = Array.from(dataTransfer?.files || [])
      const targetIsEditable = isEditableTarget(event.target)
      const hasOverlay = Boolean(announcementAlertRef.current || menu || deleting || renameNoticeOpen || schemaNoticeOpen || permanentDeleteIds || emptyTrashConfirm
        || groupDeleteConfirm || groupMerge || groupRename || stackRename || stackDissolveConfirm
        || stackTrashConfirm || groupStats || groupCreateWithSelection || authorizationActive
        || learningLibraryCreate || learningLibraryRename || learningLibraryDeleteConfirm)
      // Task 384: the desktop menu's 粘贴 (role paste) fires this same event.
      // With a cut pending, move the cut assets first — the same entry as the
      // keydown ⌘V, whose preventDefault keeps it from firing this event too.
      if (cutIdsRef.current.length && !targetIsEditable && !settings && !pinterestActive && !hasOverlay) {
        event.preventDefault()
        pasteCut(stackId || null)
        return
      }
      const decision = pasteImportDecision({
        targetIsEditable,
        settingsOpen: settings,
        pinterestActive,
        hasOverlay,
        cutActive: cutIdsRef.current.length > 0,
        trashView: active === "回收站",
        hasFiles: topFiles.length > 0,
      })
      if (decision !== "import") {
        if (decision === "trash-blocked") notify("无法在回收站中导入素材")
        return
      }
      // collectDroppedFiles reads dataTransfer.items synchronously — inside
      // the paste event tick only, exactly like the drop handler.
      const entryScan = Array.from(dataTransfer?.items || [])
        .some(item => { try { return Boolean(item.webkitGetAsEntry?.()) } catch { return false } })
        ? collectDroppedFiles(dataTransfer, {
          onScanProgress: count => notify(fillNamed("正在扫描文件… 已找到 {count} 个", { count })),
        })
        : null
      void runPasteImport(topFiles, entryScan)
    }
    window.addEventListener("paste", paste)
    return () => window.removeEventListener("paste", paste)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importing, library, active, project, stackId, settings, pinterestActive, menu, deleting, renameNoticeOpen, schemaNoticeOpen,
    permanentDeleteIds, emptyTrashConfirm, groupDeleteConfirm, groupMerge, groupRename, stackRename,
    stackDissolveConfirm, stackTrashConfirm, groupStats, groupCreateWithSelection, language, debouncedQuery, assetType, authorizationActive,
    learningLibraryCreate, learningLibraryRename, learningLibraryDeleteConfirm])
  const navigateAsset = async (direction: number) => {
    const visible = viewerList
    if (!visible.length) return
    const session = viewerSessionRef.current
    const fromId = selected
    const index = visible.findIndex(a => a.id === fromId)
    const nextIndex = index + direction
    const crossing = nextIndex >= visible.length && Boolean(nextCursor)
    const seq = ++navigateSeqRef.current
    if (crossing) {
      // Cross the pagination boundary: the viewer pulls the next page and
      // steps straight into it. Presses past the end from the same picture
      // while that page is on its way all wait for the same page, and the
      // latest of them carries the selection over (an earlier one is outdated
      // by its sequence, also after stepping back and forth meanwhile). The
      // page joins the list whatever happened meanwhile; the selection only
      // follows when nothing else moved it: the same viewing session, the
      // picture the press started from, no newer page-turn and no delete
      // confirmation waiting on that picture.
      // The page on its way is identified by the viewing session, the picture
      // and the cursor it was asked from — not the list length, which a live
      // merge can change while the page travels.
      let crossingPage = crossingPageRef.current
      const cursorNow = nextCursorRef.current
      if (!crossingPage || crossingPage.session !== session || crossingPage.fromId !== fromId || crossingPage.cursor !== cursorNow) {
        const mark = { session, fromId, cursor: cursorNow, page: fetchNextPage() }
        const clear = () => { if (crossingPageRef.current === mark) crossingPageRef.current = null }
        mark.page.then(clear, clear)
        crossingPageRef.current = mark
        crossingPage = mark
      }
      const merged = await crossingPage.page
      // The next picture is the one after the press's picture in the list as
      // it is now — never "the old count's index": a reorder or a live-sync
      // merge while the page was on its way moves cards, and that index would
      // then land on a picture in the middle of the list.
      const at = merged ? merged.findIndex(item => item.id === fromId) : -1
      const following = merged && at >= 0 ? merged[at + 1] : undefined
      if (following
        && previewRef.current && viewerSessionRef.current === session && navigateSeqRef.current === seq
        && selectionRef.current.selected === fromId && !deletingRef.current && !permanentDeleteRef.current) {
        focusAsset(following.id)
      }
      return
    }
    focusAsset(visible[(nextIndex + visible.length) % visible.length].id)
  }
  // The inspector's heart acts on the inspected card; a card menu passes the
  // card it was opened on.
  const toggleFavorite = () => toggleFavoriteOf(asset)
  const toggleFavoriteOf = async (target: MosaAsset | undefined) => {
    if (!target || !cardsLiveNow()) return
    const epoch = textEpochRef.current
    try {
      const updated = await toggleAssetFavorite(target.project_id, target.id)
      // Never an older version over a newer row (mergeDetailAnswer), nor an
      // answer from before the library changed under it: the reload that
      // change set off brings the favorite.
      if (epoch === textEpochRef.current) setAssets(old => old.map(a => a.id === updated.id ? mergeDetailAnswer(a, updated) : a))
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)) }
  }
  // The open viewer's picture is leaving the list it pages through (trashed,
  // restored out of the trash, permanently deleted). Resolves to the picture
  // that takes its place: the old next one, the previous one after the last
  // loaded card, and — when the loaded list ends but the server has another
  // page — the first card of that page. Empty means nothing is left to show;
  // null means the view this belongs to is gone. `startIds` is the list as it
  // was when the operation began, so the order never depends on what a sync
  // did to the list since. A page that is already on its way is waited for
  // (however long it takes); a failed page is retried, and only a request that
  // keeps failing falls back to the previous picture.
  const viewerSuccessor = async (viewedId: string, leaving: ReadonlySet<string>, startIds: readonly string[], intact: () => boolean): Promise<string | null> => {
    const ids = [...startIds]
    const known = new Set(ids)
    const absorb = (list: readonly MosaAsset[]) => {
      for (const item of list) {
        if (known.has(item.id) || removedLocallyRef.current.has(item.id)) continue
        known.add(item.id)
        ids.push(item.id)
      }
    }
    const pause = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms))
    absorb(assetsRef.current)
    let pick = viewerSuccessorAfterRemoval(ids, viewedId, leaving)
    let failures = 0
    while (pick.needsMore && nextCursorRef.current) {
      if (!intact()) return null
      if (loadingMoreRef.current || galleryLoadingRef.current) { await pause(40); continue }
      const result = await loadNextPageRef.current()
      if (!intact()) return null
      if (result.status === "merged") { absorb(result.merged); pick = viewerSuccessorAfterRemoval(ids, viewedId, leaving); continue }
      if (result.status === "busy") { await pause(40); continue }
      if (result.status === "failed") {
        failures += 1
        if (failures >= 3) break
        await pause(400 * failures)
        continue
      }
      if (result.status === "stale") return null
      break
    }
    return pick.id
  }
  // Puts the viewer on `successor` as the one selected, shown picture. The
  // selection collapses onto it: a delete from the viewer is about one
  // picture, so no batch picked earlier (⌘A inside the viewer, say) stays
  // armed for the next Delete.
  const selectViewerPicture = (successor: string) => applySelection([], successor)
  // What an operation's answer may touch: only the project and view it began
  // in. Once either has changed, the answer leaves the list, the selection and
  // the viewer alone (the live sync owns the new view).
  const removalScope = () => ({ project: projectRef.current, viewKey: viewKeyRef.current })
  const scopeIntact = (scope: { project: string; viewKey: string }) => projectRef.current === scope.project && viewKeyRef.current === scope.viewKey
  // The server confirmed `gone` leaving the view: drop the rows and, when the
  // viewer shows one of them, step it to the picture that takes its place (it
  // closes only when nothing is left). While this waits for a page, the live
  // sync is held back (isPaused), so the decision is made here, once.
  const settleRemoval = async (gone: ReadonlySet<string>, startIds: readonly string[], scope: { project: string; viewKey: string }): Promise<{ applied: boolean; closed: boolean }> => {
    if (!scopeIntact(scope)) return { applied: false, closed: false }
    for (const id of gone) removedLocallyRef.current.add(id)
    const shownBefore = previewRef.current ? shownAssetNow() : undefined
    let successor: string | null = ""
    if (shownBefore && gone.has(shownBefore.id)) successor = await viewerSuccessor(shownBefore.id, gone, startIds, () => scopeIntact(scope))
    if (successor === null || !scopeIntact(scope)) return { applied: false, closed: false }
    // The view's count drops together with its rows, so "3 / N" never shows the
    // old N next to the new picture; the live sync's own count follows.
    const droppedCards = removedCardCount({
      loadedIds: assetsRef.current.map(a => a.id),
      gone,
      heldOutside: id => librarySyncRef.current?.isPinned(id) ?? false,
      oneCardPerId: Boolean(stackId),
    })
    setAssets(old => old.filter(a => !gone.has(a.id)))
    if (droppedCards) setPageTotal(total => total == null ? total : Math.max(0, total - droppedCards))
    let closed = false
    const shownNow = previewRef.current ? shownAssetNow() : undefined
    if (shownNow) {
      if (gone.has(shownNow.id)) {
        // The viewer paged onto another removed picture meanwhile: step from there.
        const target = shownNow.id === shownBefore?.id ? successor : viewerSuccessorAfterRemoval(startIds, shownNow.id, gone).id
        if (target) selectViewerPicture(target)
        else { applySelection([], ""); setPreview(false); closed = true }
      }
    } else applySelection([], gone.has(selectionRef.current.selected) ? "" : selectionRef.current.selected)
    return { applied: true, closed }
  }
  const remove = async (targetIds: string[], resolved = false) => {
    // The ids were fixed when the delete was requested (the menu's batch, the
    // selection a key press found, or the ones the dialog names). The
    // selection is bound to its view, so it is a legitimate batch target even
    // when it spans pages that are not loaded into the grid. `resolved` ids
    // already hold every stack member: the dialog counted exactly these.
    const selection = targetIds
    if (!selection.length) return
    // From the viewer, a delete starts only on a picture that is on screen and
    // only while no other viewer operation is waiting for its answer; the
    // operation then holds the viewer until it has decided where it goes.
    let op: ViewerOp | null = null
    if (previewRef.current) {
      const target = viewerActionTarget()
      if (!target) return
      op = beginViewerOp(target.id)
    }
    const scope = removalScope()
    const startIds = assetsRef.current.map(item => item.id)
    let closedViewer = false
    // The undo restores against the project the deletion ran in, even if the
    // user has switched projects by the time the button is pressed.
    const originProject = asset?.project_id ?? project
    try {
      // A stack card in the selection stands for the whole stack: trash every
      // member (as the single-stack menu does), so undo restores all of them.
      let ids = [...new Set(selection)]
      if (!resolved) {
        const { plainIds, stackIds } = splitSelectionStacks(selection)
        const memberIds = (await Promise.all(stackIds.map(id => listStackMemberIds(originProject, id)))).flat()
        ids = [...new Set([...plainIds, ...memberIds])]
      }
      const outcome = await moveAssetsToTrash(originProject, ids)
      setDeleting(false)
      if (!outcome.succeeded) {
        notify("无法将素材移到回收站")
        return
      }
      // Only rows the server confirmed leave the grid; a partial chunk
      // failure keeps the rest selectable and says so.
      const movedIds = ids.filter(id => !outcome.failedIds.includes(id))
      const moved = new Set(movedIds)
      // A note typed for an image that is now in the Trash is not kept, and a
      // retry offered for it no longer writes.
      for (const id of movedIds) assetNoteDrafts.forget(originProject, id)
      // The viewer is the one place that keeps going: when it shows a card
      // that just left, it steps to the card that takes its place instead of
      // closing (the gallery never sees the in-between state, the rows and the
      // new picture change in one batch).
      closedViewer = (await settleRemoval(moved, startIds, scope)).closed
      // A partial failure still offers undo for the rows that did move. The
      // toast rides over the viewer when it stays open, so undo stays in reach.
      notifyWithAction(outcome.failed
        ? (movedIds.length === 1
            ? fillNamed("已将 1 个素材移到回收站，{failed} 个无法移动", { failed: outcome.failed })
            : fillNamed("已将 {count} 个素材移到回收站，{failed} 个无法移动", { count: movedIds.length, failed: outcome.failed }))
        : (movedIds.length === 1 ? tr("已将 1 个素材移到回收站") : fillNamed("已将 {count} 个素材移到回收站", { count: movedIds.length })), {
        label: tr("撤销"),
        run: () => { void undoTrashMove(originProject, movedIds) },
      }, 6000, previewRef.current && !closedViewer)
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)) }
    finally { endViewerOp(op) }
  }
  // Undo for a move-to-trash: restore exactly the ids the server confirmed
  // moving, then reload whatever view is current (the user may have navigated
  // anywhere, or into another project, in the meantime).
  const undoTrashMove = async (originProject: string, ids: string[]) => {
    if (!ids.length) return
    try {
      const outcome = await restoreAssets(originProject, ids)
      for (const id of ids) if (!outcome.failedIds.includes(id)) removedLocallyRef.current.delete(id)
      // The viewer keeps its place: the restored rows come back through the
      // live sync, which merges them into the window as it is (a full reload
      // would cut the window back to what a first page holds).
      if (previewRef.current) scheduleSync()
      else refreshCurrentView()
      notifyBatchOutcome(ids.filter(id => !outcome.failedIds.includes(id)).length, outcome.failed, {
        single: "已恢复 1 个素材", multi: "已恢复 {count} 个素材",
        partialSingle: "已恢复 1 个素材，{failed} 个无法恢复", partialMulti: "已恢复 {count} 个素材，{failed} 个无法恢复",
        allFailed: "无法恢复素材",
      })
    } catch (error) { notify(errorMessage(error, language)) }
  }
  // 不再提醒 only skips plain moves: a selection holding a stack card takes
  // every member with it, so it always confirms.
  // The confirmation counts what will really move. A stack card stands for
  // every member the server lists for it — also when the card sits on a page
  // that is not loaded — so a selection with stacks is resolved first and the
  // dialog opens only with the exact number. Its target (ids and wording) is
  // fixed here: later changes to the selection or the list do not move it.
  const openDeleteConfirm = (ids: string[]) => {
    const names = new Map(assets.map(card => [card.id, { name: card.name }]))
    setDeleteTargetIds(ids)
    setDeleteSubjectNow(deleteSubject(ids, names))
    setDeleting(true)
  }
  // In the viewer the three entries (toolbar, Delete key, menu) belong to the
  // picture on screen. A menu opened on a picture that is no longer the one on
  // screen has no say: its frozen target must be that picture.
  const viewerEntryTarget = (targetIds?: string[]): { asset: MosaAsset | null; blocked: boolean } => {
    if (!previewRef.current) return { asset: null, blocked: false }
    const target = viewerActionTarget()
    if (!target) return { asset: null, blocked: true }
    if (targetIds?.length && !(targetIds.length === 1 && targetIds[0] === target.id)) return { asset: null, blocked: true }
    return { asset: target, blocked: false }
  }
  // Confirming acts on what the dialog was opened for, and only while that is
  // still the picture on screen in the same viewing session: otherwise the
  // confirmation is withdrawn, never re-pointed.
  const confirmDelete = async () => {
    const frozen = deleteViewerRef.current
    if (frozen) {
      const shown = viewerShownAsset()
      if (!previewRef.current || viewerSessionRef.current !== frozen.session || !shown || shown.id !== frozen.assetId) {
        setDeleting(false)
        return
      }
    }
    await remove(deleteTargetIds, true)
  }
  const requestDelete = (targetIds?: string[]) => {
    const { asset: viewerShown, blocked } = viewerEntryTarget(targetIds)
    if (blocked) return
    setMenu(null)
    // A card menu that is still on its way must not open over the dialog.
    menuRequestRef.current += 1
    const request = ++deleteRequestRef.current
    deleteViewerRef.current = viewerShown ? { session: viewerSessionRef.current, assetId: viewerShown.id } : null
    if (!cardsLiveNow()) return
    const ids = viewerShown ? [viewerShown.id]
      : targetIds?.length ? [...targetIds] : [...logicalSelection(selectionRef.current.selectedIds, selectionRef.current.selected)]
    if (!ids.length) return
    const { plainIds, stackIds } = splitSelectionStacks(ids)
    if (!stackIds.length) {
      if (skipConfirm) void remove(ids)
      else openDeleteConfirm(ids)
      return
    }
    const moment = currentMenuMoment()
    void (async () => {
      try {
        const members = new Map<string, string[]>()
        await Promise.all(stackIds.map(async id => { members.set(id, await listStackMemberIds(project, id)) }))
        // A newer request, another view or another selection voids this one.
        if (request !== deleteRequestRef.current || !menuTargetStillValid(moment, currentMenuMoment())) return
        const expanded = expandDeleteTargets(plainIds, stackIds, members)
        // A stack that lists no members (emptied elsewhere) leaves nothing to
        // delete: say so instead of opening a "0 items" confirmation.
        if (!expanded.length) { notify(language === "zh" ? "没有可删除的素材" : "Nothing to delete"); return }
        openDeleteConfirm(expanded)
      } catch (error) { notify(errorMessage(error, language)) }
    })()
  }
  // Restore the selection (or just the focused asset when nothing else is
  // selected) back into the library; confirmed rows leave the trash view.
  const restoreSelection = async (targetIds?: string[], clicked?: MosaAsset) => {
    // The viewer restores the picture it shows, not the batch picked before it opened.
    const { asset: viewerShown, blocked } = viewerEntryTarget(targetIds)
    if (blocked) return
    const ids = viewerShown ? [viewerShown.id]
      : targetIds?.length ? [...targetIds] : selectionIds.length ? [...selectionIds] : asset ? [asset.id] : []
    if (!ids.length) return
    const op = viewerShown ? beginViewerOp(viewerShown.id) : null
    const scope = removalScope()
    const startIds = assetsRef.current.map(item => item.id)
    try {
      const outcome = await restoreAssets(clicked?.project_id ?? asset?.project_id ?? project, ids)
      setMenu(null)
      const restored = new Set(ids.filter(id => !outcome.failedIds.includes(id)))
      // Restored out of the trash view: the viewer steps to the picture that
      // takes its place, like a delete does.
      if (viewerShown) { if (restored.size) await settleRemoval(restored, startIds, scope) }
      else applySelection([], "")
      notifyBatchOutcome(restored.size, outcome.failed, {
        single: "已恢复 1 个素材", multi: "已恢复 {count} 个素材",
        partialSingle: "已恢复 1 个素材，{failed} 个无法恢复", partialMulti: "已恢复 {count} 个素材，{failed} 个无法恢复",
        allFailed: "无法恢复素材",
      })
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)) }
    finally { endViewerOp(op) }
  }
  // A video the viewer is playing holds its file open, which blocks deleting
  // it (Windows refuses). Before the request the viewer lets go of the media:
  // the player is taken off the stage and its source cleared. A picture needs
  // none of this, so the viewer stays on it until the server has answered.
  const releaseViewerMedia = async (assetId: string) => {
    flushSync(() => setReleasedMediaId(assetId))
    document.querySelectorAll<HTMLVideoElement>(".image-viewer video").forEach(video => { video.pause(); video.removeAttribute("src"); video.load() })
    await new Promise(resolve => window.setTimeout(resolve, 0))
  }
  // Permanent delete from trash. The viewer steps off a victim only once the
  // server has confirmed it (a refusal leaves it where it was); a playing
  // video is released first.
  const confirmPermanentDelete = async () => {
    const ids = permanentDeleteIds || []
    setPermanentDeleteIds(null)
    if (!ids.length) return
    let viewerShown: MosaAsset | null = null
    if (previewRef.current) {
      const entry = viewerEntryTarget(ids)
      if (entry.blocked || !entry.asset) return
      viewerShown = entry.asset
    }
    const op = viewerShown ? beginViewerOp(viewerShown.id) : null
    const scope = removalScope()
    const startIds = assetsRef.current.map(item => item.id)
    let released = false
    try {
      if (viewerShown?.mediaKind === "video") { released = true; await releaseViewerMedia(viewerShown.id) }
      const outcome = await permanentlyDeleteAssets(scope.project, ids)
      if (!outcome.succeeded) { notify("无法永久删除素材"); return }
      const deleted = new Set(ids.filter(id => !outcome.failedIds.includes(id)))
      for (const id of deleted) assetNoteDrafts.forget(scope.project, id)
      await settleRemoval(deleted, startIds, scope)
      notifyBatchOutcome(deleted.size, outcome.failed, {
        single: "已永久删除 1 个素材", multi: "已永久删除 {count} 个素材",
        partialSingle: "已永久删除 1 个素材，{failed} 个无法删除", partialMulti: "已永久删除 {count} 个素材，{failed} 个无法删除",
        allFailed: "无法永久删除素材",
      })
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)) }
    finally {
      if (released) setReleasedMediaId("")
      endViewerOp(op)
    }
  }
  const confirmEmptyTrash = async () => {
    setEmptyTrashConfirm(false)
    try {
      const result = await emptyTrash(project)
      const failedCount = Array.isArray(result.failed) ? result.failed.length : 0
      if (result.partial) notify(failedCount === 1
        ? tr("1 个素材无法永久删除，将稍后重试")
        : fillNamed("{count} 个素材无法永久删除，将稍后重试", { count: failedCount }))
      else notify("已清空回收站")
      applySelection([], "")
      // Every card on screen was in the Trash: whatever draft they carried goes with them.
      for (const gone of assetsRef.current) assetNoteDrafts.forget(gone.project_id, gone.id)
      setAssets([])
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)) }
  }
  const assignGroup = (name: string) => {
    if (!asset || !cardsLiveNow()) return
    setAssetsGroup(asset.project_id, [asset.id], name)
      .then(outcome => {
        if (!outcome.succeeded) { notify(name ? fillNamed("无法将素材移到「{group}」", { group: name }) : "无法将素材移出分组"); return }
        setAssets(old => old.map(a => a.id === asset.id ? { ...a, group: name } : a))
        notify(name ? fillNamed("已将 1 个素材移到「{group}」", { group: name }) : "已将 1 个素材移出分组")
        scheduleSync()
      })
      .catch(error => notify(errorMessage(error, language)))
  }
  // A card's texts are prefixes (MosaAsset.complete): copies read the
  // complete row. One still loading it gives way to any clipboard write made
  // in the meantime (a later copy, another card, another project).
  const copyCompleteText = async (
    target: MosaAsset,
    pick: (full: MosaAsset) => string,
    notices: { done: string; empty: string; failed: string },
  ) => {
    // Project switches and every other write in the window (writeText,
    // images, files, the web copy event, the version canvas, settings cards:
    // desktop.ts takeClipboardTurn) move the turn on.
    const turn = takeClipboardTurn("prepare")
    // A menu's card is only where to look: the row as it is now is read, and
    // read again when its texts are from before the library changed.
    const current = assetsRef.current.find(item => item.id === target.id && item.project_id === target.project_id) ?? target
    let full: MosaAsset
    try { full = await loadCompleteAsset(textIsCurrent(current) || !current.complete ? current : { ...current, complete: false }) }
    catch { if (isClipboardTurn(turn)) notify(notices.failed); return }
    if (!isClipboardTurn(turn)) return
    const text = pick(full)
    if (!text) { notify(notices.empty); return }
    try { await writeText(text, turn) } catch { if (isClipboardTurn(turn)) notify(notices.failed); return }
    if (isClipboardTurn(turn)) notify(notices.done)
  }
  // A card's empty prefix says nothing about the whole prompt; only a
  // complete row's does.
  const copyAssetPrompt = (target: MosaAsset | null | undefined) => {
    if (!target || (target.complete && !target.prompt)) { notify("此素材没有提示词记录"); return }
    void copyCompleteText(target, full => full.prompt, { done: "已复制提示词", empty: "此素材没有提示词记录", failed: "无法复制提示词" })
  }
  // `target` is the card a menu was opened on; without one it is the inspected card.
  const copyImage = async (target: MosaAsset | undefined = asset) => {
    if (!target) return
    const api = desktopAPI()
    const turn = takeClipboardTurn(api?.writeClipboardImage && target.image_path ? undefined : "prepare")
    try {
      if (api?.writeClipboardImage && target.image_path) {
        const result = await api.writeClipboardImage(target.image_path)
        if (!isClipboardTurn(turn) || result?.reason === "superseded") return
        if (!result?.ok) { notify("无法复制图片"); return }
      } else {
        const response = await fetch(target.preview_url || target.image_url, { credentials: "same-origin" })
        const blob = await response.blob()
        // A copy made while the picture downloaded wins.
        if (!isClipboardTurn(turn)) return
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
      }
      if (isClipboardTurn(turn)) notify("已复制图片")
    } catch { if (isClipboardTurn(turn)) notify("无法复制图片") }
  }
  // Menu commands pass their frozen targets. Keyboard and native clipboard
  // events use the displayed picture in the viewer, even after Select All.
  // Only gallery cards expand a stack to the files of all its members.
  const copySelection = (ids = selectionIds, clicked?: MosaAsset) => {
    const target = preview ? clicked ?? viewerShownAsset() : clicked
    if (preview && !target) return
    cutIdsRef.current = []
    if (target && (preview || ids.length === 1) && !desktopAPI()?.writeClipboardFiles) void copyImage(target)
    else if (preview && target) void copyFiles(limit => stackFilePaths([{ kind: "asset", path: target.image_path }], undefined, limit))
    else void copyFiles(limit => batchFilePaths(ids, { limit }))
  }
  const cutSelection = (frozenIds?: string[]) => {
    let ids = frozenIds ?? selectionIds
    if (preview && !frozenIds) {
      const shown = viewerShownAsset()
      if (!shown) return false
      ids = [shown.id]
    }
    if (active === "回收站" || !ids.length || splitSelectionStacks(ids).stackIds.length) return false
    cutIdsRef.current = [...ids]
    notify(ids.length === 1 ? tr("已剪切 1 个素材") : fillNamed("已剪切 {count} 个素材", { count: ids.length }))
    return true
  }
  // Several files onto the system clipboard (task 198): what pastes into
  // Finder, Explorer, chat apps and web pages as that many files. The card
  // menu's 复制文件 uses it for one card too; only a plain browser (no file
  // clipboard) falls back to copyImage's pixels.
  const copyFiles = async (collect: (limit: number) => Promise<{ paths: string[]; overLimit: boolean }>) => {
    const api = desktopAPI()
    if (!api?.writeClipboardFiles) return
    const turn = takeClipboardTurn("prepare")
    try {
      const { paths, overLimit } = await collect(NATIVE_DRAG_MAX_FILES)
      // A copy made while the paths were collected wins.
      if (!isClipboardTurn(turn)) return
      const result = paths.length ? await api.writeClipboardFiles(paths) : null
      if (!isClipboardTurn(turn) || result?.reason === "superseded") return
      const count = Number(result?.count) || 0
      if (!result?.ok || !count) { notify("无法复制文件"); return }
      const skipped = Number(result.skipped) || 0
      if (overLimit) notify(count === 1
        ? fillNamed("已复制前 1 个素材，单次最多复制 {limit} 个", { limit: NATIVE_DRAG_MAX_FILES })
        : fillNamed("已复制前 {count} 个素材，单次最多复制 {limit} 个", { limit: NATIVE_DRAG_MAX_FILES, count }))
      else if (skipped) notify(count === 1
        ? fillNamed("已复制 1 个素材，{skipped} 个无法复制", { skipped })
        : fillNamed("已复制 {count} 个素材，{skipped} 个无法复制", { count, skipped }))
      else notify(count === 1 ? tr("已复制 1 个素材") : fillNamed("已复制 {count} 个素材", { count }))
    } catch { if (isClipboardTurn(turn)) notify("无法复制文件") }
  }
  // Paths as text, one per line, same order and expansion as the files.
  const copyPaths = async (collect: () => Promise<{ paths: string[] }>) => {
    const turn = takeClipboardTurn("prepare")
    try {
      const { paths } = await collect()
      // A copy made while the paths were collected wins.
      if (!isClipboardTurn(turn)) return
      if (!paths.length) { notify("无法复制路径"); return }
      await writeText(paths.join("\n"), turn)
      if (!isClipboardTurn(turn)) return
      notify(paths.length === 1 ? tr("已复制 1 条路径") : fillNamed("已复制 {count} 条路径", { count: paths.length }))
    } catch { if (isClipboardTurn(turn)) notify("无法复制路径") }
  }
  const exportAsset = (target: MosaAsset | undefined = asset) => {
    if (!target) return
    const link = document.createElement("a")
    link.href = target.image_url
    link.download = target.name
    if (/\.svgz$/i.test(link.pathname)) {
      const params = new URLSearchParams(link.search)
      params.set("download", "1")
      link.search = params.toString()
      if (!/\.svgz$/i.test(link.download)) link.download += ".svgz"
    }
    document.body.appendChild(link)
    link.click()
    link.remove()
  }
  const revealAssetPath = async (target: MosaAsset | null = asset) => {
    if (!target) return
    try {
      await openLibraryFolder(target.image_path, true)
      return
    } catch { /* fall through to copying the path */ }
    try {
      await writeText(target.image_path || target.image_url)
      notify("无法打开所在位置，已复制路径")
    } catch { notify("无法打开此位置") }
  }

  // ===== Context menu: open helpers, shared paste, action dispatch =====

  // Translate the builder's Chinese source labels once at open time (and fill
  // the {count} placeholders the selection heading and trash labels carry);
  // the renderer just prints the labels.
  const translateMenuEntries = (entries: MenuEntry[], selectionCount: number): MenuEntry[] =>
    entries.map(entry => {
      if (entry.kind === "item") {
        const submenu = entry.submenu ? translateMenuEntries(entry.submenu, selectionCount) : undefined
        // 任务 359 返工 1（MENU-03b）：raw 条目的 label 是用户起的名字（分组名），
        // 不是界面文案——不翻译、不填 {count}，原样保留。
        if (entry.raw) return { ...entry, submenu }
        // 任务 359（MENU-02b/02d）：多选的英文用复数（enLabel），中文同文。
        const label = entry.enLabel && language === "en" ? entry.enLabel : entry.label
        return { ...entry, label: fillNamed(label, { count: selectionCount }), submenu }
      }
      if (entry.kind === "heading") return { ...entry, label: fillNamed(entry.label, { count: selectionCount }) }
      return entry
    })

  const menuGroups = () => (navigation?.groups || []).map(item => ({ name: item.name, color: item.color }))
  // 任务 459：右键菜单学习库子菜单的数据。开关关着时返回 undefined——图片、
  // 堆叠、分组菜单里学习库那一项整段不出现；开着但一个学习库都没有时给空
  // 数组，子菜单只剩「新建学习库…」。
  const learningLibraryMenuEntries = () => {
    if (!LEARNING_LIBRARY_ENTRY) return undefined
    return (navigation?.learningLibraries || []).map(entry => ({ id: entry.id, name: entry.name }))
  }
  // 任务 459：加入/移出学习库的计数提示条（句式照 DESIGN.md 文案一节）。
  // added>0 主句 + 已在其中的接一句 + 视频跳过接一句；全都已在给单句；只有
  // 视频被跳过时整条就是视频句；什么都没发生（候选全失效）不出提示条。
  const learningLibraryAddedMessage = (outcome: { added: number; alreadyIn: number; skippedVideos: number }, libraryName: string) => {
    if (outcome.added > 0) {
      let text = fillNamed("已将 {n} 个素材加入「{name}」", { n: outcome.added, name: libraryName })
      if (outcome.alreadyIn) text += fillNamed("，{m} 个已在其中", { m: outcome.alreadyIn })
      if (outcome.skippedVideos) text += fillNamed("，{k} 个视频未加入", { k: outcome.skippedVideos })
      return text
    }
    if (outcome.alreadyIn > 0) return fillNamed("{m} 个素材已在「{name}」中", { m: outcome.alreadyIn, name: libraryName })
    if (outcome.skippedVideos > 0) return fillNamed("{k} 个视频未加入", { k: outcome.skippedVideos })
    return ""
  }
  // 任务 459：失败句「无法 X」，有原因的放句末括号（错误码 → 人话）。
  const learningLibraryFailureText = (base: string, error: unknown) => {
    const code = (error as { code?: string } | null)?.code || ""
    const reason = code === "LEARNING_LIBRARY_NAME_TAKEN" ? tr("已有同名的学习库")
      : code === "LEARNING_LIBRARY_NOT_FOUND" ? tr("学习库不存在") : ""
    return reason ? `${base}（${reason}）` : base
  }
  const isMacPlatform = () => navigator.platform.startsWith("Mac")

  // Right-clicking outside the multi-selection targets the clicked card
  // alone; inside it, the whole selection stays the action target.
  // UI 审查 11-16：只有一张图的版本树在画布里连不了线，是死路；「查看版本树」
  // 只给能排出两张以上的图，回收站里也不给。按画布自己的算法数，取不到记录（或超过 400ms）就不给。
  const canvasHasTree = async (clicked: MosaAsset): Promise<boolean> => {
    const history = await Promise.race([
      fetchAssetGenerationHistory(project, clicked.id).catch(() => null),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 400)),
    ])
    return versionCanvasOffered(history, clicked, scope)
  }

  // What a menu acts on is fixed when it is requested: the clicked card, the
  // batch it stands for, the view and the selection revision of that moment.
  // The menu may open a moment later (the version-tree probe below) or stay
  // open while something else is selected; whichever it is, its actions use
  // only this snapshot, and a changed view or selection voids the menu — it
  // is closed or never opened, never re-pointed at the new selection.
  const currentMenuMoment = () => ({ viewKey: viewKeyRef.current, selectionRevision: selectionRevisionRef.current })
  const openAssetMenu = async (clicked: MosaAsset, x: number, y: number) => {
    if (!cardsLiveNow()) return
    const request = ++menuRequestRef.current
    const inViewer = previewRef.current
    const frozenTarget = captureMenuTarget({
      project, ...currentMenuMoment(), clickedId: clicked.id,
      // The viewer's menu is about the picture on screen alone.
      selectionIds: !inViewer && selectedIds.includes(clicked.id) ? batchIds : [clicked.id],
    })
    const ids = frozenTarget.ids
    let offerCanvas = false
    if (VERSION_CANVAS_ENTRY && scope !== "trash" && ids.length === 1) {
      const shown = historyForAsset(generationHistory, clicked.id)
      const inspected = secondaryLoadRef.current
      if (shown) {
        offerCanvas = versionCanvasOffered(shown, clicked, scope)
      } else if (inspected?.key === `${project}\u0000${clicked.id}` && inspected.load.pending) {
        // The inspector is still on its way to this asset's lineage (it was
        // selected a moment ago): its read starts now instead of after the
        // beat, and the menu takes its answer under the same cap as the probe
        // below, so the menu holds the same entries however soon it was asked.
        inspected.load.flush()
        const history = await Promise.race([
          inspected.load.historyAnswer(),
          new Promise<null>(resolve => setTimeout(() => resolve(null), 400)),
        ])
        if (request !== menuRequestRef.current || !menuTargetStillValid(frozenTarget, currentMenuMoment())) return
        offerCanvas = versionCanvasOffered(history, clicked, scope)
      } else {
        offerCanvas = await canvasHasTree(clicked)
        if (request !== menuRequestRef.current || !menuTargetStillValid(frozenTarget, currentMenuMoment())) return
      }
    }
    const loaded = assets.filter(entry => ids.includes(entry.id))
    const ctx: MenuContext = {
      target: "asset",
      inViewer,
      scope: active === "回收站" ? "trash" : "all",
      selectionCount: ids.length,
      selectionHasStacks: splitSelectionStacks(ids).stackIds.length > 0,
      anyGrouped: ids.length > 1
        ? loaded.some(entry => Boolean(entry.group)) || loaded.length !== ids.length
        : Boolean(clicked.group),
      favorite: Boolean(clicked.favorite),
      insideStackId: stackId || null,
      cutActive: cutIdsRef.current.length > 0,
      groups: menuGroups(),
      pageTotal: pageTotal ?? assets.length,
      isMac: isMacPlatform(),
      trashCount: navigation?.trash ?? 0,
      canCopyFiles: typeof desktopAPI()?.writeClipboardFiles === "function",
      // Asset and stack-card menus never offer paste-to-import: the blank-area
      // menus own it (task 239).
      clipboardImportable: false,
      unorganizedView: scope === "unorganized",
      versionCanvas: offerCanvas,
      learningLibraries: learningLibraryMenuEntries(),
      learningLibraryView: Boolean(learningLibraryId),
    }
    const entries = translateMenuEntries(buildContextMenu(ctx), ctx.selectionCount)
    setMenu({ x, y, entries, target: "asset", selectionCount: ctx.selectionCount, stackId: "", stackName: "", stackCount: 0, frozen: { target: frozenTarget, asset: clicked } })
  }

  // Right-clicking a stack card never changes the selection: the menu acts on
  // this stack alone, so its target rides along in the menu state.
  const openStackMenu = (stack: NonNullable<MosaAsset["stack"]>, cardName: string, x: number, y: number) => {
    if (!cardsLiveNow()) return
    menuRequestRef.current += 1
    const ctx: MenuContext = {
      target: "stack",
      inViewer: false,
      scope: "all",
      selectionCount: 0,
      selectionHasStacks: false,
      anyGrouped: false,
      favorite: false,
      insideStackId: null,
      cutActive: cutIdsRef.current.length > 0,
      groups: menuGroups(),
      pageTotal: assets.length,
      isMac: isMacPlatform(),
      trashCount: navigation?.trash ?? 0,
      canCopyFiles: typeof desktopAPI()?.writeClipboardFiles === "function",
      clipboardImportable: false,
      unorganizedView: scope === "unorganized",
      learningLibraries: learningLibraryMenuEntries(),
    }
    const entries = translateMenuEntries(buildContextMenu(ctx), 0)
    setMenu({ x, y, entries, target: "stack", selectionCount: 0, stackId: stack.id, stackName: stack.name || cardName, stackCount: stack.count, frozen: { target: { project, ...currentMenuMoment(), assetId: "", ids: [] } } })
  }

  const openBlankMenu = (x: number, y: number) => {
    if (!cardsLiveNow()) return
    menuRequestRef.current += 1
    const inStack = Boolean(stackId)
    // Task 239: with a pending cut the blank-area 粘贴 moves the cut assets
    // (id "paste"); otherwise, when the main process reports importable
    // clipboard content, it offers paste-import. The clipboard query is
    // async — the menu opens without the entry and patches itself in when
    // the answer is yes; it never waits for the query.
    const api = desktopAPI()
    const clipboardImportable = active !== "回收站"
      && typeof api?.clipboardImportable === "function"
      && typeof api?.pasteFromClipboard === "function"
    const ctx: MenuContext = {
      target: inStack ? "stack-blank" : "gallery-blank",
      inViewer: false,
      scope: active === "回收站" ? "trash" : "all",
      selectionCount: 0,
      selectionHasStacks: false,
      anyGrouped: false,
      favorite: false,
      insideStackId: stackId || null,
      cutActive: cutIdsRef.current.length > 0,
      groups: menuGroups(),
      pageTotal: pageTotal ?? assets.length,
      isMac: isMacPlatform(),
      trashCount: navigation?.trash ?? 0,
      canCopyFiles: typeof api?.writeClipboardFiles === "function",
      clipboardImportable: false,
      unorganizedView: false,
    }
    const entries = translateMenuEntries(buildContextMenu(ctx), 0)
    // An empty builder result (stack surfaces inside the trash) opens nothing.
    if (!entries.length) return
    setMenu({ x, y, entries, target: ctx.target, selectionCount: 0, stackId, stackName, stackCount: assets.length, frozen: { target: { project, ...currentMenuMoment(), assetId: "", ids: [] } } })
    if (!clipboardImportable || !api) return
    const token = ++blankMenuTokenRef.current
    api.clipboardImportable!().then(importable => {
      if (!importable) return
      setMenu(current => {
        if (!current || current.target !== ctx.target || blankMenuTokenRef.current !== token) return current
        return { ...current, entries: translateMenuEntries(buildContextMenu({ ...ctx, clipboardImportable: true }), 0) }
      })
    }).catch(() => {})
  }

  const openGroupMenu = (name: string, x: number, y: number) => {
    menuRequestRef.current += 1
    const names = (navigation?.groups || []).map(item => item.name)
    const entries = translateMenuEntries(buildGroupMenu({
      index: names.indexOf(name), groupCount: names.length, exporting: Boolean(exportingGroup),
      learningLibraries: learningLibraryMenuEntries(),
    }), 0)
    setMenu({ x, y, entries, target: "group", selectionCount: 0, stackId: "", stackName: "", stackCount: 0, groupName: name })
  }

  // Pinterest Pin（卡片或查看器里）的右键菜单：打开、复制图片和链接，不存内容。
  const openPinterestPinMenu = (pin: PinterestPin, x: number, y: number, inViewer: boolean) => {
    menuRequestRef.current += 1
    const canCopyImage = canCopyPinterestImage(pin, typeof desktopAPI()?.writeClipboardRemoteImage === "function")
    const entries = translateMenuEntries(buildPinterestPinMenu({ inViewer, hasLink: Boolean(pin.link), canCopyImage }), 0)
    setMenu({ x, y, entries, target: "pinterest-pin", selectionCount: 0, stackId: "", stackName: "", stackCount: 0, pin })
  }
  const runPinterestPinMenuAction = (pin: PinterestPin, id: string) => {
    const open = (url: string) => {
      void openExternalPinterestLink(url).then(ok => { if (!ok) notify("无法打开链接") })
    }
    if (id === "pinterest-open-viewer") pinterestViewRef.current?.openPin(pin.id)
    else if (id === "pinterest-open-pin") open(pin.pin_url)
    else if (id === "pinterest-open-link" && pin.link) open(pin.link)
    else if (id === "pinterest-copy-image") {
      const url = pin.image?.url || pin.thumbnail?.url
      const copy = desktopAPI()?.writeClipboardRemoteImage
      if (!url || !copy) return
      cutIdsRef.current = []
      const turn = takeClipboardTurn()
      const report = (ok?: boolean) => {
        if (isClipboardTurn(turn)) notify(ok ? "已复制图片" : "无法复制图片")
      }
      copy(url).then(result => { if (result?.reason !== "superseded") report(result?.ok) }, () => report(false))
    }
    else if (id === "pinterest-copy-pin-link") {
      cutIdsRef.current = []
      writeText(pin.pin_url).then(() => notify("已复制 Pin 链接")).catch(() => notify("无法复制链接"))
    }
  }

  // 任务 459：侧栏学习库行的右键菜单（重命名 / 删除）。
  const openLearningLibraryMenu = (id: string, name: string, x: number, y: number) => {
    menuRequestRef.current += 1
    const entries = translateMenuEntries(buildLearningLibraryMenu(), 0)
    setMenu({ x, y, entries, target: "learning-library", selectionCount: 0, stackId: "", stackName: "", stackCount: 0, learningLibrary: { id, name } })
  }

  const runLearningLibraryMenuAction = (library: { id: string; name: string }, id: string) => {
    if (id === "learning-library-rename") {
      setLearningLibraryRename({ id: library.id, original: library.name, draft: library.name, error: "" })
    }
    else if (id === "learning-library-delete") setLearningLibraryDeleteConfirm({ id: library.id, name: library.name })
  }

  // Sidebar group menu — every action reads the group the menu was opened on.
  const runGroupMenuAction = (name: string, id: string) => {
    if (id === "group-rename") setGroupRename({ original: name, draft: name })
    else if (id === "group-move-up" || id === "group-move-down") {
      const names = (navigation?.groups || []).map(item => item.name)
      const index = names.indexOf(name)
      const target = index + (id === "group-move-up" ? -1 : 1)
      if (index < 0 || target < 0 || target >= names.length) return
      ;[names[index], names[target]] = [names[target], names[index]]
      reorderGroups(project, names).then(scheduleSync).catch(error => notify(errorMessage(error, language)))
    }
    else if (id.startsWith("group-color:")) {
      recolorGroup(project, name, id.slice("group-color:".length)).then(scheduleSync).catch(error => notify(errorMessage(error, language)))
    }
    else if (id === "group-stats") {
      fetchGroupStats(project, name).then(result => setGroupStats({ name, values: result.stats })).catch(error => notify(errorMessage(error, language)))
    }
    else if (id === "group-export") {
      if (exportingGroup) return
      const originProject = project
      setExportingGroup(name)
      fetchRawGroupAssets(originProject, name).then(records => {
        const payload = { exportedAt: new Date().toISOString(), project: originProject, group: name,
          assets: records.map(sanitizeAssetForExport) }
        const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }))
        try {
          const link = document.createElement("a")
          link.href = url
          link.download = groupExportFilename(name)
          document.body.appendChild(link)
          link.click()
          link.remove()
          // Browsers can confirm manifest generation, but not a completed save.
          if (!desktopAPI()?.onExportResult) notifyExport(tr("已生成分组清单"))
        } finally { window.setTimeout(() => URL.revokeObjectURL(url), 30_000) }
      }).catch(error => notifyExport(errorMessage(error, language))).finally(() => setExportingGroup(""))
    }
    else if (id === "group-merge") {
      const other = navigation?.groups.find(item => item.name !== name)
      if (other) setGroupMerge({ source: name, target: other.name })
    }
    // 任务 459：整个分组的图（含堆叠成员）加入学习库，不挪动原分组。
    else if (id.startsWith("group-add-to-learning-library:")) {
      void runAddToLearningLibrary(id.slice("group-add-to-learning-library:".length), { groupName: name })
    }
    else if (id === "group-delete") setGroupDeleteConfirm(name)
  }

  // 任务 459：菜单与拖放共用的加入/移出。加入不挪动原分组和堆叠；移出只
  // 在学习库视图的菜单里出现。两种都靠通用同步刷新（侧栏数字和图墙）。
  const learningLibraryNameFor = (libraryId: string) =>
    (navigation?.learningLibraries || []).find(entry => entry.id === libraryId)?.name || ""
  const runAddToLearningLibrary = async (libraryId: string, source: { assetIds?: string[]; stackIds?: string[]; groupName?: string }) => {
    try {
      const outcome = await addAssetsToLearningLibrary(project, libraryId, source)
      const message = learningLibraryAddedMessage(outcome, learningLibraryNameFor(libraryId))
      if (message) notify(message)
      scheduleSync()
    } catch (error) {
      notify(learningLibraryFailureText("无法加入学习库", error))
    }
  }
  const runRemoveFromLearningLibrary = async (libraryId: string, assetIds: string[]) => {
    try {
      const outcome = await removeAssetsFromLearningLibrary(project, libraryId, assetIds)
      if (outcome.removed) {
        notify(fillNamed("已将 {n} 个素材移出「{name}」", { n: outcome.removed, name: learningLibraryNameFor(libraryId) }))
      }
      scheduleSync()
    } catch (error) {
      notify(learningLibraryFailureText("无法移出学习库", error))
    }
  }
  // 侧栏 + 号：只有新建，不带待加入的来源。
  const openLearningLibraryCreate = () => setLearningLibraryCreate({
    draft: `新学习库 ${(navigation?.learningLibraries || []).length + 1}`,
    error: "",
    pending: null,
  })
  // 学习库页顶栏：一行「{n} 张 · 来自 {m} 个分组」。n 跟侧栏数字走；m（来自
  // 几个分组）导航统计里没有，进学习库视图后随导航刷新取一次单库详情。
  const learnLibraryGroupCountRef = useRef(0)
  const learnLibraryHeader = (() => {
    const navLibrary = (navigation?.learningLibraries || []).find(entry => entry.id === learningLibraryId)
    if (!learningLibraryId || !navLibrary) return null
    return { count: navLibrary.count, groupCount: learnLibraryGroupCountRef.current }
  })()
  useEffect(() => {
    setLearnFilter(null)
    setLearnPendingCount(0)
  }, [project, learningLibraryId])
  useEffect(() => {
    if (!learningLibraryId) { setLearnLibraryNameEditing(false); return }
    let cancelled = false
    fetchLearningLibrary(project, learningLibraryId)
      .then(library => { if (!cancelled) learnLibraryGroupCountRef.current = library.groupCount || 0 })
      .catch(() => {})
    fetchLearningState(project, learningLibraryId)
      .then(data => { if (!cancelled) setLearnPendingCount(data.counts.pending || 0) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [project, learningLibraryId, navigation, learnMetaRefreshTick])
  const applyLearnFilter = (next: LearningFilter | null) => {
    suppressLearnAutoFocusRef.current = true
    setLearnFilter(next)
    applySelection([], "")
  }
  // 顶栏名字点一下就地改名：回车或失焦保存、Esc 取消；规则和失败提示同重命名。
  const commitLearnLibraryName = () => {
    setLearnLibraryNameEditing(false)
    if (!learningLibraryId) return
    const next = learnLibraryNameDraft.trim()
    const current = (navigation?.learningLibraries || []).find(entry => entry.id === learningLibraryId)?.name || ""
    if (!next || next === current) return
    renameLearningLibrary(project, learningLibraryId, next)
      .then(() => {
        notify(fillNamed("已将学习库重命名为「{name}」", { name: next }))
        scheduleSync()
      })
      .catch(error => notify(learningLibraryFailureText("无法重命名学习库", error)))
  }
  // 右栏页签：用户点了页签就照用户点的，直到下一次选择变化（effect 里重置）。
  const setLearnTabByUser = (tab: "guide" | "details") => {
    learnTabUserSetRef.current = true
    setLearnTab(tab)
  }
  // 默认「手册」；选中图片自动切「详情」，取消选择切回「手册」。用户自己点过
  // 页签时本 effect 仍会在下一次选择变化时重置回跟随选择。
  useEffect(() => {
    learnTabUserSetRef.current = false
    setLearnTab(selected ? "details" : "guide")
  }, [selected])

  // Shared paste: ⌘V and both menu paste entries move the cut ids into the
  // target stack, or back out to loose assets when the target is null.
  const pasteCut = (targetStackId: string | null) => {
    const ids = [...new Set(cutIdsRef.current)]
    if (!ids.length) return
    cutIdsRef.current = []
    moveAssetsToStack(project, ids, targetStackId)
      .then(outcome => {
        if (!outcome.succeeded) { notify("无法粘贴素材"); return }
        if (outcome.failed) {
          notify(targetStackId
            ? (outcome.succeeded === 1
                ? fillNamed("已将 1 个素材移到堆叠，{failed} 个无法移动", { failed: outcome.failed })
                : fillNamed("已将 {count} 个素材移到堆叠，{failed} 个无法移动", { count: outcome.succeeded, failed: outcome.failed }))
            : (outcome.succeeded === 1
                ? fillNamed("已将 1 个素材移出堆叠，{failed} 个无法移出", { failed: outcome.failed })
                : fillNamed("已将 {count} 个素材移出堆叠，{failed} 个无法移出", { count: outcome.succeeded, failed: outcome.failed })))
        } else {
          notify(targetStackId
            ? (outcome.succeeded === 1 ? tr("已将 1 个素材移到堆叠") : fillNamed("已将 {count} 个素材移到堆叠", { count: outcome.succeeded }))
            : (outcome.succeeded === 1 ? tr("已将 1 个素材移出堆叠") : fillNamed("已将 {count} 个素材移出堆叠", { count: outcome.succeeded })))
        }
        scheduleSync()
      })
      .catch(error => notify(errorMessage(error, language)))
  }

  // Batch group assignment for the asset menu (add via submenu, remove, and
  // the trash menu's flat add-to-group, which still needs the sidebar group).
  const assignSelectionToGroup = (name: string, ids: string[], targetProject: string) => {
    if (!ids.length) return
    assignBatchToGroup(targetProject, ids, name)
      .then(outcome => {
        if (!outcome.succeeded) { notify(name ? fillNamed("无法将素材移到「{group}」", { group: name }) : "无法将素材移出分组"); return }
        setSelectedIds([])
        notify(outcome.failed
          ? (name
              ? (outcome.succeeded === 1
                  ? fillNamed("已将 1 个素材移到「{group}」，{failed} 个无法移动", { group: name, failed: outcome.failed })
                  : fillNamed("已将 {count} 个素材移到「{group}」，{failed} 个无法移动", { count: outcome.succeeded, group: name, failed: outcome.failed }))
              : (outcome.succeeded === 1
                  ? fillNamed("已将 1 个素材移出分组，{failed} 个无法移出", { failed: outcome.failed })
                  : fillNamed("已将 {count} 个素材移出分组，{failed} 个无法移出", { count: outcome.succeeded, failed: outcome.failed })))
          : (name
              ? (outcome.succeeded === 1
                  ? fillNamed("已将 1 个素材移到「{group}」", { group: name })
                  : fillNamed("已将 {count} 个素材移到「{group}」", { count: outcome.succeeded, group: name }))
              : (outcome.succeeded === 1
                  ? "已将 1 个素材移出分组"
                  : fillNamed("已将 {count} 个素材移出分组", { count: outcome.succeeded }))))
        scheduleSync()
      })
      .catch(error => notify(errorMessage(error, language)))
  }

  // 标为已整理 (task 304): plain cards plus every member of each stack card,
  // whatever their state. The toast undo turns off only the curated flags this
  // call turned on. The grid loses the cards through the
  // library change event, so only the navigation counts refresh here.
  const markSorted = async (targetProject: string, plainIds: string[], stackIds: string[]) => {
    try {
      const members = await Promise.all(stackIds.map(id => listStackMemberIds(targetProject, id)))
      const ids = [...new Set([...plainIds, ...members.flat()])]
      if (!ids.length) return
      const { outcome, newlyOrganizedIds } = await setAssetsCurated(targetProject, ids, true)
      if (!outcome.succeeded) { notify("无法标为已整理"); return }
      clearBatchSelection()
      const text = outcome.failed
        ? fillNamed("已将 {count} 个素材标为已整理，{failed} 个无法标记", { count: outcome.succeeded, failed: outcome.failed })
        : "已标为已整理"
      if (newlyOrganizedIds.length) {
        notifyWithAction(text, { label: tr("撤销"), run: () => { void undoMarkSorted(targetProject, newlyOrganizedIds) } })
      } else notify(text)
      scheduleSync()
    } catch (error) { notify(errorMessage(error, language)) }
  }
  const undoMarkSorted = async (targetProject: string, ids: string[]) => {
    try {
      const { outcome } = await setAssetsCurated(targetProject, ids, false)
      scheduleSync()
      notify(outcome.succeeded ? "已撤销" : "无法撤销")
    } catch (error) { notify(errorMessage(error, language)) }
  }

  const runMenuAction = (id: string) => {
    const target = menu
    setMenu(null)
    if (!target) return
    if (target.target === "group") { if (target.groupName) runGroupMenuAction(target.groupName, id); return }
    if (target.target === "learning-library") { if (target.learningLibrary) runLearningLibraryMenuAction(target.learningLibrary, id); return }
    if (target.target === "pinterest-pin") { if (target.pin) runPinterestPinMenuAction(target.pin, id); return }
    // The menu acts on what it was opened for. A view or selection that moved
    // since then voids it (the effect above normally closed it already).
    const frozen = target.frozen
    if (frozen && !menuTargetStillValid(frozen.target, currentMenuMoment())) return
    const ids = frozen && frozen.target.ids.length ? [...frozen.target.ids] : [...batchIds]
    // The card that was right-clicked (asset menus only).
    const clicked = frozen?.asset ?? asset
    // Asset menu
    if (id === "open-viewer") { if (clicked) focusAsset(clicked.id); setPreview(true) }
    else if (id === "open-version-canvas") {
      // The card's onContextMenu already focused the clicked asset.
      if (clicked) focusAsset(clicked.id)
      openVersionCanvas(clicked)
    }
    else if (id === "show-in-library") void showInLibrary(clicked)
    // 任务 389（中13 后半）：卡片右键菜单的「在访达中显示」与检视器里的
    // onOpenLocation 走同一个 revealAssetPath（openLibraryFolder，失败复制路径）。
    // asset 即右键那张：onContextMenu 在开菜单前已用 applySelection/focusAsset
    // 把焦点换到被右键的卡（App.tsx 卡片 onContextMenu 处）。
    else if (id === "reveal-in-folder") void revealAssetPath(clicked ?? null)
    else if (id === "copy-image") copySelection(ids, clicked)
    else if (id === "cut") cutSelection(ids)
    else if (id === "copy-prompt") copyAssetPrompt(clicked)
    else if (id === "copy-path" && ids.length > 1) void copyPaths(() => batchFilePaths(ids))
    else if (id === "copy-path") {
      if (!clicked) return
      writeText(clicked.image_path || clicked.image_url).then(() => notify("已复制路径")).catch(() => notify("无法复制路径"))
    }
    else if (id === "toggle-favorite") {
      if (ids.length > 1 && clicked) {
        const favoriting = !clicked.favorite
        setAssetsFavorite(clicked.project_id, ids, favoriting)
          .then(outcome => {
            if (!outcome.succeeded) { notify(favoriting ? "无法收藏素材" : "无法取消收藏"); return }
            setSelectedIds([])
            if (outcome.failed) {
              notify(outcome.succeeded === 1
                ? (favoriting
                    ? fillNamed("已收藏 1 个素材，{failed} 个无法收藏", { failed: outcome.failed })
                    : fillNamed("已取消收藏 1 个素材，{failed} 个无法取消收藏", { failed: outcome.failed }))
                : (favoriting
                    ? fillNamed("已收藏 {count} 个素材，{failed} 个无法收藏", { count: outcome.succeeded, failed: outcome.failed })
                    : fillNamed("已取消收藏 {count} 个素材，{failed} 个无法取消收藏", { count: outcome.succeeded, failed: outcome.failed })))
            }
            scheduleSync()
          })
          .catch(error => notify(errorMessage(error, language)))
      } else void toggleFavoriteOf(clicked)
    }
    else if (id === "add-to-group") {
      // The trash menu keeps the old flat entry: it still needs the group
      // picked in the sidebar.
      if (!group) { notify("请先在侧栏中选择或新建分组"); return }
      assignSelectionToGroup(group, ids, clicked?.project_id ?? project)
    }
    else if (id === "add-to-group:create" || id === "stack-add-to-group:create") {
      // Must be matched before the add-to-group: prefix or the ":create"
      // suffix would be taken for a literal group name.
      const forStack = id.startsWith("stack-")
      setGroupCreateError("")
      setGroupCreateWithSelection({
        target: forStack ? "stack" : "asset",
        targetStackId: forStack ? target.stackId : undefined,
        // The batch the menu was opened on, not whatever is selected when the
        // dialog is submitted.
        ids: forStack ? [] : ids,
        draft: `新分组 ${(navigation?.groups.length ?? 0) + 1}`,
      })
    }
    else if (id.startsWith("add-to-group:")) assignSelectionToGroup(id.slice("add-to-group:".length), ids, clicked?.project_id ?? project)
    else if (id === "remove-from-group") assignSelectionToGroup("", ids, clicked?.project_id ?? project)
    // 任务 459：加入学习库（所选里有堆叠时整叠加入）、移出学习库、三个入口
    // 的「新建学习库…」。三种来源共用同一个对话框，建好接着把来源加进去。
    // :create 必须先于 add-to-learning-library: 前缀匹配（否则 "create" 会被
    // 当成学习库 id）。
    else if (id === "add-to-learning-library:create" || id === "stack-add-to-learning-library:create" || id === "group-add-to-learning-library:create") {
      const pending = id.startsWith("stack-")
        ? { stackIds: target.stackId ? [target.stackId] : [] }
        : id.startsWith("group-")
          ? { groupName: target.groupName || "" }
          : (() => { const { plainIds, stackIds } = splitSelectionStacks(ids); return { assetIds: plainIds, stackIds } })()
      setLearningLibraryCreate({
        draft: `新学习库 ${(navigation?.learningLibraries || []).length + 1}`,
        error: "",
        pending,
      })
    }
    else if (id.startsWith("add-to-learning-library:")) {
      const { plainIds, stackIds } = splitSelectionStacks(ids)
      void runAddToLearningLibrary(id.slice("add-to-learning-library:".length), { assetIds: plainIds, stackIds })
    }
    else if (id === "remove-from-learning-library") {
      if (!learningLibraryId) return
      void runRemoveFromLearningLibrary(learningLibraryId, ids)
    }
    else if (id.startsWith("stack-add-to-learning-library:")) {
      void runAddToLearningLibrary(id.slice("stack-add-to-learning-library:".length), { stackIds: [target.stackId] })
    }
    else if (id.startsWith("group-add-to-learning-library:")) {
      void runAddToLearningLibrary(id.slice("group-add-to-learning-library:".length), { groupName: target.groupName || "" })
    }
    else if (id === "mark-sorted") {
      const { plainIds, stackIds } = splitSelectionStacks(ids)
      void markSorted(clicked?.project_id || project, plainIds, stackIds)
    }
    else if (id === "export") exportAsset(clicked)
    else if (id === "restore-selection") void restoreSelection(ids, clicked)
    else if (id === "permanent-delete") {
      if (previewRef.current && !viewerEntryTarget(ids).asset) return
      setPermanentDeleteIds(ids)
    }
    else if (id === "empty-trash") {
      if ((navigation?.trash ?? 0) > 0) setEmptyTrashConfirm(true)
    }
    else if (id === "move-to-trash") requestDelete(ids)
    else if (id === "remove-from-stack") {
      if (!stackId) return
      removeAssetsFromStack(project, stackId, ids)
        .then(() => {
          notify(ids.length === 1 ? tr("已将 1 个素材移出堆叠") : fillNamed("已将 {count} 个素材移出堆叠", { count: ids.length }))
          clearBatchSelection()
          scheduleSync()
        })
        .catch(error => notify(errorMessage(error, language)))
    }
    else if (id === "stack-selected") {
      createStack(project, ids, clicked?.id || ids[0] || "")
        .then(() => {
          notify(ids.length === 1 ? tr("已堆叠 1 个素材") : fillNamed("已堆叠 {count} 个素材", { count: ids.length }))
          applySelection([], "")
          scheduleSync()
        })
        .catch(error => notify(errorMessage(error, language)))
    }
    // Stack menu — every action reads the stack the menu was opened on.
    else if (id === "open-stack") goTo({ stackId: target.stackId, stackName: target.stackName })
    else if (id === "paste-into-stack") pasteCut(target.stackId)
    else if (id === "stack-copy-images") void copyFiles(limit => stackFilePaths([{ kind: "stack", stackId: target.stackId }], undefined, limit))
    else if (id === "stack-copy-paths") void copyPaths(() => stackFilePaths([{ kind: "stack", stackId: target.stackId }]))
    else if (id.startsWith("stack-add-to-group:")) {
      const groupName = id.slice("stack-add-to-group:".length)
      assignStackToGroup(project, target.stackId, groupName)
        .then(() => {
          notify(fillNamed("已将堆叠移到「{group}」", { group: groupName }))
          scheduleSync()
        })
        .catch(error => notify(errorMessage(error, language)))
    }
    else if (id === "stack-mark-sorted") void markSorted(project, [], [target.stackId])
    else if (id === "stack-remove-from-group") {
      assignStackToGroup(project, target.stackId, "")
        .then(() => {
          notify("已将堆叠移出分组")
          scheduleSync()
        })
        .catch(error => notify(errorMessage(error, language)))
    }
    else if (id === "rename-stack") setStackRename({ stackId: target.stackId, initialName: target.stackName, draft: target.stackName })
    else if (id === "dissolve-stack") setStackDissolveConfirm({ stackId: target.stackId, stackCount: target.stackCount })
    else if (id === "stack-move-to-trash") setStackTrashConfirm({ stackId: target.stackId, stackCount: target.stackCount })
    // Blank-area menus
    else if (id === "back-to-library") goTo({ stackId: "", stackName: "" })
    else if (id === "paste") pasteCut(target.target === "stack-blank" ? target.stackId : null)
    // Task 239: the main process performs one webContents.paste(); the window
    // paste listener above does the importing — ⌘V and the menu share one path.
    else if (id === "paste-import") void desktopAPI()?.pasteFromClipboard?.()
    else if (id === "create-group") createNamedGroup()
    else if (id === "select-all") void selectAllAcrossPages()
    // The user's 刷新 reads everything again, texts included.
    else if (id === "refresh" || id === "refresh-library") { notify("正在刷新…"); reloadWithFreshTexts() }
  }
  const showInLibrary = async (target: MosaAsset | undefined) => {
    if (!target) return
    // Only the clicked id is frozen. A filtered representative can change
    // stacks without a change to either the view or the selection.
    const moment = currentMenuMoment()
    const request = ++menuRequestRef.current
    const current = () => request === menuRequestRef.current && menuTargetStillValid(moment, currentMenuMoment())
    let card: MosaAsset | undefined
    try {
      const { rows, rowByAssetId } = await fetchGalleryRows({
        project, scope: "all", query: "", sort: sortOrder, mediaKind: "all",
      }, [target.id], null)
      if (!current()) return
      card = rows.find(row => row.id === rowByAssetId[target.id])
    } catch (error) {
      if (current()) notify(errorMessage(error, language))
      return
    }
    if (!card) return
    const destination = card.stack?.id || ""
    const name = card.stack ? card.stack.name || card.name : ""
    const type = destination ? "all" : assetType
    const switching = active !== "所有素材" || stackId !== destination || Boolean(debouncedQuery) || type !== assetType
    pendingInspectRef.current = switching ? target.id : ""
    goTo({ active: "所有素材", stackId: destination, stackName: name, query: "", assetType: type })
    if (!switching) applySelection([], target.id)
  }
  const addToActiveGroup = () => {
    if (!asset) return
    if (!group) { notify("请先在侧栏中选择或新建分组"); return }
    assignGroup(group)
  }
  const checkForUpdates = async () => {
    const api = desktopAPI()
    if (!api?.checkForUpdates) { notify("网页版请前往官网获取最新版本"); return }
    if (updateState.phase === "checking") return
    setUpdateState({ phase: "checking" })
    try {
      const result = await api.checkForUpdates(true)
      const state = mapUpdateResult(result ?? {})
      setUpdateState(state)
      if (state.phase === "current") {
        notify(tr("已是最新版本"))
      } else if (state.phase === "available") {
        notify(fill(tr("发现新版本 v{version}"), { version: state.latestVersion }))
      } else if (state.phase === "unavailable") {
        notify("请先将 GravityPort 移到「应用程序」文件夹，再更新")
      } else if (state.phase === "error") {
        notify("无法检查更新。请稍后重试。")
      }
    } catch (error) {
      setUpdateState({ phase: "error" })
      // 任务 359（S-01）：不再显示异常原文。
      notify("无法检查更新。请稍后重试。")
    }
  }
  // Task 302 — toast copy for the install-result table; every string already
  // exists in i18n, so the map stays inside the update handlers.
  const notifyInstallToast = (toast: "failed" | "current" | "move-to-applications") => {
    if (toast === "failed") notify("无法更新。请稍后重试。")
    else if (toast === "current") notify(tr("已是最新版本"))
    else if (toast === "move-to-applications") notify("请先将 GravityPort 移到「应用程序」文件夹，再更新")
  }
  // Leaves the downloading state for the clickable update button; a no-op once
  // the phase has moved on (e.g. the user cancelled while the call was in
  // flight). Shared by the install result, its catch and cancel.
  const exitDownloadingState = () =>
    setUpdateState(current => current.phase === "downloading"
      ? { phase: "available", latestVersion: current.latestVersion || "", publishedAt: current.publishedAt || "", canInstallInApp: current.canInstallInApp !== false, notes: current.notes }
      : current)
  const downloadAndInstallUpdate = async () => {
    const api = desktopAPI()
    if (!api?.downloadAndInstallUpdate) return
    if (updateState.phase === "downloading") return
    if (updateState.phase !== "available") return
    setUpdateState({ phase: "downloading", percent: 0, latestVersion: updateState.latestVersion, publishedAt: updateState.publishedAt, canInstallInApp: updateState.canInstallInApp, notes: updateState.notes })
    try {
      const feedback = installResultFeedback(await api.downloadAndInstallUpdate())
      if (feedback.installing) return
      if (feedback.nextPhase === "available") exitDownloadingState()
      else if (feedback.nextPhase === "current") setUpdateState({ phase: "current" })
      else setUpdateState({ phase: "unavailable", reason: "install-location-unsupported" })
      if (feedback.toast) notifyInstallToast(feedback.toast)
    } catch (error) {
      exitDownloadingState()
      notify("无法更新。请稍后重试。")
    }
  }
  // Task 231 — restart into the staged, verified update. The install flow
  // re-reads the manifest and re-verifies the package in the main process; on
  // success it relaunches the new version, so the promise only resolves when
  // something kept this window alive.
  const restartToUpdate = async () => {
    const api = desktopAPI()
    if (!api?.downloadAndInstallUpdate) return
    if (restartPending) return
    setRestartPending(true)
    try {
      const feedback = installResultFeedback(await api.downloadAndInstallUpdate())
      if (feedback.installing) return
      setRestartPending(false)
      if (feedback.toast) notifyInstallToast(feedback.toast)
    } catch {
      setRestartPending(false)
      notify("无法更新。请稍后重试。")
    }
  }
  // Task 253 — the one-line sidebar reminder above 「设置」. The label is
  // split around the version string so the number can carry its own weight
  // while the surrounding text truncates; everything the row shows comes from
  // the staged-update state, the click stays restartToUpdate.
  const updateReadyLine = (() => {
    if (!updateReady) return null
    const versionText = updateReady.version || ""
    const label = fill(tr("v{version} 已就绪"), { version: versionText })
    const at = versionText ? label.indexOf(versionText) : -1
    return {
      title: fill(tr("重启并更新到 v{version}"), { version: versionText }),
      head: at >= 0 ? label.slice(0, at) : label,
      versionText: at >= 0 ? versionText : "",
      tail: at >= 0 ? label.slice(at + versionText.length) : "",
    }
  })()
  const cancelUpdateDownload = () => {
    desktopAPI()?.cancelUpdateDownload?.()
    exitDownloadingState()
  }
  const openDownloadPage = () => {
    desktopAPI()?.openDownloadPage?.().then(result => {
      if (!result?.ok) notify("无法打开下载页面")
    }).catch(() => notify("无法打开下载页面"))
  }
  const changeLibraryLocation = async () => {
    const api = desktopAPI()
    if (!api?.changeLibraryLocation) { notify("存储位置仅可在桌面版中修改"); return }
    try {
      const result = await api.changeLibraryLocation()
      // 任务 359（HC-06）：桥接只返回 reason，不返回 error。用户在选文件夹
      // 时点「取消」不算失败、不提示；其余原因按 SET-05 统一句加括号原因。
      // 任务 367：兜底句也走 fillNamed（先 tr 再填），未知原因在英文界面下
      // 出 i18n.ts 里的英文整句，不再亮中文。
      if (result && result.ok === false) {
        const failureText = libraryLocationFailureText(result.reason, fillNamed)
        if (failureText === null) return
        notify(failureText)
        return
      }
      notify("已更改存储位置")
      // The library location itself moved: this is a different library, so a
      // full window reload (not an incremental sync) is the correct reaction.
      // Kept view lists belong to the old library; its revisions say nothing
      // about the new one.
      viewReturnCacheRef.current.clear()
      reloadWithFreshTexts()
    } catch {
      notify("无法更改存储位置")
    }
  }
  const openStorageLocation = async () => {
    const target = library?.libraryDir || library?.path || ""
    if (!target) return
    try {
      await openLibraryFolder(target)
      notify("已打开存储位置")
    } catch {
      try {
        await writeText(target)
        notify("无法打开存储位置，路径已复制")
      } catch { notify("无法打开存储位置。请手动复制路径。") }
    }
  }
  const createNamedGroup = () => {
    // The design's add-group affordance creates an untitled group and activates
    // it; the server owns uniqueness, so colliding auto names bump the index.
    const existing = navigation?.groups.length ?? 0
    const attempt = (index: number) => {
      const name = `新分组 ${index}`
      createGroup(project, name)
        .then(() => {
          setStackId("")
          setActive(`group:${name}`)
          setPreview(false)
          scheduleSync()
        })
        .catch((error: Error & { code?: string }) => {
          if (error?.code === "GROUP_ALREADY_EXISTS" && index < existing + 20) attempt(index + 1)
          else notify(errorMessage(error, language))
        })
    }
    attempt(existing + 1)
  }
  const versionBadge = health?.productVersion
    ? `${tr("版本")} ${health.productVersion}${health.distribution === "development" ? ` · ${tr("开发版")}` : ""}`
    : tr("版本")
  const assetPathTail = asset
    ? (asset.image_path || asset.image_url || "").split(/[\\/]/).pop() || ""
    : ""
  const shownPrompt = promptVariant === 2 ? asset?.prompt2 || "" : asset?.prompt || ""
  const sourceInfo = asset ? describeSource(asset, language) : null
  const headerLine = sourceInfo ? inspectorHeaderLine(sourceInfo, tr) : ""
  const promptNoticeInfo = asset ? promptNotice(asset) : null
  const trashReasonInfo = asset ? trashReasonNotice(asset) : null
  // Never draft from a card's prefix: saving it would cut the prompt. A card
  // row waits for its complete row (awaitingComplete).
  const startPromptEdit = () => {
    if (!asset) return
    if (textIsCurrent(asset)) { setAwaitingComplete(null); beginPromptEdit(asset); return }
    setAwaitingComplete({ action: "edit-prompt", project: asset.project_id, assetId: asset.id })
  }
  const savePrompt = () => {
    const target = promptEdit
    if (!target || savingPromptId === target.assetId) return
    // The write goes to the bound asset only; if that asset is no longer the
    // one on screen the editor is already gone and there is nothing to save.
    const current = resolvePromptSaveTarget(target, assetsRef.current)
    if (!current) { setPromptEdit(null); return }
    const next = target.draft.trim()
    // Nothing typed (the draft is still the prompt it started from), or the
    // library already says this: no write. An untouched draft never puts an
    // older prompt back over one that changed meanwhile.
    if (target.draft === target.base || (current.complete && next === current.prompt)) { setPromptEdit(null); return }
    setSavingPromptId(target.assetId)
    updateAssetMetadata(target.project, target.assetId, { prompt: next }).then(updated => {
      setAssets(old => old.map(a => a.id === updated.id ? mergeDetailAnswer(a, updated) : a))
      setPromptEdit(old => old && old.assetId === target.assetId && old.project === target.project ? null : old)
      notify("已保存")
    }).catch(() => notify("无法保存提示词")).finally(() => {
      setSavingPromptId(old => old === target.assetId ? null : old)
    })
  }
  // 任务 359（MAIN-27aj）：版本树 / 版本历史的日期与摘要行用同一个本地化格式。
  const timeLabel = (value?: string) => {
    if (!value) return ""
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return value.slice(0, 10)
    return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en", { year: "numeric", month: "short", day: "numeric" }).format(date)
  }
  // The loading or error state of the gallery. With the previous view's cards
  // still on screen (cardsStale) it floats over them instead of sitting under
  // the last card, where a long list would hide it.
  const viewStatus = loading
    ? <div className="empty-state" role="status">{tr("正在加载…")}</div>
    : loadError ? (() => {
      // 任务 359（EMPTY-02）：固定句在渲染时翻译；版本不一致不显示
      // 「重试」（再试还是不一致）。
      const knownCode = loadError.kind === "load" && (loadError.error as { code?: string })?.code
      const knownText = loadError.kind === "load" && knownCode ? describeError(loadError.error, language) : ""
      const detail = loadError.kind === "load"
        ? (loadError.error instanceof Error ? loadError.error.message : String(loadError.error))
        : ""
      const text = loadError.kind === "version-mismatch"
        ? tr("GravityPort 版本不一致。请退出旧版，再重新打开当前版本。")
        : loadError.kind === "project-switch"
          ? tr("无法切换项目")
          : knownText || fillNamed("无法加载素材（{detail}）。", { detail })
      return <div className="empty-state" role="alert"><Icon name="info" size={30} /><p>{text}</p>{loadError.kind !== "version-mismatch" && <button onClick={refreshNavigation}>{tr("重试")}</button>}</div>
    })() : null
  const staleWithCards = cardsStale && assets.length > 0
  // The one set of card event handlers shared by both render paths (mount-all
  // branch and windowed card()), including the drag-gesture entry point.
  const cardEventHandlers = (a: MosaAsset) => ({
    onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => {
      if (!cardsLiveNow()) return
      onCardDragPointerDown(a, event)
    },
    onClick: (event: React.MouseEvent) => {
      if (!cardsLiveNow()) return
      // Stacks behave like plain cards here: one click
      // selects (the inspector shows the cover). The second
      // press of a double-click must not re-run selection —
      // the dblclick handler owns entering the stack.
      if (event.detail > 1) return
      selectCard(a.id, event)
    },
    // Space and Enter on a focused card are the keyboard's, not the browser's:
    // the browser would turn them into a synthetic click (Enter on keydown,
    // Space on keyup) that cannot be told from a programmatic or assistive
    // click. Both defaults are cancelled here, so every click that does arrive
    // is a real activation and selects the card as usual. Enter opens through
    // the window key handler; Space re-selects the focused card, except in a
    // multi-selection, which it must not collapse.
    onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.target !== event.currentTarget || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.nativeEvent.isComposing) return
      if (event.key === "Enter") event.preventDefault()
      else if (event.key === " ") {
        event.preventDefault()
        // An auto-repeat is not a new press: a gesture is only what the first keydown started.
        if (!event.repeat) spaceDownCardRef.current = a.id
      }
    },
    onKeyUp: (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.target !== event.currentTarget || event.key !== " ") return
      event.preventDefault()
      if (event.nativeEvent.isComposing) return
      if (spaceDownCardRef.current !== a.id) return
      spaceDownCardRef.current = null
      if (!cardsLiveNow() || selectionRef.current.selectedIds.length > 1) return
      // The gesture is the press that started it: plain, on this card. A
      // modifier added before the key came up is not part of it.
      selectCard(a.id, { shiftKey: false, metaKey: false, ctrlKey: false })
    },
    onBlur: (event: React.FocusEvent<HTMLButtonElement>) => {
      if (event.target === event.currentTarget && spaceDownCardRef.current === a.id) spaceDownCardRef.current = null
    },
    onFocus: (event: React.FocusEvent<HTMLButtonElement>) => {
      if (!tabNavigationRef.current || event.target !== event.currentTarget) return
      if (!cardsLiveNow() || deleting || menu || settings || preview) return
      focusAssetFromKeyboard(a.id)
    },
    onDoubleClick: () => {
      if (!cardsLiveNow()) return
      if (a.stack) {
        // No selection reset here: the load effect resets the selection on the
        // view change anyway, and leaving this view first records the cover
        // card as the focused one so coming back re-inspects it (task 152).
        goTo({ stackId: a.stack.id, stackName: a.stack.name || a.name })
        return
      }
      focusAsset(a.id)
      setPreview(true)
    },
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault()
      if (!cardsLiveNow()) return
      // Right-clicking outside the multi-selection re-targets the
      // context menu to the clicked card; inside it, the whole
      // selection stays the action target. Stack cards follow the
      // same grammar: alone, they get the stack menu (open, rename,
      // dissolve, act on that stack); inside a multi-selection they
      // get the batch menu, so trash and group actions take the
      // whole selection. Trash keeps its restore menu, but stack
      // cards stay inert there.
      if (a.stack && active === "回收站") return
      const inMultiSelection = selectedIds.includes(a.id) && batchIds.length > 1
      if (!selectedIds.includes(a.id)) applySelection([], a.id)
      else focusAsset(a.id)
      if (a.stack && !inMultiSelection) {
        openStackMenu(a.stack, a.name, e.clientX, e.clientY)
        return
      }
      openAssetMenu(a, e.clientX, e.clientY)
    },
  })

  const pinterestImageCount = pinterestChrome.viewing && pinterestChrome.pin ? pinImageCountText(pinterestChrome.pin, language) : ""
  return (
    <div
      ref={appRef}
      className={`app ${appearance === "深色" || (appearance === "跟随系统" && systemDark) ? "dark" : ""} ${nativeChromeClass} ${(preview || pinterestChrome.viewing) && viewerFullscreen ? "viewer-fullscreen" : ""} ${canvasOpen && asset ? "canvas-open" : ""}`}
      onClick={() => {
        // A click anywhere also withdraws a menu that is still on its way.
        menuRequestRef.current += 1
        if (menu) setMenu(null)
      }}
    >
      <Sidebar
        tr={tr}
        pinterestBusinessTag={pinterestUnconnected}
        projects={projects}
        project={project}
        switchProject={switchProject}
        active={active}
        goTo={goTo}
        setSelectedIds={setSelectedIds}
        cardDropSide={cardDropSide}
        navigation={navigation}
        expandedSections={expandedSections}
        setExpandedSections={setExpandedSections}
        createNamedGroup={createNamedGroup}
        createLearningLibrary={openLearningLibraryCreate}
        updateReadyLine={updateReadyLine}
        restartPending={restartPending}
        restartToUpdate={restartToUpdate}
        installationId={installationId}
        setSettings={setSettings}
        preview={preview}
        settings={settings}
        importDroppedFiles={importDroppedFiles}
        openGroupMenu={openGroupMenu}
        openLearningLibraryMenu={openLearningLibraryMenu}
        announcementNotice={announcements.current?.level === "notice"
          ? <AnnouncementLayer announcement={announcements.current} tr={tr} onDismiss={announcements.dismiss} />
          : null}
      />
      <GroupDialogs
        groupRename={groupRename} setGroupRename={setGroupRename}
        groupDeleteConfirm={groupDeleteConfirm} setGroupDeleteConfirm={setGroupDeleteConfirm}
        groupMerge={groupMerge} setGroupMerge={setGroupMerge}
        groupStats={groupStats} setGroupStats={setGroupStats}
        stackRename={stackRename} setStackRename={setStackRename}
        stackDissolveConfirm={stackDissolveConfirm} setStackDissolveConfirm={setStackDissolveConfirm}
        stackTrashConfirm={stackTrashConfirm} setStackTrashConfirm={setStackTrashConfirm}
        groupCreateWithSelection={groupCreateWithSelection} setGroupCreateWithSelection={setGroupCreateWithSelection}
        groupCreateError={groupCreateError} setGroupCreateError={setGroupCreateError}
        project={project} active={active} stackId={stackId} language={language}
        navigation={navigation}
        tr={tr} fillNamed={fillNamed} notify={notify} errorMessage={errorMessage}
        goTo={goTo} scheduleSync={scheduleSync} sourceDisplayLabel={sourceDisplayLabel}
        setAssets={setAssets} setStackName={setStackName} setSelectedIds={setSelectedIds}
        assignBatchToGroup={assignBatchToGroup}
      />
      {/* 任务 459：学习库的填写框 ×2（新建 / 重命名，照分组的历史实现
      .group-dialog）和确认框（照「删除分组」）。重名红字显示在输入框下、
      不关框；Esc 走上面的通用 Esc 链。 */}
      {learningLibraryCreate && (
        <div className="group-dialog-backdrop" role="presentation" onClick={event => { if (event.target === event.currentTarget) setLearningLibraryCreate(null) }}>
          <div className="group-dialog" role="dialog" aria-modal="true" aria-label={tr("新建学习库")}>
            <form onSubmit={event => {
              event.preventDefault()
              const name = learningLibraryCreate.draft.trim()
              if (!name) return
              const pending = learningLibraryCreate.pending
              createLearningLibrary(project, name)
                .then(async created => {
                  if (pending && (pending.assetIds?.length || pending.stackIds?.length || pending.groupName)) {
                    const outcome = await addAssetsToLearningLibrary(project, created.id, pending)
                    const message = learningLibraryAddedMessage(outcome, created.name)
                    if (message) notify(message)
                  } else {
                    notify(fillNamed("已新建学习库「{name}」", { name: created.name }))
                  }
                  setLearningLibraryCreate(null)
                  scheduleSync()
                })
                .catch(error => {
                  if ((error as { code?: string } | null)?.code === "LEARNING_LIBRARY_NAME_TAKEN") {
                    setLearningLibraryCreate(old => old ? { ...old, error: tr("已有同名的学习库") } : old)
                  } else notify(learningLibraryFailureText("无法新建学习库", error))
                })
            }}>
              <h3>{tr("新建学习库")}</h3>
              <input
                autoFocus
                aria-label={tr("名称")}
                value={learningLibraryCreate.draft}
                maxLength={80}
                onChange={event => setLearningLibraryCreate(old => old ? { ...old, draft: event.target.value, error: "" } : old)}
              />
              {learningLibraryCreate.error && <p className="group-dialog-error" role="alert">{learningLibraryCreate.error}</p>}
              <div className="group-dialog-actions">
                <button type="button" className="neutral-button" onClick={() => setLearningLibraryCreate(null)}>{tr("取消")}</button>
                <button type="submit" className="primary-button">{tr("新建")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {learningLibraryRename && (
        <div className="group-dialog-backdrop" role="presentation" onClick={event => { if (event.target === event.currentTarget) setLearningLibraryRename(null) }}>
          <div className="group-dialog" role="dialog" aria-modal="true" aria-label={tr("重命名学习库")}>
            <form onSubmit={event => {
              event.preventDefault()
              const name = learningLibraryRename.draft.trim()
              if (!name || name === learningLibraryRename.original) { setLearningLibraryRename(null); return }
              renameLearningLibrary(project, learningLibraryRename.id, name)
                .then(() => {
                  notify(fillNamed("已将学习库重命名为「{name}」", { name }))
                  scheduleSync()
                  setLearningLibraryRename(null)
                })
                .catch(error => {
                  if ((error as { code?: string } | null)?.code === "LEARNING_LIBRARY_NAME_TAKEN") {
                    setLearningLibraryRename(old => old ? { ...old, error: tr("已有同名的学习库") } : old)
                  } else notify(learningLibraryFailureText("无法重命名学习库", error))
                })
            }}>
              <h3>{tr("重命名学习库")}</h3>
              <input
                autoFocus
                aria-label={tr("名称")}
                value={learningLibraryRename.draft}
                maxLength={80}
                onChange={event => setLearningLibraryRename(old => old ? { ...old, draft: event.target.value, error: "" } : old)}
              />
              {learningLibraryRename.error && <p className="group-dialog-error" role="alert">{learningLibraryRename.error}</p>}
              <div className="group-dialog-actions">
                <button type="button" className="neutral-button" onClick={() => setLearningLibraryRename(null)}>{tr("取消")}</button>
                <button type="submit" className="primary-button">{tr("重命名")}</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {learningLibraryDeleteConfirm && (
        <div className="group-dialog-backdrop" role="presentation" onClick={event => { if (event.target === event.currentTarget) setLearningLibraryDeleteConfirm(null) }}>
          <div className="group-dialog" role="dialog" aria-modal="true" aria-label={fillNamed("删除学习库「{name}」吗？", { name: learningLibraryDeleteConfirm.name })}>
            <h3>{fillNamed("删除学习库「{name}」吗？", { name: learningLibraryDeleteConfirm.name })}</h3>
            <p>{tr("图片不会被删除，仍留在原来的分组和堆叠中。")}</p>
            <div className="group-dialog-actions">
              <button className="neutral-button" onClick={() => setLearningLibraryDeleteConfirm(null)}>{tr("取消")}</button>
              <button className="primary-button" onClick={() => {
                const target = learningLibraryDeleteConfirm
                deleteLearningLibrary(project, target.id)
                  .then(() => {
                    notify(fillNamed("已删除学习库「{name}」", { name: target.name }))
                    if (active === `learn:${target.id}`) goTo({ active: "所有素材" }, { replace: true })
                    scheduleSync()
                    setLearningLibraryDeleteConfirm(null)
                  })
                  .catch(error => notify(learningLibraryFailureText("无法删除学习库", error)))
              }}>{tr("删除")}</button>
            </div>
          </div>
        </div>
      )}
      {canvasOpen && asset ? (
        <VersionCanvas
          key={canvasSession}
          asset={asset}
          generationHistory={generationHistory}
          versions={versions}
          inspectorFetchError={inspectorFetchError}
          completeTextFailed={Boolean(inspectorCardKey) && completeLoadFailed?.key === inspectorCardKey}
          project={project}
          language={language}
          tr={tr}
          fillNamed={fillNamed}
          timeLabel={timeLabel}
          relationPairLine={relationPairLine}
          providerDisplayLabel={providerDisplayLabel}
          relationBusy={relationBusy}
          relationDrafts={relationDrafts}
          setRelationDrafts={setRelationDrafts}
          mutateRelation={mutateRelation}
          onAssetUpdated={(requestProject, updated) => {
            if (!applyAssetResponse(requestProject, updated, "note")) return
            inspectorSecondaryCache.invalidate()
            setGenerationHistory((old) =>
              old
                ? {
                    ...old,
                    output_assets: old.output_assets?.map((item) =>
                      isCardOf(item, requestProject, updated.id) ? mergeAssetField(item, updated, "note") : item,
                    ),
                  }
                : old,
            )
          }}
          onClose={() => setCanvasOpen(false)}
          onRevealAsset={(target) => void revealAssetPath(target)}
          onOpenAsset={(id) => {
            setCanvasOpen(false)
            selectHistoryAsset(id)
            setDetail(true)
          }}
          onSelectVersion={(id) => selectHistoryAsset(id)}
        />
      ) : (
        <main
          className={`workspace ${preview || pinterestChrome.viewing ? "preview-open" : ""}`}
          onDragOver={event => {
            if (preview || settings || active === "回收站" || pinterestActive) return
            event.preventDefault()
          }}
          onDrop={event => {
            if (preview || settings || active === "回收站" || pinterestActive) return
            event.preventDefault()
            importDroppedFiles(event.dataTransfer, groupNameForActive(active))
          }}
        >
        <header className="toolbar">
          <div className="toolbar-left">
            {preview ? (
              <button onClick={() => setPreview(false)}>
                <Icon name="left" size={14} />
                {tr("返回")}</button>
            ) : pinterestActive && pinterestChrome.viewing ? (
              <button onClick={() => pinterestViewRef.current?.back()}>
                <Icon name="left" size={14} />
                {tr("返回")}</button>
            ) : pinterestActive && pinterestChrome.boardName !== null ? (
              // Pinterest board open: ‹ returns to the board list, like leaving an opened stack.
              <button aria-label={tr("后退")} title={tr("后退")} onClick={() => pinterestViewRef.current?.back()}>
                <Icon name="left" />
              </button>
            ) : (
              // UI 审查 11-16：首页、没筛选、没有上一步时无处可退，变灰；悬停写「后退」。
              <button
                aria-label={tr("后退")}
                title={tr("后退")}
                disabled={navHistory.index <= 0 && active === "所有素材" && !stackId && !query}
                onClick={() => navigateHistory(-1)}
              >
                <Icon name="left" />
              </button>
            )}
          </div>
          {preview && <div className="viewer-title" data-loaded-assets={viewerList.length}><strong>{asset?.name}</strong><span>{Math.max(1, viewerList.findIndex(a => a.id === asset?.id) + 1)} / {viewTotal}</span></div>}
          {pinterestActive && !preview && pinterestChrome.viewing && pinterestChrome.pin && (
            <div className="viewer-title">
              <strong>{pinterestChrome.pin.title || pinterestChrome.boardName}</strong>
              {pinterestImageCount && <span className="pinterest-image-count">{pinterestImageCount}</span>}
              <span>{pinterestChrome.viewerIndex} / {pinterestChrome.viewerTotal}</span>
            </div>
          )}
          {pinterestActive && !preview && !pinterestChrome.viewing && pinterestChrome.boardName !== null && <div className="viewer-title"><strong>{pinterestChrome.boardName}</strong><span>{pinterestChrome.pinCount === 1 ? pinterestText("1 个 Pin", language) : pinterestFormat("{count} 个 Pin", { count: pinterestChrome.pinCount }, language)}</span></div>}
          {!preview && stackId && <div className="viewer-title"><strong>{stackName}</strong>{stackTitleCount != null && <span>{stackTitleCount === 1 ? tr("1 个素材") : fillNamed("{count} 个素材", { count: stackTitleCount })}</span>}</div>}
          {/* 任务 459：学习库页顶栏——名字点一下就地改名，右边一行「{n} 张 · 来自 {m} 个分组」（m 为 0 只写张数）。 */}
          {!preview && learningLibraryId && (() => {
            const navLibrary = (navigation?.learningLibraries || []).find(entry => entry.id === learningLibraryId)
            const name = learnLibraryNameEditing ? learnLibraryNameDraft : (navLibrary?.name || "")
            const n = learnLibraryHeader?.count ?? 0
            const m = learnLibraryHeader?.groupCount ?? 0
            return (
              <div className="viewer-title learn-library-title">
                {learnLibraryNameEditing ? (
                  <input
                    className="learn-library-name-input"
                    aria-label={tr("名称")}
                    autoFocus
                    value={learnLibraryNameDraft}
                    maxLength={80}
                    onChange={event => setLearnLibraryNameDraft(event.target.value)}
                    onBlur={commitLearnLibraryName}
                    onKeyDown={event => {
                      if (event.key === "Enter") { event.preventDefault(); commitLearnLibraryName() }
                      else if (event.key === "Escape") setLearnLibraryNameEditing(false)
                    }}
                  />
                ) : (
                  <button
                    className="learn-library-name"
                    title={tr("重命名学习库")}
                    aria-label={tr("重命名学习库")}
                    onClick={() => { setLearnLibraryNameDraft(navLibrary?.name || ""); setLearnLibraryNameEditing(true) }}
                  >{name}</button>
                )}
                <span>
                  {m > 0 ? `${fillNamed("{n} 张", { n })} · ${fillNamed("来自 {m} 个分组", { m })}` : fillNamed("{n} 张", { n })}
                  {learnPendingCount > 0 ? ` · ${fillNamed("{k} 张未学习", { k: learnPendingCount })}` : ""}
                </span>
                {learnFilter && (
                  <span className="learn-filter-chip">
                    <span>
                      {learnFilter.kind === "entry"
                        ? fillNamed("只看「{label}」的来源 · {count} 张", { label: learnFilter.label, count: learnFilter.count })
                        : fillNamed("只看 {label} 学的 {count} 张", { label: learnFilter.label, count: learnFilter.count })}
                    </span>
                    <button
                      type="button"
                      className="learn-filter-clear"
                      aria-label={tr("显示全部")}
                      title={tr("显示全部")}
                      onClick={() => applyLearnFilter(null)}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </span>
                )}
              </div>
            )
          })()}
          <div className="toolbar-right">
            {preview ? (
              <>
                {active !== "回收站" && <button onClick={() => requestDelete()}>
                  <Icon name="trash" size={12} />
                  {tr("移到回收站")}</button>}
                {/* UI 审查 11-16：同画廊，详情栏开着时收起按钮在详情栏标题行，关了才在这里出图标。 */}
                {!detail && <button className="detail-toggle" aria-label={tr("显示素材详情")} title={tr("显示素材详情")} aria-expanded={false} onClick={() => setDetail(true)}><Icon name="inspector" size={16} /></button>}
              </>
            ) : pinterestActive ? (
              pinterestChrome.boardName === null ? null : (
                <>
                  {!pinterestChrome.viewing && <ColumnControl value={columns} onChange={changeColumns} language={language} />}
                  {!detail && pinterestChrome.pin && <button className="detail-toggle" aria-label={tr("显示素材详情")} title={tr("显示素材详情")} aria-expanded={false} onClick={() => setDetail(true)}><Icon name="inspector" size={16} /></button>}
                </>
              )
            ) : (
              <>
                {active === "回收站" && (navigation?.trash ?? 0) > 0 && (
                  <>
                    {/* Task 383: what emptying would free, left of the button.
                        The JSON backend sends no field — hide the line entirely;
                        a present 0 means "frees nothing" and still shows. */}
                    {navigation?.trashReclaimableBytes !== undefined && (
                      <span className="trash-reclaimable">
                        {fillNamed(tr("清空可腾出约 {size}"), {
                          size: navigation.trashReclaimableBytes > 0
                            ? humanSize(navigation.trashReclaimableBytes)
                            : "0 KB",
                        })}
                      </span>
                    )}
                    <button className="toolbar-empty-trash" onClick={() => setEmptyTrashConfirm(true)}>
                      <Icon name="trash" size={12} />
                      {tr("清空回收站")}
                    </button>
                  </>
                )}
                <ToolbarSelect label={tr("类型与排序")}
                  display={(assetType === "all" ? "" : `${tr(assetType === "video" ? "视频" : "图片")} · `) + tr(sortOrder === "name" ? "名称排序" : stackId ? "手动顺序" : "最新优先")}
                  groups={[
                    { label: tr("素材类型"), value: assetType, onChange: setAssetType, options: [{ value: "all", label: tr("全部类型") }, { value: "image", label: tr("图片") }, { value: "video", label: tr("视频") }] },
                    { label: tr("排序"), value: sortOrder === "name" ? "name" : "newest", onChange: setSortOrder, options: [{ value: "newest", label: tr(stackId ? "手动顺序" : "最新优先") }, { value: "name", label: tr("名称排序") }] },
                  ]} />
                <ColumnControl value={columns} onChange={changeColumns} language={language} />
                <label className="search">
                  <input
                    ref={searchInputRef}
                    aria-label={tr("搜索素材")}
                    placeholder={tr("搜索素材")}
                    value={query}
                    onChange={event => {
                      const value = event.currentTarget.value
                      setQuery(value)
                      const inputEvent = event.nativeEvent as InputEvent
                      if (searchComposing || inputEvent.isComposing) return
                      // A paste, whole-word insertion, or clear is already a
                      // complete edit. It does not need another quiet period.
                      if (!value || inputEvent.inputType === "insertFromPaste" || Array.from(inputEvent.data || "").length > 1) {
                        setDebouncedQuery(value)
                      }
                    }}
                    onCompositionStart={() => setSearchComposing(true)}
                    onCompositionEnd={event => {
                      setSearchComposing(false)
                      setQuery(event.currentTarget.value)
                      setDebouncedQuery(event.currentTarget.value)
                    }}
                    onKeyDown={event => {
                      if (event.key === "Enter" && !searchComposing && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        setDebouncedQuery(event.currentTarget.value)
                      }
                    }}
                  />
                  <Icon name="search" size={12} />
                </label>
                {!detail && <button className="detail-toggle" aria-label={tr("显示素材详情")} title={tr("显示素材详情")} aria-expanded={false} onClick={() => setDetail(true)}><Icon name="inspector" size={16} /></button>}
              </>
            )}
          </div>
        </header>
        {preview ? (
          <ImageViewer assetKey={asset?.id} width={asset?.width || 768} height={asset?.height || 1170} src={asset && asset.id === releasedMediaId ? undefined : asset?.preview_url || asset?.image_url} originalSrc={asset?.mediaKind === "video" ? undefined : asset?.image_url} isVideo={asset?.mediaKind === "video"} animated={asset?.animated} language={language} disabled={settings || deleting || !!menu} fullscreen={viewerFullscreen} onNavigate={navigateAsset} onToggleFullscreen={() => setViewerFullscreen(v => !v)} onShown={viewerPictureShown} onContextMenu={(x, y) => { const shown = viewerShownAsset(); if (shown) void openAssetMenu(shown, x, y) }} onOpenLocation={() => void revealAssetPath()} message={toast && !(toast.overViewer && toast.action) ? toast.text : ""} openLocationLabel={isMacPlatform() ? tr("在访达中显示") : tr("在文件资源管理器中显示")} thumbSrc={viewerUnderlay?.src} thumbSrcSet={viewerUnderlay?.srcSet} thumbSizes={viewerUnderlay?.sizes} prefetchSrcs={viewerPrefetchSrcs} />
        ) : pinterestActive ? (
          <PinterestView
            key={pinterestViewKey}
            ref={pinterestViewRef}
            language={language}
            columns={columns}
            fullscreen={viewerFullscreen}
            onToggleFullscreen={() => setViewerFullscreen(v => !v)}
            suspended={Boolean(settings || deleting || menu || groupStats || renameNoticeOpen || schemaNoticeOpen || authorizationActive)}
            onSelectPin={() => setDetail(true)}
            onChrome={setPinterestChrome}
            onStatusChange={reportPinterestStatus}
            onOpenSettings={() => { setSettingTab("连接"); setSettingsRevealCard("pinterest"); setSettings(true) }}
            onPinContextMenu={openPinterestPinMenu}
          />
        ) : (
          <>
          <div
            ref={bindGrid}
            className={`asset-grid${(staleWithCards || pendingTail) && pendingVisible ? " view-pending" : ""}`}
            style={{
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            }}
            data-loaded-assets={assets.length}
            data-view-state={viewState}
            // Cards of a view the user already left take no click, focus or
            // key until the requested list lands (cardsStale, see above).
            inert={staleWithCards}
            onPointerDown={onGridPointerDown}
            onContextMenu={(e) => {
              // Blank-area menu: cards handle their own contextmenu, and the
              // viewer and the settings dialog suppress it. In the trash the
              // blank menu offers select-all / empty-trash instead.
              if ((e.target as HTMLElement).closest(".asset-card") || preview || settings) return
              e.preventDefault()
              openBlankMenu(e.clientX, e.clientY)
            }}
          >
            {(() => {
              const model = galleryWindow?.model ?? null
              // Sorting, changing project, or reloading a page can replace
              // the asset list BEFORE useLayoutEffect recomputes the masonry
              // window. Old mounted indexes then address missing assets and
              // crash React, leaving #root completely empty. Never render a
              // window belonging to a different loaded list size.
              const win = model && model.placements.length === assets.length ? galleryWindow : null
              if (!model || !win) {
                if (assets.length > GALLERY_MOUNT_ALL_THRESHOLD) {
                  // The window for this list is derived in the layout pass
                  // that follows; until then no card is drawn. Within one
                  // view the scroller keeps the height its position needs: a
                  // spacer one screen high has the browser clamp scrollTop to
                  // 0 for good, which threw a reader far down the library
                  // back to the top whenever a page arrived. A different view
                  // starts from the top and is placed by its own restore.
                  const before = scrollBeforeListRef.current
                  const keep = before && laidOutListRef.current.viewKey === committedViewKeyRef.current
                    ? Math.ceil(before.scrollTop + before.clientHeight) : 0
                  return <div className="gallery-window-spacer" style={{ gridColumn: "1 / -1", minHeight: keep > 0 ? `max(100%, ${keep}px)` : "100%" }} aria-hidden="true" />
                }
                return assets.map((a) => (
                  <button
                    key={a.id}
                    data-asset-id={a.id}
                    aria-label={a.stack ? fillNamed("查看堆叠 {name}", { name: a.stack.name || a.name }) : `${tr("查看素材")} ${a.name}`}
                    className={`asset-card ${selectionSet.has(a.id) && !settings ? "asset-selected" : ""} ${cardDropClassFor(a.id)}`}
                    style={{ aspectRatio: `${a.width} / ${a.height}` }}
                    {...cardEventHandlers(a)}
                  >
                    {a.thumbnail_url ? <ThumbMedia unavailableLabel={tr("无法预览")} className="black-image" src={a.thumbnail_url} srcSet={galleryImageSrcSet(a) || undefined} sizes="240px" motionSrc={a.mediaKind === "video" || a.animated ? a.image_url : undefined} motionKind={a.mediaKind === "video" ? "video" : a.animated ? "image" : undefined} alt="" loading="lazy" decoding="async" draggable={false} /> : <div className="black-image" />}
                    {(a.mediaKind === "video" || a.animated) && <VideoMark />}
                    {a.stack && (
                      <span className="stack-mark">
                        <Icon name="layers" size={12} />
                        {a.stack.count}
                      </span>
                    )}
                    {a.favorite && (
                      <span className="favorite-mark">
                        <Icon name="heart" size={12} />
                      </span>
                    )}
                    {active === "回收站" && a.deleted_at && (
                      <span className="trash-countdown">{(days => days === 1 ? tr("剩余 1 天") : fillNamed("剩余 {count} 天", { count: days }))(trashRemainingDays(a.deleted_at, Date.now()))}</span>
                    )}
                    {cardInfo && <span className="card-name">{a.stack ? a.stack.name || a.name : a.name}</span>}
                  </button>
                ))
              }
              const hydrated = new Set(win.hydrated)
              const placementStyle = (index: number): React.CSSProperties => {
                return { position: "absolute", ...masonryCardCss(model, index),
                  aspectRatio: `${assets[index].width} / ${assets[index].height}` }
              }
              const card = (a: MosaAsset, globalIndex: number) => (
                <button
                  key={a.id}
                  data-asset-id={a.id}
                  aria-label={a.stack ? fillNamed("查看堆叠 {name}", { name: a.stack.name || a.name }) : `${tr("查看素材")} ${a.name}`}
                  className={`asset-card ${selectionSet.has(a.id) && !settings ? "asset-selected" : ""} ${cardDropClassFor(a.id)}`}
                  style={placementStyle(globalIndex)}
                  {...cardEventHandlers(a)}
                >
                  {a.thumbnail_url ? <ThumbMedia unavailableLabel={tr("无法预览")} className="black-image" src={a.thumbnail_url} srcSet={galleryImageSrcSet(a) || undefined} sizes={galleryImageSizes(model.placements[globalIndex]?.width ?? model.columnWidth)} motionSrc={a.mediaKind === "video" || a.animated ? a.image_url : undefined} motionKind={a.mediaKind === "video" ? "video" : a.animated ? "image" : undefined} alt="" loading="lazy" decoding="async" draggable={false} /> : <div className="black-image" />}
                  {(a.mediaKind === "video" || a.animated) && <VideoMark />}
                  {a.stack && (
                    <span className="stack-mark">
                      <Icon name="layers" size={12} />
                      {a.stack.count}
                    </span>
                  )}
                  {a.favorite && (
                    <span className="favorite-mark">
                      <Icon name="heart" size={12} />
                    </span>
                  )}
                  {active === "回收站" && a.deleted_at && (
                    <span className="trash-countdown">{(days => days === 1 ? tr("剩余 1 天") : fillNamed("剩余 {count} 天", { count: days }))(trashRemainingDays(a.deleted_at, Date.now()))}</span>
                  )}
                  {cardInfo && <span className="card-name">{a.stack ? a.stack.name || a.name : a.name}</span>}
                </button>
              )
              return <>
                <div className="gallery-window-spacer" style={{ gridColumn: "1 / -1", height: masonryExtentCss(model) }} aria-hidden="true" />
                {win.mounted.map(index => hydrated.has(index)
                  ? card(assets[index], index)
                  : (
                    <div
                      key={assets[index].id}
                      className="asset-card asset-card-virtual-placeholder"
                      data-asset-id={assets[index].id}
                      aria-hidden="true"
                      style={placementStyle(index)}
                    />
                  ))}
              </>
            })()}
            {!staleWithCards && viewStatus}
            {!loading && !loadError && visible.length === 0 && (
              (() => {
                const empty = deriveEmptyState({
                  loading, error: loadError, visibleCount: visible.length, active, query: debouncedQuery,
                  assetType, libraryTotal: navigation?.total, insideStack: Boolean(stackId),
                })
                if (!empty) return null
                const icon = empty.kind === "trash-empty" ? "trash"
                  : empty.kind === "favorites-empty" ? "heart"
                  : empty.kind === "learning-library-empty" ? "book"
                  : empty.kind === "library-empty" ? "plus"
                  : empty.kind === "no-results" ? "search" : "folder"
                return (
                  <div className="empty-state">
                    <Icon name={icon} size={30} />
                    <p>{tr(empty.title)}</p>
                    <small>{tr(empty.description)}</small>
                    {empty.clearAction && <button className="neutral-button" onClick={() => goTo({ query: "", assetType: "all" })}>{tr("清除筛选")}</button>}
                  </div>
                )
              })()
            )}
            <div ref={sentinelRef} aria-hidden="true" />
          </div>
          {((staleWithCards && viewStatus) || (!staleWithCards && pendingTail))
            && <div className="gallery-view-status" data-shown={pendingVisible ? "true" : "false"} data-settled={staleWithCards ? undefined : "true"}>
              {staleWithCards ? viewStatus : <div className="empty-state" role="status">{tr("正在加载…")}</div>}
            </div>}
          {showToTop && (
            <button
              className="gallery-to-top"
              aria-label={tr("回到顶部")}
              title={tr("回到顶部")}
              onClick={scrollGalleryToTop}
            >
              <Icon name="to-top" size={16} />
            </button>
          )}
          </>
        )}
        </main>
      )}
      {/* 任务 459：学习库视图右栏在没有选中图片时也要开着（「手册」页签是空
      的设计手册和学习记录）；别的视图保持原来的 detail && asset 条件。 */}
      {!(canvasOpen && asset) && detail && !(pinterestActive && !preview) && (LEARNING_LIBRARY_ENTRY && learningLibraryId ? true : Boolean(asset)) && (
        <aside className="details" inert={staleWithCards}>
          {/* 任务 459：学习库视图里右栏顶部多一行页签「手册」「详情」，别的视图
          没有这行。默认「手册」，选中图片自动切「详情」（effect 跟随选择）；
          页签平的、当前项亮字 + 强调色图标。 */}
          {LEARNING_LIBRARY_ENTRY && learningLibraryId && (
            <div className="learn-library-tabs" role="tablist" aria-label={tr("学习库")}>
              <button
                role="tab"
                aria-selected={learnTab === "guide"}
                className={`learn-library-tab ${learnTab === "guide" ? "on" : ""}`}
                onClick={() => setLearnTabByUser("guide")}
              >
                <Icon name="book" size={14} />
                <span>{tr("手册")}</span>
              </button>
              <button
                role="tab"
                aria-selected={learnTab === "details"}
                className={`learn-library-tab ${learnTab === "details" ? "on" : ""}`}
                onClick={() => setLearnTabByUser("details")}
              >
                <Icon name="inspector" size={14} />
                <span>{tr("详情")}</span>
              </button>
            </div>
          )}
          {/* 「手册」页签是学习库面板；详情页签没图可看时只剩页签行。「手册」
          面板里的说明文字也兜住「点了详情但还没选图」的空档。 */}
          {LEARNING_LIBRARY_ENTRY && learningLibraryId && (learnTab === "guide" || !asset) ? (
            <LearningLibraryPanel
              tr={tr}
              fillNamed={fillNamed}
              language={language}
              project={project}
              libraryId={learningLibraryId}
              libraryName={learningLibraryNameFor(learningLibraryId)}
              libraryCount={learnLibraryHeader?.count ?? 0}
              refreshKey={learnSettingsRefreshKey}
              activeFilter={learnFilter}
              onShowFilter={applyLearnFilter}
              onOpenAiSettings={() => { setSettingTab("AI"); setSettings(true) }}
              onLearningChanged={() => setLearnMetaRefreshTick(k => k + 1)}
              onPendingCount={setLearnPendingCount}
              notify={notify}
            />
          ) : asset ? (
          <InspectorDetails
            asset={asset}
            completeTextFailed={Boolean(inspectorCardKey) && completeLoadFailed?.key === inspectorCardKey}
            copyCompleteText={(pick, notices) => copyCompleteText(asset, pick, notices)}
            language={language}
            tr={tr}
            fillNamed={fillNamed}
            notify={notify}
            notifyWithAction={notifyWithAction}
            project={project}
            writeText={writeText}
            headerLine={headerLine}
            trashReasonInfo={trashReasonInfo}
            sourceInfo={sourceInfo}
            tagsRowRef={tagsRowRef}
            tagsMeasureRef={tagsMeasureRef}
            setDetail={setDetail}
            setPreview={setPreview}
            previewOpen={preview}
            toggleFavorite={toggleFavorite}
            applyAssetResponse={applyAssetResponse}
            expandedTags={expandedTags}
            setExpandedTags={setExpandedTags}
            tagItems={tagItems}
            collapsedTagCount={collapsedTagCount}
            tagVendor={tagVendor}
            currentTags={currentTags}
            addingTag={addingTag}
            setAddingTag={setAddingTag}
            tagDraft={tagDraft}
            setTagDraft={setTagDraft}
            tagError={tagError}
            setTagError={setTagError}
            promptVariant={promptVariant}
            setPromptVariant={setPromptVariant}
            promptEdit={promptEdit}
            setPromptEdit={setPromptEdit}
            expandedPrompt={expandedPrompt}
            setExpandedPrompt={setExpandedPrompt}
            shownPrompt={shownPrompt}
            startPromptEdit={startPromptEdit}
            savePrompt={savePrompt}
            promptNoticeInfo={promptNoticeInfo}
            expandedInstruction={expandedInstruction}
            setExpandedInstruction={setExpandedInstruction}
            expandedIntro={expandedIntro}
            setExpandedIntro={setExpandedIntro}
            recipeHistory={recipeHistory}
            assets={assets}
            inspectorFetchError={inspectorFetchError}
          >
          <VersionSection
            asset={asset}
            selected={selected}
            project={project}
            language={language}
            tr={tr}
            fillNamed={fillNamed}
            versions={versions}
            generationHistory={generationHistory}
            historyPending={historyPending || sectionsOwner !== `${project}\u0000${selected}`}
            versionRounds={versionRounds}
            inspectorFetchError={inspectorFetchError}
            relationBusy={relationBusy}
            relationDrafts={relationDrafts}
            newRelation={newRelation}
            showAllRelationChoices={showAllRelationChoices}
            versionTreeOpen={versionTreeOpen}
            setVersionTreeOpen={setVersionTreeOpen}
            setNewRelation={setNewRelation}
            setRelationDrafts={setRelationDrafts}
            setShowAllRelationChoices={setShowAllRelationChoices}
            timeLabel={timeLabel}
            relationPairLine={relationPairLine}
            roundText={roundText}
            selectHistoryAsset={selectHistoryAsset}
            mutateRelation={mutateRelation}
            providerDisplayLabel={providerDisplayLabel}
            onOpenCanvas={asset && versionCanvasOffered(generationHistory, asset, scope) ? () => openVersionCanvas(asset) : undefined}
          />
          <button
            className="library-location"
            onClick={() => void revealAssetPath()}
          >
            <strong>{tr("素材路径")}</strong>
            <span title={asset.image_path || asset.image_url}>{assetPathTail ? `…/${assetPathTail}` : "—"}</span>
            <Icon name="external" size={12} />
          </button>
          </InspectorDetails>
          ) : null}
        </aside>
      )}
      {pinterestActive && !preview && pinterestChrome.pin && detail && (
        <aside className="details">
          <PinterestPinDetail
            language={language}
            pin={pinterestChrome.pin}
            onOpen={openExternalPinterestLink}
            onOpenViewer={() => pinterestViewRef.current?.openViewer()}
            viewerOpen={pinterestChrome.viewing}
            onClose={() => setDetail(false)}
          />
        </aside>
      )}
      {settings && (
        <SettingsDialog
          setSettings={setSettings}
          settingTab={settingTab} setSettingTab={setSettingTab} revealCard={settingsRevealCard}
          backgroundCapture={backgroundCapture} setBackgroundCapture={setBackgroundCapture}
          backgroundCaptureBusy={backgroundCaptureBusy} setBackgroundCaptureBusy={setBackgroundCaptureBusy}
          appearance={appearance} setAppearance={setAppearance}
          cardInfo={cardInfo} setCardInfo={setCardInfo}
          language={language} setLanguage={setLanguage}
          savedLocally={savedLocally} updateState={updateState} updateReady={updateReady}
          restartPending={restartPending} systemDark={systemDark} library={library} health={health}
          tr={tr} notify={notify} onPinterestStatus={onPinterestStatus}
          checkForUpdates={checkForUpdates} downloadAndInstallUpdate={downloadAndInstallUpdate}
          restartToUpdate={restartToUpdate} cancelUpdateDownload={cancelUpdateDownload}
          openDownloadPage={openDownloadPage} changeLibraryLocation={changeLibraryLocation}
          openStorageLocation={openStorageLocation}
        />
      )}
      {menu && (
        <div
          ref={menuRef}
          className="context-menu"
          role="menu"
          style={{ left: menuPos?.left ?? menu.x, top: menuPos?.top ?? menu.y }}
          onClick={event => {
            // Rows close themselves through their action; a click on the
            // menu's own padding dismisses it. Neither may reach the app-wide
            // click-away, which would close the menu out from under a submenu.
            event.stopPropagation()
            if (event.target === event.currentTarget) setMenu(null)
          }}
        >
          {menu.entries.map((entry, index) => {
            if (entry.kind === "separator") return <div key={`sep-${index}`} className="menu-divider" />
            if (entry.kind === "heading") return <div key={`head-${index}`} className="menu-heading">{entry.label}</div>
            return <MenuRow key={entry.id} entry={entry} onAction={runMenuAction} />
          })}
        </div>
      )}
      <ConfirmDialogs
        deleting={deleting}
        setDeleting={setDeleting}
        skipConfirm={skipConfirm}
        setSkipConfirm={setSkipConfirm}
        remove={confirmDelete}
        deleteSubject={deleting ? deleteSubjectNow : null}
        permanentDeleteSubject={permanentDeleteIds ? deleteSubject(permanentDeleteIds, new Map(assets.map(card => [card.id, { name: card.name, stackCount: card.stack?.count }]))) : null}
        permanentDeleteIds={permanentDeleteIds}
        setPermanentDeleteIds={setPermanentDeleteIds}
        confirmPermanentDelete={confirmPermanentDelete}
        emptyTrashConfirm={emptyTrashConfirm}
        setEmptyTrashConfirm={setEmptyTrashConfirm}
        confirmEmptyTrash={confirmEmptyTrash}
        authorizationQueue={authorizationQueue}
        liveDeleteServerNow={liveDeleteServerNow}
        language={language}
        handlePairDecision={handlePairDecision}
        handleLiveDeleteDecision={handleLiveDeleteDecision}
        renameNoticeOpen={renameNoticeOpen}
        dismissRenameNotice={dismissRenameNotice}
        schemaNotice={schemaNotice}
        dismissSchemaUpgradeNotice={dismissSchemaUpgradeNotice}
        notify={notify}
        isMacPlatform={isMacPlatform}
        tr={tr}
        fillNamed={fillNamed}
      />
      {/* The alert is a window-level dialog; a notice lives in the sidebar footer (passed to Sidebar above). */}
      <AnnouncementLayer announcement={announcementAlertOpen ? announcements.current : null} tr={tr} onDismiss={announcements.dismiss} />
      {activeImportReview && !importReviewBlocked && (
        <div
          className="modal-layer import-review-layer"
          onMouseDown={(event) => { if (event.target === event.currentTarget && !importReviewBusy) dismissImportReview() }}
        >
          <ImportReviewDialog
            data={activeImportReview}
            busy={importReviewBusy}
            language={language}
            onConfirm={(decision) => { void applyImportReview(activeImportReview, decision) }}
            onCancel={() => { if (!importReviewBusy) dismissImportReview() }}
          />
        </div>
      )}
      {marquee && (
        <div
          className="marquee-rect"
          aria-hidden="true"
          style={{
            left: Math.min(marquee.x0, marquee.x1),
            top: Math.min(marquee.y0, marquee.y1),
            width: Math.abs(marquee.x1 - marquee.x0),
            height: Math.abs(marquee.y1 - marquee.y0),
          }}
        />
      )}
      {/* Task 385: the live-deletion timeout toast (overViewer) must be
          readable while the viewer is open — that is the moment it fires.
          Gallery toasts keep the historical viewer-exclusion. */}
      {toast && (!preview || toast.overViewer) && (
        <div className={preview ? "toast toast-over-viewer" : announcements.current?.level === "notice" ? "toast toast-above-notice" : "toast"} role="status" aria-live="polite">
          <Icon name="info" size={16} />
          {toast.text}
          {toast.action && (
            <button
              className="toast-action"
              onClick={() => { const run = toast.action!.run; setToast(null); run() }}
            >{toast.action.label}</button>
          )}
        </div>
      )}
      {cardDragGhost && (
        <div className="card-drag-ghost" ref={ghostRef} aria-hidden="true">
          {cardDragGhost.src
            ? <ThumbMedia src={cardDragGhost.src} alt="" draggable={false} />
            : <span className="card-drag-ghost-fallback" />}
          {cardDragGhost.count > 1 && <span className="card-drag-ghost-count">{cardDragGhost.count}</span>}
        </div>
      )}
    </div>
  )
}
