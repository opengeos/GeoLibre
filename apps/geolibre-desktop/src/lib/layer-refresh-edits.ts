import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { arcGISLayerHasPendingEdits } from "@geolibre/plugins/arcgis-layer";
import { getGeometryEditTargetLayerId } from "@geolibre/plugins/geo-editor-state";
import { getOutboxSnapshot } from "./edit-sync/edit-outbox-store";
import { isRefreshBlockedByPendingEdits, type PendingEditContext } from "./layer-refresh";

/**
 * Build a {@link PendingEditContext} for `layerId`, defaulting any omitted
 * signal to the current live store / plugin state.
 */
export function buildLayerPendingEditContext(
  layerId: string,
  overrides: Partial<PendingEditContext> = {},
): PendingEditContext {
  return {
    geometryEditLayerId:
      overrides.geometryEditLayerId !== undefined
        ? overrides.geometryEditLayerId
        : getGeometryEditTargetLayerId(),
    attributeTableDrafts:
      overrides.attributeTableDrafts ?? useAppStore.getState().ui.attributeTableDrafts,
    hasArcGisPendingEdits:
      overrides.hasArcGisPendingEdits !== undefined
        ? overrides.hasArcGisPendingEdits
        : arcGISLayerHasPendingEdits(layerId),
    outboxEntries: overrides.outboxEntries ?? getOutboxSnapshot().entries,
  };
}

/**
 * True when pending edits currently block refreshing `layer`, using live store,
 * Geo Editor, ArcGIS, and offline edit outbox state.
 */
export function isLayerRefreshBlockedByLiveEdits(
  layer: GeoLibreLayer,
  overrides: Partial<PendingEditContext> = {},
): boolean {
  return isRefreshBlockedByPendingEdits(layer, buildLayerPendingEditContext(layer.id, overrides));
}
