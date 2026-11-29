/**
 * Settings → 连接: "浏览器扩展" card (task 225, audit M9).
 *
 * Shows whether the browser extension recently reported or captured here,
 * which version it ran, how many captures wait in its retry queue, and the
 * last ingest error. WebCaptureStatusCardView is the props-only half that
 * unit tests render directly; the connection window and the version compare
 * are pure helpers so the boundary stays testable.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import {
  fetchWebCaptureStatus,
  requestWebCaptureRetry,
  type MosaWebCaptureStatus,
} from "./mosa-api.js"
import { translate, type Language } from "./i18n.js"
import { bundledExtensionVersion } from "./bundled-extension-version.js"
import { desktopAPI, writeTextToClipboard } from "./desktop.js"
import { handleExternalLinkClick } from "./external-link.js"
import "./web-capture-status.css"

// The extension posts a queue status about once a minute (a chrome.alarms
// minute beat, plus one right after each capture), so five minutes of silence
// means it is really gone while one delayed alarm beat does not.
export const EXTENSION_ACTIVE_WINDOW_MS = 5 * 60 * 1000

const LAST_ERROR_MAX_CHARS = 120
const RETRIED_RESET_MS = 4000

/** The website's illustrated install guide (2026-11-28) in the card's language.
 * The website only explains how to load the extension; it offers no package,
 * so the card links the guide and never a download. */
export function extensionGuideUrl(language: Language): string {
  return language === "en"
    ? "https://gravityport.azhuilab.com/en/guide/"
    : "https://gravityport.azhuilab.com/guide/"
}

/** Latest instant the extension demonstrably talked to this server. */
export function extensionLastActiveAt(bridge: MosaWebCaptureStatus | null): number | null {
  const stamps = [bridge?.queue.reportedAt, bridge?.lastIngestAt]
  const times = stamps
    .filter((stamp): stamp is string => typeof stamp === "string" && stamp !== "")
    .map((stamp) => Date.parse(stamp))
    .filter((time) => Number.isFinite(time))
  return times.length ? Math.max(...times) : null
}

/** Connected means the extension reported or captured inside the window. */
export function isExtensionRecentlyActive(
  bridge: MosaWebCaptureStatus | null,
  nowMs: number,
  windowMs: number = EXTENSION_ACTIVE_WINDOW_MS,
): boolean {
  const lastActive = extensionLastActiveAt(bridge)
  return lastActive !== null && nowMs - lastActive < windowMs
}

/** Segment-wise version compare (0.15.37 style). Null when either side is not
 * a plain dotted number — the card then never claims a newer extension. */
export function compareExtensionVersions(left: string, right: string): number | null {
  const parse = (value: string): number[] | null => {
    const parts = String(value || "").trim().split(".")
    if (!parts.length || !parts.every((part) => /^\d+$/.test(part))) return null
    return parts.map(Number)
  }
  const leftParts = parse(left)
  const rightParts = parse(right)
  if (!leftParts || !rightParts) return null
  const length = Math.max(leftParts.length, rightParts.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (leftParts[index] || 0) - (rightParts[index] || 0)
    if (diff) return diff > 0 ? 1 : -1
  }
  return 0
}

export type WebCaptureStatusCardViewProps = {
  language: Language
  /** undefined while loading; null when the status request failed. */
  status: MosaWebCaptureStatus | null | undefined
  /** Whether the extension counts as connected (computed by the container). */
  active: boolean
  /** Version this app build ships; empty outside the bundler. */
  bundledVersion: string
  refreshing: boolean
  retrying: boolean
  retried: boolean
  onRefresh: () => void
  onRetry: () => void
  /** More switch rows about the extension (后台收录), shown at the bottom of the card. */
  children?: ReactNode
}

export function WebCaptureStatusCardView({
  language,
  status,
  active,
  bundledVersion,
  refreshing,
  retrying,
  retried,
  onRefresh,
  onRetry,
  children,
}: WebCaptureStatusCardViewProps) {
  const t = (text: string) => translate(text, language)
  const [copied, setCopied] = useState(false)
  const copiedTimeout = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [lagStartedAt, setLagStartedAt] = useState<number | null>(null)
  const [clockMs, setClockMs] = useState(() => Date.now())
  const managed = status?.managedExtension
  const available = managed?.available === true && Boolean(managed.path)
  const extensionManaged = available && managed?.extensionManaged === true
  const storeVersion = status?.lastExtensionId === "bhjibabaiccjjfcdbimeeaoaikhcfncc"
  const migrate = active && available && !extensionManaged && !storeVersion
  const managedLag = extensionManaged && active && managed?.version && status?.lastExtensionVersion
    ? compareExtensionVersions(status.lastExtensionVersion, managed.version) === -1 : false
  useEffect(() => {
    if (managedLag && lagStartedAt === null) setLagStartedAt(Date.now())
    if (!managedLag && lagStartedAt !== null) setLagStartedAt(null)
  }, [managedLag, lagStartedAt])
  useEffect(() => {
    if (!managedLag) return
    const timer = setInterval(() => setClockMs(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [managedLag])
  useEffect(() => () => {
    if (copiedTimeout.current) clearTimeout(copiedTimeout.current)
  }, [])
  const copyFolder = async () => {
    if (!managed?.path) return
    try {
      await writeTextToClipboard(managed.path)
      setCopied(true)
      if (copiedTimeout.current) clearTimeout(copiedTimeout.current)
      copiedTimeout.current = setTimeout(() => setCopied(false), 2000)
    } catch { setCopied(false) }
  }
  const showFolder = () => {
    const api = desktopAPI() as { revealManagedExtensionFolder?: () => Promise<unknown> } | null
    void api?.revealManagedExtensionFolder?.()
  }
  // UI 审查 11-16：步骤各占一行、折行与文字对齐；路径放进代码框，在斜杠处换行，
  // 两个按钮放在路径下面。文字照旧。
  const folderPath = managed?.path || ""
  const pathParts = folderPath.split("/")
  const installationSteps = (
    <div className="web-capture-steps">
      <p className="web-capture-step">{t("1. 复制扩展文件夹位置")}</p>
      <div className="web-capture-step-body">
        <code className="web-capture-path">
          {/* UI 审查 11-16：每段（连同后面的斜杠）是一个整体，只在斜杠后换行，
              不在「browser-extension」的连字符处断开；单段比一行还长时才在段内折。 */}
          {pathParts.map((part, index) => (
            <span key={index}>{part}{index < pathParts.length - 1 ? "/" : ""}</span>
          ))}
        </code>
        <div className="web-capture-path-actions">
          <button type="button" className="settings-action-btn" onClick={copyFolder}>{copied ? t("已复制") : t("复制位置")}</button>
          <button type="button" className="settings-action-btn" onClick={showFolder}>
            {t(typeof navigator !== "undefined" && /Win/i.test(navigator.platform) ? "在文件资源管理器中显示" : "在访达中显示")}
          </button>
        </div>
      </div>
      <p className="web-capture-step">{t("2. 在 Chrome 打开 chrome://extensions，打开右上角「开发者模式」。")}</p>
      {/* 任务 389（低18 ①）：第 3 步的选文件夹提示按系统给一句；判断沿用上面
          「在访达中显示」按钮的 /Win/i.test(navigator.platform) 写法。 */}
      <p className="web-capture-step">{t(typeof navigator !== "undefined" && /Win/i.test(navigator.platform)
        ? "3. 点「加载已解压的扩展程序」，选这个文件夹。（Windows：在选择窗口上方的地址栏粘贴位置，按回车。）"
        : "3. 点「加载已解压的扩展程序」，选这个文件夹。（Mac：在选择窗口按 /，粘贴位置。）")}</p>
      <p>{t("然后在扩展设置里打开「自动收录」。")}</p>
    </div>
  )
  // 11-28：安装、换装两组步骤的末尾各一行，链到官网图文教程（配图、Edge、常见问题）。
  const guideUrl = extensionGuideUrl(language)
  const guideLink = (
    <p className="web-capture-guide">
      <a href={guideUrl} target="_blank" rel="noreferrer" onClick={(event) => handleExternalLinkClick(event, guideUrl)}>
        {t("查看图文安装教程")}
      </a>
    </p>
  )
  const loading = status === undefined
  const extensionVersion = status?.lastExtensionVersion || ""
  const versionGap = extensionVersion && bundledVersion
    ? compareExtensionVersions(extensionVersion, bundledVersion)
    : null
  // The extension ships with the App only (2026-11-28). An older extension that
  // is not the App's own copy, while the App has no copy to offer, can only be
  // fixed by reinstalling GravityPort; a store-installed one updates itself.
  const outdated = active && !available && versionGap !== null && versionGap < 0
  const pending = status?.queue.pending ?? 0
  const lastError = status?.lastError ? status.lastError.slice(0, LAST_ERROR_MAX_CHARS) : ""
  const stateLabel = loading
    ? t("正在加载…")
    : active
      ? `${t("已连接")} · ${extensionVersion ? `v${extensionVersion}` : t("未知")}`
      : t("未连接")
  // Offline-storage diagnostics from the extension's queue snapshot
  // (0.15.44+, review 2-2). Older extensions report zeros, so every hint
  // below stays hidden for them.
  const queue = status?.queue
  const storageBytes = queue?.storageBytes ?? 0
  const storageLimitBytes = queue?.storageLimitBytes ?? 0
  const urlOnly = queue?.urlOnly ?? 0
  const evicted = queue?.evicted ?? 0
  const formatMb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))}MB`
  const storageNearlyFull = storageLimitBytes > 0 && storageBytes >= storageLimitBytes * 0.9

  // 连接页重排（11-26）：卡头只放名称、状态和「刷新」；「有新版扩展」放到卡头
  // 下一行；待重试、空间与错误提示收成一组；开关各占一栏。
  const messages = [
    managedLag ? (
      <p className="web-capture-note" key="lag">
        {lagStartedAt !== null && clockMs - lagStartedAt > 5 * 60 * 1000
          ? t("扩展没有自动更新。打开 chrome://extensions，确认扩展已启用、开发者模式开着，然后点扩展上的刷新按钮。")
          : t("正在更新扩展，一分钟内完成")}
      </p>
    ) : null,
    !loading && pending > 0 ? (
      <p className="web-capture-row" key="pending">
        {pending === 1
          ? t("1 个素材等待重试")
          : t("{count} 个素材等待重试").replace("{count}", String(pending))}
        {" "}
        <button
          type="button"
          className="settings-action-btn web-capture-retry"
          onClick={onRetry}
          disabled={retrying}
        >
          {t("重试")}
        </button>
        {retried ? <span className="web-capture-retried">{t("已请求重试")}</span> : null}
      </p>
    ) : null,
    !loading && active && storageNearlyFull ? (
      <p className="web-capture-note" key="storage">
        {t("浏览器扩展的离线空间即将用尽（已用 {used} / {limit}）。GravityPort 打开后将自动收录暂存的素材。")
          .replace("{used}", formatMb(storageBytes))
          .replace("{limit}", formatMb(storageLimitBytes))}
      </p>
    ) : null,
    !loading && active && evicted > 0 ? (
      <p className="web-capture-error" key="evicted">
        {evicted === 1
          ? t("1 个素材因离线空间不足，仅保留了网址或已被移除。")
          : t("{count} 个素材因离线空间不足，仅保留了网址或已被移除。").replace("{count}", String(evicted))}
      </p>
    ) : null,
    !loading && active && urlOnly > 0 ? (
      <p className="web-capture-error" key="url-only">
        {urlOnly === 1
          ? t("1 个素材仅保存了网址。网址过期后可能无法收录。")
          : t("{count} 个素材仅保存了网址。网址过期后可能无法收录。").replace("{count}", String(urlOnly))}
      </p>
    ) : null,
    // 任务 359（TOAST-38p）：冒号随语言进翻译表。
    lastError ? (
      <p className="web-capture-error" key="last-error">
        {t("最近一次收录无法完成（{error}）").replace("{error}", lastError)}
      </p>
    ) : null,
  ].filter(Boolean)

  return (
    <section className="settings-section settings-card web-capture-status-card" aria-label={t("浏览器扩展")}>
      <div className="settings-card-header">
        <div className="settings-card-head">
          <div className="settings-card-title with-status">
            <strong>{t("浏览器扩展")}</strong>
            <span className={`web-capture-badge ${active ? "is-connected" : ""}`}>
              {stateLabel}
            </span>
            {/* 这句本来就是接在版本号后面的一个括号（英文译文以空格开头）；放回状态后面，
                放不下时自己折到下一行。 */}
            {!loading && active && extensionManaged ? (
              <span className="web-capture-managed-note">{t("（跟随 App 自动更新）")}</span>
            ) : null}
          </div>
          <div className="settings-card-actions">
            <button
              type="button"
              className="settings-action-btn web-capture-refresh"
              onClick={onRefresh}
              disabled={refreshing}
            >
              {t("刷新")}
            </button>
          </div>
        </div>
        {outdated ? (
          <p className="settings-card-desc web-capture-update-note">{t("有新版扩展，请重新安装 GravityPort 后按提示重新加载扩展。")}</p>
        ) : null}
        {!loading && !active && !available ? (
          <p className="settings-card-desc">{t("未找到 GravityPort 自带的浏览器扩展，请重新安装 GravityPort。")}</p>
        ) : null}
      </div>
      {!loading && !active && available ? (
        <div className="web-capture-note">
          <p className="web-capture-lead">{t("安装浏览器扩展（装一次，以后跟随 App 自动更新）：")}</p>
          {installationSteps}
          {guideLink}
        </div>
      ) : null}
      {migrate ? (
        <div className="web-capture-note">
          <p className="web-capture-lead">{t("按以下步骤重新加载一次扩展，之后将跟随 App 自动更新：")}</p>
          {installationSteps}
          <p className="web-capture-tip">{t("不要先移除旧扩展，直接加载这个文件夹就行，等待入库的图片会保留。换好后，旧的扩展文件夹可以删掉。")}</p>
          {guideLink}
        </div>
      ) : null}
      {messages.length > 0 ? <div className="web-capture-messages">{messages}</div> : null}
      {children}
    </section>
  )
}

export function WebCaptureStatusCard({ language, children }: { language: Language; children?: ReactNode }) {
  const [status, setStatus] = useState<MosaWebCaptureStatus | null | undefined>(() => undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [retried, setRetried] = useState(false)
  const retriedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(() => {
    const controller = new AbortController()
    setRefreshing(true)
    fetchWebCaptureStatus(controller.signal)
      .then((next) => setStatus(next))
      .catch(() => {
        if (!controller.signal.aborted) setStatus(null)
      })
      .finally(() => setRefreshing(false))
    return controller
  }, [])

  // Read once when the card opens; no polling.
  useEffect(() => {
    const controller = load()
    return () => controller.abort()
  }, [load])

  useEffect(() => () => {
    if (retriedTimer.current) clearTimeout(retriedTimer.current)
  }, [])

  const retry = () => {
    if (retrying) return
    setRetrying(true)
    requestWebCaptureRetry()
      .then(() => {
        setRetried(true)
        if (retriedTimer.current) clearTimeout(retriedTimer.current)
        retriedTimer.current = setTimeout(() => setRetried(false), RETRIED_RESET_MS)
        load()
      })
      .catch(() => setRetried(false))
      .finally(() => setRetrying(false))
  }

  return (
    <WebCaptureStatusCardView
      language={language}
      status={status}
      active={isExtensionRecentlyActive(status ?? null, Date.now())}
      bundledVersion={bundledExtensionVersion()}
      refreshing={refreshing}
      retrying={retrying}
      retried={retried}
      onRefresh={load}
      onRetry={retry}
    >
      {children}
    </WebCaptureStatusCardView>
  )
}
