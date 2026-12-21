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
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  PROCESSING_OUTPUT_METADATA_KEY,
  useAppStore,
  type GeoLibreLayer,
  type WmtsLayerConfig,
} from "@geolibre/core";
import { fromArrayBuffer, writeArrayBuffer } from "geotiff";
import { initCogWasm } from "../packages/processing/src/cog-convert-engine";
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
  TerrainSourceError,
  wmtsEffectiveMaxZoom,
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
  getTerrainSourceRevision,
  normalizeQuickAnalysisDemSettings,
  notifyTerrainSourceChanged,
  QuickAnalysisDemError,
  quickAnalysisDemLayerOptions,
  resolveQuickAnalysisDemProvider,
  setSessionDemCogFile,
  subscribeTerrainSourceRevision,
  translateQuickAnalysisDemError,
  validateQuickAnalysisDemSettings,
  type QuickAnalysisDemSettings,
  type QuickAnalysisTerrainEngine,
} from "../apps/geolibre-desktop/src/lib/quick-analysis-dem";
import {
  runViewshed,
  viewshedLayerMetadata,
  type ViewshedRasterAddOptions,
} from "../apps/geolibre-desktop/src/lib/run-viewshed";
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
    // Aligned 4x4 GeoTIFF is resampled onto the advertised 256x256 tile grid.
    assert.equal(tile.width, 256);
    assert.equal(tile.height, 256);
    assert.ok(Math.abs(tile.values[255] - 888) < 1e-3);
  });

  it("derives WMTS maxZoom from advertised resolutions and routes partial pyramids through compositor", async () => {
    const cogBuffer = await makeTestCogBuffer(444, -9999);
    const requested: string[] = [];
    const baseRes = 156_543.03392804097;
    const baseScale = 559_082_264.0287178;
    // Partial pyramid: matrices 10..15 only (length 6, finest zoom 15).
    const tileMatrices = [10, 11, 12, 13, 14, 15].map((z) => ({
      identifier: String(z),
      scaleDenominator: baseScale / 2 ** z,
      resolution: baseRes / 2 ** z,
      topLeftCorner: [-20_037_508.342789244, 20_037_508.342789244] as [number, number],
      tileWidth: 256,
      tileHeight: 256,
      matrixWidth: 2 ** z,
      matrixHeight: 2 ** z,
    }));
    const wmtsConfig: WmtsLayerConfig = {
      layer: "dem",
      style: "default",
      format: "image/tiff",
      tileMatrixSetId: "PartialMercator",
      crs: "urn:ogc:def:crs:EPSG::3857",
      epsgCode: "EPSG:3857",
      requestEncoding: "RESTful",
      tileUrlTemplate: "https://wmts.example/partial/{TileMatrix}/{TileCol}/{TileRow}.tif",
      tileWidth: 256,
      tileHeight: 256,
      tileMatrices,
    };
    assert.equal(wmtsEffectiveMaxZoom(wmtsConfig, 256), 15);
    const provider = createWmtsLayerTerrainProvider({
      config: wmtsConfig,
      encoding: "geotiff",
      fetchBytes: async (url) => {
        requested.push(url);
        return cogBuffer.slice(0);
      },
    });
    assert.equal(provider.maxZoom, 15);
    // Asking for zoom 9 (coarser than matrix 10) routes through the compositor
    // and requests matrix 10 tiles instead of nonexistent zoom 9.
    const tile = await provider.fetchTile(9, 256, 256);
    assert.ok(tile);
    assert.equal(tile.width, 256);
    assert.equal(tile.height, 256);
    assert.ok(requested.length > 0);
    assert.ok(
      requested.every((url) => url.includes("/partial/10/")),
      `expected matrix 10 requests, got ${requested.join(", ")}`,
    );
  });

  it("rejects unresolved WMTS CRS with TerrainSourceError instead of falling back to Web Mercator", async () => {
    const wmtsConfig: WmtsLayerConfig = {
      layer: "dem",
      style: "default",
      format: "image/png",
      tileMatrixSetId: "UnknownCrs",
      crs: "urn:ogc:def:crs:EPSG::999999",
      epsgCode: "EPSG:999999",
      requestEncoding: "RESTful",
      tileUrlTemplate: "https://wmts.example/unknown/{TileMatrix}/{TileCol}/{TileRow}.png",
      tileWidth: 256,
      tileHeight: 256,
      tileMatrices: [
        {
          identifier: "0",
          scaleDenominator: 559_082_264.0287178,
          resolution: 156_543.03392804097,
          topLeftCorner: [0, 0],
          tileWidth: 256,
          tileHeight: 256,
          matrixWidth: 1,
          matrixHeight: 1,
        },
      ],
    };
    const provider = createWmtsLayerTerrainProvider({
      config: wmtsConfig,
      encoding: "terrarium",
      fetchBytes: async () => new ArrayBuffer(0),
    });
    await assert.rejects(
      assembleTerrainDem({ lng: 0, lat: 0, radiusMeters: 1_000, terrainSource: provider }),
      (error: unknown) =>
        error instanceof TerrainSourceError &&
        error.code === "wmts-crs-unresolved" &&
        error.params?.crs === "EPSG:999999",
    );
    await assert.rejects(
      fetchLineOfSightProfile({
        from: { lng: 0, lat: 0 },
        to: { lng: 0.01, lat: 0 },
        terrainSource: provider,
      }),
      (error: unknown) =>
        error instanceof TerrainSourceError &&
        error.code === "wmts-crs-unresolved" &&
        error.params?.crs === "EPSG:999999",
    );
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

  it("preserves zero fill for failed default Terrarium tiles while keeping NaN for custom providers", async () => {
    let seen = 0;
    const makePartialProvider = (missingTileValue?: "zero" | "nan"): TerrainElevationProvider => {
      seen = 0;
      return {
        tileSize: 256,
        maxZoom: 15,
        ...(missingTileValue ? { missingTileValue } : {}),
        metadata: { identifier: "terrarium", urlTemplate: TERRARIUM_TILE_URL },
        fetchTile: async () => {
          seen += 1;
          if (seen === 1) throw new Error("transient network error");
          return { width: 256, height: 256, values: new Float32Array(256 * 256).fill(150) };
        },
      };
    };

    // Spanning tile boundary at (0, 0) requests 4 tiles; tile 1 rejects.
    const defaultDem = await assembleTerrainDem({
      lng: 0,
      lat: 0,
      radiusMeters: 2_000,
      terrainSource: makePartialProvider("zero"),
    });
    assert.ok(defaultDem);
    assert.ok(
      Array.from(defaultDem.values).every((v) => Number.isFinite(v)),
      "missingTileValue='zero' must leave 0 instead of NaN for failed tiles",
    );
    assert.ok(Array.from(defaultDem.values).some((v) => v === 0));

    const customDem = await assembleTerrainDem({
      lng: 0,
      lat: 0,
      radiusMeters: 2_000,
      terrainSource: makePartialProvider("nan"),
    });
    assert.ok(customDem);
    assert.ok(
      Array.from(customDem.values).some((v) => Number.isNaN(v)),
      "missingTileValue='nan' must leave NaN for failed tiles",
    );
  });

  it("degrades gracefully on single-tile rejection during Line of Sight sampling", async () => {
    const requestedX = new Set<number>();
    let rejected = false;
    const from = { lng: -0.05, lat: 0.01 };
    const to = { lng: 0.05, lat: 0.01 };
    const provider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 15,
      metadata: { identifier: "cog", urlTemplate: "local.tif" },
      fetchTile: async (z, x) => {
        requestedX.add(x);
        const midX = Math.floor(((0 + 180) / 360) * 2 ** z);
        // Reject a strictly interior tile while endpoints succeed.
        if (x === midX) {
          rejected = true;
          throw new Error("transient read failure");
        }
        return { width: 256, height: 256, values: new Float32Array(256 * 256).fill(100) };
      },
    };
    const profile = await fetchLineOfSightProfile({
      from,
      to,
      terrainSource: provider,
    });
    assert.ok(rejected, "expected an interior tile to reject");
    assert.ok(requestedX.size >= 3, "expected at least 3 tiles along the path");
    assert.ok(profile);
    assert.ok(profile.samples.some((s) => Number.isNaN(s.elevation)));
    assert.equal(computeLineOfSight(profile.samples, { curvature: false }).targetVisible, true);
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
    const p1b = await resolveQuickAnalysisDemProvider({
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

    // Switching to a local COG path retires the prior registration, deferring
    // disposal until all active provider leases are released.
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
    assert.equal(opened.length, 2);
    assert.equal(opened[0].disposed, false, "must stay alive while p1 and p1b hold leases");
    p1.dispose?.();
    assert.equal(opened[0].disposed, false, "must stay alive while p1b still holds a lease");
    p1b.dispose?.();
    assert.equal(opened[0].disposed, true);
    assert.deepEqual(p2.metadata, { identifier: "cog", urlTemplate: "dem.tif" });
    assert.equal((await p2.fetchTile(10, 1, 2))?.values[0], 501);
    p2.dispose?.();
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

    const t = ((key: string, opts?: { detail?: string; crs?: string; status?: number }) => {
      if (opts?.detail) return `${key}:${opts.detail}`;
      if (opts?.crs) return `${key}:${opts.crs}`;
      if (opts?.status !== undefined) return `${key}:${opts.status}`;
      return key;
    }) as unknown as Parameters<typeof translateQuickAnalysisDemError>[1];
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
    assert.equal(
      translateQuickAnalysisDemError(
        new TerrainSourceError("unsupported-wmts-crs", "raw", { crs: "EPSG:3006" }),
        t,
      ),
      "quickAnalysis.demError.unsupportedWmtsCrs:EPSG:3006",
    );
    assert.equal(
      translateQuickAnalysisDemError(
        new TerrainSourceError("wmts-crs-unresolved", "raw", { crs: "EPSG:999999" }),
        t,
      ),
      "quickAnalysis.demError.wmtsCrsUnresolved:EPSG:999999",
    );
    assert.equal(
      translateQuickAnalysisDemError(
        new TerrainSourceError("wmts-crs-transform-failed", "raw", { crs: "EPSG:25832" }),
        t,
      ),
      "quickAnalysis.demError.wmtsCrsTransformFailed:EPSG:25832",
    );
    assert.equal(
      translateQuickAnalysisDemError(
        new TerrainSourceError("tile-auth-rejected", "raw", { status: 403 }),
        t,
      ),
      "quickAnalysis.demError.tileAuthRejected:403",
    );
    assert.equal(
      translateQuickAnalysisDemError(new TerrainSourceError("tile-auth-rejected", "raw"), t),
      "quickAnalysis.demError.tileAuthRejectedGeneric",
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

  it("deduplicates overlapping COG opens and defers disposal until active tile reads finish", async () => {
    let openCalls = 0;
    let releaseReadA: (() => void) | null = null;
    const disposed: string[] = [];
    const fakeOpen = async (source: string | Blob): Promise<CogDemSourceRegistration> => {
      openCalls += 1;
      const label = String(source);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        tiles: ["cog-dem://1/{z}/{x}/{y}"],
        renderTile: async () => new Uint8ClampedArray(256 * 256 * 4),
        readElevationTile: async () => {
          if (label === "https://org.example/a.tif") {
            await new Promise<void>((resolve) => {
              releaseReadA = resolve;
            });
          }
          return new Float32Array(256 * 256).fill(333);
        },
        dispose: () => {
          disposed.push(label);
        },
      };
    };

    // Two overlapping opens for the same URL share a single openCogDem call.
    const [pA1, pA2] = await Promise.all([
      resolveQuickAnalysisDemProvider({
        settings: {
          ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
          mode: "cog",
          cogUrl: "https://org.example/a.tif",
        },
        layers: [],
        openCogDem: fakeOpen,
      }),
      resolveQuickAnalysisDemProvider({
        settings: {
          ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
          mode: "cog",
          cogUrl: "https://org.example/a.tif",
        },
        layers: [],
        openCogDem: fakeOpen,
      }),
    ]);
    assert.equal(openCalls, 1);

    // Start reading from A, then switch the cache to B mid-read.
    const readPromise = pA1.fetchTile(10, 1, 2);
    const pB = await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "cog",
        cogUrl: "https://org.example/b.tif",
      },
      layers: [],
      openCogDem: fakeOpen,
    });
    assert.deepEqual(disposed, [], "must not dispose A while its tile read is active");
    releaseReadA!();
    const tile = await readPromise;
    assert.equal(tile?.values[0], 333);
    assert.deepEqual(disposed, [], "must not dispose A while pA1 and pA2 hold leases");
    pA1.dispose?.();
    assert.deepEqual(
      disposed,
      [],
      "must not dispose A while pA2 still holds a lease before its first read",
    );
    pA2.dispose?.();
    assert.deepEqual(disposed, ["https://org.example/a.tif"]);
    pB.dispose?.();
  });

  it("notifies terrain revision subscribers when active 3D terrain changes", () => {
    let notified = 0;
    const before = getTerrainSourceRevision();
    const unsubscribe = subscribeTerrainSourceRevision(() => {
      notified += 1;
    });
    try {
      notifyTerrainSourceChanged();
      assert.equal(notified, 1);
      assert.equal(getTerrainSourceRevision(), before + 1);
    } finally {
      unsubscribe();
    }
  });

  it("resolves a cog layer with source.tiles through the tiled branch and custom fetcher", async () => {
    const cogBuffer = await makeTestCogBuffer(512, -9999);
    const requested: string[] = [];
    const tiledCogLayer = makeLayer("tiled-cog", "Tiled COG DEM", "cog", {
      tiles: ["https://org.example/cog-tiles/{z}/{x}/{y}.tif"],
    });
    assert.deepEqual(quickAnalysisDemLayerOptions([tiledCogLayer]), [
      { id: "tiled-cog", name: "Tiled COG DEM", kind: "xyz" },
    ]);
    const provider = await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "layer",
        layerId: "tiled-cog",
        layerEncoding: "geotiff",
      },
      layers: [tiledCogLayer],
      fetchWmtsBytes: async (url) => {
        requested.push(url);
        return cogBuffer.slice(0);
      },
    });
    assert.equal(provider.metadata.identifier, "layer-xyz");
    const tile = await provider.fetchTile(10, 12, 34);
    assert.ok(tile);
    assert.equal(requested[0], "https://org.example/cog-tiles/10/12/34.tif");
    assert.ok(Math.abs(tile.values[1] - 512) < 1e-3);
  });

  it("records only the basename for local filesystem DEM layers and local COG paths", async () => {
    const fakeOpen = async (): Promise<CogDemSourceRegistration> => ({
      tiles: ["cog-dem://1/{z}/{x}/{y}"],
      renderTile: async () => new Uint8ClampedArray(256 * 256 * 4),
      readElevationTile: async () => new Float32Array(256 * 256).fill(200),
      dispose: () => {},
    });
    const localLayer = makeLayer(
      "local-dem",
      "Local DEM",
      "raster",
      {},
      { sourcePath: "/Users/alice/private/site-dem.tif" },
    );
    const layerProvider = await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "layer",
        layerId: "local-dem",
      },
      layers: [localLayer],
      openCogDem: fakeOpen,
      resolveLocalFile: async (path) => `asset://localhost${path}`,
    });
    assert.equal(layerProvider.metadata.urlTemplate, "site-dem.tif");

    const cogProvider = await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "cog",
        cogLocalPath: "C:\\Users\\alice\\secret\\terrain.tif",
        cogLocalName: "",
      },
      layers: [],
      openCogDem: fakeOpen,
      resolveLocalFile: async (path) => `asset://localhost/${path}`,
    });
    assert.equal(cogProvider.metadata.urlTemplate, "terrain.tif");
  });

  it("routes custom XYZ endpoints through the desktop-aware fetcher and surfaces HTTP 401/403", async () => {
    const requested: string[] = [];
    const provider = await resolveQuickAnalysisDemProvider({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "xyz",
        xyzUrlTemplate: "https://private-dem.example/{z}/{x}/{y}.png",
        xyzEncoding: "terrarium",
      },
      layers: [],
      fetchWmtsBytes: async (url) => {
        requested.push(url);
        throw new Error("WMTS tile request failed with HTTP 403");
      },
    });
    await assert.rejects(
      assembleTerrainDem({ lng: 0, lat: 0, radiusMeters: 1_000, terrainSource: provider }),
      (error: unknown) =>
        error instanceof TerrainSourceError &&
        error.code === "tile-auth-rejected" &&
        error.params?.status === 403,
    );
    assert.ok(requested.some((url) => url.startsWith("https://private-dem.example/")));
  });

  it("normalizes viewshedOutputFormat and outputs a georeferenced COG raster when enabled (#4236)", async () => {
    assert.equal(DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS.viewshedOutputFormat, "image");
    assert.equal(
      normalizeQuickAnalysisDemSettings({ viewshedOutputFormat: "raster" }).viewshedOutputFormat,
      "raster",
    );
    assert.equal(
      normalizeQuickAnalysisDemSettings({ viewshedOutputFormat: "bogus" }).viewshedOutputFormat,
      "image",
    );

    await initCogWasm(
      fs.readFileSync(path.resolve("node_modules/geolibre-wasm/geolibre_wasm_bg.wasm")),
    );
    const provider: TerrainElevationProvider = {
      tileSize: 64,
      maxZoom: 12,
      metadata: {
        identifier: "cog",
        urlTemplate: "https://dem.example/site.tif",
      },
      fetchTile: async () => ({
        width: 64,
        height: 64,
        values: new Float32Array(64 * 64).fill(150),
      }),
    };

    const previousLayers = useAppStore.getState().layers;
    const captured: { file: File | null; options: ViewshedRasterAddOptions | null } = {
      file: null,
      options: null,
    };
    try {
      const outcome = await runViewshed({
        lng: -81.76,
        lat: 41.47,
        radiusMeters: 500,
        layerName: "Viewshed (500 m)",
        terrainSource: provider,
        outputFormat: "raster",
        addRasterLayer: async (file, opts) => {
          captured.file = file;
          captured.options = opts;
          const layerId = "viewshed-raster-test";
          useAppStore.getState().addLayer(
            makeLayer(
              layerId,
              opts.name,
              "cog",
              { type: "raster" },
              {
                metadata: {
                  ...opts.metadata,
                  sourceKind: "maplibre-gl-raster",
                  externalNativeLayer: true,
                  rasterSource: "file",
                },
              },
            ),
          );
          return layerId;
        },
      });

      assert.ok(outcome);
      assert.equal(outcome.layerId, "viewshed-raster-test");
      assert.equal(outcome.observerGroundMeters, 150);
      assert.ok(captured.file);
      assert.equal(captured.file.name, "viewshed-500-m.tif");
      assert.equal(captured.file.type, "image/tiff");
      assert.ok(captured.options);
      assert.equal(captured.options.name, "Viewshed (500 m)");
      assert.equal(captured.options.metadata[PROCESSING_OUTPUT_METADATA_KEY], true);
      assert.equal(captured.options.state.colormap, "greens");
      assert.equal(captured.options.state.nodata, 0);
      assert.deepEqual(captured.options.state.rescale, [[0, 1]]);

      const tiff = await fromArrayBuffer(await captured.file.arrayBuffer());
      const img = await tiff.getImage();
      assert.equal((img.getGeoKeys() as Record<string, unknown>).GeographicTypeGeoKey, 4326);
      assert.ok(img.getWidth() > 1 && img.getHeight() > 1);

      const added = useAppStore.getState().layers.find((entry) => entry.id === outcome.layerId);
      assert.ok(added);
      assert.equal(added.metadata.sourceKind, "maplibre-gl-raster");
      assert.equal(added.metadata[PROCESSING_OUTPUT_METADATA_KEY], true);
      const terrainMeta = viewshedTerrainMetadata(added);
      assert.equal(terrainMeta?.elevationSourceIdentifier, "cog");
      assert.equal(terrainMeta?.elevationSourceUrlTemplate, "https://dem.example/site.tif");
    } finally {
      useAppStore.setState({ layers: previousLayers });
    }
  });
});
