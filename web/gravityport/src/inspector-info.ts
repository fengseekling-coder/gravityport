/**
 * Inspector information module: reference images, source description, and prompt notices.
 * Pure logic without React, DOM, or network calls.
 */

import type { MosaAsset, MosaReference, MosaRecipeHistory } from "./mosa-api"

// 任务 359：导出给 App.tsx（分组统计「按来源」的原始码过显示名）。
export const SOURCE_LABEL_MAP: Record<string, string> = {
  "codex-generated": "Codex",
  "cowart-generated": "Cowart",
  "grok-generated": "Grok",
  "web-chatgpt": "ChatGPT 网页版",
  "web-gemini": "Gemini 网页版",
  "web-flow": "Flow 网页版",
  "web-google-ai-studio": "Google AI Studio 网页版",
  "web-jimeng": "即梦网页版",
  "web-midjourney": "Midjourney 网页版",
  "web-lovart": "Lovart 网页版",
  "web-pinterest": "Pinterest 网页版",
  "mcp-agent": "AI 助手",
  "local-file": "手动导入",
}

type ResolvedReference = {
  key: string
  label: string
  thumbnailUrl: string
  openUrl: string
  index: number
}

type ResolvedReferences = {
  items: ResolvedReference[]
  total: number
} | null

type SourceDescription = {
  kindLabel: string
  sourceLabel: string
  dateLabel: string
  groupLabel: string
}

type PromptNotice = {
  key: "webPromptUnavailable" | "geminiVisibleUserPromptUnverified" | "flowProviderVisiblePromptUnverified" | "googleAiStudioVisibleUserPromptUnverified" | "jimengVisiblePromptUnverified" | "jimengSubmittedPrompt" | "jimengAgentPrompt" | "midjourneyVisiblePromptUnverified"
  text: string
} | null

type TrashReasonNotice = {
  key: "trashReplacedByBetterVersion" | "trashProviderDeletedJimeng" | "trashDuplicateImportIdentical" | "trashDuplicateImportUser"
  text: string
} | null

const TRASH_REASON_TEXTS: Record<string, TrashReasonNotice> = {
  // 任务 359（MAIN-18q~t）：回收站原因行照定稿。
  "replaced-by-better-version": {
    key: "trashReplacedByBetterVersion",
    text: "已被同一素材的更高分辨率版本替换",
  },
  "provider-deleted:jimeng": {
    key: "trashProviderDeletedJimeng",
    text: "已在即梦网站删除，同步移到回收站",
  },
  "duplicate-import:identical": {
    key: "trashDuplicateImportIdentical",
    text: "导入时发现与素材库中的素材完全相同，已移到回收站",
  },
  "duplicate-import:user": {
    key: "trashDuplicateImportUser",
    text: "导入后确认为重复，已移到回收站",
  },
}

/** One-line reason shown in the details panel while an asset is in Trash.
 * Unknown codes stay silent — only reasons this build can explain are shown. */
export function trashReasonNotice(asset: MosaAsset): TrashReasonNotice {
  if (!asset.deleted_at) return null
  const code = String(asset.trash_reason?.code || "").trim()
  return TRASH_REASON_TEXTS[code] || null
}

/** What tells a reference from its siblings: the five fields the recipe digest
 * is built from (lib/recipe-snapshot.ts referenceDigestMaterial), read with the
 * same aliases. A snapshot reference and the reference it was made from share
 * it, whichever extra fields (reference_id, attachment_url) either carries. */
function referenceIdentity(ref: unknown): string {
  const text = (value: unknown) => String(value || "").trim()
  if (typeof ref === "string") return JSON.stringify([text(ref), "", "", [], true])
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return ""
  const r = ref as Record<string, unknown>
  const scope = r.scope || r.applies_to
  return JSON.stringify([
    text(r.asset_id || r.assetId || r.id || r.reference_id),
    text(r.sha256 || r.content_sha256 || r.digest),
    text(r.role || r.purpose || r.use),
    Array.isArray(scope) ? [...new Set(scope.map(text).filter(Boolean))] : [],
    r.applied !== false,
  ])
}

/**
 * The snapshot's references in the order the asset itself lists them.
 *
 * A recipe snapshot keeps its references sorted by content, so the digest does
 * not depend on the order they were added in (lib/recipe-snapshot.ts
 * normalizeReferences); that order is an accident of the ids, and numbering
 * from it renumbers "参考图 1" whenever the list comes from the snapshot
 * instead of the asset. The asset keeps them as the user added them. Each of
 * the asset's references takes the snapshot reference of the same identity
 * (equal ones are taken in turn, a matching reference_id first); snapshot
 * references the asset does not list follow, in the snapshot's own order.
 * References only the asset lists have nothing to show and are dropped. An
 * asset that lists none (a web capture keeps its references in the snapshot
 * alone) leaves the snapshot's order as it is.
 */
function followOwnOrder(snapshotRefs: MosaReference[], own: readonly unknown[]): MosaReference[] {
  if (own.length === 0 || snapshotRefs.length < 2) return snapshotRefs
  const pool = snapshotRefs.map(ref => ({ ref, identity: referenceIdentity(ref), taken: false }))
  const followed: MosaReference[] = []
  for (const item of own) {
    const identity = referenceIdentity(item)
    if (!identity) continue
    const candidates = pool.filter(entry => !entry.taken && entry.identity === identity)
    const id = item && typeof item === "object" ? String((item as MosaReference).reference_id || "") : ""
    const pick = (id && candidates.find(entry => entry.ref.reference_id === id)) || candidates[0]
    if (!pick) continue
    pick.taken = true
    followed.push(pick.ref)
  }
  return [...followed, ...pool.filter(entry => !entry.taken).map(entry => entry.ref)]
}

/**
 * Resolve reference images for the asset.
 * Returns null when still loading (web-* sources without recipe history yet,
 * or the snapshot's references while the asset's own list is still to come),
 * or an object with items (up to 8) and total count.
 *
 * `completeFailed`: the asset's complete row could not be read, so its own
 * list never comes and the snapshot's order has to do.
 */
export function resolveReferences(
  asset: MosaAsset,
  recipeHistory: MosaRecipeHistory | null | undefined,
  libraryAssets: MosaAsset[],
  options: { completeFailed?: boolean } = {}
): ResolvedReferences {
  // The server stamps the history with its owner. A history left over from the
  // previously selected asset (same project, other id) counts as not fetched yet,
  // so callers must pass null only for a fetch that answered for this asset.
  const owned = recipeHistory as (MosaRecipeHistory & { asset_id?: string; project_id?: string }) | null | undefined
  const fetched = owned === null
    || (owned !== undefined && owned.asset_id === asset.id && owned.project_id === asset.project_id)

  let references: MosaReference[]

  if (fetched && owned?.snapshots?.length) {
    // Use active snapshot or last one
    const snapshots = owned.snapshots
    const snapshot = snapshots.find(s => s.snapshot_id === owned.active_snapshot_id) || snapshots[snapshots.length - 1]
    references = Array.isArray(snapshot?.references) ? snapshot.references : []
    // Numbered in the order the user added them. A gallery card row lists no
    // references at all (MosaAsset.complete), so until its complete row is
    // read there is no order to follow: wait for it rather than show an
    // order that changes as it arrives.
    const own = Array.isArray(asset.references) ? asset.references : []
    if (asset.complete === false && own.length === 0 && references.length > 1 && !options.completeFailed) return null
    references = followOwnOrder(references, own)
  } else {
    const sourceRefs = asset.source?.references
    const direct = asset.references?.length ? asset.references : Array.isArray(sourceRefs) ? sourceRefs as MosaReference[] : []
    const sourceType = String(asset.source?.type || (asset as MosaAsset & { source_type?: string }).source_type || "")
    // Web captures keep their references in the recipe snapshot: until the
    // history arrives, an empty list means "loading", not "none".
    if (!direct.length && !fetched && /^web-/.test(sourceType)) return null
    references = direct
  }

  const total = references.length
  const items = references.slice(0, 8).map((ref, index) => {
    // Find linked asset in library
    const linkedAsset = ref.asset_id ? libraryAssets.find(a => a.id === ref.asset_id) : null
    
    // Thumbnail priority: linked asset thumbnail > attachment_url > linked asset image_url > empty
    let thumbnailUrl = ""
    if (linkedAsset?.thumbnail_url) {
      thumbnailUrl = linkedAsset.thumbnail_url
    } else if (ref.attachment_url) {
      thumbnailUrl = ref.attachment_url
    } else if (linkedAsset?.image_url) {
      thumbnailUrl = linkedAsset.image_url
    }

    const label = ref.role || `参考图 ${index + 1}`
    const openUrl = linkedAsset?.image_url || ref.image_url || ref.attachment_url || ""

    return {
      key: ref.reference_id || `ref-${index}`,
      label,
      thumbnailUrl,
      openUrl,
      index: index + 1,
    }
  })

  return { items, total }
}

/**
 * Describe the asset source, kind, date, and group.
 */
const JIMENG_DESKTOP_CHANNEL = "jimeng-desktop"

function isJimengDesktopCapture(asset: MosaAsset): boolean {
  return (asset.source as Record<string, unknown> | undefined)?.capture_channel === JIMENG_DESKTOP_CHANNEL
}

export function describeSource(asset: MosaAsset, language: "zh" | "en"): SourceDescription {
  // Kind label
  const kindLabel = asset.mediaKind === "video" ? "视频" : "图片"

  // Source label
  const sourceType = String(asset.source?.type || (asset as MosaAsset & { source_type?: string }).source_type || "")
  let sourceLabel = SOURCE_LABEL_MAP[sourceType] || sourceType || "未知来源"
  // Works the Jimeng desktop app saved and GravityPort collected from its
  // save records share the web-jimeng source type; the channel tells them apart.
  if (sourceType === "web-jimeng" && isJimengDesktopCapture(asset)) sourceLabel = "即梦桌面版"

  // Date label
  let dateLabel = ""
  if (asset.created_at) {
    try {
      const date = new Date(asset.created_at)
      if (!isNaN(date.getTime())) {
        const locale = language === "zh" ? "zh-CN" : "en"
        dateLabel = new Intl.DateTimeFormat(locale, {
          year: "numeric",
          month: "short",
          day: "numeric",
        }).format(date)
      }
    } catch {
      // Invalid date, leave empty
    }
  }

  // Group label
  const groupLabel = String(asset.group || "").trim()

  return {
    kindLabel,
    sourceLabel,
    dateLabel,
    groupLabel,
  }
}

/**
 * Generate prompt notice for web sources or unverified prompts.
 */
export function promptNotice(asset: MosaAsset): PromptNotice {
  const source = asset.source || {}
  const sourceType = String(source.type || (asset as MosaAsset & { source_type?: string }).source_type || "")
  const promptStatus = String((source as Record<string, unknown>).prompt_status || "")
  const promptSource = String((source as Record<string, unknown>).prompt_source || "")
  const provider = String((source as Record<string, unknown>).provider || "")

  // Check if web source with no prompt available
  const isWebSource = /^web-(?:chatgpt|gemini|flow|google-ai-studio|jimeng|midjourney|lovart)$/.test(sourceType)
  const promptUnavailable = isWebSource && promptStatus === "not-available"

  if (!asset.prompt && promptUnavailable) {
    if (sourceType === "web-jimeng" && isJimengDesktopCapture(asset)) {
      return {
        key: "webPromptUnavailable",
        text: "即梦桌面版不提供提示词；在网页版使用扩展时会自动补上",
      }
    }
    return {
      key: "webPromptUnavailable",
      text: "该网页未提供原始提示词",
    }
  }

  if (asset.prompt && (provider === "jimeng" || sourceType === "web-jimeng")) {
    if (promptSource === "jimeng-agent-prompt" && promptStatus === "generation-tool-prompt") {
      return { key: "jimengAgentPrompt", text: "即梦智能体提交给模型的提示词" }
    }
    if (promptSource === "jimeng-submitted-prompt" && promptStatus === "provider-visible-prompt") {
      return { key: "jimengSubmittedPrompt", text: "即梦按输入原文提交，未返回改写版本" }
    }
  }

  // Check if provider-visible prompt (unverified)
  if (asset.prompt && promptStatus === "provider-visible-prompt") {
    if (provider === "gemini" || sourceType === "web-gemini") {
      return {
        key: "geminiVisibleUserPromptUnverified",
        text: "Gemini 页面显示的提示词，未验证为实际生成所用",
      }
    }
    if (provider === "google-ai-studio" || sourceType === "web-google-ai-studio") {
      return {
        key: "googleAiStudioVisibleUserPromptUnverified",
        text: "Google AI Studio 页面显示的提示词，未验证为实际生成所用",
      }
    }
    if (provider === "flow" || sourceType === "web-flow") {
      return {
        key: "flowProviderVisiblePromptUnverified",
        text: "Flow 页面显示的提示词，未验证为实际生成所用",
      }
    }
    if (provider === "jimeng" || sourceType === "web-jimeng") {
      return {
        key: "jimengVisiblePromptUnverified",
        text: "即梦页面显示的提示词，未验证为实际生成所用",
      }
    }
    if (provider === "midjourney" || sourceType === "web-midjourney") {
      return {
        key: "midjourneyVisiblePromptUnverified",
        text: "Midjourney 页面显示的提示词，未验证为实际生成所用",
      }
    }
  }

  return null
}

/** Named aspect ratios the inspector prefers, written width:height. */
const NAMED_RATIOS: ReadonlyArray<readonly [number, number]> = [
  [1, 1], [4, 5], [5, 4], [3, 4], [4, 3], [2, 3], [3, 2],
  [9, 16], [16, 9], [1, 2], [2, 1], [9, 21], [21, 9],
]
/** How far (relative) a size may sit from a named ratio and still take its name. */
export const RATIO_NAME_TOLERANCE = 0.01

/** Inspector 比例 label, width first: the closest named ratio within
 * RATIO_NAME_TOLERANCE (941×1672 → "9:16", 1920×1080 → "16:9"); otherwise the
 * shorter side normalized to 1 ("1:1.52" portrait, "1.56:1" landscape). */
export function aspectRatioLabel(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 1 || height <= 1) return "—"
  const actual = width / height
  let best: readonly [number, number] | null = null
  let bestError = Infinity
  for (const named of NAMED_RATIOS) {
    const error = Math.abs(actual / (named[0] / named[1]) - 1)
    if (error <= RATIO_NAME_TOLERANCE && error < bestError) { best = named; bestError = error }
  }
  if (best) return `${best[0]}:${best[1]}`
  const trim = (value: string) => value.replace(/\.?0+$/, "")
  return width >= height ? `${trim(actual.toFixed(2))}:1` : `1:${trim((height / width).toFixed(2))}`
}

/** Inspector 时长 label for videos, rounded to whole seconds: 6.08 → "0:06",
 * 65 → "1:05", 3723 → "1:02:03". Hours only appear from one hour on. */
export function formatVideoDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—"
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const mm = String(minutes).padStart(hours ? 2 : 1, "0")
  const ss = String(secs).padStart(2, "0")
  return hours ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`
}

export function humanSize(bytes: number | null): string {
  if (!bytes || bytes <= 0) return "—"
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** The muted line under the asset name in the inspector: "图片 · Codex · 日期".
 *  Shared by the gallery inspector and the version canvas inspector. */
export function inspectorHeaderLine(info: SourceDescription, tr: (text: string) => string): string {
  const kind = info.kindLabel === "视频" ? "视频" : "图片"
  const template = info.dateLabel ? `${kind} · {source} · {date}` : `${kind} · {source}`
  return tr(template).replace("{source}", tr(info.sourceLabel)).replace("{date}", info.dateLabel)
}
