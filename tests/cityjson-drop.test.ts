import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import type { TFunction } from "i18next";
import {
  addCityLayers,
  importCityJsonDrops,
} from "../apps/geolibre-desktop/src/components/layout/add-data/cityjson-add";
import { CITYJSON_MAX_BYTES } from "../apps/geolibre-desktop/src/lib/cityjson";
import { createBaseLayer } from "../apps/geolibre-desktop/src/components/layout/add-data/helpers";
import { useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import { useAppStore, type GeoLibreLayer } from "../packages/core/src";

const t = ((key: string) => key) as unknown as TFunction;

const text = JSON.stringify({
  type: "CityJSON",
  version: "2.0",
  transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
  vertices: [
    [0, 0, 5],
    [1, 0, 5],
    [1, 1, 5],
    [0, 0, 0],
    [1, 0, 0],
  ],
  CityObjects: {
    b: {
      type: "Building",
      geometry: [{ type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]], [[3, 4, 1, 0]]] }],
    },
  },
});

describe("importCityJsonDrops", () => {
  beforeEach(() => useAppStore.getState().newProject());

  it("adds each readable file and reports the others together", async () => {
    const errors: string[] = [];
    const zoomed: unknown[] = [];
    const count = await importCityJsonDrops(
      [
        { path: "/tmp/good.city.json", size: () => text.length, read: async () => text },
        {
          path: "huge.city.json",
          size: () => CITYJSON_MAX_BYTES + 1,
          read: async () => assert.fail("an oversized file is not read"),
        },
        { path: "bad.city.json", size: () => undefined, read: async () => "{" },
      ],
      {
        map: { fitBounds: (bounds: unknown) => zoomed.push(bounds) } as never,
        onError: (message) => errors.push(message),
        t,
      },
    );
    assert.equal(count, 1);
    assert.equal(useAppStore.getState().layers.length, 1);
    assert.equal(useAppStore.getState().layers[0].metadata.sourceKind, "cityjson");
    assert.deepEqual(errors, [
      "huge.city.json: addData.cityjson.error.tooLarge bad.city.json: addData.cityjson.error.invalidJson",
    ]);
    assert.equal(zoomed.length, 1);
  });

  it("adds a model from a ZIP and reads a ZIP only up to the limit", async () => {
    const archive = zipSync({ "town.city.json": strToU8(text) });
    const errors: string[] = [];
    const count = await importCityJsonDrops(
      [
        { path: "/tmp/town.zip", size: () => archive.byteLength, read: async () => archive },
        {
          path: "huge.zip",
          size: () => undefined,
          read: async () => ({ byteLength: CITYJSON_MAX_BYTES + 1 }) as Uint8Array,
        },
      ],
      { map: null, onError: (message) => errors.push(message), t },
    );
    assert.equal(count, 1);
    assert.equal(useAppStore.getState().layers[0].metadata.sourceKind, "cityjson");
    assert.deepEqual(errors, ["huge.zip: addData.cityjson.error.tooLarge"]);
  });

  it("keeps the layers when zooming to them fails", async () => {
    const errors: string[] = [];
    const count = await importCityJsonDrops(
      [{ path: "a.city.json", size: () => text.length, read: async () => text }],
      {
        map: {
          fitBounds: () => {
            throw new Error("no map");
          },
        } as never,
        onError: (message) => errors.push(message),
        t,
      },
    );
    assert.equal(count, 1);
    assert.deepEqual(errors, []);
  });

  it("tells about several models in one notification", async () => {
    useNotificationStore.setState({ notifications: [] });
    const file = (path: string) => ({ path, size: () => text.length, read: async () => text });
    await importCityJsonDrops([file("a.city.json"), file("b.city.json")], {
      map: null,
      onError: (message) => assert.fail(message),
      t,
    });
    const shown = useNotificationStore.getState().notifications;
    assert.deepEqual(
      shown.map((item) => item.message),
      ["addData.cityjson.warning.titleMany"],
    );
  });

  it("adds nothing once another project replaced the open one", async () => {
    const count = await importCityJsonDrops(
      [
        {
          path: "a.city.json",
          size: () => text.length,
          read: async () => {
            useAppStore.getState().newProject();
            return text;
          },
        },
      ],
      { map: null, onError: (message) => assert.fail(message), t },
    );
    assert.equal(count, 0);
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  it("adds nothing when the project changed between the drop and the import", async () => {
    const project = useAppStore.getState().projectLoadCount;
    useAppStore.getState().newProject();
    const count = await importCityJsonDrops(
      [{ path: "a.city.json", size: () => text.length, read: async () => text }],
      { map: null, onError: (message) => assert.fail(message), t, project },
    );
    assert.equal(count, 0);
    assert.equal(useAppStore.getState().layers.length, 0);
  });
});

describe("a city model with several layers", () => {
  beforeEach(() => useAppStore.getState().newProject());

  const drop = (body: string) =>
    importCityJsonDrops(
      [{ path: "/tmp/town.city.json", size: () => body.length, read: async () => body }],
      { map: null, onError: (message) => assert.fail(message), t },
    );

  it("lands in one layer group named after the file", async () => {
    const model = JSON.parse(text);
    model.CityObjects.r = {
      type: "Road",
      geometry: [{ type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]]] }],
    };
    await drop(JSON.stringify(model));
    const { layers, layerGroups } = useAppStore.getState();
    assert.ok(layers.length > 1);
    assert.equal(layerGroups.length, 1);
    assert.equal(layerGroups[0].name, "town");
    assert.ok(layers.every((layer) => layer.groupId === layerGroups[0].id));
  });

  it("leaves a model with one layer loose", async () => {
    await drop(text);
    const { layers, layerGroups } = useAppStore.getState();
    assert.equal(layers.length, 1);
    assert.equal(layerGroups.length, 0);
    assert.equal(layers[0].groupId, undefined);
  });

  it("keeps a model added into a group inside that group's block", () => {
    const layer = (id: string): GeoLibreLayer => ({
      ...createBaseLayer(id, "geojson", { type: "geojson" }),
      id,
    });
    const store = useAppStore.getState();
    store.addLayer(layer("a"));
    store.addLayer(layer("b"));
    const target = store.addLayerGroup("target", ["a"]);
    // `b` is ungrouped and sits after the target group's only layer.
    const add = (item: GeoLibreLayer) => useAppStore.getState().addLayer(item);
    addCityLayers([layer("x"), layer("y")], "town", add, target);
    const { layers, layerGroups } = useAppStore.getState();
    const model = layerGroups.find((group) => group.name === "town");
    assert.equal(model?.parentId, target);
    const order = layers.map((item) => item.id);
    const inside = ["a", "x", "y"].map((id) => order.indexOf(id)).sort((p, q) => p - q);
    assert.equal(inside[2] - inside[0], 2, `the target group's layers are contiguous: ${order}`);
    assert.ok(order.indexOf("b") < inside[0] || order.indexOf("b") > inside[2]);
  });
});
