import {
  antimeridianAwareBbox,
  featureSelectionId,
  unionLonLatExtents,
  wrapLongitude,
} from "@geolibre/core";
import type { Feature, Geometry, Position } from "geojson";

export type IndicatorEdge = "top" | "right" | "bottom" | "left";

export type CardinalDirection = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface EdgePadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface OffscreenTargetFeature {
  /** Stable selection id (`String(feature.id ?? index)`). */
  id: string;
  /** Whether the feature is explicitly selected or matched via a relation field. */
  kind: "selected" | "related";
  /** Representative geographic point `[lng, lat]` (point coords or bbox center). */
  point: [number, number];
  /** Antimeridian-aware bounding box `[west, south, east, north]`. */
  bbox: [number, number, number, number];
  /** Source geometry used to confirm viewport intersection when the bbox overlaps. */
  geometry?: Geometry;
}

export interface ClampedEdgePoint {
  x: number;
  y: number;
  edge: IndicatorEdge;
  /**
   * Direction angle in degrees: 0 points east (+x), 90 points south (+y),
   * -90 points north (-y), and 180 or -180 points west (-x).
   */
  angleDeg: number;
}

export interface OffscreenEdgeIndicator extends ClampedEdgePoint {
  /** Stable deterministic cluster id derived from member feature ids. */
  id: string;
  /** Geographic compass direction (compensated for map bearing) for accessible labels. */
  compassDirection: CardinalDirection;
  /** Total off-screen features represented by this indicator. */
  count: number;
  /** Number of explicitly selected off-screen features in this cluster. */
  selectedCount: number;
  /** Number of unselected related off-screen features in this cluster. */
  relatedCount: number;
  /** Sorted selection ids of the features in this cluster. */
  featureIds: string[];
  /** Combined antimeridian-aware geographic bounds `[west, south, east, north]`. */
  bbox: [number, number, number, number];
}

export interface ComputeOffscreenIndicatorsParams {
  viewport: ViewportSize;
  /**
   * Project `[lng, lat]` to viewport pixels. May return `null`, non-finite
   * coordinates, or throw when a point cannot be projected (e.g. behind a globe).
   */
  project: (lngLat: [number, number]) => ScreenPoint | null | undefined;
  /** Current map center `[lng, lat]`, used for shortest-path wrapping and globe fallback. */
  viewCenter?: [number, number] | null;
  /** Current map bearing in degrees (clockwise from north). Defaults to `0`. */
  bearingDeg?: number;
  /** Whether the active view is a 3D globe where far-side points are occluded. */
  isGlobe?: boolean;
  /** Inset from the viewport border in CSS pixels. Defaults to `28`. */
  padding?: number | EdgePadding;
  /** Pixel radius within which adjacent border indicators merge into one badge. Defaults to `48`. */
  clusterRadiusPx?: number;
}

const DEFAULT_EDGE_PADDING = 28;
const DEFAULT_CLUSTER_RADIUS_PX = 48;
/** Cap unselected related-feature targets so low-cardinality columns stay responsive while panning. */
export const DEFAULT_MAX_RELATED_FEATURES = 1000;
/** Cap per-feature vertices projected during exact viewport-intersection checks while panning. */
const MAX_FEATURE_INTERSECTION_VERTICES = 2000;
/** Cap total vertices projected across all targets in a single frame. */
const MAX_FRAME_INTERSECTION_VERTICES = 20000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Shared store selector for the active layer used by off-screen feature arrows
 * and Settings relation-field suggestions. Only a currently selected, visible
 * layer participates.
 */
export function selectActiveOffscreenLayer<TLayer extends { id: string; visible: boolean }>(state: {
  selectedLayerId: string | null;
  layers: readonly TLayer[];
}): TLayer | null {
  if (!state.selectedLayerId) return null;
  const layer = state.layers.find((candidate) => candidate.id === state.selectedLayerId);
  return layer && layer.visible ? layer : null;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Shift `lng` by whole 360-degree turns so it sits within 180 degrees of
 * `referenceLng`. Keeps antimeridian neighbors projecting on the near side
 * instead of across the opposite edge of a flat map.
 */
export function nearestWrappedLongitude(lng: number, referenceLng: number): number {
  if (!Number.isFinite(lng) || !Number.isFinite(referenceLng)) return lng;
  const delta = ((((lng - referenceLng + 180) % 360) + 360) % 360) - 180;
  return referenceLng + delta;
}

/**
 * Compute a feature's representative `[lng, lat]` point and antimeridian-aware
 * bounding box. Returns `null` for null, empty, or non-finite geometries.
 */
export function featureRepresentativeLocation(
  feature: Feature,
): { point: [number, number]; bbox: [number, number, number, number] } | null {
  if (!feature.geometry) return null;
  const bbox = antimeridianAwareBbox(feature);
  if (!bbox) return null;
  const [west, south, east, north] = bbox;
  if (
    !Number.isFinite(west) ||
    !Number.isFinite(south) ||
    !Number.isFinite(east) ||
    !Number.isFinite(north) ||
    south < -90 ||
    north > 90
  ) {
    return null;
  }

  if (
    feature.geometry.type === "Point" &&
    Array.isArray(feature.geometry.coordinates) &&
    feature.geometry.coordinates.length >= 2
  ) {
    const [lng, lat] = feature.geometry.coordinates;
    if (Number.isFinite(lng) && Number.isFinite(lat) && lat >= -90 && lat <= 90) {
      return { point: [wrapLongitude(lng), lat], bbox };
    }
  }

  return {
    point: [wrapLongitude((west + east) / 2), (south + north) / 2],
    bbox,
  };
}

function normalizeRelationValue(value: unknown): string | number | boolean | null {
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return null;
}

/**
 * Collect the target features to track for off-screen arrows: every currently
 * selected feature in the layer, plus any unselected features in the same layer
 * whose `relationField` attribute matches a selected feature's value.
 */
export function collectTargetFeatures(
  features: readonly Feature[],
  selectedFeatureIds: readonly string[],
  options: { relationField?: string; maxRelatedFeatures?: number } = {},
): OffscreenTargetFeature[] {
  if (features.length === 0 || selectedFeatureIds.length === 0) return [];

  const selectedSet = new Set(selectedFeatureIds);
  const relationField = options.relationField?.trim() ?? "";
  const maxRelatedFeatures =
    typeof options.maxRelatedFeatures === "number" && Number.isFinite(options.maxRelatedFeatures)
      ? Math.max(0, Math.floor(options.maxRelatedFeatures))
      : DEFAULT_MAX_RELATED_FEATURES;
  const relationValues = new Set<string | number | boolean>();

  if (relationField && maxRelatedFeatures > 0) {
    for (let index = 0; index < features.length; index++) {
      const feature = features[index];
      const id = featureSelectionId(feature, index);
      if (!selectedSet.has(id)) continue;
      const value = normalizeRelationValue(feature.properties?.[relationField]);
      if (value !== null) {
        relationValues.add(value);
      }
    }
  }

  const targets: OffscreenTargetFeature[] = [];
  let relatedCollected = 0;
  for (let index = 0; index < features.length; index++) {
    const feature = features[index];
    const id = featureSelectionId(feature, index);
    const isSelected = selectedSet.has(id);
    let isRelated = false;

    if (
      !isSelected &&
      relationField &&
      relationValues.size > 0 &&
      relatedCollected < maxRelatedFeatures
    ) {
      const value = normalizeRelationValue(feature.properties?.[relationField]);
      isRelated = value !== null && relationValues.has(value);
    }

    if (!isSelected && !isRelated) continue;

    const location = featureRepresentativeLocation(feature);
    if (!location) continue;

    if (isRelated) relatedCollected++;
    targets.push({
      id,
      kind: isSelected ? "selected" : "related",
      point: location.point,
      bbox: location.bbox,
      geometry: feature.geometry ?? undefined,
    });
  }

  return targets;
}

/**
 * Sample a layer's features and return attribute field names that carry
 * primitive values suitable for related-feature matching.
 */
export function collectLayerRelationFields(
  features: readonly Feature[],
  sampleLimit = 100,
): string[] {
  const fields = new Set<string>();
  const count = Math.min(features.length, Math.max(0, sampleLimit));
  for (let index = 0; index < count; index++) {
    const props = features[index]?.properties;
    if (!props || typeof props !== "object") continue;
    for (const [key, value] of Object.entries(props)) {
      if (normalizeRelationValue(value) !== null) {
        fields.add(key);
      }
    }
  }
  return Array.from(fields).sort((a, b) => a.localeCompare(b));
}

function normalizePadding(padding: number | EdgePadding | undefined): EdgePadding {
  if (typeof padding === "number") {
    const safe = Number.isFinite(padding) ? Math.max(0, padding) : DEFAULT_EDGE_PADDING;
    return { top: safe, right: safe, bottom: safe, left: safe };
  }
  if (padding && typeof padding === "object") {
    return {
      top: Number.isFinite(padding.top) ? Math.max(0, padding.top) : DEFAULT_EDGE_PADDING,
      right: Number.isFinite(padding.right) ? Math.max(0, padding.right) : DEFAULT_EDGE_PADDING,
      bottom: Number.isFinite(padding.bottom) ? Math.max(0, padding.bottom) : DEFAULT_EDGE_PADDING,
      left: Number.isFinite(padding.left) ? Math.max(0, padding.left) : DEFAULT_EDGE_PADDING,
    };
  }
  return {
    top: DEFAULT_EDGE_PADDING,
    right: DEFAULT_EDGE_PADDING,
    bottom: DEFAULT_EDGE_PADDING,
    left: DEFAULT_EDGE_PADDING,
  };
}

function clampValue(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Intersect a ray originating at the viewport center along `(dx, dy)` with the
 * padded viewport border.
 */
export function clampRayToViewportEdge(
  dx: number,
  dy: number,
  viewport: ViewportSize,
  padding: number | EdgePadding = DEFAULT_EDGE_PADDING,
): ClampedEdgePoint | null {
  if (
    !Number.isFinite(dx) ||
    !Number.isFinite(dy) ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }
  if (dx === 0 && dy === 0) return null;

  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const inset = normalizePadding(padding);
  const minX = Math.min(inset.left, cx);
  const maxX = Math.max(viewport.width - inset.right, cx);
  const minY = Math.min(inset.top, cy);
  const maxY = Math.max(viewport.height - inset.bottom, cy);

  let bestT = Number.POSITIVE_INFINITY;
  let edge: IndicatorEdge = "right";

  if (dx > 0) {
    const t = (maxX - cx) / dx;
    if (t >= 0 && t < bestT) {
      bestT = t;
      edge = "right";
    }
  } else if (dx < 0) {
    const t = (minX - cx) / dx;
    if (t >= 0 && t < bestT) {
      bestT = t;
      edge = "left";
    }
  }

  if (dy > 0) {
    const t = (maxY - cy) / dy;
    if (t >= 0 && t < bestT) {
      bestT = t;
      edge = "bottom";
    }
  } else if (dy < 0) {
    const t = (minY - cy) / dy;
    if (t >= 0 && t < bestT) {
      bestT = t;
      edge = "top";
    }
  }

  if (!Number.isFinite(bestT)) return null;

  const x = clampValue(cx + bestT * dx, minX, maxX);
  const y = clampValue(cy + bestT * dy, minY, maxY);
  const angleDeg = Math.atan2(dy, dx) * RAD_TO_DEG;

  return { x, y, edge, angleDeg };
}

/**
 * Determine whether `target` sits on the far hemisphere of a 3D globe relative
 * to `viewCenter` (central angle greater than 90 degrees).
 */
export function isBehindGlobeHorizon(
  viewCenter: readonly [number, number],
  target: readonly [number, number],
): boolean {
  const lat1 = viewCenter[1] * DEG_TO_RAD;
  const lat2 = target[1] * DEG_TO_RAD;
  const dLng = (target[0] - viewCenter[0]) * DEG_TO_RAD;
  const cosAngle =
    Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return cosAngle < 0;
}

/**
 * Screen-space direction vector `(dx, dy)` derived from the initial great-circle
 * azimuth between `viewCenter` and `target`, compensated for map bearing.
 * Used as a reliable fallback when a target sits behind a 3D globe or cannot be
 * projected finitely.
 */
export function sphericalScreenDirection(
  viewCenter: readonly [number, number],
  target: readonly [number, number],
  bearingDeg = 0,
): ScreenPoint | null {
  if (
    !Number.isFinite(viewCenter[0]) ||
    !Number.isFinite(viewCenter[1]) ||
    !Number.isFinite(target[0]) ||
    !Number.isFinite(target[1])
  ) {
    return null;
  }
  const lat1 = viewCenter[1] * DEG_TO_RAD;
  const lat2 = target[1] * DEG_TO_RAD;
  const dLng = (target[0] - viewCenter[0]) * DEG_TO_RAD;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  if (Math.abs(x) < 1e-12 && Math.abs(y) < 1e-12) {
    // Exact antipode or identical point: default upward direction for antipode.
    if (isBehindGlobeHorizon(viewCenter, target)) {
      return { x: 0, y: -1 };
    }
    return null;
  }
  const azimuthRad = Math.atan2(y, x);
  const bearingRad = (Number.isFinite(bearingDeg) ? bearingDeg : 0) * DEG_TO_RAD;
  const screenAzimuth = azimuthRad - bearingRad;
  return {
    x: Math.sin(screenAzimuth),
    y: -Math.cos(screenAzimuth),
  };
}

function safeProject(
  project: ComputeOffscreenIndicatorsParams["project"],
  lngLat: [number, number],
): ScreenPoint | null {
  try {
    const point = project(lngLat);
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return null;
    }
    return point;
  } catch {
    return null;
  }
}

function isPointInViewport(point: ScreenPoint, viewport: ViewportSize): boolean {
  return point.x >= 0 && point.x <= viewport.width && point.y >= 0 && point.y <= viewport.height;
}

function segmentIntersectsViewport(
  a: ScreenPoint,
  b: ScreenPoint,
  viewport: ViewportSize,
): boolean {
  if (isPointInViewport(a, viewport) || isPointInViewport(b, viewport)) return true;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, a.x) &&
    clip(dx, viewport.width - a.x) &&
    clip(-dy, a.y) &&
    clip(dy, viewport.height - a.y)
  );
}

function isPointInProjectedRing(point: ScreenPoint, ring: readonly ScreenPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    const intersects =
      yi > point.y !== yj > point.y && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

interface IntersectionContext {
  referenceLng: number;
  viewport: ViewportSize;
  project: ComputeOffscreenIndicatorsParams["project"];
  viewCenter: readonly [number, number] | null;
  isGlobe: boolean;
  remainingVertices: number;
  budgetExhausted: boolean;
}

function projectPositions(
  positions: readonly Position[],
  ctx: IntersectionContext,
): Array<ScreenPoint | null> {
  const projected: Array<ScreenPoint | null> = [];
  for (const position of positions) {
    if (ctx.remainingVertices <= 0) {
      ctx.budgetExhausted = true;
      break;
    }
    ctx.remainingVertices--;
    if (!Array.isArray(position) || position.length < 2) {
      projected.push(null);
      continue;
    }
    const [lng, lat] = position;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
      projected.push(null);
      continue;
    }
    if (ctx.isGlobe && ctx.viewCenter && isBehindGlobeHorizon(ctx.viewCenter, [lng, lat])) {
      projected.push(null);
      continue;
    }
    projected.push(safeProject(ctx.project, [nearestWrappedLongitude(lng, ctx.referenceLng), lat]));
  }
  return projected;
}

function polylineIntersectsViewport(
  points: readonly (ScreenPoint | null)[],
  viewport: ViewportSize,
  closed: boolean,
): boolean {
  let prev: ScreenPoint | null = null;
  let first: ScreenPoint | null = null;
  for (const current of points) {
    if (!current) {
      prev = null;
      continue;
    }
    if (!first) first = current;
    if (isPointInViewport(current, viewport)) return true;
    if (prev && segmentIntersectsViewport(prev, current, viewport)) return true;
    prev = current;
  }
  if (closed && prev && first && prev !== first) {
    if (segmentIntersectsViewport(prev, first, viewport)) return true;
  }
  return false;
}

function polygonIntersectsViewport(
  rings: readonly (readonly Position[])[],
  ctx: IntersectionContext,
): boolean {
  if (rings.length === 0) return false;
  const outerProjected = projectPositions(rings[0], ctx);
  if (polylineIntersectsViewport(outerProjected, ctx.viewport, true)) return true;
  if (ctx.budgetExhausted) return false;

  const outerValid = outerProjected.filter((pt): pt is ScreenPoint => pt !== null);
  if (outerValid.length < 3) return false;

  const viewportCenter: ScreenPoint = { x: ctx.viewport.width / 2, y: ctx.viewport.height / 2 };
  if (!isPointInProjectedRing(viewportCenter, outerValid)) return false;

  for (let ringIndex = 1; ringIndex < rings.length; ringIndex++) {
    const holeProjected = projectPositions(rings[ringIndex], ctx);
    if (polylineIntersectsViewport(holeProjected, ctx.viewport, true)) {
      // A hole edge crosses the viewport, so polygon area beside the hole is visible.
      return true;
    }
    if (ctx.budgetExhausted) return false;
    const holeValid = holeProjected.filter((pt): pt is ScreenPoint => pt !== null);
    if (holeValid.length >= 3 && isPointInProjectedRing(viewportCenter, holeValid)) {
      // The entire viewport lies inside this hole.
      return false;
    }
  }
  return true;
}

function geometryIntersectsViewport(geometry: Geometry, ctx: IntersectionContext): boolean {
  if (ctx.budgetExhausted) return false;
  switch (geometry.type) {
    case "Point": {
      const [pt] = projectPositions([geometry.coordinates], ctx);
      return pt != null && isPointInViewport(pt, ctx.viewport);
    }
    case "MultiPoint":
      return projectPositions(geometry.coordinates, ctx).some(
        (pt) => pt != null && isPointInViewport(pt, ctx.viewport),
      );
    case "LineString":
      return polylineIntersectsViewport(
        projectPositions(geometry.coordinates, ctx),
        ctx.viewport,
        false,
      );
    case "MultiLineString":
      return geometry.coordinates.some((line) =>
        polylineIntersectsViewport(projectPositions(line, ctx), ctx.viewport, false),
      );
    case "Polygon":
      return polygonIntersectsViewport(geometry.coordinates, ctx);
    case "MultiPolygon":
      return geometry.coordinates.some((polygon) => polygonIntersectsViewport(polygon, ctx));
    case "GeometryCollection":
      return geometry.geometries.some((member) => geometryIntersectsViewport(member, ctx));
    default:
      return false;
  }
}

function doesFeatureIntersectViewport(
  target: OffscreenTargetFeature,
  ctx: IntersectionContext,
): boolean {
  const [west, south, east, north] = target.bbox;
  if (west === east && south === north) return false;
  const unwrappedWest = nearestWrappedLongitude(west, ctx.referenceLng);
  const span = east - west;
  const unwrappedEast = unwrappedWest + (span >= 0 ? span : span + 360);

  const corners: Array<[number, number]> = [
    [unwrappedWest, south],
    [unwrappedEast, south],
    [unwrappedEast, north],
    [unwrappedWest, north],
  ];

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const corner of corners) {
    const behind = ctx.isGlobe && ctx.viewCenter && isBehindGlobeHorizon(ctx.viewCenter, corner);
    const projected = behind ? null : safeProject(ctx.project, corner);
    if (!projected) {
      // A corner could not be projected (e.g. behind a globe or past Mercator poles);
      // defer to the geometry check rather than assuming the feature is off-screen.
      if (!target.geometry) return false;
      const intersects = geometryIntersectsViewport(target.geometry, ctx);
      return intersects || ctx.budgetExhausted;
    }
    if (projected.x < minX) minX = projected.x;
    if (projected.x > maxX) maxX = projected.x;
    if (projected.y < minY) minY = projected.y;
    if (projected.y > maxY) maxY = projected.y;
  }

  const bboxOverlaps =
    maxX >= 0 && minX <= ctx.viewport.width && maxY >= 0 && minY <= ctx.viewport.height;
  if (!bboxOverlaps) return false;

  // Bbox overlap is only a preliminary filter: a diagonal line or L-shaped
  // polygon can have an overlapping bbox while its geometry stays off-screen.
  if (target.geometry) {
    const intersects = geometryIntersectsViewport(target.geometry, ctx);
    return intersects || ctx.budgetExhausted;
  }
  return true;
}

interface RawIndicatorItem {
  target: OffscreenTargetFeature;
  clamped: ClampedEdgePoint;
  ux: number;
  uy: number;
  angleRad: number;
}

interface ClusterAccumulator {
  members: RawIndicatorItem[];
  sumUx: number;
  sumUy: number;
  clamped: ClampedEdgePoint;
}

function recomputeClusterPosition(
  cluster: ClusterAccumulator,
  viewport: ViewportSize,
  padding: EdgePadding,
): void {
  const len = Math.hypot(cluster.sumUx, cluster.sumUy);
  const dx = len > 1e-6 ? cluster.sumUx / len : cluster.members[0].ux;
  const dy = len > 1e-6 ? cluster.sumUy / len : cluster.members[0].uy;
  const clamped = clampRayToViewportEdge(dx, dy, viewport, padding);
  if (clamped) {
    cluster.clamped = clamped;
  }
}

/**
 * Project off-screen target features to the padded viewport border, exclude
 * features already visible on screen, and cluster nearby border arrows into
 * combined badges with counts and unioned bounding boxes.
 */
export function computeOffscreenIndicators(
  targets: readonly OffscreenTargetFeature[],
  params: ComputeOffscreenIndicatorsParams,
): OffscreenEdgeIndicator[] {
  const { viewport, project, viewCenter, bearingDeg = 0, isGlobe = false } = params;
  if (
    targets.length === 0 ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return [];
  }

  const padding = normalizePadding(params.padding);
  const clusterRadiusPx =
    typeof params.clusterRadiusPx === "number" && Number.isFinite(params.clusterRadiusPx)
      ? Math.max(0, params.clusterRadiusPx)
      : DEFAULT_CLUSTER_RADIUS_PX;

  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const hasCenter =
    Array.isArray(viewCenter) &&
    viewCenter.length >= 2 &&
    Number.isFinite(viewCenter[0]) &&
    Number.isFinite(viewCenter[1]);

  const rawItems: RawIndicatorItem[] = [];
  let frameRemainingVertices = MAX_FRAME_INTERSECTION_VERTICES;

  for (const target of targets) {
    const behindGlobe = isGlobe && hasCenter && isBehindGlobeHorizon(viewCenter, target.point);
    const wrappedLng = hasCenter
      ? nearestWrappedLongitude(target.point[0], viewCenter[0])
      : target.point[0];
    const projected = behindGlobe ? null : safeProject(project, [wrappedLng, target.point[1]]);

    let dx = 0;
    let dy = 0;

    const isPointTarget =
      !target.geometry ||
      target.geometry.type === "Point" ||
      (target.bbox[0] === target.bbox[2] && target.bbox[1] === target.bbox[3]);
    const featureBudget = Math.min(MAX_FEATURE_INTERSECTION_VERTICES, frameRemainingVertices);
    const intersectionCtx: IntersectionContext = {
      referenceLng: wrappedLng,
      viewport,
      project,
      viewCenter: hasCenter ? viewCenter : null,
      isGlobe,
      remainingVertices: featureBudget,
      budgetExhausted: false,
    };

    if (projected) {
      if (isPointTarget) {
        if (isPointInViewport(projected, viewport)) {
          continue;
        }
      } else {
        const intersects = doesFeatureIntersectViewport(target, intersectionCtx);
        frameRemainingVertices -= featureBudget - intersectionCtx.remainingVertices;
        if (intersects) {
          continue;
        }
      }
      dx = projected.x - cx;
      dy = projected.y - cy;
    } else if (hasCenter) {
      if (!isPointTarget && target.geometry) {
        const intersects =
          geometryIntersectsViewport(target.geometry, intersectionCtx) ||
          intersectionCtx.budgetExhausted;
        frameRemainingVertices -= featureBudget - intersectionCtx.remainingVertices;
        if (intersects) {
          continue;
        }
      }
      const fallback = sphericalScreenDirection(viewCenter, target.point, bearingDeg);
      if (!fallback) continue;
      dx = fallback.x;
      dy = fallback.y;
    } else {
      continue;
    }

    const len = Math.hypot(dx, dy);
    if (!Number.isFinite(len) || len === 0) continue;

    const ux = dx / len;
    const uy = dy / len;
    const clamped = clampRayToViewportEdge(ux, uy, viewport, padding);
    if (!clamped) continue;

    rawItems.push({
      target,
      clamped,
      ux,
      uy,
      angleRad: Math.atan2(uy, ux),
    });
  }

  if (rawItems.length === 0) return [];

  // Sort angularly around the viewport center so adjacent indicators, including
  // pairs straddling a corner, sit next to each other for clustering.
  rawItems.sort((a, b) => a.angleRad - b.angleRad || compareCodeUnits(a.target.id, b.target.id));

  const clusters: ClusterAccumulator[] = [];

  for (const item of rawItems) {
    const current = clusters[clusters.length - 1];
    if (
      current &&
      clusterRadiusPx > 0 &&
      Math.hypot(item.clamped.x - current.clamped.x, item.clamped.y - current.clamped.y) <=
        clusterRadiusPx
    ) {
      current.members.push(item);
      current.sumUx += item.ux;
      current.sumUy += item.uy;
      recomputeClusterPosition(current, viewport, padding);
    } else {
      clusters.push({
        members: [item],
        sumUx: item.ux,
        sumUy: item.uy,
        clamped: item.clamped,
      });
    }
  }

  // Merge across the -pi/+pi seam on the left edge when the first and last
  // clusters fall within the clustering radius.
  if (clusters.length > 1 && clusterRadiusPx > 0) {
    const first = clusters[0];
    const last = clusters[clusters.length - 1];
    if (
      Math.hypot(first.clamped.x - last.clamped.x, first.clamped.y - last.clamped.y) <=
      clusterRadiusPx
    ) {
      for (const member of last.members) {
        first.members.push(member);
      }
      first.sumUx += last.sumUx;
      first.sumUy += last.sumUy;
      recomputeClusterPosition(first, viewport, padding);
      clusters.pop();
    }
  }

  const safeBearingDeg = Number.isFinite(bearingDeg) ? bearingDeg : 0;

  return clusters.map((cluster) => {
    const sortedIds = cluster.members.map((member) => member.target.id).sort(compareCodeUnits);
    let selectedCount = 0;
    let relatedCount = 0;
    for (const member of cluster.members) {
      if (member.target.kind === "selected") selectedCount++;
      else relatedCount++;
    }

    const combinedBbox =
      unionLonLatExtents(cluster.members.map((member) => member.target.bbox)) ??
      cluster.members[0].target.bbox;

    return {
      id: sortedIds.join(","),
      x: cluster.clamped.x,
      y: cluster.clamped.y,
      edge: cluster.clamped.edge,
      angleDeg: cluster.clamped.angleDeg,
      compassDirection: cardinalDirectionForAngle(cluster.clamped.angleDeg + safeBearingDeg),
      count: cluster.members.length,
      selectedCount,
      relatedCount,
      featureIds: sortedIds,
      bbox: combinedBbox,
    };
  });
}

/**
 * Map a screen-space arrow angle (0 = east, 90 = south, -90 = north,
 * +/-180 = west) to an 8-way compass direction for accessible labels.
 */
export function cardinalDirectionForAngle(angleDeg: number): CardinalDirection {
  const normalized = ((angleDeg % 360) + 360) % 360;
  const octant = Math.round(normalized / 45) % 8;
  const directions: readonly CardinalDirection[] = ["e", "se", "s", "sw", "w", "nw", "n", "ne"];
  return directions[octant] ?? "e";
}
