import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type * as maplibregl from "maplibre-gl";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import {
  parseXyzTileJson,
  resolveXyzTileUrlTemplate,
} from "../apps/geolibre-desktop/src/lib/xyz-url";
import { compileArcgisLayer } from "../packages/map/src/arcgis-layers";
import { compileMapboxLayer } from "../packages/map/src/gl-style-compiler";
import { syncLayer } from "../packages/map/src/layer-sync";
import { geojsonLayer } from "./helpers/layer-fixtures";

// A Bing-style template: one {quadkey} placeholder in place of {z}/{x}/{y}.
const BING = "https://ecn.t0.tiles.example.com/tiles/a{quadkey}.jpeg?g=1";

const realFetch = globalThis.fetch;

describe("{quadkey} tile templates", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("are read as a template, not fetched as a short link or TileJSON", async () => {
    globalThis.fetch = (async () => {
      throw new Error("A tile template must not be fetched.");
    }) as typeof fetch;
    for (const url of [
      BING,
      BING.replace("{quadkey}", "%7Bquadkey%7D"),
      BING.replace("{quadkey}", "{QuadKey}"),
    ]) {
      const resolved = await resolveXyzTileUrlTemplate(url);
      assert.equal(resolved.url, BING, url);
      assert.equal(resolved.redirected, false, url);
    }
  });

  it("are accepted in a TileJSON tiles list", () => {
    assert.deepEqual(parseXyzTileJson({ tilejson: "3.0.0", tiles: [BING] }).tiles, [BING]);
  });

  it("reach MapLibre, Mapbox and the ArcGIS view as written, for each to fill in", () => {
    const layer = xyzLayer({ tiles: [BING] });
    const sources = new Map<string, maplibregl.RasterSourceSpecification>();
    const map = {
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: maplibregl.RasterSourceSpecification) => sources.set(id, spec),
      getLayer: () => undefined,
      addLayer: () => undefined,
    } as unknown as maplibregl.Map;
    syncLayer(map, layer);
    assert.deepEqual([...sources.values()][0]?.tiles, [BING]);

    const mapbox = compileMapboxLayer(layer);
    assert.equal(mapbox.source.type, "raster");
    if (mapbox.source.type === "raster") assert.deepEqual(mapbox.source.tiles, [BING]);

    // The SDK's WebTileLayer has no quadkey, so the view uses its own template layer.
    const arcgis = compileArcgisLayer(layer);
    assert.equal(arcgis.kind, "template-tile");
    if (arcgis.kind === "template-tile") assert.deepEqual(arcgis.templates, [BING]);
  });
});

function xyzLayer(source: GeoLibreLayer["source"]): GeoLibreLayer {
  return {
    ...geojsonLayer({ id: "bing" }),
    geojson: undefined,
    type: "xyz",
    source: { type: "raster", tileSize: 256, ...source },
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
  };
}
