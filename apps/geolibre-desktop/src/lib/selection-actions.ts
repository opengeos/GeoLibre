import {
  featureSelectionId,
  getGeoArrowFeature,
  hasLayerVectorData,
  invertSelection,
  materializeLayerGeoJson,
  resolveLayerGeoArrow,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { Feature, FeatureCollection } from "geojson";

/**
 * Actions on the live feature selection (#1314), shared by the Edit menu and
 * the layer panel's context menu. The selection always lives on the active
 * layer (`selectedLayerId`), so these act on that layer's features.
 */

/** The layer currently holding the selection, when its features are loaded. */
export function selectionHolderLayer(): GeoLibreLayer | null {
  const store = useAppStore.getState();
  const layer = store.layers.find((l) => l.id === store.selectedLayerId);
  return layer && hasLayerVectorData(layer) ? layer : null;
}

/** The selected features of the active layer, in layer order. */
function selectedFeatures(): {
  layer: GeoLibreLayer;
  features: Feature[];
  indices: number[];
} | null {
  const layer = selectionHolderLayer();
  if (!layer) return null;
  const selected = new Set(useAppStore.getState().selectedFeatureIds);
  if (layer.geojson) {
    const features: Feature[] = [];
    const indices: number[] = [];
    layer.geojson.features.forEach((feature, index) => {
      if (selected.has(featureSelectionId(feature, index))) {
        features.push(feature);
        indices.push(index);
      }
    });
    return { layer, features, indices };
  }
  const batch = resolveLayerGeoArrow(layer);
  if (!batch) return null;
  const features: Feature[] = [];
  const indices: number[] = [];
  for (let i = 0; i < batch.featureCount; i++) {
    const id = String(batch.featureIds ? (batch.featureIds[i] ?? i) : i);
    if (selected.has(id)) {
      const feature = getGeoArrowFeature(batch, i);
      if (feature) {
        features.push(feature as Feature);
        indices.push(i);
      }
    }
  }
  return { layer, features, indices };
}

/**
 * Re-exported from `@geolibre/core`, where it lives so the map's drawing
 * gestures share the one implementation. Kept exported here because the
 * dialogs and menus in this app import it from this module.
 */
export { applyMatchedSelection } from "@geolibre/core";

/**
 * QGIS "Invert selection": select every unselected feature of the active
 * layer. With nothing selected this selects all features.
 */
export function invertLayerSelection(): void {
  const layer = selectionHolderLayer();
  if (!layer) return;
  const store = useAppStore.getState();
  let allIds: string[];
  if (layer.geojson) {
    allIds = layer.geojson.features.map(featureSelectionId);
  } else {
    const batch = resolveLayerGeoArrow(layer);
    if (!batch) return;
    allIds = Array.from({ length: batch.featureCount }, (_, i) =>
      String(batch.featureIds ? (batch.featureIds[i] ?? i) : i),
    );
  }
  store.selectFeatures(invertSelection(allIds, store.selectedFeatureIds));
}

/**
 * Make a layer active without wiping its feature selection. `selectLayer`
 * always clears the selection, so it only runs when the layer is not active
 * yet: a selection made on this layer (Select by expression, a map lasso)
 * survives opening its Style panel, the Style Manager, a Processing tool or
 * its attribute table. Switching to another layer still drops the old
 * layer's ids, which are per-layer and meaningless on the new one.
 *
 * @param layerId - The layer to make active.
 */
export function activateLayerPreservingSelection(layerId: string): void {
  const store = useAppStore.getState();
  if (store.selectedLayerId !== layerId) store.selectLayer(layerId);
}

/**
 * Make a layer active and open its attribute table, keeping a selection made
 * on that layer (see {@link activateLayerPreservingSelection}).
 *
 * @param layerId - The layer whose attribute table to open.
 */
export function openLayerAttributeTable(layerId: string): void {
  activateLayerPreservingSelection(layerId);
  useAppStore.getState().setAttributeTableOpen(true);
}

/**
 * Pin the one selected feature for comparison: hovering another feature of
 * its layer then shows how that feature differs (see `compareFeatureProperties`
 * in `@geolibre/core`). Does nothing unless exactly one feature is selected.
 *
 * @returns Whether a feature was pinned.
 */
export function pinSelectedFeature(): boolean {
  const selection = selectedFeatures();
  if (!selection || selection.features.length !== 1) return false;
  const [feature] = selection.features;
  // The id of the matched feature itself: `selectedFeatureIds` can still hold
  // a stale id next to it, in any order.
  const index = selection.indices[0] ?? -1;
  useAppStore.getState().setComparePin({
    layerId: selection.layer.id,
    featureId: featureSelectionId(feature, index),
    // A snapshot: the comparison is with the feature as it was when pinned.
    properties: { ...(feature.properties ?? {}) },
  });
  return true;
}

/**
 * Open Find similar features. With exactly one feature selected the panel
 * starts from it. With any other selection it opens as it is: asking for a
 * feature, or, when it is open already, on the search it shows (whose matches
 * are the selection, so the command must not throw that search away).
 *
 * @returns Whether the panel was pointed at the selected feature.
 */
export function findSimilarToSelection(): boolean {
  const store = useAppStore.getState();
  const selection = selectedFeatures();
  if (selection?.features.length === 1) {
    const [feature] = selection.features;
    // The id of the matched feature itself, as for the compare pin above.
    const index = selection.indices[0] ?? -1;
    store.setSimilarFeaturesOpen(true, {
      layerId: selection.layer.id,
      featureId: featureSelectionId(feature, index),
    });
    return true;
  }
  // A layer whose features GeoLibre does not hold (vector tiles, a DuckDB
  // query layer) can still have a feature selected by a click. Point the
  // panel at it, and the panel says why it cannot search there.
  const { selectedLayerId, selectedFeatureIds } = store;
  if (!selection && selectedLayerId !== null && selectedFeatureIds.length === 1) {
    store.setSimilarFeaturesOpen(true, {
      layerId: selectedLayerId,
      featureId: selectedFeatureIds[0],
    });
    return true;
  }
  store.setSimilarFeaturesOpen(true, store.ui.similarFeaturesReference);
  return false;
}

/** Clear the selection (keeps the layer active). */
export function clearFeatureSelection(): void {
  useAppStore.getState().selectFeature(null);
}

/** Fit the map to the selected features (re-using the highlight overlay). */
export function zoomToSelection(controller: MapEngine | null): void {
  const store = useAppStore.getState();
  const layer = selectionHolderLayer();
  if (!layer || store.selectedFeatureIds.length === 0) return;
  const target = layer.geojson
    ? layer
    : (() => {
        const geojson = materializeLayerGeoJson(layer);
        return geojson ? { ...layer, geojson } : layer;
      })();
  controller?.highlightFeature(target, store.selectedFeatureIds, { fit: true });
}

/**
 * Materialize the selected features as a new GeoJSON layer. Returns the new
 * layer's id, or null when nothing is selected. `layerName` is the translated
 * display name supplied by the caller.
 */
export function exportSelectionAsLayer(layerName: string): string | null {
  const result = selectedFeatures();
  if (!result || result.features.length === 0) return null;
  const collection: FeatureCollection = {
    type: "FeatureCollection",
    features: result.features,
  };
  return useAppStore.getState().addGeoJsonLayer(layerName, collection);
}
