/**
 * Unit tests for Sun terrain obstruction analysis and map layer builders
 * (issue #4178).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasSimpleStyleProperties } from "../packages/core/src/vector-color";
import {
  analyzeSunObstruction,
  destinationPoint,
  evaluateSunObstruction,
  DEFAULT_SUN_OBSERVER_HEIGHT_METERS,
  DEFAULT_SUN_OBSTRUCTION_DISTANCE_METERS,
  type SunObstructionResult,
} from "../packages/processing/src/sun-obstruction";
import {
  greatCircleDistance,
  sampleGreatCircleProfile,
  type LngLat,
} from "../packages/processing/src/line-of-sight";
import {
  TerrainSourceError,
  type TerrainElevationProvider,
} from "../packages/processing/src/terrain-source";
import { sunPosition } from "../packages/processing/src/solar-position";
import {
  createSunObstructionOverlay,
  describeConfiguredTerrainSource,
  formatTerrainSourceProvenance,
  SUN_BLOCKED_COLOR,
  SUN_VISIBLE_COLOR,
  sunObstructionLayerCollection,
  sunObstructionOverlayCollection,
} from "../apps/geolibre-desktop/src/lib/sun-obstruction-layer";
import { DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS } from "../apps/geolibre-desktop/src/lib/quick-analysis-dem-settings";
import { TERRARIUM_TILE_URL } from "../packages/processing/src/terrain-viewshed";
import { i18n } from "./helpers/dom";

const ORIGIN: LngLat = { lng: 8.0, lat: 46.5 };
const DAYTIME_MS = Date.UTC(2026, 5, 21, 7, 0, 0); // Morning sun in Swiss Alps (~25 deg elevation, east)
const NIGHTTIME_MS = Date.UTC(2026, 5, 21, 0, 0, 0); // Midnight UTC in Swiss Alps (below horizon)
const TEST_SOURCE = {
  identifier: "terrarium",
  urlTemplate: "https://user:secret@tiles.example.com/{z}/{x}/{y}.png",
};

function makeRayProfile(
  origin: LngLat,
  azimuthDeg: number,
  distanceMeters: number,
  sampleCount: number,
  elevationAtDistance: (distanceMeters: number) => number,
) {
  const end = destinationPoint(origin, azimuthDeg, distanceMeters);
  return {
    end,
    profile: sampleGreatCircleProfile(origin, end, sampleCount, (lng, lat) =>
      elevationAtDistance(greatCircleDistance(origin, { lng, lat })),
    ),
  };
}

function makeConstantProvider(
  elevationAtTile: (z: number, x: number, y: number) => Float32Array | null,
  metadata = TEST_SOURCE,
): TerrainElevationProvider {
  return {
    tileSize: 256,
    maxZoom: 14,
    metadata,
    fetchTile: async (z, x, y) => {
      const values = elevationAtTile(z, x, y);
      return values ? { width: 256, height: 256, values } : null;
    },
  };
}

describe("destinationPoint", () => {
  it("computes accurate great-circle distance and cardinal directions", () => {
    const north = destinationPoint({ lng: 0, lat: 0 }, 0, 10_000);
    assert.ok(Math.abs(north.lng) < 1e-9);
    assert.ok(north.lat > 0);
    assert.ok(Math.abs(greatCircleDistance({ lng: 0, lat: 0 }, north) - 10_000) < 1e-3);

    const east = destinationPoint({ lng: 0, lat: 0 }, 90, 25_000);
    assert.ok(Math.abs(east.lat) < 1e-9);
    assert.ok(east.lng > 0);
    assert.ok(Math.abs(greatCircleDistance({ lng: 0, lat: 0 }, east) - 25_000) < 1e-3);
  });

  it("wraps longitudes cleanly across the antimeridian", () => {
    const eastAcross = destinationPoint({ lng: 179.95, lat: 0 }, 90, 20_000);
    assert.ok(eastAcross.lng < -179 && eastAcross.lng >= -180, `got lng=${eastAcross.lng}`);
  });

  it("returns the origin when distance is zero", () => {
    const same = destinationPoint(ORIGIN, 123, 0);
    assert.equal(same.lng, ORIGIN.lng);
    assert.equal(same.lat, ORIGIN.lat);
  });
});

describe("evaluateSunObstruction", () => {
  it("classifies the Sun as visible over flat terrain and records full provenance", () => {
    const sun = sunPosition(DAYTIME_MS, ORIGIN.lat, ORIGIN.lng);
    assert.ok(sun.elevation > 10, `expected daytime sun, got ${sun.elevation}`);
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 20_000, 201, () => 500);

    const result = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      observerHeightMeters: 1.7,
      terrainSource: TEST_SOURCE,
      samplingResolutionMeters: 12.5,
      samplingZoom: 13,
      rayEnd: end,
      curvature: true,
    });

    assert.equal(result.status, "visible");
    assert.equal(result.undeterminedReason, null);
    assert.equal(result.blockingPoint, null);
    assert.equal(result.firstBlockingPoint, null);
    assert.ok(result.horizonAngleDeg !== null && result.horizonAngleDeg < 0);
    assert.ok(result.clearanceDeg !== null && result.clearanceDeg > sun.elevation);
    assert.equal(result.observer.groundMeters, 500);
    assert.equal(result.observer.heightMeters, 1.7);
    assert.equal(result.observer.eyeMeters, 501.7);
    assert.equal(result.timestampMs, DAYTIME_MS);
    assert.equal(result.timestampIso, new Date(DAYTIME_MS).toISOString());
    assert.equal(result.sampling.resolutionMeters, 12.5);
    assert.equal(result.sampling.zoom, 13);
    assert.equal(result.sampling.validSampleCount, 200);
    assert.equal(result.sampling.missingSampleCount, 0);
    assert.deepEqual(result.terrainSource, TEST_SOURCE);
  });

  it("classifies the Sun as terrain-blocked when a ridge rises above solar elevation", () => {
    const sun = sunPosition(DAYTIME_MS, ORIGIN.lat, ORIGIN.lng);
    // Place a steep 2,000 m peak 2,000 m away -> ~45 deg elevation angle (> morning sun)
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 10_000, 201, (d) =>
      Math.abs(d - 2_000) <= 50 ? 2_500 : 500,
    );

    const result = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      observerHeightMeters: 0,
      terrainSource: TEST_SOURCE,
      samplingResolutionMeters: 10,
      samplingZoom: 14,
      rayEnd: end,
      curvature: false,
    });

    assert.equal(result.status, "terrain-blocked");
    assert.equal(result.undeterminedReason, null);
    assert.ok(result.horizonAngleDeg !== null);
    assert.ok(
      Math.abs(result.horizonAngleDeg - 45) < 1.5,
      `expected ~45 deg horizon, got ${result.horizonAngleDeg}`,
    );
    assert.ok(result.clearanceDeg !== null && result.clearanceDeg < 0);
    assert.ok(result.blockingPoint !== null);
    assert.ok(Math.abs(result.blockingPoint.distanceMeters - 2_000) <= 60);
    assert.equal(result.blockingPoint.elevationMeters, 2_500);
  });

  it("distinguishes firstBlockingPoint from the highest horizon crest in double-ridge terrain", () => {
    const sun = {
      azimuth: 90,
      elevation: 10,
      geometricElevation: 10,
      declination: 0,
      equationOfTime: 0,
    };
    // Ridge A at 1,000 m: +250 m (~14 deg, blocks 10 deg sun)
    // Ridge B at 4,000 m: +2,000 m (~26.6 deg, defines true horizon angle)
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 5_000, 101, (d) => {
      if (Math.abs(d - 1_000) <= 25) return 250;
      if (Math.abs(d - 4_000) <= 25) return 2_000;
      return 0;
    });

    const result = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      observerHeightMeters: 0,
      terrainSource: TEST_SOURCE,
      rayEnd: end,
      curvature: false,
    });

    assert.equal(result.status, "terrain-blocked");
    assert.ok(result.firstBlockingPoint);
    assert.ok(result.blockingPoint);
    assert.ok(Math.abs(result.firstBlockingPoint.distanceMeters - 1_000) <= 50);
    assert.ok(Math.abs(result.blockingPoint.distanceMeters - 4_000) <= 50);
    assert.ok(result.blockingPoint.elevationAngleDeg > result.firstBlockingPoint.elevationAngleDeg);
  });

  it("applies Earth curvature and refraction when enabled", () => {
    const sun = {
      azimuth: 90,
      elevation: 0.5,
      geometricElevation: 0.5,
      declination: 0,
      equationOfTime: 0,
    };
    // At 30 km, flat rise of 280 m is atan2(280, 30000) = 0.535 deg (> 0.5 deg sun).
    // With curvature + refraction (k = 0.13), drop is ~61.4 m -> apparent rise ~218.6 m -> 0.417 deg (< 0.5 deg).
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 30_000, 301, (d) =>
      d >= 29_900 ? 280 : 0,
    );

    const flat = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      observerHeightMeters: 0,
      terrainSource: TEST_SOURCE,
      rayEnd: end,
      curvature: false,
    });
    const curved = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      observerHeightMeters: 0,
      terrainSource: TEST_SOURCE,
      rayEnd: end,
      curvature: true,
    });

    assert.equal(flat.status, "terrain-blocked");
    assert.equal(curved.status, "visible");
    assert.ok(curved.horizonAngleDeg! < flat.horizonAngleDeg!);
  });

  it("reports terrain-blocked even if distant samples past the blocking ridge are missing", () => {
    const sun = {
      azimuth: 90,
      elevation: 15,
      geometricElevation: 15,
      declination: 0,
      equationOfTime: 0,
    };
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 10_000, 101, (d) => {
      if (d > 5_000) return Number.NaN;
      if (Math.abs(d - 2_000) <= 100) return 1_200; // ~31 deg
      return 0;
    });

    const result = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      observerHeightMeters: 0,
      terrainSource: TEST_SOURCE,
      rayEnd: end,
      curvature: false,
    });

    assert.equal(result.status, "terrain-blocked");
    assert.ok(result.sampling.missingSampleCount > 0);
  });

  it("reports undetermined when no ridge blocks the Sun and ray elevation data is incomplete", () => {
    const sun = {
      azimuth: 90,
      elevation: 15,
      geometricElevation: 15,
      declination: 0,
      equationOfTime: 0,
    };
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 10_000, 101, (d) =>
      d > 5_000 ? Number.NaN : 100,
    );

    const result = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      observerHeightMeters: DEFAULT_SUN_OBSERVER_HEIGHT_METERS,
      terrainSource: TEST_SOURCE,
      rayEnd: end,
    });

    assert.equal(result.status, "undetermined");
    assert.equal(result.undeterminedReason, "incomplete-ray-elevation");
    assert.equal(result.clearanceDeg, null);
    assert.ok(result.sampling.missingSampleCount > 0);
  });

  it("reports undetermined when observer elevation or all ray elevations are missing", () => {
    const sun = {
      azimuth: 90,
      elevation: 20,
      geometricElevation: 20,
      declination: 0,
      equationOfTime: 0,
    };
    const { profile: missingObs } = makeRayProfile(ORIGIN, sun.azimuth, 5_000, 51, (d) =>
      d === 0 ? Number.NaN : 100,
    );
    const r1 = evaluateSunObstruction({
      observer: ORIGIN,
      profile: missingObs,
      timestampMs: DAYTIME_MS,
      sun,
      terrainSource: TEST_SOURCE,
    });
    assert.equal(r1.status, "undetermined");
    assert.equal(r1.undeterminedReason, "missing-observer-elevation");
    assert.equal(r1.observer.groundMeters, null);

    const { profile: missingRay } = makeRayProfile(ORIGIN, sun.azimuth, 5_000, 51, (d) =>
      d === 0 ? 100 : Number.NaN,
    );
    const r2 = evaluateSunObstruction({
      observer: ORIGIN,
      profile: missingRay,
      timestampMs: DAYTIME_MS,
      sun,
      terrainSource: TEST_SOURCE,
    });
    assert.equal(r2.status, "undetermined");
    assert.equal(r2.undeterminedReason, "missing-ray-elevation");
    assert.equal(r2.observer.groundMeters, 100);
  });

  it("reports below-horizon when the Sun is at or below 0 degrees elevation", () => {
    const result = evaluateSunObstruction({
      observer: ORIGIN,
      profile: [],
      timestampMs: NIGHTTIME_MS,
      terrainSource: TEST_SOURCE,
    });
    assert.equal(result.status, "below-horizon");
    assert.equal(result.undeterminedReason, null);
    assert.ok(result.sun.elevation <= 0);
    assert.equal(result.clearanceDeg, null);
    assert.equal(result.blockingPoint, null);
  });
});

describe("analyzeSunObstruction", () => {
  it("evaluates visible terrain using a TerrainElevationProvider and records zoom and resolution", async () => {
    let fetchedTiles = 0;
    const provider = makeConstantProvider(() => {
      fetchedTiles += 1;
      return new Float32Array(256 * 256).fill(420);
    });

    const result = await analyzeSunObstruction({
      observer: ORIGIN,
      date: new Date(DAYTIME_MS),
      terrainSource: provider,
      maxDistanceMeters: 10_000,
    });

    assert.ok(result);
    assert.equal(result.status, "visible");
    assert.ok(fetchedTiles > 0);
    assert.equal(result.observer.groundMeters, 420);
    assert.ok(result.sampling.zoom !== null && result.sampling.zoom > 0);
    assert.ok(result.sampling.resolutionMeters !== null && result.sampling.resolutionMeters > 0);
    assert.deepEqual(result.terrainSource, TEST_SOURCE);
  });

  it("detects terrain obstruction when distant tiles along the solar azimuth rise sharply", async () => {
    let observerTileKey: string | null = null;
    const provider = makeConstantProvider((_z, x, y) => {
      const key = `${x}/${y}`;
      if (observerTileKey === null) {
        observerTileKey = key;
      }
      // First fetched tile stays low; neighbouring tiles form a high alpine massif.
      return new Float32Array(256 * 256).fill(key === observerTileKey ? 500 : 5_000);
    });

    // Make the tile right at the observer low (500 m) and tiles east of it very tall (5,000 m).
    const sun = sunPosition(DAYTIME_MS, ORIGIN.lat, ORIGIN.lng);
    assert.ok(sun.azimuth > 45 && sun.azimuth < 135, `expected eastern sun, got ${sun.azimuth}`);
    const originXAtZoom = (z: number) => Math.floor(((ORIGIN.lng + 180) / 360) * Math.pow(2, z));
    const mountainProvider = makeConstantProvider((z, x) => {
      const obsX = originXAtZoom(z);
      return new Float32Array(256 * 256).fill(x > obsX ? 6_000 : 500);
    });

    const result = await analyzeSunObstruction({
      observer: ORIGIN,
      date: DAYTIME_MS,
      terrainSource: mountainProvider,
      maxDistanceMeters: 10_000,
    });

    assert.ok(result);
    assert.equal(result.status, "terrain-blocked");
    assert.ok(result.blockingPoint !== null);
    assert.ok(result.blockingPoint.elevationMeters > 4_000);
    assert.ok(result.horizonAngleDeg !== null && result.horizonAngleDeg > result.sun.elevation);
    void provider;
  });

  it("short-circuits at night without fetching tiles", async () => {
    let fetchCalls = 0;
    const provider = makeConstantProvider(() => {
      fetchCalls += 1;
      return new Float32Array(256 * 256).fill(100);
    });

    const result = await analyzeSunObstruction({
      observer: ORIGIN,
      date: NIGHTTIME_MS,
      terrainSource: provider,
    });

    assert.ok(result);
    assert.equal(result.status, "below-horizon");
    assert.equal(fetchCalls, 0);
    assert.equal(result.sampling.resolutionMeters, null);
    assert.equal(result.sampling.zoom, null);
    assert.equal(result.sampling.distanceMeters, DEFAULT_SUN_OBSTRUCTION_DISTANCE_METERS);
  });

  it("returns undetermined when the terrain provider has no tiles available", async () => {
    const emptyProvider = makeConstantProvider(() => null);
    const result = await analyzeSunObstruction({
      observer: ORIGIN,
      date: DAYTIME_MS,
      terrainSource: emptyProvider,
      maxDistanceMeters: 5_000,
    });

    assert.ok(result);
    assert.equal(result.status, "undetermined");
    assert.equal(result.undeterminedReason, "no-terrain-data");
    assert.ok(result.sampling.resolutionMeters !== null);
    assert.ok(result.sampling.zoom !== null);
  });

  it("returns undetermined (out-of-bounds) above 85 degrees latitude without fetching tiles", async () => {
    let fetchCalls = 0;
    const provider = makeConstantProvider(() => {
      fetchCalls += 1;
      return new Float32Array(256 * 256).fill(0);
    });
    // June solstice at 88 deg N: Sun is ~23.4 deg above horizon all day.
    const result = await analyzeSunObstruction({
      observer: { lng: 0, lat: 88 },
      date: DAYTIME_MS,
      terrainSource: provider,
    });

    assert.ok(result);
    assert.equal(result.status, "undetermined");
    assert.equal(result.undeterminedReason, "out-of-bounds");
    assert.equal(fetchCalls, 0);
  });

  it("propagates fatal TerrainSourceError from the elevation provider", async () => {
    const failingProvider: TerrainElevationProvider = {
      tileSize: 256,
      maxZoom: 14,
      metadata: TEST_SOURCE,
      fetchTile: async () => {
        throw new TerrainSourceError("tile-auth-rejected", "HTTP 401", { status: 401 });
      },
    };

    await assert.rejects(
      () =>
        analyzeSunObstruction({
          observer: ORIGIN,
          date: DAYTIME_MS,
          terrainSource: failingProvider,
          maxDistanceMeters: 5_000,
        }),
      (error: unknown) =>
        error instanceof TerrainSourceError && error.code === "tile-auth-rejected",
    );
  });

  it("returns null immediately when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await analyzeSunObstruction({
      observer: ORIGIN,
      date: DAYTIME_MS,
      signal: controller.signal,
    });
    assert.equal(result, null);
  });
});

describe("sun-obstruction-layer helpers and MapLibre overlay", () => {
  function sampleBlockedResult(): SunObstructionResult {
    const sun = sunPosition(DAYTIME_MS, ORIGIN.lat, ORIGIN.lng);
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 10_000, 101, (d) =>
      Math.abs(d - 2_000) <= 100 ? 2_500 : 500,
    );
    return evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      terrainSource: TEST_SOURCE,
      samplingResolutionMeters: 15.2,
      samplingZoom: 13,
      rayEnd: end,
      curvature: true,
    });
  }

  it("builds overlay features for blocked, visible, undetermined, and below-horizon results", () => {
    const blocked = sampleBlockedResult();
    const blockedOverlay = sunObstructionOverlayCollection({ observer: ORIGIN, result: blocked });
    assert.equal(blockedOverlay.features.length, 4); // 2 ray segments + obstruction + observer
    assert.equal(blockedOverlay.features.filter((f) => f.geometry.type === "LineString").length, 2);

    const sun = sunPosition(DAYTIME_MS, ORIGIN.lat, ORIGIN.lng);
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 5_000, 51, () => 100);
    const visible = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      terrainSource: TEST_SOURCE,
      rayEnd: end,
    });
    const visibleOverlay = sunObstructionOverlayCollection({ observer: ORIGIN, result: visible });
    assert.equal(visibleOverlay.features.length, 2); // 1 ray + observer

    const below = evaluateSunObstruction({
      observer: ORIGIN,
      profile: [],
      timestampMs: NIGHTTIME_MS,
      terrainSource: TEST_SOURCE,
    });
    const belowOverlay = sunObstructionOverlayCollection({ observer: ORIGIN, result: below });
    assert.equal(belowOverlay.features.length, 1); // observer only
  });

  it("builds a self-describing GeoJSON layer with redacted credentials and simplestyle", () => {
    const blocked = sampleBlockedResult();
    const collection = sunObstructionLayerCollection(blocked, "Terrarium elevation tiles");
    assert.equal(collection.features.length, 3); // solar_ray + observer + obstruction
    assert.equal(hasSimpleStyleProperties(collection), true);

    const ray = collection.features.find((f) => f.properties?.kind === "solar_ray");
    const obs = collection.features.find((f) => f.properties?.kind === "observer");
    const ridge = collection.features.find((f) => f.properties?.kind === "obstruction");
    assert.ok(ray && obs && ridge);
    assert.equal(ray.properties?.stroke, SUN_BLOCKED_COLOR);
    assert.equal(obs.properties?.status, "terrain-blocked");
    assert.equal(obs.properties?.analysis_time_iso, new Date(DAYTIME_MS).toISOString());
    assert.equal(obs.properties?.terrain_source, "terrarium");
    assert.equal(obs.properties?.terrain_source_label, "Terrarium elevation tiles");
    assert.equal(obs.properties?.sampling_resolution_m, 15.2);
    assert.equal(obs.properties?.sampling_zoom, 13);
    assert.ok(!String(obs.properties?.terrain_source_url).includes("secret"));
    assert.ok(typeof ridge.properties?.from_observer_m === "number");
    assert.ok(typeof ridge.properties?.elevation_angle_deg === "number");

    const sun = sunPosition(DAYTIME_MS, ORIGIN.lat, ORIGIN.lng);
    const { profile, end } = makeRayProfile(ORIGIN, sun.azimuth, 5_000, 51, () => 100);
    const visible = evaluateSunObstruction({
      observer: ORIGIN,
      profile,
      timestampMs: DAYTIME_MS,
      sun,
      terrainSource: TEST_SOURCE,
      rayEnd: end,
    });
    const visibleCollection = sunObstructionLayerCollection(visible);
    const visibleRay = visibleCollection.features.find((f) => f.properties?.kind === "solar_ray");
    assert.equal(visibleRay?.properties?.stroke, SUN_VISIBLE_COLOR);
  });

  it("describes configured DEM sources and redacts credentials in provenance formatting", () => {
    const def = describeConfiguredTerrainSource({ settings: DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS });
    assert.equal(def.identifier, "terrarium");
    assert.equal(def.urlTemplate, TERRARIUM_TILE_URL);

    const defFormatted = formatTerrainSourceProvenance(def, i18n.t);
    assert.equal(defFormatted.label, i18n.t("toolbar.sun.obstruction.source.defaultTerrarium"));

    const custom3d = describeConfiguredTerrainSource({
      settings: { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS, mode: "terrain3d" },
      projectTerrainSource: "https://cdn.example.com/dem.tif",
    });
    assert.equal(custom3d.identifier, "terrain3d");
    assert.equal(
      formatTerrainSourceProvenance(custom3d, i18n.t).label,
      i18n.t("toolbar.sun.obstruction.source.terrain3d"),
    );

    const layerDesc = describeConfiguredTerrainSource({
      settings: { ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS, mode: "layer", layerId: "dem-1" },
      layers: [{ id: "dem-1", name: "Alps DEM", type: "cog" } as never],
    });
    assert.equal(layerDesc.identifier, "layer-cog");
    assert.equal(
      formatTerrainSourceProvenance(layerDesc, i18n.t).label,
      i18n.t("toolbar.sun.obstruction.source.layer"),
    );

    const cogDesc = describeConfiguredTerrainSource({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "cog",
        cogUrl: "https://a.com/d.tif",
      },
    });
    assert.equal(cogDesc.identifier, "cog");
    assert.equal(
      formatTerrainSourceProvenance(cogDesc, i18n.t).label,
      i18n.t("toolbar.sun.obstruction.source.cog"),
    );

    const wmtsDesc = describeConfiguredTerrainSource({
      settings: {
        ...DEFAULT_QUICK_ANALYSIS_DEM_SETTINGS,
        mode: "wmts",
        wmtsUrlTemplate: "https://wmts.example.com/{TileMatrix}/{TileCol}/{TileRow}",
      },
    });
    assert.equal(wmtsDesc.identifier, "wmts");
    assert.equal(
      formatTerrainSourceProvenance(wmtsDesc, i18n.t).label,
      i18n.t("toolbar.sun.obstruction.source.wmts"),
    );

    const secretFormatted = formatTerrainSourceProvenance(
      {
        identifier: "mapbox",
        urlTemplate: "https://api.example.com/{z}/{x}/{y}?access_token=tok123",
      },
      i18n.t,
    );
    assert.equal(secretFormatted.label, i18n.t("toolbar.sun.obstruction.source.mapbox"));
    assert.ok(secretFormatted.detail && !secretFormatted.detail.includes("tok123"));

    assert.equal(
      formatTerrainSourceProvenance({ identifier: "geotiff", urlTemplate: "" }, i18n.t).label,
      i18n.t("toolbar.sun.obstruction.source.geotiff"),
    );
    assert.equal(
      formatTerrainSourceProvenance(
        { identifier: "terrarium", urlTemplate: "https://custom.example.com/{z}/{x}/{y}.png" },
        i18n.t,
      ).label,
      i18n.t("toolbar.sun.obstruction.source.terrarium"),
    );
  });

  it("manages transient MapLibre overlay lifecycle and re-applies after style swaps", () => {
    const sources = new Map<string, { data: unknown; setData: (next: unknown) => void }>();
    const layers = new Map<string, Record<string, unknown>>();
    const listeners = new Map<string, Set<() => void>>();
    const mapStub = {
      isStyleLoaded: () => true,
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: { data: unknown }) => {
        const entry = {
          data: spec.data,
          setData(next: unknown) {
            entry.data = next;
          },
        };
        sources.set(id, entry);
      },
      removeSource: (id: string) => {
        sources.delete(id);
      },
      getLayer: (id: string) => layers.get(id),
      addLayer: (layer: { id: string; metadata?: Record<string, unknown> }) => {
        layers.set(layer.id, layer);
      },
      removeLayer: (id: string) => {
        layers.delete(id);
      },
      on: (event: string, fn: () => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      off: (event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn);
      },
    };

    const overlay = createSunObstructionOverlay(mapStub as never);
    const blocked = sampleBlockedResult();
    overlay.setData(sunObstructionOverlayCollection({ observer: ORIGIN, result: blocked }));

    assert.equal(sources.size, 1);
    assert.equal(layers.size, 6);
    for (const layer of layers.values()) {
      assert.deepEqual(layer.metadata, { "geolibre:internal": true });
    }

    // Simulate basemap style switch wiping sources and layers.
    sources.clear();
    layers.clear();
    for (const fn of listeners.get("styledata") ?? []) fn();
    assert.equal(sources.size, 1);
    assert.equal(layers.size, 6);

    // Clean removal on close.
    overlay.remove();
    assert.equal(sources.size, 0);
    assert.equal(layers.size, 0);
    assert.equal(listeners.get("styledata")?.size ?? 0, 0);
  });
});
