/**
 * Linked brushing and viewport-reactive spatial filtering for Dashboard widgets.
 *
 * Pure, framework-free state and filtering utilities so histogram range brushes,
 * bar category clicks, selector chips, and map viewport bounds compose cleanly
 * across all widgets on a layer and map feature highlights without mutating
 * saved project state.
 */

import type { GeoArrowBrushPredicate, MapExtent } from "@geolibre/map";
import type { Feature, Geometry } from "geojson";
import type { CategorySelection, ChartRow } from "./attribute-charts";

/** Label `computeBar` uses for null/undefined/empty values. */
export const BLANK_CATEGORY_LABEL = "(blank)";

/** Numeric range brush produced by dragging across histogram bins or a timeline. */
export interface RangeBrush {
  readonly field: string;
  readonly min: number;
  readonly max: number;
  /** Whether `max` is inclusive (default `true`; interior histogram bins use `false` for `[x0, x1)`). */
  readonly inclusiveMax?: boolean;
}

/** Per-widget active brush state inside the dashboard. */
export type DashboardWidgetBrush =
  | {
      readonly kind: "range";
      readonly layerId: string;
      readonly field: string;
      readonly min: number;
      readonly max: number;
      readonly inclusiveMax?: boolean;
    }
  | {
      readonly kind: "category";
      readonly layerId: string;
      readonly field: string;
      readonly values: readonly string[];
    };

/** Chart row extended with optional stable feature id and precomputed 2D bbox. */
export interface SpatialChartRow extends ChartRow {
  readonly featureId?: string;
  readonly bbox?: readonly [minX: number, minY: number, maxX: number, maxY: number] | null;
}

/**
 * Compute `[minX, minY, maxX, maxY]` for any GeoJSON geometry, or `null` when
 * the geometry has no finite coordinates.
 */
export function computeGeometryBBox(
  geometry: Geometry | null | undefined,
): readonly [number, number, number, number] | null {
  if (!geometry) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const visitCoord = (coord: readonly number[]) => {
    const x = coord[0];
    const y = coord[1];
    if (Number.isFinite(x) && Number.isFinite(y)) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  };

  const visit = (geom: Geometry) => {
    switch (geom.type) {
      case "Point":
        visitCoord(geom.coordinates);
        break;
      case "MultiPoint":
      case "LineString":
        for (const c of geom.coordinates) visitCoord(c);
        break;
      case "MultiLineString":
      case "Polygon":
        for (const ring of geom.coordinates) {
          for (const c of ring) visitCoord(c);
        }
        break;
      case "MultiPolygon":
        for (const poly of geom.coordinates) {
          for (const ring of poly) {
            for (const c of ring) visitCoord(c);
          }
        }
        break;
      case "GeometryCollection":
        for (const child of geom.geometries) visit(child);
        break;
    }
  };

  visit(geometry);
  return minX <= maxX && minY <= maxY ? [minX, minY, maxX, maxY] : null;
}

function normalizeLon(lon: number): number {
  let wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (wrapped === -180 && lon > 0) wrapped = 180;
  return wrapped;
}

/**
 * True when a feature's `[minX, minY, maxX, maxY]` bbox intersects a map
 * viewport {@link MapExtent} (`[west, south, east, north]`), handling
 * antimeridian-wrapping extents in both directions (`west < -180`, `east > 180`,
 * or `west > east`).
 */
export function bboxIntersectsExtent(
  bbox: readonly [number, number, number, number],
  extent: MapExtent,
): boolean {
  const [minX, minY, maxX, maxY] = bbox;
  const [west, south, east, north] = extent;

  if (maxY < south || minY > north) return false;
  if (east - west >= 360) return true;

  const w = normalizeLon(west);
  const e = normalizeLon(east);
  const overlapsLon = (lo: number, hi: number): boolean => {
    if (w > e) {
      // Antimeridian wrap covers [w, 180] U [-180, e]
      return hi >= w || lo <= e;
    }
    return hi >= w && lo <= e;
  };
  if (overlapsLon(minX, maxX)) return true;
  // Treat +180 and -180 seam coordinates equivalently.
  if (minX === 180 && maxX === 180 && overlapsLon(-180, -180)) return true;
  if (minX === -180 && maxX === -180 && overlapsLon(180, 180)) return true;
  return false;
}

/**
 * Derive a stable feature identifier matching GeoLibre's highlight/identify
 * contract (`String(feature.id ?? index)`), preserving explicit `""` IDs.
 */
export function resolveFeatureHighlightId(feature: Feature, index: number): string {
  return String(feature.id ?? index);
}

function toStrictNumeric(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

/**
 * Filter spatial chart rows by an optional map viewport extent, category
 * selections (from selector widgets and clicked bar charts, including
 * `"(blank)"`), and numeric range brushes (from dragged histogram ranges).
 */
export function filterSpatialRows<T extends SpatialChartRow>(
  rows: readonly T[],
  options: {
    extent?: MapExtent | null;
    selections?: readonly CategorySelection[];
    rangeBrushes?: readonly RangeBrush[];
  },
): T[] {
  const { extent, selections = [], rangeBrushes = [] } = options;
  const activeCategories = selections
    .filter((sel) => sel.values.length > 0)
    .map((sel) => ({ field: sel.field, set: new Set(sel.values) }));

  if (!extent && activeCategories.length === 0 && rangeBrushes.length === 0) {
    return [...rows];
  }

  return rows.filter((row) => {
    if (extent && row.bbox && !bboxIntersectsExtent(row.bbox, extent)) {
      return false;
    }
    for (const cat of activeCategories) {
      const raw = row.properties[cat.field];
      const text = raw === null || raw === undefined ? "" : String(raw);
      // Match computeBar's exact blank-bucketing rule: only null, undefined, or "" (not whitespace).
      const isBlank = text === "";
      if (!cat.set.has(text) && !(isBlank && cat.set.has(BLANK_CATEGORY_LABEL))) {
        return false;
      }
    }
    for (const range of rangeBrushes) {
      const num = toStrictNumeric(row.properties[range.field]);
      const inclusiveMax = range.inclusiveMax ?? true;
      if (num === null || num < range.min || (inclusiveMax ? num > range.max : num >= range.max)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Convert active dashboard brushes (plus optional viewport extent) for one
 * layer into {@link GeoArrowBrushPredicate}s ready for zero-copy GPU filtering.
 */
export function toGeoArrowBrushPredicates(
  brushes: readonly DashboardWidgetBrush[],
  layerId: string,
  extent?: MapExtent | null,
): GeoArrowBrushPredicate[] {
  const predicates: GeoArrowBrushPredicate[] = [];
  if (extent) {
    predicates.push({ kind: "bbox", bounds: extent });
  }
  for (const brush of brushes) {
    if (brush.layerId !== layerId) continue;
    if (brush.kind === "range") {
      predicates.push({
        kind: "range",
        field: brush.field,
        min: Math.min(brush.min, brush.max),
        max: Math.max(brush.min, brush.max),
        ...(brush.inclusiveMax !== undefined ? { inclusiveMax: brush.inclusiveMax } : {}),
      });
    } else if (brush.values.length > 0) {
      predicates.push({
        kind: "category",
        field: brush.field,
        values: brush.values,
      });
    }
  }
  return predicates;
}

/**
 * Collect the matching feature IDs for one layer under the active brushes so
 * the map engine can cross-highlight them via `engine.highlightFeature(...)`.
 */
export function collectBrushedFeatureIds(
  rows: readonly SpatialChartRow[],
  options: {
    extent?: MapExtent | null;
    selections?: readonly CategorySelection[];
    rangeBrushes?: readonly RangeBrush[];
    maxIds?: number;
  },
): string[] {
  const matched = filterSpatialRows(rows, options);
  const limit = options.maxIds ?? 5000;
  const ids: string[] = [];
  for (let i = 0; i < matched.length && ids.length < limit; i++) {
    const id = matched[i].featureId;
    if (id !== undefined) ids.push(id);
  }
  return ids;
}
