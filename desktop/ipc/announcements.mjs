// Announcement IPC: the window asks which announcements are pending and tells
// the main process when the user closed one or chose its link. The link
// address never reaches the window; the main process looks it up by id
// (desktop/announcement-service.mjs).

export function registerAnnouncementIpc({ ipcMain, trustedRendererEvent, announcementService }) {
  ipcMain.handle("announcements:get-pending", async (event) => {
    if (!trustedRendererEvent(event)) return [];
    return announcementService.getPending();
  });

  ipcMain.handle("announcements:dismiss", async (event, id, action) => {
    if (!trustedRendererEvent(event)) return { ok: false };
    return announcementService.dismiss(id, action);
  });
}
