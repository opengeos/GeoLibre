/**
 * Split text into user-perceived characters, so a length cap never cuts a ZWJ
 * emoji sequence, a flag, or a base letter from its combining marks. Falls back
 * to code points (which still keeps surrogate pairs whole) without Segmenter.
 *
 * @param text - The text to split.
 * @returns The grapheme clusters of `text`, in order.
 */
export function graphemes(text: string): string[] {
  if (typeof Intl.Segmenter !== "function") return Array.from(text);
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(segmenter.segment(text), (part) => part.segment);
}
