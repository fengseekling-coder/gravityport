/**
 * Settings → AI panel (task 458 / 468). Self-contained like FeedbackPanel: it
 * loads its own state over the ai-* IPC channels (desktopAPI() itself, no props
 * from App.tsx) and degrades to a single card in a plain browser. Keys never
 * come back to the renderer — only the last 4 digits; the password input is
 * cleared the moment a save succeeds, and drafts never touch localStorage,
 * URLs, toasts, or the console.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import Icon from "./Icon"
import ToolbarSelect, { type ToolbarSelectGroup } from "./ToolbarSelect"
import { desktopAPI, type AiPriceLine, type AiServiceState, type AiState } from "./desktop"
import {
  ADD_CUSTOM_SERVICE_VALUE,
  addableServices,
  connectedServiceIds,
  effortChoiceFor,
  effortLabelKey,
  formatMonthUsd,
  isCustomService,
  isOllamaService,
  modelGroups,
  priceWithoutMonth,
  testPurposeFor,
  rowNoteFor,
  slotChoiceFor,
  visibleServiceIds,
  type ModelRole,
  type SlotId,
  type UseRowNote,
} from "./ai-settings-model"
import { handleExternalLinkClick } from "./external-link.js"
import { translate, type Language } from "./i18n.js"
import "./ai-settings.css"

type AddFormState = { label: string; format: "openai" | "claude"; baseUrl: string }

const EMPTY_ADD_FORM: AddFormState = { label: "", format: "openai", baseUrl: "" }
// 模型下拉的列表宽度：放得下「模型名 + 右侧官方单价 + ×」而不折行。
const MODEL_MENU_MIN_WIDTH = 320

function fillTemplate(template: string, params: Record<string, string> | undefined): string {
  return template.replace(/\{(\w+)\}/g, (_match, name) => params?.[name] ?? "")
}

export function AiSettingsPanel({ language }: { language: Language }) {
  const tr = useCallback((text: string) => translate(text, language), [language])
  const api = desktopAPI()
  const [state, setState] = useState<AiState | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [opened, setOpened] = useState<string[]>([])
  const [keyDraft, setKeyDraft] = useState<Record<string, string>>({})
  const [keyEditing, setKeyEditing] = useState<Record<string, boolean>>({})
  const [keyError, setKeyError] = useState<Record<string, string>>({})
  const [savingFor, setSavingFor] = useState<string | null>(null)
  const [testingFor, setTestingFor] = useState<Record<string, boolean>>({})
  const [addFormOpen, setAddFormOpen] = useState(false)
  const [addForm, setAddForm] = useState<AddFormState>(EMPTY_ADD_FORM)
  const [addFormError, setAddFormError] = useState("")
  const [slotError, setSlotError] = useState("")
  const [focusRequest, setFocusRequest] = useState<{ serviceId: string; seq: number } | null>(null)

  const keyInputRefs = useRef<Record<string, HTMLInputElement | null>>({})
  const serviceRowRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const focusSeqRef = useRef(0)

  const requestKeyFocus = useCallback((serviceId: string) => {
    focusSeqRef.current += 1
    setFocusRequest({ serviceId, seq: focusSeqRef.current })
  }, [])

  const refresh = useCallback(async (): Promise<AiState | null> => {
    const aiGetState = api?.aiGetState
    if (typeof aiGetState !== "function") {
      setLoadFailed(true)
      return null
    }
    try {
      const next = await aiGetState.call(api)
      setState(next)
      setLoadFailed(false)
      return next
    } catch {
      setLoadFailed(true)
      return null
    }
  }, [api])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!focusRequest) return
    const input = keyInputRefs.current[focusRequest.serviceId]
    const row = serviceRowRefs.current[focusRequest.serviceId]
    if (!input && !row) return
    row?.scrollIntoView({ block: "nearest" })
    input?.focus()
    setFocusRequest(null)
  }, [focusRequest, state, opened, keyEditing])

  if (!api) {
    return (
      <section className="settings-section settings-card">
        <p className="settings-card-desc">{tr("AI 设置只能在 GravityPort 桌面版中使用。")}</p>
      </section>
    )
  }

  const available = state?.available !== false

  const displayServiceName = (service: Pick<AiServiceState, "id" | "label" | "format">): string =>
    isOllamaService(service as AiServiceState) ? tr(service.label) : service.label

  const displayAddableLabel = (value: string, label: string): string =>
    value === ADD_CUSTOM_SERVICE_VALUE || value === "ollama" ? tr(label) : label

  const runTest = async (serviceId: string, purpose: "text" | "image") => {
    const aiTestConnection = api?.aiTestConnection
    if (typeof aiTestConnection !== "function") return
    setTestingFor((previous) => ({ ...previous, [serviceId]: true }))
    try {
      await aiTestConnection.call(api, serviceId, purpose)
      await refresh()
    } finally {
      setTestingFor((previous) => ({ ...previous, [serviceId]: false }))
    }
  }

  const saveKey = async (service: AiServiceState) => {
    const aiSaveKey = api?.aiSaveKey
    if (typeof aiSaveKey !== "function") return
    const draft = keyDraft[service.id] ?? ""
    setSavingFor(service.id)
    try {
      const result = await aiSaveKey.call(api, service.id, draft)
      if (result.ok) {
        // 保存成功立刻清空输入框；密钥不进 localStorage、网址、提示条、console。
        setKeyDraft((previous) => ({ ...previous, [service.id]: "" }))
        setKeyEditing((previous) => ({ ...previous, [service.id]: false }))
        setKeyError((previous) => ({ ...previous, [service.id]: "" }))
        setOpened((previous) => previous.filter((id) => id !== service.id))
        setSavingFor(null)
        try {
          const nextState = await refresh()
          if (nextState) {
            await runTest(service.id, testPurposeFor(nextState, service.id))
          }
        } catch {
          // 密钥已经存好；自动测试出错只影响这一行的状态，不能报成「没有保存成功」。
        }
        return
      }
      setKeyError((previous) => ({
        ...previous,
        [service.id]:
          result.reason === "invalid-key"
            ? tr("密钥格式不对，请检查后重试。")
            : tr("密钥没有保存成功，请重试。"),
      }))
    } catch {
      setKeyError((previous) => ({ ...previous, [service.id]: tr("密钥没有保存成功，请重试。") }))
    } finally {
      setSavingFor(null)
    }
  }

  const cancelEdit = (service: AiServiceState) => {
    setKeyDraft((previous) => ({ ...previous, [service.id]: "" }))
    setKeyError((previous) => ({ ...previous, [service.id]: "" }))
    setKeyEditing((previous) => ({ ...previous, [service.id]: false }))
    if (!service.hasKey && !isCustomService(service) && !isOllamaService(service)) {
      setOpened((previous) => previous.filter((id) => id !== service.id))
    }
  }

  const deleteKey = async (service: AiServiceState) => {
    const aiDeleteKey = api?.aiDeleteKey
    if (typeof aiDeleteKey !== "function") return
    await aiDeleteKey.call(api, service.id)
    setKeyDraft((previous) => ({ ...previous, [service.id]: "" }))
    setKeyEditing((previous) => ({ ...previous, [service.id]: false }))
    setKeyError((previous) => ({ ...previous, [service.id]: "" }))
    setOpened((previous) => previous.filter((id) => id !== service.id))
    await refresh()
  }

  const removeService = async (service: AiServiceState) => {
    const aiUpdateSettings = api?.aiUpdateSettings
    if (typeof aiUpdateSettings !== "function" || !state) return
    setSlotError("")
    try {
      const result = await aiUpdateSettings.call(api, {
        customServices: state.services
          .filter((entry) => isCustomService(entry) && entry.id !== service.id)
          .map((entry) => ({
            id: entry.id,
            label: entry.label,
            format: entry.format === "claude" ? ("claude" as const) : ("openai" as const),
            baseUrl: entry.baseUrl || "",
          })),
      })
      if (result.ok && result.state) {
        setState(result.state)
        setKeyDraft((previous) => ({ ...previous, [service.id]: "" }))
        setKeyEditing((previous) => ({ ...previous, [service.id]: false }))
        setKeyError((previous) => ({ ...previous, [service.id]: "" }))
        setOpened((previous) => previous.filter((id) => id !== service.id))
      } else {
        setSlotError(tr("设置没有保存成功，请重试。"))
      }
    } catch {
      setSlotError(tr("设置没有保存成功，请重试。"))
    }
  }

  const submitAddService = async () => {
    const aiUpdateSettings = api?.aiUpdateSettings
    if (typeof aiUpdateSettings !== "function" || !state) return
    setAddFormError("")
    try {
      const result = await aiUpdateSettings.call(api, {
        customServices: [
          ...state.services.filter(isCustomService).map((service) => ({
            id: service.id,
            label: service.label,
            format: service.format === "claude" ? ("claude" as const) : ("openai" as const),
            baseUrl: service.baseUrl || "",
          })),
          { label: addForm.label.trim(), format: addForm.format, baseUrl: addForm.baseUrl.trim() },
        ],
      })
      if (!result.ok || !result.state) {
        setAddFormError(tr("设置没有保存成功，请重试。"))
        return
      }
      const previousIds = new Set(state.services.filter(isCustomService).map((service) => service.id))
      const added = result.state.services.find(
        (service) => isCustomService(service) && !previousIds.has(service.id),
      )
      setState(result.state)
      setAddFormOpen(false)
      setAddForm(EMPTY_ADD_FORM)
      if (added) {
        requestKeyFocus(added.id)
      }
    } catch {
      setAddFormError(tr("设置没有保存成功，请重试。"))
    }
  }

  const handleAddChoice = (value: string) => {
    if (!available || !state) return
    if (value === ADD_CUSTOM_SERVICE_VALUE) {
      setAddForm(EMPTY_ADD_FORM)
      setAddFormError("")
      setAddFormOpen(true)
      return
    }
    setOpened((previous) => (previous.includes(value) ? previous : [...previous, value]))
    if (value === "ollama") {
      void runTest("ollama", testPurposeFor(state, "ollama"))
      return
    }
    setKeyDraft((previous) => ({ ...previous, [value]: "" }))
    setKeyError((previous) => ({ ...previous, [value]: "" }))
    setKeyEditing((previous) => ({ ...previous, [value]: true }))
    requestKeyFocus(value)
  }

  const openKeyEditorFor = (serviceId: string) => {
    if (!available) return
    setOpened((previous) => (previous.includes(serviceId) ? previous : [...previous, serviceId]))
    setKeyDraft((previous) => ({ ...previous, [serviceId]: "" }))
    setKeyError((previous) => ({ ...previous, [serviceId]: "" }))
    setKeyEditing((previous) => ({ ...previous, [serviceId]: true }))
    requestKeyFocus(serviceId)
  }

  const updateSlot = async (
    slot: SlotId,
    patch: Partial<{ serviceId: string; model: string; summaryModel?: string; effort?: string; summaryEffort?: string }>,
  ) => {
    const aiUpdateSettings = api?.aiUpdateSettings
    if (typeof aiUpdateSettings !== "function" || !state) return
    const current = state.slots[slot]
    const payload: Partial<{ serviceId: string; model: string; summaryModel?: string; effort?: string; summaryEffort?: string }> = {
      ...current,
      ...patch,
    }
    if (slot !== "analysis") {
      delete payload.summaryModel
      delete payload.effort
      delete payload.summaryEffort
    }
    setSlotError("")
    try {
      const result = await aiUpdateSettings.call(api, { slots: { [slot]: payload } })
      if (result.ok && result.state) setState(result.state)
      else setSlotError(tr("设置没有保存成功，请重试。"))
    } catch {
      setSlotError(tr("设置没有保存成功，请重试。"))
    }
  }

  const handleSelectModel = async (role: ModelRole, serviceId: string, modelId: string) => {
    if (!state) return
    const choice = slotChoiceFor(state, role, serviceId, modelId)
    await updateSlot(choice.slot, choice.patch)
  }

  // 11-28：下拉里点 × 隐藏一个模型、点「恢复」把这家藏起来的都放回来；名单存在本机 AI 设置里。
  const updateHiddenModels = async (serviceId: string, next: string[]) => {
    const aiUpdateSettings = api?.aiUpdateSettings
    if (typeof aiUpdateSettings !== "function" || !state) return
    setSlotError("")
    try {
      const result = await aiUpdateSettings.call(api, { hiddenModels: { [serviceId]: next } })
      if (result.ok && result.state) setState(result.state)
      else setSlotError(tr("设置没有保存成功，请重试。"))
    } catch {
      setSlotError(tr("设置没有保存成功，请重试。"))
    }
  }
  const hideModel = (serviceId: string, modelId: string) => {
    const current = state?.hiddenModels?.[serviceId] ?? []
    if (current.includes(modelId)) return
    void updateHiddenModels(serviceId, [...current, modelId])
  }

  const handleSelectEffort = async (role: "analysis" | "summary", effort: string) => {
    if (!state) return
    const choice = effortChoiceFor(state, role, effort)
    await updateSlot(choice.slot, choice.patch)
  }

  if (loadFailed) {
    return (
      <div className="ai-settings">
        <section className="settings-section settings-card">
          <p className="settings-card-desc">{tr("无法读取 AI 设置。")}</p>
        </section>
      </div>
    )
  }

  if (!state) {
    return <div className="ai-settings" />
  }

  const visibleIds = state ? visibleServiceIds(state, { opened }) : []
  const visibleServices = state
    ? visibleIds
        .map((id) => state.services.find((entry) => entry.id === id))
        .filter((entry): entry is AiServiceState => Boolean(entry))
    : []
  const addable = state ? addableServices(state, visibleIds) : []
  const allQuickAddOptions = state ? addableServices(state, []) : []
  const connectedIds = state ? connectedServiceIds(state) : []

  // compact：收起的服务行只写「连接正常」，整句（可用几个模型）点开后才写、另在悬停提示里；
  // 清单里缺正在用的模型时照旧整句提醒。
  const renderTestStatus = (service: AiServiceState, compact = false) => {
    if (testingFor[service.id]) {
      return (
        <span className="ai-status-line">
          <span className="ai-status-dot busy" aria-hidden="true" />
          <span className="ai-status-text">{tr("正在测试…")}</span>
        </span>
      )
    }
    const lastTest = service.lastTest
    if (!lastTest) {
      return (
        <span className="ai-status-line">
          <span className="ai-status-dot" aria-hidden="true" />
          <span className="ai-status-text">{tr("还没测试")}</span>
        </span>
      )
    }
    const display = lastTest.display
    const text = display
      ? fillTemplate(translate(display.template || display.message || "", language), display.params)
      : ""
    if (lastTest.ok) {
      const short = compact && !display?.missingModel
      return (
        <span className="ai-status-line" title={short ? text : undefined}>
          <span className="ai-status-dot ok" aria-hidden="true" />
          <span className="ai-status-text">
            {short ? tr("连接正常") : text}
            {display?.missingModel ? (
              <span className="ai-status-sub">
                {" · "}
                {fillTemplate(tr("这个账号的模型清单里没有 {model}"), { model: display.missingModel })}
              </span>
            ) : null}
          </span>
        </span>
      )
    }
    return (
      <span className="ai-status-line ai-status-error">
        <span className="ai-status-dot error" aria-hidden="true" />
        <span className="ai-status-text">{text}</span>
      </span>
    )
  }

  // 11-29：服务行平时只有「名字 + 状态」，点这一行才展开密钥、测试连接和删除（同连接页
  // 「本机 AI 工具」的行，行内不再放按钮）。还没有密钥的行一直展开。
  const toggleService = (service: AiServiceState, expanded: boolean) => {
    if (!available) return
    if (expanded) {
      cancelEdit(service)
      return
    }
    setKeyDraft((previous) => ({ ...previous, [service.id]: "" }))
    setKeyError((previous) => ({ ...previous, [service.id]: "" }))
    setKeyEditing((previous) => ({ ...previous, [service.id]: true }))
    if (!isOllamaService(service)) requestKeyFocus(service.id)
  }

  const renderServiceRow = (service: AiServiceState) => {
    const ollama = isOllamaService(service)
    const custom = isCustomService(service)
    const needsKey = !ollama && !service.hasKey
    const expanded = needsKey || keyEditing[service.id] === true
    // 没有密钥的自定义服务只能填密钥或删除，收不起来。
    const collapsible = !(needsKey && custom)
    const testing = Boolean(testingFor[service.id])
    const testFailed = !testing && service.lastTest?.ok === false
    const draft = keyDraft[service.id] ?? ""
    const canCancel = service.hasKey || !custom

    const metaParts: string[] = []
    if (expanded) {
      if (custom) {
        metaParts.push(service.format === "claude" ? tr("Claude 格式") : tr("OpenAI 格式"))
        if (service.baseUrl) metaParts.push(service.baseUrl)
      }
      if (ollama) metaParts.push(tr("本机运行，不需要密钥"))
      else if (service.hasKey) metaParts.push(fillTemplate(tr("尾号 {last4}"), { last4: service.last4 }))
    }

    const headContent = (
      <>
        <span className="ai-service-name">
          {displayServiceName(service)}
          {metaParts.length > 0 ? (
            <span className="ai-service-meta">
              {" · "}
              {metaParts.join(" · ")}
            </span>
          ) : null}
        </span>
        <span className="ai-service-head-end">
          {needsKey || testFailed ? null : renderTestStatus(service, !expanded)}
          {collapsible ? <Icon name="down" size={12} /> : null}
        </span>
      </>
    )

    const dangerAction = custom ? (
      <button
        type="button"
        className="ai-danger-link"
        disabled={!available}
        onClick={() => void removeService(service)}
      >
        {tr("删除此服务")}
      </button>
    ) : service.hasKey ? (
      <button
        type="button"
        className="ai-danger-link"
        disabled={!available}
        onClick={() => void deleteKey(service)}
      >
        {tr("删除密钥")}
      </button>
    ) : null
    const canTest = ollama || service.hasKey

    return (
      <div
        key={service.id}
        ref={(node) => { serviceRowRefs.current[service.id] = node }}
        className={`ai-service-row${expanded ? " open" : ""}${expanded && !ollama ? " editing" : ""}`}
        data-service-id={service.id}
      >
        {collapsible ? (
          <button
            type="button"
            className="ai-service-head"
            aria-expanded={expanded}
            disabled={!available}
            onClick={() => toggleService(service, expanded)}
          >
            {headContent}
          </button>
        ) : (
          <div className="ai-service-head">{headContent}</div>
        )}
        {testFailed ? renderTestStatus(service) : null}
        {expanded ? (
          <div className="ai-service-body">
            {!ollama ? (
              <div className="ai-service-edit-input">
                <input
                  ref={(node) => { keyInputRefs.current[service.id] = node }}
                  className="ai-text-input ai-key-input"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={tr("密钥")}
                  placeholder={service.hasKey ? tr("粘贴新密钥") : tr("粘贴密钥")}
                  value={draft}
                  disabled={!available}
                  onChange={(event) => setKeyDraft((previous) => ({ ...previous, [service.id]: event.target.value }))}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && available && savingFor !== service.id) {
                      event.preventDefault()
                      void saveKey(service)
                    } else if (event.key === "Escape" && canCancel) {
                      event.preventDefault()
                      event.stopPropagation()
                      cancelEdit(service)
                    }
                  }}
                />
                <button
                  type="button"
                  className="settings-action-btn"
                  disabled={!available || savingFor === service.id}
                  onClick={() => void saveKey(service)}
                >
                  {tr("保存")}
                </button>
                {canCancel ? (
                  <button
                    type="button"
                    className="settings-action-btn"
                    onClick={() => cancelEdit(service)}
                  >
                    {tr("取消")}
                  </button>
                ) : null}
              </div>
            ) : null}
            {keyError[service.id] ? (
              <div className="ai-note ai-note-danger ai-error-line">
                <span className="ai-status-dot error" aria-hidden="true" />
                <span className="ai-note-text">{keyError[service.id]}</span>
              </div>
            ) : null}
            {!ollama ? (
              <p className="ai-service-hint">
                {tr("密钥只保存在本机，由系统加密，不会上传到 GravityPort。")}
              </p>
            ) : null}
            {canTest || service.keyUrl || dangerAction ? (
              <div className="ai-service-edit-foot">
                <div className="ai-service-links">
                  {canTest ? (
                    <button
                      type="button"
                      className="ai-quiet-action"
                      title={tr("只取一份模型清单，不产生费用")}
                      disabled={!available || testing}
                      onClick={() => state && void runTest(service.id, testPurposeFor(state, service.id))}
                    >
                      {tr("测试连接")}
                    </button>
                  ) : null}
                  {service.keyUrl ? (
                    <a
                      className="ai-key-link"
                      href={service.keyUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => handleExternalLinkClick(event, service.keyUrl as string)}
                    >
                      {tr("获取密钥")}
                    </a>
                  ) : null}
                </div>
                {dangerAction}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  const priceLineFor = (role: ModelRole, service: AiServiceState | null): AiPriceLine | null => {
    if (!state || !available || connectedIds.length === 0 || !service) return null
    if (role === "analysis") {
      if (state.priceLines.analysis.length === 3) return state.priceLines.analysis[0]
      if (isOllamaService(service) && state.priceLines.analysis[0]) return state.priceLines.analysis[0]
      return null
    }
    if (role === "summary") {
      if (state.priceLines.analysis.length === 3) return state.priceLines.analysis[1]
      if (isOllamaService(service) && state.priceLines.analysis[0]) return state.priceLines.analysis[0]
      return null
    }
    const line = state.priceLines[role]?.[0]
    return line ? priceWithoutMonth(line) : null
  }

  const renderUseNote = (note: UseRowNote) => {
    const toneClass = note.tone === "danger" ? "ai-note-danger" : "ai-note-info"
    const dotClass = note.tone === "danger" ? "ai-status-dot error" : "ai-status-dot"

    let text = ""
    let actionButton: ReactNode = null

    switch (note.kind) {
      case "no-key":
        text = fillTemplate(tr("{service} 还没有密钥。"), note.params)
        actionButton = (
          <button
            type="button"
            className="ai-note-action"
            onClick={() => openKeyEditorFor(note.params.serviceId)}
          >
            {tr("填写密钥")}
          </button>
        )
        break
      case "test-failed":
        text = fillTemplate(tr("{service} 最近一次测试没通过，先在上面检查密钥。"), note.params)
        break
      case "learning-unsupported":
        text = tr("学习暂时只支持 Claude（含 Claude 格式的自定义服务），选这一家无法开始学习。")
        break
      case "learning-unknown-price":
        text = fillTemplate(tr("{model} 不在单价表里，学习按这家最贵一档的单价估算花费上限。"), note.params)
        break
      case "unknown-price":
        text = tr("这个模型不在单价表里，无法估算花费。")
        break
      case "image-needs-service":
        text = tr("出图要用 OpenAI 或 Gemini，填好其中一家的密钥后自动选上。")
        break
    }

    return (
      <div className={`ai-note ${toneClass}`}>
        <span className={dotClass} aria-hidden="true" />
        <span className="ai-note-text">
          {text}
          {actionButton}
        </span>
      </div>
    )
  }

  // 11-29：每个用途一行「名字 + 右侧模型」；学习两行在模型后面多一个「推理强度」（用户定：先选模型，
  // 再定这个模型的推理强度，顺序不能反）。官方单价写在模型下拉
  // 每个选项的右侧（当前模型的另在悬停提示里），平时不占位置；不写「是某某的多少倍」（用户定）。
  // 只有出问题时才在行下出一条提示。
  const renderUseRow = (role: ModelRole, labelText: string, prefixText?: string) => {
    const slot: SlotId = role === "summary" ? "analysis" : role
    const slotState = state?.slots[slot]
    const currentServiceId = slotState?.serviceId || ""
    const currentModelId = role === "summary" ? (slotState?.summaryModel || "") : (slotState?.model || "")
    const currentService = state?.services.find((entry) => entry.id === currentServiceId) ?? null

    const groups = state ? modelGroups(state, role, tr) : []
    const selectGroups: ToolbarSelectGroup[] = groups.map((group, index) => ({
      // 汇总手册只能用逐张分析那一家，在分组标题里说明，不另占一行。
      label: role === "summary" ? `${group.heading} · ${tr("与逐张分析同一家")}` : group.heading,
      // 分组标题右侧写这一列数字的单位；和上一组相同就不重复。
      hint: group.priceUnit && group.priceUnit !== groups[index - 1]?.priceUnit ? group.priceUnit : undefined,
      value: group.serviceId === currentServiceId ? currentModelId : "",
      options: group.options,
      onChange: (modelId) => void handleSelectModel(role, group.serviceId, modelId),
      onRemove: (modelId) => hideModel(group.serviceId, modelId),
      removeLabel: tr("隐藏"),
      footer: group.hiddenCount > 0
        ? {
            label: group.hiddenCount === 1
              ? tr("恢复 1 个已隐藏的模型")
              : fillTemplate(tr("恢复 {n} 个已隐藏的模型"), { n: String(group.hiddenCount) }),
            onSelect: () => void updateHiddenModels(group.serviceId, []),
          }
        : undefined,
    }))

    const rawNote = state ? rowNoteFor(state, role) : null
    const showNote = Boolean(
      rawNote && available && (connectedIds.length > 0 || Boolean(currentService)),
    )

    const noOptions = groups.every((group) => group.options.length === 0)
    const disabled =
      !available ||
      connectedIds.length === 0 ||
      (role === "image" && rawNote?.kind === "image-needs-service") ||
      noOptions

    let triggerDisplay: ReactNode
    if (!currentService || !currentModelId) {
      triggerDisplay = <span className="ai-select-placeholder">{tr("未选择")}</span>
    } else {
      const catalogEntry = state?.catalog.models.find((entry) => entry.id === currentModelId)
      const modelLabel = catalogEntry?.label || currentModelId
      const svcLabel = displayServiceName(currentService)
      const startsWithService = modelLabel.toLowerCase().startsWith(svcLabel.toLowerCase())
      triggerDisplay = startsWithService ? (
        modelLabel
      ) : (
        <>
          {modelLabel}
          <span className="ai-select-sub">
            {" · "}
            {svcLabel}
          </span>
        </>
      )
    }

    const priceLine = priceLineFor(role, currentService)
    const priceText = priceLine
      ? fillTemplate(translate(priceLine.template, language), priceLine.params)
      : undefined
    const effortState = role === "analysis" || role === "summary" ? state?.learningEfforts?.[role] : undefined
    const showEffort = Boolean(effortState && effortState.levels.length > 0)
    const hasEffort = showEffort && (role === "analysis" || role === "summary")
    // 档位名只写「中」，默认那一档在右侧标「默认」（同模型下拉）。不写花费倍数：实际花费
    // 在开始学习前按官方单价报价。
    const effortOptions = (effortState?.levels ?? []).map((level) => {
      const label = tr(effortLabelKey(level))
      return level === effortState?.defaultEffort ? { value: level, label, hint: tr("默认") } : { value: level, label }
    })

    return (
      <div className="ai-use-row" data-role={role}>
        <div className="ai-use-line">
          <span className="ai-use-name">
            {prefixText ? <span className="ai-use-prefix">{`${tr(prefixText)} · `}</span> : null}
            <span className="ai-use-label">{tr(labelText)}</span>
          </span>
          <div className="ai-use-controls">
            <div className={`ai-use-control ai-use-model${hasEffort ? "" : " solo"}`}>
              <ToolbarSelect
                label={tr(labelText)}
                groups={selectGroups}
                display={triggerDisplay}
                disabled={disabled}
                title={priceText}
                menuMinWidth={MODEL_MENU_MIN_WIDTH}
                align="end"
              />
            </div>
            {hasEffort && effortState ? (
              <div className="ai-use-control ai-effort-group">
                <ToolbarSelect
                  label={tr("推理强度")}
                  value={effortState.value}
                  options={effortOptions}
                  display={
                    <>
                      <span className="ai-select-sub">{`${tr("推理强度")} `}</span>
                      {tr(effortLabelKey(effortState.value))}
                    </>
                  }
                  disabled={!available}
                  align="end"
                  onChange={(nextEffort) => void handleSelectEffort(role as "analysis" | "summary", nextEffort)}
                />
              </div>
            ) : null}
          </div>
        </div>
        {showNote && rawNote ? renderUseNote(rawNote) : null}
      </div>
    )
  }

  const monthAnalysis = state?.monthTotals.analysis ?? 0
  const monthBrain = state?.monthTotals.brain ?? 0
  const monthImage = state?.monthTotals.image ?? 0
  const totalMonthUsd = monthAnalysis + monthBrain + monthImage
  const monthBreakdown = [
    `${tr("学习")} ${formatMonthUsd(monthAnalysis)}`,
    `${tr("对话大脑")} ${formatMonthUsd(monthBrain)}`,
    `${tr("出图")} ${formatMonthUsd(monthImage)}`,
  ].join(" · ")

  // 用途卡：有连好的服务，或某个用途还指着一家服务（要在行下提示缺密钥）时才显示；
  // 第一次打开只有服务卡。
  const anySlotChosen = Boolean(
    state.slots.analysis?.serviceId || state.slots.brain?.serviceId || state.slots.image?.serviceId,
  )
  const showUses = available && (connectedIds.length > 0 || anySlotChosen)
  const showMonthTotal = Math.round(totalMonthUsd * 100) > 0

  const showHeaderAdd = available && visibleServices.length > 0
  const showEmptyState = available && visibleServices.length === 0

  return (
    <div className="ai-settings">
      <section className="settings-section settings-card ai-services" aria-label={tr("服务")}>
        <div className="settings-card-header">
          <div className="settings-card-head">
            <strong>{tr("服务")}</strong>
            {showHeaderAdd ? (
              <div className="ai-add-select">
                <ToolbarSelect
                  label={tr("添加服务")}
                  value=""
                  display={tr("添加服务")}
                  options={addable.map((option) => ({
                    value: option.value,
                    label: displayAddableLabel(option.value, option.label),
                  }))}
                  align="end"
                  onChange={handleAddChoice}
                />
              </div>
            ) : null}
          </div>
          {!available ? (
            <div className="ai-note ai-note-danger">
              <span className="ai-status-dot error" aria-hidden="true" />
              <span className="ai-note-text">
                {tr("这台电脑无法加密保存密钥，暂时不能使用 AI 功能。GravityPort 不会用明文保存密钥。")}
              </span>
            </div>
          ) : showEmptyState ? (
            <p className="settings-card-desc">
              {tr("还没有连接服务。先选一家，填好密钥就能用。")}
            </p>
          ) : null}
        </div>

        {visibleServices.length > 0 ? (
          <div className="ai-service-list">{visibleServices.map(renderServiceRow)}</div>
        ) : null}

        {showEmptyState ? (
          <div className="ai-quick-add">
            {allQuickAddOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className="settings-action-btn ai-quick-add-btn"
                onClick={() => handleAddChoice(option.value)}
              >
                {displayAddableLabel(option.value, option.label)}
              </button>
            ))}
          </div>
        ) : null}

        {addFormOpen && available ? (
          <div className="ai-add-form" role="group" aria-label={tr("添加服务")}>
            <div className="ai-form-row">
              <span className="ai-form-label">{tr("名称")}</span>
              <input
                className="ai-text-input"
                value={addForm.label}
                disabled={!available}
                maxLength={80}
                onChange={(event) => setAddForm((previous) => ({ ...previous, label: event.target.value }))}
              />
            </div>
            <div className="ai-form-row">
              <span className="ai-form-label">{tr("接口格式")}</span>
              <div className="segmented" role="group" aria-label={tr("接口格式")}>
                <button
                  type="button"
                  className={addForm.format === "openai" ? "on" : ""}
                  aria-pressed={addForm.format === "openai"}
                  disabled={!available}
                  onClick={() => setAddForm((previous) => ({ ...previous, format: "openai" }))}
                >
                  {tr("OpenAI 格式")}
                </button>
                <button
                  type="button"
                  className={addForm.format === "claude" ? "on" : ""}
                  aria-pressed={addForm.format === "claude"}
                  disabled={!available}
                  onClick={() => setAddForm((previous) => ({ ...previous, format: "claude" }))}
                >
                  {tr("Claude 格式")}
                </button>
              </div>
            </div>
            <div className="ai-form-row">
              <span className="ai-form-label">{tr("地址")}</span>
              <input
                className="ai-text-input"
                type="url"
                value={addForm.baseUrl}
                placeholder="https://…"
                disabled={!available}
                onChange={(event) => setAddForm((previous) => ({ ...previous, baseUrl: event.target.value }))}
              />
            </div>
            <div className="ai-add-actions">
              <button
                type="button"
                className="settings-action-btn"
                disabled={!available || !addForm.label.trim() || !addForm.baseUrl.trim()}
                onClick={() => void submitAddService()}
              >
                {tr("添加")}
              </button>
              <button
                type="button"
                className="settings-action-btn"
                onClick={() => {
                  setAddFormOpen(false)
                  setAddForm(EMPTY_ADD_FORM)
                  setAddFormError("")
                }}
              >
                {tr("取消")}
              </button>
            </div>
            {addFormError ? (
              <div className="ai-note ai-note-danger ai-error-line">
                <span className="ai-status-dot error" aria-hidden="true" />
                <span className="ai-note-text">{addFormError}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {showUses ? (
      <section className="settings-section settings-card ai-uses" aria-label={tr("用途")}>
        <div className="settings-card-header">
          <div className="settings-card-head">
            <strong>{tr("用途")}</strong>
          </div>
          {showMonthTotal ? (
            <p className="settings-card-desc ai-month-total" title={monthBreakdown}>
              {fillTemplate(tr("本月合计 {month}"), { month: formatMonthUsd(totalMonthUsd) })}
            </p>
          ) : null}
        </div>

        <div className="ai-use-list">
          {renderUseRow("analysis", "逐张分析", "学习")}
          {renderUseRow("summary", "汇总手册", "学习")}
          {renderUseRow("brain", "对话大脑")}
          {renderUseRow("image", "出图")}
        </div>

        {slotError ? (
          <div className="ai-note ai-note-danger ai-error-line">
            <span className="ai-status-dot error" aria-hidden="true" />
            <span className="ai-note-text">{slotError}</span>
          </div>
        ) : null}
      </section>
      ) : null}
    </div>
  )
}
