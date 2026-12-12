import { useId, useLayoutEffect, useRef } from "react"
import Icon from "./Icon"
import Button from "./ui/Button"
import type { AnnouncementView } from "./announcements"
import type { AnnouncementDismissAction } from "./desktop"
import "./announcements.css"

// Remote announcements (batch 2026-12-11b, DESIGN.md 公告弹窗 / 公告轻提示).
// One announcement at a time; App decides which one and when (see
// announcements.ts). Titles and bodies are rendered as React text children,
// never as markup, and keep their line breaks through CSS (pre-wrap).
type Props = {
  announcement: AnnouncementView | null
  tr: (text: string) => string
  onDismiss: (id: string, action: AnnouncementDismissAction) => void
}

export function AnnouncementLayer({ announcement, tr, onDismiss }: Props) {
  if (!announcement) return null
  // The key remounts per announcement so focus and entry animation start fresh.
  return announcement.level === "alert"
    ? <AnnouncementAlert key={announcement.id} announcement={announcement} tr={tr} onDismiss={onDismiss} />
    : <AnnouncementNotice key={announcement.id} announcement={announcement} tr={tr} onDismiss={onDismiss} />
}

type BodyProps = { announcement: AnnouncementView; tr: (text: string) => string; onDismiss: Props["onDismiss"] }

// 弹窗：外观沿用确认框（.delete-modal，info 图标块、标题、正文、右对齐按钮）。
// 必须点按钮关闭：点遮罩、按 Esc 都不关；初始焦点在主按钮「好」上。
function AnnouncementAlert({ announcement, tr, onDismiss }: BodyProps) {
  const titleId = useId()
  const bodyId = useId()
  const modalRef = useRef<HTMLDivElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const linkLabel = announcement.linkLabel !== null ? announcement.linkLabel || tr("了解详情") : null

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    // Same as the confirmation dialogs: the initial focus draws no ring; Tab brings it back.
    primaryRef.current?.focus({ preventScroll: true, focusVisible: false } as FocusOptions)
    // While the dialog is up focus never settles anywhere behind it, whatever
    // moved it (a Tab from the page body, a script).
    const keepFocusInside = (event: FocusEvent) => {
      const modal = modalRef.current
      if (modal && event.target instanceof Node && !modal.contains(event.target)) primaryRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener("focusin", keepFocusInside)
    return () => {
      document.removeEventListener("focusin", keepFocusInside)
      // Hand focus back only when it has nowhere else to be: another dialog
      // that opened in the meantime keeps the focus it took.
      const active = document.activeElement
      if ((!active || active === document.body) && previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  const cycleFocus = (event: React.KeyboardEvent) => {
    if (event.key !== "Tab") return
    const controls = Array.from(modalRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") || [])
    const first = controls[0]
    const last = controls[controls.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first?.focus()
    }
  }

  return (
    <div
      className="modal-layer delete-layer announcement-layer"
      // A press on the veil closes nothing; it must not pull focus off the
      // dialog either, or Esc and Tab would start from the page behind.
      onMouseDown={event => { if (event.target === event.currentTarget) event.preventDefault() }}
    >
      <div
        ref={modalRef}
        className="delete-modal announcement-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={announcement.title ? titleId : undefined}
        aria-describedby={announcement.body ? bodyId : undefined}
        onKeyDown={cycleFocus}
      >
        <div className="delete-icon">
          <Icon name="info" size={26} />
        </div>
        {announcement.title && <h3 id={titleId}>{announcement.title}</h3>}
        {announcement.body && <p id={bodyId} className="announcement-body">{announcement.body}</p>}
        <div className="delete-actions">
          {linkLabel !== null && (
            <button className="neutral-button" onClick={() => onDismiss(announcement.id, "link")}>
              {linkLabel}
            </button>
          )}
          <button ref={primaryRef} className="primary-button" onClick={() => onDismiss(announcement.id, "dismissed")}>
            {tr("好")}
          </button>
        </div>
      </div>
    </div>
  )
}

// 轻提示：导航栏固定底栏里的一条消息，和「重启并更新」那一行同族：平底、强调色
// 圆点、操作写成文字。放在更新提示和设置按钮上方，宽度随导航栏，不抢焦点、不自动
// 消失。第一行是圆点、标题和关闭；正文和「链接文案 ↗」缩进到标题下。只有标题时
// 整条就是一行，链接文案挪到标题右边。带链接时整块可点：链接按钮的 ::after 铺满
// 整块（关闭按钮压在它上面），点了打开链接并记为已读。位置由 App 决定（作为
// Sidebar 的 announcementNotice 传入）。窗口窄到导航栏放不下时（720px 以下）它浮到
// 画廊左下角，普通提示条要让到它上方，所以出现时在 --announcement-notice-height
// 里报出自己的高度。
function AnnouncementNotice({ announcement, tr, onDismiss }: BodyProps) {
  const titleId = useId()
  const bodyId = useId()
  const ref = useRef<HTMLElement>(null)
  const linkLabel = announcement.linkLabel !== null ? announcement.linkLabel || tr("了解详情") : null

  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const root = document.documentElement
    const publish = () => root.style.setProperty("--announcement-notice-height", `${Math.ceil(node.getBoundingClientRect().height)}px`)
    publish()
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(publish) : null
    observer?.observe(node)
    return () => {
      observer?.disconnect()
      root.style.removeProperty("--announcement-notice-height")
    }
  }, [])

  return (
    <aside
      ref={ref}
      className={linkLabel !== null ? "announcement-notice has-link" : "announcement-notice"}
      role="status"
      aria-live="polite"
      aria-label={announcement.title ? undefined : tr("公告")}
      aria-labelledby={announcement.title ? titleId : undefined}
      aria-describedby={announcement.body ? bodyId : undefined}
    >
      <span className="announcement-notice-dot" aria-hidden="true" />
      {announcement.title && <h3 id={titleId} className="announcement-notice-title">{announcement.title}</h3>}
      {announcement.body && <p id={bodyId} className="announcement-notice-body">{announcement.body}</p>}
      {linkLabel !== null && (
        <button className="announcement-notice-link" onClick={() => onDismiss(announcement.id, "link")}>
          {linkLabel}
          <Icon name="external" size={12} />
        </button>
      )}
      <Button
        variant="quiet"
        size="small"
        iconOnly
        className="announcement-notice-close"
        aria-label={tr("关闭")}
        title={tr("关闭")}
        onClick={() => onDismiss(announcement.id, "dismissed")}
      >
        <Icon name="close" size={12} />
      </Button>
    </aside>
  )
}
