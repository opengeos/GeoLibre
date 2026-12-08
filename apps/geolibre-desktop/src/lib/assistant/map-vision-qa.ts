/**
 * Visual cartography and QA feedback loop for GeoLibre's AI Assistant.
 *
 * Captures the rendered map canvas as a bounded PNG screenshot and computes
 * deterministic cartographic diagnostics (basemap contrast, clipped/off-screen
 * extents, label crowding, non-geographic CRS misalignment, and layer occlusion)
 * so the assistant can inspect its own output and iteratively refine styling,
 * labels, and camera framing.
 */

import {
  detectNonGeographicCoordinates,
  geoArrowToFeatureCollection,
  resolveLayerGeoArrow,
  styleValue,
  type GeoLibreLayer,
} from "@geolibre/core";
import { getLayerBounds, type MapEngine } from "@geolibre/map";
import type { FeatureCollection } from "geojson";

function layerFeatureCount(layer: GeoLibreLayer): number {
  if (layer.geojson) return layer.geojson.features.length;
  return resolveLayerGeoArrow(layer)?.featureCount ?? 0;
}

function layerFeatureCollection(layer: GeoLibreLayer): FeatureCollection | null {
  if (layer.geojson) return layer.geojson;
  const batch = resolveLayerGeoArrow(layer);
  return batch ? (geoArrowToFeatureCollection(batch) as FeatureCollection) : null;
}

export type CartographyQaSeverity = "warning" | "error";

export type CartographyQaCode =
  | "low-contrast"
  | "off-screen"
  | "clipped-extent"
  | "label-crowding"
  | "crs-misaligned"
  | "layer-occlusion";

export interface CartographyQaIssue {
  code: CartographyQaCode;
  severity: CartographyQaSeverity;
  layerId: string;
  layerName: string;
  message: string;
  suggestion: string;
}

export interface CartographyQaReport {
  status: "pass" | "warnings";
  basemapTone: "dark" | "light";
  viewport: [number, number, number, number] | null;
  zoom: number | null;
  visibleLayerCount: number;
  issues: CartographyQaIssue[];
}

export interface CapturedMapView {
  /** Base64-encoded PNG data URL when canvas capture succeeded, else null. */
  imageDataUrl: string | null;
  width: number;
  height: number;
  qa: CartographyQaReport;
}

const DARK_BASEMAP_HINTS = [
  "dark",
  "night",
  "black",
  "satellite",
  "imagery",
  "hybrid",
  "midnight",
  "shadow",
];

/** Classify a basemap style URL as dark or light for contrast auditing. */
export function inferBasemapTone(basemapStyleUrl: string): "dark" | "light" {
  const lower = basemapStyleUrl.toLowerCase();
  return DARK_BASEMAP_HINTS.some((hint) => lower.includes(hint)) ? "dark" : "light";
}

/** Parse a `#rgb` or `#rrggbb` hex string into `[r, g, b]` in `[0, 255]`. */
export function parseHexColor(color: string | undefined): [number, number, number] | null {
  if (typeof color !== "string") return null;
  const trimmed = color.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (short) {
    const [r, g, b] = short[1].split("").map((c) => Number.parseInt(c + c, 16));
    return [r, g, b];
  }
  const full = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (!full) return null;
  const value = Number.parseInt(full[1], 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** WCAG 2.1 relative luminance for an sRGB triple. */
export function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG 2.1 contrast ratio in `[1, 21]` between two hex colors, or `null` if unparseable. */
export function hexContrastRatio(a: string | undefined, b: string | undefined): number | null {
  const rgbA = parseHexColor(a);
  const rgbB = parseHexColor(b);
  if (!rgbA || !rgbB) return null;
  const lumA = relativeLuminance(rgbA);
  const lumB = relativeLuminance(rgbB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Compute overlap fraction of `layerBounds` inside `viewport`, handling antimeridian wrapping and 1D line extents. */
function boundsOverlapRatio(
  layerBounds: [number, number, number, number],
  viewport: [number, number, number, number],
): number {
  const [rawLw, ls, rawLe, ln] = layerBounds;
  const [vw, vs, ve, vn] = viewport;

  // Test the layer extent shifted by -360, 0, +360 degrees so layers visible across the antimeridian are not marked off-screen.
  const lwSpan = Math.max(0, rawLe - rawLw);
  const lhSpan = Math.max(0, ln - ls);
  const iy0 = Math.max(ls, vs);
  const iy1 = Math.min(ln, vn);
  if (iy1 < iy0) return 0;

  let best = 0;
  for (const shift of [-360, 0, 360]) {
    const lw = rawLw + shift;
    const le = rawLe + shift;
    const ix0 = Math.max(lw, vw);
    const ix1 = Math.min(le, ve);
    if (ix1 < ix0) continue;

    let ratio: number;
    if (lwSpan === 0 && lhSpan === 0) {
      ratio = 1; // Single point inside viewport
    } else if (lwSpan === 0) {
      ratio = (iy1 - iy0) / lhSpan; // Vertical line extent
    } else if (lhSpan === 0) {
      ratio = (ix1 - ix0) / lwSpan; // Horizontal line extent
    } else {
      ratio = ((ix1 - ix0) * (iy1 - iy0)) / (lwSpan * lhSpan);
    }
    if (ratio > best) best = ratio;
  }
  return Math.min(1, best);
}

function dominantGeometryKind(layer: GeoLibreLayer): "polygon" | "point-or-line" | "other" {
  const metaType =
    typeof layer.metadata?.geometryType === "string"
      ? layer.metadata.geometryType.toLowerCase()
      : null;
  if (metaType === "polygon" || metaType === "multipolygon") return "polygon";
  if (metaType === "point" || metaType === "line" || metaType === "linestring") {
    return "point-or-line";
  }
  const sample = layer.geojson?.features?.[0]?.geometry?.type;
  if (sample === "Polygon" || sample === "MultiPolygon") return "polygon";
  if (
    sample === "Point" ||
    sample === "MultiPoint" ||
    sample === "LineString" ||
    sample === "MultiLineString"
  ) {
    return "point-or-line";
  }
  const batch = resolveLayerGeoArrow(layer);
  if (batch) {
    if (batch.geometryType === "Polygon") return "polygon";
    if (batch.geometryType === "Point" || batch.geometryType === "LineString") {
      return "point-or-line";
    }
  }
  return "other";
}

function isPolygonDominant(layer: GeoLibreLayer): boolean {
  return dominantGeometryKind(layer) === "polygon";
}

function isPointOrLineDominant(layer: GeoLibreLayer): boolean {
  return dominantGeometryKind(layer) === "point-or-line";
}

/**
 * Audit visible layers, styles, labels, CRS validity, and viewport framing to
 * produce actionable cartographic QA diagnostics.
 */
export function runCartographyQaAudit(options: {
  layers: readonly GeoLibreLayer[];
  basemapStyleUrl: string;
  viewport: [number, number, number, number] | null;
  zoom: number | null;
}): CartographyQaReport {
  const basemapTone = inferBasemapTone(options.basemapStyleUrl);
  const basemapReferenceHex = basemapTone === "dark" ? "#1a1f2e" : "#f3f4f6";
  const visibleLayers = options.layers.filter((l) => l.visible && l.opacity > 0);
  const issues: CartographyQaIssue[] = [];

  for (let idx = 0; idx < visibleLayers.length; idx++) {
    const layer = visibleLayers[idx];

    // 1. Basemap contrast audit (single-symbol vector layers)
    if (layer.type === "geojson" && layer.style.vectorStyleMode === "single") {
      const fill = styleValue(layer.style, "fillColor");
      const stroke = styleValue(layer.style, "strokeColor");
      const fillRatio = hexContrastRatio(fill, basemapReferenceHex);
      const strokeRatio = hexContrastRatio(stroke, basemapReferenceHex);
      const bestRatio = Math.max(fillRatio ?? 0, strokeRatio ?? 0);
      if (fillRatio !== null && bestRatio < 2.2) {
        const recommendedStroke = basemapTone === "dark" ? "#f8fafc" : "#0f172a";
        issues.push({
          code: "low-contrast",
          severity: "warning",
          layerId: layer.id,
          layerName: layer.name,
          message: `Layer "${layer.name}" has low contrast (${bestRatio.toFixed(2)}:1) against the ${basemapTone} basemap.`,
          suggestion: `Increase contrast with a brighter fill or stroke such as ${recommendedStroke}.`,
        });
      }
    }

    // 2. Non-geographic CRS misalignment audit
    if (layer.type === "geojson") {
      const fc = layerFeatureCollection(layer);
      if (fc) {
        const offRange = detectNonGeographicCoordinates(fc);
        if (offRange) {
          issues.push({
            code: "crs-misaligned",
            severity: "error",
            layerId: layer.id,
            layerName: layer.name,
            message: `Layer "${layer.name}" contains non-geographic coordinates (max |x|=${Math.round(offRange.maxAbsX)}, max |y|=${Math.round(offRange.maxAbsY)}).`,
            suggestion: "Reproject the layer to EPSG:4326 or verify its source CRS.",
          });
        }
      }
    }

    // 3. Extent clipping / off-screen audit
    if (options.viewport) {
      const layerBounds = getLayerBounds(layer);
      if (layerBounds) {
        const overlap = boundsOverlapRatio(layerBounds, options.viewport);
        if (overlap === 0) {
          issues.push({
            code: "off-screen",
            severity: "warning",
            layerId: layer.id,
            layerName: layer.name,
            message: `Visible layer "${layer.name}" lies completely outside the current map viewport.`,
            suggestion: `Call zoom_to with layer="${layer.id}" to frame it.`,
          });
        } else if (overlap < 0.35) {
          issues.push({
            code: "clipped-extent",
            severity: "warning",
            layerId: layer.id,
            layerName: layer.name,
            message: `Only ${Math.round(overlap * 100)}% of layer "${layer.name}" is visible in the current viewport.`,
            suggestion: `Call zoom_to with layer="${layer.id}" or zoom out to show the full extent.`,
          });
        }
      }
    }

    // 4. Label crowding / collision risk audit
    const labels = styleValue(layer.style, "labels");
    const labelProperty = labels?.enabled ? labels.field : undefined;
    const featureCount = layerFeatureCount(layer);
    if (
      typeof labelProperty === "string" &&
      labelProperty.trim().length > 0 &&
      featureCount >= 80 &&
      (options.zoom === null || options.zoom < 9)
    ) {
      const labelMinZoom = labels?.minZoom;
      if (typeof labelMinZoom !== "number" || labelMinZoom < 8) {
        issues.push({
          code: "label-crowding",
          severity: "warning",
          layerId: layer.id,
          layerName: layer.name,
          message: `Layer "${layer.name}" labels ${featureCount.toLocaleString()} features at zoom ${options.zoom?.toFixed(1) ?? "?"} without a high labels.minZoom.`,
          suggestion:
            "Set labels.minZoom >= 9 or enable point clustering to prevent label collisions.",
        });
      }
    }

    // 5. Layer occlusion audit (opaque polygon drawn above points/lines)
    if (
      layer.type === "geojson" &&
      isPolygonDominant(layer) &&
      layer.opacity * (styleValue(layer.style, "fillOpacity") ?? 0.5) >= 0.85
    ) {
      const occludedLower = visibleLayers.slice(0, idx).find(isPointOrLineDominant);
      if (occludedLower) {
        issues.push({
          code: "layer-occlusion",
          severity: "warning",
          layerId: layer.id,
          layerName: layer.name,
          message: `Opaque polygon layer "${layer.name}" sits above "${occludedLower.name}" and may obscure it.`,
          suggestion: `Reduce fillOpacity below 0.5 or move "${layer.name}" below "${occludedLower.name}".`,
        });
      }
    }
  }

  return {
    status: issues.length === 0 ? "pass" : "warnings",
    basemapTone,
    viewport: options.viewport,
    zoom: options.zoom,
    visibleLayerCount: visibleLayers.length,
    issues,
  };
}

/**
 * Capture the live map canvas (optionally downscaled to `maxWidth` px) and run
 * {@link runCartographyQaAudit} in one tool call.
 */
export function captureMapViewWithDiagnostics(options: {
  controller: MapEngine | null;
  layers: readonly GeoLibreLayer[];
  basemapStyleUrl: string;
  maxWidth?: number;
  includeImage?: boolean;
}): CapturedMapView {
  const maxWidth = Math.max(128, Math.min(2048, options.maxWidth ?? 1024));
  const includeImage = options.includeImage ?? false;
  const map = options.controller?.getMap() ?? null;

  let viewport: [number, number, number, number] | null = null;
  let zoom: number | null = null;
  let imageDataUrl: string | null = null;
  let width = 0;
  let height = 0;

  if (map) {
    try {
      const bounds = map.getBounds();
      if (bounds) {
        viewport = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()];
      }
      const z = map.getZoom();
      if (Number.isFinite(z)) zoom = z;
    } catch {
      // Non-MapLibre or unmounted engine fallback
    }
  } else if (options.controller) {
    try {
      const view = options.controller.readView();
      if (view && Number.isFinite(view.zoom)) {
        zoom = view.zoom;
      }
      const extent = options.controller.getViewBounds();
      if (extent) {
        viewport = extent;
      }
    } catch {
      // Fallback engine view unavailable
    }
  }

  if (map && includeImage) {
    try {
      const canvas = map.getCanvas();
      if (canvas && canvas.width > 0 && canvas.height > 0) {
        width = canvas.width;
        height = canvas.height;
        if (width > maxWidth) {
          if (typeof document !== "undefined") {
            const scale = maxWidth / width;
            const targetW = Math.round(width * scale);
            const targetH = Math.max(1, Math.round(height * scale));
            const offscreen = document.createElement("canvas");
            offscreen.width = targetW;
            offscreen.height = targetH;
            const ctx = offscreen.getContext("2d");
            if (ctx) {
              ctx.drawImage(canvas, 0, 0, targetW, targetH);
              imageDataUrl = offscreen.toDataURL("image/png");
              width = targetW;
              height = targetH;
            }
          }
        } else {
          imageDataUrl = canvas.toDataURL("image/png");
        }
      }
    } catch {
      // Cross-origin tainted canvas or headless test environment without WebGL
      imageDataUrl = null;
    }
  }

  const qa = runCartographyQaAudit({
    layers: options.layers,
    basemapStyleUrl: options.basemapStyleUrl,
    viewport,
    zoom,
  });

  return { imageDataUrl, width, height, qa };
}
