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

/**
 * Whether the transcript follows new output after a scroll event.
 *
 * Scrolling up stops following, even by less than the threshold, so the next
 * chunk can't pull a slow trackpad scroll back down. A scroll up that leaves
 * the transcript pinned to its bottom is the browser clamping the offset after
 * the content shrank, not the reader, so it keeps following.
 *
 * Otherwise reaching the bottom starts following, and nothing else stops it. A
 * scroll the panel makes itself always moves down, but its event fires a frame
 * later, by when a streamed chunk may have grown the transcript past the
 * threshold. Reading the distance alone would then stop following though the
 * reader never scrolled.
 *
 * @param following - Whether the transcript followed before this event.
 * @param el - The scroll container, as it is when the event fires.
 * @param previousScrollTop - Its scroll offset when last measured.
 * @returns Whether it follows from now on.
 */
export function followsAfterScroll(
  following: boolean,
  el: ScrollMetrics,
  previousScrollTop: number,
): boolean {
  if (el.scrollTop < previousScrollTop && !isAtLiveEdge(el, 1)) return false;
  return following || isAtLiveEdge(el);
}
