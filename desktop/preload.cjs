const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  pasteImage: () => ipcRenderer.invoke("paste-image"),
  // No payload. Chromium must not perform the default copy/cut until the
  // main process has fenced older writers, including a running OS helper.
  beginClipboardWrite: () => ipcRenderer.sendSync("begin-clipboard-write"),
  writeClipboardText: (text) => ipcRenderer.invoke("write-clipboard-text", text),
  writeClipboardImage: (path) => ipcRenderer.invoke("write-clipboard-image", path),
  writeClipboardRemoteImage: (url) => ipcRenderer.invoke("write-clipboard-remote-image", url),
  writeClipboardFiles: (paths) => ipcRenderer.invoke("write-clipboard-files", paths),
  startNativeDrag: (paths) => ipcRenderer.invoke("start-native-file-drag", paths),
  // Which dropped files already live inside the library — a card dragged out
  // of the window and dropped back must not import a second copy.
  libraryFileFlags: (files) => ipcRenderer.invoke("library-file-flags", Array.from(files || [], (file) => {
    try { return webUtils.getPathForFile(file) || ""; } catch { return ""; }
  })),
  // 任务 239：右键空白处「粘贴」——主进程只回答剪贴板里有没有可导入内容，
  // 再由主进程代按一次粘贴（webContents.paste），剪贴板内容不外传。
  clipboardImportable: () => ipcRenderer.invoke("clipboard-importable"),
  pasteFromClipboard: () => ipcRenderer.invoke("paste-from-clipboard"),
  setLocale: (locale) => ipcRenderer.invoke("set-locale", locale),
  // 审查 3-6 甲（任务 318）:安装 ID 不再暴露给界面（user-profile 通道已删）。
  // 任务 311：客户端凭据不再放进网址片段。渲染层在首次请求前经这里领取一次；
  // 主进程只对「已核实服务 origin 上的主框架」回答。
  getClientToken: () => ipcRenderer.invoke("get-client-token"),
  getInstallationId: () => ipcRenderer.invoke("installation-id"),
  // 任务 116：老用户「已更名」提示——取启动早期判定结果、确认已读。
  getRenameNoticeState: () => ipcRenderer.invoke("rename-notice-state"),
  acknowledgeRenameNotice: () => ipcRenderer.invoke("acknowledge-rename-notice"),
  checkForUpdates: (notify = false) =>
    ipcRenderer.invoke("check-for-updates", notify === true),
  downloadAndInstallUpdate: () => ipcRenderer.invoke("download-and-install-update"),
  cancelUpdateDownload: () => ipcRenderer.invoke("cancel-update-download"),
  onExportResult: (callback) => {
    const listener = (_event, result) => callback(result);
    ipcRenderer.on("export-result", listener);
    return () => ipcRenderer.removeListener("export-result", listener);
  },
  // 任务 231：主进程已把校验过的更新包放进 staging，渲染层查询 + 订阅广播，
  // 侧栏常驻「重启并更新」按钮据此显示。
  getUpdateReady: () => ipcRenderer.invoke("get-update-ready"),
  onUpdateReady: (callback) =>
    ipcRenderer.on("update-ready", (_event, payload) => callback(payload)),
  // 远程公告：主进程已按版本、系统、时间窗、已读筛过；链接地址只留在主进程，
  // 界面只拿到按钮文字，点链接走 dismissAnnouncement(id, "link") 由主进程代开。
  getPendingAnnouncements: () => ipcRenderer.invoke("announcements:get-pending"),
  onAnnouncementsChanged: (callback) => {
    const listener = (_event, list) => callback(list);
    ipcRenderer.on("announcements:changed", listener);
    return () => ipcRenderer.removeListener("announcements:changed", listener);
  },
  dismissAnnouncement: (id, action) => ipcRenderer.invoke("announcements:dismiss", id, action),
  reportRendererReady: () => ipcRenderer.invoke("renderer-ready"),
  onUpdateDownloadProgress: (callback) =>
    ipcRenderer.on("update-download-progress", (_event, progress) => callback(progress)),
  openDownloadPage: () => ipcRenderer.invoke("open-download-page"),
  revealManagedExtensionFolder: () => ipcRenderer.invoke("reveal-managed-extension-folder"),
  openPinterestAuthorize: (url) => ipcRenderer.invoke("open-pinterest-authorize", url),
  openExternalLink: (url) => ipcRenderer.invoke("open-external-link", url),
  changeLibraryLocation: () => ipcRenderer.invoke("change-library-location"),
  getMcpClientConfig: () => ipcRenderer.invoke("mcp-client-config"),
  getBackgroundCaptureState: () => ipcRenderer.invoke("background-capture-state"),
  setBackgroundCapture: (enabled) => ipcRenderer.invoke("set-background-capture", enabled),
  onMenuSearch: (callback) => ipcRenderer.on("menu-search", (_event, ...args) => callback(...args)),
  // 任务 384：全选不走 role，由主进程把 ⌘A 转给网页统一处理。
  onMenuSelectAll: (callback) => ipcRenderer.on("menu-select-all", (_event, ...args) => callback(...args)),
  // 任务 96（A6）：大图页「全屏」与窗口系统全屏双向同步——渲染层写窗口全屏态、
  // 订阅主进程广播的 enter/leave-full-screen 变化。
  setWindowFullScreen: (flag) => ipcRenderer.invoke("set-window-full-screen", flag === true),
  onWindowFullScreenChange: (callback) =>
    ipcRenderer.on("window-full-screen-change", (_event, isFullScreen) => callback(isFullScreen === true)),
  // 任务 458：AI 设置页五个通道。密钥只在主进程存取（safeStorage 加密），
  // 返回值里只有 last4，原文不回渲染层。
  aiGetState: () => ipcRenderer.invoke("ai-get-state"),
  aiSaveKey: (serviceId, key) => ipcRenderer.invoke("ai-save-key", serviceId, key),
  aiDeleteKey: (serviceId) => ipcRenderer.invoke("ai-delete-key", serviceId),
  aiTestConnection: (serviceId, purpose) => ipcRenderer.invoke("ai-test-connection", serviceId, purpose),
  aiUpdateSettings: (payload) => ipcRenderer.invoke("ai-update-settings", payload),
  // 任务 463：学习后台六个通道。报价确认（quoteToken 用一次就作废）、开始 /
  // 暂停 / 继续 / 放弃 / 状态；密钥与花费只在主进程。
  aiLearningQuote: (payload) => ipcRenderer.invoke("ai-learning-quote", payload),
  aiLearningStart: (payload) => ipcRenderer.invoke("ai-learning-start", payload),
  aiLearningPause: (payload) => ipcRenderer.invoke("ai-learning-pause", payload),
  aiLearningResume: (payload) => ipcRenderer.invoke("ai-learning-resume", payload),
  aiLearningAbandon: (payload) => ipcRenderer.invoke("ai-learning-abandon", payload),
  aiLearningStatus: (payload) => ipcRenderer.invoke("ai-learning-status", payload),
});
