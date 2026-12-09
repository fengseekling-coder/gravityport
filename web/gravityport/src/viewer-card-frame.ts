/**
 * The picture the gallery card already shows for an asset, used as the first
 * frame of the viewer that replaces the grid. The card's `<img>` is decoded and
 * on screen, so `drawImage` is synchronous and needs neither cache nor network:
 * the viewer's first frame already holds this asset's own pixels.
 *
 * `captureCardFrame` only finds that image (call it while the card is still in
 * the document, during the render that swaps the grid for the viewer) and
 * allocates nothing. `drawCardFrame` copies it into the one canvas the viewer
 * shows, sized to what the stage displays in device pixels and never bigger
 * than the source, so a card that fell back to the original (no thumbnail yet,
 * a hovered animation) never costs a full-size bitmap. The viewer drops the
 * source once its real picture has taken over.
 */
export type ViewerCardFrame = { source: HTMLImageElement | null; width: number; height: number }

export function captureCardFrame(assetId: string | undefined): ViewerCardFrame | null {
  if (!assetId || typeof document === "undefined") return null
  const cards = document.querySelectorAll<HTMLElement>(".asset-card[data-asset-id]")
  for (const card of cards) {
    if (card.dataset.assetId !== assetId) continue
    for (const image of card.querySelectorAll<HTMLImageElement>("img")) {
      if (!image.complete || image.naturalWidth < 2 || image.naturalHeight < 2) continue
      // A context that cannot be had means no usable frame: nothing is registered.
      if (!document.createElement("canvas").getContext("2d")) return null
      return { source: image, width: image.naturalWidth, height: image.naturalHeight }
    }
  }
  return null
}

/** The bitmap size for a stage that shows the frame at `displayWidth` x `displayHeight` CSS pixels. */
export function cardFrameBitmapSize(frame: { width: number; height: number }, displayWidth: number, displayHeight: number, pixelRatio: number): { width: number; height: number } {
  const ratio = Math.max(1, pixelRatio || 1)
  const fit = Math.min(1, (displayWidth * ratio) / frame.width, (displayHeight * ratio) / frame.height)
  return { width: Math.max(1, Math.floor(frame.width * fit)), height: Math.max(1, Math.floor(frame.height * fit)) }
}

/** Draws the card picture into `canvas` at the capped size. False: nothing was drawn. */
export function drawCardFrame(canvas: HTMLCanvasElement, frame: ViewerCardFrame, displayWidth: number, displayHeight: number, pixelRatio: number): boolean {
  const source = frame.source
  if (!source || !(displayWidth > 0) || !(displayHeight > 0)) return false
  const size = cardFrameBitmapSize(frame, displayWidth, displayHeight, pixelRatio)
  if (canvas.width !== size.width || canvas.height !== size.height) {
    canvas.width = size.width
    canvas.height = size.height
  }
  const context = canvas.getContext("2d")
  if (!context) return false
  try {
    context.clearRect(0, 0, size.width, size.height)
    context.drawImage(source, 0, 0, size.width, size.height)
  } catch {
    return false
  }
  return true
}
