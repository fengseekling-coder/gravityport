import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import Icon from "./Icon"

type Option = { value: string; label: string; hint?: string; removable?: boolean }
export type ToolbarSelectGroup = {
  label: string
  /** 11-29: right side of the group heading — what the options' hints are (e.g. the price unit). */
  hint?: string
  value: string
  options: Option[]
  onChange: (value: string) => void
  /** 11-28: removable options show an × that calls this (the list stays open). */
  onRemove?: (value: string) => void
  removeLabel?: string
  /** 11-28: one action row at the end of the group (e.g. restore hidden items). */
  footer?: { label: string; onSelect: () => void }
}
type Item = { groupIndex: number; option: Option; footer?: true }

// One trigger, one listbox. With `groups` the listbox holds several labelled
// single-choice groups (e.g. asset type + sort) and the trigger shows `display`.
export default function ToolbarSelect({ label, value, options, onChange, groups, display, disabled, title, menuMinWidth, align }: {
  label: string
  value?: string
  options?: Option[]
  onChange?: (value: string) => void
  groups?: ToolbarSelectGroup[]
  display?: ReactNode
  disabled?: boolean
  /** 11-29: hover tip on the trigger (e.g. the chosen model's unit price). */
  title?: string
  /** 11-29: the list is at least this wide (default 176); a right-aligned trigger sets `align="end"` so the list hangs from its right edge. */
  menuMinWidth?: number
  align?: "start" | "end"
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const sections: ToolbarSelectGroup[] = groups ?? [{ label: "", value: value ?? "", options: options ?? [], onChange: onChange ?? (() => {}) }]
  const items: Item[] = sections.flatMap((group, groupIndex) => [
    ...group.options.map(option => ({ groupIndex, option })),
    ...(group.footer ? [{ groupIndex, option: { value: `__toolbar-select-footer-${groupIndex}`, label: group.footer.label }, footer: true as const }] : []),
  ])
  const selected = Math.max(0, items.findIndex(item => !item.footer && item.option.value === sections[item.groupIndex].value))
  const [active, setActive] = useState(selected)
  const [position, setPosition] = useState<{ left: number; top: number; width: number; maxHeight?: number }>({ left: 0, top: 0, width: 176 })
  const headed = Boolean(groups)
  useLayoutEffect(() => {
    if (!open || !trigger.current) return
    const rect = trigger.current.getBoundingClientRect()
    const width = Math.min(Math.max(menuMinWidth ?? 176, rect.width), window.innerWidth - 16)
    const height = items.length * 32 + 8 + (headed ? sections.length * 32 : 0)
    // Below the trigger when it fits, else above; a list taller than either
    // side (dozens of AI models) takes the roomier side and scrolls inside.
    const below = window.innerHeight - rect.bottom - 4 - 8
    const above = rect.top - 4 - 8
    const left = Math.max(8, Math.min(align === "end" ? rect.right - width : rect.left, window.innerWidth - width - 8))
    if (height <= below) setPosition({ left, top: rect.bottom + 4, width })
    else if (height <= above) setPosition({ left, top: rect.top - height - 4, width })
    else if (below >= above) setPosition({ left, top: rect.bottom + 4, width, maxHeight: Math.max(64, below) })
    else setPosition({ left, top: 8, width, maxHeight: Math.max(64, above) })
  }, [open, items.length, headed, sections.length, menuMinWidth, align])
  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !popup.current?.contains(event.target as Node)) setOpen(false)
    }
    const close = () => setOpen(false)
    // Scrolling the page closes the list; scrolling inside a long list does not.
    const closeOnScroll = (event: Event) => {
      if (popup.current?.contains(event.target as Node)) return
      setOpen(false)
    }
    document.addEventListener("pointerdown", dismiss)
    window.addEventListener("resize", close)
    window.addEventListener("scroll", closeOnScroll, true)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
      window.removeEventListener("resize", close)
      window.removeEventListener("scroll", closeOnScroll, true)
    }
  }, [open])
  // Keyboard moves (and opening on the chosen option) keep the active row in
  // view when the list scrolls.
  useEffect(() => {
    if (!open) return
    document.getElementById(`${id}-${active}`)?.scrollIntoView?.({ block: "nearest" })
  }, [open, active, id])
  // Removing or restoring changes the item count while the list is open.
  useEffect(() => {
    if (open && active >= items.length) setActive(Math.max(0, items.length - 1))
  }, [open, active, items.length])
  const removeAt = (index: number) => {
    const item = items[index]
    const group = item ? sections[item.groupIndex] : undefined
    if (!item || item.footer || !item.option.removable || !group?.onRemove) return
    group.onRemove(item.option.value)
  }
  const choose = (index: number) => {
    const item = items[index]
    if (!item) return
    if (item.footer) {
      sections[item.groupIndex].footer?.onSelect()
      return
    }
    sections[item.groupIndex].onChange(item.option.value)
    setOpen(false)
    trigger.current?.focus()
  }
  const triggerText = display ?? items[selected]?.option.label ?? ""
  return <>
    <button ref={trigger} type="button" disabled={disabled} title={title} className={`toolbar-select ${open ? "open" : ""}`} role="combobox" aria-label={label} aria-expanded={open} aria-haspopup="listbox" aria-controls={open ? id : undefined} aria-activedescendant={open ? `${id}-${active}` : undefined}
      onClick={() => { if (disabled) return; setActive(selected); setOpen(!open) }}
      onKeyDown={event => {
        if (disabled) return
        if (open && (event.key === "Delete" || event.key === "Backspace") && items[active]?.option.removable) {
          event.preventDefault()
          event.stopPropagation()
          removeAt(active)
          return
        }
        if (["ArrowDown", "ArrowUp", "Home", "End", "Enter", " ", "Escape"].includes(event.key)) {
          event.preventDefault()
          event.stopPropagation()
          if (event.key === "Escape") { setOpen(false); return }
          if (!open) { setActive(selected); setOpen(true); return }
          if (!items.length) return
          if (event.key === "ArrowDown") setActive(i => (i + 1) % items.length)
          else if (event.key === "ArrowUp") setActive(i => (i - 1 + items.length) % items.length)
          else if (event.key === "Home") setActive(0)
          else if (event.key === "End") setActive(items.length - 1)
          else choose(active)
        } else if (event.key === "Tab") setOpen(false)
      }}>
      <span>{triggerText}</span><Icon name="down" size={12} />
    </button>
    {open && !disabled && createPortal(<div ref={popup} id={id} className="toolbar-select-menu" role="listbox" aria-label={label} style={position}>
      {sections.map((group, groupIndex) => {
        const optionRows = items.map((item, index) => ({ ...item, index })).filter(item => item.groupIndex === groupIndex).map(({ option, index, footer }) => footer
          ? <div key={option.value} id={`${id}-${index}`} role="option" aria-selected={false} className={`toolbar-select-option toolbar-select-footer ${active === index ? "active" : ""}`} onPointerMove={() => setActive(index)} onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
            <span className="option-check" /><span>{option.label}</span>
          </div>
          : <div key={option.value} id={`${id}-${index}`} role="option" aria-selected={option.value === group.value} className={`toolbar-select-option ${active === index ? "active" : ""}`} onPointerMove={() => setActive(index)} onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
            <span className="option-check">{option.value === group.value && <Icon name="check" size={12} />}</span><span className="option-label">{option.label}</span>{option.hint ? <span className="option-hint">{option.hint}</span> : null}
            {option.removable && group.onRemove ? (
              <button type="button" className="option-remove" tabIndex={-1} aria-label={`${group.removeLabel || "移除"} ${option.label}`} title={group.removeLabel || "移除"}
                onMouseDown={event => event.preventDefault()}
                onClick={event => { event.stopPropagation(); group.onRemove?.(option.value) }}>
                <Icon name="close" size={12} />
              </button>
            ) : group.onRemove ? <span className="option-remove-spacer" aria-hidden="true" /> : null}
          </div>)
        if (!headed) return optionRows
        return <div key={`${groupIndex}-${group.label}`} role="group" aria-labelledby={`${id}-g${groupIndex}`} className="toolbar-select-group">
          <div id={`${id}-g${groupIndex}`} className={`toolbar-select-heading ${group.onRemove ? "with-remove" : ""}`} role="presentation">
            <span>{group.label}</span>{group.hint ? <span className="heading-hint">{group.hint}</span> : null}
          </div>
          {optionRows}
        </div>
      })}
    </div>, trigger.current?.closest(".app") || document.body)}
  </>
}
