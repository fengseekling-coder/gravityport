/**
 * Context menu builder — pure logic, no React or DOM dependencies.
 *
 * buildContextMenu(ctx) returns the menu entries for one scenario; App.tsx
 * renders them and dispatches actions by entry id. Labels are the Chinese
 * source strings the UI passes through tr(); the multi-selection heading keeps
 * its {count} placeholder so the UI can fill() it. Group entries carry the
 * group color in `color` for the dot the UI renders.
 */

export type MenuEntry =
  | { kind: "item"; id: string; label: string; enLabel?: string; icon?: string; danger?: boolean; disabled?: boolean; shortcut?: string; submenu?: MenuEntry[]; color?: string; raw?: boolean }
  | { kind: "separator" }
  | { kind: "heading"; label: string }

export type MenuContext = {
  target: "asset" | "stack" | "stack-blank" | "gallery-blank"
  inViewer: boolean
  scope: "all" | "trash"
  selectionCount: number
  selectionHasStacks: boolean
  anyGrouped: boolean
  favorite: boolean
  insideStackId: string | null
  cutActive: boolean
  groups: { name: string; color?: string }[]
  pageTotal: number
  isMac: boolean
  /** Assets currently in the trash; 清空回收站 greys out at zero. */
  trashCount: number
  /** The desktop bridge can put several files on the system clipboard; the
   * multi-file 复制图片 entries only appear when it can. */
  canCopyFiles: boolean
  /** Task 239: the main process reports importable clipboard content (image
   * data or files); the blank-area 粘贴 then offers paste-import. A pending
   * cut keeps the menu on the cut-moving paste instead. */
  clipboardImportable: boolean
  /** Task 304: the 待整理 view (also inside a stack opened from it). Only there
   * do the card menus offer 标为已整理. */
  unorganizedView: boolean
  /** Task 421 gate: with the version canvas switched on, a single asset card
   * offers 查看版本树 to open the canvas directly. */
  versionCanvas?: boolean
  /** Task 459: sidebar learning libraries for the 加入学习库 submenus; absent
   * (entry off) means the learning-library entries never render. */
  learningLibraries?: { id: string; name: string }[]
  /** Task 459: the gallery is inside a learning-library view, so asset menus
   * also offer 移出学习库. */
  learningLibraryView?: boolean
}

/** Drop empty sections and join the rest with one separator each, so the
 * result never opens, ends, or repeats with a separator. */
function buildSectionedMenu(sections: (MenuEntry[] | null | undefined)[]): MenuEntry[] {
  const items: MenuEntry[] = []
  for (const section of sections) {
    if (!Array.isArray(section) || section.length === 0) continue
    if (items.length) items.push({ kind: "separator" })
    items.push(...section)
  }
  return items
}

const groupSubmenu = (prefix: string, groups: MenuContext["groups"]): MenuEntry[] => {
  const entries: MenuEntry[] = [
    { kind: "item", id: `${prefix}:create`, label: "用所选素材新建分组…" },
  ]
  if (groups.length) {
    entries.push({ kind: "separator" })
    // 任务 359 返工 1（MENU-03b）：label 是用户自己起的分组名，不是界面文案。
    // raw: true 让 translateMenuEntries 原样保留——不翻译（英文界面下叫
    // 「收藏」的分组不能变成 Favorites）、不填 {count} 占位。
    entries.push(...groups.map(group => ({
      kind: "item" as const,
      id: `${prefix}:${group.name}`,
      label: group.name,
      color: group.color,
      raw: true,
    })))
  }
  return entries
}

// Task 459: 加入学习库 submenu — every library first (label is the user's own
// name, never translated), then 新建学习库… which creates one and adds the
// selection to it. With no libraries the submenu is just the create entry.
const learningLibrarySubmenu = (prefix: string, libraries: MenuContext["learningLibraries"]): MenuEntry[] => {
  const entries: MenuEntry[] = [...(libraries || []).map(library => ({
    kind: "item" as const,
    id: `${prefix}:${library.id}`,
    label: library.name,
    raw: true,
  }))]
  if (libraries?.length) entries.push({ kind: "separator" })
  entries.push({ kind: "item", id: `${prefix}:create`, label: "新建学习库…" })
  return entries
}

const commandShortcut = (ctx: MenuContext, key: string) => (ctx.isMac ? "⌘" : "Ctrl+") + key

const selectAllEntry = (ctx: MenuContext): MenuEntry => ({
  kind: "item",
  id: "select-all",
  label: "全选",
  icon: "grid",
  shortcut: commandShortcut(ctx, "A"),
  disabled: ctx.pageTotal === 0,
})

export function buildContextMenu(ctx: MenuContext): MenuEntry[] {
  // Trash scope has its own menu: restore/permanent-delete on cards,
  // select-all/empty-trash on blank ground. Stack surfaces stay inert there.
  if (ctx.scope === "trash") {
    if (ctx.target === "stack" || ctx.target === "stack-blank") return []
    if (ctx.target === "gallery-blank") {
      return buildSectionedMenu([
        [selectAllEntry(ctx)],
        [
          { kind: "item", id: "empty-trash", label: "清空回收站", icon: "trash", danger: true, disabled: ctx.trashCount === 0 },
        ],
      ])
    }
    const isMultiple = ctx.selectionCount > 1
    const headingSection: MenuEntry[] | null = isMultiple
      ? [{ kind: "heading", label: "已选择 {count} 项" }]
      : null
    return buildSectionedMenu([
      headingSection,
      [
        ...(isMultiple || ctx.inViewer ? [] : [{ kind: "item" as const, id: "open-viewer", label: "在查看器中打开", icon: "external" }]),
        { kind: "item" as const, id: "copy-path", label: "复制路径", enLabel: isMultiple ? "Copy paths" : undefined, icon: "link" },
      ],
      [
        { kind: "item" as const, id: "restore-selection", label: isMultiple ? "恢复 {count} 个素材" : "恢复", icon: "inbox" },
      ],
      [
        { kind: "item" as const, id: "permanent-delete", label: isMultiple ? "永久删除 {count} 个素材" : "永久删除", icon: "trash", danger: true },
      ],
    ])
  }

  switch (ctx.target) {
    case "asset":
      return buildAssetMenu(ctx)
    case "stack":
      return buildStackMenu(ctx)
    case "stack-blank":
      return buildStackBlankMenu(ctx)
    case "gallery-blank":
      return buildGalleryBlankMenu(ctx)
    default:
      return []
  }
}

function buildAssetMenu(ctx: MenuContext): MenuEntry[] {
  const isMultiple = ctx.selectionCount > 1
  const hasStacks = ctx.selectionHasStacks

  const headingSection: MenuEntry[] | null = isMultiple
    ? [{ kind: "heading", label: "已选择 {count} 项" }]
    : null

  // 任务 389（中13 后半）：单选普通卡多一项「在访达中显示 / 在文件资源管理
  // 器中显示」。openSection 只在单选时存在，且 buildAssetMenu 只被
  // target === "asset" 调用（堆叠卡走 buildStackMenu，回收站走专属菜单），
  // 所以这里天然不会出现在多选、堆叠卡和回收站里。
  const openSection = isMultiple ? null : [
    ...(ctx.inViewer ? [] : [{ kind: "item" as const, id: "open-viewer", label: "在查看器中打开", icon: "external" }]),
    ...(ctx.versionCanvas ? [{ kind: "item" as const, id: "open-version-canvas", label: "查看版本树", icon: "tree" }] : []),
    { kind: "item" as const, id: "show-in-library", label: "在素材库中显示", icon: "folder" },
    { kind: "item" as const, id: "reveal-in-folder", label: ctx.isMac ? "在访达中显示" : "在文件资源管理器中显示", icon: "folder" },
  ]

  // Multi-selection copies files and paths (stack cards expand to their
  // members); the prompt copy stays single-only.
  const copySection = isMultiple
    ? [
        ...(ctx.canCopyFiles ? [{ kind: "item" as const, id: "copy-image", label: "复制文件", enLabel: "Copy files", icon: "image", shortcut: commandShortcut(ctx, "C") }] : []),
        { kind: "item" as const, id: "cut", label: "剪切", icon: "scissors", shortcut: commandShortcut(ctx, "X"), disabled: hasStacks },
        { kind: "item" as const, id: "copy-path", label: "复制路径", enLabel: "Copy paths", icon: "link" },
      ]
    : [
        // UI 审查 11-16（用户定）：有文件剪贴板时叫「复制文件」，单张也复制成文件
        // （同多选和 ⌘C）；浏览器里没有文件剪贴板，仍复制图片画面、叫「复制图片」。
        { kind: "item" as const, id: "copy-image", label: ctx.canCopyFiles ? "复制文件" : "复制图片", icon: "image", shortcut: ctx.canCopyFiles ? commandShortcut(ctx, "C") : undefined },
        { kind: "item" as const, id: "cut", label: "剪切", icon: "scissors", shortcut: commandShortcut(ctx, "X") },
        { kind: "item" as const, id: "copy-prompt", label: "复制提示词", icon: "copy" },
        { kind: "item" as const, id: "copy-path", label: "复制路径", icon: "link" },
      ]

  const organizeSection: MenuEntry[] = [
    { kind: "item", id: "toggle-favorite", label: ctx.favorite ? "取消收藏" : "收藏", icon: "heart" },
    { kind: "item", id: "add-to-group", label: "移到分组", icon: "plus", submenu: groupSubmenu("add-to-group", ctx.groups) },
    { kind: "item", id: "remove-from-group", label: "移出分组", icon: "folder", disabled: !ctx.anyGrouped },
    // 任务 459：学习库视图里先给「移出学习库」，之后是「加入学习库」；开关关着
    // （learningLibraries 没传）两项都不出现。
    ...(ctx.learningLibraries && ctx.learningLibraryView ? [{ kind: "item" as const, id: "remove-from-learning-library", label: "移出学习库" }] : []),
    ...(ctx.learningLibraries ? [{ kind: "item" as const, id: "add-to-learning-library", label: "加入学习库", submenu: learningLibrarySubmenu("add-to-learning-library", ctx.learningLibraries) }] : []),
    ...(ctx.unorganizedView ? [{ kind: "item" as const, id: "mark-sorted", label: "标为已整理", icon: "check" }] : []),
  ]

  // A selection containing stack nodes exports nothing (old grammar): the
  // whole section disappears instead of greying out. 任务 359：多选时导出仍只
  // 处理焦点那一张，这一项整个不显示；单选时按 Apple 惯例写「导出…」。
  const exportSection = hasStacks || isMultiple ? null : [
    { kind: "item" as const, id: "export", label: "导出…", icon: "external" },
  ]

  // Stack section only when it applies: inside a stack → move out (single and
  // multi); root gallery multi → stack the selection; a selection with stack
  // nodes supports neither.
  let stackSection: MenuEntry[] | null = null
  if (ctx.insideStackId) {
    stackSection = [{ kind: "item" as const, id: "remove-from-stack", label: "移出堆叠", icon: "layers" }]
  } else if (isMultiple && !hasStacks) {
    stackSection = [{ kind: "item" as const, id: "stack-selected", label: "堆叠所选", icon: "layers" }]
  }

  const dangerSection = [
    { kind: "item" as const, id: "move-to-trash", label: "移到回收站", icon: "trash", shortcut: "Delete", danger: true },
  ]

  return buildSectionedMenu([
    headingSection,
    openSection,
    copySection,
    organizeSection,
    exportSection,
    stackSection,
    dangerSection,
  ])
}

function buildStackMenu(ctx: MenuContext): MenuEntry[] {
  const pasteSection: MenuEntry[] = ctx.cutActive
    ? [{ kind: "item" as const, id: "paste-into-stack", label: "粘贴到此堆叠", icon: "copy" }]
    : []

  return buildSectionedMenu([
    pasteSection,
    [
      { kind: "item" as const, id: "open-stack", label: "打开堆叠", icon: "layers" },
    ],
    [
      ...(ctx.canCopyFiles ? [{ kind: "item" as const, id: "stack-copy-images", label: "复制全部文件", icon: "image", shortcut: commandShortcut(ctx, "C") }] : []),
      { kind: "item" as const, id: "stack-copy-paths", label: "复制全部路径", icon: "link" },
    ],
    [
      { kind: "item" as const, id: "stack-add-to-group", label: "移到分组", icon: "plus", submenu: groupSubmenu("stack-add-to-group", ctx.groups) },
      { kind: "item" as const, id: "stack-remove-from-group", label: "移出分组", icon: "folder" },
      ...(ctx.learningLibraries ? [{ kind: "item" as const, id: "stack-add-to-learning-library", label: "加入学习库", submenu: learningLibrarySubmenu("stack-add-to-learning-library", ctx.learningLibraries) }] : []),
      ...(ctx.unorganizedView ? [{ kind: "item" as const, id: "stack-mark-sorted", label: "标为已整理", icon: "check" }] : []),
    ],
    [
      { kind: "item" as const, id: "rename-stack", label: "重命名堆叠…" },
      { kind: "item" as const, id: "dissolve-stack", label: "解散堆叠" },
    ],
    [
      { kind: "item" as const, id: "stack-move-to-trash", label: "移到回收站", icon: "trash", shortcut: "Delete", danger: true },
    ],
  ])
}

/** Blank-area 粘贴: a pending cut moves the cut assets ("paste"); without one,
 * importable clipboard content offers paste-to-import ("paste-import"), which
 * asks the main process for one webContents.paste() and lands in the shared
 * paste listener. */
function blankPasteSection(ctx: MenuContext): MenuEntry[] {
  if (!ctx.cutActive && !ctx.clipboardImportable) return []
  return [{ kind: "item", id: ctx.cutActive ? "paste" : "paste-import", label: "粘贴", icon: "copy", shortcut: commandShortcut(ctx, "V") }]
}

function buildStackBlankMenu(ctx: MenuContext): MenuEntry[] {
  const pasteSection: MenuEntry[] = blankPasteSection(ctx)

  return buildSectionedMenu([
    [{ kind: "item" as const, id: "back-to-library", label: "返回素材库", icon: "left" }],
    pasteSection,
    [
      { kind: "item" as const, id: "rename-stack", label: "重命名堆叠…" },
      { kind: "item" as const, id: "dissolve-stack", label: "解散堆叠" },
    ],
    [
      selectAllEntry(ctx),
      { kind: "item" as const, id: "refresh", label: "刷新" },
    ],
  ])
}

function buildGalleryBlankMenu(ctx: MenuContext): MenuEntry[] {
  const pasteSection: MenuEntry[] = blankPasteSection(ctx)

  return buildSectionedMenu([
    [
      ...pasteSection,
      { kind: "item" as const, id: "create-group", label: "新建分组", icon: "plus" },
    ],
    [
      selectAllEntry(ctx),
      { kind: "item" as const, id: "refresh-library", label: "刷新素材库" },
    ],
  ])
}

/** Sidebar group colors offered by the group menu, in display order. */
export const GROUP_COLORS: { color: string; label: string }[] = [
  { color: "#E06C75", label: "红色" },
  { color: "#D19A66", label: "橙色" },
  { color: "#98C379", label: "绿色" },
  { color: "#61AFEF", label: "蓝色" },
  { color: "#C678DD", label: "紫色" },
  { color: "#56B6C2", label: "青色" },
]

export type GroupMenuContext = {
  /** Position of this group in the sidebar's 我的分组 list. */
  index: number
  groupCount: number
  exporting: boolean
  /** Task 459: sidebar learning libraries for 全部加入学习库; absent (entry
   * off) keeps the group menu exactly as it was. */
  learningLibraries?: { id: string; name: string }[]
}

/** Right-click menu for a group under 我的分组 in the sidebar. No heading:
 * the highlighted sidebar row already names the group. */
export function buildGroupMenu(ctx: GroupMenuContext): MenuEntry[] {
  return buildSectionedMenu([
    [{ kind: "item", id: "group-rename", label: "重命名分组…" }],
    [
      { kind: "item", id: "group-move-up", label: "上移分组", disabled: ctx.index <= 0 },
      { kind: "item", id: "group-move-down", label: "下移分组", disabled: ctx.index < 0 || ctx.index >= ctx.groupCount - 1 },
      {
        kind: "item",
        id: "group-color",
        label: "分组颜色",
        submenu: GROUP_COLORS.map(entry => ({ kind: "item" as const, id: `group-color:${entry.color}`, label: entry.label, color: entry.color })),
      },
    ],
    [
      { kind: "item", id: "group-stats", label: "分组统计" },
      { kind: "item", id: "group-export", label: "导出分组…", disabled: ctx.exporting },
      ...(ctx.learningLibraries ? [{ kind: "item" as const, id: "group-add-to-learning-library", label: "全部加入学习库", submenu: learningLibrarySubmenu("group-add-to-learning-library", ctx.learningLibraries) }] : []),
      ...(ctx.groupCount > 1 ? [{ kind: "item" as const, id: "group-merge", label: "合并分组…" }] : []),
    ],
    [{ kind: "item", id: "group-delete", label: "删除分组", icon: "trash", danger: true }],
  ])
}

/** Task 459: right-click menu for a learning-library row under 学习库 in the
 * sidebar. No heading: the highlighted sidebar row already names it. */
export function buildLearningLibraryMenu(): MenuEntry[] {
  return buildSectionedMenu([
    [{ kind: "item", id: "learning-library-rename", label: "重命名学习库…" }],
    [{ kind: "item", id: "learning-library-delete", label: "删除学习库", icon: "trash", danger: true }],
  ])
}

export type PinterestPinMenuContext = {
  /** Right-clicked inside the big-image viewer: 在查看器中打开 is moot there. */
  inViewer: boolean
  /** The Pin links to a source page (pin.link). */
  hasLink: boolean
  /** An image Pin and a desktop bridge that can put it on the clipboard. */
  canCopyImage: boolean
}

/** Right-click menu for a Pinterest Pin card or the Pin open in the viewer.
 * Pinterest's API terms forbid storing anything fetched through it but allow
 * handing it to the account owner (2026-11-28): 复制图片 puts the image on the
 * clipboard and stores nothing; there is no save, export or add-to-library. */
export function buildPinterestPinMenu(ctx: PinterestPinMenuContext): MenuEntry[] {
  return buildSectionedMenu([
    [
      ...(ctx.inViewer ? [] : [{ kind: "item" as const, id: "pinterest-open-viewer", label: "在查看器中打开", icon: "external" }]),
      { kind: "item" as const, id: "pinterest-open-pin", label: "在 Pinterest 打开", icon: "external" },
      ...(ctx.hasLink ? [{ kind: "item" as const, id: "pinterest-open-link", label: "打开来源网页", icon: "external" }] : []),
    ],
    [
      ...(ctx.canCopyImage ? [{ kind: "item" as const, id: "pinterest-copy-image", label: "复制图片", icon: "image" }] : []),
      { kind: "item" as const, id: "pinterest-copy-pin-link", label: "复制 Pin 链接", icon: "link" },
    ],
  ])
}
