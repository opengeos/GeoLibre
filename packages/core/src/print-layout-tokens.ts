/**
 * Dynamic Print Layout text expressions (`{{@atlas_pagename}}`, `{{@map_scale}}`,
 * `{{@project_title}}`, etc.) and WYSIWYG snap-to-grid + sibling alignment guides.
 */

import { formatQgisDate } from "./qgis-expression";

/** Runtime context supplied when resolving Print Layout dynamic text tokens. */
export interface PrintLayoutTokenContext {
  readonly projectTitle?: string;
  readonly atlasPageName?: string;
  readonly atlasPageNumber?: number;
  readonly atlasTotalPages?: number;
  /** Map scale denominator (e.g. `25000` formats as `1:25,000`). */
  readonly mapScaleDenominator?: number;
  readonly crsCode?: string;
  /** Geographic extent `[west, south, east, north]` in WGS84 degrees. */
  readonly extentWgs84?: readonly [number, number, number, number];
  /**
   * Override date for deterministic exports/tests (defaults to today's local
   * date as YYYY-MM-DD).
   */
  readonly currentDate?: string;
  /** Optional custom attribute bag for `{{@attr.field}}` atlas feature fields. */
  readonly atlasFeatureAttributes?: Readonly<Record<string, unknown>>;
}

function formatScaleDenominator(denom: number | undefined): string {
  if (typeof denom !== "number" || !Number.isFinite(denom) || denom <= 0) {
    return "";
  }
  if (denom < 1) {
    return `1:${Number(denom.toPrecision(4))}`;
  }
  return `1:${Math.round(denom).toLocaleString("en-US")}`;
}

function formatExtent(extent: readonly [number, number, number, number] | undefined): string {
  if (!extent) return "";
  return extent.map((n) => (Number.isFinite(n) ? n.toFixed(4) : "0.0000")).join(", ");
}

/** Descriptor for a built-in dynamic Print Layout text token offered in UI pickers. */
export interface PrintLayoutTokenDescriptor {
  readonly token: string;
  readonly id:
    | "project_title"
    | "map_scale"
    | "crs"
    | "current_date"
    | "extent_wgs84"
    | "atlas_pagename"
    | "atlas_pagenumber"
    | "atlas_totalpages";
  readonly atlasOnly?: boolean;
}

/** Built-in dynamic Print Layout text tokens supported by {@link resolvePrintLayoutTokens}. */
export const PRINT_LAYOUT_DYNAMIC_TOKENS: readonly PrintLayoutTokenDescriptor[] = [
  { token: "{{@project_title}}", id: "project_title" },
  { token: "{{@map_scale}}", id: "map_scale" },
  { token: "{{@crs}}", id: "crs" },
  { token: "{{@current_date}}", id: "current_date" },
  { token: "{{@extent_wgs84}}", id: "extent_wgs84" },
  { token: "{{@atlas_pagename}}", id: "atlas_pagename", atlasOnly: true },
  { token: "{{@atlas_pagenumber}}", id: "atlas_pagenumber", atlasOnly: true },
  { token: "{{@atlas_totalpages}}", id: "atlas_totalpages", atlasOnly: true },
];

/**
 * Regex source for one dynamic token, with the token name in the first group.
 * Attribute field names may hold any characters except braces.
 */
export const PRINT_LAYOUT_TOKEN_PATTERN = String.raw`\{\{@?(attr\.[^{}]+|[a-zA-Z0-9_.-]+)\}\}`;

const TOKEN_RE = new RegExp(PRINT_LAYOUT_TOKEN_PATTERN, "g");

/**
 * Resolve Print Layout dynamic text expressions of the form `{{@token_name}}`
 * as well as friendly dot/short aliases (`{{project.name}}`, `{{map.scale}}`,
 * `{{date}}`, `{{crs}}`, etc.).
 *
 * Supported built-in tokens:
 * - `{{@project_title}}` / `{{project.name}}` / `{{project.title}}`
 * - `{{@atlas_pagename}}` / `{{atlas.name}}` / `{{atlas.pagename}}`
 * - `{{@atlas_pagenumber}}` / `{{atlas.pagenumber}}`
 * - `{{@atlas_totalpages}}` / `{{atlas.totalpages}}`
 * - `{{@map_scale}}` / `{{map.scale}}`
 * - `{{@crs}}` / `{{map.crs}}` / `{{crs}}`
 * - `{{@extent_wgs84}}` / `{{map.extent}}`
 * - `{{@current_date}}` / `{{date}}`
 * - `{{@attr.<field>}}` / `{{attr.<field>}}` (safe own-property lookup on `atlasFeatureAttributes`;
 *   `<field>` may hold any characters except braces, and spaces around it are ignored)
 *
 * Unknown tokens are preserved verbatim so authoring typos remain visible.
 */
export function resolvePrintLayoutTokens(
  template: string,
  context: PrintLayoutTokenContext,
): string {
  return template.replace(TOKEN_RE, (match, rawToken: string) => {
    const token = rawToken.trim();
    switch (token.toLowerCase()) {
      case "project_title":
      case "project.name":
      case "project.title":
        return context.projectTitle ?? "";
      case "atlas_pagename":
      case "atlas.name":
      case "atlas.pagename":
        return context.atlasPageName ?? "";
      case "atlas_pagenumber":
      case "atlas.pagenumber":
        return context.atlasPageNumber !== undefined ? String(context.atlasPageNumber) : "";
      case "atlas_totalpages":
      case "atlas.totalpages":
        return context.atlasTotalPages !== undefined ? String(context.atlasTotalPages) : "";
      case "map_scale":
      case "map.scale":
        return formatScaleDenominator(context.mapScaleDenominator);
      case "crs":
      case "map.crs":
        return context.crsCode ?? "EPSG:4326";
      case "extent_wgs84":
      case "map.extent":
        return formatExtent(context.extentWgs84);
      case "current_date":
      case "date":
        // The local day, as the layout's own date field shows it. The UTC day
        // from toISOString() is off by one for part of every day outside UTC,
        // such as from 7 p.m. in New York in winter.
        return context.currentDate ?? formatQgisDate(new Date());
      default: {
        if (token.startsWith("attr.") && context.atlasFeatureAttributes) {
          const field = token.slice(5).trim();
          if (Object.prototype.hasOwnProperty.call(context.atlasFeatureAttributes, field)) {
            const val = context.atlasFeatureAttributes[field];
            return val === null || val === undefined ? "" : String(val);
          }
          return "";
        }
        return match;
      }
    }
  });
}

/** Axis-aligned rectangle in page millimetres for Print Layout items. */
export interface LayoutItemBox {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Visual alignment guide line computed during Print Layout drag operations. */
export interface LayoutSnapGuide {
  readonly orientation: "vertical" | "horizontal";
  /** Position along X (for vertical guide) or Y (for horizontal guide) in mm. */
  readonly positionMm: number;
  readonly source: "page-center" | "page-margin" | "sibling" | "grid";
  readonly targetId?: string;
}

/** Snapped coordinates plus active visual guides for a dragged Print Layout item. */
export interface LayoutSnapResult {
  readonly x: number;
  readonly y: number;
  readonly guides: readonly LayoutSnapGuide[];
}

/**
 * Snap a moving Print Layout box against page centers, margins, sibling item
 * edges/centers, and an optional background grid.
 */
export function computeLayoutSnapGuides(
  moving: LayoutItemBox,
  siblings: readonly LayoutItemBox[],
  options: {
    pageWidthMm: number;
    pageHeightMm: number;
    marginMm?: number;
    gridMm?: number;
    toleranceMm?: number;
  },
): LayoutSnapResult {
  const tolerance = Math.max(0.1, options.toleranceMm ?? 3);
  const margin = options.marginMm ?? 10;

  interface Candidate {
    pos: number;
    source: LayoutSnapGuide["source"];
    targetId?: string;
  }

  const xTargets: Candidate[] = [
    { pos: options.pageWidthMm / 2, source: "page-center" },
    { pos: margin, source: "page-margin" },
    { pos: options.pageWidthMm - margin, source: "page-margin" },
  ];
  const yTargets: Candidate[] = [
    { pos: options.pageHeightMm / 2, source: "page-center" },
    { pos: margin, source: "page-margin" },
    { pos: options.pageHeightMm - margin, source: "page-margin" },
  ];

  for (const sib of siblings) {
    if (sib.id === moving.id) continue;
    xTargets.push(
      { pos: sib.x, source: "sibling", targetId: sib.id },
      { pos: sib.x + sib.width / 2, source: "sibling", targetId: sib.id },
      { pos: sib.x + sib.width, source: "sibling", targetId: sib.id },
    );
    yTargets.push(
      { pos: sib.y, source: "sibling", targetId: sib.id },
      { pos: sib.y + sib.height / 2, source: "sibling", targetId: sib.id },
      { pos: sib.y + sib.height, source: "sibling", targetId: sib.id },
    );
  }

  let bestX = moving.x;
  let bestDx = tolerance + 1;
  let xGuide: LayoutSnapGuide | null = null;
  const movingXAnchors = [
    { offset: 0, val: moving.x },
    { offset: moving.width / 2, val: moving.x + moving.width / 2 },
    { offset: moving.width, val: moving.x + moving.width },
  ];
  for (const anchor of movingXAnchors) {
    for (const target of xTargets) {
      const dist = Math.abs(anchor.val - target.pos);
      if (dist <= tolerance && dist < bestDx) {
        bestDx = dist;
        bestX = target.pos - anchor.offset;
        xGuide = {
          orientation: "vertical",
          positionMm: target.pos,
          source: target.source,
          ...(target.targetId ? { targetId: target.targetId } : {}),
        };
      }
    }
  }

  let bestY = moving.y;
  let bestDy = tolerance + 1;
  let yGuide: LayoutSnapGuide | null = null;
  const movingYAnchors = [
    { offset: 0, val: moving.y },
    { offset: moving.height / 2, val: moving.y + moving.height / 2 },
    { offset: moving.height, val: moving.y + moving.height },
  ];
  for (const anchor of movingYAnchors) {
    for (const target of yTargets) {
      const dist = Math.abs(anchor.val - target.pos);
      if (dist <= tolerance && dist < bestDy) {
        bestDy = dist;
        bestY = target.pos - anchor.offset;
        yGuide = {
          orientation: "horizontal",
          positionMm: target.pos,
          source: target.source,
          ...(target.targetId ? { targetId: target.targetId } : {}),
        };
      }
    }
  }

  // Grid snap fallback when no stronger semantic edge/center snapped
  const grid = options.gridMm ?? 0;
  if (grid > 0) {
    if (!xGuide) {
      const snappedX = Math.round(moving.x / grid) * grid;
      if (Math.abs(snappedX - moving.x) <= tolerance) {
        bestX = snappedX;
        xGuide = { orientation: "vertical", positionMm: snappedX, source: "grid" };
      }
    }
    if (!yGuide) {
      const snappedY = Math.round(moving.y / grid) * grid;
      if (Math.abs(snappedY - moving.y) <= tolerance) {
        bestY = snappedY;
        yGuide = { orientation: "horizontal", positionMm: snappedY, source: "grid" };
      }
    }
  }

  const guides: LayoutSnapGuide[] = [];
  if (xGuide) guides.push(xGuide);
  if (yGuide) guides.push(yGuide);
  return { x: bestX, y: bestY, guides };
}
