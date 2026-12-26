/**
 * Booklet page order (saddle stitch) for the Print Layout's atlas: which two
 * atlas pages share each side of a sheet, so that the sheets, printed on both
 * sides, stacked, folded in the middle and stapled along the fold, read in
 * atlas order.
 */
import { PAPER_SIZES, resolvePageSize, type Orientation, type PaperSize } from "./print-layout";

/** The edge a booklet is stapled along: the right one for right-to-left reading. */
export type BookletBinding = "left" | "right";

/** The 0-based atlas pages on the left and right half of one side of a sheet; null is blank. */
export type BookletSide = [left: number | null, right: number | null];

/** The number of sheets a booklet takes: one for every four pages. */
export function bookletSheetCount(pageCount: number): number {
  return Math.max(0, Math.ceil(pageCount / 4));
}

/**
 * The sides of a booklet's sheets in the order to print them: front and back of
 * the outermost sheet, which holds the first two and the last two pages, then
 * of the sheet inside it, and so on. Blank pages at the end fill the last sheet.
 *
 * @param pageCount - Number of atlas pages.
 * @param binding - The edge the booklet is stapled along.
 * @returns Two sides per sheet, front first.
 */
export function bookletSides(pageCount: number, binding: BookletBinding): BookletSide[] {
  const page = (index: number) => (index < pageCount ? index : null);
  const sides: BookletSide[] = [];
  let last = bookletSheetCount(pageCount) * 4 - 1;
  for (let first = 0; first < last; first += 2, last -= 2) {
    sides.push([page(last), page(first)], [page(first + 1), page(last - 1)]);
  }
  return binding === "left" ? sides : sides.map(([left, right]) => [right, left]);
}

/** The sheet two booklet pages are printed on side by side. */
export interface BookletSheet {
  widthMm: number;
  heightMm: number;
  orientation: Orientation;
  /** The paper size this is, or null when it is none of {@link PAPER_SIZES}. */
  paper: PaperSize | null;
}

/**
 * How much wider or taller a paper size may be than two pages and still match:
 * two A5 pages are 296 mm wide, A4 is 297 mm.
 */
const PAPER_TOLERANCE_MM = 1;
const PAPER_EPSILON_MM = 1e-6;

/**
 * The sheet for a booklet: twice the page's width at the same height. If a
 * paper size is at least that large and at most {@link PAPER_TOLERANCE_MM}
 * larger in either dimension, the sheet is exactly that paper.
 *
 * @param pageWidthMm - Width of one booklet page in millimetres.
 * @param pageHeightMm - Height of one booklet page in millimetres.
 * @returns The sheet's size.
 */
export function bookletSheet(pageWidthMm: number, pageHeightMm: number): BookletSheet {
  const widthMm = pageWidthMm * 2;
  const orientation: Orientation = widthMm >= pageHeightMm ? "landscape" : "portrait";
  for (const paper of PAPER_SIZES) {
    const size = resolvePageSize({ paperSize: paper.id, orientation });
    if (
      size.unit === "mm" &&
      size.width >= widthMm - PAPER_EPSILON_MM &&
      size.width - widthMm <= PAPER_TOLERANCE_MM &&
      size.height >= pageHeightMm - PAPER_EPSILON_MM &&
      size.height - pageHeightMm <= PAPER_TOLERANCE_MM
    ) {
      return { widthMm: size.width, heightMm: size.height, orientation, paper };
    }
  }
  return { widthMm, heightMm: pageHeightMm, orientation, paper: null };
}
