/**
 * Pinterest masonry layout — pure functions, no React and no DOM.
 *
 * Pins are distributed shortest-column-first so appending a page never moves
 * an already-placed Pin: each placement depends only on the placements before
 * it. CSS `columns` is deliberately avoided because it reflows every column
 * when the next page lands.
 */

import type { PinterestBoard, PinterestPin } from "./pinterest-api.js";

/**
 * The shape a Pin card is drawn at: the thumbnail's size, else the video's
 * (a video cover Pinterest sent without dimensions), else unknown (null).
 */
export function pinCardDimensions(pin: PinterestPin): { width: number; height: number } | null {
  for (const dims of [pin.thumbnail, pin.video]) {
    if (dims && dims.width > 0 && dims.height > 0) return { width: dims.width, height: dims.height };
  }
  return null;
}

/** Height/width ratio used for column balance; 1:1 when dimensions are missing. */
export function pinAspectRatio(pin: PinterestPin): number {
  const dims = pinCardDimensions(pin);
  return dims ? dims.height / dims.width : 1;
}

/** The grid and the layout must agree about which cards get a caption. */
export function pinImageCount(pin: PinterestPin): number {
  const count = pin.image_count ?? 0;
  return pin.media_type === "multiple_images" && count > 1 ? count : 0;
}

// Match .pinterest-pin-column (--space-2) and the count's margin + line
// height (--space-1 + --space-4). Only the picture scales with column width.
const pinGap = 8;
const captionHeight = 4 + 16;

/**
 * Distribute pins into columns shortest-column-first; ties go to the lower
 * column index. columnCount of 0, negative, or non-finite values means 1.
 * Use an estimated width until the grid measures its first column.
 */
export function layoutPinColumns(pins: PinterestPin[], columnCount: number, columnWidth = 300): PinterestPin[][] {
  const count =
    typeof columnCount === "number" && Number.isFinite(columnCount) && columnCount >= 1
      ? Math.floor(columnCount)
      : 1;
  const columns: PinterestPin[][] = Array.from({ length: count }, () => []);
  const heights = new Array<number>(count).fill(0);

  for (const pin of pins) {
    let shortest = 0;
    for (let i = 1; i < count; i++) {
      if (heights[i] < heights[shortest]) shortest = i;
    }
    columns[shortest].push(pin);
    heights[shortest] += pinAspectRatio(pin) * columnWidth + pinGap + (pinImageCount(pin) ? captionHeight : 0);
  }

  return columns;
}

/**
 * Boards worth listing: Pinterest's own empty boards (no Pins and no cover)
 * are hidden. Filtering happens on what the pager has loaded, so paging by
 * bookmark is never affected.
 */
export function visiblePinterestBoards(boards: readonly PinterestBoard[]): PinterestBoard[] {
  return boards.filter((board) => board.pin_count !== 0 || Boolean(board.cover_url));
}
