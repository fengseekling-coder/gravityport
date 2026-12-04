/**
 * Viewer paging helpers: which neighbours to warm, and the warm-up itself.
 * Paging with the arrow keys remounts the viewer per asset, so a neighbour's
 * preview must already sit decoded in the browser by the time it is shown.
 */

type PreviewSource = { id: string; preview_url?: string; image_url?: string; mediaKind?: string }

/** Preview URLs of the assets before and after `currentId` (wrapping like the
 * viewer's own paging), without the current one, videos or duplicates. */
export function neighborPreviewSources(list: readonly PreviewSource[], currentId: string): string[] {
  const index = list.findIndex(item => item.id === currentId)
  if (index < 0 || list.length < 2) return []
  const urls: string[] = []
  for (const step of [1, -1]) {
    const item = list[(index + step + list.length) % list.length]
    if (!item || item.id === currentId || item.mediaKind === "video") continue
    const url = item.preview_url || item.image_url
    if (url && !urls.includes(url)) urls.push(url)
  }
  return urls
}

/** The images held for the current round of warming; a new round drops every
 * reference the new list does not repeat (cancelling those still loading), so
 * rapid paging never stacks requests. */
const warmed = new Map<string, HTMLImageElement>()

export function warmViewerPreviews(urls: readonly string[], inUse = ""): void {
  for (const [url, image] of warmed) {
    if (urls.includes(url)) continue
    // The picture now on screen may still be the very request this image
    // started: let it finish, only drop the reference.
    if (!image.complete && url !== inUse) image.src = ""
    warmed.delete(url)
  }
  for (const url of urls) {
    if (warmed.has(url)) continue
    const image = new Image()
    image.decoding = "async"
    image.src = url
    warmed.set(url, image)
    image.decode().catch(() => {})
  }
}

export function clearWarmedViewerPreviews(): void {
  warmViewerPreviews([])
}
