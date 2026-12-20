import { mediaMimeTypes } from "./media-formats.generated.js"

function mediaType(url: string): string {
  const path = url.split(/[?#]/, 1)[0]
  return mediaMimeTypes[path.slice(path.lastIndexOf(".")).toLowerCase()] || ""
}

export function isVideoUrl(url: string | null | undefined): boolean {
  return !!url && mediaType(url).startsWith("video/")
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
