/**
 * When the assistant transcript follows a streaming reply: only while the
 * reader is at its bottom. Someone who scrolls up to reread an earlier turn
 * keeps their place as new text arrives below.
 */

/**
 * How far from the bottom, in CSS pixels, still counts as being at it. This
 * absorbs fractional scroll offsets on zoomed or high-DPI displays and a
 * trackpad that stops a few pixels short.
 */
export const LIVE_EDGE_THRESHOLD_PX = 32;

/** The scroll metrics of an element, as a DOM element reports them. */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/**
 * Whether a scrolled element shows its end, so new content added below should
 * be scrolled into view.
 *
 * @param el - The scroll container.
 * @param threshold - The distance from the bottom that still counts, in pixels.
 * @returns True when the element is at, or within `threshold` of, its bottom.
 */
export function isAtLiveEdge(el: ScrollMetrics, threshold = LIVE_EDGE_THRESHOLD_PX): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}
