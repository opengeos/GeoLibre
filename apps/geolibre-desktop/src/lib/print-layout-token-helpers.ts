/**
 * Print Layout dynamic token resolution & WYSIWYG drag snap-guide glue.
 *
 * Connects `@geolibre/core`'s {@link resolvePrintLayoutTokens} and
 * {@link computeLayoutSnapGuides} to the Print Layout composer's preview,
 * export, atlas, and drag-arrange workflows without touching DOM APIs.
 */

import {
  computeLayoutSnapGuides,
  resolvePrintLayoutTokens,
  type LayoutItemBox,
  type LayoutSnapGuide,
  type PrintLayoutConfig,
  type PrintLayoutTokenContext,
} from "@geolibre/core";
import { georefLngLat } from "./geopdf";
import { substituteAtlasTokens, type AtlasTokenContext } from "./print-atlas";
import {
  pageMm,
  resolvePageSize,
  type LayoutElementBoxes,
  type LayoutElementId,
  type LayoutOptions,
} from "./print-layout";
import type { CapturedMap } from "./print-layout-export";

export type Wgs84Extent = readonly [west: number, south: number, east: number, north: number];

/**
 * Derive a WGS84 `[west, south, east, north]` bounding box from the active
 * capture mode, custom print extent, atlas page bounds, or captured map georef.
 */
export function extractCaptureExtentWgs84(args: {
  captureMode: PrintLayoutConfig["captureMode"];
  extentBbox: PrintLayoutConfig["extentBbox"];
  captured: Pick<CapturedMap, "width" | "height" | "georef" | "lngLatGrid"> | null;
  atlasViewBounds?: Wgs84Extent | null;
}): Wgs84Extent | undefined {
  const { captureMode, extentBbox, captured, atlasViewBounds } = args;
  if (atlasViewBounds) return atlasViewBounds;
  if (captureMode === "extent" && extentBbox) return extentBbox;
  if (captured?.georef && captured.width > 0 && captured.height > 0) {
    const corners = [
      georefLngLat(captured.georef, 0, 0),
      georefLngLat(captured.georef, captured.width, 0),
      georefLngLat(captured.georef, captured.width, captured.height),
      georefLngLat(captured.georef, 0, captured.height),
    ];
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (const [lng, lat] of corners) {
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
      if (lng < west) west = lng;
      if (lat < south) south = lat;
      if (lng > east) east = lng;
      if (lat > north) north = lat;
    }
    if (west <= east && south <= north) {
      return [west, south, east, north];
    }
  }
  const grid = captured?.lngLatGrid;
  if (grid && grid.lngs.length > 0 && grid.lats.length > 0) {
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (let i = 0; i < grid.lngs.length; i++) {
      const lng = grid.lngs[i];
      const lat = grid.lats[i];
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
      if (lng < west) west = lng;
      if (lat < south) south = lat;
      if (lng > east) east = lng;
      if (lat > north) north = lat;
    }
    if (west <= east && south <= north) {
      return [west, south, east, north];
    }
  }
  return undefined;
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
 * Layout tokens across text items in {@link LayoutOptions}.
 */
export function resolveLayoutOptionTokens(
  options: LayoutOptions,
  args: {
    projectName?: string | null;
    mapScaleDenominator?: number | null;
    extentWgs84?: Wgs84Extent;
    currentDate?: string;
    atlasTokenCtx?: AtlasTokenContext | null;
  },
): LayoutOptions {
  const tokenCtx = buildPrintLayoutTokenContext({
    projectName: args.projectName,
    crsCode: options.crs || "EPSG:4326",
    mapScaleDenominator: args.mapScaleDenominator,
    extentWgs84: args.extentWgs84,
    currentDate: args.currentDate,
    atlasTokenCtx: args.atlasTokenCtx,
  });

  const resolveField = (text: string): string => {
    if (!text) return text;
    const afterAtlas = args.atlasTokenCtx ? substituteAtlasTokens(text, args.atlasTokenCtx) : text;
    return resolvePrintLayoutTokens(afterAtlas, tokenCtx);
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

/** Remove dynamic `{{@...}}` / `{{...}}` tokens when deriving a combined atlas filename. */
export function stripDynamicLayoutTokens(text: string): string {
  return text
    .replace(/\{\{@?[a-zA-Z0-9_.-]+\}\}/g, "")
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
  const marginScale = layout.pageMargin === "none" ? 0 : layout.pageMargin === "narrow" ? 0.5 : 1;
  const marginMm = (Math.min(widthMm, heightMm) / 100) * 5 * marginScale;
  return { pageWidthMm: widthMm, pageHeightMm: heightMm, marginMm };
}

export interface SnapArrangeDragResult {
  readonly dxPage: number;
  readonly dyPage: number;
  readonly guides: readonly LayoutSnapGuide[];
  readonly pageWidthMm: number;
  readonly pageHeightMm: number;
}

/**
 * Snap a dragged Print Layout element against page centers, page margins, and
 * sibling elements using {@link computeLayoutSnapGuides}.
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
  >;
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

  const movingBox: LayoutItemBox = {
    id,
    x: (movingEntry.box.x + dxPage) * pxToMmX,
    y: (movingEntry.box.y + dyPage) * pxToMmY,
    width: movingEntry.box.w * pxToMmX,
    height: movingEntry.box.h * pxToMmY,
  };

  const siblings: LayoutItemBox[] = [];
  for (const [sibId, sibEntry] of Object.entries(boxes)) {
    if (!sibEntry || sibId === id) continue;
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

  const snappedDxPage = snap.x / pxToMmX - movingEntry.box.x;
  const snappedDyPage = snap.y / pxToMmY - movingEntry.box.y;

  return {
    dxPage: snappedDxPage,
    dyPage: snappedDyPage,
    guides: snap.guides,
    pageWidthMm,
    pageHeightMm,
  };
}
