/**
 * Multiplayer collaboration presence and peer-diff helpers building on Yjs sync
 * and `collab-protocol.ts`:
 *   1. Follow Presenter / Spotlight camera synchronization (loop-safe)
 *   2. Live labeled cursor trails with bounded ring buffer & TTL opacity decay
 *   3. Structured peer-edit visual diff comparing two `GeoLibreProject` snapshots
 */

import type { CollaborationPresence, GeoLibreProject, MapViewState } from "@geolibre/core";

/** One timestamped geographic cursor sample in a peer's cursor trail. */
export interface CursorTrailSample {
  readonly lng: number;
  readonly lat: number;
  readonly timestamp: number;
}

/** Render-ready trail point with normalized decay opacity in `[0, 1]`. */
export interface RenderedCursorTrailPoint extends CursorTrailSample {
  readonly opacity: number;
}

/** Per-peer cursor trail map keyed by participant `clientId`. */
export type CursorTrailMap = Readonly<Record<string, readonly CursorTrailSample[]>>;

/**
 * Append a new cursor coordinate to `clientId`'s bounded trail ring buffer and
 * prune expired samples older than `maxAgeMs`.
 */
export function appendCursorTrailPoint(
  trails: CursorTrailMap,
  clientId: string,
  point: { readonly lng: number; readonly lat: number },
  now: number,
  options?: { maxPoints?: number; maxAgeMs?: number },
): CursorTrailMap {
  if (!Number.isFinite(point.lng) || !Number.isFinite(point.lat)) {
    return trails;
  }
  const maxPoints = Math.max(2, Math.min(32, Math.round(options?.maxPoints ?? 10)));
  const maxAgeMs = Math.max(250, options?.maxAgeMs ?? 2500);
  const cutoff = now - maxAgeMs;

  const existing = Object.prototype.hasOwnProperty.call(trails, clientId) ? trails[clientId] : [];
  const kept = existing.filter((s) => s.timestamp >= cutoff);
  const next = [...kept, { lng: point.lng, lat: point.lat, timestamp: now }].slice(-maxPoints);
  return { ...trails, [clientId]: next };
}

/**
 * Return live cursor trail points with smooth age-based opacity decay, removing
 * any samples older than `maxAgeMs`.
 */
export function renderCursorTrail(
  trails: CursorTrailMap,
  clientId: string,
  now: number,
  options?: { maxAgeMs?: number },
): RenderedCursorTrailPoint[] {
  const maxAgeMs = Math.max(250, options?.maxAgeMs ?? 2500);
  const samples = Object.prototype.hasOwnProperty.call(trails, clientId) ? trails[clientId] : [];
  const out: RenderedCursorTrailPoint[] = [];
  for (const s of samples) {
    const age = now - s.timestamp;
    if (age < 0 || age > maxAgeMs) continue;
    const opacity = Math.max(0, Math.min(1, 1 - age / maxAgeMs));
    out.push({ ...s, opacity });
  }
  return out;
}

/**
 * Resolve the target camera view when Following a Presenter (or Spotlight mode).
 * Returns `null` if no presenter is selected, the local user IS the presenter
 * (preventing camera echo loops), or the presenter has not broadcast a camera yet.
 */
export function resolvePresenterCameraSync(
  spotlightClientId: string | null,
  presenceByClientId: Readonly<Record<string, CollaborationPresence>>,
  localClientId: string,
): { presenterName: string; presenterColor: string; view: MapViewState } | null {
  if (!spotlightClientId || spotlightClientId === localClientId) return null;
  const presenter = Object.prototype.hasOwnProperty.call(presenceByClientId, spotlightClientId)
    ? presenceByClientId[spotlightClientId]
    : undefined;
  if (!presenter?.view) return null;
  return {
    presenterName: presenter.displayName,
    presenterColor: presenter.color,
    view: presenter.view,
  };
}

/** One layer-level diff entry in a peer-edit visual diff drawer. */
export interface PeerLayerDiffEntry {
  readonly layerId: string;
  readonly layerName: string;
  readonly change: "added" | "removed" | "modified";
  readonly changedFields: readonly string[];
}

/** Structured project diff between a local baseline and an incoming peer snapshot. */
export interface ProjectPeerDiff {
  readonly layers: readonly PeerLayerDiffEntry[];
  readonly layerOrderChanged: boolean;
  readonly basemapChanged: boolean;
  readonly viewChanged: boolean;
  readonly hasChanges: boolean;
}

const LAYER_COMPARE_KEYS = [
  "name",
  "visible",
  "opacity",
  "style",
  "rasterStyle",
  "filterExpression",
  "blendMode",
  "order",
] as const;

/** Key-order-independent deterministic JSON serialization for diff comparison. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function geojsonDiffers(
  a: GeoLibreProject["layers"][number]["geojson"],
  b: GeoLibreProject["layers"][number]["geojson"],
): boolean {
  if (a === b) return false;
  if (!a || !b) return true;
  const fa = a.features;
  const fb = b.features;
  if (fa.length !== fb.length) return true;
  // Fast native JSON.stringify short-circuit avoids JS-level recursive key
  // sorting when unchanged features share identical key order; fall back to
  // canonicalJson only when strings differ so reordered keys still compare equal.
  if (JSON.stringify(fa) === JSON.stringify(fb)) return false;
  return canonicalJson(fa) !== canonicalJson(fb);
}

/**
 * Compute a concise human-readable diff between two {@link GeoLibreProject}
 * snapshots so collaborators can review incoming peer changes in a diff drawer.
 */
export function computeProjectPeerDiff(
  base: GeoLibreProject,
  incoming: GeoLibreProject,
): ProjectPeerDiff {
  const baseById = new Map(base.layers.map((l) => [l.id, l]));
  const nextById = new Map(incoming.layers.map((l) => [l.id, l]));
  const diffs: PeerLayerDiffEntry[] = [];

  for (const nextLayer of incoming.layers) {
    const prevLayer = baseById.get(nextLayer.id);
    if (!prevLayer) {
      diffs.push({
        layerId: nextLayer.id,
        layerName: nextLayer.name,
        change: "added",
        changedFields: [],
      });
      continue;
    }
    const changedFields: string[] = [];
    for (const key of LAYER_COMPARE_KEYS) {
      const a = (prevLayer as unknown as Record<string, unknown>)[key];
      const b = (nextLayer as unknown as Record<string, unknown>)[key];
      if (canonicalJson(a) !== canonicalJson(b)) {
        changedFields.push(key);
      }
    }
    if (geojsonDiffers(prevLayer.geojson, nextLayer.geojson)) {
      changedFields.push("features");
    }
    if (changedFields.length > 0) {
      diffs.push({
        layerId: nextLayer.id,
        layerName: nextLayer.name,
        change: "modified",
        changedFields,
      });
    }
  }

  for (const prevLayer of base.layers) {
    if (!nextById.has(prevLayer.id)) {
      diffs.push({
        layerId: prevLayer.id,
        layerName: prevLayer.name,
        change: "removed",
        changedFields: [],
      });
    }
  }

  // Detect layer stacking reorder even when individual layer properties did not change
  const baseSharedIds = base.layers.filter((l) => nextById.has(l.id)).map((l) => l.id);
  const nextSharedIds = incoming.layers.filter((l) => baseById.has(l.id)).map((l) => l.id);
  const layerOrderChanged =
    baseSharedIds.length === nextSharedIds.length &&
    baseSharedIds.some((id, idx) => nextSharedIds[idx] !== id);

  const basemapChanged =
    base.basemapStyleUrl !== incoming.basemapStyleUrl ||
    base.basemapVisible !== incoming.basemapVisible ||
    (base.basemapOpacity ?? 1) !== (incoming.basemapOpacity ?? 1);

  const viewChanged =
    Math.abs((base.mapView.center[0] ?? 0) - (incoming.mapView.center[0] ?? 0)) > 1e-4 ||
    Math.abs((base.mapView.center[1] ?? 0) - (incoming.mapView.center[1] ?? 0)) > 1e-4 ||
    Math.abs((base.mapView.zoom ?? 0) - (incoming.mapView.zoom ?? 0)) > 1e-2 ||
    Math.abs((base.mapView.bearing ?? 0) - (incoming.mapView.bearing ?? 0)) > 1e-2 ||
    Math.abs((base.mapView.pitch ?? 0) - (incoming.mapView.pitch ?? 0)) > 1e-2;

  return {
    layers: diffs,
    layerOrderChanged,
    basemapChanged,
    viewChanged,
    hasChanges: diffs.length > 0 || layerOrderChanged || basemapChanged || viewChanged,
  };
}
