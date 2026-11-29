// 任务 468：AI 设置页的纯函数模型。
// 不依赖 DOM / React / Vite，只引用 desktop.ts 的类型；单测
// （test/ai-settings-ui.test.mjs）用 tsc 编译后直接 import。

import type { AiCatalogModel, AiPriceLine, AiServiceState, AiState } from "./desktop"

export type SlotId = "analysis" | "brain" | "image"
export type ModelRole = "analysis" | "summary" | "brain" | "image"

export const ADD_CUSTOM_SERVICE_VALUE = "__add_custom__"

const PRESET_ORDER = ["claude", "openai", "gemini", "ollama"] as const

const PRICE_TEMPLATE_WITHOUT_MONTH: Record<string, string> = {
  "单价 输入 {input} · 输出 {output}（每百万 token）· 本月 {month}":
    "单价 输入 {input} · 输出 {output}（每百万 token）",
  "单价 图像输出 {output}（每百万 token）· 本月 {month}":
    "单价 图像输出 {output}（每百万 token）",
  "单价 {price} 一张 · 本月 {month}":
    "单价 {price} 一张",
  "单价未知 · 本月 {month}":
    "单价未知",
}

export type AddableServiceOption = {
  value: string
  label: string
}

export type ModelOption = {
  value: string
  label: string
  hint?: string
  /** 11-28: shows the × that hides it; never set on the model in use. */
  removable?: boolean
}

export type ModelGroup = {
  serviceId: string
  heading: string
  /** 11-29: what the prices on the right of the options are (per million tokens, per image); "" when none is priced. */
  priceUnit: string
  options: ModelOption[]
  /** How many of this service's models the user hid (the restore row). */
  hiddenCount: number
}

export type UseRowNoteKind =
  | "no-key"
  | "test-failed"
  | "learning-unsupported"
  | "learning-unknown-price"
  | "unknown-price"
  | "image-needs-service"

export type UseRowNote = {
  kind: UseRowNoteKind
  tone: "danger" | "info"
  params: Record<string, string>
}

export function isCustomService(service: AiServiceState): boolean {
  return service.id.startsWith("custom-")
}

export function isOllamaService(service: AiServiceState): boolean {
  return service.id === "ollama" || service.format === "ollama"
}

// Presets draw from their own family; Claude-format custom services draw from
// the Claude table, everything else custom from OpenAI's (同一份规则在
// lib/ai/model-catalog.mjs，主进程校验用那份，这里只为选默认模型和单价对照)。
export function serviceFamily(service: AiServiceState): string {
  if (!isCustomService(service)) return service.id
  return service.format === "claude" ? "claude" : "openai"
}

// 出图只列 OpenAI、Gemini 和 OpenAI 格式的自定义服务；Ollama 不进出图。
export function serviceAllowedInSlot(service: AiServiceState, slot: SlotId): boolean {
  if (slot !== "image") return true
  const family = serviceFamily(service)
  return family === "openai" || family === "gemini"
}

export function defaultModelFor(state: AiState, service: AiServiceState, role: ModelRole): string {
  const family = serviceFamily(service)
  const model = state.catalog.models.find(
    (entry) => entry.service === family && entry.defaults.includes(role),
  )
  return model ? model.id : ""
}

// 学习支持 Claude、OpenAI、Gemini 和两种格式的自定义服务（11-29）；只有本机 Ollama 还没有
// 实现。同主进程学习调用分发的 learningProviderFor。
export function learningSupported(service: AiServiceState): boolean {
  return !isOllamaService(service)
}

function orderedServices(state: AiState): AiServiceState[] {
  const byId = new Map<string, AiServiceState>()
  for (const service of state.services) byId.set(service.id, service)
  const ordered: AiServiceState[] = []
  const seen = new Set<string>()
  for (const presetId of PRESET_ORDER) {
    const preset = byId.get(presetId)
    if (preset) {
      ordered.push(preset)
      seen.add(preset.id)
    }
  }
  for (const service of state.services) {
    if (!seen.has(service.id)) {
      ordered.push(service)
      seen.add(service.id)
    }
  }
  return ordered
}

export function visibleServiceIds(
  state: AiState,
  options?: { opened?: Iterable<string> },
): string[] {
  const openedSet = new Set(options?.opened ?? [])
  const selectedIds = new Set(
    [state.slots.analysis?.serviceId, state.slots.brain?.serviceId, state.slots.image?.serviceId]
      .filter((id): id is string => Boolean(id)),
  )
  const result: string[] = []
  for (const service of orderedServices(state)) {
    const visible =
      service.hasKey ||
      isCustomService(service) ||
      (isOllamaService(service) && Boolean(service.lastTest)) ||
      selectedIds.has(service.id) ||
      openedSet.has(service.id)
    if (visible) result.push(service.id)
  }
  return result
}

export function addableServices(
  state: AiState,
  visibleIds: Iterable<string>,
): AddableServiceOption[] {
  const visibleSet = new Set(visibleIds)
  const byId = new Map<string, AiServiceState>()
  for (const service of state.catalog.services) byId.set(service.id, service)
  for (const service of state.services) byId.set(service.id, service)

  const options: AddableServiceOption[] = []
  for (const presetId of PRESET_ORDER) {
    if (visibleSet.has(presetId)) continue
    const service = byId.get(presetId)
    if (service) options.push({ value: service.id, label: service.label })
  }
  options.push({ value: ADD_CUSTOM_SERVICE_VALUE, label: "其它服务…" })
  return options
}

export function connectedServiceIds(state: AiState): string[] {
  const result: string[] = []
  for (const service of orderedServices(state)) {
    if (isOllamaService(service)) {
      if (service.lastTest?.ok === true) result.push(service.id)
    } else if (service.hasKey) {
      result.push(service.id)
    }
  }
  return result
}

// 下拉选项右侧写官方单价（11-29 用户定：不写「是某某的多少倍」，要写就按官方价格写；
// 用的本来就是各家官方接口）。数字格式同 lib/ai/model-catalog.mjs 的单价行：按 token
// 计价的两位小数，按张计价的照官方页原样（$0.0336）。分档计价（长上下文更贵）的模型写基础档。
function usdTokenPrice(value: number): string {
  return `$${Number(value).toFixed(2)}`
}

function usdPerImage(value: number): string {
  return `$${String(Number(value))}`
}

/** 单价表里一个模型的官方单价短写，和这组数字的单位说明；没有价格返回 null。 */
export function modelPriceLabel(
  entry: Pick<AiCatalogModel, "pricing">,
  tr: (text: string) => string = (text) => text,
): { text: string; unit: string } | null {
  const pricing = entry.pricing
  if (!pricing) return null
  if (pricing.kind === "tokens") {
    return {
      text: `${usdTokenPrice(pricing.input)} / ${usdTokenPrice(pricing.output)}`,
      unit: tr("输入 / 输出 · 每百万 token"),
    }
  }
  if (pricing.kind === "openai-image") {
    if (pricing.imageOutput === undefined) return null
    return { text: usdTokenPrice(pricing.imageOutput), unit: tr("图像输出 · 每百万 token") }
  }
  if (pricing.kind === "per-image") {
    return { text: usdPerImage(pricing.perImage), unit: tr("每张") }
  }
  return null
}

// 模型由用户自己选（11-28 用户定）：预设服务测试连接拉到、单价表里没有的模型，
// 四个用途都按名字认出能对话 / 能出图的追加在单价表后面，标「单价未知」，新的在
// 前（学习用它时按这家最贵的一档估算花费）。向量、语音、实时、审核、搜索、视频
// 这类模型名一律不列。
const NOT_CHAT_MODEL = /(embed|image|imagen|nano-banana|audio|realtime|transcri|tts|speech|search|moderation|instruct|live|translate|omni|robotics|aqa|computer-use|veo|sora|dall-e|whisper|babbage|davinci)/i
const TESTED_MODEL_PATTERNS: Record<string, { chat: RegExp; image: RegExp | null }> = {
  claude: { chat: /^claude-/i, image: null },
  openai: { chat: /^(gpt-|chatgpt-|o\d)/i, image: /^gpt-image-/i },
  gemini: { chat: /^gemini-/i, image: /^(gemini-.*image|.*nano-banana)/i },
}
// 带日期的快照（gpt-x-2026-03-01、claude-x-20260301）在同名别名也在清单里时不重复列。
const DATED_SNAPSHOT = /^(.+?)-(?:\d{4}-\d{2}-\d{2}|\d{8})$/

function modelVersionKey(id: string): number[] {
  const match = /\d+(?:[.-]\d+)*/.exec(id)
  return match ? match[0].split(/[.-]/).map(Number).filter((n) => n < 10000) : []
}

/** 测试清单里可以追加到某个用途下拉的模型 id，新版本在前（同版本按名字）。 */
export function testedModelsForRole(family: string, role: ModelRole, ids: readonly string[]): string[] {
  const patterns = TESTED_MODEL_PATTERNS[family]
  if (!patterns) return []
  const all = new Set(ids.filter(Boolean))
  const picked = [...all].filter((id) => {
    const snapshot = DATED_SNAPSHOT.exec(id)
    if (snapshot && all.has(snapshot[1])) return false
    if (role === "image") return Boolean(patterns.image?.test(id)) && !/(embed|imagen)/i.test(id)
    return patterns.chat.test(id) && !NOT_CHAT_MODEL.test(id)
  })
  return picked.sort((left, right) => {
    const a = modelVersionKey(left)
    const b = modelVersionKey(right)
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      const diff = (b[index] ?? -1) - (a[index] ?? -1)
      if (diff) return diff
    }
    return left.localeCompare(right)
  })
}

// 老模型不显示（11-28 用户定）：测试清单带发布时间的（OpenAI、Claude），超过一年
// 的不显示；没有时间的（Gemini 等）按主版本号，比这家最新的落后两代及以上的不显示。
// 正在用的模型总是显示。
const STALE_AFTER_MS = 365 * 24 * 60 * 60 * 1000
const MAJOR_VERSION_PATTERNS: Record<string, RegExp[]> = {
  claude: [/^claude-(?:[a-z]+-)*?(\d+)(?:[-.]|$)/i],
  openai: [/^(?:gpt-|chatgpt-)(\d+)/i, /^o(\d+)(?:-|$)/i],
  gemini: [/^gemini-(\d+)/i],
}

export function modelMajorVersion(family: string, id: string): number | null {
  for (const pattern of MAJOR_VERSION_PATTERNS[family] ?? []) {
    const match = pattern.exec(id)
    if (match) return Number(match[1])
  }
  return null
}

/** Whether a listed model is too old to show (see the rule above). */
export function isStaleModel(
  family: string, id: string, createdAt: Record<string, string> | undefined, newestMajor: number | null, nowMs: number,
): boolean {
  const created = createdAt?.[id] ? Date.parse(createdAt[id]) : NaN
  if (Number.isFinite(created)) return nowMs - created > STALE_AFTER_MS
  const major = modelMajorVersion(family, id)
  return major !== null && newestMajor !== null && newestMajor - major >= 2
}

function isPreviewOfCatalogModel(id: string, catalogIds: ReadonlySet<string>): boolean {
  return id.endsWith("-preview") && catalogIds.has(id.slice(0, -"-preview".length))
}

function selectedModelFor(state: AiState, role: ModelRole, serviceId: string): string {
  if (role === "summary") return state.slots.analysis?.serviceId === serviceId ? state.slots.analysis.summaryModel || "" : ""
  const slot = state.slots[role]
  return slot?.serviceId === serviceId ? slot.model || "" : ""
}

export function modelGroups(
  state: AiState,
  role: ModelRole,
  tr: (text: string) => string = (text) => text,
  nowMs: number = Date.now(),
): ModelGroup[] {
  const allCatalogIds = new Set(state.catalog.models.map((entry) => entry.id))
  const catalogAliasIds = new Set(state.catalog.models.flatMap((entry) => entry.aliases ?? []))
  const ordered = orderedServices(state)

  let services: AiServiceState[]
  if (role === "summary") {
    const analysisServiceId = state.slots.analysis?.serviceId || ""
    const chosen = analysisServiceId ? ordered.find((entry) => entry.id === analysisServiceId) : undefined
    services = chosen ? [chosen] : []
  } else {
    const slot: SlotId = role
    const connectedSet = new Set(connectedServiceIds(state))
    const selectedServiceId = state.slots[slot]?.serviceId || ""
    services = ordered.filter((service) => {
      if (service.id === selectedServiceId) return true
      return connectedSet.has(service.id) && serviceAllowedInSlot(service, slot)
    })
  }

  return services.map((service) => {
    const baseName = isOllamaService(service) ? tr(service.label) : service.label
    const heading =
      (role === "analysis" || role === "summary") && !learningSupported(service)
        ? `${baseName} · ${tr("暂不支持学习")}`
        : baseName

    const selected = selectedModelFor(state, role, service.id)
    const hidden = new Set(state.hiddenModels?.[service.id] ?? [])
    const candidates: ModelOption[] = []
    const seen = new Set<string>()
    const add = (option: ModelOption) => {
      if (!option.value || seen.has(option.value)) return
      seen.add(option.value)
      candidates.push(option)
    }
    let family = ""
    let priceUnit = ""
    if (isOllamaService(service)) {
      for (const id of service.lastTest?.models ?? []) add({ value: id, label: id })
    } else {
      family = serviceFamily(service)
      const catalogEntries = state.catalog.models.filter(
        (entry) => entry.service === family && entry.slots.includes(role),
      )
      for (const entry of catalogEntries) {
        const price = modelPriceLabel(entry, tr)
        if (price && !priceUnit) priceUnit = price.unit
        const hint = [entry.defaults.includes(role) ? tr("默认") : "", price?.text ?? ""].filter(Boolean).join(" · ")
        add(hint ? { value: entry.id, label: entry.label, hint } : { value: entry.id, label: entry.label })
      }

      // 自定义服务追加测试清单里的全部 id；预设服务追加认得出用途的
      // （testedModelsForRole）。在表里、但属于别的用途或别家的 id（如出图模型
      // 出现在逐张分析里）不列。
      const extra = isCustomService(service)
        ? service.lastTest?.models ?? []
        : testedModelsForRole(family, role, service.lastTest?.models ?? [])
      for (const id of extra) {
        if (!id || allCatalogIds.has(id)) continue
        // 单价表里某个模型的预览名（…-preview 或表里登记的别名）是同一个模型，不另列一行；
        // 正在用的照旧显示。
        if (!isCustomService(service) && id !== selected && (catalogAliasIds.has(id) || isPreviewOfCatalogModel(id, allCatalogIds))) continue
        add({ value: id, label: id, hint: tr("单价未知") })
      }
    }

    // 本机 Ollama 和自定义服务不按版本号判断新旧（名字不成体系）；有发布时间的照样按一年算。
    const versioned = Boolean(family) && !isCustomService(service)
    const majors = versioned
      ? candidates.map((option) => modelMajorVersion(family, option.value)).filter((value): value is number => value !== null)
      : []
    const newestMajor = majors.length ? Math.max(...majors) : null
    const createdAt = service.lastTest?.createdAt
    const options: ModelOption[] = []
    let hiddenCount = 0
    for (const option of candidates) {
      if (option.value === selected) {
        options.push(option)
        continue
      }
      if (hidden.has(option.value)) {
        hiddenCount += 1
        continue
      }
      if (isStaleModel(versioned ? family : "", option.value, createdAt, newestMajor, nowMs)) continue
      options.push({ ...option, removable: true })
    }

    return { serviceId: service.id, heading, priceUnit, options, hiddenCount }
  })
}

export type SlotChoice = {
  slot: SlotId
  patch: Partial<{ serviceId: string; model: string; summaryModel: string; effort: string; summaryEffort: string }>
}

const EFFORT_LABEL_KEYS: Record<string, string> = {
  // none 是 OpenAI 的「不推理」，minimal 是 Gemini 3.x Flash-Lite 的最低一档。
  none: "不推理",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
}

/** 推理强度档位对应的中文文案键（中英翻译见 i18n.ts）。 */
export function effortLabelKey(effort: string): string {
  return EFFORT_LABEL_KEYS[effort] ?? effort
}

/**
 * 选了某一行的推理强度后要写回哪个槽、写什么（任务 476）：
 * analysis 写 effort，summary 写 summaryEffort，都落在 analysis 槽上。
 */
export function effortChoiceFor(state: AiState, role: "analysis" | "summary", effort: string): SlotChoice {
  const allowed = state?.learningEfforts?.[role]?.levels
  const nextEffort = !effort || !allowed || allowed.includes(effort) ? effort : ""
  return role === "summary"
    ? { slot: "analysis", patch: { summaryEffort: nextEffort } }
    : { slot: "analysis", patch: { effort: nextEffort } }
}

/**
 * 选了某一行下拉里的一个模型之后要写回哪个槽、写什么（任务 468 第三节 B.5）：
 * 逐张分析换到另一家 → 连同汇总手册换成那家的默认汇总模型；同一家只改模型；
 * 汇总手册只改 summaryModel（它挂在 analysis 槽上）；对话大脑、出图写服务和模型。
 */
export function slotChoiceFor(state: AiState, role: ModelRole, serviceId: string, modelId: string): SlotChoice {
  if (role === "analysis") {
    if (serviceId !== state.slots.analysis?.serviceId) {
      const nextService = state.services.find((entry) => entry.id === serviceId)
      const summaryModel = nextService ? defaultModelFor(state, nextService, "summary") : ""
      return { slot: "analysis", patch: { serviceId, model: modelId, summaryModel } }
    }
    return { slot: "analysis", patch: { model: modelId } }
  }
  if (role === "summary") return { slot: "analysis", patch: { summaryModel: modelId } }
  return { slot: role, patch: { serviceId, model: modelId } }
}

export function priceWithoutMonth(line: AiPriceLine): AiPriceLine {
  const stripped = PRICE_TEMPLATE_WITHOUT_MONTH[line.template]
  if (!stripped) return line
  return { template: stripped, params: { ...line.params } }
}

export function formatMonthUsd(value: number): string {
  const cents = Math.round(Number(value) * 100) / 100
  return `$${(cents === 0 ? 0 : cents).toFixed(2)}`
}

export function testPurposeFor(state: AiState, serviceId: string): "text" | "image" {
  const usedForImage = state.slots.image?.serviceId === serviceId
  const usedForText =
    state.slots.analysis?.serviceId === serviceId ||
    state.slots.brain?.serviceId === serviceId
  return usedForImage && !usedForText ? "image" : "text"
}

export function rowNoteFor(state: AiState, role: ModelRole): UseRowNote | null {
  const slot: SlotId = role === "summary" ? "analysis" : role
  const slotState = state.slots[slot]
  const serviceId = slotState?.serviceId || ""
  const modelId = role === "summary" ? (slotState?.summaryModel || "") : (slotState?.model || "")
  const service = serviceId ? (state.services.find((entry) => entry.id === serviceId) ?? null) : null

  if (service && !isOllamaService(service) && !service.hasKey) {
    return {
      kind: "no-key",
      tone: "danger",
      params: { serviceId: service.id, service: service.label },
    }
  }

  if (service && service.lastTest?.ok === false) {
    return {
      kind: "test-failed",
      tone: "danger",
      params: { serviceId: service.id, service: service.label },
    }
  }

  if (role === "analysis" && service && !learningSupported(service)) {
    return {
      kind: "learning-unsupported",
      tone: "danger",
      params: { service: service.label },
    }
  }

  const inCatalog = Boolean(modelId) && state.catalog.models.some((entry) => entry.id === modelId)

  if ((role === "analysis" || role === "summary") && service && !isOllamaService(service) && modelId && !inCatalog) {
    return {
      kind: "learning-unknown-price",
      tone: "info",
      params: { model: modelId },
    }
  }

  if ((role === "brain" || role === "image") && service && !isOllamaService(service) && modelId && !inCatalog) {
    return {
      kind: "unknown-price",
      tone: "info",
      params: { model: modelId },
    }
  }

  if (role === "image" && !service) {
    const connected = connectedServiceIds(state)
    const hasImageService = connected.some((id) => {
      const entry = state.services.find((item) => item.id === id)
      return entry ? serviceAllowedInSlot(entry, "image") : false
    })
    if (!hasImageService) {
      return {
        kind: "image-needs-service",
        tone: "info",
        params: {},
      }
    }
  }

  return null
}
