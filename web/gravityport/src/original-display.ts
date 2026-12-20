import { mediaMimeTypes } from "./media-formats.generated.js"

function mediaType(url: string): string {
  const path = url.split(/[?#]/, 1)[0]
  return mediaMimeTypes[path.slice(path.lastIndexOf(".")).toLowerCase()] || ""
}

export function isVideoUrl(url: string | null | undefined): boolean {
  return !!url && mediaType(url).startsWith("video/")
}

// image_path is normally a native path. A # or ? can be part of a folder
// or file name, including the Windows extended path prefix. Prefer the
// final suffix, then allow a relative URL with a query or fragment.
export function isVideoPath(path: string): boolean {
  if (/^(?:https?|file):\/\//i.test(path)) return isVideoUrl(path)
  const name = path.split(/[\\/]/).pop() || ""
  const ext = /\.[a-z0-9]+$/i.exec(name)?.[0]
  return ext ? !!mediaMimeTypes[ext.toLowerCase()]?.startsWith("video/") : isVideoUrl(name)
}

// Chromium cannot decode these originals. Keep the generated preview.
const previewOnly = new Set(["image/tiff", "image/heic", "image/heif"])

/** Whether the browser can render this original URL inside <img>. */
export function browserCanDisplayOriginal(url: string | null | undefined): boolean {
  return !!url && !previewOnly.has(mediaType(url))
}

/** Whether this URL must render the empty-card placeholder instead of <img>. */
export function needsImagePlaceholder(url: string | null | undefined): boolean {
  return !!url && previewOnly.has(mediaType(url))
}

/** Once the preview loads, scalable and animated originals always replace it. */
export function shouldSwapViewerOriginal(url: string, animated: boolean | undefined, originalEdge: number, previewEdge: number, deviceScale: number): boolean {
  return previewEdge > 0 && browserCanDisplayOriginal(url)
    && (animated === true || mediaType(url) === "image/svg+xml"
      || (originalEdge > previewEdge && originalEdge * deviceScale > previewEdge * 1.05))
}
