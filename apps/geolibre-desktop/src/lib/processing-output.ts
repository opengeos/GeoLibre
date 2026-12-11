import {
  type GeoLibreLayer,
  layerPersistedInProjectSave,
  PROCESSING_OUTPUT_METADATA_KEY,
  useAppStore,
  withProcessingOutputMetadata,
  withoutHistory,
  withoutProcessingOutputMetadata,
} from "@geolibre/core";

/**
 * Mark a newly added processing output layer as unsaved/temporary without
 * recording an extra undo step (GeoLibre#3984).
 */
export function markLayerAsProcessingOutput(layerId: string | null | undefined): void {
  if (!layerId) return;
  withoutHistory(() => {
    useAppStore.setState((state) => {
      const index = state.layers.findIndex((layer) => layer.id === layerId);
      if (index < 0) return state;
      const layer = state.layers[index];
      if (layer.metadata?.[PROCESSING_OUTPUT_METADATA_KEY] === true) return state;
      const layers = [...state.layers];
      layers[index] = {
        ...layer,
        metadata: withProcessingOutputMetadata(layer.metadata),
      };
      return { layers };
    });
  });
}

/**
 * Clear the temporary processing-output indicator on a layer after it has been
 * exported or written to a persistent file, without dirtying the project or
 * adding undo history. Optionally links `localFilePath` for exported binary
 * raster/LiDAR layers on desktop so project save/reopen can find the exported file.
 */
export function clearLayerProcessingOutputFlag(
  layerId: string | null | undefined,
  options?: { localFilePath?: string },
): void {
  if (!layerId) return;
  withoutHistory(() => {
    useAppStore.setState((state) => {
      const index = state.layers.findIndex((layer) => layer.id === layerId);
      if (index < 0) return state;
      const layer = state.layers[index];
      const nextLocalPath = options?.localFilePath?.trim();
      const hasFlag = layer.metadata?.[PROCESSING_OUTPUT_METADATA_KEY] === true;
      const needsPathLink =
        Boolean(nextLocalPath) && layer.metadata?.localFilePath !== nextLocalPath;
      if (!hasFlag && !needsPathLink) return state;
      const layers = [...state.layers];
      const cleaned = withoutProcessingOutputMetadata(layer.metadata);
      layers[index] = {
        ...layer,
        metadata: nextLocalPath ? { ...cleaned, localFilePath: nextLocalPath } : cleaned,
      };
      return { layers };
    });
  });
}

function layerPersistenceFingerprint(layer: GeoLibreLayer): unknown {
  return layer.geojson ?? layer.source?.url ?? null;
}

/**
 * Capture the data references of temporary processing outputs included in a
 * project save BEFORE writing, so {@link clearPersistedProcessingOutputFlags}
 * only clears layers whose data was actually written (and not recomputed while
 * the save was in flight).
 */
export function snapshotPersistedProcessingOutputs(
  layers: readonly GeoLibreLayer[],
): Map<string, unknown> {
  const snapshot = new Map<string, unknown>();
  for (const layer of layers) {
    if (!layerPersistedInProjectSave(layer)) continue;
    snapshot.set(layer.id, layerPersistenceFingerprint(layer));
  }
  return snapshot;
}

/**
 * Clear the temporary processing-output indicator on every layer whose data
 * was durably embedded by a project save (leaving local-bytes raster/LiDAR
 * outputs flagged because `.geolibre.json` does not store their binary bytes).
 */
export function clearPersistedProcessingOutputFlags(options?: {
  layerIds?: ReadonlySet<string>;
  expectedDataByLayerId?: ReadonlyMap<string, unknown>;
}): void {
  withoutHistory(() => {
    useAppStore.setState((state) => {
      let changed = false;
      const layers = state.layers.map((layer) => {
        if (options?.layerIds && !options.layerIds.has(layer.id)) return layer;
        if (options?.expectedDataByLayerId) {
          if (!options.expectedDataByLayerId.has(layer.id)) return layer;
          if (options.expectedDataByLayerId.get(layer.id) !== layerPersistenceFingerprint(layer)) {
            return layer;
          }
        }
        if (!layerPersistedInProjectSave(layer)) return layer;
        changed = true;
        return {
          ...layer,
          metadata: withoutProcessingOutputMetadata(layer.metadata),
        };
      });
      return changed ? { layers } : state;
    });
  });
}
