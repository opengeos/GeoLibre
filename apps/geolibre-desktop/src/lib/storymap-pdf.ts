/**
 * Build a multi-page PDF handout from selected story-map chapters (GH #830).
 *
 * Each chapter renders on its own page as: the document title (running header),
 * the chapter title, the captured map view (with the chapter's own photo beside
 * it when the chapter has one), the chapter description, and a running footer
 * with the user's footer text and a page number. The images are supplied by the
 * caller (the map via {@link ./print-layout-export.captureMapImage}, the photo
 * loaded from the chapter image URL) as canvases or data URLs, so this builder
 * stays free of MapLibre and the DOM and can be unit tested with data-URL
 * images. Text is the one exception: a line that jsPDF's built-in Helvetica has
 * no letters for (Cyrillic, Chinese, Arabic, ...) is drawn by the browser on a
 * canvas, as the print layout does with all of its text.
 */
import { jsPDF } from "jspdf";
import { graphemes } from "./graphemes";
import { pageMm, resolvePageSize, type Orientation, type PaperSizeId } from "./print-layout";
import { htmlToPlainText, singleLine } from "./storymap-text";

export { htmlToPlainText, singleLine } from "./storymap-text";

/** An image to embed: a canvas (app) or a PNG/JPEG data URL (tests), plus its
 * natural pixel dimensions so the aspect ratio can be preserved. */
export interface HandoutImage {
  data: HTMLCanvasElement | string;
  width: number;
  height: number;
}

/**
 * A clickable pin drawn over a chapter's map image (#1839).
 *
 * The pin's tip sits at the centre of the drawn map image, which is the chapter
 * camera's centre coordinate, and the pin carries a PDF link annotation so a
 * reader viewing the handout on screen can open that location in an external
 * map. The URL is built by the caller, so this module stays free of any
 * particular mapping service.
 */
export interface HandoutMarker {
  /** Link opened when the pin is clicked (a Google Maps place URL today). */
  url: string;
  /** Pin fill colour as CSS hex, e.g. the story's `markerColor`. */
  color: string;
}

/** A single captured chapter to place on one handout page. */
export interface HandoutChapter {
  /** Chapter title, drawn above the images. */
  title: string;
  /** Optional chapter description; HTML is reduced to plain text. */
  description?: string;
  /** The captured map view for this chapter. */
  map: HandoutImage;
  /** The chapter's own photo, when it has one and it loaded successfully. */
  photo?: HandoutImage;
  /** Clickable location pin to draw over the map image, when enabled (#1839). */
  marker?: HandoutMarker;
  /**
   * Draw the map image edge-to-edge as a clean full-page screen with no title,
   * description, or running header/footer. Used for the start/closing slide
   * pages (a solid color or a global/preview map view) (#998).
   */
  fullBleed?: boolean;
}

/** Page setup and running text for the handout. */
export interface HandoutOptions {
  paperSize: PaperSizeId;
  orientation: Orientation;
  /** Document title drawn at the top of every page (omitted when empty). */
  title: string;
  /** Subtitle drawn under the title on every page (omitted when empty). */
  subtitle: string;
  /** Byline drawn at the left of the footer on every page (omitted when empty). */
  byline: string;
  /** Footer text drawn at the bottom of every page (omitted when empty). */
  footer: string;
}

const MARGIN_MM = 12;
/** Width reserved at each edge for the right-aligned page number in the footer,
 * so the centered footer text never collides with it. */
const PAGE_NUM_SLOT_MM = 24;
/** Points to millimetres (1 pt = 1/72 in). */
const PT_TO_MM = 25.4 / 72;
/** Overall height of a location pin, from its tip to the top of its head. */
const PIN_HEIGHT_MM = 8;
/** Radius of the pin's round head. */
const PIN_HEAD_RADIUS_MM = 2.5;
/**
 * Width of the white outline drawn around the pin, so the marker stays legible
 * over dark or busy imagery. It is a constant outset in every direction (a
 * uniform scale would push the head off the tip and read as a white blob above
 * the pin rather than as an outline around it), so the white shows as an even
 * ring however large the pin is.
 */
const PIN_OUTLINE_MM = 0.4;
/** Extra hit area around the pin for the PDF link annotation, per side. */
const PIN_LINK_PADDING_MM = 1;
/** Fallback pin colour (MapLibre's default marker blue) for an unparseable one. */
const DEFAULT_PIN_RGB: [number, number, number] = [0x3f, 0xb1, 0xce];
/** Line spacing multiplier applied to a font's point size. */
const LINE_SPACING = 1.15;

/** Convert a font point size to its rendered line height in millimetres. */
function lineHeightMm(fontSizePt: number): number {
  return fontSizePt * PT_TO_MM * LINE_SPACING;
}

/**
 * A letter outside Windows-1252, the only ones Helvetica has. jsPDF prints a line
 * that holds one as wrong letters from start to end.
 */
const NOT_HELVETICA = /(?![ŒœŠšŸŽžƒˆ˜–—‘’‚“”„†‡•…‰‹›€™])[\u0100-\uffff]/;
/** Text whose first letter is Hebrew or Arabic, so it runs from right to left. */
const RTL_TEXT = /^\P{L}*(?=\p{L})[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
/**
 * Text up to where a line may end: after a space or a Chinese or Japanese letter,
 * and before the brackets that open in front of such a letter. U+3000 is the
 * full-width space; spaces that indent a paragraph are a unit of their own.
 */
const LINE_UNIT =
  /(?:[\p{Ps}\p{Pi}]*[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}][ー\p{M}\p{Pe}\p{Pf}\p{Po}]*|(?:(?![\p{Ps}\p{Pi}]{1,4}[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}])[^ \u3000\p{sc=Han}\p{sc=Hira}\p{sc=Kana}])+|(?=[ \u3000]))[ \u3000]*/gu;
/** Resolution of the lines drawn on a canvas, sharp in print. */
const TEXT_DPI = 300;
const TEXT_PX_TO_MM = 25.4 / TEXT_DPI;

let textCanvas: HTMLCanvasElement | undefined;

/** The canvas for text, cleared, resized and set to the PDF's current font. */
function textContext(pdf: jsPDF, rtl = false, width = 1, height = 1) {
  if (typeof document === "undefined") return null;
  textCanvas ??= document.createElement("canvas");
  textCanvas.width = width;
  textCanvas.height = height;
  const context = textCanvas.getContext("2d");
  if (!context) return null;
  const size = (pdf.getFontSize() * TEXT_DPI) / 72;
  context.font = `${pdf.getFont().fontStyle} ${size}px Helvetica, Arial, sans-serif`;
  context.direction = rtl ? "rtl" : "ltr";
  context.textAlign = "left";
  return context;
}

/** Width of a line in mm at the PDF's current font. */
function textWidthMm(pdf: jsPDF, text: string): number {
  const context = NOT_HELVETICA.test(text) ? textContext(pdf) : null;
  return context ? context.measureText(text).width * TEXT_PX_TO_MM : pdf.getTextWidth(text);
}

/** Write one line with its baseline at `y`, as an image when Helvetica lacks a letter. */
function drawText(
  pdf: jsPDF,
  text: string,
  x: number,
  y: number,
  align: "left" | "center" | "right" = "left",
  rtl = RTL_TEXT.test(text),
): void {
  const box = NOT_HELVETICA.test(text) && textContext(pdf, rtl)?.measureText(text);
  if (!box) {
    pdf.text(text, x, y, { align });
    return;
  }
  const left = Math.ceil(box.actualBoundingBoxLeft);
  const top = Math.ceil(box.actualBoundingBoxAscent);
  // A canvas wider than 16384 px is empty in some browsers; that is 1.4 m of text.
  const width = Math.min(16384, Math.max(1, left + Math.ceil(box.actualBoundingBoxRight)));
  const height = Math.max(1, top + Math.ceil(box.actualBoundingBoxDescent));
  const context = textContext(pdf, rtl, width, height)!;
  context.fillStyle = pdf.getTextColor();
  context.fillText(text, left, top);
  const before = align === "center" ? box.width / 2 : align === "right" ? box.width : 0;
  const [imageX, imageY] = [x - (before + left) * TEXT_PX_TO_MM, y - top * TEXT_PX_TO_MM];
  const [imageW, imageH] = [width * TEXT_PX_TO_MM, height * TEXT_PX_TO_MM];
  pdf.addImage(context.canvas, "PNG", imageX, imageY, imageW, imageH, undefined, "FAST");
}

/**
 * Split text without spaces into words, so that Thai, Lao, Khmer and Burmese do
 * not break inside one. Punctuation and spaces stay with the word before them, or
 * with the first word when they lead.
 */
function splitWords(text: string): string[] {
  if (typeof Intl.Segmenter !== "function") return graphemes(text);
  const words: string[] = [];
  let hasWord = false;
  for (const part of new Intl.Segmenter(undefined, { granularity: "word" }).segment(text)) {
    if (words.length === 0 || (part.isWordLike && hasWord)) words.push(part.segment);
    else words[words.length - 1] += part.segment;
    hasWord ||= part.isWordLike === true;
  }
  return words;
}

/** Break text into lines of at most `maxWidth`, cutting a word only when it is wider. */
export function wrapText(
  measure: (text: string) => number,
  text: string,
  maxWidth: number,
): string[] {
  return text.split(/\r?\n/).flatMap((paragraph) => {
    const lines = [""];
    for (const unit of paragraph.match(LINE_UNIT) ?? []) {
      const isWide = (part: string) => measure(part.trimEnd()) > maxWidth;
      const parts = isWide(unit)
        ? splitWords(unit).flatMap((word) => (isWide(word) ? graphemes(word) : [word]))
        : [unit];
      for (const part of parts) {
        const line = lines[lines.length - 1];
        if (line && measure((line + part).trimEnd()) > maxWidth) lines.push(part);
        else lines[lines.length - 1] += part;
      }
    }
    return lines.map((line) => line.trimEnd());
  });
}

/** A line of a paragraph, and whether that paragraph runs from right to left. */
interface TextLine {
  text: string;
  rtl: boolean;
}

/**
 * Break text into lines of at most `maxWidth` mm at the PDF's current font. Each
 * paragraph has its own direction, which all of its lines share.
 */
function splitLines(pdf: jsPDF, text: string, maxWidth: number): TextLine[] {
  return text.split(/\r?\n/).flatMap((paragraph) => {
    const rtl = RTL_TEXT.test(paragraph);
    const lines = NOT_HELVETICA.test(paragraph)
      ? wrapText((part) => textWidthMm(pdf, part), paragraph, maxWidth)
      : (pdf.splitTextToSize(paragraph, maxWidth) as string[]);
    return lines.map((line) => ({ text: line, rtl }));
  });
}

/**
 * Append an ellipsis to a line, trimming trailing words until it (plus the
 * ellipsis) fits within `maxWidth`, so a truncated description ends in "…". A
 * line drawn on a canvas may be one long word, which is trimmed by letters.
 */
function truncateWithEllipsis(pdf: jsPDF, line: string, maxWidth: number): string {
  const spaced = !NOT_HELVETICA.test(line);
  const words = spaced
    ? line.trimEnd().split(/\s+/)
    : (line.match(LINE_UNIT) ?? []).flatMap(splitWords);
  while (words.length > 0) {
    const candidate = words.join(spaced ? " " : "").trimEnd() + "…";
    if (textWidthMm(pdf, candidate) <= maxWidth) return candidate;
    const last = words.pop() ?? "";
    if (!spaced && words.length === 0) words.push(...graphemes(last).slice(0, -1));
  }
  return "…";
}

/** Space kept between neighbouring footer items (byline, footer, page number). */
const FOOTER_GAP_MM = 4;

/** The footer band's text, each already fitted to its slot. */
export interface HandoutFooterLayout {
  byline: string;
  footer: string;
}

/**
 * Fit `text` on one line of at most `maxWidth`, dropping whole words and then
 * characters behind an ellipsis, so a cut is visible rather than silent.
 */
function fitOneLine(text: string, maxWidth: number, measure: (text: string) => number): string {
  if (measure(text) <= maxWidth) return text;
  const words = text.trimEnd().split(/\s+/);
  while (words.length > 1) {
    words.pop();
    const candidate = `${words.join(" ")}…`;
    if (measure(candidate) <= maxWidth) return candidate;
  }
  let chars = graphemes(words[0] ?? "");
  while (chars.length > 0) {
    chars = chars.slice(0, -1);
    const candidate = `${chars.join("")}…`;
    if (measure(candidate) <= maxWidth) return candidate;
  }
  return "…";
}

/**
 * Lay out the handout footer band: the byline on the left, the footer text
 * centered, and the page number on the right.
 *
 * The byline used to be cut to a fixed 24 mm slot, which printed only the first
 * word of an ordinary two-word name (#3477). It now gets the width it needs: all
 * of the band left of the page number when there is no footer text, and up to a
 * third of it when the centered footer shares the band. The footer is then
 * bounded symmetrically by whichever side is wider, so it stays centered and
 * clear of both neighbours.
 *
 * @param measure Width of a string in mm at the footer font.
 * @param contentWidth Width of the band between the page margins, in mm.
 * @param byline Single-line byline, or "" for none.
 * @param footer Single-line footer text, or "" for none.
 * @param pageNumber The page-number label, e.g. "2 / 5".
 * @returns The byline and footer text to draw, each fitted to its slot.
 */
export function layoutHandoutFooter(
  measure: (text: string) => number,
  contentWidth: number,
  byline: string,
  footer: string,
  pageNumber: string,
): HandoutFooterLayout {
  const pageNumberSlot = Math.max(PAGE_NUM_SLOT_MM, measure(pageNumber) + FOOTER_GAP_MM);
  let fittedByline = "";
  let bylineSlot = 0;
  if (byline) {
    const bylineMax = footer
      ? Math.max(PAGE_NUM_SLOT_MM, contentWidth / 3 - FOOTER_GAP_MM)
      : Math.max(20, contentWidth - pageNumberSlot);
    fittedByline = fitOneLine(byline, bylineMax, measure);
    bylineSlot = measure(fittedByline) + FOOTER_GAP_MM;
  }
  let fittedFooter = "";
  if (footer) {
    const side = Math.max(pageNumberSlot, bylineSlot);
    fittedFooter = fitOneLine(footer, Math.max(20, contentWidth - 2 * side), measure);
  }
  return { byline: fittedByline, footer: fittedFooter };
}

/** Scale `(w, h)` to fit inside a `boxW x boxH` box, preserving aspect ratio. */
function fitInto(
  w: number,
  h: number,
  boxW: number,
  boxH: number,
): { width: number; height: number } {
  if (w <= 0 || h <= 0) return { width: boxW, height: boxH };
  const scale = Math.min(boxW / w, boxH / h);
  return { width: w * scale, height: h * scale };
}

/**
 * Pick the jsPDF image format for the data. Canvases encode as PNG; a data URL
 * keeps its real MIME type so a JPEG is not handed to the PNG parser (which
 * would corrupt it).
 */
function imageFormat(data: HandoutImage["data"]): "PNG" | "JPEG" {
  if (typeof data === "string" && /^data:image\/jpe?g[;,]/i.test(data)) {
    return "JPEG";
  }
  return "PNG";
}

/**
 * Draw an image edge-to-edge over a box at `(x, y)` of size `boxW x boxH`,
 * scaling to cover (cropping the overflow) so a full-bleed slide page has no
 * borders even when the image and page aspect ratios differ. The crop spills
 * past the page edges, which jsPDF leaves unrendered (clipped to the page box).
 */
function drawImageCover(
  pdf: jsPDF,
  image: HandoutImage,
  x: number,
  y: number,
  boxW: number,
  boxH: number,
): void {
  const scale =
    image.width > 0 && image.height > 0 ? Math.max(boxW / image.width, boxH / image.height) : 1;
  const w = image.width > 0 ? image.width * scale : boxW;
  const h = image.height > 0 ? image.height * scale : boxH;
  pdf.addImage(
    image.data,
    imageFormat(image.data),
    x + (boxW - w) / 2,
    y + (boxH - h) / 2,
    w,
    h,
    undefined,
    "FAST",
  );
}

/** The area an image actually occupies after being fitted into its box. */
interface DrawnRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Draw an image centered within a box at `(x, y)` of size `boxW x boxH`.
 *
 * @returns The rectangle the image was drawn into, so callers can place
 *   overlays (such as a location pin) relative to the image rather than the box.
 */
function drawImageInBox(
  pdf: jsPDF,
  image: HandoutImage,
  x: number,
  y: number,
  boxW: number,
  boxH: number,
): DrawnRect {
  const fit = fitInto(image.width, image.height, boxW, boxH);
  const rect: DrawnRect = {
    x: x + (boxW - fit.width) / 2,
    y: y + (boxH - fit.height) / 2,
    width: fit.width,
    height: fit.height,
  };
  pdf.addImage(
    image.data,
    imageFormat(image.data),
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    undefined,
    "FAST",
  );
  return rect;
}

/**
 * Parse a CSS hex colour (`#rgb` or `#rrggbb`, with or without the `#`) into
 * 0-255 channels. Parsing here rather than handing the string to jsPDF keeps
 * the output deterministic and testable, and gives a defined fallback for a
 * story file carrying something else in `markerColor`.
 */
export function hexToRgb(hex: string): [number, number, number] {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return DEFAULT_PIN_RGB;
  const body =
    match[1].length === 3
      ? match[1]
          .split("")
          .map((c) => c + c)
          .join("")
      : match[1];
  return [
    parseInt(body.slice(0, 2), 16),
    parseInt(body.slice(2, 4), 16),
    parseInt(body.slice(4, 6), 16),
  ];
}

/**
 * Fill one map-pin silhouette: a round head centred on `headCy` with a tapering
 * tail down to `tipY`. The tail's top edge is a chord of the head circle, so the
 * two shapes join without a seam and the pair reads as a single teardrop.
 *
 * The head centre and the tip are passed separately (rather than deriving both
 * from an overall height) so the outline pass can outset the radius and the tip
 * while keeping the head where the coloured pin's head is.
 */
function fillPinShape(pdf: jsPDF, cx: number, headCy: number, radius: number, tipY: number): void {
  // Take the chord below the head's centre so the tail leaves the circle at its
  // widest usable point; the offset and half-width satisfy the circle equation.
  const chordOffset = radius * 0.6;
  const halfChord = Math.sqrt(Math.max(0, radius * radius - chordOffset * chordOffset));
  const chordY = headCy + chordOffset;
  pdf.triangle(cx - halfChord, chordY, cx + halfChord, chordY, cx, tipY, "F");
  pdf.circle(cx, headCy, radius, "F");
}

/**
 * Draw a clickable location pin whose tip rests at `(cx, tipY)` and attach the
 * marker's URL to it as a PDF link annotation (#1839).
 */
function drawMarkerPin(pdf: jsPDF, marker: HandoutMarker, cx: number, tipY: number): void {
  const headCy = tipY - PIN_HEIGHT_MM + PIN_HEAD_RADIUS_MM;
  // The outline keeps the coloured pin's head centre and grows outward by the
  // same margin all round, so it reads as a ring rather than a white pin
  // peeking out from behind the coloured one.
  pdf.setFillColor(255, 255, 255);
  fillPinShape(pdf, cx, headCy, PIN_HEAD_RADIUS_MM + PIN_OUTLINE_MM, tipY + PIN_OUTLINE_MM);
  const [r, g, b] = hexToRgb(marker.color);
  pdf.setFillColor(r, g, b);
  fillPinShape(pdf, cx, headCy, PIN_HEAD_RADIUS_MM, tipY);
  // A hollow centre, like MapLibre's own marker, so the pin reads as a pin
  // rather than a blob at print size.
  pdf.setFillColor(255, 255, 255);
  pdf.circle(cx, headCy, PIN_HEAD_RADIUS_MM * 0.36, "F");

  const linkW = (PIN_HEAD_RADIUS_MM + PIN_OUTLINE_MM) * 2 + PIN_LINK_PADDING_MM * 2;
  const linkH = PIN_HEIGHT_MM + PIN_OUTLINE_MM * 2 + PIN_LINK_PADDING_MM * 2;
  pdf.link(
    cx - linkW / 2,
    tipY - PIN_HEIGHT_MM - PIN_OUTLINE_MM - PIN_LINK_PADDING_MM,
    linkW,
    linkH,
    { url: marker.url },
  );
}

/**
 * Render one chapter onto the current PDF page: document title, chapter title,
 * the map view (with the chapter photo beside it when present), the description,
 * and the running footer with a page number.
 */
function drawChapterPage(
  pdf: jsPDF,
  chapter: HandoutChapter,
  options: HandoutOptions,
  pageNumber: number,
  pageCount: number,
  widthMm: number,
  heightMm: number,
): void {
  // A full-bleed slide page is just the captured screen edge-to-edge: no title,
  // description, or running header/footer (#998).
  if (chapter.fullBleed) {
    drawImageCover(pdf, chapter.map, 0, 0, widthMm, heightMm);
    return;
  }

  const contentWidth = widthMm - MARGIN_MM * 2;
  const footerSize = 9;
  const footerY = heightMm - MARGIN_MM + lineHeightMm(footerSize);
  // The images must not overrun the footer band; reserve room for it plus a gap.
  const bottomLimit = heightMm - MARGIN_MM - lineHeightMm(footerSize) - 4;
  let y = MARGIN_MM;

  // The title/subtitle/byline/footer are running, single-line text; reduce any
  // HTML the story carried (e.g. the default footer's links) to plain text so
  // the handout shows readable labels instead of raw markup.
  const docTitle = singleLine(options.title);
  const subtitle = singleLine(options.subtitle);
  const byline = singleLine(options.byline);
  const footerText = singleLine(options.footer);

  if (docTitle) {
    const size = 10;
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(size);
    pdf.setTextColor(110, 110, 110);
    drawText(pdf, docTitle, widthMm / 2, y + lineHeightMm(size), "center");
    y += lineHeightMm(size) + (subtitle ? 1 : 3);
  }

  if (subtitle) {
    const size = 8.5;
    // Add the leading gap a title would have provided, so a standalone subtitle
    // is not flush against the top margin.
    if (!docTitle) y += 3;
    pdf.setFont("helvetica", "italic");
    pdf.setFontSize(size);
    pdf.setTextColor(140, 140, 140);
    drawText(pdf, subtitle, widthMm / 2, y + lineHeightMm(size), "center");
    y += lineHeightMm(size) + 3;
  }

  if (chapter.title) {
    const size = 15;
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(size);
    pdf.setTextColor(20, 20, 20);
    const lines = splitLines(pdf, chapter.title, contentWidth);
    for (const { text, rtl } of lines) {
      y += lineHeightMm(size);
      drawText(pdf, text, rtl ? widthMm - MARGIN_MM : MARGIN_MM, y, rtl ? "right" : "left", rtl);
    }
    y += 3;
  }

  // Reserve a few lines of vertical space for the description so the image band
  // never crowds it off the page, then give the rest to the image(s). When a
  // long title has already consumed the page, the band can be non-positive;
  // skip the images entirely rather than drawing a fixed-height band over the
  // footer.
  const reservedForText = chapter.description ? 24 : 4;
  const imageBandHeight = bottomLimit - y - reservedForText;
  const gap = 5;
  if (imageBandHeight >= 20) {
    let mapRect: DrawnRect;
    if (chapter.photo) {
      // Map on the left, the chapter photo on the right, each fit into its own
      // half-width column and vertically centered within the band.
      const colWidth = (contentWidth - gap) / 2;
      mapRect = drawImageInBox(pdf, chapter.map, MARGIN_MM, y, colWidth, imageBandHeight);
      drawImageInBox(pdf, chapter.photo, MARGIN_MM + colWidth + gap, y, colWidth, imageBandHeight);
    } else {
      // No photo: the map view spans the full content width.
      mapRect = drawImageInBox(pdf, chapter.map, MARGIN_MM, y, contentWidth, imageBandHeight);
    }
    // The capture is centered on the chapter camera, so the chapter coordinate
    // is the middle of the drawn map image. Skip the pin when the image is too
    // small to hold it, rather than letting it spill over the title (#1839).
    // The bounds measure the outlined pin, which is the widest and tallest ink
    // drawn; the tip sits at the image's midpoint, so the pin needs half the
    // image height above it to stay inside.
    if (
      chapter.marker &&
      mapRect.height >= (PIN_HEIGHT_MM + PIN_OUTLINE_MM) * 2 &&
      mapRect.width >= (PIN_HEAD_RADIUS_MM + PIN_OUTLINE_MM) * 2
    ) {
      drawMarkerPin(
        pdf,
        chapter.marker,
        mapRect.x + mapRect.width / 2,
        mapRect.y + mapRect.height / 2,
      );
    }
    y += imageBandHeight + 5;
  }

  const description = chapter.description ? htmlToPlainText(chapter.description) : "";
  if (description) {
    const size = 10;
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(size);
    pdf.setTextColor(60, 60, 60);
    const lines = splitLines(pdf, description, contentWidth);
    for (let i = 0; i < lines.length; i++) {
      // Stop before the footer band rather than letting long text overprint it.
      if (y + lineHeightMm(size) > bottomLimit) break;
      y += lineHeightMm(size);
      // Mark the cut with an ellipsis when text remains below this last line, so
      // a clipped description reads as truncated rather than as a clean ending.
      const isLastDrawable = y + lineHeightMm(size) > bottomLimit;
      const { rtl } = lines[i];
      const text =
        isLastDrawable && i < lines.length - 1
          ? truncateWithEllipsis(pdf, lines[i].text, contentWidth)
          : lines[i].text;
      drawText(pdf, text, rtl ? widthMm - MARGIN_MM : MARGIN_MM, y, rtl ? "right" : "left", rtl);
    }
  }

  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(footerSize);
  pdf.setTextColor(130, 130, 130);
  const pageLabel = `${pageNumber} / ${pageCount}`;
  const footerLayout = layoutHandoutFooter(
    (text) => textWidthMm(pdf, text),
    contentWidth,
    byline,
    footerText,
    pageLabel,
  );
  if (footerLayout.byline) drawText(pdf, footerLayout.byline, MARGIN_MM, footerY);
  if (footerLayout.footer) {
    drawText(pdf, footerLayout.footer, widthMm / 2, footerY, "center");
  }
  pdf.text(pageLabel, widthMm - MARGIN_MM, footerY, {
    align: "right",
  });
}

/**
 * Build the handout PDF as raw bytes, one page per chapter.
 *
 * @param chapters Captured chapters, in the order they should appear.
 * @param options Paper size, orientation, and running title/footer text.
 * @returns The PDF document as a byte array, ready to save.
 * @throws If no chapters are provided.
 */
export function buildStoryMapHandoutPdf(
  chapters: HandoutChapter[],
  options: HandoutOptions,
): Uint8Array {
  if (chapters.length === 0) {
    throw new Error("Cannot build a handout with no chapters.");
  }
  const size = resolvePageSize({
    paperSize: options.paperSize,
    orientation: options.orientation,
  });
  const { widthMm, heightMm } = pageMm(size);
  // Keep jsPDF's page orientation consistent with the resolved dimensions;
  // pixel presets are stored portrait-first, so the format array is the truth.
  const orientation: Orientation = widthMm >= heightMm ? "landscape" : "portrait";
  const pdf = new jsPDF({
    orientation,
    unit: "mm",
    format: [widthMm, heightMm],
  });

  chapters.forEach((chapter, index) => {
    if (index > 0) pdf.addPage([widthMm, heightMm], orientation);
    drawChapterPage(pdf, chapter, options, index + 1, chapters.length, widthMm, heightMm);
  });

  return new Uint8Array(pdf.output("arraybuffer"));
}
