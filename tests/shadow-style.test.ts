import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RasterLayerSpecification } from "maplibre-gl";
import {
  controlLayerMirrors,
  createShadowStyle,
  storeStyleLayer,
} from "../packages/map/src/shadow-style";

function setup() {
  const events: { type: string; data?: Record<string, unknown> }[] = [];
  const self = { facade: true };
  const style = createShadowStyle({
    fire: (type, data) => events.push({ type, data }),
    self: () => self,
  });
  return { style, events, self };
}

const raster = (id: string, source: string): RasterLayerSpecification => ({
  id,
  type: "raster",
  source,
});

describe("shadow style", () => {
  it("records sources and layers and reads them back as MapLibre does", () => {
    const { style, self } = setup();
    assert.equal(style.addSource("wms", { type: "raster", tiles: ["https://x/{z}"] }), self);
    style.addLayer(raster("a", "wms"));
    style.addLayer(raster("b", "wms"), "a");
    assert.deepEqual(style.getLayersOrder(), ["b", "a"]);
    assert.deepEqual(style.getSource("wms")?.tiles, ["https://x/{z}"]);
    assert.deepEqual(style.getStyle().sources.wms, { type: "raster", tiles: ["https://x/{z}"] });
    assert.deepEqual(
      style.getStyle().layers.map((layer) => layer.id),
      ["b", "a"],
    );
    style.moveLayer("b");
    assert.deepEqual(style.getLayersOrder(), ["a", "b"]);
    assert.equal(style.getLayer("missing"), undefined);
  });

  it("reports MapLibre's errors as events instead of throwing", () => {
    const { style, events } = setup();
    style.addSource("s", { type: "raster", tiles: [] });
    style.addSource("s", { type: "raster", tiles: [] });
    style.addLayer(raster("l", "nope"));
    style.addLayer(raster("l", "s"));
    style.addLayer(raster("l", "s"));
    style.removeSource("s");
    style.setPaintProperty("missing", "raster-opacity", 1);
    const errors = events.filter((event) => event.type === "error");
    assert.equal(errors.length, 5);
    assert.ok(style.getSource("s"), "a source in use is kept");
    style.removeLayer("l");
    style.removeSource("s");
    assert.equal(style.getSource("s"), undefined);
  });

  it("edits paint, layout and filter, and deletes a property set to null", () => {
    const { style } = setup();
    style.addSource("s", { type: "raster", tiles: [] });
    style.addLayer(raster("l", "s"));
    style.setPaintProperty("l", "raster-opacity", 0.4);
    style.setLayoutProperty("l", "visibility", "none");
    style.setFilter("l", ["==", "a", 1]);
    style.setLayerZoomRange("l", 3, 9);
    assert.deepEqual([style.getLayer("l")?.minzoom, style.getLayer("l")?.maxzoom], [3, 9]);
    assert.equal(style.getPaintProperty("l", "raster-opacity"), 0.4);
    assert.equal(style.getLayoutProperty("l", "visibility"), "none");
    assert.deepEqual(style.getFilter("l"), ["==", "a", 1]);
    style.setLayoutProperty("l", "visibility", null);
    style.setFilter("l", null);
    assert.equal(style.getLayoutProperty("l", "visibility"), undefined);
    assert.equal(style.getFilter("l"), undefined);
  });

  it("registers an inline layer source under the layer id", () => {
    const { style } = setup();
    style.addLayer({
      id: "inline",
      type: "circle",
      source: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
    });
    assert.equal(style.getSource("inline")?.type, "geojson");
    assert.equal((style.getLayer("inline") as { source: string }).source, "inline");
  });

  it("updates a source through its mutators", () => {
    const { style } = setup();
    style.addSource("g", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    const data = { type: "FeatureCollection", features: [{ type: "Feature" }] };
    style.getSource("g")?.setData(data);
    assert.deepEqual(style.getSource("g")?.data, data);
    assert.deepEqual(style.getSource("g")?.serialize(), { type: "geojson", data });
  });

  it("hands out copies, so callers cannot edit the recorded style", () => {
    const { style } = setup();
    style.addSource("s", { type: "raster", tiles: ["a"] });
    style.addLayer({ ...raster("l", "s"), paint: { "raster-opacity": 1 } });
    (style.getLayer("l") as RasterLayerSpecification).paint!["raster-opacity"] = 0;
    style.getStyle().layers.pop();
    assert.equal(style.getPaintProperty("l", "raster-opacity"), 1);
    assert.deepEqual(style.getLayersOrder(), ["l"]);
  });

  it("fires one styledata per burst of edits, after the calls return", async () => {
    const { style, events } = setup();
    style.addSource("s", { type: "raster", tiles: [] });
    style.addLayer(raster("a", "s"));
    style.addLayer(raster("b", "s"));
    assert.equal(events.length, 0, "nothing fires synchronously");
    await Promise.resolve();
    assert.equal(events.filter((event) => event.type === "styledata").length, 1);
    assert.deepEqual(
      events.filter((event) => event.type === "sourcedata").map((event) => event.data?.sourceId),
      ["s"],
    );
  });

  it("reports an unknown beforeId instead of appending", () => {
    const { style, events } = setup();
    style.addSource("s", { type: "raster", tiles: [] });
    style.addLayer(raster("a", "s"));
    style.addLayer(raster("b", "s"), "missing");
    style.addLayer(
      { id: "inline", type: "circle", source: { type: "geojson", data: "x" } },
      "missing",
    );
    style.moveLayer("a", "missing");
    assert.deepEqual(style.getLayersOrder(), ["a"]);
    assert.equal(style.getSource("inline"), undefined, "a refused inline source is not kept");
    assert.equal(events.filter((event) => event.type === "error").length, 3);
  });

  it("merges a kept source view's edits and ignores one after removal", () => {
    const { style } = setup();
    style.addSource("t", { type: "raster", tiles: ["a"] });
    const view = style.getSource("t")!;
    view.setTiles(["b"]);
    view.setUrl("https://u");
    assert.deepEqual(style.getSource("t")?.serialize(), {
      type: "raster",
      tiles: ["b"],
      url: "https://u",
    });
    style.removeSource("t");
    view.setTiles(["c"]);
    assert.equal(style.getSource("t"), undefined);
  });

  it("snapshots object-valued paint/layout writes and detaches getters", async () => {
    const { style, events } = setup();
    style.addSource("g", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    style.addLayer({ id: "fill", type: "fill", source: "g" });
    await Promise.resolve();
    events.length = 0;

    const expr = ["case", ["==", ["get", "a"], 1], "#ff0000", "#000000"];
    style.setPaintProperty("fill", "fill-color", expr);
    await Promise.resolve();
    assert.equal(events.filter((e) => e.type === "styledata").length, 1);

    // Mutating the caller's array and re-submitting must detect the change.
    expr[2] = "#0000ff";
    style.setPaintProperty("fill", "fill-color", expr);
    await Promise.resolve();
    assert.equal(events.filter((e) => e.type === "styledata").length, 2);

    // Re-submitting identical contents still skips redundant redraws.
    style.setPaintProperty("fill", "fill-color", [...expr]);
    await Promise.resolve();
    assert.equal(events.filter((e) => e.type === "styledata").length, 2);

    // Mutating the returned value from getPaintProperty must not alter stored state.
    const readBack = style.getPaintProperty("fill", "fill-color") as string[];
    readBack[2] = "#00ff00";
    assert.deepEqual(style.getPaintProperty("fill", "fill-color"), expr);
  });

  it("returns detached geometry and properties from querySourceFeatures", () => {
    const { style } = setup();
    style.addSource("g", {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "f1",
            properties: { nested: { label: "original" } },
            geometry: { type: "Point", coordinates: [10, 20] },
          },
        ],
      },
    });
    const [hit] = style.querySourceFeatures("g");
    assert.equal(hit.id, "f1");
    assert.equal(hit.source, "g");
    (hit.geometry as GeoJSON.Point).coordinates[0] = 99;
    (hit.properties.nested as { label: string }).label = "mutated";

    const [again] = style.querySourceFeatures("g");
    assert.deepEqual((again.geometry as GeoJSON.Point).coordinates, [10, 20]);
    assert.deepEqual(again.properties.nested, { label: "original" });
  });

  it("notifies onSourceDataChange and resolves URL-backed GeoJSON in querySourceFeatures", () => {
    const mutated: string[] = [];
    const remoteData = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "u1",
          properties: { kind: "city", meta: { pop: 100 } },
          geometry: { type: "Point", coordinates: [1, 2] },
        },
        {
          type: "Feature",
          id: "u2",
          properties: { kind: "town", meta: { pop: 10 } },
          geometry: { type: "Point", coordinates: [3, 4] },
        },
      ],
    };
    const style = createShadowStyle({
      fire: () => {},
      self: () => style,
      onSourceDataChange: (id) => mutated.push(id),
      resolveSourceData: (id, spec) =>
        id === "remote" && spec.data === "https://example.test/places.geojson"
          ? remoteData
          : undefined,
    });
    style.addSource("remote", { type: "geojson", data: "https://example.test/places.geojson" });
    style.getSource("remote")!.setData("https://example.test/places.geojson");
    assert.deepEqual(mutated, ["remote", "remote"]);

    const cities = style.querySourceFeatures("remote", {
      filter: ["==", ["get", "kind"], "city"],
    });
    assert.equal(cities.length, 1);
    assert.equal(cities[0].id, "u1");
    (cities[0].properties.meta as { pop: number }).pop = 999;
    assert.equal(remoteData.features[0].properties.meta.pop, 100);

    style.removeSource("remote");
    assert.deepEqual(mutated, ["remote", "remote", "remote"]);
  });
});

describe("store-derived style layer ids", () => {
  const layers = [
    { id: "a", metadata: {} },
    { id: "a-b", metadata: {} },
  ];

  it("resolves a derived id to its own store layer, not a dash-prefix of it", () => {
    assert.deepEqual(storeStyleLayer(layers, "layer-a-b-fill"), {
      id: "layer-a-b-fill",
      type: "fill",
      source: "source-a-b",
    });
    assert.equal(storeStyleLayer(layers, "layer-a-cluster-count")?.type, "symbol");
    assert.equal(storeStyleLayer(layers, "layer-a-unknown"), undefined);
  });

  it("mirrors a derived id only to the layer that derives it", () => {
    assert.deepEqual(
      controlLayerMirrors(layers, "layer-a-b-fill", undefined).map((layer) => layer.id),
      ["a-b"],
    );
  });
});
