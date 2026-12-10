import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  StaticRTree,
  UnitSphereKdTree,
  readRasterData,
  runRasterToolClientAsync,
  runRasterToolFromBytesInBackground,
  runRasterToolStripStreamed,
  supportsStripStreamedRaster,
  writeRasterBands,
  type RasterData,
} from "@geolibre/processing";
import {
  buildNeighbors,
  meanNearestNeighborDistance,
} from "../packages/processing/src/statistics-tools";
import { geodesicDistance } from "@geolibre/core/geodesic";
import { getActiveEllipsoid } from "@geolibre/core/worker-safe";

describe("StaticRTree and UnitSphereKdTree", () => {
  it("StaticRTree matches brute-force inclusive bbox queries across edge-touching and nested boxes", () => {
    const boxes: Array<[number, number, number, number]> = [];
    // Deterministic pseudo-random boxes across 2D space.
    let seed = 1234567;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < 600; i += 1) {
      const x = nextRand() * 100 - 50;
      const y = nextRand() * 100 - 50;
      const w = nextRand() * 8;
      const h = nextRand() * 8;
      boxes.push([x, y, x + w, y + h]);
    }
    // Add exact shared-edge and shared-corner boxes.
    boxes.push([0, 0, 10, 10]);
    boxes.push([10, 0, 20, 10]);
    boxes.push([10, 10, 20, 20]);

    const tree = new StaticRTree(boxes.length, 8);
    boxes.forEach((b, idx) => tree.add(b[0], b[1], b[2], b[3], idx));
    tree.finish();

    const queries: Array<[number, number, number, number]> = [
      [0, 0, 10, 10],
      [-5, -5, 5, 5],
      [10, 10, 10, 10],
      [-100, -100, -90, -90],
      [12.5, -20, 25, 15],
    ];
    for (const q of queries) {
      const expected: number[] = [];
      for (let i = 0; i < boxes.length; i += 1) {
        const b = boxes[i];
        if (q[0] <= b[2] && q[2] >= b[0] && q[1] <= b[3] && q[3] >= b[1]) {
          expected.push(i);
        }
      }
      const actual = tree.search(q[0], q[1], q[2], q[3], true);
      assert.deepEqual(actual, expected);
    }
  });

  it("UnitSphereKdTree preserves exact ellipsoidal distances, antimeridian wrap, poles, and deterministic ties", () => {
    const coords: [number, number][] = [
      // Antimeridian pair (~22 km apart across +/-180)
      [179.9, 0],
      [-179.9, 0],
      // Coincident points for tie-breaking determinism
      [10, 45],
      [10, 45],
      [10, 45],
      // Symmetric equidistant points around (0, 0)
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      // Near poles
      [0, 89.5],
      [180, 89.5],
      [90, -89.5],
    ];

    const ellipsoid = getActiveEllipsoid();
    const bruteKnn = (k: number): number[][] =>
      coords.map((p, i) =>
        coords
          .map((q, j) => ({ j, d: geodesicDistance(p, q, ellipsoid) }))
          .filter((e) => e.j !== i)
          .sort((a, b) => a.d - b.d || a.j - b.j)
          .slice(0, k)
          .map((e) => e.j),
      );
    const bruteDist = (km: number): number[][] =>
      coords.map((p, i) =>
        coords
          .map((q, j) => ({ j, d: geodesicDistance(p, q, ellipsoid) }))
          .filter((e) => e.j !== i && e.d <= km * 1000)
          .map((e) => e.j),
      );
    const bruteMnn = (): number => {
      let sum = 0;
      for (let i = 0; i < coords.length; i += 1) {
        let best = Infinity;
        for (let j = 0; j < coords.length; j += 1) {
          if (i === j) continue;
          const d = geodesicDistance(coords[i], coords[j], ellipsoid);
          if (d < best) best = d;
        }
        sum += best;
      }
      return sum / coords.length;
    };

    for (const k of [1, 2, 4, 8]) {
      assert.deepEqual(buildNeighbors(coords, "knn", k, 0), bruteKnn(k));
    }
    for (const km of [0, 50, 150, 500]) {
      assert.deepEqual(buildNeighbors(coords, "distance", 0, km), bruteDist(km));
    }
    assert.equal(meanNearestNeighborDistance(coords), bruteMnn());

    // Direct KD-tree sanity on empty/singleton
    const emptyTree = new UnitSphereKdTree([]);
    assert.equal(emptyTree.kthNearestChordSq(0, 1), Infinity);
    assert.deepEqual(emptyTree.withinChordSq(0, 1), []);
  });
});

describe("strip-streamed browser raster processing", () => {
  function makeSyntheticMultiBandGeoTiff(
    width: number,
    height: number,
    bandCount: number,
  ): ArrayBuffer {
    const bands: Float32Array[] = [];
    for (let b = 0; b < bandCount; b += 1) {
      const arr = new Float32Array(width * height);
      for (let r = 0; r < height; r += 1) {
        for (let c = 0; c < width; c += 1) {
          // Include a NoData pixel inside the interior to verify NoData propagation across strips.
          if (r === 5 && c === 4) {
            arr[r * width + c] = -9999;
          } else {
            arr[r * width + c] = (b + 1) * 100 + r * 3.5 + c * 1.25 + ((r * c) % 7);
          }
        }
      }
      bands.push(arr);
    }
    const raster: RasterData = {
      bands,
      width,
      height,
      originX: -120.5,
      originY: 38.5,
      resX: 0.001,
      resY: 0.001,
      nodata: -9999,
      geoKeys: {
        GTModelTypeGeoKey: 2,
        GeographicTypeGeoKey: 4326,
      },
    };
    return writeRasterBands(raster);
  }

  function assertFloatArraysBitEqual(
    actual: Float32Array,
    expected: Float32Array,
    label: string,
  ): void {
    assert.equal(actual.length, expected.length, `${label}: length mismatch`);
    for (let i = 0; i < actual.length; i += 1) {
      if (Number.isNaN(expected[i])) {
        assert.ok(Number.isNaN(actual[i]), `${label}[${i}]: expected NaN, got ${actual[i]}`);
      } else {
        assert.equal(
          actual[i],
          expected[i],
          `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`,
        );
      }
    }
  }

  it("matches full-raster results bit-for-bit across strip boundaries and halos for all streamable tools", async () => {
    const tiffBytes = makeSyntheticMultiBandGeoTiff(15, 17, 6);
    const fullRaster = await readRasterData(tiffBytes);

    const cases: Array<{ toolId: string; params: Record<string, unknown> }> = [
      {
        toolId: "spectral-index",
        params: { index: "ndvi", sensor: "custom", red: 4, nir: 5 },
      },
      {
        toolId: "raster-calc",
        params: { expression: "(A6 - A2) / (A6 + A2 + 1)" },
      },
      {
        toolId: "reclassify",
        params: { band: 2, table: "0:220:1\n220:500:2", unmatched: "nodata" },
      },
      {
        toolId: "sar-db",
        params: { band: 1, mode: "linear_to_db" },
      },
      {
        toolId: "hillshade",
        params: { azimuth: 315, altitude: 45, z_factor: 1 },
      },
      {
        toolId: "slope",
        params: { units: "degrees", z_factor: 1 },
      },
      {
        toolId: "aspect",
        params: {},
      },
      {
        toolId: "focal",
        params: { band: 3, statistic: "mean", size: 5 },
      },
    ];

    for (const { toolId, params } of cases) {
      assert.equal(supportsStripStreamedRaster(toolId), true);
      const fullRes = await runRasterToolClientAsync(toolId, { raster: fullRaster }, params);
      assert.equal(fullRes.kind, "raster");

      const progressSteps: number[] = [];
      const streamedRes = await runRasterToolStripStreamed(toolId, tiffBytes, params, {
        stripRows: 4,
        onProgress: (p) => {
          assert.equal(p.stage, "strips");
          progressSteps.push(p.done);
        },
      });
      assert.equal(streamedRes.kind, "raster");
      assert.deepEqual(progressSteps, [4, 8, 12, 16, 17], `${toolId}: strip progress`);
      assert.equal(streamedRes.raster.nodata, fullRes.raster.nodata, `${toolId}: nodata`);
      assertFloatArraysBitEqual(streamedRes.raster.bands[0], fullRes.raster.bands[0], toolId);
    }

    // Background runner helper streams raw bytes cleanly via inline fallback.
    const bgRes = await runRasterToolFromBytesInBackground(
      "spectral-index",
      tiffBytes,
      { index: "ndvi", sensor: "custom", red: 4, nir: 5 },
      { stripRows: 5 },
    );
    assert.equal(bgRes.kind, "raster");
    const directRes = await runRasterToolClientAsync(
      "spectral-index",
      { raster: fullRaster },
      { index: "ndvi", sensor: "custom", red: 4, nir: 5 },
    );
    assert.equal(directRes.kind, "raster");
    assertFloatArraysBitEqual(bgRes.raster.bands[0], directRes.raster.bands[0], "bg-streamed");
  });

  it("supports cancellation between strips via AbortSignal", async () => {
    const tiffBytes = makeSyntheticMultiBandGeoTiff(10, 20, 2);
    const controller = new AbortController();
    await assert.rejects(
      runRasterToolStripStreamed(
        "hillshade",
        tiffBytes,
        {},
        {
          stripRows: 4,
          signal: controller.signal,
          onProgress: (p) => {
            if (p.done >= 4) controller.abort();
          },
        },
      ),
      (err: Error) => err.name === "AbortError",
    );
  });
});
