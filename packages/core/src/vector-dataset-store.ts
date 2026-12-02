// Out-of-store registry for bulk binary GeoArrow vector datasets.
//
// Storing large typed-array batches directly on Zustand layer records pins
// multi-megabyte buffers inside state and undo snapshots. Holding the immutable
// binary batches here and keeping only a lightweight `datasetId` handle on each
// `GeoLibreLayer` keeps store updates, shallow equality checks, and undo/redo
// snapshots fast while enabling deterministic memory reclamation when layers
// are removed and fall off the history stack.

import { estimateGeoArrowByteLength, type GeoArrowBatch } from "./geoarrow";

const datasets = new Map<string, GeoArrowBatch>();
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

/** Remove one registered dataset handle explicitly. */
export function deleteVectorDataset(id: string): boolean {
  return datasets.delete(id);
}

/**
 * Reclaim every registered dataset whose handle is not in `activeIds`.
 *
 * @returns The number of reclaimed dataset entries.
 */
export function pruneVectorDatasets(activeIds: ReadonlySet<string>): number {
  let removed = 0;
  for (const id of datasets.keys()) {
    if (!activeIds.has(id)) {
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
}
