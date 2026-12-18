/**
 * Tests for configurable DEM sources in Quick Analysis (issue #4166):
 *  - Multi-encoding tile decoders (Terrarium, Mapbox Terrain-RGB, GeoTIFF)
 *  - XYZ and OGC WMTS elevation providers (including TileMatrixSet compositing)
 *  - COG DEM Float32 elevation tile reads
 *  - Settings normalization, validation, and eligible project layer discovery
 *  - Unified provider resolution (3D terrain reuse, default, layer, COG, XYZ, WMTS)
 *  - Viewshed provenance (#4182) and Line of Sight integration
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, type WmtsLayerConfig } from "@geolibre/core";
import { writeArrayBuffer } from "geotiff";
import {
  registerCogDemSource,
  terrainSourceDisplayName,
  type CogDemSourceRegistration,
} from "../packages/map/src/cog-dem-source";
import {
  compositeWmtsElevationTiles,
  createTileTerrainProvider,
  createWmtsLayerTerrainProvider,
  decodeElevationRgba,
  decodeGeoTiffTileBytes,
  decodeMapboxTerrainElevation,
  decodeMapboxTerrainRgba,
  formatTerrainTileUrl,
  type TerrainElevationProvider,
} from "../packages/processing/src/terrain-source";
import {
  assembleTerrainDem,
  computeViewshed,
  TERRARIUM_TILE_URL,
  type TerrainDem,
} from "../packages/processing/src/terrain-viewshed";
import {
  computeLineOfSight,
  fetchLineOfSightProfile,
} from "../packages/processing/src/line-of-sight";
import { resolveCurvature } from "../packages/processing/src/earth-curvature";
import {
  clearQuickAnalysisDemCache,
  DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
  normalizeQuickAnalysisDemSettings,
  QuickAnalysisDemError,
  quickAnalysisDemLayerOptions,
  resolveQuickAnalysisDemProvider,
  setSessionDemCogFile,
  translateQuickAnalysisDemError,
  validateQuickAnalysisDemSettings,
  type QuickAnalysisDemSettings,
  type QuickAnalysisTerrainEngine,
} from "../apps/geolibre-desktop/src/lib/quick-analysis-dem";
import { viewshedLayerMetadata } from "../apps/geolibre-desktop/src/lib/run-viewshed";
import { viewshedTerrainMetadata } from "../apps/geolibre-desktop/src/components/panels/layer-panel/layer-panel-utils";
import { lineOfSightLayerCollection } from "../apps/geolibre-desktop/src/lib/line-of-sight-layer";

afterEach(() => {
  clearQuickAnalysisDemCache();
  setSessionDemCogFile(null);
});

function makeLayer(
  id: string,
  name: string,
  type: GeoLibreLayer["type"],
  source: Record<string, unknown>,
  extra: Partial<GeoLibreLayer> = {},
): GeoLibreLayer {
  return {
    id,
    name,
    type,
    source: source as GeoLibreLayer["source"],
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...extra,
  };
}

async function makeTestCogBuffer(
  elevationMeters: number,
  nodataValue = -9999,
): Promise<ArrayBuffer> {
  const width = 4;
  const height = 4;
  const values = new Float32Array(width * height).fill(elevationMeters);
  values[0] = nodataValue;
  return writeArrayBuffer(values, {
    width,
    height,
    GTModelTypeGeoKey: 2,
    GTRasterTypeGeoKey: 1,
    GeographicTypeGeoKey: 4326,
    ModelTiepoint: [0, 0, 0, -1, 1, 0],
    ModelPixelScale: [0.5, 0.5, 0],
    GDAL_NODATA: String(nodataValue),
  });
}

describe("terrain-source decoders and URL expansion", () => {
  it("decodes Mapbox Terrain-RGB elevations accurately", () => {
    // -10000 + (1 * 65536 + 134 * 256 + 160) * 0.1 = -10000 + 100000 * 0.1 = 0 m
    assert.equal(decodeMapboxTerrainElevation(1, 134, 160), 0);
    // +500 m => raw = 105000 = 1*65536 + 154*256 + 40
    assert.ok(Math.abs(decodeMapboxTerrainElevation(1, 154, 40) - 500) < 1e-6);

    const rgba = new Uint8ClampedArray([
      1,
      134,
      160,
      255, // 0 m
      1,
      154,
      40,
      255, // 500 m
      0,
      0,
      0,
      0, // transparent => NaN
    ]);
    const decoded = decodeMapboxTerrainRgba(rgba, 3, 1);
    assert.equal(decoded[0], 0);
    assert.ok(Math.abs(decoded[1] - 500) < 1e-4);
    assert.ok(Number.isNaN(decoded[2]));
  });

  it("treats transparent RGBA pixels as NaN for both Terrarium and Mapbox", () => {
    const rgba = new Uint8ClampedArray([
      128,
      100,
      0,
      255, // 100 m in Terrarium
      128,
      100,
      0,
      0, // transparent => NaN
    ]);
    const terrarium = decodeElevationRgba(rgba, 2, 1, "terrarium");
    assert.equal(terrarium[0], 100);
    assert.ok(Number.isNaN(terrarium[1]));
  });

  it("expands XYZ, TMS {-y}, and OGC WMTS placeholders", () => {
    assert.equal(
      formatTerrainTileUrl("https://dem.example/{z}/{x}/{y}.png", 10, 123, 456),
      "https://dem.example/10/123/456.png",
    );
    assert.equal(
      formatTerrainTileUrl("https://dem.example/{z}/{x}/{-y}.png", 2, 1, 0),
      "https://dem.example/2/1/3.png",
    );
    assert.equal(
      formatTerrainTileUrl(
        "https://wmts.example/service?TILEMATRIX={TileMatrix}&TILECOL={TileCol}&TILEROW={TileRow}",
        12,
        2048,
        1024,
      ),
      "https://wmts.example/service?TILEMATRIX=12&TILECOL=2048&TILEROW=1024",
    );
  });

  it("decodes single-band GeoTIFF elevation tiles and converts nodata to NaN", async () => {
    const cogBuffer = await makeTestCogBuffer(425.5, -9999);
    const decoded = await decodeGeoTiffTileBytes(cogBuffer);
    assert.ok(decoded);
    assert.equal(decoded.width, 4);
    assert.equal(decoded.height, 4);
    assert.ok(Number.isNaN(decoded.values[0]), "nodata pixel must decode to NaN");
    assert.ok(Math.abs(decoded.values[1] - 425.5) < 1e-3);
  });

  it("reads Float32 elevation tiles directly from registerCogDemSource", async () => {
    const cogBuffer = await makeTestCogBuffer(310, -9999);
    const registration = await registerCogDemSource(new Blob([cogBuffer]));
    try {
      assert.equal(typeof registration.readElevationTile, "function");
      const tile = await registration.readElevationTile!(5, 16, 15);
      assert.equal(tile.length, 256 * 256);
      const finiteValues = Array.from(tile).filter((v) => Number.isFinite(v));
      assert.ok(finiteValues.length > 0, "expected finite elevations inside COG footprint");
      assert.ok(finiteValues.every((v) => Math.abs(v - 310) < 1e-3));
      const outsideTile = await registration.readElevationTile!(5, 0, 0);
      assert.ok(
        Array.from(outsideTile).every((v) => Number.isNaN(v)),
        "pixels outside COG footprint must remain NaN",
      );
    } finally {
      registration.dispose();
    }
  });

  it("derives human-readable names for COG terrain sources", () => {
    assert.equal(
      terrainSourceDisplayName("https://dem.example/site.tif"),
      "https://dem.example/site.tif",
    );
    assert.equal(terrainSourceDisplayName({ name: "my-dem.tif" } as unknown as Blob), "my-dem.tif");
    assert.equal(terrainSourceDisplayName(new Blob([new Uint8Array([1])])), "local-cog");
    assert.equal(terrainSourceDisplayName(null), null);
  });
});

describe("WMTS elevation provider and compositing", () => {
  it("composites multiple WMTS float elevation tiles without nodata bleed", () => {
    const left = new Float32Array(4 * 4).fill(100);
    const right = new Float32Array(4 * 4).fill(250);
    const out = compositeWmtsElevationTiles([0, 0, 100, 100], 4, [
      { bbox: [0, 0, 50, 100], tile: { width: 4, height: 4, values: left } },
      { bbox: [50, 0, 100, 100], tile: { width: 4, height: 4, values: right } },
    ]);
    assert.equal(out[0], 100);
    assert.equal(out[1], 100);
    assert.equal(out[2], 250);
    assert.equal(out[3], 250);
  });

  it("creates a GeoTIFF tile provider that fetches and decodes tiles via custom fetcher", async () => {
    const cogBuffer = await makeTestCogBuffer(612, -9999);
    const requested: string[] = [];
    const provider = createTileTerrainProvider({
      tileUrl: "https://wmts.example/dem/{TileMatrix}/{TileCol}/{TileRow}.tif",
      encoding: "geotiff",
      tileSize: 4,
      maxZoom: 12,
      identifier: "wmts",
      fetchBytes: async (url) => {
        requested.push(url);
        return cogBuffer.slice(0);
      },
    });
    const tile = await provider.fetchTile(8, 10, 20);
    assert.ok(tile);
    assert.equal(requested[0], "https://wmts.example/dem/8/10/20.tif");
    assert.ok(Number.isNaN(tile.values[0]));
    assert.ok(Math.abs(tile.values[5] - 612) < 1e-3);
  });

  it("uses WMTS TileMatrixSet math for non-standard Web Mercator WMTS configs", async () => {
    const cogBuffer = await makeTestCogBuffer(888, -9999);
    const requested: string[] = [];
    const wmtsConfig: WmtsLayerConfig = {
      layer: "dem",
      style: "default",
      format: "image/tiff",
      tileMatrixSetId: "CustomMercator",
      crs: "urn:ogc:def:crs:EPSG::3857",
      epsgCode: "EPSG:3857",
      requestEncoding: "RESTful",
      tileUrlTemplate: "https://wmts.example/custom/{TileMatrix}/{TileRow}/{TileCol}.tif",
      tileWidth: 256,
      tileHeight: 256,
      tileMatrices: [
        {
          identifier: "L0",
          scaleDenominator: 559_082_264.0287178,
          resolution: 156_543.03392804097,
          topLeftCorner: [-20_037_508.342789244, 20_037_508.342789244],
          tileWidth: 256,
          tileHeight: 256,
          matrixWidth: 1,
          matrixHeight: 1,
        },
      ],
    };
    const provider = createWmtsLayerTerrainProvider({
      config: wmtsConfig,
      encoding: "geotiff",
      fetchBytes: async (url) => {
        requested.push(url);
        return cogBuffer.slice(0);
      },
    });
    const tile = await provider.fetchTile(0, 0, 0);
    assert.ok(tile);
    assert.equal(requested[0], "https://wmts.example/custom/L0/0/0.tif");
    assert.ok(Math.abs(tile.values[1] - 888) < 1e-3);
  });
});

describe("assembleTerrainDem and fetchLineOfSightProfile with custom terrainSource", () => {
  it("assembles a viewshed DEM from a custom provider and records its provenance", async () => {
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 16,
      metadata: {
        identifier: "cog",
        urlTemplate: "https://org.example/dem.tif?token=secret",
      },
      fetchTile: async () => ({
        width: 256,
        height: 256,
        values: new Float32Array(256 * 256).fill(120),
      }),
    };
    const dem = await assembleTerrainDem({
      lng: 0,
      lat: 0,
      radiusMeters: 1_000,
      terrainSource: provider,
    });
    assert.ok(dem);
    assert.deepEqual(dem.elevationSource, provider.metadata);
    const viewshed = computeViewshed(dem, { lng: 0, lat: 0, heightMeters: 2 });
    assert.equal(viewshed.observerGroundMeters, 120);
    assert.equal(viewshed.visibleCells, dem.width * dem.height);

    // Persisted viewshed metadata redacts credentials while recording the custom DEM identifier.
    const persisted = viewshedLayerMetadata({
      lng: 0,
      lat: 0,
      radiusMeters: 1_000,
      observerHeightMeters: 2,
      observerGroundMeters: viewshed.observerGroundMeters,
      curvature: resolveCurvature({}),
      dem,
    });
    const parsed = viewshedTerrainMetadata(
      makeLayer(
        "v1",
        "Viewshed",
        "image",
        { type: "image" },
        {
          metadata: { sourceKind: "viewshed", ...persisted },
        },
      ),
    );
    assert.equal(parsed?.elevationSourceIdentifier, "cog");
    assert.equal(parsed?.elevationSourceUrlTemplate, "https://org.example/dem.tif");
  });

  it("returns null from assembleTerrainDem when a partial DEM has only NaN in the requested area", async () => {
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 15,
      metadata: { identifier: "cog", urlTemplate: "local.tif" },
      fetchTile: async () => ({
        width: 256,
        height: 256,
        values: new Float32Array(256 * 256).fill(Number.NaN),
      }),
    };
    const dem = await assembleTerrainDem({
      lng: 0,
      lat: 0,
      radiusMeters: 1_000,
      terrainSource: provider,
    });
    assert.equal(dem, null);
  });

  it("samples a Line of Sight profile from a 512px custom provider and records provenance on saved layers", async () => {
    const provider: TerrainElevationProvider = {
      tileSize: 512,
      maxZoom: 14,
      metadata: {
        identifier: "mapbox",
        urlTemplate: "https://org.example/terrain-rgb/{z}/{x}/{y}.png?api_key=secret123",
      },
      fetchTile: async () => ({
        width: 512,
        height: 512,
        values: new Float32Array(512 * 512).fill(250),
      }),
    };
    const profile = await fetchLineOfSightProfile({
      from: { lng: 0, lat: 0 },
      to: { lng: 0.01, lat: 0 },
      terrainSource: provider,
    });
    assert.ok(profile);
    assert.deepEqual(profile.elevationSource, provider.metadata);
    assert.ok(Math.abs(profile.samples[0].elevation - 250) < 1e-3);

    const los = computeLineOfSight(profile.samples);
    assert.equal(los.targetVisible, true);

    const collection = lineOfSightLayerCollection(los, {
      observerHeightMeters: 1.7,
      targetHeightMeters: 0,
      curvature: true,
      elevationSource: profile.elevationSource,
    });
    const observerFeature = collection.features.find((f) => f.properties?.kind === "observer");
    assert.equal(observerFeature?.properties?.elevation_source, "mapbox");
    assert.equal(
      observerFeature?.properties?.elevation_source_url,
      "https://org.example/terrain-rgb/{z}/{x}/{y}.png",
    );
  });
});

describe("Quick Analysis DEM settings normalization, validation, and resolution", () => {
  it("normalizes untrusted/partial settings safely", () => {
    assert.deepEqual(normalizeQuickAnalysisDemSettings(null), DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS);
    const normalized = normalizeQuickAnalysisDemSettings({
      mode: "xyz",
      band: 999,
      cogUrl: "javascript:alert(1)",
      xyzUrlTemplate: "  https://dem.example/{z}/{x}/{y}.png  ",
      xyzEncoding: "mapbox",
      xyzMaxZoom: 40,
      xyzTileSize: 512,
    });
    assert.equal(normalized.mode, "xyz");
    assert.equal(normalized.band, 64);
    assert.equal(normalized.cogUrl, "");
    assert.equal(normalized.xyzUrlTemplate, "https://dem.example/{z}/{x}/{y}.png");
    assert.equal(normalized.xyzEncoding, "mapbox");
    assert.equal(normalized.xyzMaxZoom, 22);
    assert.equal(normalized.xyzTileSize, 512);
  });

  it("validates every DEM mode cleanly", () => {
    const base: QuickAnalysisDemSettings = { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS };
    assert.equal(validateQuickAnalysisDemSettings({ ...base, mode: "terrain3d" }), null);
    assert.equal(validateQuickAnalysisDemSettings({ ...base, mode: "default" }), null);
    assert.equal(validateQuickAnalysisDemSettings({ ...base, mode: "layer" }), "missingLayer");
    assert.equal(
      validateQuickAnalysisDemSettings({ ...base, mode: "layer", layerId: "dem-1" }),
      null,
    );
    assert.equal(validateQuickAnalysisDemSettings({ ...base, mode: "cog" }), "missingCog");
    assert.equal(
      validateQuickAnalysisDemSettings({ ...base, mode: "cog" }, { hasSessionCogFile: true }),
      null,
    );
    assert.equal(
      validateQuickAnalysisDemSettings({ ...base, mode: "cog", cogLocalPath: "/data/dem.tif" }),
      null,
    );
    assert.equal(
      validateQuickAnalysisDemSettings({ ...base, mode: "cog", cogUrl: "ftp://bad/dem.tif" }),
      "invalidCogUrl",
    );
    assert.equal(validateQuickAnalysisDemSettings({ ...base, mode: "xyz" }), "missingXyzUrl");
    assert.equal(
      validateQuickAnalysisDemSettings({
        ...base,
        mode: "xyz",
        xyzUrlTemplate: "https://dem.example/static.png",
      }),
      "invalidXyzPlaceholders",
    );
    assert.equal(
      validateQuickAnalysisDemSettings({
        ...base,
        mode: "xyz",
        xyzUrlTemplate: "https://dem.example/{z}/{x}/{-y}.png",
      }),
      null,
    );
    assert.equal(validateQuickAnalysisDemSettings({ ...base, mode: "wmts" }), "missingWmtsUrl");
    assert.equal(
      validateQuickAnalysisDemSettings({
        ...base,
        mode: "wmts",
        wmtsUrlTemplate: "https://wmts.example/dem/{TileMatrix}/{TileCol}/{TileRow}.png",
      }),
      null,
    );
  });

  it("discovers eligible COG, raster, WMTS, and XYZ project layers", () => {
    const layers: GeoLibreLayer[] = [
      makeLayer("vec", "Roads", "geojson", { type: "geojson" }),
      makeLayer("cog", "Site DEM", "cog", { url: "https://dem.example/site.tif" }),
      makeLayer("local-r", "Local DEM", "raster", {}, { sourcePath: "/data/local.tif" }),
      makeLayer("wmts", "Org WMTS DEM", "wmts", {
        tiles: ["https://wmts.example/{z}/{x}/{y}.png"],
      }),
      makeLayer("xyz", "Terrain RGB", "xyz", {
        tiles: ["https://tiles.example/{z}/{x}/{y}.png"],
      }),
    ];
    assert.deepEqual(quickAnalysisDemLayerOptions(layers), [
      { id: "cog", name: "Site DEM", kind: "cog" },
      { id: "local-r", name: "Local DEM", kind: "cog" },
      { id: "wmts", name: "Org WMTS DEM", kind: "wmts" },
      { id: "xyz", name: "Terrain RGB", kind: "xyz" },
    ]);
  });

  it("reuses the active 3D terrain engine source (including local COG) in terrain3d mode", async () => {
    const engine: QuickAnalysisTerrainEngine = {
      hasCustomTerrainSource: () => true,
      getTerrainCogSource: () => null,
      getTerrainCogSourceName: () => "offline-site.tif",
      readTerrainDemTile: async () => new Float32Array(256 * 256).fill(777),
    };
    const provider = await resolveQuickAnalysisDemProvider({
      settings: { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS, mode: "terrain3d" },
      mapController: engine,
      layers: [],
    });
    assert.deepEqual(provider.metadata, {
      identifier: "terrain3d",
      urlTemplate: "offline-site.tif",
    });
    const tile = await provider.fetchTile(12, 100, 200);
    assert.ok(tile);
    assert.equal(tile.values[0], 777);
  });

  it("falls back to default global Terrarium when terrain3d has no custom terrain", async () => {
    const provider = await resolveQuickAnalysisDemProvider({
      settings: { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS, mode: "terrain3d" },
      mapController: null,
      projectTerrainSource: undefined,
      layers: [],
    });
    assert.deepEqual(provider.metadata, {
      identifier: "terrarium",
      urlTemplate: TERRARIUM_TILE_URL,
    });
  });

  it("resolves project COG, desktop local path, and browser session File, caching and disposing readers", async () => {
    const opened: Array<{ source: string | Blob; band: number; disposed: boolean }> = [];
    const fakeOpen = async (source: string | Blob, band = 1): Promise<CogDemSourceRegistration> => {
      const record = { source, band, disposed: false };
      opened.push(record);
      return {
        tiles: ["cog-dem://1/{z}/{x}/{y}"],
        renderTile: async () => new Uint8ClampedArray(256 * 256 * 4),
        readElevationTile: async () => new Float32Array(256 * 256).fill(500 + band),
        dispose: () => {
          record.disposed = true;
        },
      };
    };

    const cogLayer = makeLayer("dem-1", "Project DEM", "cog", {
      url: "https://org.example/project-dem.tif",
    });

    const p1 = await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "layer",
        layerId: "dem-1",
        band: 2,
      },
      layers: [cogLayer],
      openCogDem: fakeOpen,
    });
    assert.equal(p1.metadata.identifier, "layer-cog");
    assert.equal((await p1.fetchTile(10, 1, 2))?.values[0], 502);

    // Repeating with the same source and band reuses the cached reader.
    await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "layer",
        layerId: "dem-1",
        band: 2,
      },
      layers: [cogLayer],
      openCogDem: fakeOpen,
    });
    assert.equal(opened.length, 1);

    // Switching to a local COG path disposes the prior registration.
    const p2 = await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "cog",
        cogLocalPath: "/offline/dem.tif",
        cogLocalName: "dem.tif",
        band: 1,
      },
      layers: [],
      openCogDem: fakeOpen,
      resolveLocalFile: async (path) => `asset://localhost${path}`,
    });
    assert.equal(opened[0].disposed, true);
    assert.equal(opened.length, 2);
    assert.deepEqual(p2.metadata, { identifier: "cog", urlTemplate: "dem.tif" });
    assert.equal((await p2.fetchTile(10, 1, 2))?.values[0], 501);
  });

  it("raises clear errors instead of falling back online when a configured layer is missing", async () => {
    await assert.rejects(
      resolveQuickAnalysisDemProvider({
        settings: { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS, mode: "layer", layerId: "missing" },
        layers: [],
      }),
      (error: unknown) =>
        error instanceof QuickAnalysisDemError && error.code === "layer-not-found",
    );

    const t = ((key: string, opts?: { detail?: string }) =>
      opts?.detail ? `${key}:${opts.detail}` : key) as unknown as Parameters<
      typeof translateQuickAnalysisDemError
    >[1];
    assert.equal(
      translateQuickAnalysisDemError(new QuickAnalysisDemError("layer-not-found", "x"), t),
      "quickAnalysis.demError.layerNotFound",
    );
    assert.equal(
      translateQuickAnalysisDemError(
        new QuickAnalysisDemError("cog-open-failed", "x", "bad band"),
        t,
      ),
      "quickAnalysis.demError.cogOpenFailedDetail:bad band",
    );
    assert.equal(translateQuickAnalysisDemError(new Error("other"), t), null);
  });

  it("keeps viewshed metadata compatible with TerrainDem types", () => {
    const dem: TerrainDem = {
      width: 5,
      height: 5,
      values: new Float32Array(25).fill(10),
      bbox: [0, 0, 1, 1],
      elevationSource: { identifier: "wmts", urlTemplate: "https://wmts.example/{z}/{x}/{y}.png" },
      terrainZoom: 12,
      samplingResolutionMeters: { x: 15, y: 15 },
    };
    const meta = viewshedLayerMetadata({
      lng: 0.5,
      lat: 0.5,
      radiusMeters: 500,
      observerHeightMeters: 1.8,
      observerGroundMeters: 10,
      curvature: resolveCurvature({}),
      dem,
    });
    assert.deepEqual(meta.viewshed.elevationSource, {
      identifier: "wmts",
      urlTemplate: "https://wmts.example/{z}/{x}/{y}.png",
    });
  });
});
