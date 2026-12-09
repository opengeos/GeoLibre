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
import {
  buildLightweightHtml,
  withExportFeatures,
} from "../apps/geolibre-desktop/src/lib/lightweight-html-export";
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
function exportPage(layers: GeoLibreLayer[], liveLayers?: GeoLibreLayer[]) {
  const state = useAppStore.getState();
  const snapshot = projectFromStore({ ...state, layers, interaction: state.projectInteraction });
  return buildLightweightHtml({
    project: liveLayers ? withExportFeatures(snapshot, liveLayers) : snapshot,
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

  it("draws an Add Vector Layer layer from its materialized features", async () => {
    // A save drops the control layer's `geojson` (the control restores it);
    // the features materialized for the export sit in embeddedGeoJSON.
    const control = geojsonLayer({
      id: "control",
      name: "Control",
      geojson: points("control"),
      metadata: { externalNativeLayer: true, sourceKind: "maplibre-gl-vector" },
    });
    const [prepared] = await buildSelfContainedLayers([control]);
    const withEmbedded = {
      ...prepared,
      metadata: { ...prepared.metadata, embeddedGeoJSON: points("embedded") },
    };
    assert.deepEqual(exportPage([withEmbedded]).skippedLayers, ["Control"], "the save strips it");
    const { html, skippedLayers } = exportPage([withEmbedded], []);
    assert.deepEqual(skippedLayers, []);
    assert.match(html, /"embedded"/, "drawn from the embedded copy");
  });

  it("draws an unedited WFS layer from the features the map holds", async () => {
    const wfs = geojsonLayer({
      id: "wfs",
      name: "WFS",
      source: { type: "geojson", url: "https://example.com/wfs?request=GetFeature" },
      geojson: points("wfs"),
      metadata: { sourceKind: "wfs-getfeature" },
    });
    const layers = await buildSelfContainedLayers([wfs]);
    assert.deepEqual(exportPage(layers).skippedLayers, ["WFS"], "the save strips it");
    const { html, skippedLayers } = exportPage(layers, [wfs]);
    assert.deepEqual(skippedLayers, []);
    assert.match(html, /"wfs-source"/);
  });

  it("keeps a field the author excluded out of restored features", () => {
    const wfs = geojsonLayer({
      id: "wfs",
      name: "WFS",
      source: { type: "geojson", url: "https://example.com/wfs?request=GetFeature" },
      geojson: points("secret-value"),
      fieldVisibility: { name: "excluded" },
      metadata: { sourceKind: "wfs-getfeature" },
    });
    const { html, skippedLayers } = exportPage([wfs], [wfs]);
    assert.deepEqual(skippedLayers, []);
    assert.doesNotMatch(html, /secret-value/);
  });

  it("is what keeps those layers on the page: a plain snapshot drops them", () => {
    // The premise of the helper. The scripting API's toLightweightHtml once
    // exported the plain snapshot, and the page skipped both layers.
    assert.deepEqual(exportPage(sourceBackedLayers()).skippedLayers, ["Fetched", "Local file"]);
  });
});
