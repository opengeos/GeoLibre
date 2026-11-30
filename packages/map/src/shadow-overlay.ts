import { createStyleLayerEvaluator, type StyleGeometryKind } from "@geolibre/core";
import type { Feature, Geometry, MultiLineString, Position } from "geojson";
import type { LayerSpecification } from "maplibre-gl";
import { geometryContainsPoint } from "./geometry-hit";
import type { IdentifiedFeature } from "./map-engine";

/**
 * One graphic the overlay draws: a GeoJSON geometry and a symbol in the
 * ArcGIS Maps SDK's JSON form (`simple-fill`, `simple-line`, `simple-marker`,
 * `text`), which that SDK takes as is and the Cesium host translates.
 */
export interface OverlayGraphic {
  layerId: string;
  featureId: string;
  properties: Record<string, unknown>;
  /** What is drawn: a polygon's rings for a `line` layer. */
  geometry: Geometry;
  /** The feature's own geometry, which a pick reports. */
  featureGeometry: Geometry;
  symbol: Record<string, unknown>;
}

/** What {@link shadowOverlayGraphics} reads: the shadow style, uncopied. */
export interface OverlayStyle {
  sources: Record<string, Record<string, unknown>>;
  layers: LayerSpecification[];
}

type Rgba = [number, number, number, number];

const DRAWN_TYPES = new Set(["fill", "line", "circle", "symbol"]);

function kindOf(geometry: Geometry): StyleGeometryKind | null {
  switch (geometry.type) {
    case "Point":
    case "MultiPoint":
      return "Point";
    case "LineString":
    case "MultiLineString":
      return "LineString";
    case "Polygon":
    case "MultiPolygon":
      return "Polygon";
    default:
      return null;
  }
}

/** The features a GeoJSON source's inline `data` holds; a URL holds none here. */
function sourceFeatures(source: Record<string, unknown> | undefined): Feature[] {
  if (!source || source.type !== "geojson") return [];
  const data = source.data as { type?: string } | undefined;
  if (!data || typeof data !== "object") return [];
  if (data.type === "FeatureCollection")
    return ((data as { features?: Feature[] }).features ?? []).filter(Boolean);
  if (data.type === "Feature") return [data as Feature];
  if (typeof data.type === "string")
    return [{ type: "Feature", properties: {}, geometry: data as Geometry }];
  return [];
}

/** A polygon's rings as the lines a MapLibre `line` layer strokes. */
function outline(geometry: Geometry): MultiLineString | Geometry {
  if (geometry.type === "Polygon")
    return { type: "MultiLineString", coordinates: geometry.coordinates };
  if (geometry.type === "MultiPolygon")
    return {
      type: "MultiLineString",
      coordinates: geometry.coordinates.flat() as Position[][],
    };
  return geometry;
}

function rgba(value: unknown, opacity: unknown): Rgba | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const alpha = Number(value[3]) * (typeof opacity === "number" ? opacity : 1);
  return [value[0], value[1], value[2], Math.max(0, Math.min(1, alpha))];
}

/** A ring's area-weighted centroid, or its first vertex when it has no area. */
function ringCentroid(ring: Position[]): Position | null {
  let area = 0;
  let x = 0;
  let y = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const cross = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    area += cross;
    x += (ring[j][0] + ring[i][0]) * cross;
    y += (ring[j][1] + ring[i][1]) * cross;
  }
  if (area === 0) return ring[0] ?? null;
  return [x / (3 * area), y / (3 * area)];
}

/**
 * Where a label goes: a point as is, a polygon at its outer ring's centroid
 * (the largest part of a multipolygon), a line at its middle vertex. MapLibre
 * places point labels the same way, up to its collision handling.
 */
function labelPoint(geometry: Geometry): Geometry | null {
  const middle = (line: Position[]) => line[Math.floor((line.length - 1) / 2)];
  const point = (coordinates: Position | null | undefined): Geometry | null =>
    coordinates ? { type: "Point", coordinates } : null;
  switch (geometry.type) {
    case "Point":
    case "MultiPoint":
      return geometry;
    case "LineString":
      return point(middle(geometry.coordinates));
    case "MultiLineString": {
      const longest = geometry.coordinates.reduce<Position[]>(
        (best, line) => (line.length > best.length ? line : best),
        [],
      );
      return point(middle(longest));
    }
    case "Polygon":
      return point(ringCentroid(geometry.coordinates[0] ?? []));
    case "MultiPolygon": {
      const largest = geometry.coordinates.reduce<Position[]>(
        (best, polygon) => ((polygon[0]?.length ?? 0) > best.length ? polygon[0] : best),
        [],
      );
      return point(ringCentroid(largest));
    }
    default:
      return null;
  }
}

/**
 * MapLibre's `text-anchor` and `text-offset` as the SDK's text-symbol fields:
 * which side of the text sits on the point, and a shift in pixels (`yoffset`
 * up, where MapLibre's em offset runs down). A label a control pins to the
 * viewport edge (a graticule's coordinates) relies on them to sit inside it.
 */
function textPlacement(
  anchor: unknown,
  offset: unknown,
  em: number,
): {
  horizontalAlignment: "left" | "right" | "center";
  verticalAlignment: "top" | "bottom" | "middle";
  xoffset: number;
  yoffset: number;
} {
  const side = typeof anchor === "string" ? anchor : "center";
  const [dx, dy] =
    Array.isArray(offset) && offset.length === 2 && offset.every(Number.isFinite)
      ? (offset as [number, number])
      : [0, 0];
  return {
    horizontalAlignment: side.includes("left")
      ? "left"
      : side.includes("right")
        ? "right"
        : "center",
    verticalAlignment: side.includes("top") ? "top" : side.includes("bottom") ? "bottom" : "middle",
    xoffset: dx * em,
    yoffset: -dy * em,
  };
}

const px = (value: unknown, fallback: number): string =>
  `${typeof value === "number" && Number.isFinite(value) ? value : fallback}px`;

/**
 * The SDK graphics for a shadow style's GeoJSON layers: the overlays a plugin
 * control draws on MapLibre (a grid, a selection outline, a draw preview, a
 * trace) that no store layer mirrors, as symbols in the ArcGIS SDK's JSON form
 * (see {@link OverlayGraphic}). Fill, line, circle and text are drawn, with paint and filters
 * evaluated per feature as MapLibre evaluates them; icons, patterns,
 * extrusions and text placement along lines are not. A layer the store
 * mirrors (`isMirrored`) is skipped: the engine already draws that record.
 *
 * @param style - The shadow style's sources and layers, bottom to top.
 * @param zoom - The view's zoom, for zoom ranges and zoom expressions.
 * @param isMirrored - Whether a store layer already draws a style layer.
 * @returns The graphics, bottom to top.
 */
export function shadowOverlayGraphics(
  style: OverlayStyle,
  zoom: number,
  isMirrored: (layerId: string, sourceId: string) => boolean,
): OverlayGraphic[] {
  const graphics: OverlayGraphic[] = [];
  for (const layer of style.layers) {
    if (!DRAWN_TYPES.has(layer.type) || !("source" in layer)) continue;
    const sourceId = typeof layer.source === "string" ? layer.source : undefined;
    if (!sourceId || isMirrored(layer.id, sourceId)) continue;
    if ((layer.layout as { visibility?: string } | undefined)?.visibility === "none") continue;
    if (layer.minzoom !== undefined && zoom < layer.minzoom) continue;
    if (layer.maxzoom !== undefined && zoom >= layer.maxzoom) continue;
    const features = sourceFeatures(style.sources[sourceId]);
    if (!features.length) continue;
    const evaluator = createStyleLayerEvaluator(layer as never);
    const paint = (layer.paint ?? {}) as Record<string, unknown>;
    features.forEach((feature, index) => {
      const geometry = feature.geometry;
      const kind = geometry ? kindOf(geometry) : null;
      if (!geometry || !kind) return;
      const input = { id: feature.id, properties: feature.properties, kind };
      if (!evaluator.passes(zoom, input)) return;
      const value = (group: "paint" | "layout", name: string) =>
        evaluator.value(group, name, zoom, input);
      const featureId = String(feature.id ?? index);
      const push = (drawn: Geometry, symbol: Record<string, unknown>) =>
        graphics.push({
          layerId: layer.id,
          featureId,
          properties: feature.properties ?? {},
          geometry: drawn,
          featureGeometry: geometry,
          symbol,
        });
      switch (layer.type) {
        case "fill": {
          if (kind !== "Polygon") return;
          const color = rgba(value("paint", "fill-color"), value("paint", "fill-opacity"));
          // MapLibre strokes a fill only when told to; the SDK's default is a
          // black outline, so say "none" explicitly otherwise.
          const outlineColor =
            paint["fill-outline-color"] != null
              ? rgba(value("paint", "fill-outline-color"), value("paint", "fill-opacity"))
              : null;
          if (!color && !outlineColor) return;
          push(geometry, {
            type: "simple-fill",
            color: color ?? [0, 0, 0, 0],
            outline: outlineColor
              ? { color: outlineColor, width: "1px" }
              : { color: [0, 0, 0, 0], width: 0 },
          });
          return;
        }
        case "line": {
          if (kind === "Point") return;
          const color = rgba(value("paint", "line-color"), value("paint", "line-opacity"));
          if (!color || color[3] === 0) return;
          push(outline(geometry) as Geometry, {
            type: "simple-line",
            color,
            width: px(value("paint", "line-width"), 1),
            style: paint["line-dasharray"] != null ? "dash" : "solid",
            cap: value("layout", "line-cap") === "round" ? "round" : "butt",
            join: value("layout", "line-join") === "round" ? "round" : "miter",
          });
          return;
        }
        case "circle": {
          if (kind !== "Point") return;
          const color = rgba(value("paint", "circle-color"), value("paint", "circle-opacity"));
          const radius = value("paint", "circle-radius");
          const stroke = rgba(
            value("paint", "circle-stroke-color"),
            value("paint", "circle-stroke-opacity"),
          );
          push(geometry, {
            type: "simple-marker",
            style: "circle",
            color: color ?? [0, 0, 0, 0],
            size: px(typeof radius === "number" ? radius * 2 : undefined, 10),
            outline: {
              color: stroke ?? [0, 0, 0, 0],
              width: px(value("paint", "circle-stroke-width"), 0),
            },
          });
          return;
        }
        case "symbol": {
          const text = value("layout", "text-field");
          if (typeof text !== "string" || text === "") return;
          const anchor = labelPoint(geometry);
          if (!anchor) return;
          const color = rgba(value("paint", "text-color"), value("paint", "text-opacity"));
          const halo = rgba(value("paint", "text-halo-color"), value("paint", "text-opacity"));
          const size = value("layout", "text-size");
          const em = typeof size === "number" && Number.isFinite(size) ? size : 16;
          push(anchor, {
            type: "text",
            text,
            color: color ?? [0, 0, 0, 1],
            haloColor: halo ?? [0, 0, 0, 0],
            haloSize: px(value("paint", "text-halo-width"), 0),
            font: { size: `${em}px` },
            ...textPlacement(value("layout", "text-anchor"), value("layout", "text-offset"), em),
          });
          return;
        }
      }
    });
  }
  return graphics;
}

/** Parse a pixel CSS dimension like `"24px"` or a bare number, else 0. */
function parsePx(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** Per-graphic hit tolerance in degrees when `degreesPerPixel` is known. */
function graphicTolerance(
  symbol: Record<string, unknown>,
  baseTolerance: number,
  degreesPerPixel?: number,
): number {
  if (!(degreesPerPixel && degreesPerPixel > 0)) return baseTolerance;
  if (symbol.type === "simple-marker") {
    const radiusPx = parsePx(symbol.size) / 2;
    return Math.max(baseTolerance, radiusPx * degreesPerPixel);
  }
  if (symbol.type === "simple-line") {
    const halfWidthPx = parsePx(symbol.width) / 2;
    return Math.max(baseTolerance, halfWidthPx * degreesPerPixel);
  }
  return baseTolerance;
}

/**
 * The overlay graphics a click at `lngLat` lands on for one style layer,
 * topmost first, in the engine's identify shape.
 */
export function pickOverlayGraphics(
  graphics: readonly OverlayGraphic[],
  lngLat: [number, number],
  layerId: string,
  tolerance: number,
  degreesPerPixel?: number,
): IdentifiedFeature[] {
  const hits: IdentifiedFeature[] = [];
  const seen = new Set<string>();
  for (let index = graphics.length - 1; index >= 0; index--) {
    const graphic = graphics[index];
    if (graphic.layerId !== layerId || seen.has(graphic.featureId)) continue;
    const hitTolerance = graphicTolerance(graphic.symbol, tolerance, degreesPerPixel);
    if (!geometryContainsPoint(graphic.geometry, lngLat, hitTolerance)) continue;
    seen.add(graphic.featureId);
    hits.push({
      layerId,
      featureId: graphic.featureId,
      properties: graphic.properties,
      geometry: graphic.featureGeometry,
    });
  }
  return hits;
}

interface ScreenPoint {
  x: number;
  y: number;
}

function isValidScreenPoint(p: ScreenPoint): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && p.x > -1e5 && p.y > -1e5;
}

function pointInScreenBox(
  p: ScreenPoint,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  return p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
}

/** Liang-Barsky intersection test between segment `a`..`b` and axis-aligned box. */
function segmentIntersectsBox(
  a: ScreenPoint,
  b: ScreenPoint,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const checks: readonly [number, number][] = [
    [-dx, a.x - minX],
    [dx, maxX - a.x],
    [-dy, a.y - minY],
    [dy, maxY - a.y],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function pointInScreenRing(px: number, py: number, ring: readonly ScreenPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function polylineIntersectsBox(
  positions: readonly Position[],
  project: (lngLat: [number, number]) => ScreenPoint,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  let prev: ScreenPoint | null = null;
  for (const pos of positions) {
    const curr = project([pos[0], pos[1]]);
    if (!isValidScreenPoint(curr)) {
      prev = null;
      continue;
    }
    if (pointInScreenBox(curr, minX, minY, maxX, maxY)) return true;
    if (prev && segmentIntersectsBox(prev, curr, minX, minY, maxX, maxY)) return true;
    prev = curr;
  }
  return false;
}

function polygonRingsIntersectBox(
  rings: readonly Position[][],
  project: (lngLat: [number, number]) => ScreenPoint,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  if (!rings.length || !rings[0].length) return false;
  const projectedRings: ScreenPoint[][] = [];
  let allValid = true;
  for (const ring of rings) {
    let n = ring.length;
    if (n > 1 && ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1]) {
      n -= 1;
    }
    if (n === 0) continue;
    const projected: Array<ScreenPoint | null> = new Array(n);
    for (let i = 0; i < n; i++) {
      const curr = project([ring[i][0], ring[i][1]]);
      if (!isValidScreenPoint(curr)) {
        allValid = false;
        projected[i] = null;
        continue;
      }
      if (pointInScreenBox(curr, minX, minY, maxX, maxY)) return true;
      projected[i] = curr;
    }
    if (n >= 2) {
      for (let i = 0; i < n; i++) {
        const a = projected[i];
        const b = projected[(i + 1) % n];
        if (a && b && segmentIntersectsBox(a, b, minX, minY, maxX, maxY)) {
          return true;
        }
      }
    }
    if (allValid) projectedRings.push(projected as ScreenPoint[]);
  }
  if (!allValid || !projectedRings.length || projectedRings[0].length < 3) return false;
  // When no vertex or edge intersects the box, the polygon intersects iff the
  // box lies completely inside the outer ring and outside every hole.
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  if (!pointInScreenRing(cx, cy, projectedRings[0])) return false;
  for (let i = 1; i < projectedRings.length; i++) {
    if (projectedRings[i].length >= 3 && pointInScreenRing(cx, cy, projectedRings[i])) {
      return false;
    }
  }
  return true;
}

function geometryIntersectsScreenBox(
  geometry: Geometry,
  project: (lngLat: [number, number]) => ScreenPoint,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  centerLngLat: [number, number] | null,
): boolean {
  switch (geometry.type) {
    case "Point": {
      const p = project([geometry.coordinates[0], geometry.coordinates[1]]);
      return isValidScreenPoint(p) && pointInScreenBox(p, minX, minY, maxX, maxY);
    }
    case "MultiPoint":
      return geometry.coordinates.some((pos) => {
        const p = project([pos[0], pos[1]]);
        return isValidScreenPoint(p) && pointInScreenBox(p, minX, minY, maxX, maxY);
      });
    case "LineString":
      return polylineIntersectsBox(geometry.coordinates, project, minX, minY, maxX, maxY);
    case "MultiLineString":
      return geometry.coordinates.some((line) =>
        polylineIntersectsBox(line, project, minX, minY, maxX, maxY),
      );
    case "Polygon":
      return (
        polygonRingsIntersectBox(geometry.coordinates, project, minX, minY, maxX, maxY) ||
        (centerLngLat !== null && geometryContainsPoint(geometry, centerLngLat, 0))
      );
    case "MultiPolygon":
      return (
        geometry.coordinates.some((poly) =>
          polygonRingsIntersectBox(poly, project, minX, minY, maxX, maxY),
        ) ||
        (centerLngLat !== null && geometryContainsPoint(geometry, centerLngLat, 0))
      );
    case "GeometryCollection":
      return geometry.geometries.some((child) =>
        geometryIntersectsScreenBox(child, project, minX, minY, maxX, maxY, centerLngLat),
      );
    default:
      return false;
  }
}

/**
 * Overlay graphics whose projected geometry intersects a screen-space box
 * `[minX, maxX] x [minY, maxY]` (or whose polygon contains the box center),
 * topmost first.
 */
export function pickOverlayGraphicsInScreenBox(
  graphics: readonly OverlayGraphic[],
  project: (lngLat: [number, number]) => { x: number; y: number },
  box: { minX: number; minY: number; maxX: number; maxY: number },
  centerLngLat: [number, number] | null,
  layerId: string,
): IdentifiedFeature[] {
  const hits: IdentifiedFeature[] = [];
  const seen = new Set<string>();
  const { minX, minY, maxX, maxY } = box;
  for (let index = graphics.length - 1; index >= 0; index--) {
    const graphic = graphics[index];
    if (graphic.layerId !== layerId || seen.has(graphic.featureId)) continue;
    const pad =
      graphic.symbol.type === "simple-marker"
        ? parsePx(graphic.symbol.size) / 2
        : graphic.symbol.type === "simple-line"
          ? parsePx(graphic.symbol.width) / 2
          : 0;
    const matched = geometryIntersectsScreenBox(
      graphic.geometry,
      project,
      minX - pad,
      minY - pad,
      maxX + pad,
      maxY + pad,
      centerLngLat,
    );
    if (!matched) continue;
    seen.add(graphic.featureId);
    hits.push({
      layerId,
      featureId: graphic.featureId,
      properties: graphic.properties,
      geometry: graphic.featureGeometry,
    });
  }
  return hits;
}
