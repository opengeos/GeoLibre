import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  clearVectorDatasets,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  type GeoLibreLayer,
} from "@geolibre/core";
import * as deckLayers from "@deck.gl/layers";
import {
  buildGeoArrowBinaryData,
  buildGeoArrowDeckLayerDescriptor,
  canRenderLayerWithGeoArrowDeck,
  evaluateGeoArrowBrushMask,
  parseCssColorRgba,
  type GeoArrowDeckLayerDescriptor,
  type GeoArrowDeckOverlayHost,
} from "../packages/map/src/geoarrow-deck-layer";
import { MapController } from "../packages/map/src/map-controller";
import { instantiateGeoArrowDeckLayer } from "../packages/plugins/src/plugins/shared-deck-overlay";

function triangleAreaSum(coords: Float64Array, dim: 2 | 3, triangles: Uint32Array): number {
  let area = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i];
    const b = triangles[i + 1];
    const c = triangles[i + 2];
    const ax = coords[a * dim];
    const ay = coords[a * dim + 1];
    const bx = coords[b * dim];
    const by = coords[b * dim + 1];
    const cx = coords[c * dim];
    const cy = coords[c * dim + 1];
    area += Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) * 0.5;
  }
  return area;
}

function createFakeMapForController() {
  const sources = new Map<string, unknown>();
  const layers = new Map<string, { id: string; type: string; source?: string }>();
  const map = {
    getStyle: () => ({ layers: [...layers.values()] }),
    getLayersOrder: () => [...layers.keys()],
    getLayer: (id: string) => layers.get(id),
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, spec: unknown) => {
      sources.set(id, spec);
    },
    removeSource: (id: string) => {
      sources.delete(id);
    },
    addLayer: (spec: { id: string; type: string; source?: string }) => {
      layers.set(spec.id, spec);
    },
    removeLayer: (id: string) => {
      layers.delete(id);
    },
    moveLayer: () => {},
    getZoom: () => 5,
    getTerrain: () => null,
    setTerrain: () => {},
    on: () => {},
    off: () => {},
    once: () => {},
    triggerRepaint: () => {},
    remove: () => {},
    stop: () => {},
  };
  return { map, sources, layers };
}

describe("geoarrow-deck-layer", () => {
  it("parses hex and rgba CSS colors with optional opacity override", () => {
    assert.deepEqual(parseCssColorRgba("#f0a"), [255, 0, 170, 255]);
    assert.deepEqual(parseCssColorRgba("#3b82f6", 0.5), [59, 130, 246, 128]);
    assert.deepEqual(parseCssColorRgba("rgba(10, 20, 30, 0.5)"), [10, 20, 30, 128]);
  });

  it("shares batch.coordinates zero-copy for Points and applies graduated colors + filter mask", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-122.4, 37.7] },
            properties: { mag: 1.0, region: "west" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-73.9, 40.7] },
            properties: { mag: 5.0, region: "east" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [139.7, 35.6] },
            properties: { mag: 9.0, region: "asia" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    const mask = evaluateGeoArrowBrushMask(batch, [
      { kind: "range", field: "mag", min: 2, max: 10 },
      { kind: "category", field: "region", values: ["east", "asia"] },
    ]);
    assert.deepEqual([...mask], [0, 1, 1]);

    const descriptor = buildGeoArrowDeckLayerDescriptor("quakes-gpu", batch, {
      filterMask: mask,
      graduated: {
        field: "mag",
        stops: [
          { value: 1, color: "#0000ff" },
          { value: 9, color: "#ff0000" },
        ],
      },
      style: { fillOpacity: 1, circleRadius: 7 },
    });

    assert.equal(descriptor.layerType, "ScatterplotLayer");
    assert.equal(descriptor.opacity, 1);
    assert.equal(descriptor.visible, true);
    assert.equal(descriptor.positionFormat, "XY");
    assert.equal(descriptor.data.kind, "points");
    // Zero-copy guarantee: same Float64Array reference as batch.coordinates!
    assert.equal(descriptor.data.attributes.getPosition.value, batch.coordinates);
    assert.equal(descriptor.data.length, 3);
    // Feature 0 is filtered out -> alpha 0
    assert.equal(descriptor.data.attributes.getFillColor.value[3], 0);
    // Feature 1 is halfway between blue (#0000ff) and red (#ff0000)
    assert.equal(descriptor.data.attributes.getFillColor.value[4], 128);
    assert.equal(descriptor.data.attributes.getFillColor.value[6], 128);
    assert.equal(descriptor.data.attributes.getFillColor.value[7], 255);
    // Feature 2 is full red
    assert.equal(descriptor.data.attributes.getFillColor.value[8], 255);
    assert.equal(descriptor.data.attributes.getFillColor.value[10], 0);
    assert.deepEqual([...descriptor.data.attributes.getFilterValue!.value], [0, 1, 1]);

    const liveLayer = instantiateGeoArrowDeckLayer({ layers: deckLayers }, descriptor);
    assert.equal(liveLayer.id, "quakes-gpu");
    assert.equal(liveLayer instanceof deckLayers.ScatterplotLayer, true);
  });

  it("rejects null, empty-string, and boolean values in numeric range predicates", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0, 0] },
            properties: { x: "0" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [1, 1] },
            properties: { x: null },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [2, 2] },
            properties: { x: "" },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [3, 3] },
            properties: { x: false },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);
    const mask = evaluateGeoArrowBrushMask(batch, [{ kind: "range", field: "x", min: 0, max: 1 }]);
    assert.deepEqual([...mask], [1, 0, 0, 0]);
  });

  it("applies strokeOpacity, _pathType, and strokeWidthUnit to classified PathLayer descriptors", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [-5, 0],
                [5, 0],
              ],
            },
            properties: { kind: "highway" },
          },
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [10, 10],
                [11, 11],
              ],
            },
            properties: { kind: "trail" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    // Line crossing [-1, -1, 1, 1] with both vertices outside it must pass bbox overlap!
    const mask = evaluateGeoArrowBrushMask(batch, [{ kind: "bbox", bounds: [-1, -1, 1, 1] }]);
    assert.deepEqual([...mask], [1, 0]);

    const descriptor = buildGeoArrowDeckLayerDescriptor("roads", batch, {
      categorized: {
        field: "kind",
        colors: { highway: "#ff0000", trail: "#00ff00" },
      },
      style: { fillOpacity: 0, strokeOpacity: 0.5, strokeWidth: 25, strokeWidthUnit: "meters" },
    });

    assert.equal(descriptor.layerType, "PathLayer");
    assert.equal(descriptor.widthUnits, "meters");
    assert.equal(descriptor._pathType, "open");
    assert.equal(descriptor.opacity, 1);
    assert.equal(descriptor.data.kind, "paths");
    assert.equal(descriptor.data.length, 2);
    assert.deepEqual([...descriptor.data.startIndices], [0, 2, 4]);
    assert.equal(descriptor.data.attributes.getPath.value, batch.coordinates);
    // Uses strokeOpacity (0.5 -> alpha 128), NOT fillOpacity (0)!
    assert.equal(descriptor.data.attributes.getColor.value[0], 255);
    assert.equal(descriptor.data.attributes.getColor.value[3], 128);

    const liveLayer = instantiateGeoArrowDeckLayer({ layers: deckLayers }, descriptor);
    assert.equal(liveLayer instanceof deckLayers.PathLayer, true);
  });

  it("builds deck.gl BinaryFeatureCollection GeoJsonLayer for polygons with holes and evaluates antimeridian bbox masks", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [178, 0],
                  [179, 0],
                  [179, 1],
                  [178, 1],
                  [178, 0],
                ],
                [
                  [178.2, 0.2],
                  [178.8, 0.2],
                  [178.8, 0.8],
                  [178.2, 0.8],
                  [178.2, 0.2],
                ],
              ],
            },
            properties: { name: "fiji" },
          },
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                  [0, 1],
                  [0, 0],
                ],
              ],
            },
            properties: { name: "gulf" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    const mask = evaluateGeoArrowBrushMask(batch, [{ kind: "bbox", bounds: [175, -5, 185, 5] }]);
    assert.deepEqual([...mask], [1, 0]);

    const descriptor = buildGeoArrowDeckLayerDescriptor("polys", batch, {
      filterMask: mask,
      style: { strokeWidth: 25, strokeWidthUnit: "meters" },
    });
    assert.equal(descriptor.layerType, "GeoJsonLayer");
    assert.equal(descriptor.lineWidthUnits, "meters");
    assert.equal(descriptor.positionFormat, "XY");
    assert.equal(descriptor.data.kind, "polygons");
    assert.equal(descriptor.data.shape, "binary-feature-collection");
    assert.equal(descriptor.data.length, 2);
    assert.deepEqual([...descriptor.data.startIndices], [0, 10, 15]);
    assert.deepEqual([...descriptor.data.ringIndices], [0, 5, 10, 15]);
    // Zero-copy guarantee: positions.value is the exact batch.coordinates reference!
    assert.equal(descriptor.data.polygons.positions.value, batch.coordinates);
    assert.equal(descriptor.data.polygons.attributes.getWidth.value[0], 25);
    assert.equal(descriptor.data.polygons.attributes.getLineWidth.value[0], 25);
    assert.equal(descriptor.data.polygons.triangles.value.length % 3, 0);
    assert.ok(descriptor.data.polygons.triangles.value.length > 0);

    // Total triangulated area must equal (1*1 - 0.6*0.6) + (1*1) = 0.64 + 1.0 = 1.64!
    const totalArea = triangleAreaSum(
      batch.coordinates,
      batch.coordDimensions,
      descriptor.data.triangles,
    );
    assert.ok(Math.abs(totalArea - 1.64) < 1e-9, `Expected area ~1.64, got ${totalArea}`);

    // Real @deck.gl/layers GeoJsonLayer accepts the binary descriptor cleanly!
    const liveLayer = instantiateGeoArrowDeckLayer({ layers: deckLayers }, descriptor);
    assert.equal(liveLayer.id, "polys");
    assert.equal(liveLayer instanceof deckLayers.GeoJsonLayer, true);
    assert.equal(buildGeoArrowBinaryData(batch).kind, "polygons");
  });

  it("triangulates concave MultiPolygons with multiple interior holes to exact area", () => {
    // Part 1: 10x10 outer square (area 100) with two 2x2 holes (area 4 each -> net 92)
    // Part 2: L-shaped concave polygon: 6x6 minus 3x3 corner (area 27)
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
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
                    [1, 1],
                    [3, 1],
                    [3, 3],
                    [1, 3],
                    [1, 1],
                  ],
                  [
                    [6, 6],
                    [8, 6],
                    [8, 8],
                    [6, 8],
                    [6, 6],
                  ],
                ],
                [
                  [
                    [20, 0],
                    [26, 0],
                    [26, 3],
                    [23, 3],
                    [23, 6],
                    [20, 6],
                    [20, 0],
                  ],
                ],
              ],
            },
            properties: { id: "complex-multi" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    const descriptor = buildGeoArrowDeckLayerDescriptor("multi-polys", batch);
    assert.equal(descriptor.layerType, "GeoJsonLayer");
    assert.equal(descriptor.data.kind, "polygons");
    assert.equal(descriptor.data.length, 2);

    const totalArea = triangleAreaSum(
      batch.coordinates,
      batch.coordDimensions,
      descriptor.data.triangles,
    );
    const expectedArea = 100 - 4 - 4 + (36 - 9); // 92 + 27 = 119
    assert.ok(
      Math.abs(totalArea - expectedArea) < 1e-9,
      `Expected area ${expectedArea}, got ${totalArea}`,
    );

    const liveLayer = instantiateGeoArrowDeckLayer({ layers: deckLayers }, descriptor);
    assert.equal(liveLayer instanceof deckLayers.GeoJsonLayer, true);
  });

  it("wires binary GeoArrow layers through MapController without GeoJSON materialization", () => {
    clearVectorDatasets();
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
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
            properties: { score: 10 },
          },
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [4, 0],
                  [6, 0],
                  [6, 2],
                  [4, 2],
                  [4, 0],
                ],
              ],
            },
            properties: { score: 90 },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);
    const datasetId = registerVectorDataset(batch);

    const baseLayer: GeoLibreLayer = {
      id: "geoarrow-layer-1",
      name: "Parcels",
      type: "geojson",
      source: {},
      visible: true,
      opacity: 0.8,
      style: {
        ...DEFAULT_LAYER_STYLE,
        fillColor: "#10b981",
        strokeColor: "#065f46",
        strokeWidth: 2,
      },
      metadata: {},
      datasetId,
    };

    assert.equal(canRenderLayerWithGeoArrowDeck(baseLayer, batch), true);

    const { map, sources } = createFakeMapForController();
    const controller = new MapController();
    (controller as unknown as { map: unknown; styleReady: boolean }).map = map;
    (controller as unknown as { map: unknown; styleReady: boolean }).styleReady = true;

    const syncedSnapshots: Array<readonly GeoArrowDeckLayerDescriptor[]> = [];
    const deckHost: GeoArrowDeckOverlayHost = {
      syncGeoArrowLayers(descriptors) {
        syncedSnapshots.push(descriptors);
      },
    };
    controller.setGeoArrowDeckHost(deckHost);

    // 1. Initial sync routes binary GeoArrow layer to deck host without creating any MapLibre source!
    controller.syncLayers([baseLayer]);
    assert.equal(sources.size, 0, "should not materialize GeoJSON into MapLibre sources");
    assert.equal(controller.getGeoArrowDeckDescriptors().length, 1);
    const first = controller.getGeoArrowDeckDescriptors()[0];
    assert.equal(first.id, "geoarrow-layer-1");
    assert.equal(first.layerType, "GeoJsonLayer");
    assert.equal(first.visible, true);
    assert.equal(first.opacity, 0.8);
    assert.equal(first.data.kind, "polygons");
    assert.equal(first.data.polygons.positions.value, batch.coordinates);

    // 2. Visibility + opacity update propagates cleanly
    const hiddenLayer: GeoLibreLayer = { ...baseLayer, visible: false, opacity: 0.4 };
    controller.syncLayers([hiddenLayer]);
    assert.equal(controller.getGeoArrowDeckDescriptors()[0].visible, false);
    assert.equal(controller.getGeoArrowDeckDescriptors()[0].opacity, 0.4);

    // 3. Linked-brush filter mask updates vertex alpha & filter value without touching store
    const visibleLayer: GeoLibreLayer = { ...baseLayer, visible: true, opacity: 1 };
    controller.syncLayers([visibleLayer]);
    const mask = evaluateGeoArrowBrushMask(batch, [
      { kind: "range", field: "score", min: 50, max: 100 },
    ]);
    controller.setGeoArrowFilterMask("geoarrow-layer-1", mask);
    const filteredDesc = controller.getGeoArrowDeckDescriptors()[0];
    assert.equal(filteredDesc.data.kind, "polygons");
    // Feature 0 vertices (0..4) filtered out -> alpha 0; Feature 1 vertices (5..9) visible -> alpha > 0
    assert.equal(filteredDesc.data.polygons.attributes.getFillColor.value[3], 0);
    assert.ok(filteredDesc.data.polygons.attributes.getFillColor.value[5 * 4 + 3] > 0);

    // 4. Story opacity fade updates GeoArrow deck descriptor and restores cleanly
    controller.setStoryLayerOpacity("geoarrow-layer-1", 0.25);
    assert.equal(controller.getGeoArrowDeckDescriptors()[0].opacity, 0.25);
    controller.restoreLayerStyles();
    assert.equal(controller.getGeoArrowDeckDescriptors()[0].opacity, 1);

    // 5. Removing layer clears deck host
    controller.syncLayers([]);
    assert.equal(controller.getGeoArrowDeckDescriptors().length, 0);
    assert.equal(syncedSnapshots.at(-1)?.length, 0);

    // 6. Re-add and verify destroy() clears deck host
    controller.syncLayers([visibleLayer]);
    assert.equal(controller.getGeoArrowDeckDescriptors().length, 1);
    controller.destroy();
    assert.equal(controller.getGeoArrowDeckDescriptors().length, 0);
    assert.equal(syncedSnapshots.at(-1)?.length, 0);
    clearVectorDatasets();
  });
});
