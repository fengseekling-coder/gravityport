// Let Chromium keep the save dialog and stream the original file. Only report
// the final result of this window's exports, never its URLs or save paths.
export function observeExportDownloads(contents, getServiceOrigin) {
  const { session } = contents;
  const onDownload = (_event, item, source) => {
    if (source !== contents) return;
    const origin = getServiceOrigin();
    const href = item.getURL();
    if (!origin || !URL.canParse(href)) return;
    const url = new URL(href);
    if (url.origin !== origin) return;
    const group = url.protocol === "blob:" && item.getMimeType() === "application/json";
    if (!group && !/^\/library\/[^/]+\/images\/[^/]+$/.test(url.pathname)) return;

    item.once("done", (_event, state) => {
      if (state === "cancelled" || contents.isDestroyed() || origin !== getServiceOrigin()) return;
      contents.send("export-result", state === "completed" ? (group ? "group" : "asset") : "failed");
    });
  };
  session.on("will-download", onDownload);
  contents.once("destroyed", () => session.removeListener("will-download", onDownload));
}
