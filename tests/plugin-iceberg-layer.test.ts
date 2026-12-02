import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import assert from "node:assert/strict";
import test from "node:test";
import { getIcebergLayerConfig } from "../apps/geolibre-desktop/src/lib/iceberg";
import type { IcebergLoadResult } from "../apps/geolibre-desktop/src/lib/iceberg-loader";
import {
  addPluginIcebergLayer,
  type IcebergLayerHost,
} from "../apps/geolibre-desktop/src/lib/plugin-iceberg-layer";

const URL_ = "https://example.com/wh/parcels/metadata/v1.metadata.json";

const RESULT: IcebergLoadResult = {
  geojson: {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { id: 1 },
        geometry: { type: "Point", coordinates: [1, 2] },
      },
    ],
  },
  featureCount: 1,
  totalRows: 9,
  truncated: true,
  geometryColumn: "geom",
  crs: null,
};

/** A fake reader that records the configs it was asked for. */
function fakeHost(load?: IcebergLayerHost["loadIcebergTable"]) {
  const configs: Parameters<IcebergLayerHost["loadIcebergTable"]>[0][] = [];
  const host: IcebergLayerHost = {
    loadIcebergTable: async (config) => {
      configs.push(config);
      return load ? load(config) : RESULT;
    },
  };
  return { configs, loadHost: async () => host };
}

/** A map engine that records the layers it was asked to fit. */
function fakeMap() {
  const fitted: GeoLibreLayer[] = [];
  const ref = {
    current: { fitLayer: (layer: GeoLibreLayer) => fitted.push(layer) },
  };
  return { fitted, ref: ref as unknown as { current: MapEngine } };
}

const layerCount = () => useAppStore.getState().layers.length;
const findLayer = (id: string) => useAppStore.getState().layers.find((layer) => layer.id === id);

test("addIcebergLayer rejects a non-http location", async () => {
  await assert.rejects(
    () => addPluginIcebergLayer(undefined, "s3://bucket/t/metadata/v1.metadata.json"),
    /http\(s\) URL/,
  );
});

test("addIcebergLayer adds the table as a reloadable Iceberg layer and fits it", async () => {
  const { configs, loadHost } = fakeHost();
  const { fitted, ref } = fakeMap();
  const id = await addPluginIcebergLayer(ref, `  ${URL_}  `, {}, loadHost);

  const layer = findLayer(id);
  assert.ok(layer);
  assert.equal(layer.name, "parcels");
  assert.equal(layer.type, "geojson");
  assert.equal(layer.geojson, RESULT.geojson);
  assert.equal(layer.metadata.featureCount, 1);
  assert.equal(layer.metadata.icebergTotalRows, 9);
  assert.equal(layer.metadata.icebergTruncated, true);
  // The saved definition is what a manual reload replays.
  assert.deepEqual(getIcebergLayerConfig(layer), configs[0]);
  assert.equal(configs[0].mode, "table");
  assert.equal(configs[0].location, URL_);
  assert.deepEqual(
    fitted.map((fittedLayer) => fittedLayer.id),
    [id],
  );
  useAppStore.getState().removeLayer(id);
});

test("addIcebergLayer honours name, rowLimit and zoomTo", async () => {
  const { configs, loadHost } = fakeHost();
  const { fitted, ref } = fakeMap();
  const id = await addPluginIcebergLayer(
    ref,
    URL_,
    { name: " Parcels ", rowLimit: 123, zoomTo: false },
    loadHost,
  );
  assert.equal(findLayer(id)?.name, "Parcels");
  assert.equal(configs[0].rowLimit, 123);
  assert.equal(fitted.length, 0);
  useAppStore.getState().removeLayer(id);
});

test("addIcebergLayer fails with an AbortError and loads nothing when already aborted", async () => {
  const { configs, loadHost } = fakeHost();
  const controller = new AbortController();
  controller.abort();
  const before = layerCount();
  await assert.rejects(
    () => addPluginIcebergLayer(undefined, URL_, { signal: controller.signal }, loadHost),
    (error: Error) => error.name === "AbortError",
  );
  assert.equal(configs.length, 0);
  assert.equal(layerCount(), before);
});

test("addIcebergLayer adds no layer and does not zoom when aborted during the load", async () => {
  const controller = new AbortController();
  let finish!: (result: IcebergLoadResult) => void;
  const { loadHost } = fakeHost(
    () =>
      new Promise<IcebergLoadResult>((resolve) => {
        finish = resolve;
      }),
  );
  const { fitted, ref } = fakeMap();
  const before = layerCount();
  const pending = addPluginIcebergLayer(ref, URL_, { signal: controller.signal }, loadHost);
  // Let the call reach the load, then close the panel and only afterwards let the read finish.
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await assert.rejects(pending, (error: Error) => error.name === "AbortError");
  finish(RESULT);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(layerCount(), before);
  assert.equal(fitted.length, 0);
});

test("addIcebergLayer does not start the scan when aborted while the reader loads", async () => {
  const controller = new AbortController();
  const configs: unknown[] = [];
  const loadHost = async (): Promise<IcebergLayerHost> => {
    // The caller gives up while the reader module is still loading.
    controller.abort();
    return {
      loadIcebergTable: async (config) => {
        configs.push(config);
        return RESULT;
      },
    };
  };
  const before = layerCount();
  await assert.rejects(
    () => addPluginIcebergLayer(undefined, URL_, { signal: controller.signal }, loadHost),
    (error: Error) => error.name === "AbortError",
  );
  assert.equal(configs.length, 0);
  assert.equal(layerCount(), before);
});

test("an explicit zoomTo overrides the project's zoom preference", async () => {
  const { loadHost } = fakeHost();
  const state = useAppStore.getState();
  const previous = state.preferences.map.zoomToNewLayers;
  state.setPreferences({
    ...state.preferences,
    map: { ...state.preferences.map, zoomToNewLayers: false },
  });
  try {
    const off = fakeMap();
    const unset = await addPluginIcebergLayer(off.ref, URL_, {}, loadHost);
    assert.equal(off.fitted.length, 0, "the preference applies when zoomTo is unset");

    const on = fakeMap();
    const forced = await addPluginIcebergLayer(on.ref, URL_, { zoomTo: true }, loadHost);
    assert.equal(on.fitted.length, 1, "zoomTo: true wins over a disabled preference");
    useAppStore.getState().removeLayer(unset);
    useAppStore.getState().removeLayer(forced);
  } finally {
    const current = useAppStore.getState();
    current.setPreferences({
      ...current.preferences,
      map: { ...current.preferences.map, zoomToNewLayers: previous },
    });
  }
});

test("addIcebergLayer surfaces a failed load and adds no layer", async () => {
  const { loadHost } = fakeHost(() => Promise.reject(new Error("no geometry column")));
  const before = layerCount();
  await assert.rejects(() => addPluginIcebergLayer(undefined, URL_, {}, loadHost), /no geometry/);
  assert.equal(layerCount(), before);
});

test("addIcebergLayer rejects a non-string name and accepts null options", async () => {
  const { loadHost } = fakeHost();
  await assert.rejects(
    () =>
      addPluginIcebergLayer(undefined, URL_, { name: 42 } as unknown as { name: string }, loadHost),
    /options\.name must be a string/,
  );
  const id = await addPluginIcebergLayer(undefined, URL_, null, loadHost);
  assert.equal(findLayer(id)?.name, "parcels");
  useAppStore.getState().removeLayer(id);
});
