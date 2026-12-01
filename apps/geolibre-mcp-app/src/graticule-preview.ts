import type { GeoLibreProject } from "@geolibre/core";
import type { Feature, FeatureCollection, LineString, Point } from "geojson";
import type * as maplibregl from "maplibre-gl";
import { previewI18n } from "./preview-i18n";

const tContent = previewI18n.getFixedT(null, "translation", "mcpPreview.content");

export const GRATICULE_PREVIEW_LINE_SOURCE_ID = "geolibre-preview-graticule-lines";
export const GRATICULE_PREVIEW_LINE_LAYER_ID = "geolibre-preview-graticule-lines-layer";
export const GRATICULE_PREVIEW_LABEL_SOURCE_ID = "geolibre-preview-graticule-labels";
export const GRATICULE_PREVIEW_LABEL_LAYER_ID = "geolibre-preview-graticule-labels-layer";

export type GraticuleLabelFormat = "dd" | "dms";
export type GraticuleLabelEdges = "left-bottom" | "all";
export type GraticuleGridType = "geographic" | "utm" | "mgrs";

export interface PreviewGraticuleSettings {
  gridType: GraticuleGridType;
  spacingMode: "auto" | "fixed";
  spacingDegrees: number;
  lineColor: string;
  lineWidth: number;
  lineOpacity: number;
  lineDashed: boolean;
  showLabels: boolean;
  labelFormat: GraticuleLabelFormat;
  labelEdges: GraticuleLabelEdges;
  labelColor: string;
  labelSize: number;
}

export interface PreviewGraticuleConfig {
  settings: PreviewGraticuleSettings;
  fallbackFromGridType?: "utm" | "mgrs";
}

export const DEFAULT_PREVIEW_GRATICULE_SETTINGS: PreviewGraticuleSettings = {
  gridType: "geographic",
  spacingMode: "auto",
  spacingDegrees: 10,
  lineColor: "#6b7280",
  lineWidth: 1,
  lineOpacity: 0.75,
  lineDashed: false,
  showLabels: true,
  labelFormat: "dd",
  labelEdges: "left-bottom",
  labelColor: "#374151",
  labelSize: 11,
};

const NICE_STEPS = [
  45, 30, 20, 10, 5, 2, 1, 0.5, 0.25, 0.1, 0.05, 0.025, 0.01, 0.005, 0.0025, 0.001,
];
const MAX_GRATICULE_LINES = 2000;
const DENSIFY_SEGMENTS = 24;

/** Whether a plugin id refers to the built-in Graticule plugin. */
export function isGraticulePluginId(pluginId: string): boolean {
  return pluginId === "maplibre-gl-graticule" || pluginId === "maplibre-graticule";
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(trimmed);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  return /^#[0-9a-f]{6}$/.test(trimmed) ? trimmed : null;
}

/** Normalize untrusted graticule plugin settings into safe, clamped values. */
export function normalizePreviewGraticuleSettings(raw: unknown): PreviewGraticuleSettings {
  const input =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_PREVIEW_GRATICULE_SETTINGS;
  const hasIntervalAlias =
    input.spacingDegrees === undefined &&
    typeof input.interval === "number" &&
    Number.isFinite(input.interval) &&
    input.interval > 0;
  const spacingMode =
    input.spacingMode === "fixed"
      ? "fixed"
      : input.spacingMode === "auto"
        ? "auto"
        : hasIntervalAlias
          ? "fixed"
          : d.spacingMode;
  const rawSpacing = hasIntervalAlias ? input.interval : input.spacingDegrees;

  return {
    gridType: input.gridType === "utm" || input.gridType === "mgrs" ? input.gridType : "geographic",
    spacingMode,
    spacingDegrees: clampNumber(rawSpacing, 0.001, 45, d.spacingDegrees),
    lineColor: normalizeHexColor(input.lineColor ?? input.color) ?? d.lineColor,
    lineWidth: clampNumber(input.lineWidth, 0.1, 6, d.lineWidth),
    lineOpacity: clampNumber(input.lineOpacity, 0, 1, d.lineOpacity),
    lineDashed: typeof input.lineDashed === "boolean" ? input.lineDashed : d.lineDashed,
    showLabels: typeof input.showLabels === "boolean" ? input.showLabels : d.showLabels,
    labelFormat: input.labelFormat === "dms" ? "dms" : "dd",
    labelEdges: input.labelEdges === "all" ? "all" : "left-bottom",
    labelColor: normalizeHexColor(input.labelColor) ?? d.labelColor,
    labelSize: clampNumber(input.labelSize, 6, 28, d.labelSize),
  };
}

/** Extract active graticule config from project plugin state, or null when inactive. */
export function extractPreviewGraticuleConfig(
  project: GeoLibreProject,
): PreviewGraticuleConfig | null {
  const activeIds = project.plugins?.activePluginIds ?? [];
  const activeId = activeIds.find(isGraticulePluginId);
  if (!activeId) return null;

  const pluginBlob = project.plugins as
    | (GeoLibreProject["plugins"] & { pluginStates?: Record<string, unknown> })
    | undefined;
  const rawSettings =
    project.plugins?.settings?.[activeId] ??
    project.plugins?.settings?.["maplibre-gl-graticule"] ??
    project.plugins?.settings?.["maplibre-graticule"] ??
    pluginBlob?.pluginStates?.[activeId] ??
    pluginBlob?.pluginStates?.["maplibre-gl-graticule"] ??
    pluginBlob?.pluginStates?.["maplibre-graticule"];

  const settings = normalizePreviewGraticuleSettings(rawSettings);
  return {
    settings,
    ...(settings.gridType !== "geographic" ? { fallbackFromGridType: settings.gridType } : {}),
  };
}

function autoStep(lonSpan: number, latSpan: number): number {
  const span = Math.max(Math.abs(lonSpan), Math.abs(latSpan)) || 0.001;
  for (const step of NICE_STEPS) {
    if (span / step >= 4) return step;
  }
  return NICE_STEPS[NICE_STEPS.length - 1];
}

function decimalsForStep(step: number): number {
  const text = String(step);
  if (text.includes("e") || text.includes("E")) return 4;
  const dot = text.indexOf(".");
  if (dot === -1) return 0;
  return Math.min(4, text.length - dot - 1);
}

function densifyLine(
  fixed: number,
  from: number,
  to: number,
  axis: "lon" | "lat",
): Array<[number, number]> {
  const coords: Array<[number, number]> = [];
  for (let index = 0; index <= DENSIFY_SEGMENTS; index += 1) {
    const value = from + ((to - from) * index) / DENSIFY_SEGMENTS;
    coords.push(axis === "lon" ? [fixed, value] : [value, fixed]);
  }
  return coords;
}

function formatDms(value: number, positive: string, negative: string): string {
  const hemi = value === 0 ? "" : value > 0 ? positive : negative;
  const abs = Math.abs(value);
  let deg = Math.floor(abs);
  let min = Math.floor((abs - deg) * 60);
  let sec = Math.round((abs - deg - min / 60) * 3600);
  if (sec >= 60) {
    sec -= 60;
    min += 1;
  }
  if (min >= 60) {
    min -= 60;
    deg += 1;
  }
  return `${deg}°${String(min).padStart(2, "0")}'${String(sec).padStart(2, "0")}"${hemi}`;
}

export function formatGraticuleLon(
  lon: number,
  step: number,
  format: GraticuleLabelFormat,
): string {
  let normalized = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (Object.is(normalized, -0)) normalized = 0;
  if (format === "dms") return formatDms(normalized, "E", "W");
  const hemi = normalized === 0 ? "" : normalized > 0 ? "E" : "W";
  return `${Math.abs(normalized).toFixed(decimalsForStep(step))}°${hemi}`;
}

export function formatGraticuleLat(
  lat: number,
  step: number,
  format: GraticuleLabelFormat,
): string {
  if (format === "dms") return formatDms(lat, "N", "S");
  const hemi = lat === 0 ? "" : lat > 0 ? "N" : "S";
  return `${Math.abs(lat).toFixed(decimalsForStep(step))}°${hemi}`;
}

function labelFeature(
  lng: number,
  lat: number,
  label: string,
  edge: "bottom" | "top" | "left" | "right",
): Feature<Point> {
  return {
    type: "Feature",
    properties: { label, edge },
    geometry: { type: "Point", coordinates: [lng, lat] },
  };
}

function coarsenStepToCap(requestedStep: number, maxSpan: number): number {
  const minStep = maxSpan / (MAX_GRATICULE_LINES - 1);
  if (requestedStep >= minStep) return requestedStep;
  for (let index = NICE_STEPS.length - 1; index >= 0; index -= 1) {
    if (NICE_STEPS[index] >= minStep) return NICE_STEPS[index];
  }
  return Math.ceil(minStep * 1000) / 1000;
}

/**
 * Pure-math geographic meridian and parallel grid generator for a viewport.
 * Produces zero network requests and handles antimeridian-crossing bounds.
 * When a small fixed spacing would exceed the line cap, widens the effective
 * step so the full viewport stays evenly covered instead of stopping partway.
 */
export function buildGraticuleGeoJson(
  bounds: { west: number; south: number; east: number; north: number },
  settings: PreviewGraticuleSettings,
): {
  lines: FeatureCollection<LineString>;
  labels: FeatureCollection<Point>;
  step: number;
  coarsened: boolean;
} {
  const west = bounds.west;
  const east = bounds.east < west ? bounds.east + 360 : bounds.east;
  const south = Math.max(bounds.south, -85);
  const north = Math.min(bounds.north, 85);
  const maxSpan = Math.max(Math.abs(east - west), Math.abs(north - south));
  const requestedStep =
    settings.spacingMode === "fixed"
      ? Math.max(0.001, settings.spacingDegrees)
      : autoStep(east - west, north - south);
  const step =
    settings.spacingMode === "fixed" && maxSpan > 0
      ? coarsenStepToCap(requestedStep, maxSpan)
      : requestedStep;
  const coarsened = step > requestedStep;

  const lineFeatures: Feature<LineString>[] = [];
  const labelFeatures: Feature<Point>[] = [];
  if (north <= south || east <= west) {
    return {
      lines: { type: "FeatureCollection", features: lineFeatures },
      labels: { type: "FeatureCollection", features: labelFeatures },
      step,
      coarsened: false,
    };
  }

  const showAllEdges = settings.labelEdges === "all";

  const firstLon = Math.ceil(west / step) * step;
  let count = 0;
  for (let lon = firstLon; lon <= east && count < MAX_GRATICULE_LINES; lon += step) {
    lineFeatures.push({
      type: "Feature",
      properties: { axis: "meridian", value: lon },
      geometry: { type: "LineString", coordinates: densifyLine(lon, south, north, "lon") },
    });
    if (settings.showLabels) {
      const text = formatGraticuleLon(lon, step, settings.labelFormat);
      labelFeatures.push(labelFeature(lon, south, text, "bottom"));
      if (showAllEdges) labelFeatures.push(labelFeature(lon, north, text, "top"));
    }
    count += 1;
  }

  const firstLat = Math.ceil(south / step) * step;
  count = 0;
  for (let lat = firstLat; lat <= north && count < MAX_GRATICULE_LINES; lat += step) {
    lineFeatures.push({
      type: "Feature",
      properties: { axis: "parallel", value: lat },
      geometry: { type: "LineString", coordinates: densifyLine(lat, west, east, "lat") },
    });
    if (settings.showLabels) {
      const text = formatGraticuleLat(lat, step, settings.labelFormat);
      labelFeatures.push(labelFeature(west, lat, text, "left"));
      if (showAllEdges) labelFeatures.push(labelFeature(east, lat, text, "right"));
    }
    count += 1;
  }

  return {
    lines: { type: "FeatureCollection", features: lineFeatures },
    labels: { type: "FeatureCollection", features: labelFeatures },
    step,
    coarsened,
  };
}

function findStyleTextFont(map: maplibregl.Map): string[] | null {
  const style = map.getStyle?.();
  if (!style || !style.glyphs || !Array.isArray(style.layers)) return null;
  for (const layer of style.layers) {
    if (layer.type !== "symbol") continue;
    const font = (layer.layout as Record<string, unknown> | undefined)?.["text-font"];
    if (
      Array.isArray(font) &&
      font.length > 0 &&
      font.every((entry) => typeof entry === "string")
    ) {
      return [...(font as string[])];
    }
  }
  return null;
}

export interface AttachGraticuleOptions {
  onNotice?(message: string): void;
}

/** Attach a read-only GeoJSON graticule overlay to a loaded MapLibre map. */
export function attachGraticulePreview(
  map: maplibregl.Map,
  settings: PreviewGraticuleSettings,
  options: AttachGraticuleOptions = {},
): { refresh(): void; dispose(): void } {
  let disposed = false;
  let idlePending = false;
  let reportedNoLabels = false;
  let lastCoarsenedStep: number | null = null;

  const readBounds = (): { west: number; south: number; east: number; north: number } => {
    const b = map.getBounds();
    return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
  };

  const apply = (): boolean => {
    // Check style-definition readiness instead of `isStyleLoaded()`, which also
    // waits on pending tiles/sources in MapLibre 6.20 and can skip initial draws
    // or pan refreshes while remote sources are still loading.
    const style = map.getStyle?.();
    if (!style || !Array.isArray(style.layers)) return false;
    const { lines, labels, step, coarsened } = buildGraticuleGeoJson(readBounds(), settings);
    if (coarsened && lastCoarsenedStep !== step) {
      lastCoarsenedStep = step;
      options.onNotice?.(
        tContent("graticuleSpacingCoarsened", {
          requested: settings.spacingDegrees,
          effective: step,
        }),
      );
    }
    const existingLines = map.getSource(GRATICULE_PREVIEW_LINE_SOURCE_ID) as
      | maplibregl.GeoJSONSource
      | undefined;
    if (existingLines && typeof existingLines.setData === "function") {
      existingLines.setData(lines);
    } else {
      map.addSource(GRATICULE_PREVIEW_LINE_SOURCE_ID, { type: "geojson", data: lines });
    }
    if (!map.getLayer(GRATICULE_PREVIEW_LINE_LAYER_ID)) {
      map.addLayer({
        id: GRATICULE_PREVIEW_LINE_LAYER_ID,
        type: "line",
        source: GRATICULE_PREVIEW_LINE_SOURCE_ID,
        paint: {
          "line-color": settings.lineColor,
          "line-width": settings.lineWidth,
          "line-opacity": settings.lineOpacity,
          ...(settings.lineDashed ? { "line-dasharray": [4, 3] } : {}),
        },
      });
    }

    const textFont = settings.showLabels ? findStyleTextFont(map) : null;
    if (textFont) {
      const existingLabels = map.getSource(GRATICULE_PREVIEW_LABEL_SOURCE_ID) as
        | maplibregl.GeoJSONSource
        | undefined;
      if (existingLabels && typeof existingLabels.setData === "function") {
        existingLabels.setData(labels);
      } else {
        map.addSource(GRATICULE_PREVIEW_LABEL_SOURCE_ID, { type: "geojson", data: labels });
      }
      if (!map.getLayer(GRATICULE_PREVIEW_LABEL_LAYER_ID)) {
        map.addLayer({
          id: GRATICULE_PREVIEW_LABEL_LAYER_ID,
          type: "symbol",
          source: GRATICULE_PREVIEW_LABEL_SOURCE_ID,
          layout: {
            "text-field": ["get", "label"],
            "text-font": textFont,
            "text-size": settings.labelSize,
            "text-allow-overlap": false,
          },
          paint: {
            "text-color": settings.labelColor,
            "text-halo-color": "#ffffff",
            "text-halo-width": 1.25,
          },
        });
      }
    } else if (settings.showLabels && !reportedNoLabels) {
      reportedNoLabels = true;
      options.onNotice?.(tContent("graticuleLabelsUnavailable"));
    }
    return true;
  };

  const onIdleRetry = (): void => {
    idlePending = false;
    map.off("idle", onIdleRetry);
    if (!disposed) onMoveEnd();
  };

  const scheduleDeferredRefresh = (): void => {
    if (disposed || idlePending) return;
    idlePending = true;
    map.on("idle", onIdleRetry);
  };

  const onMoveEnd = (): void => {
    if (disposed) return;
    try {
      if (!apply()) scheduleDeferredRefresh();
    } catch {
      scheduleDeferredRefresh();
    }
  };

  onMoveEnd();
  map.on("moveend", onMoveEnd);

  return {
    refresh: onMoveEnd,
    dispose() {
      disposed = true;
      map.off("moveend", onMoveEnd);
      if (idlePending) {
        idlePending = false;
        map.off("idle", onIdleRetry);
      }
      try {
        if (map.getLayer(GRATICULE_PREVIEW_LABEL_LAYER_ID)) {
          map.removeLayer(GRATICULE_PREVIEW_LABEL_LAYER_ID);
        }
        if (map.getSource(GRATICULE_PREVIEW_LABEL_SOURCE_ID)) {
          map.removeSource(GRATICULE_PREVIEW_LABEL_SOURCE_ID);
        }
        if (map.getLayer(GRATICULE_PREVIEW_LINE_LAYER_ID)) {
          map.removeLayer(GRATICULE_PREVIEW_LINE_LAYER_ID);
        }
        if (map.getSource(GRATICULE_PREVIEW_LINE_SOURCE_ID)) {
          map.removeSource(GRATICULE_PREVIEW_LINE_SOURCE_ID);
        }
      } catch {
        // Map may already be torn down.
      }
    },
  };
}
