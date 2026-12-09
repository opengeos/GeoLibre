import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Feature, FeatureCollection } from "geojson";
import { globalMoransITool } from "../packages/processing/src/statistics-tools";
import { resolveCrsDefinition } from "../packages/processing/src/crs-proj4";
import {
  reclassify,
  rasterCalc,
  clipByExtent,
  type RasterData,
} from "../packages/processing/src/raster-client";
import { projectedAreaScale } from "../packages/processing/src/raster-volume";
import { geoKeysForEpsg } from "../packages/processing/src/raster-geo";
import { resolveEpsgProjection } from "../packages/map/src/epsg-proj4";
import {
  IDENTIFY_ALL_LAYERS_ID,
  clearHistory,
  useAppStore,
  undo,
  redo,
  createEmptyProject,
} from "../packages/core/src/index";

function southUpRaster(): RasterData {
  // 2x2 south-up raster (flipY = true): row 0 is south (y = 0..10), row 1 is north (y = 10..20).
  // originY = 0 (southern edge), resY = 10, flipY = true.
  // Row 0 (south): [10, 20], Row 1 (north): [30, 40].
  return {
    width: 2,
    height: 2,
    bands: [new Float32Array([10, 20, 30, 40])],
    originX: 0,
    originY: 0,
    resX: 10,
    resY: 10,
    flipX: false,
    flipY: true,
    nodata: null,
    geoKeys: { ProjectedCSTypeGeoKey: 3857 },
  };
}

describe("Processing, CRS, and Store correctness regressions", () => {
  it("globalMoransITool skips null, empty-string, and boolean values instead of coercing them to 0", async () => {
    const makePt = (lon: number, lat: number, val: unknown): Feature => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [lon, lat] },
      properties: { v: val },
    });
    const clean: FeatureCollection = {
      type: "FeatureCollection",
      features: [makePt(0, 0, 10), makePt(0.01, 0, 11), makePt(1, 0, 100), makePt(1.01, 0, 101)],
    };
    const withMissing: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        ...clean.features,
        makePt(0.5, 0.5, null),
        makePt(0.6, 0.5, ""),
        makePt(0.7, 0.5, "   "),
        makePt(0.8, 0.5, false),
      ],
    };
    const runMoran = (fc: FeatureCollection): string => {
      const logs: string[] = [];
      globalMoransITool.run({
        layers: [
          {
            id: "pts",
            name: "Points",
            type: "geojson",
            visible: true,
            opacity: 1,
            source: { type: "geojson" },
            style: {},
            metadata: {},
            geojson: fc,
          },
        ],
        parameters: { layer: "pts", field: "v", weightsType: "knn", k: 1, permutations: 99 },
        log: (msg: string) => logs.push(msg),
        addLayer: () => {},
      } as never);
      return logs.join("\n");
    };
    const rClean = runMoran(clean);
    const rWithMissing = runMoran(withMissing);
    assert.ok(rClean.includes("(n=4)"), `unexpected log: ${rClean}`);
    assert.ok(rWithMissing.includes("(n=4)"), `unexpected log: ${rWithMissing}`);
    assert.equal(
      rWithMissing.split("\n").slice(0, 3).join("\n"),
      rClean.split("\n").slice(0, 3).join("\n"),
    );
  });

  it("raster-client tools normalize south-up (flipY) rasters to north-up and guard Float32 overflow", () => {
    const input = southUpRaster();
    const recl = reclassify(input, { table: "0:100:1", unmatched: "original" });
    assert.equal(recl.flipY, false);
    assert.equal(recl.originY, 20);

    // Clipping the northern half (y in [10, 20]) must succeed and contain [30, 40].
    const clipped = clipByExtent(input, { minx: 0, miny: 10, maxx: 20, maxy: 20 });
    assert.equal(clipped.height, 1);
    assert.deepEqual(Array.from(clipped.bands[0]), [30, 40]);

    // Float64 values exceeding Float32 max must become nodata rather than Infinity.
    const big = rasterCalc(input, { expression: "exp(100)" });
    assert.ok(Number.isFinite(big.bands[0][0]), "Float32 overflow must become finite nodata");
  });

  it("projectedAreaScale catches inverse projection errors and counts failedNodes", () => {
    const raster: RasterData = {
      width: 2,
      height: 2,
      bands: [new Float32Array([1, 2, 3, 4])],
      originX: 0,
      originY: 20,
      resX: 10,
      resY: 10,
      flipX: false,
      flipY: false,
      nodata: null,
      geoKeys: { ProjectedCSTypeGeoKey: 3857 },
    };
    const { scaleAt, failedNodes } = projectedAreaScale(
      raster,
      () => {
        throw new Error("out of projection domain");
      },
      1,
    );
    assert.ok(failedNodes > 0);
    assert.equal(scaleAt(0, 0), 1);
  });

  it("CRS resolvers accept valid codes > 32767 and reject GeoTIFF user-defined sentinel 32767", async () => {
    const mollweide = await resolveCrsDefinition("EPSG:54009");
    assert.ok(mollweide, "EPSG:54009 should resolve");
    const privateUse = await resolveEpsgProjection(40000);
    assert.equal(privateUse, null, "unmapped private-use code 40000 must return null");
    const sentinel = await resolveEpsgProjection(32767);
    assert.equal(sentinel, null, "sentinel 32767 must not resolve to WGS84");
    assert.equal(geoKeysForEpsg(102100, false).ProjectedCSTypeGeoKey, 3857);
    assert.equal(geoKeysForEpsg(900913, false).ProjectedCSTypeGeoKey, 3857);
    assert.throws(
      () => geoKeysForEpsg(102001, false),
      /cannot be stored as a standard GeoTIFF GeoKey/i,
      "GeoTIFF GeoKeys must reject codes above 65535 instead of truncating",
    );
    assert.throws(
      () => geoKeysForEpsg(54009, false),
      /cannot be stored as a standard GeoTIFF GeoKey/i,
      "GeoTIFF GeoKeys must align with COG conversion and reject private-use range 32767..65535",
    );
    assert.throws(
      () => geoKeysForEpsg(32767, false),
      /cannot be stored as a standard GeoTIFF GeoKey/i,
    );

    // LRU eviction bounds epsgCache retention across many distinct unknown codes.
    const first = resolveEpsgProjection(990_000);
    assert.equal(await first, null);
    for (let code = 990_001; code <= 990_135; code += 1) {
      await resolveEpsgProjection(code);
    }
    const refetched = resolveEpsgProjection(990_000);
    assert.notEqual(refetched, first, "oldest EPSG cache entry should be evicted past cap");
    assert.equal(await refetched, null);
  });

  it("store tracks layer group parentId in undo history and resets attributeFilter on loadProject", () => {
    const store = useAppStore.getState();
    store.newProject();
    const g1 = store.addLayerGroup("Parent");
    const g2 = store.addLayerGroup("Child");
    clearHistory();
    store.moveLayerGroupToGroup(g2, g1);
    assert.equal(useAppStore.getState().layerGroups.find((g) => g.id === g2)?.parentId, g1);
    undo();
    const childAfterUndo = useAppStore.getState().layerGroups.find((g) => g.id === g2);
    assert.ok(childAfterUndo, "undo must keep child layer group g2");
    assert.equal(
      childAfterUndo.parentId ?? null,
      null,
      "undo must revert moveLayerGroupToGroup parentId change",
    );

    useAppStore.getState().setAttributeFilter("name = 'old'");
    useAppStore.getState().loadProject(createEmptyProject());
    assert.equal(useAppStore.getState().attributeFilter, "");
  });

  it("preserves all-layers Identify sentinel across undo and redo", () => {
    const store = useAppStore.getState();
    store.newProject();
    store.setIdentifyLayer(IDENTIFY_ALL_LAYERS_ID);
    const g1 = store.addLayerGroup("Group A");
    assert.equal(useAppStore.getState().identifyLayerId, IDENTIFY_ALL_LAYERS_ID);
    undo();
    assert.equal(
      useAppStore.getState().identifyLayerId,
      IDENTIFY_ALL_LAYERS_ID,
      "undo must preserve IDENTIFY_ALL_LAYERS_ID",
    );
    redo();
    assert.equal(
      useAppStore.getState().identifyLayerId,
      IDENTIFY_ALL_LAYERS_ID,
      "redo must preserve IDENTIFY_ALL_LAYERS_ID",
    );
    assert.ok(useAppStore.getState().layerGroups.some((g) => g.id === g1));
  });
});
