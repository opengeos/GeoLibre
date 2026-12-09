import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Feature, FeatureCollection, Geometry, Polygon, MultiPolygon } from "geojson";
import {
  DEFAULT_LAYER_STYLE,
  clearVectorDatasets,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  setActiveEllipsoidId,
  type GeoArrowBatch,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  STATISTICS_TOOLS,
  averageNearestNeighborTool,
  compositeScoreTool,
  dbscanTool,
  emergingHotSpotTool,
  geoArrowFeatureCoord,
  geoArrowFeatureCoords,
  geoArrowPolygonBBoxes,
  geoArrowSubsetBBox,
  getStatisticsTool,
  getVectorTool,
  getisOrdTool,
  globalMoransITool,
  gwrTool,
  hdbscanTool,
  kernelDensityTool,
  krigingDiagnosticsTool,
  localMoransITool,
  numericFieldValue,
  olsRegressionTool,
  resolveLayerVectorSource,
  runAlgorithmInBackground,
  scanGeoArrowFields,
  type ProcessingAlgorithm,
  type ResultLayerOptions,
} from "@geolibre/processing";

afterEach(() => {
  clearVectorDatasets();
  setActiveEllipsoidId("earth");
});

function makeGeoJsonLayer(id: string, name: string, fc: FeatureCollection): GeoLibreLayer {
  return {
    id,
    name,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: fc,
  };
}

function makeGeoArrowLayer(
  id: string,
  name: string,
  fc: FeatureCollection,
  mode: "columnar" | "rows" | "dataset",
): GeoLibreLayer {
  const batch = featureCollectionToGeoArrow(fc, { columnar: mode !== "rows" });
  assert.ok(batch, `expected GeoArrowBatch for ${id}`);
  const base: GeoLibreLayer = {
    id,
    name,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
  };
  if (mode === "dataset") {
    return { ...base, datasetId: registerVectorDataset(batch) };
  }
  return { ...base, geoarrow: batch };
}

interface CapturedRun {
  logs: string[];
  results: Array<{ name: string; geojson: FeatureCollection; options?: ResultLayerOptions }>;
}

async function runTool(
  tool: ProcessingAlgorithm,
  layers: GeoLibreLayer[],
  parameters: Record<string, unknown>,
): Promise<CapturedRun> {
  const logs: string[] = [];
  const results: CapturedRun["results"] = [];
  await tool.run({
    layers,
    parameters,
    log: (message) => logs.push(message),
    addResultLayer: (name, geojson, options) => results.push({ name, geojson, options }),
  });
  return { logs, results };
}

function makeDeterministicRandom(): () => number {
  let state = 987654321;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function squareFeature(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  properties: Record<string, unknown>,
): Feature<Polygon> {
  return {
    type: "Feature",
    properties,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [x0, y0],
          [x1, y0],
          [x1, y1],
          [x0, y1],
          [x0, y0],
        ],
      ],
    },
  };
}

function richPointCollection(): FeatureCollection {
  const features: Feature[] = [];
  const baseEpochSec = 1_738_368_000; // 2025-02-01T00:00:00Z (fits in int32)
  for (let i = 0; i < 24; i++) {
    const lon = (i % 6) * 0.02;
    const lat = Math.floor(i / 6) * 0.02;
    const day = (i % 6) + 1;
    features.push({
      type: "Feature",
      properties: {
        v: i < 12 ? 100 + i * 2 : 10 + (i % 4),
        x: i + 1,
        y: 2.5 * (i + 1) + (i % 5) * 0.75,
        w: i === 5 ? null : (i % 4) + 1,
        // float64 weight column containing negative values (must be skipped by kernel-density)
        signedW: i === 5 ? null : i % 5 === 0 ? -2.5 : (i % 4) + 0.5,
        numStr: i === 7 ? "" : String(10 + i),
        flag: i % 2 === 0,
        ts: `2025-02-0${day}`,
        // Numeric epoch-seconds columns: int32 and float64
        tsSec: baseEpochSec + (day - 1) * 86_400,
        tsSecFloat: baseEpochSec + (day - 1) * 86_400 + 0.5,
        label: i % 3 === 0 ? "alpha" : "beta",
      },
      geometry: { type: "Point", coordinates: [lon, lat] },
    });
  }
  return { type: "FeatureCollection", features };
}

describe("GeoArrowBatch spatial statistics parity", () => {
  const fc = richPointCollection();

  const deterministicCases: Array<{
    tool: ProcessingAlgorithm;
    params: Record<string, unknown>;
  }> = [
    {
      tool: getisOrdTool,
      params: { layer: "pts", field: "v", weightsType: "knn", k: 4 },
    },
    {
      tool: averageNearestNeighborTool,
      params: { layer: "pts" },
    },
    {
      tool: kernelDensityTool,
      params: { layer: "pts", weightField: "w", bandwidth: 4, cellSize: 1.5 },
    },
    {
      tool: emergingHotSpotTool,
      params: {
        layer: "pts",
        timeField: "ts",
        weightField: "w",
        cellSize: 3,
        timeStep: 1,
        timeStepUnit: "days",
        confidence: "95",
      },
    },
    {
      tool: compositeScoreTool,
      params: {
        layer: "pts",
        fields: [
          { field: "x", normalization: "min-max", weight: 2, direction: "higher" },
          { field: "numStr", normalization: "z-score", weight: 1, direction: "lower" },
          { field: "w", normalization: "quantile", weight: 1, direction: "higher" },
        ],
        aggregation: "weighted-mean",
        nullHandling: "renormalize",
        scoreField: "suitability",
        scoreRange: "0-100",
        keepComponents: true,
      },
    },
    {
      tool: olsRegressionTool,
      params: { layer: "pts", dependent: "y", explanatory: "x, v" },
    },
    {
      tool: gwrTool,
      params: {
        layer: "pts",
        dependent: "y",
        explanatory: "x",
        kernel: "bisquare",
        bandwidthType: "adaptive",
        bandwidth: 12,
      },
    },
    {
      tool: dbscanTool,
      params: { layer: "pts", eps: 3000, minPoints: 2 },
    },
    {
      tool: hdbscanTool,
      params: { layer: "pts", minClusterSize: 3, minSamples: 2 },
    },
    {
      tool: krigingDiagnosticsTool,
      params: { layer: "pts", field: "y", model: "spherical", lags: 6, maxLag: 0 },
    },
  ];

  for (const { tool, params } of deterministicCases) {
    for (const mode of ["columnar", "rows", "dataset"] as const) {
      it(`${tool.id} matches GeoJSON bit-for-bit on GeoArrow (${mode})`, async () => {
        const jsonLayer = makeGeoJsonLayer("pts", "Points", fc);
        const arrowLayer = makeGeoArrowLayer("pts", "Points", fc, mode);
        const expected = await runTool(tool, [jsonLayer], params);
        const actual = await runTool(tool, [arrowLayer], params);
        assert.deepEqual(actual, expected);
      });
    }
  }

  for (const tool of [globalMoransITool, localMoransITool]) {
    for (const mode of ["columnar", "rows", "dataset"] as const) {
      it(`${tool.id} matches GeoJSON bit-for-bit on GeoArrow (${mode})`, async () => {
        const params = { layer: "pts", field: "v", weightsType: "knn", k: 4, permutations: 99 };
        const jsonLayer = makeGeoJsonLayer("pts", "Points", fc);
        const arrowLayer = makeGeoArrowLayer("pts", "Points", fc, mode);
        const originalRandom = Math.random;
        try {
          Math.random = makeDeterministicRandom();
          const expected = await runTool(tool, [jsonLayer], params);
          Math.random = makeDeterministicRandom();
          const actual = await runTool(tool, [arrowLayer], params);
          assert.deepEqual(actual, expected);
        } finally {
          Math.random = originalRandom;
        }
      });
    }
  }

  it("skips negative float64 weights in kernel-density and converts int32/float64 epoch-second timestamps in emerging-hot-spot", async () => {
    const columnarLayer = makeGeoArrowLayer("pts", "Points", fc, "columnar");
    const cols = columnarLayer.geoarrow?.columns;
    assert.ok(cols);
    assert.equal(cols.columns[cols.names.indexOf("signedW")]?.kind, "float64");
    assert.equal(cols.columns[cols.names.indexOf("tsSec")]?.kind, "int32");
    assert.equal(cols.columns[cols.names.indexOf("tsSecFloat")]?.kind, "float64");

    const jsonLayer = makeGeoJsonLayer("pts", "Points", fc);
    const kdeParams = { layer: "pts", weightField: "signedW", bandwidth: 4, cellSize: 1.5 };
    const expectedKde = await runTool(kernelDensityTool, [jsonLayer], kdeParams);
    // i = 0, 10, 15, 20 have negative weights (-2.5) and are skipped; i = 5 is null (weight 0).
    assert.ok(expectedKde.logs.some((line) => line.includes("(20 points)")));

    for (const mode of ["columnar", "rows", "dataset"] as const) {
      const arrowLayer = makeGeoArrowLayer("pts", "Points", fc, mode);
      const actualKde = await runTool(kernelDensityTool, [arrowLayer], kdeParams);
      assert.deepEqual(actualKde, expectedKde, `kernel-density negative float64 weights (${mode})`);
    }

    for (const timeField of ["tsSec", "tsSecFloat"] as const) {
      const ehsParams = {
        layer: "pts",
        timeField,
        weightField: "signedW",
        cellSize: 3,
        timeStep: 1,
        timeStepUnit: "days",
        confidence: "95",
      };
      const expectedEhs = await runTool(emergingHotSpotTool, [jsonLayer], ehsParams);
      assert.equal(expectedEhs.results.length, 1);
      for (const mode of ["columnar", "rows", "dataset"] as const) {
        const arrowLayer = makeGeoArrowLayer("pts", "Points", fc, mode);
        const actualEhs = await runTool(emergingHotSpotTool, [arrowLayer], ehsParams);
        assert.deepEqual(actualEhs, expectedEhs, `emerging-hot-spot ${timeField} (${mode})`);
      }
    }
  });

  it("covers all 12 registered STATISTICS_TOOLS", () => {
    const testedIds = new Set([
      ...deterministicCases.map((c) => c.tool.id),
      globalMoransITool.id,
      localMoransITool.id,
    ]);
    assert.deepEqual([...testedIds].sort(), STATISTICS_TOOLS.map((t) => t.id).sort());
  });

  it("handles polygon area centroids with holes and MultiPolygons identically on GeoArrowBatch", async () => {
    const withHole: Feature<Polygon> = {
      type: "Feature",
      properties: { v: 100, tag: "hole" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
            [0, 0],
          ],
          [
            [1, 4],
            [1, 6],
            [4, 6],
            [4, 4],
            [1, 4],
          ],
        ],
      },
    };
    const multi: Feature<MultiPolygon> = {
      type: "Feature",
      properties: { v: 95, tag: "multi" },
      geometry: {
        type: "MultiPolygon",
        coordinates: [
          [],
          [
            [
              [11, 4],
              [13, 4],
              [13, 6],
              [11, 6],
              [11, 4],
            ],
          ],
        ],
      },
    };
    const zeroArea: Feature<Polygon> = {
      type: "Feature",
      properties: { v: 10, tag: "degenerate" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [20, 0],
            [22, 0],
            [20, 0],
            [20, 0],
          ],
        ],
      },
    };
    const eastPoly = squareFeature(30, 0, 32, 2, { v: 5, tag: "east" });
    const polyFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [withHole, multi, zeroArea, eastPoly],
    };
    const jsonLayer = makeGeoJsonLayer("polys", "Polys", polyFc);
    const arrowLayer = makeGeoArrowLayer("polys", "Polys", polyFc, "columnar");

    const expected = await runTool(getisOrdTool, [jsonLayer], {
      layer: "polys",
      field: "v",
      weightsType: "knn",
      k: 2,
    });
    const actual = await runTool(getisOrdTool, [arrowLayer], {
      layer: "polys",
      field: "v",
      weightsType: "knn",
      k: 2,
    });
    assert.deepEqual(actual.logs, expected.logs);
    assert.equal(actual.results.length, 1);
    // Mixed Polygon + MultiPolygon promotes Polygon features to MultiPolygon
    // inside GeoArrowBatch; verify all statistical outputs match bit-for-bit.
    assert.deepEqual(
      actual.results[0].geojson.features.map((f) => f.properties),
      expected.results[0].geojson.features.map((f) => f.properties),
    );
    assert.equal(actual.results[0].geojson.features.length, 4);

    // Pure Polygon collection (holes + zero-area fallback) matches end-to-end.
    const purePolyFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [withHole, zeroArea, eastPoly, squareFeature(11, 4, 13, 6, { v: 95, tag: "p2" })],
    };
    const pureJson = makeGeoJsonLayer("pure-polys", "PurePolys", purePolyFc);
    const pureArrow = makeGeoArrowLayer("pure-polys", "PurePolys", purePolyFc, "columnar");
    const expectedPure = await runTool(getisOrdTool, [pureJson], {
      layer: "pure-polys",
      field: "v",
      weightsType: "knn",
      k: 2,
    });
    const actualPure = await runTool(getisOrdTool, [pureArrow], {
      layer: "pure-polys",
      field: "v",
      weightsType: "knn",
      k: 2,
    });
    assert.deepEqual(actualPure, expectedPure);

    // MultiPolygon with an empty first part and two unequal squares falls back
    // to Turf's vertex centroid [6.5, 1.5], matching the GeoJSON path.
    const emptyFirstMulti: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { v: 1 },
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [],
              [
                [
                  [0, 0],
                  [2, 0],
                  [2, 2],
                  [0, 2],
                  [0, 0],
                ],
              ],
              [
                [
                  [10, 0],
                  [14, 0],
                  [14, 4],
                  [10, 4],
                  [10, 0],
                ],
              ],
            ],
          },
        },
      ],
    };
    const emptyFirstBatch = featureCollectionToGeoArrow(emptyFirstMulti, { columnar: true })!;
    assert.deepEqual(geoArrowFeatureCoord(emptyFirstBatch, 0), [6.5, 1.5]);
  });

  it("handles MultiPoint, LineString, MultiLineString, 3D coords, and invalid lat on GeoArrowBatch", async () => {
    const mpFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { v: 1 },
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [0, 0, 10],
              [2, 2, 20],
            ],
          },
        },
        {
          type: "Feature",
          properties: { v: 2 },
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [1, 1, 5],
              [1, 95, 5], // invalid lat -> excluded
            ],
          },
        },
        {
          type: "Feature",
          properties: { v: 3 },
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [4, 0, 15],
              [6, 2, 25],
            ],
          },
        },
      ],
    };
    const jsonLayer = makeGeoJsonLayer("mp", "MP", mpFc);
    const arrowLayer = makeGeoArrowLayer("mp", "MP", mpFc, "columnar");
    const expectedAnn = await runTool(averageNearestNeighborTool, [jsonLayer], { layer: "mp" });
    const actualAnn = await runTool(averageNearestNeighborTool, [arrowLayer], { layer: "mp" });
    assert.deepEqual(actualAnn, expectedAnn);

    const lineFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { v: 1 },
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [2, 2],
            ],
          },
        },
        {
          type: "Feature",
          properties: { v: 2 },
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [0, 0],
                [0, 4],
              ],
              [
                [4, 0],
                [4, 4],
              ],
            ],
          },
        },
      ],
    };
    const lineBatch = featureCollectionToGeoArrow(lineFc, { columnar: true })!;
    assert.deepEqual(geoArrowFeatureCoords(lineBatch), [
      [1, 1],
      [2, 2],
    ]);
    assert.deepEqual(geoArrowSubsetBBox(lineBatch, [0]), [0, 0, 2, 2]);
  });

  it("handles sparse/undefined fields, composite overwrite warnings, and bool/dict-string columns", async () => {
    const sparseFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { a: 10, b: "20", score: 999, flag: true, mixed: { nested: 1 } },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
        {
          type: "Feature",
          properties: { a: 20, b: "40", flag: false, mixed: 12 },
          geometry: { type: "Point", coordinates: [0.01, 0] },
        },
        {
          type: "Feature",
          properties: { a: 30, b: "60", flag: true, mixed: null },
          geometry: { type: "Point", coordinates: [0.02, 0] },
        },
      ],
    };
    const jsonLayer = makeGeoJsonLayer("sparse", "Sparse", sparseFc);
    const arrowLayer = makeGeoArrowLayer("sparse", "Sparse", sparseFc, "columnar");
    const params = {
      layer: "sparse",
      fields: [
        { field: "a", normalization: "min-max", weight: 1, direction: "higher" },
        { field: "b", normalization: "rank", weight: 1, direction: "higher" },
      ],
      aggregation: "geometric-mean",
      nullHandling: "drop",
      scoreField: "score",
      scoreRange: "0-1",
      keepComponents: false,
    };
    const expected = await runTool(compositeScoreTool, [jsonLayer], params);
    const actual = await runTool(compositeScoreTool, [arrowLayer], params);
    assert.deepEqual(actual, expected);
    assert.ok(actual.logs.some((line) => line.includes("already exists on this layer")));

    const scanned = scanGeoArrowFields(arrowLayer.geoarrow!, (v) => numericFieldValue(v) !== null);
    assert.deepEqual(scanned.all.sort(), ["a", "b", "flag", "mixed", "score"]);
    assert.deepEqual(scanned.numeric.sort(), ["a", "b", "mixed", "score"]);
  });

  it("falls back inline when Worker is unavailable for GeoArrowBatch statistics", async () => {
    const originalWorker = globalThis.Worker;
    delete (globalThis as { Worker?: typeof Worker }).Worker;
    try {
      const arrowLayer = makeGeoArrowLayer("pts", "Points", fc, "columnar");
      const logs: string[] = [];
      let emitted = 0;
      await runAlgorithmInBackground(getStatisticsTool("getis-ord-gi")!, {
        layers: [arrowLayer],
        parameters: { layer: "pts", field: "v", weightsType: "knn", k: 3 },
        log: (m) => logs.push(m),
        addResultLayer: () => {
          emitted += 1;
        },
      });
      assert.equal(emitted, 1);
      assert.ok(logs.some((line) => line.includes("Getis-Ord Gi*")));
    } finally {
      if (originalWorker !== undefined) globalThis.Worker = originalWorker;
    }
  });
});

describe("GeoArrowBatch polygon overlay parity", () => {
  const inputPolys: FeatureCollection = {
    type: "FeatureCollection",
    features: [
      squareFeature(0, 0, 2, 2, { Name: "p1", Code: "A", val: 10 }),
      squareFeature(1, 1, 3, 3, { Name: "p2", Code: "B", val: 20 }),
      // Completely disjoint from clip/overlay polygons (pruned by flat bbox check).
      squareFeature(20, 20, 22, 22, { Name: "far", Code: "Z", val: 99 }),
    ],
  };
  const overlayPolys: FeatureCollection = {
    type: "FeatureCollection",
    features: [
      squareFeature(0.5, 0.5, 2.5, 2.5, { Name: "ov1", code: "c1", tag: "keep" }),
      squareFeature(50, 50, 52, 52, { Name: "ov2", code: "c2", tag: "far" }),
    ],
  };

  for (const toolId of ["clip", "intersection", "difference", "union"]) {
    for (const mode of ["columnar", "rows", "dataset"] as const) {
      it(`${toolId} matches GeoJSON bit-for-bit on GeoArrow (${mode})`, async () => {
        const tool = getVectorTool(toolId)!;
        const jsonLayers = [
          makeGeoJsonLayer("in", "Input", inputPolys),
          makeGeoJsonLayer("ov", "Overlay", overlayPolys),
        ];
        const arrowLayers = [
          makeGeoArrowLayer("in", "Input", inputPolys, mode),
          makeGeoArrowLayer("ov", "Overlay", overlayPolys, mode),
        ];
        const expected = await runTool(tool, jsonLayers, { layer: "in", overlay: "ov" });
        const actual = await runTool(tool, arrowLayers, { layer: "in", overlay: "ov" });
        assert.deepEqual(actual, expected);
      });
    }

    it(`${toolId} supports mixed GeoArrow input and GeoJSON overlay (and vice versa)`, async () => {
      const tool = getVectorTool(toolId)!;
      const jsonIn = makeGeoJsonLayer("in", "Input", inputPolys);
      const jsonOv = makeGeoJsonLayer("ov", "Overlay", overlayPolys);
      const arrowIn = makeGeoArrowLayer("in", "Input", inputPolys, "columnar");
      const arrowOv = makeGeoArrowLayer("ov", "Overlay", overlayPolys, "columnar");

      const expected = await runTool(tool, [jsonIn, jsonOv], { layer: "in", overlay: "ov" });
      const arrowXJson = await runTool(tool, [arrowIn, jsonOv], { layer: "in", overlay: "ov" });
      const jsonXArrow = await runTool(tool, [jsonIn, arrowOv], { layer: "in", overlay: "ov" });
      assert.deepEqual(arrowXJson, expected);
      assert.deepEqual(jsonXArrow, expected);
    });
  }

  it("excludes null-geometry rows from columnar intersection field-collision checks", async () => {
    const withNullGeom: FeatureCollection<Geometry | null> = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", properties: { Name: "ghost" }, geometry: null },
        squareFeature(0, 0, 2, 2, { v: 1 }),
      ],
    };
    const ov: FeatureCollection = {
      type: "FeatureCollection",
      features: [squareFeature(1, 1, 3, 3, { Name: "keep-unrenamed" })],
    };
    const tool = getVectorTool("intersection")!;
    const jsonIn = makeGeoJsonLayer("in", "Input", withNullGeom as FeatureCollection);
    const jsonOv = makeGeoJsonLayer("ov", "Overlay", ov);
    const arrowIn = makeGeoArrowLayer("in", "Input", withNullGeom as FeatureCollection, "columnar");
    const arrowOv = makeGeoArrowLayer("ov", "Overlay", ov, "columnar");

    const expected = await runTool(tool, [jsonIn, jsonOv], { layer: "in", overlay: "ov" });
    const actual = await runTool(tool, [arrowIn, arrowOv], { layer: "in", overlay: "ov" });
    assert.deepEqual(actual, expected);
    assert.equal(actual.results[0].geojson.features[0].properties?.Name, "keep-unrenamed");
    assert.equal(actual.results[0].geojson.features[0].properties?.Name_right, undefined);
  });

  it("rejects non-polygon GeoArrowBatch inputs cleanly in O(1)", async () => {
    const ptsLayer = makeGeoArrowLayer("pts", "Points", richPointCollection(), "columnar");
    const polyLayer = makeGeoArrowLayer("ov", "Overlay", overlayPolys, "columnar");
    for (const toolId of ["clip", "intersection", "difference", "union"]) {
      const tool = getVectorTool(toolId)!;
      const res = await runTool(tool, [ptsLayer, polyLayer], { layer: "pts", overlay: "ov" });
      assert.equal(res.results.length, 0);
      assert.ok(
        res.logs.some((line) => line.includes("must contain polygon features")),
        toolId,
      );
    }
  });

  it("supports general vector tools (e.g. centroids) on GeoArrowBatch-only layers via requireFeatures", async () => {
    const arrowLayer = makeGeoArrowLayer("in", "Input", inputPolys, "columnar");
    const jsonLayer = makeGeoJsonLayer("in", "Input", inputPolys);
    const tool = getVectorTool("centroids")!;
    const expected = await runTool(tool, [jsonLayer], { layer: "in" });
    const actual = await runTool(tool, [arrowLayer], { layer: "in" });
    assert.deepEqual(actual, expected);
  });

  it("computes packed polygon bounding boxes directly from GeoArrowBatch", () => {
    const batch = featureCollectionToGeoArrow(inputPolys, { columnar: true })!;
    const index = geoArrowPolygonBBoxes(batch);
    assert.equal(index.count, 3);
    assert.deepEqual([...index.indices], [0, 1, 2]);
    assert.deepEqual([...index.bboxes], [0, 0, 2, 2, 1, 1, 3, 3, 20, 20, 22, 22]);
    assert.deepEqual(geoArrowFeatureCoord(batch, 0), [1, 1]);
  });

  it("resolveLayerVectorSource rejects malformed geoarrow and falls back to geojson", () => {
    const layer = makeGeoJsonLayer("in", "Input", inputPolys);
    const corrupted: GeoLibreLayer = {
      ...layer,
      geoarrow: { corrupted: true } as unknown as GeoArrowBatch,
    };
    const resolved = resolveLayerVectorSource(corrupted);
    assert.ok(resolved);
    assert.equal(resolved.geoarrow, undefined);
    assert.equal(resolved.geojson, layer.geojson);
    assert.equal(resolved.featureCount, 3);
  });
});
