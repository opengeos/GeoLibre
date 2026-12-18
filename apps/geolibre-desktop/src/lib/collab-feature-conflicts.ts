// Pure presentation helpers for feature-level collaboration conflicts (#4184).
// Kept DOM-free and Yjs-free so both components and unit tests can import them
// cleanly without pulling Yjs onto the boot path.

import type { FeatureConflict, FeatureRevision } from "@geolibre/collab-core";

const MAX_VALID_TIMESTAMP_MS = 8_640_000_000_000_000;
const LABEL_PROPERTY_KEYS = ["name", "Name", "NAME", "title", "Title", "label", "Label"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bo, key) || !valuesEqual(ao[key], bo[key])) {
      return false;
    }
  }
  return true;
}

/** Extract a human-friendly feature label from a conflict's versions or id. */
export function getFeatureConflictLabel(conflict: FeatureConflict): string {
  const candidates: Array<Record<string, unknown> | null> = [
    conflict.currentFeature,
    ...conflict.versions.map((v) => v.feature),
  ];
  for (const candidate of candidates) {
    if (!candidate || !isPlainObject(candidate.properties)) continue;
    for (const key of LABEL_PROPERTY_KEYS) {
      const value = candidate.properties[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }
  if (conflict.featureId !== null) {
    return `#${String(conflict.featureId)}`;
  }
  const shortKey =
    conflict.featureKey.length > 12 ? conflict.featureKey.slice(-8) : conflict.featureKey;
  return `#${shortKey}`;
}

export interface FeatureGeometrySummary {
  type: string | null;
  vertexCount: number;
}

function countPositions(coords: unknown): number {
  if (!Array.isArray(coords) || coords.length === 0) return 0;
  if (typeof coords[0] === "number") return 1;
  let total = 0;
  for (const child of coords) total += countPositions(child);
  return total;
}

function summarizeGeometryNode(geometry: unknown): FeatureGeometrySummary {
  if (!isPlainObject(geometry) || typeof geometry.type !== "string") {
    return { type: null, vertexCount: 0 };
  }
  if (geometry.type === "GeometryCollection" && Array.isArray(geometry.geometries)) {
    let total = 0;
    for (const child of geometry.geometries) {
      total += summarizeGeometryNode(child).vertexCount;
    }
    return { type: geometry.type, vertexCount: total };
  }
  return {
    type: geometry.type,
    vertexCount: countPositions(geometry.coordinates),
  };
}

/** Summarize a feature's geometry type and coordinate count for display. */
export function summarizeFeatureGeometry(
  feature: Record<string, unknown> | null,
): FeatureGeometrySummary {
  if (!feature) return { type: null, vertexCount: 0 };
  return summarizeGeometryNode(feature.geometry);
}

export interface FeatureVersionComparison {
  geometryChanged: boolean;
  changedPropertyKeys: string[];
}

function featureProperties(feature: Record<string, unknown> | null): Record<string, unknown> {
  if (!feature || !isPlainObject(feature.properties)) return {};
  return feature.properties;
}

/**
 * Summarize read-only feature-level differences across competing versions so
 * participants can compare geometry and attributes before picking a version.
 */
export function computeFeatureVersionComparison(
  versions: readonly FeatureRevision[],
): FeatureVersionComparison {
  const nonNull = versions.filter((v) => v.feature !== null);
  if (nonNull.length === 0) {
    return { geometryChanged: false, changedPropertyKeys: [] };
  }
  const hasDelete = nonNull.length !== versions.length;
  const firstGeom = nonNull[0].feature?.geometry ?? null;
  let geometryChanged = hasDelete;
  if (!geometryChanged) {
    for (let i = 1; i < nonNull.length; i += 1) {
      if (!valuesEqual(firstGeom, nonNull[i].feature?.geometry ?? null)) {
        geometryChanged = true;
        break;
      }
    }
  }
  const allKeys = new Set<string>();
  for (const version of nonNull) {
    for (const key of Object.keys(featureProperties(version.feature))) {
      allKeys.add(key);
    }
  }
  const changedPropertyKeys: string[] = [];
  for (const key of Array.from(allKeys).sort()) {
    if (hasDelete) {
      changedPropertyKeys.push(key);
      continue;
    }
    const firstVal = featureProperties(nonNull[0].feature)[key];
    for (let i = 1; i < nonNull.length; i += 1) {
      if (!valuesEqual(firstVal, featureProperties(nonNull[i].feature)[key])) {
        changedPropertyKeys.push(key);
        break;
      }
    }
  }
  return { geometryChanged, changedPropertyKeys };
}

/** Format a feature property value concisely for side-by-side comparison. */
export function formatPropertyPreview(value: unknown, maxLength = 72): string {
  if (value === null || value === undefined) return "-";
  let raw: string;
  if (typeof value === "string") raw = value;
  else if (typeof value === "number" || typeof value === "boolean") raw = String(value);
  else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }
  if (raw.length <= maxLength) return raw;
  return `${raw.slice(0, Math.max(1, maxLength - 1))}…`;
}

function extendBoundsFromCoords(coords: unknown, bounds: [number, number, number, number]): void {
  if (!Array.isArray(coords) || coords.length === 0) return;
  if (typeof coords[0] === "number" && typeof coords[1] === "number") {
    const lng = coords[0];
    const lat = coords[1];
    if (
      Number.isFinite(lng) &&
      Number.isFinite(lat) &&
      Math.abs(lng) <= 180 &&
      Math.abs(lat) <= 90
    ) {
      if (lng < bounds[0]) bounds[0] = lng;
      if (lat < bounds[1]) bounds[1] = lat;
      if (lng > bounds[2]) bounds[2] = lng;
      if (lat > bounds[3]) bounds[3] = lat;
    }
    return;
  }
  for (const child of coords) extendBoundsFromCoords(child, bounds);
}

function extendBoundsFromGeometry(
  geometry: unknown,
  bounds: [number, number, number, number],
): void {
  if (!isPlainObject(geometry)) return;
  if (geometry.type === "GeometryCollection" && Array.isArray(geometry.geometries)) {
    for (const child of geometry.geometries) extendBoundsFromGeometry(child, bounds);
    return;
  }
  extendBoundsFromCoords(geometry.coordinates, bounds);
}

/**
 * Compute `[west, south, east, north]` covering all competing versions of a
 * conflicted feature, or `null` when no valid coordinates exist.
 */
export function computeConflictBounds(
  conflict: FeatureConflict,
): [number, number, number, number] | null {
  const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const version of conflict.versions) {
    if (version.feature) extendBoundsFromGeometry(version.feature.geometry, bounds);
  }
  if (conflict.currentFeature) {
    extendBoundsFromGeometry(conflict.currentFeature.geometry, bounds);
  }
  if (!Number.isFinite(bounds[0]) || !Number.isFinite(bounds[1])) return null;
  return bounds;
}

/** True when `timestamp` can be safely passed to `new Date(timestamp)`. */
function isValidDateMs(timestamp: number): boolean {
  return Number.isFinite(timestamp) && Math.abs(timestamp) <= MAX_VALID_TIMESTAMP_MS;
}

/** Return an ISO-8601 string for a valid epoch-ms timestamp, or `undefined` when out of range. */
export function formatConflictIsoTimestamp(timestamp: number): string | undefined {
  if (!isValidDateMs(timestamp)) return undefined;
  return new Date(timestamp).toISOString();
}

/** Format a revision epoch-ms timestamp using the user's locale. */
export function formatConflictTimestamp(timestamp: number, locale?: string): string {
  if (!isValidDateMs(timestamp)) return "";
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      dateStyle: "short",
      timeStyle: "medium",
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toISOString();
  }
}
