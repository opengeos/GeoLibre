import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  parseLayersFile,
  serializeLayersFile,
  undo,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  normalizeDesktopSettings,
  useDesktopSettingsStore,
} from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";
import {
  APP_LAYERS_FILE_HOST,
  buildLayersFileContent,
  fetchStartupLayerData,
  fetchStartupLayerFeatures,
  withStartupLayers,
  type LayersFileHost,
} from "../apps/geolibre-desktop/src/lib/startup-layers";

const features = {
  type: "FeatureCollection" as const,
  features: [
    {
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [0, 0] },
      properties: {},
    },
  ],
};

function layer(patch: Partial<GeoLibreLayer>): GeoLibreLayer {
  return {
    id: "id",
    name: "Layer",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...patch,
  };
}

const tiles = layer({
  id: "tiles",
  name: "Tiles",
  type: "xyz",
  source: { type: "raster", tiles: ["https://t.example.com/{z}/{x}/{y}.png?api_key=SECRET"] },
});
const fromUrl = layer({
  id: "url",
  name: "From URL",
  geojson: features,
  sourcePath: "https://data.example.com/a.geojson",
});
const fromDisk = layer({
  id: "disk",
  name: "From disk",
  geojson: features,
  sourcePath: "/data/roads.geojson",
});
const drawn = layer({ id: "drawn", name: "Drawn", geojson: features });

const host: LayersFileHost = {
  isReloadableLocalFile: (entry) => entry.id === "disk",
  canRefetch: (entry) => entry.id === "url",
};

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  useAppStore.getState().newProject();
  useDesktopSettingsStore.getState().setDesktopSettings(normalizeDesktopSettings({}));
});

describe("buildLayersFileContent", () => {
  it("writes references without features or credentials, and reports the rest", () => {
    useAppStore.setState({ layers: [tiles, fromUrl, fromDisk, drawn] });
    const build = buildLayersFileContent(host);
    assert.deepEqual(
      build.content.layers.map((entry) => entry.id),
      ["tiles", "url", "disk"],
    );
    assert.deepEqual(build.skipped, ["Drawn"]);
    assert.ok(build.redactedCount > 0);
    const json = serializeLayersFile(build.content);
    assert.doesNotMatch(json, /SECRET/);
    assert.doesNotMatch(json, /"coordinates"/);
    // The file parses back to the same layers.
    assert.equal(parseLayersFile(json).layers.length, 3);
  });

  it("limits the file to the given layers", () => {
    useAppStore.setState({ layers: [tiles, fromUrl] });
    const build = buildLayersFileContent(host, new Set(["url"]));
    assert.deepEqual(
      build.content.layers.map((entry) => entry.id),
      ["url"],
    );
  });
});

describe("startup layers", () => {
  it("are added to a new project only when set", () => {
    const empty = createEmptyProject();
    assert.equal(withStartupLayers(empty), empty);

    useAppStore.setState({ layers: [tiles, fromDisk] });
    const { content } = buildLayersFileContent(host);
    const current = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...current,
      startup: { ...current.startup, layers: { fileName: "a.json", path: "a.json", ...content } },
    });
    assert.deepEqual(
      withStartupLayers(createEmptyProject()).layers.map((entry) => entry.name),
      ["Tiles", "From disk"],
    );
  });

  it("fetch URL features into a clean workspace and keep it clean", async () => {
    const bare = { ...fromUrl, geojson: undefined };
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [bare] }, null);
    assert.equal(useAppStore.getState().isDirty, false);
    await fetchStartupLayerFeatures(
      (entry) => !entry.geojson,
      async () => features,
    );
    const state = useAppStore.getState();
    assert.equal(state.layers[0].geojson?.features.length, 1);
    assert.equal(state.isDirty, false);
    // The fetch is not an undo step.
    assert.equal(useAppStore.temporal.getState().pastStates.length, 0);
  });

  it("keep their features when an edit made during the fetch is undone", async () => {
    const bare = { ...fromUrl, geojson: undefined };
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [bare, drawn] }, null);
    await fetchStartupLayerFeatures(
      (entry) => !entry.geojson,
      async () => {
        useAppStore.getState().setLayerVisibility(drawn.id, false);
        return { geojson: features, featureCount: 1 };
      },
    );
    undo();
    const [restored, other] = useAppStore.getState().layers;
    assert.equal(other?.visible, true);
    assert.equal(restored?.geojson, features);
    assert.equal(restored?.metadata.featureCount, 1);
  });

  it("read a delimited text layer's rows again from its URL", async () => {
    const url = "https://docs.google.com/spreadsheets/d/1ExampleSheet_id/edit?gid=42#gid=42";
    const patch = { geojson: features, source: { type: "geojson", url }, sourcePath: url };
    const metadata = {
      sourceKind: "delimited-text",
      delimiter: ",",
      isTable: false,
      latitudeField: "lat",
      longitudeField: "lon",
    };
    const stations = layer({ ...patch, id: "stations", name: "Stations", metadata });
    const geocoded = layer({
      ...patch,
      id: "shops",
      name: "Shops",
      metadata: { sourceKind: "delimited-text", delimiter: ",", addressColumns: ["street"] },
    });
    useAppStore.setState({ layers: [stations, geocoded] });
    const { content, skipped } = buildLayersFileContent(APP_LAYERS_FILE_HOST);
    // Nothing can bring geocoded points back without geocoding every row again.
    assert.deepEqual(skipped, ["Shops"]);
    assert.equal(content.layers[0]?.geojson, undefined);

    globalThis.fetch = async () => new Response("name,lat,lon,level\nHarbour,53.5,9.9,4\n");
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers: content.layers }, null);
    await fetchStartupLayerData(new Set(["stations"]));
    const loaded = useAppStore.getState().layers[0];
    assert.deepEqual(loaded?.geojson?.features[0]?.geometry, {
      type: "Point",
      coordinates: [9.9, 53.5],
    });
    assert.deepEqual(loaded?.metadata.fields, ["name", "lat", "lon", "level"]);
    assert.equal(loaded?.metadata.featureCount, 1);
    assert.equal(loaded?.metadata.totalRows, 1);
    assert.equal(loaded?.metadata.skippedRows, 0);
    assert.equal(useAppStore.getState().isDirty, false);
  });

  it("drops a startup fetch when a newer refresh already populated the layer", async () => {
    const bare = { ...fromUrl, geojson: undefined };
    const newer = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [10, 20] },
          properties: { version: "newer" },
        },
      ],
    };
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [bare] }, null);
    await fetchStartupLayerFeatures(
      (entry) => !entry.geojson,
      async () => {
        useAppStore.getState().updateLayer(bare.id, { geojson: newer });
        return features;
      },
    );
    assert.deepEqual(useAppStore.getState().layers[0]?.geojson, newer);
  });

  it("drop a fetch that lands after the workspace changed", async () => {
    const bare = { ...fromUrl, geojson: undefined };
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers: [bare] }, null);
    await fetchStartupLayerFeatures(
      (entry) => !entry.geojson,
      async () => {
        useAppStore.getState().newProject();
        return features;
      },
    );
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  it("keep the features of an ArcGIS layer out of the same layer of another project", async () => {
    const arcgis = layer({
      id: "arcgis-layer-1",
      metadata: { sourceKind: "arcgis-feature-query" },
      source: {
        type: "geojson",
        url: "https://example.test/FeatureServer/0/query?where=1%3D1",
        arcgisQueryUrl: "https://example.test/FeatureServer/0/query",
      },
    });
    const project = { ...createEmptyProject(), layers: [arcgis] };
    useAppStore.getState().loadProject(project, null);
    let asked = 0;
    globalThis.fetch = async (input) => {
      if (!String(input).includes("/query?")) return Response.json({});
      asked += 1;
      useAppStore.getState().loadProject(project, null);
      return Response.json(features);
    };
    await fetchStartupLayerData(new Set([arcgis.id]));
    assert.ok(asked > 0);
    assert.equal(useAppStore.getState().layers[0]?.geojson, undefined);
  });
});

describe("newProject with seed layers", () => {
  it("starts a clean project holding them and resets the previous one's state", () => {
    useAppStore.setState({ attributeFilter: "name = 'x'" });
    useAppStore.getState().newProject({ name: "Seeded", layers: [tiles] });
    const state = useAppStore.getState();
    assert.deepEqual(
      state.layers.map((entry) => entry.id),
      ["tiles"],
    );
    assert.equal(state.attributeFilter, "");
    assert.equal(state.selectedLayerId, null);
    assert.equal(state.isDirty, false);
  });
});
