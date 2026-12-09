import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRequire } from "node:module";
import { config } from "maplibre-gl";
import Pbf from "pbf";
import {
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  clearVectorDatasets,
  type GeoArrowBatch,
  type GeoLibreLayer,
} from "@geolibre/core";
import { getLayerBounds } from "../packages/map/src/geojson-loader";
import { hasTextMarkerFeatures } from "../packages/map/src/symbology-shared";
import { prepareKmlFeatureIcons, KML_ICON_URL_PROPERTY } from "../packages/map/src/markers";
import { GEOMAN_SHAPE_PROPERTY, TEXT_MARKER_SHAPE } from "../packages/map/src/label-style";
import {
  ensureGeoJsonVtProtocol,
  GEOJSONVT_PROTOCOL,
  registerGeoJsonVtSource,
  unregisterGeoJsonVtSource,
  TileWorkerHost,
} from "../packages/map/src/geojson-vt-protocol";
import {
  buildTileIndex,
  buildTileIndexFromBinary,
  encodeTile,
  createTileIndexSession,
  TILE_WORKER_CHUNK_FEATURES,
  type TileWorkerRequest,
} from "../packages/map/src/geojson-vt-index";

interface DecodedPoint {
  x: number;
  y: number;
}

interface DecodedTile {
  layers: Record<
    string,
    {
      version: number;
      length: number;
      feature(index: number): {
        type: number;
        properties: Record<string, unknown>;
        loadGeometry(): DecodedPoint[][];
      };
    }
  >;
}

const { VectorTile } = createRequire(import.meta.url)("@mapbox/vector-tile") as {
  VectorTile: new (pbf: Pbf) => DecodedTile;
};

type ProtocolHandler = (
  params: { url: string },
  abort: AbortController,
) => Promise<{ data: ArrayBuffer }>;

function protocolHandler(): ProtocolHandler {
  ensureGeoJsonVtProtocol();
  const handler = (config as { REGISTERED_PROTOCOLS?: Record<string, ProtocolHandler> })
    .REGISTERED_PROTOCOLS?.[GEOJSONVT_PROTOCOL];
  assert.ok(handler, "geojson-vt protocol should be registered");
  return handler;
}

function pointGridBatch(count: number): GeoArrowBatch {
  const coordinates = new Float64Array(count * 2);
  const properties: Record<string, unknown>[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const lng = (i % 100) * 0.001;
    const lat = Math.floor(i / 100) * 0.001;
    coordinates[i * 2] = lng;
    coordinates[i * 2 + 1] = lat;
    properties[i] = { idx: i, label: `Point_${i}` };
  }
  return {
    geometryType: "Point",
    coordinates,
    coordDimensions: 2,
    featureCount: count,
    properties,
  };
}

describe("GeoArrow binary vector tiling integration", () => {
  it("chunks binary properties and IDs while preserving tiles and cancelling superseded builds", async () => {
    const messages: TileWorkerRequest[] = [];
    let response: ArrayBuffer | undefined;
    const session = createTileIndexSession(
      (message) => {
        response = message.data;
      },
      (run) => run(),
    );
    const worker = {
      addEventListener() {},
      postMessage(message: TileWorkerRequest) {
        messages.push(message);
        session(message);
      },
      terminate() {},
    } as unknown as Worker;
    const host = new TileWorkerHost(worker);
    const options = { cluster: false, clusterRadius: 50, clusterMaxZoom: 14 };
    const batch = pointGridBatch(TILE_WORKER_CHUNK_FEATURES * 2 + 1);
    const withIds = {
      ...batch,
      featureIds: Array.from({ length: batch.featureCount }, (_, i) => i),
    };
    await host.buildBinary("chunked", 1, withIds, options, () => true);
    assert.equal(messages[0].type, "binary-begin");
    if (messages[0].type === "binary-begin") {
      assert.equal(messages[0].batch.properties, undefined);
      assert.equal(messages[0].batch.featureIds, undefined);
    }
    const chunks = messages.filter((message) => message.type === "binary-properties");
    assert.deepEqual(
      chunks.map((chunk) => chunk.properties?.length),
      [2000, 2000, 1],
    );
    assert.deepEqual(
      chunks.map((chunk) => chunk.featureIds?.length),
      [2000, 2000, 1],
    );
    assert.equal(messages.at(-1)?.type, "build");
    session({ type: "tile", requestId: 1, layerId: "chunked", z: 0, x: 0, y: 0 });
    assert.deepEqual(response, encodeTile(buildTileIndexFromBinary(withIds, options), 0, 0, 0));
    assert.equal(batch.coordinates.length, batch.featureCount * 2, "store buffers remain attached");

    messages.length = 0;
    let checks = 0;
    await host.buildBinary("cancelled", 2, withIds, options, () => ++checks === 1);
    assert.deepEqual(
      messages.map((message) => message.type),
      ["binary-begin", "binary-properties"],
    );
  });

  it("builds tile index from GeoArrowBatch with identical tiles to GeoJSONVT", () => {
    const batch = pointGridBatch(500);
    const fc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: Array.from({ length: 500 }, (_, i) => ({
        type: "Feature",
        properties: { idx: i, label: `Point_${i}` },
        geometry: {
          type: "Point",
          coordinates: [(i % 100) * 0.001, Math.floor(i / 100) * 0.001],
        },
      })),
    };

    const options = { cluster: false, clusterRadius: 50, clusterMaxZoom: 16 };
    const binaryIndex = buildTileIndexFromBinary(batch, options);
    const standardIndex = buildTileIndex(fc, options);

    const binaryTileBytes = encodeTile(binaryIndex, 0, 0, 0);
    const standardTileBytes = encodeTile(standardIndex, 0, 0, 0);

    assert.ok(binaryTileBytes.byteLength > 0, "binary tile should not be empty");
    assert.equal(
      binaryTileBytes.byteLength,
      standardTileBytes.byteLength,
      "encoded binary tile size should match standard GeoJSONVT",
    );

    const decoded = new VectorTile(new Pbf(binaryTileBytes));
    assert.ok(decoded.layers.data, "layer 'data' should exist in encoded MVT tile");
    assert.equal(decoded.layers.data.length, 500, "all 500 points should be present in tile");
  });

  it("serves binary GeoArrow vector tiles via geolibre-gjvt protocol", async () => {
    const handler = protocolHandler();
    const layerId = "geoarrow-test-layer-1";
    const batch = pointGridBatch(100);

    const rebuilt = registerGeoJsonVtSource(layerId, batch, {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 16,
    });
    assert.equal(rebuilt, true);

    const abort = new AbortController();
    const result = await handler({ url: `geolibre-gjvt://${layerId}/0/0/0` }, abort);
    assert.ok(result.data.byteLength > 0);

    const tile = new VectorTile(new Pbf(result.data));
    assert.equal(tile.layers.data.length, 100);

    // Unchanged batch reference reuses index
    const rebuiltSame = registerGeoJsonVtSource(layerId, batch, {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 16,
    });
    assert.equal(rebuiltSame, false);

    unregisterGeoJsonVtSource(layerId);
    const afterDrop = await handler({ url: `geolibre-gjvt://${layerId}/0/0/0` }, abort);
    assert.equal(afterDrop.data.byteLength, 0, "dropped layer serves empty tile");
  });

  it("handles polygon GeoArrow batch with inner holes", () => {
    // 1 polygon with 2 rings
    const coordinates = new Float64Array([
      0, 0, 10, 0, 10, 10, 0, 10, 0, 0, 2, 2, 4, 2, 4, 4, 2, 4, 2, 2,
    ]);
    const ringOffsets = new Int32Array([0, 5, 10]);
    const geomOffsets = new Int32Array([0, 2]);

    const batch: GeoArrowBatch = {
      geometryType: "Polygon",
      coordinates,
      coordDimensions: 2,
      geomOffsets,
      ringOffsets,
      featureCount: 1,
      properties: [{ name: "PolygonHole" }],
    };

    const options = { cluster: false, clusterRadius: 50, clusterMaxZoom: 16 };
    const index = buildTileIndexFromBinary(batch, options);
    const tileBytes = encodeTile(index, 0, 0, 0);

    assert.ok(tileBytes.byteLength > 0);
    const decoded = new VectorTile(new Pbf(tileBytes));
    assert.equal(decoded.layers.data.length, 1);
    assert.equal(decoded.layers.data.feature(0).properties.name, "PolygonHole");
  });

  it("handles empty and zero-feature GeoArrowBatch without errors", () => {
    const emptyBatch: GeoArrowBatch = {
      geometryType: "Point",
      coordinates: new Float64Array(0),
      coordDimensions: 2,
      featureCount: 0,
    };
    const options = { cluster: false, clusterRadius: 50, clusterMaxZoom: 16 };
    const index = buildTileIndexFromBinary(emptyBatch, options);
    const tileBytes = encodeTile(index, 0, 0, 0);
    assert.equal(tileBytes.byteLength, 0);
  });

  it("executes binary tile session in Worker simulation", async () => {
    const postedMessages: unknown[] = [];
    const session = createTileIndexSession(
      (msg) => postedMessages.push(msg),
      (cb) => setTimeout(cb, 0),
    );

    const batch = pointGridBatch(10);
    const options = { cluster: false, clusterRadius: 50, clusterMaxZoom: 16 };

    // Send binary message
    session({
      type: "binary",
      layerId: "worker-binary-layer",
      generation: 1,
      options,
      batch,
    });

    // Request tile
    session({
      type: "tile",
      requestId: 99,
      layerId: "worker-binary-layer",
      z: 0,
      x: 0,
      y: 0,
    });

    await new Promise((r) => setTimeout(r, 20));

    assert.equal(postedMessages.length, 1);
    const response = postedMessages[0] as { type: string; requestId: number; data: ArrayBuffer };
    assert.equal(response.type, "tile");
    assert.equal(response.requestId, 99);
    assert.ok(response.data.byteLength > 0);

    const decoded = new VectorTile(new Pbf(response.data));
    assert.equal(decoded.layers.data.length, 10);
  });

  it("posts columnar GeoArrowBatch in a single binary message without row-property chunking", async () => {
    const messages: TileWorkerRequest[] = [];
    let response: ArrayBuffer | undefined;
    const session = createTileIndexSession(
      (message) => {
        response = message.data;
      },
      (run) => run(),
    );
    const worker = {
      addEventListener() {},
      postMessage(message: TileWorkerRequest) {
        messages.push(message);
        session(message);
      },
      terminate() {},
    } as unknown as Worker;
    const host = new TileWorkerHost(worker);
    const fc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: Array.from({ length: 3000 }, (_, i) => ({
        type: "Feature",
        properties: { cat: i % 4 === 0 ? "A" : "B", score: i * 1.25, active: i % 2 === 0 },
        geometry: { type: "Point", coordinates: [(i % 60) * 0.01, Math.floor(i / 60) * 0.01] },
      })),
    };
    const batch = featureCollectionToGeoArrow(fc, { columnar: true });
    assert.ok(batch?.columns);
    assert.equal(batch.properties, undefined);

    const options = { cluster: false, clusterRadius: 50, clusterMaxZoom: 14 };
    await host.buildBinary("columnar-one-shot", 1, batch, options, () => true);

    assert.deepEqual(
      messages.map((m) => m.type),
      ["binary"],
      "columnar batch without featureIds should transfer in a single binary message",
    );

    session({ type: "tile", requestId: 7, layerId: "columnar-one-shot", z: 0, x: 0, y: 0 });
    assert.ok(response && response.byteLength > 0);
    const decoded = new VectorTile(new Pbf(response));
    assert.equal(decoded.layers.data.length, 3000);
    assert.equal(decoded.layers.data.feature(0).properties.cat, "A");
    assert.equal(decoded.layers.data.feature(1).properties.cat, "B");
    assert.equal(decoded.layers.data.feature(1).properties.score, 1.25);
    assert.equal(decoded.layers.data.feature(0).properties.active, true);
    assert.equal(decoded.layers.data.feature(1).properties.active, false);
  });

  it("encodes MultiLineString and MultiPolygon columnar batches directly to valid MVT v2 tiles", () => {
    const multiPolyFc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "IslandGroup", rank: 7 },
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [0, 0],
                  [10, 0],
                  [10, 10],
                  [0, 10],
                  [0, 0],
                ],
                [
                  [3, 3],
                  [5, 3],
                  [5, 5],
                  [3, 5],
                  [3, 3],
                ],
              ],
              [
                [
                  [20, 20],
                  [30, 20],
                  [30, 30],
                  [20, 30],
                  [20, 20],
                ],
              ],
            ],
          },
        },
      ],
    };
    const mpBatch = featureCollectionToGeoArrow(multiPolyFc, { columnar: true });
    assert.ok(mpBatch);
    const mpIndex = buildTileIndexFromBinary(mpBatch, {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 16,
    });
    const mpTile = encodeTile(mpIndex, 0, 0, 0);
    assert.ok(mpTile.byteLength > 0);
    const decodedPoly = new VectorTile(new Pbf(mpTile));
    assert.equal(decodedPoly.layers.data.version, 2);
    assert.equal(decodedPoly.layers.data.length, 1);
    const polyFeature = decodedPoly.layers.data.feature(0);
    assert.equal(polyFeature.properties.name, "IslandGroup");
    assert.equal(polyFeature.properties.rank, 7);
    const rings = polyFeature.loadGeometry();
    assert.equal(rings.length, 3, "expected 2 exterior rings and 1 hole");
    const ringArea = (ring: DecodedPoint[]) => {
      let sum = 0;
      for (let i = 0; i < ring.length - 1; i++) {
        sum += ring[i].x * ring[i + 1].y - ring[i + 1].x * ring[i].y;
      }
      return sum;
    };
    assert.ok(ringArea(rings[0]) > 0, "first polygon exterior must be CW in screen space");
    assert.ok(ringArea(rings[1]) < 0, "hole ring must be CCW in screen space");
    assert.ok(ringArea(rings[2]) > 0, "second polygon exterior must be CW in screen space");

    const multiLineFc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { highway: "motorway" },
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [-10, 10],
                [10, 10],
              ],
              [
                [-10, 20],
                [10, 20],
              ],
            ],
          },
        },
      ],
    };
    const mlBatch = featureCollectionToGeoArrow(multiLineFc, { columnar: true });
    assert.ok(mlBatch);
    const mlIndex = buildTileIndexFromBinary(mlBatch, {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 16,
    });
    const mlTile = encodeTile(mlIndex, 1, 1, 0);
    assert.ok(mlTile.byteLength > 0);
    const decodedLine = new VectorTile(new Pbf(mlTile));
    assert.equal(decodedLine.layers.data.version, 2);
    assert.equal(decodedLine.layers.data.length, 1);
    const lineFeature = decodedLine.layers.data.feature(0);
    assert.equal(lineFeature.properties.highway, "motorway");
    const lineParts = lineFeature.loadGeometry();
    assert.equal(lineParts.length, 2, "expected 2 separate line parts");
  });

  it("includes buffered world copies at the antimeridian without duplicating 0 degrees at z0", () => {
    const fc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "east-seam" },
          geometry: { type: "Point", coordinates: [179, 0] },
        },
        {
          type: "Feature",
          properties: { name: "prime" },
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    };
    const batch = featureCollectionToGeoArrow(fc, { columnar: true });
    assert.ok(batch);
    const index = buildTileIndexFromBinary(batch, {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 16,
    });

    // At z=1, x=0, y=0 (west tile), 179 deg must appear in the west buffer (x < 0).
    const westTile = new VectorTile(new Pbf(encodeTile(index, 1, 0, 0)));
    const westNames = Array.from(
      { length: westTile.layers.data.length },
      (_, i) => westTile.layers.data.feature(i).properties.name,
    );
    assert.ok(westNames.includes("east-seam"));

    // At z=0, 179 deg has its primary copy + wrapped west-buffer copy; 0 deg appears once.
    const z0Tile = new VectorTile(new Pbf(encodeTile(index, 0, 0, 0)));
    const z0Names = Array.from(
      { length: z0Tile.layers.data.length },
      (_, i) => z0Tile.layers.data.feature(i).properties.name,
    );
    assert.equal(z0Names.filter((n) => n === "prime").length, 1);
    assert.equal(z0Names.filter((n) => n === "east-seam").length, 2);
  });

  it("encodes numbers outside the safe integer range as MVT doubles and resets dict codes per tile", () => {
    const fc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { huge: 1e30, negHuge: -1e30, cat: "west" },
          geometry: { type: "Point", coordinates: [-90, 20] },
        },
        {
          type: "Feature",
          properties: { huge: 42, negHuge: -7, cat: "east" },
          geometry: { type: "Point", coordinates: [90, 20] },
        },
      ],
    };
    const batch = featureCollectionToGeoArrow(fc, { columnar: true });
    assert.ok(batch);
    const index = buildTileIndexFromBinary(batch, {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 16,
    });

    const west = new VectorTile(new Pbf(encodeTile(index, 1, 0, 0)));
    assert.equal(west.layers.data.feature(0).properties.huge, 1e30);
    assert.equal(west.layers.data.feature(0).properties.negHuge, -1e30);
    assert.equal(west.layers.data.feature(0).properties.cat, "west");

    const east = new VectorTile(new Pbf(encodeTile(index, 1, 1, 0)));
    assert.equal(east.layers.data.feature(0).properties.huge, 42);
    assert.equal(east.layers.data.feature(0).properties.negHuge, -7);
    assert.equal(east.layers.data.feature(0).properties.cat, "east");
  });

  it("skips interior holes when a polygon exterior ring collapses to zero area", () => {
    const fc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { id: 1 },
          geometry: {
            type: "Polygon",
            coordinates: [
              // Degenerate zero-area exterior ring
              [
                [0, 0],
                [10, 0],
                [5, 0],
                [0, 0],
              ],
              // Non-degenerate hole ring that must not be emitted without an exterior
              [
                [2, 2],
                [4, 2],
                [4, 4],
                [2, 4],
                [2, 2],
              ],
            ],
          },
        },
      ],
    };
    const batch = featureCollectionToGeoArrow(fc, { columnar: true });
    assert.ok(batch);
    const index = buildTileIndexFromBinary(batch, {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 16,
    });
    assert.equal(encodeTile(index, 0, 0, 0).byteLength, 0);
  });

  it("handles GeoArrow-only layers in getLayerBounds, hasTextMarkerFeatures, and prepareKmlFeatureIcons", () => {
    clearVectorDatasets();
    const fc: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {
            [GEOMAN_SHAPE_PROPERTY]: TEXT_MARKER_SHAPE,
            [KML_ICON_URL_PROPERTY]: "https://example.com/pin.png",
          },
          geometry: { type: "Point", coordinates: [179, 10] },
        },
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: [-179, 12] },
        },
      ],
    };
    const batch = featureCollectionToGeoArrow(fc, { columnar: true });
    assert.ok(batch);
    const datasetId = registerVectorDataset(batch);
    const layer: GeoLibreLayer = {
      id: "geoarrow-only",
      name: "GeoArrow Only",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: {},
      datasetId,
    };

    assert.deepEqual(getLayerBounds(layer), [179, 10, 181, 12]);
    assert.equal(hasTextMarkerFeatures(batch), true);
    assert.equal(hasTextMarkerFeatures(undefined), false);
    const iconExpr = prepareKmlFeatureIcons(batch, "");
    assert.ok(Array.isArray(iconExpr));
    assert.equal(prepareKmlFeatureIcons(undefined, ""), null);
    clearVectorDatasets();
  });
});
