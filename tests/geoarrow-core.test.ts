import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  antimeridianAwareGeoArrowBbox,
  applyJoinsToLayer,
  clearHistory,
  clearVectorDatasets,
  DEFAULT_LAYER_STYLE,
  computeGeoArrowBBox,
  createEmptyProject,
  estimateGeoArrowByteLength,
  featureCollectionToGeoArrow,
  excludeHiddenFieldsFromProject,
  geoArrowToFeatureCollection,
  getGeoArrowFeatureProperties,
  getGeoArrowFieldNames,
  getVectorDataset,
  isGeoArrowBatch,
  LARGE_VECTOR_FEATURE_THRESHOLD,
  packGeoArrowBatchColumns,
  packPropertiesToColumns,
  parseProject,
  pinVectorDataset,
  pruneVectorDatasets,
  registerVectorDataset,
  resolveLayerGeoArrow,
  serializeProject,
  shouldUseTiledRendering,
  unpinVectorDataset,
  useAppStore,
  vectorDatasetCount,
  type GeoArrowBatch,
} from "@geolibre/core";
import type { FeatureCollection, Geometry, Polygon } from "geojson";
import { partializeHistory } from "../packages/core/src/store/undo-history";
import { shallow } from "zustand/shallow";

describe("GeoArrow core data structures and conversions", () => {
  it("validates GeoArrowBatch structures with isGeoArrowBatch", () => {
    assert.equal(isGeoArrowBatch(null), false);
    assert.equal(isGeoArrowBatch({}), false);
    assert.equal(isGeoArrowBatch({ geometryType: "Point" }), false);

    const validPointBatch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([10, 20, 30, 40]),
      coordDimensions: 2,
      featureCount: 2,
    };
    assert.equal(isGeoArrowBatch(validPointBatch), true);

    const invalidCoords = {
      geometryType: "Point",
      coordinates: [10, 20],
      coordDimensions: 2,
      featureCount: 1,
    };
    assert.equal(isGeoArrowBatch(invalidCoords), false);

    const invalidOffsets = {
      ...validPointBatch,
      geomOffsets: [0, 1], // not Int32Array
    };
    assert.equal(isGeoArrowBatch(invalidOffsets), false);
  });

  it("rejects invalid batch geometry types, counts and offset ranges", () => {
    const point = {
      geometryType: "Point",
      coordinates: new Float64Array([1, 2]),
      coordDimensions: 2,
      featureCount: 1,
    };
    assert.equal(isGeoArrowBatch({ ...point, geometryType: "Unknown" }), false);
    assert.equal(isGeoArrowBatch({ ...point, featureCount: 0.5 }), false);
    assert.equal(isGeoArrowBatch({ ...point, featureCount: 2 }), false);
    assert.equal(
      isGeoArrowBatch({
        ...point,
        geometryType: "LineString",
        geomOffsets: new Int32Array([0, 2]),
      }),
      false,
    );
    assert.equal(isGeoArrowBatch({ ...point, properties: [] }), false);
  });

  it("clears stale batches when excluded fields replace project GeoJSON", () => {
    const project = createEmptyProject();
    const geojson: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [1, 2] },
          properties: { secret: "hidden" },
        },
      ],
    };
    const id = useAppStore.getState().addGeoJsonLayer("excluded", geojson);
    const layer = useAppStore.getState().layers.find((candidate) => candidate.id === id)!;
    project.layers = [
      {
        ...layer,
        geoarrow: featureCollectionToGeoArrow(geojson)!,
        fieldVisibility: { secret: "excluded" },
      },
    ];
    const result = excludeHiddenFieldsFromProject(project);
    assert.equal(result.layers[0].geoarrow, undefined);
    assert.deepEqual(result.layers[0].geojson?.features[0].properties, {});
    useAppStore.getState().removeLayer(id);
  });

  it("detects Z after the first line vertex and does not invent missing XY ordinates", () => {
    const batch = featureCollectionToGeoArrow({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: [[1, 2], [3, 4, 5], []] },
        },
      ],
    });
    assert.ok(batch);
    assert.equal(batch.coordDimensions, 3);
    assert.equal(batch.coordinates[5], 5);
    assert.ok(Number.isNaN(batch.coordinates[6]));
    assert.ok(Number.isNaN(batch.coordinates[7]));
  });

  it("converts MultiLineString and MultiPolygon geometries with promotion and rejects GeometryCollection", () => {
    const multiLines: FeatureCollection<Geometry | null> = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { kind: "single" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        },
        {
          type: "Feature",
          properties: { kind: "multi" },
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [2, 2],
                [3, 3],
              ],
              [
                [4, 4],
                [5, 5],
              ],
            ],
          },
        },
      ],
    };
    const mlBatch = featureCollectionToGeoArrow(multiLines, { columnar: true });
    assert.ok(mlBatch);
    assert.equal(mlBatch.geometryType, "MultiLineString");
    assert.equal(mlBatch.properties, undefined);
    assert.ok(mlBatch.columns);
    assert.equal(isGeoArrowBatch(mlBatch), true);
    const mlRoundTrip = geoArrowToFeatureCollection(mlBatch);
    assert.equal(mlRoundTrip.features.length, 2);
    assert.deepEqual(mlRoundTrip.features[0].geometry, {
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0],
          [1, 1],
        ],
      ],
    });
    assert.deepEqual(mlRoundTrip.features[1].geometry, multiLines.features[1].geometry);
    assert.equal(mlRoundTrip.features[1].properties?.kind, "multi");

    const multiPolys: FeatureCollection<Geometry | null> = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { zone: "A" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [2, 0],
                [2, 2],
                [0, 2],
                [0, 0],
              ],
            ],
          },
        },
        {
          type: "Feature",
          properties: { zone: "B" },
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [10, 10],
                  [20, 10],
                  [20, 20],
                  [10, 20],
                  [10, 10],
                ],
                [
                  [12, 12],
                  [14, 12],
                  [14, 14],
                  [12, 14],
                  [12, 12],
                ],
              ],
            ],
          },
        },
      ],
    };
    const mpBatch = featureCollectionToGeoArrow(multiPolys, { columnar: true });
    assert.ok(mpBatch);
    assert.equal(mpBatch.geometryType, "MultiPolygon");
    assert.equal(isGeoArrowBatch(mpBatch), true);
    const mpRoundTrip = geoArrowToFeatureCollection(mpBatch);
    assert.equal(mpRoundTrip.features.length, 2);
    assert.equal(mpRoundTrip.features[0].geometry?.type, "MultiPolygon");
    assert.deepEqual(mpRoundTrip.features[1].geometry, multiPolys.features[1].geometry);
    assert.equal(mpRoundTrip.features[0].properties?.zone, "A");
    assert.equal(mpRoundTrip.features[1].properties?.zone, "B");

    // GeometryCollection still falls back cleanly to null
    assert.equal(
      featureCollectionToGeoArrow({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: {
              type: "GeometryCollection",
              geometries: [{ type: "Point", coordinates: [0, 0] }],
            },
          },
        ],
      }),
      null,
    );
  });

  it("packs columnar attributes across int32, float64, bool, dict-string, string, and json with lossless round-trip", () => {
    const rows = [
      {
        i: 1,
        f: 1.5,
        big: Number.MAX_SAFE_INTEGER,
        b: true,
        cat: "urban",
        nil: null,
        obj: { a: 1 },
      },
      { i: -42, f: null, big: 0, b: false, cat: "rural", nil: null },
      { i: 0, f: -3.25, big: 99, b: null, cat: "urban", nil: null, obj: { a: 2 } },
      { i: null, f: 4.5, big: 100, b: true, cat: null, nil: null },
    ];
    const cols = packPropertiesToColumns(rows);
    assert.deepEqual(cols.names, ["i", "f", "big", "b", "cat", "nil", "obj"]);
    assert.equal(cols.columns[0].kind, "int32");
    assert.equal(cols.columns[1].kind, "float64");
    assert.equal(cols.columns[2].kind, "float64");
    assert.equal(cols.columns[3].kind, "bool");
    assert.equal(cols.columns[4].kind, "dict-string");
    assert.equal(cols.columns[6].kind, "json");

    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([0, 0, 1, 1, 2, 2, 3, 3]),
      coordDimensions: 2,
      featureCount: 4,
      columns: cols,
    };
    assert.equal(isGeoArrowBatch(batch), true);
    assert.deepEqual(getGeoArrowFieldNames(batch), cols.names);
    assert.deepEqual(getGeoArrowFeatureProperties(batch, 0), rows[0]);
    assert.deepEqual(getGeoArrowFeatureProperties(batch, 1), rows[1]);
    assert.deepEqual(getGeoArrowFeatureProperties(batch, 2), rows[2]);
    assert.deepEqual(getGeoArrowFeatureProperties(batch, 3), rows[3]);
    assert.ok(estimateGeoArrowByteLength(batch) > 0);

    const packedFromRows = packGeoArrowBatchColumns({
      geometryType: "Point",
      coordinates: new Float64Array([0, 0, 1, 1]),
      coordDimensions: 2,
      featureCount: 2,
      properties: [
        { k: "a", n: 1 },
        { k: "a", n: 2 },
      ],
    });
    assert.equal(packedFromRows.properties, undefined);
    assert.ok(packedFromRows.columns);
    assert.equal(packedFromRows.columns.columns[0].kind, "dict-string");
    assert.equal(packedFromRows.columns.columns[1].kind, "int32");
  });

  it("stores large layers out-of-store via datasetId and reclaims memory when removed and history clears", () => {
    clearVectorDatasets();
    const store = useAppStore.getState();
    const count = LARGE_VECTOR_FEATURE_THRESHOLD + 5;
    const features: GeoJSON.Feature[] = new Array(count);
    for (let i = 0; i < count; i++) {
      features[i] = {
        type: "Feature",
        properties: { idx: i, group: i % 2 === 0 ? "even" : "odd" },
        geometry: { type: "Point", coordinates: [(i % 100) * 0.01, Math.floor(i / 100) * 0.01] },
      };
    }
    const layerId = store.addGeoJsonLayer("large-out-of-store", {
      type: "FeatureCollection",
      features,
    });
    const added = useAppStore.getState().layers.find((l) => l.id === layerId);
    assert.ok(added);
    assert.equal(added.geoarrow, undefined, "bulk batch should not live inline in Zustand");
    assert.ok(added.datasetId, "large layer should hold a lightweight out-of-store datasetId");

    const resolved = resolveLayerGeoArrow(added);
    assert.ok(resolved);
    assert.equal(resolved.featureCount, count);
    assert.equal(
      resolved.properties,
      undefined,
      "out-of-store batch should use columnar attributes",
    );
    assert.ok(resolved.columns);
    assert.equal(getVectorDataset(added.datasetId), resolved);

    // Project serialization must omit runtime datasetId too
    const project = createEmptyProject();
    project.layers = [added];
    const json = serializeProject(project);
    const parsed = JSON.parse(json);
    assert.equal(parsed.layers[0].datasetId, undefined);

    // Removing layer and clearing history reclaims the dataset
    const datasetId = added.datasetId;
    store.removeLayer(layerId);
    clearHistory();
    assert.equal(getVectorDataset(datasetId), undefined);
    assert.equal(vectorDatasetCount(), 0);

    // Manual dataset registration round-trip and pinning across sweeps
    const manualId = registerVectorDataset(resolved);
    assert.equal(getVectorDataset(manualId), resolved);
    pinVectorDataset(manualId);
    assert.equal(pruneVectorDatasets(new Set()), 0);
    assert.equal(getVectorDataset(manualId), resolved);
    unpinVectorDataset(manualId);
    assert.equal(pruneVectorDatasets(new Set()), 1);
    assert.equal(getVectorDataset(manualId), undefined);
    clearVectorDatasets();
  });

  it("preserves __proto__ as an own property, ignores inherited prototype keys, and handles bigint losslessly", () => {
    const protoRow = JSON.parse('{"__proto__":"kept","constructor":"builder"}') as Record<
      string,
      unknown
    >;
    const plainRow: Record<string, unknown> = { big: 9007199254740993n, small: 42n };
    const cols = packPropertiesToColumns([protoRow, plainRow], 2);
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([0, 0, 1, 1]),
      coordDimensions: 2,
      featureCount: 2,
      columns: cols,
    };

    const props0 = getGeoArrowFeatureProperties(batch, 0);
    assert.equal(Object.getPrototypeOf(props0), Object.prototype);
    assert.equal(Object.prototype.hasOwnProperty.call(props0, "__proto__"), true);
    assert.equal(props0["__proto__"], "kept");
    assert.equal(props0.constructor, "builder");

    const props1 = getGeoArrowFeatureProperties(batch, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(props1, "constructor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(props1, "__proto__"), false);
    assert.equal(props1.big, "9007199254740993");
    assert.equal(props1.small, 42);
  });

  it("computes antimeridian-aware bounds for GeoArrow batches spanning 180 degrees", () => {
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([179, -18, -179, -16]),
      coordDimensions: 2,
      featureCount: 2,
    };
    assert.deepEqual(antimeridianAwareGeoArrowBbox(batch), [179, -18, 181, -16]);
  });

  it("computes accurate 2D bounding boxes in a single pass", () => {
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([-122.4, 37.7, -122.2, 37.8, -122.5, 37.6]),
      coordDimensions: 2,
      featureCount: 3,
    };
    const bbox = computeGeoArrowBBox(batch);
    assert.deepEqual(bbox, [-122.5, 37.6, -122.2, 37.8]);

    // Handles empty coordinates
    assert.equal(
      computeGeoArrowBBox({
        geometryType: "Point",
        coordinates: new Float64Array(0),
        coordDimensions: 2,
        featureCount: 0,
      }),
      null,
    );

    // All-invalid coordinates return null
    assert.equal(
      computeGeoArrowBBox({
        geometryType: "Point",
        coordinates: new Float64Array([NaN, NaN, Infinity, -Infinity]),
        coordDimensions: 2,
        featureCount: 2,
      }),
      null,
    );

    // Ignores NaNs and Infinities when finite coordinates are present
    const withNans: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([NaN, Infinity, 10, 20, -Infinity, NaN]),
      coordDimensions: 2,
      featureCount: 3,
    };
    assert.deepEqual(computeGeoArrowBBox(withNans), [10, 20, 10, 20]);
  });

  it("converts GeoArrow Point batch to FeatureCollection losslessly", () => {
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([1.5, 2.5, 3.5, 4.5]),
      coordDimensions: 2,
      featureCount: 2,
      featureIds: ["feat-1", 42],
      properties: [
        { name: "Alpha", val: 100 },
        { name: "Beta", val: null },
      ],
    };

    const fc = geoArrowToFeatureCollection(batch);
    assert.equal(fc.type, "FeatureCollection");
    assert.equal(fc.features.length, 2);

    assert.equal(fc.features[0].id, "feat-1");
    assert.deepEqual(fc.features[0].properties, { name: "Alpha", val: 100 });
    assert.deepEqual(fc.features[0].geometry, { type: "Point", coordinates: [1.5, 2.5] });

    assert.equal(fc.features[1].id, 42);
    assert.deepEqual(fc.features[1].properties, { name: "Beta", val: null });
    assert.deepEqual(fc.features[1].geometry, { type: "Point", coordinates: [3.5, 4.5] });
  });

  it("converts GeoArrow 3D Point batch (XYZ) preserving elevation", () => {
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([1.5, 2.5, 100.25, 3.5, 4.5, -50.5]),
      coordDimensions: 3,
      featureCount: 2,
    };

    const fc = geoArrowToFeatureCollection(batch);
    assert.deepEqual(fc.features[0].geometry, { type: "Point", coordinates: [1.5, 2.5, 100.25] });
    assert.deepEqual(fc.features[1].geometry, { type: "Point", coordinates: [3.5, 4.5, -50.5] });
  });

  it("converts GeoArrow LineString batch to FeatureCollection", () => {
    // 2 features:
    // feat 0: vertices 0..2 (3 points: (0,0), (1,1), (2,2))
    // feat 1: vertices 3..4 (2 points: (10,10), (20,20))
    const coordinates = new Float64Array([0, 0, 1, 1, 2, 2, 10, 10, 20, 20]);
    const geomOffsets = new Int32Array([0, 3, 5]);

    const batch: GeoArrowBatch = {
      geometryType: "LineString",
      coordinates,
      coordDimensions: 2,
      geomOffsets,
      featureCount: 2,
      properties: [{ road: "A1" }, { road: "B2" }],
    };

    const fc = geoArrowToFeatureCollection(batch);
    assert.equal(fc.features.length, 2);
    assert.deepEqual(fc.features[0].geometry, {
      type: "LineString",
      coordinates: [
        [0, 0],
        [1, 1],
        [2, 2],
      ],
    });
    assert.deepEqual(fc.features[1].geometry, {
      type: "LineString",
      coordinates: [
        [10, 10],
        [20, 20],
      ],
    });
  });

  it("converts GeoArrow Polygon batch with outer and inner rings (holes)", () => {
    // 1 polygon feature with 2 rings (outer 5 vertices, hole 5 vertices):
    // outer: (0,0), (10,0), (10,10), (0,10), (0,0)
    // hole:  (2,2), (4,2), (4,4), (2,4), (2,2)
    const coordinates = new Float64Array([
      0, 0, 10, 0, 10, 10, 0, 10, 0, 0, 2, 2, 4, 2, 4, 4, 2, 4, 2, 2,
    ]);
    const ringOffsets = new Int32Array([0, 5, 10]); // 2 rings
    const geomOffsets = new Int32Array([0, 2]); // 1 polygon having 2 rings

    const batch: GeoArrowBatch = {
      geometryType: "Polygon",
      coordinates,
      coordDimensions: 2,
      geomOffsets,
      ringOffsets,
      featureCount: 1,
      properties: [{ name: "ParkWithLake" }],
    };

    const fc = geoArrowToFeatureCollection(batch);
    assert.equal(fc.features.length, 1);
    const geom = fc.features[0].geometry as Polygon;
    assert.equal(geom.type, "Polygon");
    assert.equal(geom.coordinates.length, 2); // 2 rings
    assert.deepEqual(geom.coordinates[0], [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ]);
    assert.deepEqual(geom.coordinates[1], [
      [2, 2],
      [4, 2],
      [4, 4],
      [2, 4],
      [2, 2],
    ]);
  });

  it("round-trips FeatureCollection to GeoArrow and back without loss", () => {
    const original: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "pt-1",
          properties: { speed: 55, active: true, tag: "fast" },
          geometry: { type: "Point", coordinates: [-73.985, 40.748] },
        },
        {
          type: "Feature",
          id: "pt-2",
          properties: { speed: 30, active: false, tag: null },
          geometry: { type: "Point", coordinates: [-73.986, 40.749] },
        },
      ],
    };

    const batch = featureCollectionToGeoArrow(original);
    assert.ok(batch);
    assert.equal(batch.geometryType, "Point");
    assert.equal(batch.featureCount, 2);

    const roundTripped = geoArrowToFeatureCollection(batch);
    assert.equal(roundTripped.features.length, 2);
    assert.equal(roundTripped.features[0].id, "pt-1");
    assert.deepEqual(roundTripped.features[0].properties, original.features[0].properties);
    assert.deepEqual(roundTripped.features[0].geometry, original.features[0].geometry);

    assert.equal(roundTripped.features[1].id, "pt-2");
    assert.deepEqual(roundTripped.features[1].properties, original.features[1].properties);
    assert.deepEqual(roundTripped.features[1].geometry, original.features[1].geometry);
  });

  it("shouldUseTiledRendering seamlessly supports GeoArrowBatch", () => {
    const smallBatch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array(2000),
      coordDimensions: 2,
      featureCount: 1000,
    };
    assert.equal(shouldUseTiledRendering(smallBatch), false);

    const largeBatch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array(100_002 * 2),
      coordDimensions: 2,
      featureCount: 100_002,
    };
    assert.equal(shouldUseTiledRendering(largeBatch), true);

    // Existing GeoJSON support remains 100% intact
    const smallFc: FeatureCollection = { type: "FeatureCollection", features: new Array(50) };
    assert.equal(shouldUseTiledRendering(smallFc), false);
    const largeFc: FeatureCollection = { type: "FeatureCollection", features: new Array(60_000) };
    assert.equal(shouldUseTiledRendering(largeFc), true);
  });

  it("converts promoted Point and MultiPoint geometries with consistent vertex offsets", () => {
    // Collection with a Point promoted to MultiPoint and an actual MultiPoint
    const fc: FeatureCollection<Geometry | null> = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "p1",
          geometry: { type: "Point", coordinates: [10, 20] },
          properties: { name: "Single" },
        },
        {
          type: "Feature",
          id: "mp1",
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [30, 40],
              [50, 60],
            ],
          },
          properties: { name: "Multi" },
        },
        {
          type: "Feature",
          id: "null1",
          geometry: null,
          properties: { name: "Null" },
        },
      ],
    };

    const batch = featureCollectionToGeoArrow(fc);
    assert.ok(batch);
    assert.equal(batch.geometryType, "MultiPoint");
    assert.equal(batch.featureCount, 3);
    assert.ok(batch.geomOffsets);

    // Feature 0 (Point) -> 1 vertex [0, 1]
    // Feature 1 (MultiPoint) -> 2 vertices [1, 3]
    // Feature 2 (null) -> 0 vertices [3, 3]
    assert.deepEqual(Array.from(batch.geomOffsets), [0, 1, 3, 3]);

    // Total emitted coordinates must be 3 vertices * 2 dimensions = 6 numbers
    assert.equal(batch.coordinates.length, 6);
    assert.deepEqual(Array.from(batch.coordinates), [10, 20, 30, 40, 50, 60]);

    // Lossless round trip
    const roundTripped = geoArrowToFeatureCollection(batch);
    assert.equal(roundTripped.features.length, 3);
    assert.deepEqual(roundTripped.features[0].geometry, {
      type: "MultiPoint",
      coordinates: [[10, 20]],
    });
    assert.deepEqual(roundTripped.features[1].geometry, {
      type: "MultiPoint",
      coordinates: [
        [30, 40],
        [50, 60],
      ],
    });
    assert.equal(roundTripped.features[2].geometry, null);
  });

  it("handles updateLayer correctly: clears stale geoarrow on geojson replacement unless explicitly provided", () => {
    const store = useAppStore.getState();
    const initialBatch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([1, 2]),
      coordDimensions: 2,
      featureCount: 1,
    };
    const initialFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", geometry: { type: "Point", coordinates: [1, 2] }, properties: {} },
      ],
    };

    const layerId = store.addGeoJsonLayer("test-layer", initialFc, undefined, null, {
      geoarrow: initialBatch,
    });
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === layerId)?.geoarrow,
      initialBatch,
    );

    // Scenario 1: Replacing geojson without providing geoarrow clears existing geoarrow
    const updatedFc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        { type: "Feature", geometry: { type: "Point", coordinates: [100, 200] }, properties: {} },
      ],
    };
    store.updateLayer(layerId, { geojson: updatedFc });
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === layerId)?.geoarrow,
      undefined,
      "stale geoarrow should be cleared when geojson is replaced without supplying new geoarrow",
    );

    // Scenario 2: Providing both geojson and geoarrow updates both
    const replacementBatch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([100, 200]),
      coordDimensions: 2,
      featureCount: 1,
    };
    store.updateLayer(layerId, { geojson: updatedFc, geoarrow: replacementBatch });
    assert.equal(
      useAppStore.getState().layers.find((l) => l.id === layerId)?.geoarrow,
      replacementBatch,
    );

    // Scenario 3: Patching unrelated fields (opacity) preserves existing geoarrow
    store.updateLayer(layerId, { opacity: 0.5 });
    const finalLayer = useAppStore.getState().layers.find((l) => l.id === layerId);
    assert.equal(finalLayer?.opacity, 0.5);
    assert.equal(
      finalLayer?.geoarrow,
      replacementBatch,
      "unrelated patch must preserve existing geoarrow",
    );

    // Clean up
    store.removeLayer(layerId);
  });

  it("omits runtime geoarrow during project serialization and safely normalizes during hydration", () => {
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([10, 20]),
      coordDimensions: 2,
      featureCount: 1,
    };
    const project = createEmptyProject();
    project.layers.push({
      id: "lyr-test-serialize",
      name: "Vector Layer",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: {},
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: { type: "Point", coordinates: [10, 20] }, properties: {} },
        ],
      },
      geoarrow: batch,
    });

    const json = serializeProject(project);
    const parsedRaw = JSON.parse(json);
    const serializedLayer = parsedRaw.layers.find(
      (l: { id: string }) => l.id === "lyr-test-serialize",
    );

    assert.ok(serializedLayer, "layer must be serialized");
    assert.equal(
      serializedLayer.geoarrow,
      undefined,
      "runtime geoarrow must be omitted from project JSON",
    );
    assert.ok(serializedLayer.geojson, "geojson must be preserved in project JSON");

    // Hydration check via parseProject
    const restored = parseProject(json);
    const restoredLayer = restored.layers.find((l) => l.id === "lyr-test-serialize");
    assert.ok(restoredLayer);
    assert.equal(
      restoredLayer.geoarrow,
      undefined,
      "restored layer without geoarrow is safe GeoJSON-only layer",
    );

    // Corrupted non-GeoArrowBatch value is discarded during normalize
    const corruptedJson = JSON.stringify({
      ...parsedRaw,
      layers: [{ ...serializedLayer, geoarrow: { corrupted: true } }],
    });
    const restoredCorrupted = parseProject(corruptedJson);
    const normalizedCorrupted = restoredCorrupted.layers.find((l) => l.id === "lyr-test-serialize");
    assert.equal(
      normalizedCorrupted?.geoarrow,
      undefined,
      "invalid geoarrow must be discarded during hydration",
    );
  });

  it("addGeoJsonLayer safely falls back to GeoJSON-only layer when featureCollectionToGeoArrow throws (C)", () => {
    const store = useAppStore.getState();
    // Create a feature collection with >50k items so shouldUseTiledRendering is true
    const largeFc: FeatureCollection = {
      type: "FeatureCollection",
      features: new Array(60_000).fill(null).map((_, i) => ({
        type: "Feature",
        id: i,
        // A malformed ring throws during coordinate inspection.
        geometry: { type: "Polygon", coordinates: [null] } as unknown as Polygon,
        properties: {},
      })),
    };
    assert.throws(() => featureCollectionToGeoArrow(largeFc), TypeError);

    // Layer creation succeeds without throwing
    const layerId = store.addGeoJsonLayer("test-large-layer", largeFc);
    const created = useAppStore.getState().layers.find((l) => l.id === layerId);
    assert.ok(created, "layer must be created even with large payload");
    assert.equal(created.geojson, largeFc, "geojson must be intact");
    assert.equal(created.geoarrow, undefined, "failed conversion must not attach a batch");

    // Clean up
    store.removeLayer(layerId);
  });

  it("applyJoinsToLayer strips stale geoarrow when layer geojson is updated (D)", () => {
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([10, 20]),
      coordDimensions: 2,
      featureCount: 1,
      properties: [{ baseVal: "initial" }],
    };
    const layer = {
      id: "lyr-join-test",
      name: "Join Test Layer",
      type: "geojson" as const,
      source: { type: "geojson" as const },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: {},
      geojson: {
        type: "FeatureCollection" as const,
        features: [
          {
            type: "Feature" as const,
            id: 1,
            geometry: { type: "Point" as const, coordinates: [10, 20] },
            properties: { id: 1, baseVal: "initial" },
          },
        ],
      },
      geoarrow: batch,
    };

    const joinedLayer = applyJoinsToLayer(layer, [layer], []);
    assert.equal(
      joinedLayer.geoarrow,
      undefined,
      "stale geoarrow must be removed when applyJoinsToLayer updates geojson",
    );
    assert.ok(joinedLayer.geojson, "new geojson must be preserved");
  });

  it("partializeHistory preserves layer references and immutable geoarrow across calls (E)", () => {
    const batch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array([10, 20]),
      coordDimensions: 2,
      featureCount: 1,
    };
    const state = useAppStore.getState();
    const layerId = state.addGeoJsonLayer(
      "stable-ref-layer",
      {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: { type: "Point", coordinates: [10, 20] }, properties: {} },
        ],
      },
      undefined,
      null,
      { geoarrow: batch },
    );

    const currentState = useAppStore.getState();
    const snap1 = partializeHistory(currentState);
    const snap2 = partializeHistory(currentState);

    // Layer references must be stable across calls so shallow equality passes
    assert.equal(snap1.layers, snap2.layers);
    assert.ok(shallow(snap1.layers, snap2.layers));

    // GeoArrow is preserved in history snapshot
    const snapLayer = snap1.layers.find((l) => l.id === layerId);
    assert.equal(snapLayer?.geoarrow, batch, "geoarrow must be preserved in history snapshot");

    state.removeLayer(layerId);
  });
});
