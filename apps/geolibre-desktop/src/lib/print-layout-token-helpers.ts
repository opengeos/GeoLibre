/**
 * Print Layout dynamic token resolution & WYSIWYG drag snap-guide glue.
 *
 * Connects `@geolibre/core`'s {@link resolvePrintLayoutTokens} and
 * {@link computeLayoutSnapGuides} to the Print Layout composer's preview,
 * export, atlas, and drag-arrange workflows without touching DOM APIs.
 */

import {
  computeLayoutSnapGuides,
  PRINT_LAYOUT_TOKEN_PATTERN,
  resolvePrintLayoutTokens,
  type LayoutItemBox,
  type LayoutSnapGuide,
  type PrintLayoutConfig,
  type PrintLayoutTokenContext,
} from "@geolibre/core";
import { capturedBounds } from "./print-capture-bounds";
import { substituteAtlasTokens, type AtlasTokenContext } from "./print-atlas";
import {
  computePageMargin,
  computeScaleRatio,
  pageMm,
  resolvePageSize,
  type LayoutElementBoxes,
  type LayoutElementId,
  type LayoutMovableElement,
  type LayoutOptions,
} from "./print-layout";
import { MIN_FRAME_SIZE, movedOffset, offsetBox } from "./print-layout-cartography";
import type { CapturedMap } from "./print-layout-export";

export type Wgs84Extent = readonly [west: number, south: number, east: number, north: number];

/**
 * Furniture whose automatic placement is anchored to the map body rect, so
 * snapping the map frame against their pre-drag boxes would chase moving targets.
 */
const MAP_DEPENDENT_ELEMENTS: ReadonlySet<LayoutElementId> = new Set([
  "legend",
  "scaleBar",
  "northArrow",
  "inset",
]);

/**
 * Single-pass matcher covering both `{{...}}` dynamic tokens and legacy `{atlas.*}` tokens.
 * `{{@attr.FIELD}}` matches the same field names as `{atlas.attr:FIELD}`.
 */
const COMBINED_TOKEN_RE = new RegExp(
  `${PRINT_LAYOUT_TOKEN_PATTERN}|${String.raw`\{atlas\.(?:name|pagenumber|total|attr:[^{}]+)\}`}`,
  "g",
);

const DYNAMIC_TOKEN_RE = new RegExp(PRINT_LAYOUT_TOKEN_PATTERN, "g");

/**
 * Derive a WGS84 `[west, south, east, north]` bounding box from the active
 * capture mode, custom print extent, atlas page bounds, or the visible (cropped)
 * map frame via {@link capturedBounds}.
 */
export function extractCaptureExtentWgs84(args: {
  captureMode: PrintLayoutConfig["captureMode"];
  extentBbox: PrintLayoutConfig["extentBbox"];
  captured: Pick<CapturedMap, "width" | "height" | "georef" | "lngLatGrid"> | null;
  atlasViewBounds?: Wgs84Extent | null;
  /** Optional layout options so `mapFit: "cover"` cropping is reflected in the extent. */
  layoutOptions?: LayoutOptions;
}): Wgs84Extent | undefined {
  const { captureMode, extentBbox, captured, atlasViewBounds, layoutOptions } = args;
  if (atlasViewBounds) return atlasViewBounds;
  if (captureMode === "extent" && extentBbox) return extentBbox;
  if (captured) {
    const bounds = capturedBounds(captured as CapturedMap, layoutOptions);
    if (bounds) return bounds;
  }
  return undefined;
}

/** Resolve the effective CRS label for `{{@crs}}` / `{{map.crs}}`. */
function resolveEffectiveCrsCode(options: LayoutOptions, fallbackCrsCode?: string): string {
  const explicit = options.crs?.trim();
  if (explicit) return explicit;
  const epsg = options.mapGeoref?.projection.epsg;
  if (typeof epsg === "number" && Number.isFinite(epsg)) {
    return `EPSG:${epsg}`;
  }
  const fallback = fallbackCrsCode?.trim();
  return fallback || "EPSG:4326";
}

/** Build a {@link PrintLayoutTokenContext} from composer state and optional atlas context. */
export function buildPrintLayoutTokenContext(args: {
  projectName?: string | null;
  crsCode?: string;
  mapScaleDenominator?: number | null;
  extentWgs84?: Wgs84Extent;
  currentDate?: string;
  atlasTokenCtx?: AtlasTokenContext | null;
}): PrintLayoutTokenContext {
  const { projectName, crsCode, mapScaleDenominator, extentWgs84, currentDate, atlasTokenCtx } =
    args;
  const trimmedProject = (projectName ?? "").trim();
  const trimmedCrs = crsCode?.trim();
  return {
    ...(trimmedProject ? { projectTitle: trimmedProject } : {}),
    ...(trimmedCrs ? { crsCode: trimmedCrs } : {}),
    ...(typeof mapScaleDenominator === "number" &&
    Number.isFinite(mapScaleDenominator) &&
    mapScaleDenominator > 0
      ? { mapScaleDenominator }
      : {}),
    ...(extentWgs84 ? { extentWgs84 } : {}),
    ...(currentDate ? { currentDate } : {}),
    ...(atlasTokenCtx
      ? {
          atlasPageName: atlasTokenCtx.name,
          atlasPageNumber: atlasTokenCtx.pageNumber,
          atlasTotalPages: atlasTokenCtx.total,
          atlasFeatureAttributes: atlasTokenCtx.properties,
        }
      : {}),
  };
}

/**
 * Resolve both legacy `{atlas.*}` tokens and dynamic `{{@*}}` / `{{*}}` Print
 * Layout tokens in a single pass across text items in {@link LayoutOptions},
 * preventing legacy `{atlas.*}` matching from consuming double-brace aliases
 * such as `{{atlas.name}}` or `{{atlas.pagenumber}}`.
 */
export function resolveLayoutOptionTokens(
  options: LayoutOptions,
  args: {
    projectName?: string | null;
    crsCode?: string;
    mapScaleDenominator?: number | null;
    extentWgs84?: Wgs84Extent;
    currentDate?: string;
    atlasTokenCtx?: AtlasTokenContext | null;
  },
): LayoutOptions {
  const tokenCtx = buildPrintLayoutTokenContext({
    projectName: args.projectName,
    crsCode: resolveEffectiveCrsCode(options, args.crsCode),
    mapScaleDenominator: args.mapScaleDenominator,
    extentWgs84: args.extentWgs84,
    currentDate: args.currentDate,
    atlasTokenCtx: args.atlasTokenCtx,
  });

  const resolveField = (text: string): string => {
    if (!text) return text;
    return text.replace(COMBINED_TOKEN_RE, (match) => {
      if (match.startsWith("{{")) {
        return resolvePrintLayoutTokens(match, tokenCtx);
      }
      return args.atlasTokenCtx ? substituteAtlasTokens(match, args.atlasTokenCtx) : match;
    });
  };
  const resolveOptionalField = (text: string | undefined): string | undefined =>
    text === undefined ? undefined : resolveField(text);

  return {
    ...options,
    title: resolveField(options.title),
    subtitle: resolveField(options.subtitle),
    footerText: resolveField(options.footerText),
    dateText: resolveOptionalField(options.dateText),
    author: resolveOptionalField(options.author),
    projectNumber: resolveOptionalField(options.projectNumber),
    revision: resolveOptionalField(options.revision),
  };
}

/**
 * Two-pass token resolution for a full page: resolves geometry-affecting text
 * (title, subtitle, footer) first so `computeScaleRatio` and visible-frame
 * `capturedBounds` reflect the actual rendered map frame (e.g. when a token
 * like `{{@project_title}}` or `{{@attr.missing}}` resolves empty and removes
 * the title band), then resolves final scale and extent tokens.
 */
export function resolveLayoutOptionTokensForPage(
  options: LayoutOptions,
  args: {
    projectName?: string | null;
    crsCode?: string;
    captureMode: PrintLayoutConfig["captureMode"];
    extentBbox: PrintLayoutConfig["extentBbox"];
    captured: Pick<CapturedMap, "width" | "height" | "georef" | "lngLatGrid"> | null;
    atlasViewBounds?: Wgs84Extent | null;
    currentDate?: string;
    atlasTokenCtx?: AtlasTokenContext | null;
  },
): LayoutOptions {
  // Pass 1: resolve text using the preliminary scale and extent measured on
  // the raw options so bands containing `{{@map_scale}}` or `{{@extent_wgs84}}`
  // stay reserved when a capture exists, while genuinely empty tokens
  // (`{{@project_title}}` on an unnamed project, missing atlas attributes)
  // collapse before re-measuring the map body rectangle in pass 2.
  const preliminaryScale = computeScaleRatio(options);
  const preliminaryExtent = extractCaptureExtentWgs84({
    captureMode: args.captureMode,
    extentBbox: args.extentBbox,
    captured: args.captured,
    atlasViewBounds: args.atlasViewBounds,
  });
  const pass1 = resolveLayoutOptionTokens(options, {
    projectName: args.projectName,
    crsCode: args.crsCode,
    mapScaleDenominator: preliminaryScale,
    extentWgs84: preliminaryExtent,
    currentDate: args.currentDate,
    atlasTokenCtx: args.atlasTokenCtx,
  });

  // Pass 2: measure scale & visible cropped extent on the post-resolution frame.
  const finalScale = computeScaleRatio(pass1);
  const finalExtent = extractCaptureExtentWgs84({
    captureMode: args.captureMode,
    extentBbox: args.extentBbox,
    captured: args.captured,
    atlasViewBounds: args.atlasViewBounds,
    layoutOptions: pass1,
  });

  return resolveLayoutOptionTokens(options, {
    projectName: args.projectName,
    crsCode: args.crsCode,
    mapScaleDenominator: finalScale,
    extentWgs84: finalExtent,
    currentDate: args.currentDate,
    atlasTokenCtx: args.atlasTokenCtx,
  });
}

/** Remove dynamic `{{@...}}` / `{{...}}` tokens when deriving a combined atlas filename. */
export function stripDynamicLayoutTokens(text: string): string {
  return text
    .replace(DYNAMIC_TOKEN_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Page dimensions and margin in millimetres for a {@link PrintLayoutConfig}. */
export function layoutPageMetricsMm(
  layout: Pick<
    PrintLayoutConfig,
    "paperSize" | "orientation" | "customWidth" | "customHeight" | "customUnit" | "pageMargin"
  >,
): { pageWidthMm: number; pageHeightMm: number; marginMm: number } {
  const size = resolvePageSize({
    paperSize: layout.paperSize,
    orientation: layout.orientation,
    customSize:
      layout.paperSize === "custom"
        ? { width: layout.customWidth, height: layout.customHeight, unit: layout.customUnit }
        : null,
  });
  const { widthMm, heightMm } = pageMm(size);
  const marginMm = computePageMargin(layout.pageMargin, widthMm, heightMm);
  return { pageWidthMm: widthMm, pageHeightMm: heightMm, marginMm };
}

export interface SnapArrangeDragResult {
  readonly dxPage: number;
  readonly dyPage: number;
  readonly guides: readonly LayoutSnapGuide[];
  readonly pageWidthMm: number;
  readonly pageHeightMm: number;
}

const GUIDE_ALIGN_EPSILON_MM = 1e-3;

function boxMatchesGuide(box: LayoutItemBox, guide: LayoutSnapGuide): boolean {
  if (guide.orientation === "vertical") {
    return (
      Math.abs(box.x - guide.positionMm) <= GUIDE_ALIGN_EPSILON_MM ||
      Math.abs(box.x + box.width / 2 - guide.positionMm) <= GUIDE_ALIGN_EPSILON_MM ||
      Math.abs(box.x + box.width - guide.positionMm) <= GUIDE_ALIGN_EPSILON_MM
    );
  }
  return (
    Math.abs(box.y - guide.positionMm) <= GUIDE_ALIGN_EPSILON_MM ||
    Math.abs(box.y + box.height / 2 - guide.positionMm) <= GUIDE_ALIGN_EPSILON_MM ||
    Math.abs(box.y + box.height - guide.positionMm) <= GUIDE_ALIGN_EPSILON_MM
  );
}

/**
 * Snap a dragged Print Layout element against page centers, page margins, and
 * independent sibling elements using {@link computeLayoutSnapGuides}.
 */
export function snapArrangeDragBox(args: {
  id: LayoutElementId;
  boxes: LayoutElementBoxes;
  pageW: number;
  pageH: number;
  dxPage: number;
  dyPage: number;
  layout: Pick<
    PrintLayoutConfig,
    "paperSize" | "orientation" | "customWidth" | "customHeight" | "customUnit" | "pageMargin"
  > &
    Partial<Pick<PrintLayoutConfig, "elementOffsets">>;
  snapEnabled: boolean;
  toleranceMm?: number;
  gridMm?: number;
}): SnapArrangeDragResult {
  const { id, boxes, pageW, pageH, dxPage, dyPage, layout, snapEnabled, toleranceMm, gridMm } =
    args;
  const { pageWidthMm, pageHeightMm, marginMm } = layoutPageMetricsMm(layout);
  const movingEntry = boxes[id];
  if (!snapEnabled || !movingEntry || pageW <= 0 || pageH <= 0) {
    return { dxPage, dyPage, guides: [], pageWidthMm, pageHeightMm };
  }

  const pxToMmX = pageWidthMm / pageW;
  const pxToMmY = pageHeightMm / pageH;
  const isFrame = id === "map" || id === "inset";

  // Mirror adjustFrameBox's minimum/maximum frame-size normalization before
  // snapping and validating guides so narrow saved frames (e.g. w = 0.02)
  // snap against the exact dimensions committed on drop.
  const rawWidthMm = movingEntry.box.w * pxToMmX;
  const rawHeightMm = movingEntry.box.h * pxToMmY;
  const movingWidthMm = isFrame
    ? Math.min(pageWidthMm, Math.max(MIN_FRAME_SIZE * pageWidthMm, rawWidthMm))
    : rawWidthMm;
  const movingHeightMm = isFrame
    ? Math.min(pageHeightMm, Math.max(MIN_FRAME_SIZE * pageHeightMm, rawHeightMm))
    : rawHeightMm;

  const movingBox: LayoutItemBox = {
    id,
    x: (movingEntry.box.x + dxPage) * pxToMmX,
    y: (movingEntry.box.y + dyPage) * pxToMmY,
    width: movingWidthMm,
    height: movingHeightMm,
  };

  const siblings: LayoutItemBox[] = [];
  for (const [sibId, sibEntry] of Object.entries(boxes)) {
    if (!sibEntry || sibId === id) continue;
    // Map-body-anchored furniture moves with the map frame, so snapping the
    // map frame against their pre-drag positions would never land aligned.
    if (id === "map" && MAP_DEPENDENT_ELEMENTS.has(sibId as LayoutElementId)) continue;
    siblings.push({
      id: sibId,
      x: sibEntry.box.x * pxToMmX,
      y: sibEntry.box.y * pxToMmY,
      width: sibEntry.box.w * pxToMmX,
      height: sibEntry.box.h * pxToMmY,
    });
  }

  const snap = computeLayoutSnapGuides(movingBox, siblings, {
    pageWidthMm,
    pageHeightMm,
    marginMm,
    ...(gridMm && gridMm > 0 ? { gridMm } : {}),
    toleranceMm: toleranceMm ?? 3,
  });

  let finalX = snap.x;
  let finalY = snap.y;
  let guides = snap.guides;
  if (isFrame) {
    // Mirror adjustFrameBox's page-boundary clamp so guides invalidated by
    // clamping against page edges are never shown.
    const clampedX = Math.min(Math.max(0, pageWidthMm - movingBox.width), Math.max(0, finalX));
    const clampedY = Math.min(Math.max(0, pageHeightMm - movingBox.height), Math.max(0, finalY));
    finalX = clampedX;
    finalY = clampedY;
    const clampedBox: LayoutItemBox = {
      ...movingBox,
      x: clampedX,
      y: clampedY,
    };
    guides = guides.filter((guide) => boxMatchesGuide(clampedBox, guide));
  }

  const snappedDxPage = finalX / pxToMmX - movingEntry.box.x;
  const snappedDyPage = finalY / pxToMmY - movingEntry.box.y;

  if (!isFrame && movingEntry.natural && movingEntry.anchor && guides.length > 0) {
    // Mirror movedOffset's [-1, 1] offset clamp so guides invalidated by the
    // furniture offset limit are never shown.
    const startOffset = layout.elementOffsets?.[id as LayoutMovableElement];
    const appliedOffset = movedOffset(startOffset, snappedDxPage, snappedDyPage, pageW, pageH);
    const appliedRect = offsetBox(
      movingEntry.natural,
      movingEntry.anchor,
      appliedOffset,
      pageW,
      pageH,
    );
    const appliedBoxMm: LayoutItemBox = {
      id,
      x: appliedRect.x * pxToMmX,
      y: appliedRect.y * pxToMmY,
      width: appliedRect.w * pxToMmX,
      height: appliedRect.h * pxToMmY,
    };
    guides = guides.filter((guide) => boxMatchesGuide(appliedBoxMm, guide));
  }

  return {
    dxPage: snappedDxPage,
    dyPage: snappedDyPage,
    guides,
    pageWidthMm,
    pageHeightMm,
  };
}
