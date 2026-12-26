/**
 * Workflow helpers connecting `@geolibre/core`'s analytical change-detection
 * engine (`computeSpectralChangeStats`, `computeClassTransitionMatrix`,
 * `extractChangePolygons`) to store layers in the Change Detection UI dialog.
 */

import {
  computeClassTransitionMatrix,
  computeSpectralChangeStats,
  earthAreaToBody,
  extractChangePolygons,
  type ClassTransitionMatrix,
  type SpectralChangeStats,
} from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry, Polygon, Position } from "geojson";

export type BoundsTuple = readonly [west: number, south: number, east: number, north: number];

export interface ContinuousChangeDetectionResult {
  readonly stats: SpectralChangeStats;
  readonly polygons: FeatureCollection<Polygon>;
  readonly width: number;
  readonly height: number;
  readonly bounds: BoundsTuple;
  readonly cellAreaSqm: number;
}

export interface ClassTransitionWorkflowResult {
  readonly matrix: ClassTransitionMatrix;
  readonly width: number;
  readonly height: number;
  readonly bounds: BoundsTuple;
  readonly cellAreaSqm: number;
}

function walkPositions(geometry: Geometry | null, visit: (pos: Position) => void): void {
  if (!geometry) return;
  switch (geometry.type) {
    case "Point":
      visit(geometry.coordinates);
      break;
    case "MultiPoint":
    case "LineString":
      for (const p of geometry.coordinates) visit(p);
      break;
    case "MultiLineString":
    case "Polygon":
      for (const ring of geometry.coordinates) {
        for (const p of ring) visit(p);
      }
      break;
    case "MultiPolygon":
      for (const poly of geometry.coordinates) {
        for (const ring of poly) {
          for (const p of ring) visit(p);
        }
      }
      break;
    case "GeometryCollection":
      for (const g of geometry.geometries) walkPositions(g, visit);
      break;
  }
}

function featureBounds(feature: Feature<Geometry | null>): BoundsTuple | null {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  walkPositions(feature.geometry, (pos) => {
    const lng = pos[0];
    const lat = pos[1];
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
    if (lng < west) west = lng;
    if (lng > east) east = lng;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  });
  if (!Number.isFinite(west) || !Number.isFinite(south)) return null;
  return [west, south, east, north];
}

/** Compute the union geographic bounding box across one or more feature arrays. */
export function computeFeaturesBounds(
  featureGroups: ReadonlyArray<ReadonlyArray<Feature<Geometry | null>>>,
): BoundsTuple | null {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const group of featureGroups) {
    for (const f of group) {
      const b = featureBounds(f);
      if (!b) continue;
      if (b[0] < west) west = b[0];
      if (b[1] < south) south = b[1];
      if (b[2] > east) east = b[2];
      if (b[3] > north) north = b[3];
    }
  }
  if (!Number.isFinite(west) || !Number.isFinite(south)) return null;
  // Pad degenerate point/line extents so grid rasterization has positive width/height.
  const padX = east === west ? 0.01 : 0;
  const padY = north === south ? 0.01 : 0;
  return [west - padX, south - padY, east + padX, north + padY];
}

/** List all numeric attribute names present in a feature array. */
export function extractNumericFields(features: ReadonlyArray<Feature<Geometry | null>>): string[] {
  const numeric = new Set<string>();
  const sampleLimit = Math.min(features.length, 500);
  for (let i = 0; i < sampleLimit; i++) {
    const props = features[i].properties;
    if (!props) continue;
    for (const [key, value] of Object.entries(props)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        numeric.add(key);
      } else if (
        typeof value === "string" &&
        value.trim() !== "" &&
        Number.isFinite(Number(value))
      ) {
        numeric.add(key);
      }
    }
  }
  return [...numeric].sort();
}

/** Approximate single-pixel area on the active body in square meters, at the bbox mid-latitude. */
export function computeApproximateCellAreaSqm(
  bounds: BoundsTuple,
  width: number,
  height: number,
): number {
  const [west, south, east, north] = bounds;
  const midLatRad = (((south + north) / 2) * Math.PI) / 180;
  const metersPerDegLat = 111_320;
  const metersPerDegLng = Math.max(1, Math.cos(midLatRad) * 111_320);
  const cellW = (Math.abs(east - west) / Math.max(1, width)) * metersPerDegLng;
  const cellH = (Math.abs(north - south) / Math.max(1, height)) * metersPerDegLat;
  return Math.max(1, earthAreaToBody(cellW * cellH));
}

const MAX_RASTERIZE_CELL_CHECKS = 2_000_000;
const MAX_RASTERIZE_VERTEX_OPS = 40_000_000;

interface RasterizeBudget {
  cellChecks: number;
  vertexOps: number;
}

function pointInRing(
  x: number,
  y: number,
  ring: readonly Position[],
  budget: RasterizeBudget,
): boolean {
  budget.vertexOps += ring.length;
  if (budget.vertexOps > MAX_RASTERIZE_VERTEX_OPS) {
    throw new Error(
      "Change detection rasterization exceeded the complexity budget. Try lowering the grid resolution or filtering to fewer features.",
    );
  }
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-15) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygonRings(
  x: number,
  y: number,
  rings: readonly (readonly Position[])[],
  budget: RasterizeBudget,
): boolean {
  if (rings.length === 0 || !pointInRing(x, y, rings[0], budget)) return false;
  for (let h = 1; h < rings.length; h++) {
    if (pointInRing(x, y, rings[h], budget)) return false;
  }
  return true;
}

/**
 * Rasterize a feature array's numeric attribute onto a regular `width x height`
 * grid over `bounds`. For `Polygon` and `MultiPolygon` features, grid cells are
 * tested by cell-center point-in-polygon (respecting holes) so adjacent
 * non-rectangular shapes do not bleed across their bounding boxes; tiny polygons
 * that fall strictly between cell centers still populate their centroid cell.
 */
export function rasterizeFeatureFieldToGrid(
  features: ReadonlyArray<Feature<Geometry | null>>,
  field: string,
  width: number,
  height: number,
  bounds: BoundsTuple,
  mode: "continuous",
): Float32Array;
export function rasterizeFeatureFieldToGrid(
  features: ReadonlyArray<Feature<Geometry | null>>,
  field: string,
  width: number,
  height: number,
  bounds: BoundsTuple,
  mode: "discrete",
): Float64Array;
export function rasterizeFeatureFieldToGrid(
  features: ReadonlyArray<Feature<Geometry | null>>,
  field: string,
  width: number,
  height: number,
  bounds: BoundsTuple,
  mode: "continuous" | "discrete",
): Float32Array | Float64Array;
export function rasterizeFeatureFieldToGrid(
  features: ReadonlyArray<Feature<Geometry | null>>,
  field: string,
  width: number,
  height: number,
  bounds: BoundsTuple,
  mode: "continuous" | "discrete",
): Float32Array | Float64Array {
  const total = width * height;
  // Discrete mode uses Float64Array so integer class codes above 2^24
  // (e.g. 16777216 vs 16777217) retain exact integer precision while still
  // supporting NaN for NoData cells.
  const grid = mode === "discrete" ? new Float64Array(total) : new Float32Array(total);
  grid.fill(Number.NaN);
  const counts = mode === "continuous" ? new Uint32Array(total) : null;
  const [west, south, east, north] = bounds;
  const spanX = Math.max(1e-9, east - west);
  const spanY = Math.max(1e-9, north - south);
  const cellW = spanX / width;
  const cellH = spanY / height;

  const writeCell = (idx: number, val: number, seenByFeature: Set<number>): void => {
    if (seenByFeature.has(idx)) return;
    seenByFeature.add(idx);
    if (mode === "continuous" && counts) {
      if (counts[idx] === 0) {
        grid[idx] = val;
        counts[idx] = 1;
      } else {
        const c = counts[idx] + 1;
        grid[idx] = grid[idx] + (val - grid[idx]) / c;
        counts[idx] = c;
      }
    } else {
      grid[idx] = val;
    }
  };

  const budget: RasterizeBudget = { cellChecks: 0, vertexOps: 0 };

  const clampCol = (lng: number): number =>
    Math.max(0, Math.min(width - 1, Math.floor(((lng - west) / spanX) * width)));
  const clampRow = (lat: number): number =>
    Math.max(0, Math.min(height - 1, Math.floor(((north - lat) / spanY) * height)));

  const rasterizeLine = (
    coords: readonly Position[],
    val: number,
    seenByFeature: Set<number>,
  ): void => {
    for (let i = 0; i < coords.length - 1; i++) {
      const a = coords[i];
      const b = coords[i + 1];
      if (!a || !b) continue;
      const c0 = clampCol(a[0]);
      const r0 = clampRow(a[1]);
      const c1 = clampCol(b[0]);
      const r1 = clampRow(b[1]);
      const steps = Math.max(1, Math.abs(c1 - c0), Math.abs(r1 - r0));
      for (let s = 0; s <= steps; s++) {
        budget.cellChecks += 1;
        if (budget.cellChecks > MAX_RASTERIZE_CELL_CHECKS) {
          throw new Error(
            "Change detection rasterization exceeded the cell budget. Try lowering the grid resolution or filtering to fewer features.",
          );
        }
        const t = s / steps;
        const col = Math.round(c0 + (c1 - c0) * t);
        const row = Math.round(r0 + (r1 - r0) * t);
        writeCell(row * width + col, val, seenByFeature);
      }
    }
  };

  const rasterizePolygonRings = (
    rings: readonly (readonly Position[])[],
    val: number,
    seenByFeature: Set<number>,
  ): void => {
    const b = featureBounds({
      type: "Feature",
      geometry: { type: "Polygon", coordinates: rings as Position[][] },
      properties: null,
    });
    if (!b) return;
    const minCol = clampCol(b[0]);
    const maxCol = clampCol(b[2]);
    const minRow = clampRow(b[3]);
    const maxRow = clampRow(b[1]);
    let matchedAny = false;
    for (let row = minRow; row <= maxRow; row++) {
      const cellLat = north - (row + 0.5) * cellH;
      for (let col = minCol; col <= maxCol; col++) {
        budget.cellChecks += 1;
        if (budget.cellChecks > MAX_RASTERIZE_CELL_CHECKS) {
          throw new Error(
            "Change detection rasterization exceeded the cell budget. Try lowering the grid resolution or filtering to fewer features.",
          );
        }
        const cellLng = west + (col + 0.5) * cellW;
        if (!pointInPolygonRings(cellLng, cellLat, rings, budget)) continue;
        matchedAny = true;
        writeCell(row * width + col, val, seenByFeature);
      }
    }
    // Fallback for sub-cell or thin concave polygon parts whose interior misses
    // all cell centers: stamp the cell containing the lexicographically smallest
    // finite exterior vertex so the fallback is invariant to ring rotation and
    // guaranteed to intersect the polygon part.
    if (!matchedAny) {
      let anchor: Position | undefined;
      for (const pt of rings[0] ?? []) {
        if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
        if (!anchor || pt[0] < anchor[0] || (pt[0] === anchor[0] && pt[1] < anchor[1])) {
          anchor = pt;
        }
      }
      if (anchor) {
        writeCell(clampRow(anchor[1]) * width + clampCol(anchor[0]), val, seenByFeature);
      }
    }
  };

  const rasterizeGeometry = (
    geometry: Geometry | null,
    val: number,
    seenByFeature: Set<number>,
  ): void => {
    if (!geometry) return;
    switch (geometry.type) {
      case "Point": {
        const [lng, lat] = geometry.coordinates;
        if (Number.isFinite(lng) && Number.isFinite(lat)) {
          writeCell(clampRow(lat) * width + clampCol(lng), val, seenByFeature);
        }
        return;
      }
      case "MultiPoint": {
        for (const pt of geometry.coordinates) {
          if (Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
            writeCell(clampRow(pt[1]) * width + clampCol(pt[0]), val, seenByFeature);
          }
        }
        return;
      }
      case "LineString":
        rasterizeLine(geometry.coordinates, val, seenByFeature);
        return;
      case "MultiLineString":
        for (const line of geometry.coordinates) rasterizeLine(line, val, seenByFeature);
        return;
      case "GeometryCollection":
        for (const child of geometry.geometries) rasterizeGeometry(child, val, seenByFeature);
        return;
      case "Polygon":
        rasterizePolygonRings(geometry.coordinates, val, seenByFeature);
        return;
      case "MultiPolygon":
        for (const polyRings of geometry.coordinates) {
          rasterizePolygonRings(polyRings, val, seenByFeature);
        }
        return;
    }
  };

  for (const feature of features) {
    const raw = feature.properties?.[field];
    const value =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && raw.trim() !== ""
          ? Number(raw)
          : NaN;
    if (!Number.isFinite(value)) continue;
    const val = mode === "discrete" ? Math.round(value) : value;
    rasterizeGeometry(feature.geometry, val, new Set<number>());
  }
  return grid;
}

/**
 * Run continuous spectral change detection (`computeSpectralChangeStats` +
 * `extractChangePolygons`) comparing before and after feature sets on a
 * co-registered grid.
 */
export function runContinuousChangeDetection(options: {
  readonly beforeFeatures: ReadonlyArray<Feature<Geometry | null>>;
  readonly afterFeatures: ReadonlyArray<Feature<Geometry | null>>;
  readonly beforeField: string;
  readonly afterField: string;
  readonly gridSize: number;
  readonly threshold: number;
  readonly minClusterPixels?: number;
  readonly nodata?: number;
}): ContinuousChangeDetectionResult {
  const size = Math.max(8, Math.min(256, Math.round(options.gridSize)));
  const bounds = computeFeaturesBounds([options.beforeFeatures, options.afterFeatures]);
  if (!bounds) {
    throw new Error("No valid feature geometries found in selected layers.");
  }
  const beforeGrid = rasterizeFeatureFieldToGrid(
    options.beforeFeatures,
    options.beforeField,
    size,
    size,
    bounds,
    "continuous",
  );
  const afterGrid = rasterizeFeatureFieldToGrid(
    options.afterFeatures,
    options.afterField,
    size,
    size,
    bounds,
    "continuous",
  );
  const cellAreaSqm = computeApproximateCellAreaSqm(bounds, size, size);
  const stats = computeSpectralChangeStats(beforeGrid, afterGrid, {
    threshold: options.threshold,
    nodata: options.nodata,
    cellAreaSqm,
  });
  const polygons = extractChangePolygons(stats.mask, stats.delta, size, size, bounds, {
    minClusterPixels: options.minClusterPixels ?? 1,
    cellAreaSqm,
  });
  return { stats, polygons, width: size, height: size, bounds, cellAreaSqm };
}

/**
 * Run discrete land-cover class transition matrix analysis
 * (`computeClassTransitionMatrix`) comparing before and after feature sets.
 */
export function runClassTransitionAnalysis(options: {
  readonly beforeFeatures: ReadonlyArray<Feature<Geometry | null>>;
  readonly afterFeatures: ReadonlyArray<Feature<Geometry | null>>;
  readonly beforeField: string;
  readonly afterField: string;
  readonly gridSize: number;
  readonly nodata?: number;
  readonly classLabels?: Readonly<Record<number, string>>;
}): ClassTransitionWorkflowResult {
  const size = Math.max(8, Math.min(256, Math.round(options.gridSize)));
  const bounds = computeFeaturesBounds([options.beforeFeatures, options.afterFeatures]);
  if (!bounds) {
    throw new Error("No valid feature geometries found in selected layers.");
  }
  const beforeGrid = rasterizeFeatureFieldToGrid(
    options.beforeFeatures,
    options.beforeField,
    size,
    size,
    bounds,
    "discrete",
  );
  const afterGrid = rasterizeFeatureFieldToGrid(
    options.afterFeatures,
    options.afterField,
    size,
    size,
    bounds,
    "discrete",
  );
  const cellAreaSqm = computeApproximateCellAreaSqm(bounds, size, size);
  const beforeNums: number[] = Array.from(beforeGrid);
  const afterNums: number[] = Array.from(afterGrid);
  const matrix = computeClassTransitionMatrix(beforeNums, afterNums, {
    nodata: options.nodata,
    cellAreaSqm,
    classLabels: options.classLabels,
  });
  return { matrix, width: size, height: size, bounds, cellAreaSqm };
}
