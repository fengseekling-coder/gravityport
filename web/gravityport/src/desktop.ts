/**
 * Desktop capability bridge. In Electron the preload exposes window.electronAPI;
 * in a plain browser every accessor reports unavailable so the UI can fall back
 * to its web behavior instead of guessing.
 */
export type McpClientConfig = {
  available?: boolean
  platform?: string
  installWarning?: "not-in-applications" | null
  serverName?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  claudeDesktop?: string
  claudeCode?: string
  codex?: string
}

// 任务 231：主进程已把校验过的更新包放进 staging 后广播的载荷。
export type UpdateReadyState = {
  version?: string
  notes?: { zh?: string; en?: string }
}

// 远程公告（批次 2026-12-11b 合同 2.2）：主进程已按版本、系统、时间窗、已读过滤，
// 只把能显示的公告交给界面。语言由界面按当前界面语言再筛一次。链接的网址只留在
// 主进程，界面只拿到按钮文字，点链接时只回传公告编号。
export type AnnouncementText = { zh?: string; en?: string }

export type Announcement = {
  id: string
  /** alert: modal dialog that must be acknowledged; notice: quiet, persistent card. */
  level: "alert" | "notice"
  title: AnnouncementText
  body: AnnouncementText
  link?: { label: AnnouncementText }
  languages?: Array<"zh" | "en">
  publishedAt?: string
}

export type AnnouncementDismissAction = "dismissed" | "link"

// 任务 458：AI 设置页的状态与各通道载荷。密钥原文永远不出主进程，
// 界面只见到 last4 和最近一次测试的归类结果。
export type AiLastTest = {
  ok: boolean
  code: string
  at: string
  models: string[]
  /** 11-28: release time per model id when the provider's list carries one (OpenAI, Claude). */
  createdAt?: Record<string, string>
  display?: { message: string; template: string; params: Record<string, string>; modelCount?: number; missingModel?: string }
}

export type AiServiceState = {
  id: string
  label: string
  format: string
  baseUrl?: string
  hasKey: boolean
  last4: string
  keyUrl?: string
  lastTest?: AiLastTest | null
}

export type AiSlotState = {
  serviceId: string
  model: string
  summaryModel?: string
  effort?: string
  summaryEffort?: string
}

export type AiCatalogModel = {
  id: string
  label: string
  service: string
  slots: string[]
  defaults: string[]
  /** 11-29: preview ids of the same model; not listed as separate options. */
  aliases?: string[]
  pricing?:
    | { kind: "tokens"; input: number; output: number; tier?: { thresholdTokens: number; input: number; output: number } }
    | { kind: "openai-image"; imageInput?: number; imageOutput?: number; textInput?: number; textOutput?: number }
    | { kind: "per-image"; perImage: number }
  source?: string
  checkedAt?: string
  efforts?: string[]
  effortSource?: string
  effortCheckedAt?: string
}

export type AiLearningEffortRoleState = {
  levels: string[]
  value: string
  defaultEffort: string
}

export type AiPriceLine = {
  template: string
  params: Record<string, string>
}

export type AiState = {
  available: boolean
  services: AiServiceState[]
  slots: { analysis: AiSlotState; brain: AiSlotState; image: AiSlotState }
  /** 11-28: models the user hid with ×, per service. */
  hiddenModels?: Record<string, string[]>
  catalog: { services: AiServiceState[]; models: AiCatalogModel[] }
  priceLines: { analysis: AiPriceLine[]; brain: AiPriceLine[]; image: AiPriceLine[] }
  monthTotals: { analysis: number; brain: number; image: number }
  learningEfforts?: { analysis: AiLearningEffortRoleState; summary: AiLearningEffortRoleState }
}

type ElectronAPI = {
  pasteImage?: () => Promise<unknown>
  beginClipboardWrite?: () => boolean
  writeClipboardText?: (text: string) => Promise<unknown>
  writeClipboardImage?: (path: string) => Promise<{ ok: boolean; reason?: string }>
  /** 11-28: a Pinterest Pin image (i.pinimg.com) onto the clipboard, in memory only. */
  writeClipboardRemoteImage?: (url: string) => Promise<{ ok?: boolean; reason?: string } | undefined>
  writeClipboardFiles?: (paths: string[]) => Promise<{ ok?: boolean; count?: number; skipped?: number; reason?: string }>
  // 任务 239：右键空白处「粘贴」——主进程只回答剪贴板里有没有可导入内容，
  // 再由主进程代按一次粘贴（webContents.paste），剪贴板内容不外传。
  clipboardImportable?: () => Promise<boolean>
  pasteFromClipboard?: () => Promise<unknown>
  startNativeDrag?: (paths: string[]) => Promise<unknown>
  libraryFileFlags?: (files: File[]) => Promise<boolean[]>
  setLocale?: (locale: string) => Promise<unknown>
  checkForUpdates?: (notify?: boolean) => Promise<{ status?: string; currentVersion?: string; latestVersion?: string; publishedAt?: string; updateAvailable?: boolean; canInstallInApp?: boolean; reason?: string; [key: string]: unknown }>
  downloadAndInstallUpdate?: () => Promise<{ status?: string; code?: string; reason?: string; latestVersion?: string; [key: string]: unknown } | undefined>
  cancelUpdateDownload?: () => Promise<unknown>
  getUpdateReady?: () => Promise<UpdateReadyState | null>
  onUpdateReady?: (callback: (payload: UpdateReadyState) => void) => unknown
  onExportResult?: (callback: (result: "asset" | "group" | "failed") => void) => () => void
  onUpdateDownloadProgress?: (callback: (progress: { percent?: number; [key: string]: unknown }) => void) => unknown
  // 远程公告：老主进程和浏览器预览里没有这三个方法，调用处一律可选链。
  getPendingAnnouncements?: () => Promise<Announcement[]>
  onAnnouncementsChanged?: (callback: (list: Announcement[]) => void) => (() => void) | unknown
  dismissAnnouncement?: (id: string, action: AnnouncementDismissAction) => Promise<{ ok: boolean }>
  openDownloadPage?: () => Promise<{ ok?: boolean }>
  reportRendererReady?: () => Promise<unknown>
  getRenameNoticeState?: () => Promise<{ shouldShow?: boolean }>
  acknowledgeRenameNotice?: () => Promise<unknown>
  // 任务 359（HC-06）：桥接只返回 reason（cancelled/managed/attached/
  // unavailable/校验原因…），从不返回 error。
  changeLibraryLocation?: () => Promise<{ ok?: boolean; libraryDir?: string; reason?: string }>
  getMcpClientConfig?: () => Promise<McpClientConfig>
  getInstallationId?: () => Promise<string>
  getBackgroundCaptureState?: () => Promise<{ supported: boolean; enabled: boolean }>
  setBackgroundCapture?: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean }>
  setWindowFullScreen?: (flag: boolean) => Promise<unknown>
  onWindowFullScreenChange?: (callback: (isFullScreen: boolean) => void) => unknown
  onMenuSearch?: (callback: () => void) => unknown
  onMenuSelectAll?: (callback: () => void) => unknown
  openPinterestAuthorize?: (url: string) => Promise<{ ok?: boolean }>
  openExternalLink?: (url: string) => Promise<{ ok?: boolean }>
  // 任务 458：AI 设置页五个通道；浏览器里没有这些方法，设置页整页降级。
  aiGetState?: () => Promise<AiState>
  aiSaveKey?: (serviceId: string, key: string) => Promise<{ ok: boolean; last4?: string; reason?: string }>
  aiDeleteKey?: (serviceId: string) => Promise<{ ok: boolean }>
  aiTestConnection?: (serviceId: string, purpose: "text" | "image") => Promise<{ ok: boolean; code?: string; message?: string; template?: string; params?: Record<string, string>; modelCount?: number; missingModel?: string }>
  aiUpdateSettings?: (payload: { slots?: Record<string, Partial<AiSlotState>>; customServices?: Array<{ id?: string; label: string; format: "openai" | "claude"; baseUrl: string }>; hiddenModels?: Record<string, string[]> }) => Promise<{ ok: boolean; state?: AiState; reason?: string }>
  // 任务 463：学习后台六个通道（界面在 464；浏览器里没有这些方法）。
  aiLearningQuote?: (payload: { project: string; libraryId: string; runId?: string }) => Promise<{ ok: boolean; quoteToken?: string; kind?: "learn" | "resume" | "summary-only"; counts?: { newCount: number; analyzedCount: number; totalCount: number; noPreview: number }; estimateUsd?: number; capUsd?: number; analysisUsd?: number; summaryUsd?: number; summaryCalls?: number; service?: { id: string; label: string }; models?: { analysis: { id: string; label: string; effort?: string }; summary: { id: string; label: string; effort?: string } }; privacy?: { imageCount: number; longEdge: number }; blocked?: string; libraryId?: string; libraryName?: string; runId?: string }>
  aiLearningStart?: (payload: { quoteToken: string }) => Promise<{ ok: boolean; runId?: string; reason?: string }>
  aiLearningPause?: (payload: { runId: string }) => Promise<{ ok: boolean }>
  aiLearningResume?: (payload: { runId: string; quoteToken: string }) => Promise<{ ok: boolean; reason?: string }>
  aiLearningAbandon?: (payload: { runId: string }) => Promise<{ ok: boolean }>
  aiLearningStatus?: (payload: { project: string; libraryId: string }) => Promise<{ ok: boolean; run?: { id: string; libraryId: string; status: string; phase: string; itemCount: number; doneCount: number; failedCount: number; skippedCount: number; costUsd: number; estimateUsd: number | null; capUsd: number | null; pauseReason: string } | null; busyElsewhere?: { libraryId: string; libraryName: string } | null }>
  [key: string]: unknown
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}

export function desktopAPI(): ElectronAPI | null {
  if (typeof window === "undefined") return null
  const api = window.electronAPI
  return api && typeof api === "object" ? api : null
}

/**
 * One sequence for every clipboard write in the window. A copy that must
 * read something first (a gallery card's complete text, see
 * copyCompleteText in App) takes a turn when it starts and writes only if
 * its turn is still the latest when the text arrives: any copy started
 * after it — in the gallery, the inspector, the version canvas, a settings
 * card, or the system's ⌘C — wins, whichever finishes first. Every write
 * takes a turn, so no writer can be overwritten by an older one.
 */
let clipboardTurn = 0

export function takeClipboardTurn(mode?: "prepare"): number {
  clipboardTurn += 1
  // A direct IPC write already takes a main-process turn on receipt. For
  // native events and work prepared here first, fence pending main-process
  // writes now, before the default action or the first asynchronous read.
  if (mode === "prepare" && desktopAPI()?.beginClipboardWrite?.() === false) return -1
  return clipboardTurn
}

export function isClipboardTurn(turn: number): boolean {
  return turn === clipboardTurn
}

/**
 * Plain-text copy that works in the packaged app: the desktop bridge writes
 * the system clipboard directly, while navigator.clipboard can be refused
 * there (the extension-folder 复制位置 button silently did nothing). The
 * browser API stays the fallback for source/browser mode. Takes a clipboard
 * turn (takeClipboardTurn).
 */
export async function writeTextToClipboard(text: string, turn = takeClipboardTurn()): Promise<void> {
  if (!isClipboardTurn(turn)) return
  const api = desktopAPI()
  if (api?.writeClipboardText) {
    const result = await api.writeClipboardText(text) as { ok?: boolean } | undefined
    if (result?.ok === false) throw new Error("clipboard write refused")
    return
  }
  if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable")
  await navigator.clipboard.writeText(text)
}
