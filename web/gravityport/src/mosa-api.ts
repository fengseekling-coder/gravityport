import { isVideoPath, isVideoUrl } from "./original-display.js"
import { describeError } from "./error-messages.js"
import { posterParams, type ExtractedVideoPoster } from "./video-poster.js"
import { selectionBatches } from "./selection-batches.js"

/**
 * GravityPort -> MOSA service boundary.
 *
 * Only HTTP contracts and data normalization live here. It imports no styles,
 * DOM helpers, UI state machines or sample assets. The React view in the
 * supplied design project remains the sole owner of the interface. Every
 * endpoint below exists in lib/api/*.mjs; nothing here may fabricate a
 * successful result for a missing backend capability.
 */
export type MosaAsset = {
  id: string
  project_id: string
  name: string
  favorite: boolean
  width: number
  height: number
  mediaKind: "image" | "video"
  /** The original animates (task 412): business_fields.animated, or a .gif whose flag has not been backfilled yet. */
  animated: boolean
  image_url: string
  thumbnail_url: string
  preview_url: string
  medium_url: string
  thumbnail_ready: boolean
  medium_ready: boolean
  preview_ready: boolean
  image_path: string
  prompt: string
  prompt2: string
  user_instruction: string
  /** The user's own note on this asset (stored as curation_note, searchable). */
  note: string
  introduction: string
  tags: string[]
  palette: string[]
  group: string
  theme: string
  created_at: string
  updated_at: string
  size_bytes: number | null
  /** Video presentation duration in seconds (business_fields.duration_seconds); null for images or unknown. */
  duration_seconds: number | null
  format: string
  deleted_at: string | null
  /** Why the asset sits in Trash ({ code, at }); null when none was recorded. */
  trash_reason: { code: string; at: string } | null
  child_asset_ids: string[]
  stack: { id: string; count: number; name: string; match_count?: number } | null
  /** Sort keys the server stamps on gallery rows so the client can place an
   * incrementally fetched card exactly where the list endpoint would
   * (review 2-6). Absent on detail-only payloads. */
  node_sort?: { createdAt: string; sortName: string; searchScore: number | null }
  /** Member position inside a stack page (stackId views only). */
  stack_position?: number
  source: Record<string, unknown>
  references: MosaReference[]
  /** False for the gallery's card rows (GET /api/assets?fields=card and the
   * pages/reconcile rows built the same way): prompt, prompt2,
   * user_instruction and introduction are cut to a prefix, and source keeps
   * only what a card or the inspector's first paint reads. Anything that
   * copies, edits or exports text reads a complete row first (fetchAsset);
   * the inspector loads one for the asset it shows. */
  complete: boolean
}

export type MosaReference = {
  reference_id?: string
  asset_id?: string
  sha256?: string
  role?: string
  scope?: string[]
  applied?: boolean
  rights?: { copyright?: string; portrait_consent?: string; redistribution?: string; attribution?: string }
  allowed_uses?: string[]
  forbidden_uses?: string[]
  attachment_url?: string
  thumbnail_url?: string
  image_url?: string
  [key: string]: unknown
}

export type MosaNavigation = {
  total: number
  favorites: number
  unorganized: number
  trash: number
  // Task 383: what emptying the trash would free. The sqlite backend always
  // sends it; the JSON backend doesn't — absent (undefined) hides the
  // toolbar line, a present 0 shows "0 KB".
  trashReclaimableBytes?: number
  sourceTypes: [string, number][]
  groups: { name: string; count: number; color: string }[]
  // Task 459: sidebar 学习库 rows. The sqlite backend always sends them while
  // the JSON backend never does — absent renders an empty section.
  learningLibraries?: { id: string; name: string; count: number }[]
}

export type MosaLibraryLocation = {
  path: string
  libraryDir: string
  codexGeneratedImagesDir: string
  storage: string
  supportedMediaExtensions: string[]
}

export type AssetQuery = {
  project: string
  q: string
  /** "manual" is a stack view's own order (stack views only). */
  sort: "newest" | "oldest" | "name" | "manual"
  scope: "all" | "favorite" | "unorganized" | "trash" | "recent"
  mediaKind: "all" | "img" | "video"
  recent?: boolean
  category?: string
  style?: string
  conversation?: string
  generationBatch?: string
  createdAfter?: string
  createdBefore?: string
  source?: string
  group?: string
  learningLibrary?: string
  learningEntry?: string
  learningRun?: string
  stackId?: string
  cursor?: string
}

export type AssetPage = {
  assets: MosaAsset[]
  nextCursor: string | null
  total: number | null
  revision: string | null
  /** The viewed stack's live summary, present only on stack-scoped pages
   * (GET /api/asset-stacks/:id/assets already returns it; count is the live
   * member number the empty-stack view exit reads — 355). */
  stack: { id: string; name: string; count: number; cover_asset_id: string | null } | null
}

type JsonValue = Record<string, unknown>

let token = ""
let desktopTokenPromise: Promise<string> | null = null
function takeBootstrapToken(): string {
  if (token) return token
  try {
    const params = new URLSearchParams(location.hash.slice(1))
    token = params.get("mosa-client-token")?.trim()
      || sessionStorage.getItem("mosa.client-token")?.trim()
      || ""
    if (params.has("mosa-client-token")) {
      if (token) sessionStorage.setItem("mosa.client-token", token)
      params.delete("mosa-client-token")
      history.replaceState(null, "", location.pathname + location.search
        + (params.toString() ? "#" + params.toString() : ""))
    }
  } catch { token = "" }
  return token
}

// 任务 311：桌面版的客户端凭据不再写进网址片段。渲染层先向主进程领取一次
// （主进程只对「已核实服务 origin 上的主框架」回答），再发任何请求；浏览器 /
// 源码模式没有 electronAPI，保留原来从 hash 读取的逻辑。
function desktopClientToken(): Promise<string> | null {
  if (typeof window === "undefined") return null
  // Cast the whole window: tests compile this file standalone without
  // desktop.ts's global Window augmentation.
  const bridge = (window as unknown as { electronAPI?: { getClientToken?: () => Promise<unknown> } }).electronAPI
  const getClientToken = bridge?.getClientToken
  if (typeof getClientToken !== "function") return null
  desktopTokenPromise ??= Promise.resolve(getClientToken())
    .then((value) => {
      const received = typeof value === "string" ? value.trim() : ""
      if (received) {
        token = received
        try { sessionStorage.setItem("mosa.client-token", received) } catch {}
      }
      return token
    })
    .catch(() => token)
  return desktopTokenPromise
}

/** Resolves the renderer's client capability before anything is sent: awaits
 * the desktop bridge when present, otherwise reads the browser hash bootstrap.
 * Every request helper goes through here, so no request leaves without the
 * capability (or its documented absence) having settled. */
export function ensureClientToken(): Promise<string> {
  return desktopClientToken() ?? Promise.resolve(takeBootstrapToken())
}

// 任务 314：HTML 响应不再顺带发能力 cookie。渲染层先确保拿到凭据
// （桌面版走 311 的 IPC，浏览器/源码模式读网址 hash），再 POST
// /api/client-session 用凭据换 HttpOnly cookie；<img>/<video>/EventSource
// 之后自动带 cookie，fetch 请求则同时带请求头。结果缓存在同一个 promise
// 里，并发的调用方只换一次；结束后释放，失败的下一次调用可以重试。
let clientSessionPromise: Promise<boolean> | null = null
export function ensureClientSession(): Promise<boolean> {
  if (!clientSessionPromise) {
    clientSessionPromise = (async () => {
      const clientToken = await ensureClientToken()
      if (!clientToken) return false
      try {
        const response = await fetch("/api/client-session", {
          method: "POST",
          headers: { "x-mosa-client-token": clientToken },
          credentials: "same-origin",
          cache: "no-store",
        })
        return response.ok
      } catch {
        return false
      }
    })()
    void clientSessionPromise.catch(() => {}).then(() => { clientSessionPromise = null })
  }
  return clientSessionPromise
}

export async function requestJson<T>(path: string, {
  method = "GET",
  body,
  signal,
  countMutation,
}: {
  method?: "GET" | "POST" | "PATCH" | "DELETE"
  body?: JsonValue
  signal?: AbortSignal
  /** Read-only POSTs (gallery-rows reconciliation, similar-check) must not
   * count as user mutations — the sync's own rows request would otherwise
   * invalidate every one of its merges. Default: every non-GET counts. */
  countMutation?: boolean
} = {}): Promise<T> {
  const endMutation = method === "GET" || countMutation === false ? null : beginMutation()
  try {
    return await requestJsonAttempt(path, { method, body, signal })
  } finally {
    endMutation?.()
  }
}

async function requestJsonAttempt<T>(path: string, {
  method = "GET",
  body,
  signal,
}: {
  method?: "GET" | "POST" | "PATCH" | "DELETE"
  body?: JsonValue
  signal?: AbortSignal
} = {}): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers: Record<string, string> = {}
    if (body) headers["content-type"] = "application/json"
    const clientToken = await ensureClientToken()
    if (clientToken) headers["x-mosa-client-token"] = clientToken
    const result = await fetch(path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
      // A live library view must never read a cached navigation/history page:
      // the asset list changes under the user's feet.
      cache: "no-store",
      signal,
    })
    const raw = await result.text()
    let data: JsonValue = {}
    try { data = raw ? JSON.parse(raw) as JsonValue : {} }
    catch {
      // 200 with a non-JSON body (proxy/gateway error page) must surface as an
      // error, never as an empty success the gallery would read as "no assets".
      // 任务 359：客户端错误带 code，describeError 按码出双语整句。
      if (!result.ok) throw httpError(result.status, result.statusText)
      throw httpError(result.status, `Invalid JSON response: HTTP ${result.status}`)
    }
    if (result.ok) return data as T
    // 任务 314：GET 也可能 401（读接口同样要凭据），统一走「重新换 cookie
    // 再重试一次」，不分修改类与否。
    if (attempt === 0 && data.code === "MOSA_CLIENT_UNAUTHORIZED" && await ensureClientSession()) continue
    const error = new Error(String(data.error || result.statusText || `HTTP ${result.status}`))
    if (typeof data.code === "string") (error as Error & { code?: string }).code = data.code
    // 服务端给了 error 文字但没有 code：保持无码，走未知错误兜底；只有没有
    // 可用错误文字的失败才按 HTTP_ERROR 出「无法连接本地服务（HTTP n）」。
    else if (!data.error) Object.assign(error, { code: "HTTP_ERROR", status: result.status })
    throw error
  }
  throw sessionExpiredError()
}

const e = encodeURIComponent

// ─── Mutation bookkeeping (review 2-6 C.3) ──────────────────────────────────
// Every mutating request bumps the epoch when it is sent and again when it
// settles (either way), and keeps a live count of mutations still in flight.
// The library-sync controller reads both: an epoch move under an in-flight
// reconcile invalidates its result, and a nonzero pending count postpones the
// merge until the user's own writes have landed (never flash back a change
// the user just made).
let mutationEpoch = 0
let pendingMutations = 0

function beginMutation(): () => void {
  mutationEpoch += 1
  pendingMutations += 1
  return () => {
    mutationEpoch += 1
    pendingMutations -= 1
  }
}

/** Read-only snapshot for the sync controller. */
export function readMutationState(): { epoch: number; pending: number } {
  return { epoch: mutationEpoch, pending: pendingMutations }
}

function positive(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

/** Task 412: does this asset's original animate? business_fields.animated is
 * authoritative once the derivative run (or the startup backfill) stamped it;
 * until then a .gif path counts as animated so GIFs can play right away, and
 * everything else stays still. */
export function assetIsAnimated(fields: JsonValue | null | undefined, path: string): boolean {
  const bag = fields && typeof fields === "object" && !Array.isArray(fields) ? fields as Record<string, unknown> : {}
  if (bag.animated === true) return true
  if (bag.animated === false) return false
  return /\.gif$/i.test(String(path || ""))
}

/** Server response carries names and properties in both normalized columns and
 * persisted business_fields; do not fabricate missing metadata. */
/** `cardList`: the payload is a gallery list answer, which may hold card rows
 * (MosaAsset.complete). Only there does `fields: "card"` mark one — anywhere
 * else it could only be an asset's own metadata key. */
export function normalizeAsset(input: JsonValue, project = "default", options: { cardList?: boolean } = {}): MosaAsset {
  const cardRow = options.cardList === true && input.fields === "card"
  const fields = (input.business_fields || {}) as JsonValue
  const source = (input.source || {}) as Record<string, unknown>
  const path = String(input.image_path || input.asset || "")
  const kind = String(source.media_kind || fields.media_kind || input.media_kind || "")
  const width = positive(input.width ?? fields.width, 1)
  const height = positive(input.height ?? fields.height, 1)
  const refs = input.references
  const image_url = String(input.image_url || "")
  const stackRaw = (input.stack && typeof input.stack === "object" ? input.stack : null) as JsonValue | null
  const sizeRaw = Number(input.size_bytes ?? fields.file_bytes ?? fields.size_bytes)
  const durationRaw = Number(fields.duration_seconds)
  // Gallery rows (and stack pages) carry the server's sort keys; detail
  // payloads do not. Preserve them verbatim so the reconcile comparator sees
  // exactly what the server ordered by.
  const nodeSortRaw = (input.node_sort && typeof input.node_sort === "object" ? input.node_sort : null) as JsonValue | null
  const nodeSort = nodeSortRaw ? {
    createdAt: String(nodeSortRaw.createdAt || ""),
    sortName: String(nodeSortRaw.sortName || ""),
    searchScore: nodeSortRaw.searchScore == null || !Number.isFinite(Number(nodeSortRaw.searchScore)) ? null : Number(nodeSortRaw.searchScore),
  } : undefined
  const stackPositionRaw = Number(input.stack_position)
  const stackPosition = input.stack_position != null && Number.isFinite(stackPositionRaw) ? stackPositionRaw : undefined
  // 提示词2: task 353 splits ChatGPT's two texts the other way round — new
  // captures store the real image-tool prompt as prompt and the model's
  // description of the finished image in source.model_caption, so 提示词2
  // shows the caption first. Older assets have no model_caption and keep the
  // previous display: the stored generation_request_prompt, but only while it
  // says something different from 提示词1 (post-353 captures already show it
  // as 提示词1, so the identical text would only duplicate the tab).
  const modelCaption = String(source.model_caption || "")
  // Only a non-empty text is a request prompt (a stray true or 5 from an
  // older API writer is not one): the same reading as the card query's
  // verdict below (gallery-page.mjs REQUEST_PROMPT_SQL), so a card and its
  // full row show the same 提示词2.
  const requestPrompt = [source.generation_request_prompt, fields.generation_request_prompt]
    .find((value): value is string => typeof value === "string" && value !== "") ?? ""
  // A card row's two texts are cut (MosaAsset.complete), so it carries the
  // server's verdict on the whole ones instead.
  const requestDiffers = cardRow
    ? input.request_prompt_differs === true
    : requestPrompt.trim() !== String(input.prompt || "").trim()
  const prompt2 = modelCaption || (requestPrompt && requestDiffers ? requestPrompt : "")
  return {
    id: String(input.id || ""),
    project_id: String(input.project_id || project),
    name: String(input.name || input.title || input.display_name || path.split(/[\\/]/).pop() || input.id || ""),
    favorite: input.favorite === true,
    width, height,
    mediaKind: kind === "video" || (kind !== "image" && (path ? isVideoPath(path) : isVideoUrl(image_url))) ? "video" : "image",
    animated: assetIsAnimated(fields, path),
    image_url,
    thumbnail_url: String(input.thumbnail_url || image_url),
    preview_url: String(input.preview_url || input.medium_url || image_url),
    medium_url: String(input.medium_url || input.preview_url || image_url),
    thumbnail_ready: input.thumbnail_ready !== false,
    medium_ready: input.medium_ready !== false && Boolean(input.medium_url),
    preview_ready: input.preview_ready !== false && Boolean(input.preview_url),
    image_path: path,
    prompt: String(input.prompt || ""),
    prompt2,
    // 任务 377：AI 用 asset_create 带上的 user_prompt 也算「用户指令」，
    // 详情页原来看不到它。
    user_instruction: String(source.user_message || fields.user_message || input.user_prompt || ""),
    note: String(input.curation_note || ""),
    introduction: String(fields.introduction || fields.description || input.description || ""),
    tags: asStringArray(input.tags),
    palette: asStringArray(input.palette),
    group: String(input.group || ""),
    theme: String(input.theme || ""),
    created_at: String(input.created_at || ""),
    updated_at: String(input.updated_at || ""),
    size_bytes: Number.isFinite(sizeRaw) && sizeRaw > 0 ? sizeRaw : null,
    duration_seconds: Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : null,
    format: path.match(/\.([a-z0-9]+)$/i)?.[1]?.toUpperCase() || "",
    deleted_at: input.deleted_at ? String(input.deleted_at) : null,
    trash_reason: input.trash_reason && typeof input.trash_reason === "object" && !Array.isArray(input.trash_reason)
      ? {
          code: String((input.trash_reason as Record<string, unknown>).code || ""),
          at: String((input.trash_reason as Record<string, unknown>).at || ""),
        }
      : null,
    child_asset_ids: asStringArray(input.child_asset_ids),
    stack: stackRaw ? {
      id: String(stackRaw.id || ""),
      count: Number(stackRaw.count || 0),
      name: String(stackRaw.name || ""),
      ...(stackRaw.match_count != null ? { match_count: Number(stackRaw.match_count) || 0 } : {}),
    } : null,
    ...(nodeSort ? { node_sort: nodeSort } : {}),
    ...(stackPosition != null ? { stack_position: stackPosition } : {}),
    source,
    references: Array.isArray(refs) ? refs as MosaReference[] : [],
    complete: !cardRow,
  }
}

/**
 * The one function for "a fresh gallery row replaces the card in the list"
 * (review 2-6 C.2 — the list-slimming task builds on this). The new row wins;
 * the fields only the detail endpoints fill (child_asset_ids after
 * normalization; pre-normalization the detail row also carries
 * recipe_snapshots/active_recipe_snapshot_id, which normalizeAsset drops) are
 * kept from the previous card when the row has nothing, so an incremental
 * merge never empties what the inspector loaded.
 *
 * Deliberate deviation from mergeAssetDetail on the stack annotation: gallery
 * rows come from endpoints whose annotation is view-authoritative — a row
 * without one means the asset is genuinely not a stack node in this view (a
 * moved-out cover, a flattened search hit). Keeping the old badge would leave
 * a ghost stack card that the next stack-touching merge then wrongly removes
 * (caught by the incremental oracle). Detail merges keep using
 * mergeAssetDetail, whose inputs really do lack annotations.
 */
export function mergeGalleryRow(previous: MosaAsset | undefined, row: MosaAsset): MosaAsset {
  let merged = keepLoadedText(previous, row)
  if (previous && !(merged.child_asset_ids?.length) && previous.child_asset_ids?.length) {
    merged = { ...merged, child_asset_ids: previous.child_asset_ids }
  }
  return merged
}

/** A card row (texts cut, see MosaAsset.complete) landing on a card whose
 * complete row is already loaded keeps that row's texts while the asset is
 * unchanged (same updated_at): the inspector must not fall back to a prefix,
 * and a copy must not read one. A changed asset takes the card row, still
 * showing the texts it already holds while they agree with it
 * (bridgeLoadedText); whoever shows it loads the complete row again. */
export function keepLoadedText(previous: MosaAsset | undefined, row: MosaAsset): MosaAsset {
  if (!previous) return row
  const completed = withCompleteText(row, previous)
  return completed !== row ? completed : bridgeLoadedText(row, previous)
}

/** The longest text a card row carries: the first characters of each long
 * text. The same number as CARD_TEXT_LIMIT in lib/sqlite-store/asset-records.mjs
 * (renderer code must not import lib/); test/gravityport-ui.test.mjs keeps the
 * two equal. */
export const CARD_TEXT_LIMIT = 300

/** The first CARD_TEXT_LIMIT characters (code points, as the card query's
 * substr counts them) of a text: what a card row holds of it. */
export function cutCardText(text: string): string {
  if (text.length <= CARD_TEXT_LIMIT) return text
  let end = 0
  for (let count = 0; count < CARD_TEXT_LIMIT && end < text.length; count += 1) {
    const code = text.charCodeAt(end)
    end += code >= 0xd800 && code <= 0xdbff && end + 1 < text.length ? 2 : 1
  }
  return text.slice(0, end)
}

/** Whether `cut` is what a card row holds of `whole`. */
function agreesWithCut(whole: unknown, cut: unknown): boolean {
  return typeof whole === "string" && typeof cut === "string"
    ? cutCardText(whole) === cut
    : JSON.stringify(whole) === JSON.stringify(cut)
}

/** A card row of another version of an asset the window holds long texts of
 * (a complete row, or one already bridged), shown with those texts while they
 * are read again.
 *
 * The complete row pairs with a card row by updated_at (withCompleteText), and
 * updated_at moves for reasons that leave every word alone: a finished
 * thumbnail, a tag, a note. Such a card row used to take the inspector back to
 * the opening of its texts until the read of the complete row of the new
 * version answered. The card row holds the first characters of each long text
 * (CARD_TEXT_LIMIT): when each of them is exactly the opening of the text held
 * (prompt, prompt 2, instruction, introduction and the cut texts of the
 * source), the held texts, the source and the references are laid under the
 * card row's own fields. The row stays a card (complete false): copying,
 * editing and the version canvas still wait for the read of its own version,
 * which also corrects a change past the opening that the card row cannot
 * show. Anything the opening does contradict (a rewritten prompt, another
 * model caption) shows the card row as it is. */
export function bridgeLoadedText(row: MosaAsset, previous: MosaAsset): MosaAsset {
  if (row.complete || previous.id !== row.id || previous.project_id !== row.project_id) return row
  // Rows built by hand (older fixtures, partial rows) may lack the long keys.
  if (row.references?.length) return row
  const texts = ["prompt", "prompt2", "user_instruction", "introduction"] as const
  const cardSource = row.source ?? {}
  const heldSource = previous.source ?? {}
  // A previous card row holds nothing a card row does not.
  const holdsMore = texts.some(key => previous[key] !== row[key])
    || (previous.references?.length ?? 0) > 0
    || Object.keys(heldSource).length > Object.keys(cardSource).length
  if (!holdsMore) return row
  if (!texts.every(key => agreesWithCut(previous[key], row[key]))) return row
  if (!Object.keys(cardSource).every(key => agreesWithCut(heldSource[key], cardSource[key]))) return row
  return {
    ...row,
    prompt: previous.prompt,
    prompt2: previous.prompt2,
    user_instruction: previous.user_instruction,
    introduction: previous.introduction,
    source: previous.source,
    references: previous.references,
  }
}

/** One asset version (`project\0id\0updated_at`): what a complete row's
 * texts were read for. */
export function loadedTextKey(asset: Pick<MosaAsset, "project_id" | "id" | "updated_at">): string {
  return `${asset.project_id}\u0000${asset.id}\u0000${asset.updated_at}`
}

/** keepLoadedText for a reload that replaces the whole list (a view switch,
 * a same-view refresh): every card row of an unchanged asset whose complete
 * row the window had keeps that row's texts — except the versions named
 * `stale` (loadedTextKey): texts read before the library changed in a way
 * update times do not show (a server repair keeps updated_at). A card row of
 * a changed asset shows the texts the window holds of it while they agree
 * with it (bridgeLoadedText): those of a complete row not named stale, and
 * those of a bridged row only in a reload that names none (when it does, how
 * old a bridged row's texts are is exactly what is not known). Returns `next`
 * itself when nothing was kept. */
export function keepLoadedTexts(
  previous: readonly MosaAsset[],
  next: MosaAsset[],
  stale?: ReadonlySet<string> | null,
): MosaAsset[] {
  const holding = new Map<string, MosaAsset>()
  for (const item of previous) {
    if (item.complete ? !stale?.has(loadedTextKey(item)) : !stale) holding.set(`${item.project_id}\u0000${item.id}`, item)
  }
  if (!holding.size) return next
  let kept = false
  const merged = next.map(row => {
    const held = row.complete ? undefined : holding.get(`${row.project_id}\u0000${row.id}`)
    const result = held && held !== row ? keepLoadedText(held, row) : row
    if (result !== row) kept = true
    return result
  })
  return kept ? merged : next
}

/** The card row with the texts of `full`, a complete row of the same asset
 * version (same updated_at) — the card's sort keys, stack annotations and
 * everything else stay its own. Any other pairing (an answer older or newer
 * than the card, a card already complete, another project) leaves the card
 * as it is. */
export function withCompleteText(row: MosaAsset, full: MosaAsset): MosaAsset {
  if (row.complete || !full.complete || full.id !== row.id || full.project_id !== row.project_id
    || full.updated_at !== row.updated_at) return row
  return {
    ...row,
    prompt: full.prompt,
    prompt2: full.prompt2,
    user_instruction: full.user_instruction,
    introduction: full.introduction,
    source: full.source,
    references: full.references,
    complete: true,
  }
}

/** The single-asset answer a card asked for (loading its complete texts)
 * landing on its row. The same version gives a card its texts
 * (withCompleteText). A newer one means the asset changed after the row was
 * read and the live sync has not brought that yet: the row — a card, or one
 * already completed by an older answer — takes the newer texts and their
 * update time, so it is complete for that version; waiting for a card of
 * that version instead could wait forever (a dropped sync batch), leaving
 * the inspector on a prefix and an edit or the version canvas waiting on it.
 * Everything else (favorite, name, group, tags, note, stack members) stays
 * the row's: those decide where the card sits in this view and how many the
 * view holds, which only the gallery's own rows may change. An older answer,
 * or the same version over a complete row, leaves the row as it is. */
export function takeCompleteAnswer(row: MosaAsset, full: MosaAsset): MosaAsset {
  if (!full.complete || full.id !== row.id || full.project_id !== row.project_id) return row
  if (!row.complete && full.updated_at === row.updated_at) return withCompleteText(row, full)
  if (!revisionIsNewer(full.updated_at, row.updated_at)) return row
  return withCompleteText({ ...row, updated_at: full.updated_at, complete: false }, full)
}

/** A detail read (the selection's, the live sync's refresh of the inspected
 * card) landing on its row. The answer replaces the row as mergeAssetDetail
 * does, unless the row is newer: a late answer never puts an older version
 * back, complete or not. The row keeps what only a gallery page knows — its
 * sort keys and its place in a stack (mergeAssetDetail keeps the stack
 * annotation). Another project's asset of the same id is left alone. */
export function mergeDetailAnswer(row: MosaAsset, full: MosaAsset): MosaAsset {
  if (full.id !== row.id || full.project_id !== row.project_id) return row
  if (revisionIsNewer(row.updated_at, full.updated_at)) return row
  const merged = mergeAssetDetail(row, full)
  const keepSort = Boolean(row.node_sort) && !merged.node_sort
  const keepPosition = row.stack_position !== undefined && merged.stack_position === undefined
  if (!keepSort && !keepPosition) return merged
  return {
    ...merged,
    ...(keepSort ? { node_sort: row.node_sort } : {}),
    ...(keepPosition ? { stack_position: row.stack_position } : {}),
  }
}

/** The gallery list after a version-tree jump read `full`: a loaded row takes
 * the detail without losing its sort keys (mergeDetailAnswer), a version not
 * loaded yet joins at the end. */
export function mergeHistoryAsset(list: readonly MosaAsset[], full: MosaAsset): MosaAsset[] {
  return list.some(item => item.id === full.id)
    ? list.map(item => item.id === full.id ? mergeDetailAnswer(item, full) : item)
    : [...list, full]
}

/** Whether update time `candidate` is later than `base`. Unreadable times are
 * never later. */
export function revisionIsNewer(candidate: string, base: string): boolean {
  const later = Date.parse(candidate)
  const earlier = Date.parse(base)
  return Number.isFinite(later) && Number.isFinite(earlier) && later > earlier
}

/** Derivative widths depend on source aspect ratio: 400/960/1600 are LONGEST
 * edges, not widths. Correct descriptors let Retina choose a sharp rendition
 * without eagerly fetching every original at Library scale. */
export function galleryImageSrcSet(asset: MosaAsset): string {
  const longest = Math.max(asset.width, asset.height, 1)
  const ratio = asset.width / longest
  const items = [
    [asset.thumbnail_url, asset.thumbnail_ready, 400],
    [asset.medium_url, asset.medium_ready, 960],
    [asset.preview_url, asset.preview_ready, 1600],
  ] as const
  const seen = new Set<string>()
  return items.filter(([url, ready]) => url && ready && url !== asset.image_url)
    .filter(([url]) => { if (seen.has(url)) return false; seen.add(url); return true })
    .map(([url, , edge]) => `${url} ${Math.max(1, Math.min(asset.width, Math.round(edge * ratio)))}w`)
    .join(", ")
}

/** The detail endpoints (single GET, PATCH, favorite) answer with the raw asset
 * row and carry no stack-cover annotation; merging such a detail over a grid
 * row must keep the gallery page's node annotation, or the inspected stack
 * silently loses its badge in the grid. */
export function mergeAssetDetail(previous: MosaAsset | undefined, full: MosaAsset): MosaAsset {
  if (!previous?.stack || full.stack) return full
  return { ...full, stack: previous.stack }
}

export async function fetchProjects(signal?: AbortSignal): Promise<string[]> {
  const data = await requestJson<{ projects?: unknown }>(`/api/projects`, { signal })
  return asStringArray(data?.projects)
}

export async function fetchNavigation(project: string, signal?: AbortSignal): Promise<MosaNavigation> {
  const data = await requestJson<{ navigation?: JsonValue }>(`/api/navigation?project=${e(project)}`, { signal })
  const navigation = data.navigation || {}
  const rawSources = Array.isArray(navigation.sourceTypes) ? navigation.sourceTypes : []
  const rawGroups = Array.isArray(navigation.groups) ? navigation.groups : []
  return {
    total: Number(navigation.total || 0),
    favorites: Number(navigation.favorites || 0),
    unorganized: Number(navigation.unorganized || 0),
    trash: Number(navigation.trash || 0),
    // Task 383: keep "absent" distinct from 0 — the JSON backend never sends
    // this field, and its trash line must hide instead of claiming 0 KB.
    trashReclaimableBytes: navigation.trashReclaimableBytes === undefined
      ? undefined
      : Number(navigation.trashReclaimableBytes || 0),
    sourceTypes: rawSources.filter(Array.isArray).map((entry: unknown[]) => [
      String(entry[0] || ""), Number(entry[1] || 0),
    ]),
    groups: rawGroups.map((entry: unknown) => {
      if (Array.isArray(entry)) return { name: String(entry[0] || ""), count: Number(entry[1] || 0), color: "" }
      const item = entry as JsonValue
      return { name: String(item.name || ""), count: Number(item.count || 0), color: String(item.color || "") }
    }).filter(group => group.name),
    learningLibraries: Array.isArray(navigation.learningLibraries)
      ? navigation.learningLibraries.map((entry: unknown) => {
          const item = entry as JsonValue
          return { id: String(item.id || ""), name: String(item.name || ""), count: Number(item.count || 0) }
        }).filter(library => library.id)
      : undefined,
  }
}

export async function fetchLibraryLocation(project: string, signal?: AbortSignal): Promise<MosaLibraryLocation> {
  const data = await requestJson<JsonValue>(`/api/library-path?project=${e(project)}`, { signal })
  return {
    path: String(data.path || ""),
    libraryDir: String(data.libraryDir || ""),
    codexGeneratedImagesDir: String(data.codexGeneratedImagesDir || ""),
    storage: String(data.storage || "json"),
    supportedMediaExtensions: asStringArray(data.supportedMediaExtensions),
  }
}

export async function fetchHealth(signal?: AbortSignal) {
  const data = await requestJson<JsonValue>("/api/health", { signal })
  return {
    productVersion: String(data.productVersion || ""),
    gitSha: String(data.gitSha || ""),
    uiFingerprint: String(data.uiFingerprint || ""),
    distribution: String(data.distribution || ""),
  }
}

export type MosaWebCaptureQueueItem = {
  id: string
  provider: string
  mediaKind: "image" | "video"
  promptStatus: string
  generationStatus: string
  attempts: number
  lastError: string
}

/** GET /api/web-capture — the bridge snapshot behind the Settings → 连接
 * extension card. Field names follow lib/web-capture-ingest.ts status(). */
export type MosaWebCaptureStatus = {
  enabled: boolean
  tokenConfigured: boolean
  lastIngestAt: string | null
  lastExtensionVersion: string
  lastExtensionId: string
  lastManagedInstallId: string
  managedExtension: {
    available: boolean
    path?: string
    version?: string
    installId?: string
    extensionManaged?: boolean
  }
  totalImported: number
  lastError: string | null
  // storageBytes/storageLimitBytes/urlOnly/evicted come from the extension's
  // offline-queue diagnostics (0.15.44+, review 2-2); older extensions report
  // none of them and they stay 0.
  queue: {
    reportedAt: string | null
    pending: number
    failed: number
    storageBytes: number
    storageLimitBytes: number
    urlOnly: number
    evicted: number
    items: MosaWebCaptureQueueItem[]
  }
  retryRequestId: number
}

function normalizeWebCaptureStatus(input: JsonValue, managedExtension: JsonValue = {}): MosaWebCaptureStatus {
  const queue = (input.queue && typeof input.queue === "object" ? input.queue : {}) as JsonValue
  const items = Array.isArray(queue.items) ? queue.items : []
  const serverTime = (value: unknown): string | null =>
    typeof value === "string" && value && Number.isFinite(Date.parse(value)) ? value : null
  const boundedCount = (value: unknown) => Math.max(0, Number(value || 0))
  return {
    enabled: input.enabled === true,
    tokenConfigured: input.tokenConfigured === true,
    lastIngestAt: serverTime(input.lastIngestAt),
    lastExtensionVersion: String(input.lastExtensionVersion || ""),
    lastExtensionId: String(input.lastExtensionId || ""),
    lastManagedInstallId: String(input.lastManagedInstallId || ""),
    managedExtension: managedExtension.available === true
      ? { available: true, path: String(managedExtension.path || ""), version: String(managedExtension.version || ""),
          installId: String(managedExtension.installId || ""), extensionManaged: managedExtension.extensionManaged === true }
      : { available: false },
    totalImported: Math.max(0, Number(input.totalImported || 0)),
    lastError: typeof input.lastError === "string" && input.lastError ? input.lastError : null,
    queue: {
      reportedAt: serverTime(queue.reportedAt),
      pending: boundedCount(queue.pending),
      failed: boundedCount(queue.failed),
      storageBytes: boundedCount(queue.storageBytes),
      storageLimitBytes: boundedCount(queue.storageLimitBytes),
      urlOnly: boundedCount(queue.urlOnly),
      evicted: boundedCount(queue.evicted),
      items: items.map((row: unknown) => {
        const item = (row && typeof row === "object" && !Array.isArray(row) ? row : {}) as JsonValue
        return {
          id: String(item.id || ""),
          provider: String(item.provider || ""),
          mediaKind: item.mediaKind === "video" ? "video" : "image",
          promptStatus: String(item.promptStatus || ""),
          generationStatus: String(item.generationStatus || ""),
          attempts: Math.max(0, Number(item.attempts || 0)),
          lastError: String(item.lastError || ""),
        }
      }),
    },
    retryRequestId: Math.max(0, Number(input.retryRequestId || 0)),
  }
}

export async function fetchWebCaptureStatus(signal?: AbortSignal): Promise<MosaWebCaptureStatus> {
  const data = await requestJson<{ bridge?: JsonValue; managedExtension?: JsonValue }>("/api/web-capture", { signal })
  return normalizeWebCaptureStatus(data.bridge || {}, data.managedExtension || {})
}

/** POST /api/web-capture/retry — asks the paired extension to replay its
 * queue. Returns the server's retryRequestId so callers can tell rounds apart. */
export async function requestWebCaptureRetry(): Promise<number> {
  const data = await requestJson<{ retryRequestId?: number }>("/api/web-capture/retry", { method: "POST" })
  return Math.max(0, Number(data.retryRequestId || 0))
}

// Task 452 — GET /api/bridges, the capture snapshot behind the Settings → 连接
// 本机 AI 工具 card. Field names follow the status() shapes in
// lib/codex-image-bridge.ts, lib/grok-media-bridge.ts and
// lib/cowart-bridge-manager.ts. Every field is normalized here so a missing
// or malformed field degrades to a default instead of crashing the card.

/** Codex / Grok / Jimeng desktop share one status shape (Grok leaves imagesDir empty). */
export type MosaBridgeToolStatus = {
  enabled: boolean
  lastScanAt: string | null
  lastImportedAt: string | null
  totalImported: number
  lastError: string | null
  lastErrorCode: string | null
  lastWarning: string | null
  /** Whether the tool's data folders existed at the last scan; null before the first scan. */
  sourceFound: boolean | null
  imagesDir: string
  sessionsDir: string
  /** Jimeng desktop only: the app's save-record folder. */
  registryDir: string
  /** Jimeng desktop only: the folder a permission error came from. */
  lastErrorDir: string
  /** Jimeng desktop only: the save records use a version GravityPort does not know. */
  unsupportedVersion: boolean
}

export type MosaBridgeCowartSource = {
  projectDir: string
  trusted: boolean
  lastError: string | null
  lastErrorCode: string | null
}

export type MosaBridgeCowartStatus = {
  enabled: boolean
  lastScanAt: string | null
  registeredCount: number
  monitoredCount: number
  lastError: string | null
  lastErrorCode: string | null
  sources: MosaBridgeCowartSource[]
}

export type MosaBridgeDiscoveryStatus = {
  lastError: string | null
  lastErrorCode: string | null
}

export type MosaBridgesStatus = {
  /** The user's home directory, only used to show paths as "~/…". */
  homeDir: string
  codex: MosaBridgeToolStatus
  grok: MosaBridgeToolStatus
  jimengDesktop: MosaBridgeToolStatus
  cowart: MosaBridgeCowartStatus
  cowartDiscovery: MosaBridgeDiscoveryStatus
}

function serverTimeString(value: unknown): string | null {
  return typeof value === "string" && value && Number.isFinite(Date.parse(value)) ? value : null
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null
}

function normalizeBridgeToolStatus(input: JsonValue): MosaBridgeToolStatus {
  const row = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as JsonValue
  return {
    enabled: row.enabled === true,
    lastScanAt: serverTimeString(row.lastScanAt),
    lastImportedAt: serverTimeString(row.lastImportedAt),
    totalImported: Math.max(0, Number(row.totalImported || 0)),
    lastError: nullableString(row.lastError),
    lastErrorCode: nullableString(row.lastErrorCode),
    lastWarning: nullableString(row.lastWarning),
    sourceFound: row.sourceFound === true ? true : row.sourceFound === false ? false : null,
    imagesDir: String(row.imagesDir || ""),
    sessionsDir: String(row.sessionsDir || ""),
    registryDir: String(row.registryDir || ""),
    lastErrorDir: String(row.lastErrorDir || ""),
    unsupportedVersion: row.unsupportedVersion === true,
  }
}

function normalizeBridgeCowartStatus(input: JsonValue): MosaBridgeCowartStatus {
  const row = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as JsonValue
  const sources = Array.isArray(row.sources) ? row.sources : []
  return {
    enabled: row.enabled === true,
    lastScanAt: serverTimeString(row.lastScanAt),
    registeredCount: Math.max(0, Number(row.registeredCount || 0)),
    monitoredCount: Math.max(0, Number(row.monitoredCount || 0)),
    lastError: nullableString(row.lastError),
    lastErrorCode: nullableString(row.lastErrorCode),
    sources: sources.map((entry: unknown) => {
      const source = (entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {}) as JsonValue
      return {
        projectDir: String(source.projectDir || ""),
        trusted: source.trusted === true,
        lastError: nullableString(source.lastError),
        lastErrorCode: nullableString(source.lastErrorCode),
      }
    }),
  }
}

export async function fetchBridgeStatus(signal?: AbortSignal): Promise<MosaBridgesStatus> {
  const data = await requestJson<Record<string, JsonValue>>("/api/bridges", { signal })
  const discovery = (data?.cowartDiscovery && typeof data.cowartDiscovery === "object" ? data.cowartDiscovery : {}) as JsonValue
  return {
    homeDir: typeof data?.homeDir === "string" ? data.homeDir : "",
    codex: normalizeBridgeToolStatus(data?.codex || {}),
    grok: normalizeBridgeToolStatus(data?.grok || {}),
    jimengDesktop: normalizeBridgeToolStatus(data?.jimengDesktop || {}),
    cowart: normalizeBridgeCowartStatus(data?.cowart || {}),
    cowartDiscovery: {
      lastError: nullableString(discovery.lastError),
      lastErrorCode: nullableString(discovery.lastErrorCode),
    },
  }
}

// Task 333 — pairing requests awaiting the user's decision. The server never
// includes the token or the raw extension origin in these rows.
export type MosaWebCapturePairRequest = {
  id: string
  extensionId: string
  extensionVersion: string
  knownExtension: boolean
  createdAt: number
  expiresAt: number
}

/** GET /api/web-capture/pair-requests — the client-authenticated pairing
 * queue. The list is authoritative; SSE only signals "refetch". */
export async function fetchWebCapturePairRequests(signal?: AbortSignal): Promise<MosaWebCapturePairRequest[]> {
  const data = await requestJson<{ requests?: JsonValue }>("/api/web-capture/pair-requests", { signal })
  const rows = Array.isArray(data.requests) ? data.requests : []
  return rows
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row))
    .map(row => ({
      id: String(row.id || ""),
      extensionId: String(row.extensionId || ""),
      extensionVersion: String(row.extensionVersion || ""),
      knownExtension: row.knownExtension === true,
      createdAt: Number(row.createdAt || 0),
      expiresAt: Number(row.expiresAt || 0),
    }))
    .filter(row => row.id)
}

/** POST /api/web-capture/pair-requests/<id>/decision — allow or deny one
 * pending pairing request. Unknown/expired ids answer 404. */
export async function decideWebCapturePairRequest(id: string, allow: boolean): Promise<void> {
  await requestJson(`/api/web-capture/pair-requests/${encodeURIComponent(id)}/decision`, {
    method: "POST",
    body: { allow },
  })
}

// Task 385 — live deletion requests: a viewer-shown asset that an AI assistant
// (MCP) wants to move to Trash. The server's list is
// authoritative; SSE `live-deletion-requests` only signals a refetch.
export type MosaLiveDeletionRequest = {
  id: string
  projectId: string
  assetId: string
  requesterName: string
  expiresAt: number
}

/** GET /api/live-deletion-requests — pending, unexpired, oldest first. The
 * payload carries the server's `now` so the countdown uses one clock. */
export async function fetchLiveDeletionRequests(signal?: AbortSignal): Promise<{ rows: MosaLiveDeletionRequest[]; serverNow: number }> {
  const data = await requestJson<{ requests?: JsonValue; now?: number }>("/api/live-deletion-requests", { signal })
  const rows = (Array.isArray(data.requests) ? data.requests : [])
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row))
    .map(row => {
      const requester = row.requester && typeof row.requester === "object" && !Array.isArray(row.requester)
        ? row.requester as Record<string, unknown>
        : {}
      return {
        id: String(row.id || ""),
        projectId: String(row.projectId || "default"),
        assetId: String(row.assetId || ""),
        requesterName: String(requester.name || ""),
        expiresAt: Number(row.expiresAt || 0),
      }
    })
    .filter(row => row.id)
  return { rows, serverNow: Number(data.now || 0) }
}

/** POST /api/live-deletion-requests/<id>/decision — the user's answer. An
 * expired request answers 409 (written as timeout server-side); an unknown
 * id answers 404; both mean "the dialog is gone either way". */
export async function decideLiveDeletionRequest(
  id: string,
  result: "allow" | "deny" | "timeout",
): Promise<void> {
  await requestJson(`/api/live-deletion-requests/${encodeURIComponent(id)}/decision`, {
    method: "POST",
    body: { result },
  })
}

/** POST /api/viewer-presence — which asset the viewer shows right now, or
 * null when it closed. Failures are silently ignored by callers. */
export async function reportViewerPresence(projectId: string, assetId: string | null): Promise<void> {
  // Presence changes no asset: counting it as a mutation would make the live
  // sync defer or discard its merges on every 10 s heartbeat — and the
  // viewer-close report would race the viewer-close release, leaving a card
  // the view no longer matches on screen.
  await requestJson("/api/viewer-presence", {
    method: "POST",
    body: { projectId, assetId },
    countMutation: false,
  })
}

function buildAssetParams(q: AssetQuery, options: { limit: number; cursor?: string; includeTotal?: boolean }) {
  const request = galleryRequestOf(q)
  const params = new URLSearchParams({
    project: q.project, q: request.query, sort: request.sort, limit: String(options.limit),
  })
  if (options.includeTotal === false) params.set("includeTotal", "0")
  if (request.scope !== "all") params.set(request.scope, "1")
  if (request.recent) params.set("recent", "1")
  for (const [name, value] of Object.entries(request.facets)) {
    if (value) params.set(name, value)
  }
  for (const name of ["mediaKind", "createdAfter", "createdBefore", "learningLibrary", "learningEntry", "learningRun"] as const) {
    const value = request[name]
    if (value) params.set(name, value)
  }
  if (options.cursor) params.set("cursor", options.cursor)
  return params
}

function assetPagePath(q: AssetQuery, params: URLSearchParams) {
  return q.stackId
    ? `/api/asset-stacks/${e(q.stackId)}/assets?${params}`
    : `/api/assets?${params}&view=gallery`
}

export async function fetchAssetPage(q: AssetQuery, options: { limit?: number; cursor?: string; includeTotal?: boolean; signal?: AbortSignal } = {}): Promise<AssetPage> {
  const params = buildAssetParams(q, { limit: options.limit ?? 100, cursor: options.cursor, includeTotal: options.includeTotal })
  // The gallery keeps every loaded card in memory: ask for card rows (long
  // texts cut, see MosaAsset.complete) instead of full asset records.
  params.set("fields", "card")
  const data = await requestJson<JsonValue>(assetPagePath(q, params), { signal: options.signal })
  const page = (data.page && typeof data.page === "object" ? data.page : {}) as JsonValue
  const stackRaw = data.stack && typeof data.stack === "object" ? (data.stack as JsonValue) : null
  return {
    assets: (Array.isArray(data.assets) ? data.assets : []).map(item => normalizeAsset(item as JsonValue, q.project, { cardList: true })),
    nextCursor: page.nextCursor ? String(page.nextCursor) : null,
    total: page.total == null || !Number.isFinite(Number(page.total)) ? null : Number(page.total),
    revision: data.revision == null ? null : String(data.revision),
    stack: stackRaw
      ? {
        id: String(stackRaw.id ?? ""),
        name: String(stackRaw.name ?? ""),
        count: Number(stackRaw.count ?? 0),
        cover_asset_id: stackRaw.cover_asset_id ? String(stackRaw.cover_asset_id) : null,
      }
      : null,
  }
}

export async function fetchAssetSelectionPage(
  q: AssetQuery,
  options: { limit: number; cursor?: string; includeTotal: boolean; signal: AbortSignal },
) {
  const params = buildAssetParams(q, options)
  params.set("fields", "selection")
  const data = await requestJson<{
    assets?: Array<{ id: string; image_path?: string; stack?: { id: string } }>
    page?: { nextCursor?: string | null; total?: number | null }
  }>(assetPagePath(q, params), { signal: options.signal })
  return {
    assets: Array.isArray(data.assets) ? data.assets : [],
    nextCursor: data.page?.nextCursor ?? null,
    total: data.page?.total ?? null,
  }
}

export async function fetchAsset(project: string, id: string, signal?: AbortSignal) {
  return (await fetchAssetDetail(project, id, signal)).asset
}

/** The recipe history a full asset row carries (the same snapshots the
 * `/recipes` endpoint answers: both are built by sqliteRecipeHistory), or
 * undefined when the row has none (a store without recipe snapshots, which
 * answers `/recipes` with an error). */
export function recipeHistoryOfRow(row: JsonValue, project = "default"): MosaRecipeHistory | undefined {
  if (!Array.isArray(row.recipe_snapshots) || !row.id) return undefined
  const history: MosaRecipeHistory & { asset_id: string; project_id: string } = {
    project_id: String(row.project_id || project),
    asset_id: String(row.id),
    snapshots: row.recipe_snapshots as MosaRecipeHistory["snapshots"],
  }
  if (typeof row.active_recipe_snapshot_id === "string") history.active_snapshot_id = row.active_recipe_snapshot_id
  return history
}

/** The asset plus the recipe history its row carries: the inspector shows the
 * references from it without asking `/recipes` for what it just received. */
export async function fetchAssetDetail(project: string, id: string, signal?: AbortSignal): Promise<{ asset: MosaAsset; recipes: MosaRecipeHistory | undefined }> {
  const data = await requestJson<{ asset?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}`, { signal })
  const row = data.asset || {}
  return { asset: normalizeAsset(row, project), recipes: recipeHistoryOfRow(row, project) }
}

// ─── Incremental sync endpoints (review 2-6) ────────────────────────────────

/** One journaled library change; shape mirrors lib/sqlite-asset-store.mjs
 * listLibraryChangesSince rows and the SSE library-changed payload. */
export type MosaLibraryChange = {
  revision: number
  kind: string
  entityType: string
  entityId: string
  flags: string[]
  assetIds: string[]
  detail: Record<string, unknown>
}

export type MosaLibraryChangesEnvelope = {
  sinceRevision: number | null
  currentRevision: number
  oldestRevision: number | null
  complete: boolean
  changes: MosaLibraryChange[]
}

export async function fetchLibraryRevision(project: string): Promise<string> {
  const data = await requestJson<{ revision?: unknown }>(`/api/library-revision?project=${e(project)}`)
  return String(data.revision ?? "")
}

export async function fetchLibraryChanges(project: string, since: number, signal?: AbortSignal): Promise<MosaLibraryChangesEnvelope> {
  const data = await requestJson<JsonValue>(`/api/library-changes?project=${e(project)}&since=${e(String(since))}`, { signal })
  const changes = Array.isArray(data.changes) ? data.changes : []
  return {
    sinceRevision: data.sinceRevision == null ? null : Number(data.sinceRevision),
    currentRevision: Number(data.currentRevision || 0),
    oldestRevision: data.oldestRevision == null ? null : Number(data.oldestRevision),
    complete: data.complete !== false,
    changes: changes.map((row): MosaLibraryChange => {
      const record = (row && typeof row === "object" && !Array.isArray(row) ? row : {}) as JsonValue
      const detail = record.detail
      return {
        revision: Number(record.revision || 0),
        kind: String(record.kind || ""),
        entityType: String(record.entityType || ""),
        entityId: String(record.entityId || ""),
        flags: asStringArray(record.flags),
        assetIds: asStringArray(record.assetIds),
        detail: detail && typeof detail === "object" && !Array.isArray(detail) ? detail as Record<string, unknown> : {},
      }
    }),
  }
}

/** The current gallery request, in the shape POST /api/gallery-rows reads. */
export type MosaGalleryRowsQuery = Omit<AssetQuery, "q" | "cursor" | "sort"> & {
  query: string
  sort: string
}

export function galleryRowsQueryOf({ q, cursor: _cursor, ...filters }: AssetQuery): MosaGalleryRowsQuery {
  return { ...filters, query: q }
}

export type GalleryScope = {
  request: ReturnType<typeof galleryRequestOf>
  stackOf?: Record<string, string>
  loadedThrough?: string | null
  /** Client-only hint that keeps a matching member in a split stack's last batch. */
  coverOf?: Record<string, string>
}

export type MosaGalleryRows = {
  rows: MosaAsset[]
  rowByAssetId: Record<string, string>
  afterCursorRowIds: string[]
  total: number | null
  stack: { id: string; name: string; count: number; cover_asset_id: string | null } | null
}

// Pages, reconciliation and writes must agree on membership. Paging and
// journal cursors only constrain a read, never the selection itself.
export function galleryRequestOf(input: AssetQuery | MosaGalleryRowsQuery) {
  const query = "q" in input ? galleryRowsQueryOf(input) : input
  return {
    view: "gallery" as const,
    scope: query.scope,
    query: query.query,
    sort: query.sort,
    facets: {
      group: query.group || "",
      ...(query.source ? { source: query.source } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.style ? { style: query.style } : {}),
      ...(query.conversation ? { conversation: query.conversation } : {}),
      ...(query.generationBatch ? { generationBatch: query.generationBatch } : {}),
    },
    ...(query.scope === "recent" || query.recent ? { recent: true } : {}),
    ...(query.createdAfter ? { createdAfter: query.createdAfter } : {}),
    ...(query.createdBefore ? { createdBefore: query.createdBefore } : {}),
    ...(query.mediaKind !== "all" ? { mediaKind: query.mediaKind } : {}),
    ...(query.learningLibrary ? {
      learningLibrary: query.learningLibrary,
      ...(query.learningEntry ? { learningEntry: query.learningEntry } : {}),
      ...(query.learningRun ? { learningRun: query.learningRun } : {}),
    } : {}),
    ...(query.stackId ? { stackId: query.stackId } : {}),
  }
}

// The server answers 413 above 1000 ids per request; chunk and merge.
const GALLERY_ROWS_CHUNK_SIZE = 1000

export async function fetchGalleryRows(
  query: MosaGalleryRowsQuery,
  assetIds: readonly string[],
  boundaryCursor: string | null,
  stackIds: readonly string[] = [],
): Promise<MosaGalleryRows> {
  const ids = [...new Set(assetIds)]
  const stacks = [...new Set(stackIds)]
  const request: JsonValue = {
    ...galleryRequestOf(query),
    ...(boundaryCursor ? { boundaryCursor } : {}),
    ...(stacks.length ? { affectedStackIds: stacks } : {}),
  }
  const merged: MosaGalleryRows = { rows: [], rowByAssetId: {}, afterCursorRowIds: [], total: null, stack: null }
  // 纯堆叠编号的批次（封面替换：新封面 id 不在任何 journal assetIds 里）
  // 也要发请求，否则节点行拿不到。
  const chunks = ids.length
    ? Array.from({ length: Math.ceil(ids.length / GALLERY_ROWS_CHUNK_SIZE) }, (_, index) => ids.slice(index * GALLERY_ROWS_CHUNK_SIZE, (index + 1) * GALLERY_ROWS_CHUNK_SIZE))
    : stacks.length ? [[]] : []
  for (const chunk of chunks) {
    const data = await requestJson<JsonValue>("/api/gallery-rows", {
      method: "POST",
      countMutation: false,
      // Card rows, the same shape fetchAssetPage loads (MosaAsset.complete).
      body: { projectId: query.project, assetIds: chunk, request, fields: "card" } as JsonValue,
    })
    for (const item of Array.isArray(data.rows) ? data.rows : []) {
      merged.rows.push(normalizeAsset(item as JsonValue, query.project, { cardList: true }))
    }
    const byId = (data.rowByAssetId && typeof data.rowByAssetId === "object" && !Array.isArray(data.rowByAssetId)
      ? data.rowByAssetId : {}) as JsonValue
    for (const [id, nodeId] of Object.entries(byId)) merged.rowByAssetId[id] = String(nodeId || id)
    for (const id of Array.isArray(data.afterCursorRowIds) ? data.afterCursorRowIds : []) {
      merged.afterCursorRowIds.push(String(id))
    }
    if (chunk === chunks[0]) {
      merged.total = data.total == null || !Number.isFinite(Number(data.total)) ? null : Number(data.total)
      const stack = data.stack
      if (stack && typeof stack === "object" && !Array.isArray(stack)) {
        const record = stack as JsonValue
        merged.stack = {
          id: String(record.id || ""),
          name: String(record.name || ""),
          count: Number(record.count || 0),
          cover_asset_id: record.cover_asset_id == null ? null : String(record.cover_asset_id),
        }
      }
    }
  }
  return merged
}

export async function toggleAssetFavorite(project: string, id: string) {
  const result = await requestJson<{ asset?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}/favorite`, { method: "POST" })
  return normalizeAsset(result.asset || {}, project)
}

export async function updateAssetMetadata(project: string, id: string, patch: { prompt?: string; references?: MosaReference[] }) {
  const result = await requestJson<{ asset?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}`, {
    method: "PATCH", body: patch as JsonValue,
  })
  return normalizeAsset(result.asset || {}, project)
}

/** Adds and/or removes tags. Only the change is sent: the library applies it
 * to the tags the asset has at that moment, so a tag added meanwhile from
 * another window or by an assistant stays. The answer carries the resulting
 * list, which may hold more than this window knew about. */
export async function changeAssetTags(project: string, id: string, change: { add?: string[]; remove?: string[] }) {
  const body: JsonValue = {}
  if (change.add?.length) body.addTags = change.add
  if (change.remove?.length) body.removeTags = change.remove
  const result = await requestJson<{ asset?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}`, {
    method: "PATCH", body,
  })
  return normalizeAsset(result.asset || {}, project)
}

/** Saves the asset note. Only curation_note is sent, so 整理好 stays as it is. */
export async function updateAssetNote(project: string, id: string, note: string) {
  const result = await requestJson<{ asset?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}/curation`, {
    method: "PATCH", body: { curation_note: note },
  })
  return normalizeAsset(result.asset || {}, project)
}

export type MosaCanvasMark = {
  x: number
  y: number
  text: string
  id?: string
}

export type MosaAssetCanvasState = {
  is_final: boolean
  marks: MosaCanvasMark[]
  pos_x: number | null
  pos_y: number | null
  updated_at: string
}

export type MosaAssetCanvasStatePatch = {
  is_final?: boolean
  marks?: MosaCanvasMark[]
  pos_x?: number | null
  pos_y?: number | null
}

function asCanvasRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function normalizeCanvasState(raw: unknown): MosaAssetCanvasState {
  const input = asCanvasRecord(raw) || {}
  const marksRaw = Array.isArray(input.marks) ? input.marks : []
  const marks: MosaCanvasMark[] = []
  for (const item of marksRaw) {
    const entry = asCanvasRecord(item)
    if (!entry) continue
    if (typeof entry.x !== "number" || !Number.isFinite(entry.x)) continue
    if (typeof entry.y !== "number" || !Number.isFinite(entry.y)) continue
    const mark: MosaCanvasMark = {
      x: Math.max(0, Math.min(1, entry.x)),
      y: Math.max(0, Math.min(1, entry.y)),
      text: typeof entry.text === "string" ? entry.text : "",
    }
    if (typeof entry.id === "string" && entry.id) mark.id = entry.id
    marks.push(mark)
  }
  return {
    is_final: Boolean(input.is_final),
    marks,
    pos_x: typeof input.pos_x === "number" && Number.isFinite(input.pos_x) ? input.pos_x : null,
    pos_y: typeof input.pos_y === "number" && Number.isFinite(input.pos_y) ? input.pos_y : null,
    updated_at: typeof input.updated_at === "string" ? input.updated_at : "",
  }
}

export async function fetchAssetCanvasStates(
  project: string,
  assetIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, MosaAssetCanvasState>> {
  if (!assetIds.length) return {}
  const result = await requestJson<{ states?: JsonValue }>("/api/assets/canvas-state/query", {
    method: "POST",
    body: { projectId: project, assetIds },
    signal,
  })
  const rawStates = asCanvasRecord(result.states) || {}
  const states: Record<string, MosaAssetCanvasState> = {}
  for (const [id, value] of Object.entries(rawStates)) {
    states[id] = normalizeCanvasState(value)
  }
  return states
}

export async function updateAssetCanvasState(
  project: string,
  id: string,
  patch: MosaAssetCanvasStatePatch,
): Promise<MosaAssetCanvasState> {
  const result = await requestJson<{ state?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}/canvas-state`, {
    method: "PATCH",
    body: patch as JsonValue,
  })
  return normalizeCanvasState(result.state)
}

export async function clearAssetCanvasPositions(
  project: string,
  assetIds: string[],
): Promise<{ cleared: number }> {
  if (!assetIds.length) return { cleared: 0 }
  const result = await requestJson<{ cleared?: number }>("/api/assets/canvas-state/reset-positions", {
    method: "POST",
    body: { projectId: project, assetIds },
  })
  return { cleared: Number(result.cleared || 0) }
}

/** Uploads a renderer-extracted video poster frame; the server re-encodes it
 * to the thumbnail tier and stores it as thumbnails/<id>.webp. Raw-body call
 * for the Blob (requestJson only speaks JSON). */
export async function uploadVideoPoster(project: string, id: string, frame: ExtractedVideoPoster): Promise<void> {
  const poster = frame.blob
  const params = posterParams(frame)
  const endMutation = beginMutation()
  try {
    const result = await fetch(`/api/assets/${e(project)}/${e(id)}/poster?${params}`, {
      method: "POST",
      headers: { "content-type": poster.type || "image/webp", ...(await mosaMutationHeaders("POST")) },
      body: poster,
      credentials: "same-origin",
    })
    if (!result.ok) {
      const data = await result.json().catch(() => ({})) as JsonValue
      throw new Error(String(data.error || `HTTP ${result.status}`))
    }
  } finally {
    endMutation()
  }
}

type BatchResult = {
  id: string; ok?: boolean; code?: string; error?: string
  trashed?: boolean; restored?: boolean; previous_curated?: boolean
}

/** What the server actually confirmed for a batch action. Callers must speak
 * in these counts — a partial failure is never allowed to look like success. */
export type BatchOutcome = {
  total: number
  succeeded: number
  failed: number
  failedIds: string[]
  /** Rejected by the view check. Never count these as failures or undo them. */
  outOfScopeIds: string[]
  firstError: string
}

export function isTargetOutOfScope(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "TARGET_OUT_OF_SCOPE"
}

// One /api/assets/batch request caps at 1000 ids (the server answers 413
// ASSET_BATCH_TOO_LARGE above that) and /api/asset-stacks/move at 2000, so
// cross-page select-alls are submitted in sequential chunks.
const BATCH_CHUNK_SIZE = 1000
export const STACK_MOVE_CHUNK_SIZE = 2000

// 任务 359：客户端错误带 code，describeError 按码出双语整句（原文进 message
// 供日志与 {detail} 兜底）。
function httpError(status: number, detail = ""): Error {
  const error = new Error(detail || `HTTP ${status}`) as Error & { code?: string; status?: number }
  error.code = "HTTP_ERROR"
  error.status = status
  return error
}

function sessionExpiredError(): Error {
  const error = new Error("GravityPort session authorization expired") as Error & { code?: string }
  error.code = "SESSION_EXPIRED"
  return error
}

function codedError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code?: string }
  error.code = code
  return error
}

function failureMessage(error: unknown): string {
  return describeError(error)
}

// 批量接口没给出某条的明确结果时的兜底错误文字；界面各批量动作有自己的固定
// 整句（任务 359：全部失败不再把这句英文原样上屏），它只作内部兜底。
const BATCH_PARTIAL_FALLBACK = "Some assets could not be updated"

async function runSelectionBatches(
  assetIds: string[],
  limit: number,
  scope: GalleryScope | undefined,
  send: (ids: string[], scope?: GalleryScope) => Promise<BatchResult[]>,
  onConfirmed?: (item: BatchResult) => void,
): Promise<BatchOutcome> {
  const ids = [...new Set(assetIds)]
  const failedIds: string[] = []
  const outOfScopeIds: string[] = []
  let firstError = ""
  for (const batch of selectionBatches(ids, limit, scope)) {
    let results: BatchResult[]
    try {
      results = await send(batch.ids, batch.scope)
    } catch (error) {
      if (isTargetOutOfScope(error)) outOfScopeIds.push(...batch.ids)
      else {
        failedIds.push(...batch.ids)
        firstError ||= failureMessage(error)
      }
      continue
    }
    // Only an unambiguous answer for a requested id can enter an undo plan.
    const byId = new Map<string, BatchResult | null>()
    for (const item of results) {
      if (typeof item?.id === "string") byId.set(item.id, byId.has(item.id) ? null : item)
    }
    for (const id of batch.ids) {
      const item = byId.get(id)
      if (isTargetOutOfScope(item)) outOfScopeIds.push(id)
      else if (!item || item.ok === false || item.error) {
        failedIds.push(id)
        firstError ||= item?.error || BATCH_PARTIAL_FALLBACK
      } else onConfirmed?.(item)
    }
  }
  return {
    total: ids.length,
    succeeded: ids.length - failedIds.length - outOfScopeIds.length,
    failed: failedIds.length,
    failedIds,
    outOfScopeIds,
    firstError,
  }
}

function runBatchAction(
  project: string,
  action: "favorite" | "trash" | "restore" | "group" | "curate",
  ids: string[],
  scope?: GalleryScope,
  extra: JsonValue = {},
  onConfirmed?: (item: BatchResult) => void,
): Promise<BatchOutcome> {
  return runSelectionBatches(ids, BATCH_CHUNK_SIZE, scope, async (assetIds, batchScope) => {
    const result = await requestJson<{ results?: BatchResult[] }>("/api/assets/batch", {
      method: "POST",
      body: { action, projectId: project, assetIds, ...extra, scope: batchScope },
    })
    if (!Array.isArray(result.results)) return []
    if (action !== "trash" && action !== "restore") return result.results
    const field = action === "trash" ? "trashed" : "restored"
    return result.results.map(item => {
      // Never remove or offer undo on the strength of an echoed id alone.
      if (!item || item[field] === true || (item[field] == null && item.ok === true)) return item
      return { ...item, ok: false }
    })
  }, onConfirmed)
}

export async function moveAssetsToTrash(project: string, ids: string[], scope?: GalleryScope): Promise<BatchOutcome> {
  return runBatchAction(project, "trash", ids, scope)
}

export async function restoreAssetsBatch(project: string, ids: string[], scope?: GalleryScope): Promise<BatchOutcome> {
  return runBatchAction(project, "restore", ids, scope)
}

export async function setAssetsGroup(project: string, ids: string[], group: string, scope?: GalleryScope): Promise<BatchOutcome> {
  return runBatchAction(project, "group", ids, scope, { group })
}

export async function setAssetsFavorite(project: string, ids: string[], favorite: boolean, scope?: GalleryScope): Promise<BatchOutcome> {
  return runBatchAction(project, "favorite", ids, scope, { favorite })
}

/** 标为已整理 / undo (task 304). `newlyOrganizedIds` are the confirmed rows
 * whose curated flag this call turned on; an undo turns off exactly those, so
 * a stack member that was already organized another way (favorite, group…)
 * does not keep a leftover flag after undo. */
export async function setAssetsCurated(project: string, ids: string[], curated: boolean, scope?: GalleryScope) {
  const flagTurnedOn: string[] = []
  const outcome = await runBatchAction(project, "curate", ids, scope, { curated }, item => {
    if (item.previous_curated === false) flagTurnedOn.push(item.id)
  })
  const newlyOrganizedIds = curated ? flagTurnedOn : []
  return { outcome, newlyOrganizedIds }
}

export async function restoreAsset(project: string, id: string) {
  const result = await requestJson<{ asset?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}/restore`, { method: "POST" })
  return normalizeAsset(result.asset || {}, project)
}

export async function createGroup(project: string, name: string) {
  return requestJson<{ group: { name: string } }>("/api/groups", {
    method: "POST", body: { projectId: project, name },
  })
}

export function renameGroup(project: string, name: string, nextName: string) {
  return requestJson<{ group: { name: string } }>(`/api/groups/${e(name)}`, {
    method: "PATCH", body: { projectId: project, name: nextName },
  })
}

export function recolorGroup(project: string, name: string, color: string) {
  return requestJson<{ group: { name: string; color: string } }>(`/api/groups/${e(name)}`, {
    method: "PATCH", body: { projectId: project, color },
  })
}

export function reorderGroups(project: string, names: string[]) {
  return requestJson<JsonValue>("/api/group-order", { method: "PATCH", body: { projectId: project, names } })
}

export function fetchGroupStats(project: string, name: string) {
  return requestJson<{ stats: JsonValue }>(`/api/groups/${e(name)}/stats?project=${e(project)}`)
}

export function deleteGroupKeepingAssets(project: string, name: string) {
  return requestJson<JsonValue>(`/api/groups/${e(name)}?project=${e(project)}`, { method: "DELETE" })
}

export function mergeGroups(project: string, source: string, target: string) {
  return requestJson<JsonValue>(`/api/groups/${e(source)}/merge`, {
    method: "POST", body: { projectId: project, into: target },
  })
}

// ── Learning libraries (task 459): routes stay behind the client-token
// boundary, so every call goes through the same requestJson gate as groups. ──
export type MosaLearningLibrary = {
  id: string
  name: string
  count: number
  createdAt?: string
  groupCount?: number
}

function normalizeLearningLibrary(value: JsonValue): MosaLearningLibrary {
  const item = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as JsonValue
  return {
    id: String(item.id || ""),
    name: String(item.name || ""),
    count: Number(item.count || 0),
    createdAt: item.createdAt === undefined || item.createdAt === null ? undefined : String(item.createdAt),
    groupCount: item.groupCount === undefined || item.groupCount === null ? undefined : Number(item.groupCount || 0),
  }
}

export async function fetchLearningLibrary(project: string, id: string, signal?: AbortSignal): Promise<MosaLearningLibrary> {
  const data = await requestJson<{ library?: JsonValue }>(`/api/learning-libraries/${e(id)}?project=${e(project)}`, { signal })
  return normalizeLearningLibrary(data.library || {})
}

export async function createLearningLibrary(project: string, name: string): Promise<MosaLearningLibrary> {
  const data = await requestJson<{ library?: JsonValue }>("/api/learning-libraries", {
    method: "POST", body: { projectId: project, name },
  })
  return normalizeLearningLibrary(data.library || {})
}

export async function renameLearningLibrary(project: string, id: string, name: string): Promise<MosaLearningLibrary> {
  const data = await requestJson<{ library?: JsonValue }>(`/api/learning-libraries/${e(id)}`, {
    method: "PATCH", body: { projectId: project, name },
  })
  return normalizeLearningLibrary(data.library || {})
}

export function deleteLearningLibrary(project: string, id: string) {
  return requestJson<JsonValue>(`/api/learning-libraries/${e(id)}?project=${e(project)}`, { method: "DELETE" })
}

export async function addToLearningLibrary(
  project: string,
  id: string,
  input: { assetIds?: string[]; stackIds?: string[]; groupName?: string },
): Promise<{ added: number; alreadyIn: number; skippedVideos: number; missing: number }> {
  const data = await requestJson<{ added?: number; alreadyIn?: number; skippedVideos?: number; missing?: number }>(
    `/api/learning-libraries/${e(id)}/members`,
    { method: "POST", body: { projectId: project, ...input } },
  )
  return {
    added: Number(data.added || 0),
    alreadyIn: Number(data.alreadyIn || 0),
    skippedVideos: Number(data.skippedVideos || 0),
    missing: Number(data.missing || 0),
  }
}

export async function removeFromLearningLibrary(project: string, id: string, assetIds: string[]): Promise<{ removed: number }> {
  const data = await requestJson<{ removed?: number }>(`/api/learning-libraries/${e(id)}/members`, {
    method: "DELETE", body: { projectId: project, assetIds },
  })
  return { removed: Number(data.removed || 0) }
}

// ── Learning guide & runs (task 464): read state, manual guide edits, revert. ──
export type MosaLearningSwatch = {
  hex: string
  name: string
}

export type MosaLearningGuideEntry = {
  id: string
  section: string
  position: number
  text: string
  swatches: MosaLearningSwatch[]
  origin: string
  locked: boolean
  sources: string[]
  sourceCount: number
  updatedAt: string
}

export type MosaLearningRun = {
  id: string
  libraryId: string
  kind: string
  status: string
  phase: string
  pauseReason: string
  itemCount: number
  doneCount: number
  failedCount: number
  skippedCount: number
  estimateUsd: number | null
  capUsd: number | null
  costUsd: number
  guideRevisionBefore: number | null
  guideRevisionAfter: number | null
  change: Record<string, unknown>
  startedAt: string
  updatedAt: string
  finishedAt: string | null
}

export type MosaLearningState = {
  counts: { total: number; analyzed: number; pending: number; noPreview: number }
  guide: {
    revision: number
    language: string
    updatedAt: string | null
    entries: MosaLearningGuideEntry[]
  }
  openRun: MosaLearningRun | null
  runs: MosaLearningRun[]
}

function normalizeLearningGuideEntry(value: JsonValue): MosaLearningGuideEntry {
  const swatches = Array.isArray(value.swatches)
    ? value.swatches
        .filter((item): item is JsonValue => Boolean(item && typeof item === "object" && !Array.isArray(item)))
        .map((item) => ({ hex: String(item.hex || ""), name: String(item.name || "") }))
        .filter((item) => Boolean(item.hex))
    : []
  const sources = asStringArray(value.sources)
  return {
    id: String(value.id || ""),
    section: String(value.section || ""),
    position: Number(value.position || 0),
    text: String(value.text || ""),
    swatches,
    origin: String(value.origin || ""),
    locked: Boolean(value.locked),
    sources,
    sourceCount: value.sourceCount === undefined ? sources.length : Number(value.sourceCount || 0),
    updatedAt: String(value.updatedAt || ""),
  }
}

function normalizeLearningRun(value: JsonValue): MosaLearningRun {
  const change = value.change && typeof value.change === "object" && !Array.isArray(value.change)
    ? (value.change as Record<string, unknown>)
    : {}
  return {
    id: String(value.id || ""),
    libraryId: String(value.libraryId || ""),
    kind: String(value.kind || ""),
    status: String(value.status || ""),
    phase: String(value.phase || ""),
    pauseReason: String(value.pauseReason || ""),
    itemCount: Number(value.itemCount || 0),
    doneCount: Number(value.doneCount || 0),
    failedCount: Number(value.failedCount || 0),
    skippedCount: Number(value.skippedCount || 0),
    estimateUsd: value.estimateUsd == null ? null : Number(value.estimateUsd),
    capUsd: value.capUsd == null ? null : Number(value.capUsd),
    costUsd: Number(value.costUsd || 0),
    guideRevisionBefore: value.guideRevisionBefore == null ? null : Number(value.guideRevisionBefore),
    guideRevisionAfter: value.guideRevisionAfter == null ? null : Number(value.guideRevisionAfter),
    change,
    startedAt: String(value.startedAt || ""),
    updatedAt: String(value.updatedAt || ""),
    finishedAt: value.finishedAt == null ? null : String(value.finishedAt),
  }
}

export async function fetchLearningState(project: string, libraryId: string, signal?: AbortSignal): Promise<MosaLearningState> {
  const data = await requestJson<JsonValue>(`/api/learning-libraries/${e(libraryId)}/learning?project=${e(project)}`, { signal })
  const counts = (data.counts && typeof data.counts === "object" ? data.counts : {}) as JsonValue
  const guide = (data.guide && typeof data.guide === "object" ? data.guide : {}) as JsonValue
  const rawEntries = Array.isArray(guide.entries) ? guide.entries : []
  const rawRuns = Array.isArray(data.runs) ? data.runs : []
  const rawOpen = data.openRun && typeof data.openRun === "object" && !Array.isArray(data.openRun)
    ? (data.openRun as JsonValue)
    : null
  return {
    counts: {
      total: Number(counts.total || 0),
      analyzed: Number(counts.analyzed || 0),
      pending: Number(counts.pending || 0),
      noPreview: Number(counts.noPreview || 0),
    },
    guide: {
      revision: Number(guide.revision || 0),
      language: String(guide.language || ""),
      updatedAt: guide.updatedAt == null ? null : String(guide.updatedAt),
      entries: rawEntries
        .filter((item): item is JsonValue => Boolean(item && typeof item === "object" && !Array.isArray(item)))
        .map(normalizeLearningGuideEntry),
    },
    openRun: rawOpen ? normalizeLearningRun(rawOpen) : null,
    runs: rawRuns
      .filter((item): item is JsonValue => Boolean(item && typeof item === "object" && !Array.isArray(item)))
      .map(normalizeLearningRun),
  }
}

export async function addLearningGuideEntry(
  project: string,
  libraryId: string,
  payload: { baseRevision: number; section: string; text: string; swatches?: MosaLearningSwatch[] },
): Promise<{ entryId: string; revision: number }> {
  const data = await requestJson<{ entry?: { entryId?: string; revision?: number } }>(
    `/api/learning-libraries/${e(libraryId)}/guide/entries`,
    { method: "POST", body: { projectId: project, ...payload } },
  )
  return {
    entryId: String(data.entry?.entryId || ""),
    revision: Number(data.entry?.revision || 0),
  }
}

export async function updateLearningGuideEntry(
  project: string,
  libraryId: string,
  entryId: string,
  payload: { baseRevision: number; text?: string; swatches?: MosaLearningSwatch[]; locked?: boolean },
): Promise<{ entryId: string; revision: number }> {
  const data = await requestJson<{ entry?: { entryId?: string; revision?: number } }>(
    `/api/learning-libraries/${e(libraryId)}/guide/entries/${e(entryId)}`,
    { method: "PATCH", body: { projectId: project, ...payload } },
  )
  return {
    entryId: String(data.entry?.entryId || entryId),
    revision: Number(data.entry?.revision || 0),
  }
}

export async function deleteLearningGuideEntry(
  project: string,
  libraryId: string,
  entryId: string,
  baseRevision: number,
): Promise<{ entryId: string; revision: number }> {
  const data = await requestJson<{ entry?: { entryId?: string; revision?: number } }>(
    `/api/learning-libraries/${e(libraryId)}/guide/entries/${e(entryId)}`,
    { method: "DELETE", body: { projectId: project, baseRevision } },
  )
  return {
    entryId: String(data.entry?.entryId || entryId),
    revision: Number(data.entry?.revision || 0),
  }
}

export async function revertLearningRun(project: string, runId: string): Promise<{ ok: boolean }> {
  const data = await requestJson<{ ok?: boolean }>(
    `/api/learning-runs/${e(runId)}/revert`,
    { method: "POST", body: { projectId: project } },
  )
  return { ok: Boolean(data.ok) }
}

export async function fetchRawGroupAssets(project: string, group: string, signal?: AbortSignal): Promise<JsonValue[]> {
  const seenCursors = new Set<string>()
  const seenIds = new Set<string>()
  const assets: JsonValue[] = []
  let cursor = ""
  for (;;) {
    if (signal?.aborted) throw codedError("GROUP_EXPORT_CANCELLED", "Group export cancelled")
    if (cursor) {
      if (seenCursors.has(cursor)) throw codedError("GROUP_EXPORT_FAILED", "Group export pagination stalled")
      seenCursors.add(cursor)
    }
    const params = new URLSearchParams({ project, group, limit: "100" })
    if (cursor) params.set("cursor", cursor)
    const data = await requestJson<{ assets?: JsonValue[]; page?: { nextCursor?: string | null } }>(`/api/assets?${params}`, { signal })
    if (!Array.isArray(data.assets)) throw codedError("GROUP_EXPORT_FAILED", "Group export returned no asset list")
    for (const item of data.assets) {
      const id = String(item?.id || "")
      if (id && seenIds.has(id)) continue
      if (id) seenIds.add(id)
      assets.push(item)
    }
    cursor = String(data.page?.nextCursor || "")
    if (!cursor) return assets
  }
}

// Stack transfers acknowledge a whole chunk except the ids named as rejected.
// A move can also be a no-op for an asset already at its destination.
export function runStackTransfer(
  assetIds: string[],
  scope: GalleryScope | undefined,
  send: (ids: string[], scope?: GalleryScope) => Promise<{ outOfScopeIds?: string[] }>,
): Promise<BatchOutcome> {
  return runSelectionBatches(assetIds, STACK_MOVE_CHUNK_SIZE, scope, async (ids, batchScope) => {
    const result = await send(ids, batchScope)
    const rejected = new Set(result.outOfScopeIds)
    return ids.map(id => rejected.has(id) ? { id, code: "TARGET_OUT_OF_SCOPE" } : { id })
  })
}

export async function moveAssetsToStack(
  project: string,
  assetIds: string[],
  targetStackId: string | null,
  scope?: GalleryScope,
): Promise<BatchOutcome & { movedAssetIds: string[] }> {
  const movedAssetIds: string[] = []
  const outcome = await runStackTransfer(assetIds, scope, async (ids, batchScope) => {
    const result = await requestJson<{ movedAssetIds?: string[]; outOfScopeIds?: string[] }>("/api/asset-stacks/move", {
      method: "POST", body: { project, assetIds: ids, targetStackId, scope: batchScope },
    })
    const moved = new Set(result.movedAssetIds)
    const rejected = new Set(result.outOfScopeIds)
    movedAssetIds.push(...ids.filter(id => moved.has(id) && !rejected.has(id)))
    return result
  })
  return { ...outcome, movedAssetIds }
}

// ─── Manual-import dedupe (task 291) ─────────────────────────────────────────

export type ImportExistingLocation = {
  id: string
  groupName: string
  stackId: string
  stackName: string
  archived: boolean
}

export type ImportSimilarMatch = {
  newAssetId: string
  existingAssetId: string
  distance: number
  newWidth: number
  newHeight: number
  existingWidth: number
  existingHeight: number
  clearer: boolean
}

export type ImportSimilarState = {
  pending: string[]
  unchecked: string[]
  identical: Array<{ newAssetId: string; existingAssetId: string }>
  matches: ImportSimilarMatch[]
}

export function fetchImportSimilarCheck(project: string, assetIds: string[], signal?: AbortSignal): Promise<ImportSimilarState> {
  return requestJson<ImportSimilarState>("/api/import/similar-check", {
    method: "POST",
    countMutation: false,
    body: { projectId: project, assetIds },
    signal,
  })
}

export type ImportResolveAction =
  | { kind: "trash-new"; newAssetId: string; existingAssetId: string; reason?: "duplicate-import:user" | "duplicate-import:identical" }
  | { kind: "replace-with-new"; newAssetId: string; existingAssetId: string }

export function resolveImportDuplicates(project: string, actions: ImportResolveAction[]): Promise<JsonValue> {
  return requestJson<JsonValue>("/api/import/resolve", {
    method: "POST",
    body: { projectId: project, actions },
  })
}

/** Mutation headers for callers that must stream a raw body (import staging). */
export async function mosaMutationHeaders(method = "POST"): Promise<Record<string, string>> {
  const verb = String(method || "GET").toUpperCase()
  if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return {}
  const clientToken = await ensureClientToken()
  return clientToken ? { "x-mosa-client-token": clientToken } : {}
}

export async function stageImportFile(file: File): Promise<string> {
  const endMutation = beginMutation()
  try {
    const result = await fetch("/api/import/stage", {
      method: "POST",
      headers: { "x-mosa-file-name": encodeURIComponent(file.name), ...(await mosaMutationHeaders("POST")) },
      body: file,
      credentials: "same-origin",
    })
    const data = await result.json().catch(() => ({})) as JsonValue
    if (!result.ok) {
      const error = new Error(String(data.error || `HTTP ${result.status}`)) as Error & { code?: string }
      if (typeof data.code === "string") error.code = data.code
      // 服务端给了 error 文字但没有 code：保持无码（未知错误走 {detail} 兜底，
      // 导入原因里不可翻译的原因按「缺省只显示前半句」丢弃），只有纯网络层
      // 失败才按 HTTP_ERROR 出「无法连接本地服务」。
      else if (!data.error) { error.code = "HTTP_ERROR"; (error as Error & { status?: number }).status = result.status }
      throw error
    }
    return String(data.path || "")
  } finally {
    endMutation()
  }
}

export type MosaVersionRow = MosaAsset & {
  version_index: number
  version_depth: number
  version_change?: string
}

export type MosaVersionHistory = {
  root_asset_id: string
  selected_asset_id: string
  versions: MosaVersionRow[]
}

export type MosaGenerationEvent = {
  id: string
  output_asset_id?: string
  provider?: string
  model?: string
  turn_index?: number | null
  conversation_id?: string
  turn_synced_at: string
  user_prompt?: string
  effective_prompt?: string
  created_at?: string
  [key: string]: unknown
}

export type MosaGenerationRelation = { child_generation_id: string; parent_generation_id: string; relation_type: string; verification_level?: string; evidence?: JsonValue }
export type MosaGenerationCandidate = { child_generation_id: string; parent_generation_id: string; suggested_relation_type?: string; confidence?: number; status?: string; evidence?: JsonValue }
export type MosaGenerationConversation = { provider?: string; conversation_id?: string; turn_count?: number; synced_at?: string }

export type MosaGenerationHistory = {
  /** The asset this record was fetched for; lets callers check a cached record still belongs to the asset at hand. */
  asset_id?: string
  events: MosaGenerationEvent[]
  context_events?: MosaGenerationEvent[]
  output_assets?: MosaAsset[]
  relations?: MosaGenerationRelation[]
  relation_candidates?: MosaGenerationCandidate[]
  /** Relations / suggestions running only between context events (version canvas). */
  context_relations?: MosaGenerationRelation[]
  context_relation_candidates?: MosaGenerationCandidate[]
  conversations?: MosaGenerationConversation[]
  context_truncated?: boolean
}

export type RelationEdit = { childGenerationId: string; parentGenerationId: string; relationType: string; previousRelationType?: string; evidence?: JsonValue }
export function createGenerationRelation(project: string, edit: RelationEdit) {
  return requestJson<{ relation: MosaGenerationRelation }>("/api/generation-relations", { method: "POST", body: { projectId: project, ...edit, verificationLevel: "user_confirmed", evidence: { ...(edit.evidence || {}), source: "gravityport-inspector", user_confirmed_relation: true } } })
}
export function editGenerationRelation(project: string, edit: RelationEdit) {
  return requestJson<{ relation: MosaGenerationRelation }>("/api/generation-relations", { method: "PATCH", body: { projectId: project, ...edit, verificationLevel: "user_confirmed", evidence: { ...(edit.evidence || {}), source: "gravityport-inspector", user_confirmed_relation: true } } })
}
export function removeGenerationRelation(project: string, edit: RelationEdit) {
  return requestJson<{ relation: MosaGenerationRelation }>("/api/generation-relations", { method: "DELETE", body: { projectId: project, childGenerationId: edit.childGenerationId, parentGenerationId: edit.parentGenerationId, relationType: edit.relationType } })
}
export function dismissGenerationCandidate(project: string, childGenerationId: string, parentGenerationId: string) {
  return requestJson<{ candidate: MosaGenerationCandidate }>("/api/generation-relation-candidates", { method: "PATCH", body: { projectId: project, childGenerationId, parentGenerationId, status: "dismissed" } })
}
export type MosaRecipeHistory = { active_snapshot_id?: string; snapshots: { snapshot_id: string; references?: MosaReference[] }[] }
export async function fetchAssetRecipes(project: string, id: string, signal?: AbortSignal): Promise<MosaRecipeHistory | null> {
  try {
    const data = await requestJson<{ history?: MosaRecipeHistory }>(`/api/assets/${e(project)}/${e(id)}/recipes`, { signal })
    return data.history || null
  } catch (error) {
    if ((error as Error & { code?: string }).code === "ASSET_RECIPE_HISTORY_UNAVAILABLE") return null
    throw error
  }
}

export async function fetchAssetVersions(project: string, id: string, signal?: AbortSignal): Promise<MosaVersionHistory | null> {
  try {
    const data = await requestJson<{ history?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}/versions`, { signal })
    const history = (data.history || {}) as JsonValue
    const versions = Array.isArray(history.versions) ? history.versions as JsonValue[] : []
    return {
      root_asset_id: String(history.root_asset_id || ""),
      selected_asset_id: String(history.selected_asset_id || ""),
      versions: versions.map(row => ({
        ...normalizeAsset(row, project),
        version_index: Number((row as JsonValue).version_index ?? 0),
        version_depth: Number((row as JsonValue).version_depth ?? 0),
        version_change: (row as JsonValue).version_change ? String((row as JsonValue).version_change) : undefined,
      })),
    }
  } catch (error) {
    // Stores without the capability answer 501; a version-less library is a
    // normal state, so the caller renders no section instead of an error.
    if ((error as Error & { code?: string }).code === "ASSET_VERSION_HISTORY_UNAVAILABLE") return null
    if (String((error as Error).message).includes("501")) return null
    throw error
  }
}

export async function fetchAssetGenerationHistory(project: string, id: string, signal?: AbortSignal): Promise<MosaGenerationHistory | null> {
  try {
    const data = await requestJson<{ history?: JsonValue }>(`/api/assets/${e(project)}/${e(id)}/generation-history`, { signal })
    const history = (data.history || {}) as JsonValue
    const events = Array.isArray(history.events) ? history.events as JsonValue[] : []
    const contextEvents = Array.isArray(history.context_events) ? history.context_events as JsonValue[] : []
    const outputAssets = Array.isArray(history.output_assets) ? history.output_assets as JsonValue[] : []
    return {
      asset_id: id,
      events: events.map(row => normalizeGenerationEvent(row)),
      context_events: contextEvents.map(row => normalizeGenerationEvent(row)),
      output_assets: outputAssets.map(row => normalizeAsset(row, project)),
      relations: Array.isArray(history.relations) ? history.relations as MosaGenerationHistory["relations"] : [],
      relation_candidates: Array.isArray(history.relation_candidates) ? history.relation_candidates as MosaGenerationCandidate[] : [],
      context_relations: Array.isArray(history.context_relations) ? history.context_relations as MosaGenerationRelation[] : [],
      context_relation_candidates: Array.isArray(history.context_relation_candidates) ? history.context_relation_candidates as MosaGenerationCandidate[] : [],
      conversations: Array.isArray(history.conversations) ? history.conversations as MosaGenerationConversation[] : [],
      context_truncated: history.context_truncated === true,
    }
  } catch (error) {
    if (String((error as Error).message).includes("501")) return null
    if ((error as Error & { code?: string }).code === "GENERATION_HISTORY_UNAVAILABLE") return null
    if (String((error as Error).message).includes("404")) return null
    throw error
  }
}

function normalizeGenerationEvent(row: JsonValue): MosaGenerationEvent {
  return {
    ...row,
    id: String(row.id || ""),
    output_asset_id: row.output_asset_id ? String(row.output_asset_id) : undefined,
    provider: row.provider ? String(row.provider) : undefined,
    model: row.model ? String(row.model) : undefined,
    turn_index: row.turn_index == null ? null : Number(row.turn_index),
    conversation_id: row.conversation_id ? String(row.conversation_id) : "",
    turn_synced_at: row.turn_synced_at ? String(row.turn_synced_at) : "",
    user_prompt: row.user_prompt ? String(row.user_prompt) : undefined,
    effective_prompt: row.effective_prompt ? String(row.effective_prompt) : undefined,
    created_at: row.created_at ? String(row.created_at) : undefined,
  }
}

export async function openLibraryFolder(path: string, revealFile = false) {
  return requestJson<{ ok?: boolean }>("/api/open-folder", {
    method: "POST", body: { path, reveal: revealFile },
  })
}

// Task 350: state + acknowledgement for the post-upgrade-failure dialog. The
// GET answers whether the dialog should show; the POST records "seen" on the
// failed verify record so the dialog never comes back.
export type SchemaUpgradeNoticeState = {
  shouldShow?: boolean
  backupPath?: string | null
  targetVersion?: number | null
  checkedAt?: string | null
}

export async function fetchSchemaUpgradeNotice(signal?: AbortSignal): Promise<SchemaUpgradeNoticeState> {
  return requestJson<SchemaUpgradeNoticeState>("/api/schema-upgrade-notice", { signal })
}

export async function acknowledgeSchemaUpgradeNotice() {
  return requestJson<{ ok?: boolean }>("/api/schema-upgrade-notice", { method: "POST", body: {} })
}

// Start the capability load immediately, not only on a later request: the
// browser path parses the URL fragment, the desktop path asks the main process
// (task 311) so the very first request already carries the token.
if (typeof window !== "undefined") void ensureClientSession()
