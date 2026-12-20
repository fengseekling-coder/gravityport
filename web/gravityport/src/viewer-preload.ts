/**
 * Viewer paging helpers: which neighbours to warm, and the warm-up itself.
 * Paging with the arrow keys remounts the viewer per asset, so a neighbour's
 * preview must already sit decoded in the browser by the time it is shown.
 */

type PreviewSource = { id: string; preview_url?: string; image_url?: string; mediaKind?: string; thumbnail_url?: string; thumbnail_ready?: boolean }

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

/** One picture to warm: the same candidates and size hint a gallery card uses,
 * so the browser resolves the very file the card already loaded. */
export type ViewerWarmItem = { src: string; srcSet?: string; sizes?: string }

/** The pictures within `reach` steps either side of `currentId` that the gallery
 * card of each already shows (`describe` gives that card's src/srcSet/sizes):
 * the soft underlay a flip shows while the sharp preview loads, so a run of
 * quick flips still lands on a decoded picture. Nearest first; videos, assets
 * `describe` rejects and duplicates are skipped. */
export function neighborThumbSources<T extends PreviewSource>(
  list: readonly T[], currentId: string, describe: (item: T, index: number) => ViewerWarmItem | null, reach = 2,
): ViewerWarmItem[] {
  const index = list.findIndex(item => item.id === currentId)
  if (index < 0 || list.length < 2) return []
  const found: ViewerWarmItem[] = []
  for (let distance = 1; distance <= reach; distance += 1) {
    for (const step of [distance, -distance]) {
      const at = ((index + step) % list.length + list.length) % list.length
      const item = list[at]
      if (!item || item.id === currentId || item.mediaKind === "video") continue
      const described = describe(item, at)
      if (!described || found.some(entry => entry.src === described.src && entry.sizes === described.sizes)) continue
      found.push(described)
    }
  }
  return found
}

/** The images held for the current round of warming; a new round drops every
 * reference the new list does not repeat (cancelling those still loading), so
 * rapid paging never stacks requests. */
const warmed = new Map<string, HTMLImageElement>()
const warmKey = (item: ViewerWarmItem) => `${item.src}|${item.srcSet ?? ""}|${item.sizes ?? ""}`

export function warmViewerPreviews(items: readonly (string | ViewerWarmItem)[], inUse = ""): void {
  const wanted = items.map(item => typeof item === "string" ? { src: item } : item)
  const keys = new Set(wanted.map(warmKey))
  for (const [key, image] of warmed) {
    if (keys.has(key)) continue
    // The picture now on screen may still be the very request this image
    // started: let it finish, only drop the reference.
    const onScreen = inUse && (image.currentSrc === inUse || key.startsWith(`${inUse}|`))
    if (!image.complete && !onScreen) {
      // The candidates go first, so no source is left for the browser to pick when the address is cleared.
      image.removeAttribute("srcset")
      image.removeAttribute("sizes")
      image.src = ""
    }
    warmed.delete(key)
  }
  for (const item of wanted) {
    const key = warmKey(item)
    if (warmed.has(key)) continue
    const image = new Image()
    image.decoding = "async"
    if (item.sizes) image.sizes = item.sizes
    if (item.srcSet) image.srcset = item.srcSet
    image.src = item.src
    warmed.set(key, image)
    image.decode().catch(() => {})
  }
}

export function clearWarmedViewerPreviews(): void {
  warmViewerPreviews([])
}
