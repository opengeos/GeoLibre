import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import i18next from "i18next";
import type * as maplibregl from "maplibre-gl";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import {
  createXyzTileUrlTemplate,
  parseXyzTileJson,
  resolveXyzTileUrlTemplate,
} from "../apps/geolibre-desktop/src/lib/xyz-url";
import { compileArcgisLayer } from "../packages/map/src/arcgis-layers";
import { compileMapboxLayer } from "../packages/map/src/gl-style-compiler";
import { syncLayer } from "../packages/map/src/layer-sync";
import { geojsonLayer } from "./helpers/layer-fixtures";
import en from "../apps/geolibre-desktop/src/i18n/locales/en.json";

/**
 * MapLibre's `CanonicalTileID`, which it doesn't export, from the installed
 * package's source, checked against maplibre-gl 6.21.0. Only the test that uses
 * it imports it, so if a bump moves the file, that test fails and says where to
 * look, and the file's other tests still run.
 */
async function importCanonicalTileId() {
  try {
    return (await import("../node_modules/maplibre-gl/src/tile/tile_id.ts")).CanonicalTileID;
  } catch (cause) {
    throw new Error(
      "Couldn't import CanonicalTileID from maplibre-gl's src/tile/tile_id.ts. If a maplibre-gl bump moved it, point this import at the new path: see `maplibre-gl` in docs/maintenance.md.",
      { cause },
    );
  }
}

// A Bing-style template: one {quadkey} placeholder in place of {z}/{x}/{y}.
const BING = "https://ecn.t0.tiles.example.com/tiles/a{quadkey}.jpeg?g=1";

const realFetch = globalThis.fetch;

describe("{quadkey} tile templates", () => {
  // The template errors are read from the catalog.
  before(() => i18next.init({ lng: "en", resources: { en: { translation: en } } }));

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

  it("are refused when they name {quadkey} twice, since Mapbox fills in only the first", async () => {
    globalThis.fetch = (async () => {
      throw new Error("A tile template must not be fetched.");
    }) as typeof fetch;
    const twice = "https://tiles.example.com/{quadkey}/a{quadkey}.png";
    for (const url of [twice, "https://tiles.example.com/%7Bquadkey%7D/a{QuadKey}.png"]) {
      await assert.rejects(resolveXyzTileUrlTemplate(url), /\{quadkey\} only once/, url);
    }
    assert.throws(
      () => parseXyzTileJson({ tilejson: "3.0.0", tiles: [BING, twice] }),
      /\{quadkey\} only once/,
    );
  });

  it("are among the placeholders the errors for a template with none ask for", () => {
    const none = "https://tiles.example.com/a.png";
    assert.throws(() => createXyzTileUrlTemplate(none), {
      message: en.addData.xyz.errorTemplatePlaceholders,
    });
    assert.throws(() => parseXyzTileJson({ tilejson: "3.0.0", tiles: [none] }), {
      message: en.addData.xyz.errorTileJsonTileUrl,
    });
    assert.match(en.addData.xyz.errorTemplatePlaceholders, /\{quadkey\}/);
    assert.match(en.addData.xyz.errorTileJsonTileUrl, /\{quadkey\}/);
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

  it("are filled in by the pinned MapLibre", async () => {
    // MapLibre's raster source asks each tile's `CanonicalTileID.url` for its URL
    // (`loadTile` in `src/source/raster_tile_source.ts`). Bing's quadkey for
    // (x 5, y 2) at zoom 3 is 1 (x bit), 2 (y bit), 1 (x bit).
    const CanonicalTileID = await importCanonicalTileId();
    assert.equal(
      new CanonicalTileID(3, 5, 2).url([BING], 1),
      "https://ecn.t0.tiles.example.com/tiles/a121.jpeg?g=1",
    );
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
