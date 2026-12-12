import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adaptBboxTemplateToCrs, getMapCrsPreset, type ActiveMapCrsInfo } from "@geolibre/core";
import { resolveEpsgProjection } from "@geolibre/map/epsg-proj4";
import {
  ensureMercatorProjection,
  isCustomMapLibreProjection,
} from "../packages/plugins/src/plugins/map-projection-utils";
import {
  patchCogSourceForCustomCrs,
  reprojectCogTileForCrs,
} from "../packages/plugins/src/plugins/cog-crs-reproject";
import {
  nativeWmsTileUrl,
  parseNativeWmsTileUrl,
} from "../apps/geolibre-desktop/src/lib/native-wms-url";
import {
  activeSearchEpsgCode,
  looksLikeProjectedCoordinate,
  parseProjectedCoordinate,
} from "../apps/geolibre-desktop/src/lib/projected-coordinate";
import type { Map as MapLibreMap } from "maplibre-gl";

const SWISSTOPO_WMS =
  "https://wms.geo.admin.ch/?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0" +
  "&LAYERS=ch.swisstopo.pixelkarte-farbe&STYLES=&FORMAT=image/png" +
  "&CRS=EPSG:3857&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}";

describe("EPSG:2056 WMS template adaptation (#3988)", () => {
  it("unwraps geolibre-wms:// desktop protocol URLs, adapts inner WMS params, and marks nativeCrs=1", () => {
    const wrapped = nativeWmsTileUrl(SWISSTOPO_WMS);
    const adapted = adaptBboxTemplateToCrs(wrapped, "EPSG:2056");
    assert.ok(adapted);
    assert.ok(adapted.startsWith("geolibre-wms://tile?nativeCrs=1&url="));
    assert.ok(adapted.includes("{bbox}"), "keeps literal {bbox} for MapLibre expansion");
    assert.ok(!adapted.includes("{bbox-epsg-3857}"));

    const concrete = adapted.replace("{bbox}", "2590000,1190000,2610000,1210000");
    const parsed = parseNativeWmsTileUrl(concrete);
    assert.equal(parsed.nativeCrs, true);
    const inner = new URL(parsed.url);
    assert.equal(inner.origin, "https://wms.geo.admin.ch");
    assert.equal(inner.searchParams.get("SRS"), "EPSG:2056");
    assert.equal(inner.searchParams.get("CRS"), null);
    assert.equal(inner.searchParams.get("VERSION"), "1.1.1");
    assert.equal(inner.searchParams.get("BBOX"), "2590000,1190000,2610000,1210000");
  });

  it("unwraps /__geolibre_wms_proxy dev-proxy URLs and rewrites inner WMS params", () => {
    const encoded = encodeURIComponent(SWISSTOPO_WMS).replaceAll(
      "%7Bbbox-epsg-3857%7D",
      "{bbox-epsg-3857}",
    );
    const proxied = `/__geolibre_wms_proxy?url=${encoded}`;
    const adapted = adaptBboxTemplateToCrs(proxied, "EPSG:2056");
    assert.ok(adapted);
    assert.ok(adapted.startsWith("/__geolibre_wms_proxy?url="));
    assert.ok(adapted.includes("{bbox}"));
    const innerRaw = decodeURIComponent(adapted.slice("/__geolibre_wms_proxy?url=".length));
    assert.ok(innerRaw.includes("SRS=EPSG:2056"));
    assert.ok(innerRaw.includes("VERSION=1.1.1"));
    assert.ok(innerRaw.includes("BBOX={bbox}"));
  });

  it("preserves {bbox} literal in nativeWmsTileUrl and reports nativeCrs=false for standard URLs", () => {
    const direct = "https://wms.geo.admin.ch/?SERVICE=WMS&REQUEST=GetMap&SRS=EPSG:2056&BBOX={bbox}";
    const wrapped = nativeWmsTileUrl(direct);
    assert.ok(wrapped.includes("{bbox}"));
    const parsed = parseNativeWmsTileUrl(
      wrapped.replace("{bbox}", "2600000,1200000,2610000,1210000"),
    );
    assert.equal(parsed.nativeCrs, false);
    assert.ok(parsed.url.includes("BBOX=2600000,1200000,2610000,1210000"));
  });
});

describe("custom MapLibre projection guards (#3988)", () => {
  it("recognizes custom MapLibre projections and refuses to clobber them in ensureMercatorProjection", () => {
    let setCalls = 0;
    const fakeCustomMap = {
      getProjection: () => ({ type: "EPSG:2056" }),
      setProjection: () => {
        setCalls++;
      },
      once: () => {},
    } as unknown as MapLibreMap;

    assert.equal(isCustomMapLibreProjection(fakeCustomMap), true);
    ensureMercatorProjection(fakeCustomMap);
    assert.equal(setCalls, 0);

    const fakeGlobeMap = {
      getProjection: () => ({ type: "globe" }),
      setProjection: () => {
        setCalls++;
      },
      once: () => {},
    } as unknown as MapLibreMap;
    assert.equal(isCustomMapLibreProjection(fakeGlobeMap), false);
    ensureMercatorProjection(fakeGlobeMap);
    assert.equal(setCalls, 1);
  });
});

describe("COG tile reprojection for custom MapLibre CRS (#3988)", () => {
  it("reprojects Web Mercator RGBA tiles into an EPSG:2056 tile matrix set and passes through in default CRS", async () => {
    const proj = await resolveEpsgProjection(2056);
    assert.ok(proj, "expected EPSG:2056 projection");

    const crs: ActiveMapCrsInfo = {
      code: "EPSG:2056",
      definition: proj.definition,
      tileMatrixSet: {
        origin: [2_420_000, 1_350_000],
        extentAtZoom0: 512_000,
      },
    };

    const redTile = new Uint8Array(256 * 256 * 4);
    for (let i = 0; i < redTile.length; i += 4) {
      redTile[i] = 220;
      redTile[i + 1] = 40;
      redTile[i + 2] = 60;
      redTile[i + 3] = 255;
    }

    let pngCalls = 0;
    let rgbaCalls = 0;
    let encodedBytes: Uint8ClampedArray | Uint8Array | null = null;

    const source = {
      boundsLonLat: [5.9, 45.8, 10.5, 47.9],
      renderTilePNG: async (_z: number, _x: number, _y: number, _options?: unknown) => {
        pngCalls++;
        return new Uint8Array([1, 2, 3]);
      },
      renderTileRGBA: async (_z: number, _x: number, _y: number, _options?: unknown) => {
        rgbaCalls++;
        return redTile;
      },
    };
    const module = {
      rgbaToPng: async (rgba: Uint8ClampedArray | Uint8Array) => {
        encodedBytes = rgba;
        let hasOpaque = false;
        for (let i = 3; i < rgba.length; i += 4) {
          if (rgba[i] > 0) {
            hasOpaque = true;
            break;
          }
        }
        return new Uint8Array([137, 80, 78, 71, hasOpaque ? 1 : 0]);
      },
    };

    const reprojected = await reprojectCogTileForCrs(source, module, crs, 0, 0, 0, {});
    assert.ok(reprojected);
    assert.deepEqual([...reprojected], [137, 80, 78, 71, 1]);
    assert.ok(rgbaCalls > 0);
    assert.ok(encodedBytes !== null);
    assert.equal((encodedBytes as Uint8ClampedArray).length, 256 * 256 * 4);
    // Center pixel of the EPSG:2056 tile should carry the sampled red RGBA value.
    const centerOff = (128 * 256 + 128) * 4;
    assert.equal((encodedBytes as Uint8ClampedArray)[centerOff], 220);
    assert.equal((encodedBytes as Uint8ClampedArray)[centerOff + 3], 255);

    // Patched source passes through directly when no custom CRS is active.
    let active: ActiveMapCrsInfo | undefined = undefined;
    const patched = patchCogSourceForCustomCrs(source, module, () => active);
    const passthrough = await patched.renderTilePNG(4, 8, 5, {});
    assert.deepEqual([...passthrough], [1, 2, 3]);
    assert.equal(pngCalls, 1);

    // Once active CRS is set, patched renderTilePNG reprojects instead of passthrough
    // and produces a non-transparent tile (distinct from the transparent fallback `[..., 0]`).
    active = crs;
    const customPng = await patched.renderTilePNG(0, 0, 0, {});
    assert.deepEqual([...customPng], [137, 80, 78, 71, 1]);
    assert.equal(pngCalls, 1);
  });

  it("handles longitude-wrapping tiles in earth-arctic instead of returning empty", async () => {
    const arctic = getMapCrsPreset("earth-arctic");
    assert.ok(arctic, "expected earth-arctic preset");
    const crs: ActiveMapCrsInfo = {
      code: arctic.code,
      definition: arctic.definition,
      tileMatrixSet: arctic.tileMatrixSet,
    };

    const blueTile = new Uint8Array(256 * 256 * 4);
    for (let i = 0; i < blueTile.length; i += 4) {
      blueTile[i] = 30;
      blueTile[i + 1] = 120;
      blueTile[i + 2] = 240;
      blueTile[i + 3] = 255;
    }

    let rgbaCalls = 0;
    const source = {
      boundsLonLat: [175, 70, 179, 80],
      renderTileRGBA: async () => {
        rgbaCalls++;
        return blueTile;
      },
    };
    const module = {
      rgbaToPng: () => new Uint8Array([137, 80, 78, 71]),
    };

    const png = await reprojectCogTileForCrs(source, module, crs, 1, 0, 0, {});
    assert.ok(png, "expected non-empty reprojected PNG for earth-arctic tile 1/0/0");
    assert.ok(rgbaCalls > 0, "expected source tiles to be fetched");
  });
});

describe("EPSG:2056 (LV95) and projected coordinate search (#3988)", () => {
  it("parses explicit EPSG:2056 coordinates in status-bar and Swiss apostrophe formats", async () => {
    // Bern Bundesplatz / Swisstopo origin reference: 2'600'000, 1'200'000 -> ~46.95108 N, 7.43863 E
    for (const input of [
      "2600000.00, 1200000.00 (EPSG:2056)",
      "EPSG:2056 2600000 1200000",
      "2'600'000, 1'200'000 EPSG:2056",
      "2’600’000.00 1’200’000.00 (epsg:2056)",
    ]) {
      assert.equal(looksLikeProjectedCoordinate(input), true, input);
      const match = await parseProjectedCoordinate(input);
      assert.ok(match, `expected match for ${input}`);
      assert.equal(match.code, 2056);
      assert.ok(Math.abs(match.lat - 46.95108) < 0.002, `lat=${match.lat}`);
      assert.ok(Math.abs(match.lon - 7.43863) < 0.002, `lon=${match.lon}`);
      assert.ok(match.displayName.includes("EPSG:2056"));
    }
  });

  it("parses bare LV95 coordinate pairs when EPSG:2056 is active, and ignores them otherwise", async () => {
    assert.equal(looksLikeProjectedCoordinate("2600000, 1200000"), false);
    assert.equal(await parseProjectedCoordinate("2600000, 1200000"), null);

    assert.equal(looksLikeProjectedCoordinate("2600000, 1200000", 2056), true);
    const match = await parseProjectedCoordinate("2'600'000, 1'200'000", {
      defaultEpsgCode: 2056,
    });
    assert.ok(match);
    assert.equal(match.code, 2056);
    assert.ok(Math.abs(match.lat - 46.95108) < 0.002);
    assert.ok(Math.abs(match.lon - 7.43863) < 0.002);

    // Prefix form preserves negative coordinates (e.g. Web Mercator western hemisphere).
    const negativeMercator = await parseProjectedCoordinate("EPSG:3857 -8237642 4970351");
    assert.ok(negativeMercator);
    assert.equal(negativeMercator.code, 3857);
    assert.ok(
      negativeMercator.lon < -73 && negativeMercator.lon > -75,
      `lon=${negativeMercator.lon}`,
    );
    assert.ok(
      negativeMercator.lat > 40 && negativeMercator.lat < 41.5,
      `lat=${negativeMercator.lat}`,
    );

    // Ordinary place names are never treated as projected coordinates.
    assert.equal(looksLikeProjectedCoordinate("Zurich", 2056), false);
    assert.equal(await parseProjectedCoordinate("Zurich", { defaultEpsgCode: 2056 }), null);
  });

  it("derives active search EPSG code from map preferences", () => {
    assert.equal(
      activeSearchEpsgCode({
        map: {
          coordinateFormat: "epsg",
          coordinateEpsgCode: 2056,
        } as never,
      }),
      2056,
    );
    assert.equal(
      activeSearchEpsgCode({
        map: {
          coordinateFormat: "dd",
          mapCrs: "EPSG:2056",
        } as never,
      }),
      2056,
    );
    assert.equal(
      activeSearchEpsgCode({
        map: {
          coordinateFormat: "dd",
          arcgisWkid: 2056,
        } as never,
      }),
      2056,
    );
    // Respects the active rendering engine when both mapCrs and arcgisWkid are stored.
    assert.equal(
      activeSearchEpsgCode(
        {
          map: {
            coordinateFormat: "dd",
            mapCrs: "EPSG:2056",
            arcgisWkid: 21781,
          } as never,
        },
        "arcgis",
      ),
      21781,
    );
    assert.equal(
      activeSearchEpsgCode(
        {
          map: {
            coordinateFormat: "dd",
            mapCrs: "EPSG:2056",
            arcgisWkid: 21781,
          } as never,
        },
        "maplibre",
      ),
      2056,
    );
    assert.equal(
      activeSearchEpsgCode({
        map: {
          coordinateFormat: "dd",
        } as never,
      }),
      null,
    );
  });

  it("rejects out-of-domain bare numeric pairs when EPSG:2056 is active, accepts bare UTM pairs, and rewrites wrapped {bbox} Web Mercator WMS URLs", async () => {
    assert.equal(await parseProjectedCoordinate("150, 200", { defaultEpsgCode: 2056 }), null);
    assert.equal(await parseProjectedCoordinate("12, 34", { defaultEpsgCode: 2056 }), null);

    // UTM zones have +lat_0=0 yet validly span high latitudes (e.g. ~46.95 N for EPSG:32632).
    const utm = await parseProjectedCoordinate("500000, 5200000", { defaultEpsgCode: 32632 });
    assert.ok(utm, "expected bare UTM 32N coordinate to resolve");
    assert.ok(Math.abs(utm.lat - 46.95) < 0.1, `unexpected UTM lat ${utm.lat}`);
    assert.ok(Math.abs(utm.lon - 9.0) < 0.1, `unexpected UTM lon ${utm.lon}`);

    // Polar stereographic (EPSG:3995) accepts bare coordinates at any longitude near the pole.
    const arctic = await parseProjectedCoordinate("1085920.297, 0", { defaultEpsgCode: 3995 });
    assert.ok(arctic, "expected bare EPSG:3995 polar coordinate to resolve");
    assert.ok(Math.abs(arctic.lat - 80.03) < 0.1, `unexpected polar lat ${arctic.lat}`);

    // Excluded EPSG readout (e.g. 3857) returns null rather than falling back to mapCrs.
    assert.equal(
      activeSearchEpsgCode({
        map: {
          coordinateFormat: "epsg",
          coordinateEpsgCode: 3857,
          mapCrs: "EPSG:2056",
        } as never,
      }),
      null,
    );
    // Unlisted renderers (e.g. cesium/mapbox) return null instead of falling back to MapLibre mapCrs.
    assert.equal(
      activeSearchEpsgCode(
        {
          map: {
            coordinateFormat: "dd",
            mapCrs: "EPSG:2056",
          } as never,
        },
        "cesium",
      ),
      null,
    );

    const wrappedMercatorBbox =
      "geolibre-wms://tile?url=" +
      encodeURIComponent(
        "https://wms.geo.admin.ch/?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ch.swisstopo.pixelkarte-farbe&CRS=EPSG:3857&BBOX={bbox}",
      );
    const adapted = adaptBboxTemplateToCrs(wrappedMercatorBbox, "EPSG:2056");
    assert.ok(adapted?.includes("nativeCrs=1"));
    assert.ok(adapted?.includes("SRS%3DEPSG%3A2056"));
    assert.ok(!adapted?.includes("3857"));
  });
});
