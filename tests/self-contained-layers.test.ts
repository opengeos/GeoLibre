import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  isFetchedGeoJson,
  projectFromStore,
  rememberFetchedGeoJson,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { buildLightweightHtml } from "../apps/geolibre-desktop/src/lib/lightweight-html-export";
import {
  buildSelfContainedLayers,
  keepFetchedGeoJson,
} from "../apps/geolibre-desktop/src/lib/self-contained-layers";
import { geojsonLayer } from "./helpers/layer-fixtures";

function points(name: string): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { name },
        geometry: { type: "Point", coordinates: [11.877, 45.407] },
      },
    ],
  };
}

/** A URL-referenced layer holding its downloaded features, and a desktop file reference. */
function sourceBackedLayers(): GeoLibreLayer[] {
  return [
    geojsonLayer({
      id: "fetched",
      name: "Fetched",
      source: { type: "geojson", data: "https://example.com/points.geojson" },
      geojson: rememberFetchedGeoJson(points("fetched")),
    }),
    geojsonLayer({
      id: "local-file",
      name: "Local file",
      geojson: points("local"),
      metadata: { localFileReloadable: true },
    }),
  ];
}

/** The lightweight page of the current store with `layers`, as an export builds it. */
function exportPage(layers: GeoLibreLayer[]) {
  const state = useAppStore.getState();
  return buildLightweightHtml({
    project: projectFromStore({ ...state, layers, interaction: state.projectInteraction }),
    title: "Padova",
  });
}

describe("self-contained export layers", () => {
  beforeEach(() => {
    useAppStore.getState().newProject();
  });

  it("copies a fetched collection so a save no longer leaves it out", () => {
    const [fetched, local] = sourceBackedLayers();
    const [kept, untouched] = keepFetchedGeoJson([fetched, local]);
    assert.notEqual(kept.geojson, fetched.geojson);
    assert.deepEqual(kept.geojson, fetched.geojson);
    assert.equal(isFetchedGeoJson(kept.geojson), false);
    assert.equal(untouched, local, "other layers pass through");
  });

  it("carries the features a save would reload from their source", async () => {
    const layers = await buildSelfContainedLayers(sourceBackedLayers());
    const { html, skippedLayers } = exportPage(layers);
    assert.deepEqual(skippedLayers, []);
    assert.match(html, /"fetched-source"/);
    assert.match(html, /"local-file-source"/);
  });

  it("is what keeps those layers on the page: a plain snapshot drops them", () => {
    // The premise of the helper. The scripting API's toLightweightHtml once
    // exported the plain snapshot, and the page skipped both layers.
    assert.deepEqual(exportPage(sourceBackedLayers()).skippedLayers, ["Fetched", "Local file"]);
  });
});
