// The layers of a self-contained export (Share, Export as HTML, Export as
// lightweight HTML): every local or fetched vector layer carries its own
// features, because the exported page or shared project opens where the
// original files and the app's session do not exist. Shared by the Project
// menu and the scripting API, so both export the same layers.

import { isFetchedGeoJson, type GeoLibreLayer } from "@geolibre/core";
import { materializeEmbeddableVectorLayers } from "@geolibre/plugins/maplibre-vector";
import { prepareCollaborationLayers } from "./collaboration-layers";

/**
 * Keep the features a URL-referenced GeoJSON layer downloaded.
 *
 * A save leaves the fetched copy out (the reopened project fetches it again);
 * a self-contained export carries it. Fetched collections are tracked by
 * identity, so a shallow copy is no longer "fetched" and is embedded.
 *
 * @param layers - Store layers.
 * @returns The layers, with each fetched collection replaced by a copy.
 */
export function keepFetchedGeoJson(layers: GeoLibreLayer[]): GeoLibreLayer[] {
  return layers.map((layer) =>
    layer.geojson && isFetchedGeoJson(layer.geojson)
      ? { ...layer, geojson: { ...layer.geojson } }
      : layer,
  );
}

/**
 * Build the layers of a self-contained export from the store layers.
 *
 * Add Vector Layer control layers get their features materialized into
 * `metadata.embeddedGeoJSON`, desktop file references are replaced by the
 * features they point to, committed edits win over the source, and fetched
 * URL GeoJSON is kept.
 *
 * @param layers - Store layers.
 * @returns The layers to pass to the project snapshot.
 */
export async function buildSelfContainedLayers(layers: GeoLibreLayer[]): Promise<GeoLibreLayer[]> {
  return keepFetchedGeoJson(
    prepareCollaborationLayers(layers, await materializeEmbeddableVectorLayers(layers)),
  );
}
