import {
  layerPersistedInProjectSave,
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
      if (layer.metadata?.processingOutput === true) return state;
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
 * adding undo history.
 */
export function clearLayerProcessingOutputFlag(layerId: string | null | undefined): void {
  if (!layerId) return;
  withoutHistory(() => {
    useAppStore.setState((state) => {
      const index = state.layers.findIndex((layer) => layer.id === layerId);
      if (index < 0) return state;
      const layer = state.layers[index];
      if (layer.metadata?.processingOutput !== true) return state;
      const layers = [...state.layers];
      layers[index] = {
        ...layer,
        metadata: withoutProcessingOutputMetadata(layer.metadata),
      };
      return { layers };
    });
  });
}

/**
 * Clear the temporary processing-output indicator on every layer whose data
 * was durably embedded by a project save (leaving local-bytes raster/LiDAR
 * outputs flagged because `.geolibre.json` does not store their binary bytes).
 */
export function clearPersistedProcessingOutputFlags(options?: {
  embedData?: boolean;
  layerIds?: ReadonlySet<string>;
}): void {
  withoutHistory(() => {
    useAppStore.setState((state) => {
      let changed = false;
      const layers = state.layers.map((layer) => {
        if (options?.layerIds && !options.layerIds.has(layer.id)) return layer;
        if (!layerPersistedInProjectSave(layer, options)) return layer;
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
