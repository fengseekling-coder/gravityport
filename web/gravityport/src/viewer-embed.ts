/**
 * Geometry of an official player embedded in the viewer (Pinterest's embed.html).
 *
 * The page lays itself out for the frame's width: the video fills that width at
 * its own aspect, up to EMBED_MAX_WIDTH, and a caption of a fixed height (title
 * and publisher) follows below it. The frame is therefore never laid out wider
 * than the page can fill; a bigger box enlarges the whole card instead.
 */
export const EMBED_MAX_WIDTH = 600
/** Height of the caption below the video. It is Pinterest's attribution and always shown whole. */
export const EMBED_CAPTION_HEIGHT = 98
/** The card's own corner radius; the cover underneath takes it so no corner shows behind the card. */
export const EMBED_CORNER_RADIUS = 32
/** The card keeps a see-through hairline around the video; the cover is clipped past it. */
export const EMBED_EDGE = 2

export type EmbedLayout = {
  /** The frame's own layout size, before `zoom`. */
  width: number
  height: number
  zoom: number
  /** Height the caption adds below the media box, as shown. */
  caption: number
}

export function embedLayout(boxWidth: number, boxHeight: number): EmbedLayout {
  const width = Math.min(EMBED_MAX_WIDTH, Math.max(1, boxWidth))
  const zoom = Math.max(1, boxWidth) / width
  return { width, height: boxHeight / zoom + EMBED_CAPTION_HEIGHT, zoom, caption: EMBED_CAPTION_HEIGHT * zoom }
}

/** The media scale at which the media and the caption below it fit the space together (never above 1). */
export function embedFitScale(mediaWidth: number, mediaHeight: number, availableWidth: number, availableHeight: number): number {
  let byHeight = (availableHeight - EMBED_CAPTION_HEIGHT) / mediaHeight
  // Beyond the page's widest layout the caption grows with the media.
  if (byHeight * mediaWidth > EMBED_MAX_WIDTH) byHeight = availableHeight / (mediaHeight + EMBED_CAPTION_HEIGHT * mediaWidth / EMBED_MAX_WIDTH)
  return Math.max(.01, Math.min(availableWidth / mediaWidth, byHeight, 1))
}
