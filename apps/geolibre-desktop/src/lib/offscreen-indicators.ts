import {
  antimeridianAwareBbox,
  featureSelectionId,
  unionLonLatExtents,
  wrapLongitude,
} from "@geolibre/core";
import type { Feature } from "geojson";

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
  /** Representative geographic point `[lng, lat]` for this cluster. */
  targetPoint: [number, number];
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
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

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
  options: { relationField?: string } = {},
): OffscreenTargetFeature[] {
  if (features.length === 0 || selectedFeatureIds.length === 0) return [];

  const selectedSet = new Set(selectedFeatureIds);
  const relationField = options.relationField?.trim() ?? "";
  const relationValues = new Set<string | number | boolean>();

  if (relationField) {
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
  for (let index = 0; index < features.length; index++) {
    const feature = features[index];
    const id = featureSelectionId(feature, index);
    const isSelected = selectedSet.has(id);
    let isRelated = false;

    if (!isSelected && relationField && relationValues.size > 0) {
      const value = normalizeRelationValue(feature.properties?.[relationField]);
      isRelated = value !== null && relationValues.has(value);
    }

    if (!isSelected && !isRelated) continue;

    const location = featureRepresentativeLocation(feature);
    if (!location) continue;

    targets.push({
      id,
      kind: isSelected ? "selected" : "related",
      point: location.point,
      bbox: location.bbox,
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

function doesFeatureBboxIntersectViewport(
  target: OffscreenTargetFeature,
  referenceLng: number,
  viewport: ViewportSize,
  project: ComputeOffscreenIndicatorsParams["project"],
): boolean {
  const [west, south, east, north] = target.bbox;
  if (west === east && south === north) return false;
  const unwrappedWest = nearestWrappedLongitude(west, referenceLng);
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
    const projected = safeProject(project, corner);
    if (!projected) return false;
    if (projected.x < minX) minX = projected.x;
    if (projected.x > maxX) maxX = projected.x;
    if (projected.y < minY) minY = projected.y;
    if (projected.y > maxY) maxY = projected.y;
  }

  return maxX >= 0 && minX <= viewport.width && maxY >= 0 && minY <= viewport.height;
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

  for (const target of targets) {
    const behindGlobe = isGlobe && hasCenter && isBehindGlobeHorizon(viewCenter, target.point);
    const wrappedLng = hasCenter
      ? nearestWrappedLongitude(target.point[0], viewCenter[0])
      : target.point[0];
    const projected = behindGlobe ? null : safeProject(project, [wrappedLng, target.point[1]]);

    let dx = 0;
    let dy = 0;

    if (projected) {
      if (isPointInViewport(projected, viewport)) {
        continue;
      }
      if (doesFeatureBboxIntersectViewport(target, wrappedLng, viewport, project)) {
        continue;
      }
      dx = projected.x - cx;
      dy = projected.y - cy;
    } else if (hasCenter) {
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
  rawItems.sort((a, b) => a.angleRad - b.angleRad || a.target.id.localeCompare(b.target.id));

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
      first.members.push(...last.members);
      first.sumUx += last.sumUx;
      first.sumUy += last.sumUy;
      recomputeClusterPosition(first, viewport, padding);
      clusters.pop();
    }
  }

  return clusters.map((cluster) => {
    const sortedIds = cluster.members
      .map((member) => member.target.id)
      .sort((a, b) => a.localeCompare(b));
    let selectedCount = 0;
    let relatedCount = 0;
    for (const member of cluster.members) {
      if (member.target.kind === "selected") selectedCount++;
      else relatedCount++;
    }

    const combinedBbox =
      unionLonLatExtents(cluster.members.map((member) => member.target.bbox)) ??
      cluster.members[0].target.bbox;
    const targetPoint: [number, number] =
      cluster.members.length === 1
        ? cluster.members[0].target.point
        : [
            wrapLongitude((combinedBbox[0] + combinedBbox[2]) / 2),
            (combinedBbox[1] + combinedBbox[3]) / 2,
          ];

    return {
      id: sortedIds.join(","),
      x: cluster.clamped.x,
      y: cluster.clamped.y,
      edge: cluster.clamped.edge,
      angleDeg: cluster.clamped.angleDeg,
      count: cluster.members.length,
      selectedCount,
      relatedCount,
      featureIds: sortedIds,
      bbox: combinedBbox,
      targetPoint,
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
