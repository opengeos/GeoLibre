// Out-of-store registry for bulk binary GeoArrow vector datasets.
//
// Storing large typed-array batches directly on Zustand layer records pins
// multi-megabyte buffers inside state and undo snapshots. Holding the immutable
// binary batches here and keeping only a lightweight `datasetId` handle on each
// `GeoLibreLayer` keeps store updates, shallow equality checks, and undo/redo
// snapshots fast while enabling deterministic memory reclamation when layers
// are removed and fall off the history stack.

import type { Feature, FeatureCollection, Geometry } from "geojson";
import {
  estimateGeoArrowByteLength,
  geoArrowHasZCoordinates,
  geoArrowToFeatureCollection,
  getGeoArrowColumnNames,
  sampleGeoArrowFeatures,
  type GeoArrowBatch,
  type GeoArrowGeometryType,
} from "./geoarrow";
import { geojsonHasZCoordinates } from "./geojson-z";

const datasets = new Map<string, GeoArrowBatch>();
const pinnedCounts = new Map<string, number>();
/**
 * WeakMap cache from immutable {@link GeoArrowBatch} to its lazily materialized
 * GeoJSON {@link FeatureCollection}. Note: entries stay resident while the batch
 * remains registered in {@link datasets} and are released when the batch is
 * evicted/pruned or explicitly dropped via {@link clearMaterializedGeoJsonCache}.
 */
const materializedGeoJsonCache = new WeakMap<GeoArrowBatch, FeatureCollection>();
let nextDatasetSeq = 1;

/**
 * Register an immutable {@link GeoArrowBatch} outside the Zustand store and
 * return its lightweight handle ID.
 */
export function registerVectorDataset(batch: GeoArrowBatch): string {
  const id = `vec-ds-${nextDatasetSeq++}`;
  datasets.set(id, batch);
  return id;
}

/**
 * Pin a registered dataset handle so {@link pruneVectorDatasets} does not
 * reclaim it while an async or multi-layer import is still attaching layers to
 * the store. Pair every call with {@link unpinVectorDataset}.
 */
export function pinVectorDataset(id: string): void {
  if (!id) return;
  pinnedCounts.set(id, (pinnedCounts.get(id) ?? 0) + 1);
}

/** Release one pin acquired via {@link pinVectorDataset}. */
export function unpinVectorDataset(id: string): void {
  if (!id) return;
  const count = pinnedCounts.get(id);
  if (count === undefined) return;
  if (count <= 1) {
    pinnedCounts.delete(id);
  } else {
    pinnedCounts.set(id, count - 1);
  }
}

/** Look up a registered {@link GeoArrowBatch} by handle ID. */
export function getVectorDataset(id: string | undefined): GeoArrowBatch | undefined {
  if (!id) return undefined;
  return datasets.get(id);
}

/**
 * Resolve the active {@link GeoArrowBatch} for a layer, preferring its
 * out-of-store `datasetId` handle and falling back to an inline `geoarrow`
 * reference when present.
 */
export function resolveLayerGeoArrow(
  layer: { datasetId?: string; geoarrow?: GeoArrowBatch } | undefined,
): GeoArrowBatch | undefined {
  if (!layer) return undefined;
  if (layer.datasetId) {
    const stored = datasets.get(layer.datasetId);
    if (stored) return stored;
  }
  return layer.geoarrow;
}

/** Minimal layer shape accepted by lazy vector-data accessors. */
export interface VectorDataLayerLike {
  readonly geojson?: FeatureCollection;
  readonly datasetId?: string;
  readonly geoarrow?: GeoArrowBatch;
}

/**
 * Return the layer's {@link FeatureCollection}, lazily materializing from its
 * out-of-store {@link GeoArrowBatch} when `layer.geojson` has been omitted to
 * keep bulk payloads out of Zustand.
 *
 * By default (`cache: false`), one-shot consumers (export, save, SQL
 * registration, attribute mutations) receive a fresh collection without pinning
 * a permanent duplicate copy in {@link materializedGeoJsonCache}. Repeated
 * render paths (map sync, 3D elevation overlay) can pass `{ cache: true }` to
 * reuse the cached instance across frames.
 *
 * Returns `undefined` when the layer carries neither GeoJSON nor GeoArrow data.
 */
export function materializeLayerGeoJson(
  layer: VectorDataLayerLike | undefined,
  options?: { cache?: boolean },
): FeatureCollection | undefined {
  if (!layer) return undefined;
  if (layer.geojson) return layer.geojson;
  const batch = resolveLayerGeoArrow(layer);
  if (!batch) return undefined;
  const cached = materializedGeoJsonCache.get(batch);
  if (cached) return cached;
  const materialized = geoArrowToFeatureCollection(batch) as FeatureCollection;
  if (options?.cache) {
    materializedGeoJsonCache.set(batch, materialized);
  }
  return materialized;
}

/**
 * True when the layer's inline GeoJSON or out-of-store GeoArrow batch carries
 * finite, non-zero Z coordinates (or any finite Z when `includeZero` is true).
 * Avoids materializing GeoJSON for dataset-backed layers.
 */
export function layerHasZCoordinates(
  layer: VectorDataLayerLike | undefined,
  includeZero = false,
): boolean {
  if (!layer) return false;
  if (layer.geojson) return geojsonHasZCoordinates(layer.geojson, includeZero);
  return geoArrowHasZCoordinates(resolveLayerGeoArrow(layer), includeZero);
}

/**
 * True when the layer holds local vector features either inline in `geojson`
 * or out-of-store via `datasetId` / `geoarrow`.
 */
export function hasLayerVectorData(layer: VectorDataLayerLike | undefined): boolean {
  if (!layer) return false;
  return Boolean(layer.geojson || resolveLayerGeoArrow(layer));
}

/**
 * Feature count of a local vector layer in O(1), without materializing GeoJSON
 * for out-of-store GeoArrow datasets.
 */
export function getLayerFeatureCount(layer: VectorDataLayerLike | undefined): number {
  if (!layer) return 0;
  if (layer.geojson) return layer.geojson.features.length;
  return resolveLayerGeoArrow(layer)?.featureCount ?? 0;
}

/**
 * Drop the cached materialized GeoJSON for a {@link GeoArrowBatch} so one-shot
 * consumers (such as export or project save) do not pin a duplicate copy for
 * the rest of the batch's lifetime.
 */
export function clearMaterializedGeoJsonCache(batch: GeoArrowBatch | undefined): void {
  if (batch) materializedGeoJsonCache.delete(batch);
}

/**
 * Sample up to `maxCount` leading features from a vector layer without
 * materializing the full collection for out-of-store GeoArrow datasets.
 */
export function getLayerSampleFeatures(
  layer: VectorDataLayerLike | undefined,
  maxCount: number,
): Feature<Geometry | null>[] {
  if (!layer || !Number.isFinite(maxCount) || maxCount <= 0) return [];
  const limit = Math.floor(maxCount);
  if (layer.geojson) {
    return layer.geojson.features.length <= limit
      ? layer.geojson.features
      : layer.geojson.features.slice(0, limit);
  }
  const batch = resolveLayerGeoArrow(layer);
  if (!batch) return [];
  return sampleGeoArrowFeatures(batch, limit).features;
}

/**
 * Return the attribute field names of a vector layer in O(columns) for columnar
 * out-of-store datasets, or by scanning a bounded sample of GeoJSON features.
 */
export function getLayerFieldNames(
  layer: VectorDataLayerLike | undefined,
  sampleLimit = 500,
): string[] {
  if (!layer) return [];
  const batch = resolveLayerGeoArrow(layer);
  if (!layer.geojson && batch) {
    return getGeoArrowColumnNames(batch);
  }
  const features = layer.geojson?.features;
  if (!features || features.length === 0) return [];
  const names = new Set<string>();
  const limit = Math.min(features.length, sampleLimit);
  for (let i = 0; i < limit; i++) {
    const props = features[i]?.properties;
    if (!props) continue;
    for (const key of Object.keys(props)) names.add(key);
  }
  return [...names];
}

/** Map a {@link GeoArrowGeometryType} to its dominant geometry family. */
export function geoArrowGeometryFamily(
  geometryType: GeoArrowGeometryType,
): "point" | "line" | "polygon" {
  switch (geometryType) {
    case "Point":
    case "MultiPoint":
      return "point";
    case "LineString":
    case "MultiLineString":
      return "line";
    case "Polygon":
    case "MultiPolygon":
      return "polygon";
  }
}

/** Remove one registered dataset handle explicitly. */
export function deleteVectorDataset(id: string): boolean {
  pinnedCounts.delete(id);
  const existing = datasets.get(id);
  if (existing) clearMaterializedGeoJsonCache(existing);
  return datasets.delete(id);
}

/**
 * Reclaim every registered dataset whose handle is not in `activeIds` and is
 * not currently pinned by an in-flight import.
 *
 * @returns The number of reclaimed dataset entries.
 */
export function pruneVectorDatasets(activeIds: ReadonlySet<string>): number {
  let removed = 0;
  for (const [id, batch] of datasets.entries()) {
    if (!activeIds.has(id) && !pinnedCounts.has(id)) {
      clearMaterializedGeoJsonCache(batch);
      datasets.delete(id);
      removed++;
    }
  }
  return removed;
}

/** Number of datasets currently held in the out-of-store registry. */
export function vectorDatasetCount(): number {
  return datasets.size;
}

/** Total estimated byte size of all datasets currently held in the registry. */
export function vectorDatasetTotalBytes(): number {
  let total = 0;
  for (const batch of datasets.values()) {
    total += estimateGeoArrowByteLength(batch);
  }
  return total;
}

/** Clear all entries from the registry. Intended for test isolation. */
export function clearVectorDatasets(): void {
  datasets.clear();
  pinnedCounts.clear();
}
