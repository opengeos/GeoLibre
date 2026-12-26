/** The layer sync of the headless entry, apart from its other exports. */
import { styleValue, type GeoLibreLayer } from "@geolibre/core";
import type * as maplibregl from "maplibre-gl";
import { BufferResync } from "./derived-geometry";
import { externalSourceIdsFor, removeLayerFromMap, syncLayer } from "./layer-sync";
import { generatorSourceId, invertedSourceId, labelSourceId, sourceId } from "./style-layer-ids";

export interface LayerSync {
  /** Diff-sync the full layer list (bottom-to-top stacking order). */
  sync(layers: GeoLibreLayer[]): void;
  /** Remove every layer this sync previously added. */
  dispose(): void;
}

/** Syncs `layer` where it stands in the stack, below whatever is drawn above it now. */
function syncLayerInPlace(map: maplibregl.Map, layer: GeoLibreLayer): void {
  const sources = new Set(
    [sourceId, labelSourceId, invertedSourceId, generatorSourceId].map((id) => id(layer.id)),
  );
  const order = map.getLayersOrder();
  const top = order.map((id) => sources.has(map.getLayer(id)?.source ?? "")).lastIndexOf(true);
  syncLayer(map, layer, top < 0 ? undefined : order[top + 1]);
}

/**
 * Reapplies the input order among synchronized layers. Unlike MapController,
 * this headless sync does not compute style-layer anchors, so it cannot preserve
 * their placement relative to unmanaged or asynchronously inserted layers.
 */
export function createLayerSync(map: maplibregl.Map): LayerSync {
  let synced: GeoLibreLayer[] = [];
  const bufferResync = new BufferResync(() => {
    for (const layer of synced) {
      if (styleValue(layer.style, "geometryGenerator") === "buffer") syncLayerInPlace(map, layer);
    }
  });

  return {
    sync(layers) {
      const nextIds = new Set(layers.map((layer) => layer.id));
      const previousById = new Map(synced.map((layer) => [layer.id, layer]));
      // Every layer in `layers` is on the map when this sync ends — including the ones the reorder
      // loop below takes off and puts straight back — so a source any of them draws from stays.
      const survivingSourceIds = externalSourceIdsFor(layers);
      for (const previous of synced) {
        if (!nextIds.has(previous.id)) {
          removeLayerFromMap(map, previous.id, previous, survivingSourceIds);
        }
      }

      // Input order is bottom-to-top: each addLayer without an anchor lands on
      // top of the previous one, so re-adding the whole tail in order rebuilds
      // the stack. MapLibre leaves an existing layer exactly where it is, so a
      // layer that only moved has to be removed first or it keeps its old
      // position and the documented order silently stops holding. Find the
      // lowest position whose occupant changed -- a layer that moved, or a new
      // layer inserted below existing ones -- and rebuild from there up.
      const keptIds = synced.map((layer) => layer.id).filter((id) => nextIds.has(id));
      let rebuildFrom = layers.length;
      let keptIndex = 0;
      for (let index = 0; index < layers.length; index += 1) {
        const id = layers[index].id;
        if (!previousById.has(id) || id !== keptIds[keptIndex]) {
          rebuildFrom = index;
          break;
        }
        keptIndex += 1;
      }
      for (let index = rebuildFrom; index < layers.length; index += 1) {
        const previous = previousById.get(layers[index].id);
        if (previous) removeLayerFromMap(map, layers[index].id, previous, survivingSourceIds);
      }

      for (const layer of layers) syncLayer(map, layer);
      synced = [...layers];
      void bufferResync.afterSync(synced);
    },
    dispose() {
      for (const layer of synced) removeLayerFromMap(map, layer.id, layer);
      synced = [];
    },
  };
}
