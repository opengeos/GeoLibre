import { getActiveEllipsoid, latLonBoxArea, type Ellipsoid } from "@geolibre/core/worker-safe";
import type { RasterData } from "./raster-client";
import { assertSameGrid } from "./raster-change";
import { rasterEpsg, toNorthUp } from "./raster-geo";

/**
 * Cut-and-fill / surface volume between an existing surface and a reference
 * (issue #3530).
 *
 * The reference is either a flat plane at a fixed elevation (a design grade, a
 * flood level, a stockpile base) or a second surface on the same pixel grid
 * (a design surface, or a later survey of the same site). For every cell with
 * both elevations, the depth `existing - reference` is positive where material
 * sits above the reference and must be **cut**, and negative where the
 * reference is higher and the hole must be **filled**. Volumes are the depths
 * times each cell's ground area, summed separately for cut and fill.
 *
 * Cell areas are ground areas on the active body. A projected raster's cell
 * size is converted from its linear unit to metres and then corrected by the
 * projection's own area distortion, measured through its inverse projection on
 * the body's ellipsoid ({@link projectedAreaScale}); that covers UTM's 0.1%,
 * Mercator's `sec²φ`, false origins and scale factors alike. A geographic
 * (degree) raster gets the ellipsoid's area for each row, since a degree of
 * longitude shrinks toward the poles. Elevations can be metres or feet; volumes
 * are always reported in cubic metres.
 */

/** NoData written to the difference raster. */
export const CUT_FILL_NODATA = Number.NaN;

/** Metres per elevation unit, keyed by the `z_units` parameter. */
export const ELEVATION_UNIT_METERS: Record<string, number> = {
  m: 1,
  ft: 0.3048,
  "us-ft": 1200 / 3937,
};

/**
 * Metres per linear unit for the GeoTIFF `ProjLinearUnitsGeoKey` codes
 * (EPSG unit codes: 9001 metre, 9002 international foot, 9003 US survey foot,
 * 9036 kilometre).
 */
const LINEAR_UNIT_METERS: Record<number, number> = {
  9001: 1,
  9002: 0.3048,
  9003: 1200 / 3937,
  9036: 1000,
};

export interface CutFillParams {
  /** `"plane"` (default) or `"surface"`. */
  reference?: "plane" | "surface";
  /** Elevation of the reference plane, in the raster's elevation units. */
  plane_elevation?: number;
  /** One-based band of both surfaces (default 1). */
  band?: number;
  /** Elevation units: `"m"` (default), `"ft"` or `"us-ft"`. */
  z_units?: string;
}

/** Totals reported by {@link cutFill}. */
export interface CutFillSummary {
  /** Material above the reference, in cubic metres (>= 0). */
  cutVolume: number;
  /** Space below the reference to fill, in cubic metres (>= 0). */
  fillVolume: number;
  /** `cutVolume - fillVolume`: positive means a surplus of material. */
  netVolume: number;
  /** Ground area that needs cutting, in square metres. */
  cutArea: number;
  /** Ground area that needs filling, in square metres. */
  fillArea: number;
  /** Area of every cell compared (cut, fill, and exactly on grade). */
  analysedArea: number;
  /** Number of cells compared. */
  cells: number;
  /** Deepest cut and deepest fill, in elevation units (>= 0). */
  maxCutDepth: number;
  maxFillDepth: number;
}

function valid(v: number, nodata: number | null): boolean {
  return Number.isFinite(v) && (nodata == null || v !== nodata);
}

/** Whether a raster's GeoKeys describe a geographic (lat/long) CRS. */
export function isGeographicRaster(raster: Pick<RasterData, "geoKeys">): boolean {
  const keys = raster.geoKeys ?? {};
  const model = Number(keys.GTModelTypeGeoKey);
  if (model === 2) return true;
  if (model === 1 || model === 3) return false;
  return keys.GeographicTypeGeoKey != null && keys.ProjectedCSTypeGeoKey == null;
}

/**
 * Metres per horizontal unit of a projected raster, from its explicit
 * `ProjLinearUnitsGeoKey` or else its proj4 definition's `+units` /
 * `+to_meter`.
 *
 * @param raster - The raster whose GeoKeys to read.
 * @param proj4Definition - The CRS definition, when it could be resolved.
 * @returns Metres per unit, or null when the unit is unknown.
 */
export function projectedMetersPerUnit(
  raster: Pick<RasterData, "geoKeys">,
  proj4Definition?: string | null,
): number | null {
  const code = Number(raster.geoKeys?.ProjLinearUnitsGeoKey);
  if (LINEAR_UNIT_METERS[code] != null) return LINEAR_UNIT_METERS[code];
  if (proj4Definition) {
    const toMeter = /\+to_meter=([0-9.eE+-]+)/.exec(proj4Definition);
    if (toMeter && Number(toMeter[1]) > 0) return Number(toMeter[1]);
    const units = /\+units=([\w-]+)/.exec(proj4Definition)?.[1];
    if (units === "m") return 1;
    if (units === "km") return 1000;
    if (units === "ft") return 0.3048;
    if (units === "us-ft") return 1200 / 3937;
  }
  return null;
}

/** EPSG codes of spherical (Pseudo-)Mercator, whose cells are not equal-area. */
const WEB_MERCATOR_EPSG = new Set([3857, 3785, 900913, 102100, 102113]);

/** Sphere radius Web Mercator projects onto, in metres. */
const WEB_MERCATOR_RADIUS = 6_378_137;

/** An inverse projection: map coordinates to `[lon, lat]` in degrees. */
export type InverseProjection = (coord: [number, number]) => [number, number];

/**
 * Ground-to-map area ratio across a projected raster, from its inverse
 * projection.
 *
 * Every projection distorts area somewhere: UTM by up to about 0.1%, Lambert
 * conformal grids by a few percent away from their standard parallels, and
 * Mercator by `sec²φ`. Rather than special-case each, a cell-sized step is
 * inverse-projected at the nodes of a coarse lattice (at most 65 x 65) and its
 * ground area measured on the active body's ellipsoid (meridional radius `M`
 * and prime vertical radius `N`). Cells take the bilinear blend of the surrounding
 * nodes; the ratio varies smoothly, so the blend is far finer than a cell.
 *
 * Measuring on the active project body (rather than the raster's GeoKeys) is
 * intentional: planetary rasters are often tagged as EPSG:4326 or EPSG:3857, so
 * their own GeoKeys name Earth while the project selects the Moon or Mars.
 * Rasters in a planetary map projection expect the project body to match.
 *
 * @param raster - A north-up projected raster.
 * @param inverse - Map coordinates (CRS units) to `[lon, lat]` degrees.
 * @param metersPerUnit - Metres per horizontal unit.
 * @param ellipsoid - Body ellipsoid to measure on (defaults to the active body).
 * @returns `scaleAt(row, col)`, the ground-to-map area ratio for that cell,
 *   and `failedNodes`, how many lattice nodes could not be inverse-projected
 *   (their neighbourhood falls back to no correction).
 */
export function projectedAreaScale(
  raster: RasterData,
  inverse: InverseProjection,
  metersPerUnit: number,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): { scaleAt: (row: number, col: number) => number; failedNodes: number } {
  const nodesX = Math.min(65, raster.width + 1);
  const nodesY = Math.min(65, raster.height + 1);
  const scale = new Float64Array(nodesX * nodesY);
  const dx = raster.resX;
  const dy = raster.resY;
  const mapArea = dx * metersPerUnit * dy * metersPerUnit;
  const rad = Math.PI / 180;
  const { semiMajorAxisMeters: a, inverseFlattening } = ellipsoid;
  const f = inverseFlattening ? 1 / inverseFlattening : 0;
  const e2 = f * (2 - f);
  // proj4 normalises longitudes, so a step across the antimeridian would read
  // as ±360°; wrap each difference back into [-180, 180).
  const wrapLon = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;
  let failedNodes = 0;
  for (let j = 0; j < nodesY; j += 1) {
    const row = nodesY > 1 ? (j / (nodesY - 1)) * raster.height : 0;
    for (let i = 0; i < nodesX; i += 1) {
      const col = nodesX > 1 ? (i / (nodesX - 1)) * raster.width : 0;
      const x = raster.originX + col * dx;
      const y = raster.originY - row * dy;
      let ground = Number.NaN;
      try {
        const [lon0, lat0] = inverse([x - dx / 2, y - dy / 2]);
        const [lon1, lat1] = inverse([x + dx / 2, y - dy / 2]);
        const [lon2, lat2] = inverse([x - dx / 2, y + dy / 2]);
        const phi = ((lat0 + lat1 + lat2) / 3) * rad;
        const w = 1 - e2 * Math.sin(phi) ** 2;
        const m = (a * (1 - e2)) / w ** 1.5;
        const n = a / Math.sqrt(w);
        // Edge vectors in local metres (east, north); the cell is their parallelogram.
        const ex = wrapLon(lon1 - lon0) * rad * n * Math.cos(phi);
        const ey = (lat1 - lat0) * rad * m;
        const nx = wrapLon(lon2 - lon0) * rad * n * Math.cos(phi);
        const ny = (lat2 - lat0) * rad * m;
        ground = Math.abs(ex * ny - ey * nx);
      } catch {
        ground = Number.NaN;
      }
      const ok = Number.isFinite(ground) && ground > 0 && mapArea > 0;
      if (!ok) failedNodes += 1;
      scale[j * nodesX + i] = ok ? ground / mapArea : 1;
    }
  }
  const scaleAt = (row: number, col: number): number => {
    const fy = nodesY > 1 ? ((row + 0.5) / raster.height) * (nodesY - 1) : 0;
    const fx = nodesX > 1 ? ((col + 0.5) / raster.width) * (nodesX - 1) : 0;
    const j0 = Math.min(Math.floor(fy), Math.max(nodesY - 2, 0));
    const i0 = Math.min(Math.floor(fx), Math.max(nodesX - 2, 0));
    const j1 = Math.min(j0 + 1, nodesY - 1);
    const i1 = Math.min(i0 + 1, nodesX - 1);
    const ty = fy - j0;
    const tx = fx - i0;
    const top = scale[j0 * nodesX + i0] * (1 - tx) + scale[j0 * nodesX + i1] * tx;
    const bottom = scale[j1 * nodesX + i0] * (1 - tx) + scale[j1 * nodesX + i1] * tx;
    return top * (1 - ty) + bottom * ty;
  };
  return { scaleAt, failedNodes };
}

/**
 * Ground area of one cell in each row, in square metres.
 *
 * A Web Mercator cell is `1/cos²φ` times larger on the map than on the
 * ground, so a raw `resX · resY` would overstate a mid-latitude volume by
 * 70 % or more; those rows are scaled back by `cos²φ` at the row's centre.
 *
 * @param raster - A north-up raster.
 * @param metersPerUnit - Metres per horizontal unit for a projected raster
 *   (ignored for a geographic one).
 * @returns One area per row; constant for an ordinary projected raster.
 */
export function cellAreasByRow(
  raster: RasterData,
  metersPerUnit: number,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): Float64Array {
  const areas = new Float64Array(raster.height);
  if (!isGeographicRaster(raster)) {
    const mapArea = raster.resX * metersPerUnit * raster.resY * metersPerUnit;
    const epsg = rasterEpsg(raster);
    const radius = epsg != null && WEB_MERCATOR_EPSG.has(epsg) ? WEB_MERCATOR_RADIUS : null;
    if (radius == null) {
      areas.fill(mapArea);
      return areas;
    }
    // Web Mercator's metres are the Earth's, whatever body the raster shows.
    const bodyArea = mapArea * (ellipsoid.semiMajorAxisMeters / radius) ** 2;
    for (let row = 0; row < raster.height; row += 1) {
      const y = (raster.originY - (row + 0.5) * raster.resY) * metersPerUnit;
      const lat = Math.atan(Math.sinh(y / radius));
      areas[row] = bodyArea * Math.cos(lat) ** 2;
    }
    return areas;
  }
  const unit = raster.geoKeys?.GeogAngularUnitsGeoKey;
  if (unit != null && Number(unit) !== 9102) {
    throw new Error(
      `Unsupported geographic angular unit (GeogAngularUnitsGeoKey ${String(unit)}); reproject the raster first.`,
    );
  }
  for (let row = 0; row < raster.height; row += 1) {
    const north = raster.originY - row * raster.resY;
    const south = raster.originY - (row + 1) * raster.resY;
    areas[row] = latLonBoxArea(0, south, raster.resX, north, ellipsoid);
  }
  return areas;
}

function formatNumber(value: number, digits = 2): string {
  return value.toLocaleString("en-US", {
    maximumFractionDigits: digits,
    minimumFractionDigits: 0,
  });
}

/**
 * Format a {@link CutFillSummary} as log lines.
 *
 * @param summary - The totals.
 * @param zUnits - Elevation unit label for the depths.
 * @returns Human-readable lines.
 */
export function formatCutFillSummary(summary: CutFillSummary, zUnits = "m"): string[] {
  const hectares = (m2: number) => formatNumber(m2 / 10_000, 4);
  return [
    `Cut volume: ${formatNumber(summary.cutVolume)} m³ over ${formatNumber(summary.cutArea)} m² (${hectares(summary.cutArea)} ha).`,
    `Fill volume: ${formatNumber(summary.fillVolume)} m³ over ${formatNumber(summary.fillArea)} m² (${hectares(summary.fillArea)} ha).`,
    `Net volume (cut - fill): ${formatNumber(summary.netVolume)} m³ (${summary.netVolume >= 0 ? "surplus" : "deficit"}).`,
    `Analysed area: ${formatNumber(summary.analysedArea)} m² (${hectares(summary.analysedArea)} ha), ${summary.cells} cells.`,
    `Deepest cut: ${formatNumber(summary.maxCutDepth, 3)} ${zUnits}; deepest fill: ${formatNumber(summary.maxFillDepth, 3)} ${zUnits}.`,
  ];
}

/**
 * Compute cut and fill between an existing surface and a reference plane or
 * surface.
 *
 * @param existingInput - The existing (before) surface.
 * @param referenceInput - The reference surface on the same grid, or null to
 *   use the plane at `params.plane_elevation`.
 * @param params - Reference kind, plane elevation, band and elevation units.
 * @param metersPerUnit - Metres per horizontal unit of a projected raster
 *   (default 1; ignored for a geographic raster).
 * @param areaScale - Ground-to-map area ratio per cell for a projected
 *   raster (see {@link projectedAreaScale}); without it, only the Web
 *   Mercator EPSG codes are corrected.
 * @returns A difference raster (`existing - reference`, NaN where either is
 *   NoData), the totals, and log lines.
 * @throws When the band is missing, the surfaces are on different grids, or
 *   the plane elevation is not a number.
 */
export function cutFill(
  existingInput: RasterData,
  referenceInput: RasterData | null,
  params: CutFillParams,
  metersPerUnit = 1,
  areaScale: ((row: number, col: number) => number) | null = null,
  ellipsoid: Ellipsoid = getActiveEllipsoid(),
): { raster: RasterData; summary: CutFillSummary; messages: string[] } {
  const existing = toNorthUp(existingInput);
  const usePlane = (params.reference ?? "plane") !== "surface";
  const reference = usePlane ? null : referenceInput ? toNorthUp(referenceInput) : null;
  if (!usePlane && !reference) throw new Error("Choose the reference surface raster.");
  if (reference) assertSameGrid(existing, reference, "reference surface");
  const bandNo = Number(params.band ?? 1);
  if (!Number.isInteger(bandNo) || bandNo < 1) {
    throw new Error(`The band must be a whole number of 1 or more (got ${String(params.band)}).`);
  }
  const a = existing.bands[bandNo - 1];
  if (!a) {
    throw new Error(
      `The existing surface has no band ${bandNo} (it has ${existing.bands.length} band(s)).`,
    );
  }
  const b = reference ? reference.bands[bandNo - 1] : null;
  if (reference && !b) {
    throw new Error(
      `The reference surface has no band ${bandNo} (it has ${reference.bands.length} band(s)).`,
    );
  }
  const plane = Number(params.plane_elevation ?? 0);
  if (usePlane && !Number.isFinite(plane)) throw new Error("The plane elevation must be a number.");
  const zUnits = params.z_units || "m";
  if (!Object.hasOwn(ELEVATION_UNIT_METERS, zUnits)) {
    throw new Error(`Unknown elevation unit "${zUnits}" (use m, ft or us-ft).`);
  }
  const zToMeters = ELEVATION_UNIT_METERS[zUnits];
  const areas = cellAreasByRow(existing, metersPerUnit, ellipsoid);
  const projectedScale = areaScale && !isGeographicRaster(existing) ? areaScale : null;
  const mapArea = existing.resX * metersPerUnit * existing.resY * metersPerUnit;

  const out = new Float32Array(a.length);
  const summary: CutFillSummary = {
    cutVolume: 0,
    fillVolume: 0,
    netVolume: 0,
    cutArea: 0,
    fillArea: 0,
    analysedArea: 0,
    cells: 0,
    maxCutDepth: 0,
    maxFillDepth: 0,
  };
  const { width, height } = existing;
  for (let row = 0; row < height; row += 1) {
    const rowArea = areas[row];
    for (let col = 0; col < width; col += 1) {
      const area = projectedScale ? mapArea * projectedScale(row, col) : rowArea;
      const i = row * width + col;
      const x = a[i];
      const y = b ? b[i] : plane;
      if (!valid(x, existing.nodata) || (b && !valid(y, reference?.nodata ?? null))) {
        out[i] = CUT_FILL_NODATA;
        continue;
      }
      const depth = x - y;
      const depthF32 = Math.fround(depth);
      if (!Number.isFinite(depthF32)) {
        out[i] = CUT_FILL_NODATA;
        continue;
      }
      out[i] = depthF32;
      summary.cells += 1;
      summary.analysedArea += area;
      if (depth > 0) {
        summary.cutVolume += depth * zToMeters * area;
        summary.cutArea += area;
        if (depth > summary.maxCutDepth) summary.maxCutDepth = depth;
      } else if (depth < 0) {
        summary.fillVolume += -depth * zToMeters * area;
        summary.fillArea += area;
        if (-depth > summary.maxFillDepth) summary.maxFillDepth = -depth;
      }
    }
  }
  summary.netVolume = summary.cutVolume - summary.fillVolume;
  if (summary.cells === 0) {
    throw new Error(
      "No cell has an elevation in both surfaces (inside the boundary, if one is set).",
    );
  }
  const messages = [
    usePlane
      ? `Reference: plane at ${formatNumber(plane, 3)} ${zUnits} (band ${bandNo}).`
      : `Reference: second surface (band ${bandNo}).`,
    ...formatCutFillSummary(summary, zUnits),
    "Output: existing - reference; positive cells are cut, negative cells are fill.",
  ];
  return {
    raster: { ...existing, bands: [out], nodata: CUT_FILL_NODATA },
    summary,
    messages,
  };
}
