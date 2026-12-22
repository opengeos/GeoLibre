// Re-adding a Layer Library entry (issue #1520) puts the saved layer record
// back in the store, which is the whole job for a layer GeoLibre renders itself
// (`MapController.syncLayers` reconciles it like any other). A **control-painted**
// layer is different: the plugin that owns it creates the real MapLibre/deck.gl
// output, and it only does so when its restore pass runs — which normally
// happens once per project load. Without that pass the re-added layer shows in
// the Layers panel and draws nothing.
//
// So a library add re-runs the one restore pass that owns the layer's kind.
// Those functions are store-driven and idempotent (they skip layers their
// control already has and drop control layers the store no longer lists), which
// is exactly what the project-load path relies on, so invoking one for a single
// new layer is safe.

import i18next from "i18next";
import {
  controlRendersLayer,
  isExternalNativeLayerRecord,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  ADOPTED_VECTOR_SOURCE_KIND,
  VECTOR_SOURCE_KIND,
} from "@geolibre/plugins/vector-layer-sync";
import {
  LIDAR_SOURCE_KIND,
  restoreLidarLayers,
  restoreZarrLayers,
  ZARR_SOURCE_KIND,
} from "@geolibre/plugins/component-helpers";
import {
  PLANETARY_COMPUTER_SOURCE_KIND,
  restorePlanetaryComputerLayers,
} from "@geolibre/plugins/maplibre-planetary-computer";
import { RASTER_SOURCE_KIND } from "@geolibre/plugins/raster-symbology-texture";
import { restoreRasterLayers } from "@geolibre/plugins/maplibre-raster";
import {
  restoreThreeDTilesLayers,
  THREE_D_TILES_SOURCE_KIND,
} from "@geolibre/plugins/maplibre-3d-tiles";
import { restoreVectorLayers } from "@geolibre/plugins/maplibre-vector";
import { type GeoLibreAppAPI } from "@geolibre/plugins";
import { notify } from "./notify";

/**
 * `metadata.sourceKind` values of the control-painted layer kinds whose restore
 * pass we can re-run, mapped to that pass. Every key is the constant its own
 * plugin writes onto the store layer — never a copy of the literal — because the
 * failure mode of a drifted key is silent: "Save to My Data" simply stops
 * appearing for that layer type, and an entry saved earlier re-adds unrendered.
 *
 * A layer whose kind is absent here is left to the store sync, which is correct
 * for every GeoLibre-rendered layer; for a control-painted kind, being absent is
 * what makes `canRestoreLibraryLayer` refuse to offer it in the first place.
 */
const RESTORE_BY_SOURCE_KIND: Record<string, (app: GeoLibreAppAPI) => void | Promise<void>> = {
  [VECTOR_SOURCE_KIND]: restoreVectorLayers,
  // GeoLibre renders an adopted layer, but one re-added from a path-only entry
  // has no features until the vector control reads the file again.
  [ADOPTED_VECTOR_SOURCE_KIND]: restoreVectorLayers,
  [RASTER_SOURCE_KIND]: restoreRasterLayers,
  [PLANETARY_COMPUTER_SOURCE_KIND]: restorePlanetaryComputerLayers,
  [THREE_D_TILES_SOURCE_KIND]: restoreThreeDTilesLayers,
  [LIDAR_SOURCE_KIND]: restoreLidarLayers,
  [ZARR_SOURCE_KIND]: restoreZarrLayers,
};

/**
 * Kinds whose layers are created by their control but do **not** set
 * `metadata.customLayerType`, so {@link controlRendersLayer} cannot recognize
 * them. Planetary Computer is one: its store layer carries only
 * `externalNativeLayer` / `sourceKind` / `nativeLayerIds`.
 *
 * Without this list, `canRestoreLibraryLayer` would return true for such a layer
 * through the "the map sync rebuilds it" branch — correct today only because the
 * kind also happens to have a restore pass registered below. Listing it makes
 * the gate depend on the restore entry rather than on that coincidence, so
 * removing a kind from {@link RESTORE_BY_SOURCE_KIND} stops offering it instead
 * of silently saving entries that re-add unrendered.
 */
const CONTROL_CREATED_WITHOUT_CUSTOM_LAYER_TYPE: ReadonlySet<string> = new Set([
  PLANETARY_COMPUTER_SOURCE_KIND,
  ZARR_SOURCE_KIND,
]);

/** The restore pass that renders `layer`, or undefined when it needs none. */
function restorePassFor(
  layer: GeoLibreLayer,
): ((app: GeoLibreAppAPI) => void | Promise<void>) | undefined {
  const sourceKind = layer.metadata.sourceKind;
  return typeof sourceKind === "string" ? RESTORE_BY_SOURCE_KIND[sourceKind] : undefined;
}

/**
 * Whether re-adding `layer` from the Layer Library will actually render it. The
 * map's own sync rebuilds most external-native layers straight from the store
 * record — PMTiles, Esri Wayback, basemap-control and web-service rasters, the
 * generic raster-tile path, and the GeoJSON fall-through. Only a custom-render
 * layer ({@link controlRendersLayer}) needs its control to recreate the map
 * output, and for those we need a restore pass for that kind.
 *
 * This is the capability `canSaveLayerToLibrary` gates "Save to My Data" on, so
 * a layer that would re-add blank is never offered in the first place. Adding a
 * kind to {@link RESTORE_BY_SOURCE_KIND} therefore also makes it saveable — the
 * two cannot drift apart.
 *
 * @param layer - The layer being considered for the library.
 * @returns Whether the layer can be re-added and rendered.
 */
export function canRestoreLibraryLayer(layer: GeoLibreLayer): boolean {
  if (!isExternalNativeLayerRecord(layer)) return true;
  const sourceKind = layer.metadata.sourceKind;
  const controlCreated =
    controlRendersLayer(layer) ||
    (typeof sourceKind === "string" && CONTROL_CREATED_WITHOUT_CUSTOM_LAYER_TYPE.has(sourceKind));
  return controlCreated ? restorePassFor(layer) !== undefined : true;
}

/**
 * Run the plugin restore pass that renders `layer`, if it is control-painted and
 * needs one. A no-op for a layer the map sync rebuilds from the record.
 *
 * **Does not wait for the layer to appear.** Four of the five passes are
 * `(app) => void` and fire their real work into a floating `void (async () =>
 * …)()` internally (see `restoreVectorLayers`), so awaiting them only spans the
 * dispatch; only `restoreLidarLayers` returns a real promise. Making this
 * genuinely awaitable means changing those plugins' signatures, which the
 * project-load path shares — out of scope here, so the caller's busy flag covers
 * the dispatch window rather than the full re-ingest.
 *
 * Project History's "Restore this layer" re-adds a layer the same way and
 * reuses this for the same reason.
 *
 * @param layer - The layer just re-added (from the Layer Library or a project
 *   snapshot).
 * @param app - The plugin app API (from `createAppAPI`).
 * @param options - `failureNotice` builds the error notice text shown
 *   when the pass throws or rejects (defaults to the Layer Library's). A pass
 *   that settles its replays internally (the vector pass) logs a failed
 *   re-read instead, the same as on project load, so this does not fire then.
 * @returns Resolves once the pass has been dispatched (immediately when none was
 *   needed). The passes log their own per-layer failures.
 */
export async function restoreLibraryLayer(
  layer: GeoLibreLayer,
  app: GeoLibreAppAPI,
  options: { failureNotice?: (name: string) => string } = {},
): Promise<void> {
  // An adopted vector entry saved by path alone carries no features, so it
  // needs its pass even though GeoLibre, not a control, renders it.
  const adoptedWithoutFeatures =
    layer.metadata.sourceKind === ADOPTED_VECTOR_SOURCE_KIND && !layer.geojson;
  if (!isExternalNativeLayerRecord(layer) && !adoptedWithoutFeatures) return;
  const restore = restorePassFor(layer);
  if (!restore) return;
  try {
    await restore(app);
  } catch (error) {
    console.error(`[GeoLibre] Failed to redraw the re-added layer "${layer.name}"`, error);
    notify.error(
      options.failureNotice?.(layer.name) ??
        i18next.t("notifications.libraryLayerRestoreFailed", {
          name: layer.name,
        }),
      { error },
    );
  }
}
