// The layers of a self-contained export (Share, Export as HTML, Export as
// lightweight HTML): every local or fetched vector layer carries its own
// features, because the exported page or shared project opens where the
// original files and the app's session do not exist. Shared by the Project
// menu and the scripting API, so both export the same layers.

import { isFetchedGeoJson, type GeoLibreLayer } from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { materializeEmbeddableVectorLayers } from "@geolibre/plugins/maplibre-vector";
import { withoutEmbeddedProjectRaster } from "@geolibre/plugins/raster-layer-sync";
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
 * Make local vector layers portable: each carries its own features, so the
 * project restores on another machine or in the browser.
 *
 * Add Vector Layer control layers get their features materialized into
 * `metadata.embeddedGeoJSON`, desktop file references are replaced by the
 * features they point to, and committed edits win over the source.
 *
 * @param layers - Store layers.
 * @param prebuilt - Features the caller already materialized, by layer id, so
 *   they are not read from the control twice. Layers it does not cover (one
 *   added while a save dialog was open) are materialized here.
 * @returns The portable layers.
 */
export async function buildPortableLayers(
  layers: GeoLibreLayer[],
  prebuilt?: ReadonlyMap<string, FeatureCollection>,
): Promise<GeoLibreLayer[]> {
  const embeddable = new Map(prebuilt);
  const uncovered = prebuilt ? layers.filter((layer) => !prebuilt.has(layer.id)) : layers;
  if (uncovered.length > 0) {
    for (const [id, collection] of await materializeEmbeddableVectorLayers(uncovered)) {
      embeddable.set(id, collection);
    }
  }
  return prepareCollaborationLayers(layers, embeddable);
}

/**
 * Build the layers of a self-contained export: the portable layers, plus the
 * features a URL-referenced GeoJSON layer downloaded. GeoTIFFs embedded in a
 * local project file are left out: only an explicit file save carries them.
 *
 * @param layers - Store layers.
 * @returns The layers to pass to the project snapshot.
 */
export async function buildSelfContainedLayers(layers: GeoLibreLayer[]): Promise<GeoLibreLayer[]> {
  return keepFetchedGeoJson(await buildPortableLayers(layers.map(withoutEmbeddedProjectRaster)));
}
