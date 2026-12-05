/**
 * The picture the gallery card already shows for an asset, copied the moment
 * the viewer is about to replace the grid. The card's `<img>` is decoded and on
 * screen, so `drawImage` is synchronous and needs neither cache nor network:
 * the viewer's first frame already holds this asset's own pixels.
 *
 * Call it while the card is still in the document (during the render that
 * swaps the grid for the viewer). It returns null when there is no loaded
 * card picture for that asset (not opened from a card, not scrolled in yet).
 */
export type ViewerCardFrame = { canvas: HTMLCanvasElement; width: number; height: number }

export function captureCardFrame(assetId: string | undefined): ViewerCardFrame | null {
  if (!assetId || typeof document === "undefined") return null
  const cards = document.querySelectorAll<HTMLElement>(".asset-card[data-asset-id]")
  for (const card of cards) {
    if (card.dataset.assetId !== assetId) continue
    for (const image of card.querySelectorAll<HTMLImageElement>("img")) {
      if (!image.complete || image.naturalWidth < 2 || image.naturalHeight < 2) continue
      const canvas = document.createElement("canvas")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext("2d")
      if (!context) return null
      try {
        context.drawImage(image, 0, 0)
      } catch {
        return null
      }
      return { canvas, width: canvas.width, height: canvas.height }
    }
  }
  return null
}
