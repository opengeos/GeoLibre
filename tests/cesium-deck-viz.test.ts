import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { CZML_SOURCE_KIND, DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";
import type { FeatureCollection, LineString, Polygon } from "geojson";
import {
  COLOR_RANGE as REGISTRY_COLOR_RANGE,
  DEFAULT_DECK_VIZ_STYLE,
  listDeckVizLayerDefs,
} from "../packages/plugins/src/plugins/deckgl-viz/registry";
import { activateDeckViz } from "../packages/plugins/src/plugins/deckgl-viz/overlay";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";
import {
  aggregateBins,
  COLOR_RANGE,
  CONTOUR_LEVELS,
  DEFAULT_VIZ_STYLE,
  deckVizGlobeLayer,
  headingQuaternion,
  interpolateGreatCircle,
  isGlobeDeckVizLayer,
} from "../packages/map/src/cesium-deck-viz";
import { isCesiumSupportedLayerType } from "../packages/map/src/cesium-layer-sync";
import { imageBounds } from "../packages/map/src/cesium-layer-records";

// Deck.gl Layer builder records (issue #2261) are drawn on the Cesium globe by
// rewriting them into the GeoJSON or CZML records the globe already renders.

function vizLayer(
  layerKind: string,
  fieldMapping: Record<string, string | number>,
  data: { rows?: unknown[]; geojson?: FeatureCollection } = {},
  over: {
    style?: Record<string, unknown>;
    scenegraph?: Record<string, unknown>;
  } = {},
): GeoLibreLayer {
  return {
    id: `viz-${layerKind}`,
    name: `Viz ${layerKind}`,
    type: "deckgl-viz",
    source: { type: "deckgl-viz", ...(data.rows ? { data: data.rows } : {}) },
    visible: true,
    opacity: 1,
    style: {
      ...DEFAULT_LAYER_STYLE,
      fillColor: "#ff0000",
      circleRadius: 40,
      strokeWidth: 3,
    },
    geojson: data.geojson,
    metadata: {
      sourceKind: "deckgl-viz",
      customLayerType: layerKind,
      externalDeckLayer: true,
      identifiable: false,
      vizConfig: {
        layerKind,
        format: "csv-rows",
        fieldMapping,
        style: {
          color: "#3b82f6",
          radius: 40,
          cellSize: 1000,
          lineWidth: 2,
          extruded: true,
          elevationScale: 30,
          ...over.style,
        },
        ...(over.scenegraph ? { scenegraph: over.scenegraph } : {}),
      },
    },
  } as GeoLibreLayer;
}

const OD_MAPPING = {
  sourceLng: "lon1",
  sourceLat: "lat1",
  targetLng: "lon2",
  targetLat: "lat2",
};

describe("deckVizGlobeLayer", () => {
  it("draws scatterplot rows as points and skips rows without a position", () => {
    const layer = vizLayer(
      "scatterplot",
      { lng: 0, lat: 1 },
      {
        rows: [
          [-74, 40.7],
          [-73.9, 40.8],
          [null, 40],
          ["", ""],
        ],
      },
    );
    const derived = deckVizGlobeLayer(layer);
    assert.ok(derived);
    assert.equal(derived.type, "geojson");
    assert.equal(derived.id, layer.id);
    assert.deepEqual(
      derived.geojson?.features.map((f) => (f.geometry as { coordinates: number[] }).coordinates),
      [
        [-74, 40.7],
        [-73.9, 40.8],
      ],
    );
    // The Style panel's fill colour wins over the dialog's, as in 2D.
    assert.equal(derived.style.fillColor, "#ff0000");
    assert.equal(derived.style.circleRadius, 2);
    // The deck overlay markers are dropped, so no 2D path treats it as plugin-owned.
    assert.equal(derived.metadata.externalDeckLayer, undefined);
    assert.equal(derived.metadata.customLayerType, undefined);
    assert.equal(derived.metadata.sourceKind, undefined);
    assert.equal(isCesiumSupportedLayerType(derived), true);
  });

  it("returns the same derived record and data for an unchanged store record", () => {
    const layer = vizLayer("scatterplot", { lng: 0, lat: 1 }, { rows: [[1, 2]] });
    assert.equal(deckVizGlobeLayer(layer), deckVizGlobeLayer(layer));
    // An opacity drag makes a new store record over the same rows: the
    // FeatureCollection must be reused, or the globe reloads every tick.
    const faded = { ...layer, opacity: 0.5 };
    const a = deckVizGlobeLayer(layer);
    const b = deckVizGlobeLayer(faded);
    assert.notEqual(a, b);
    assert.equal(a?.geojson, b?.geojson);
    assert.equal(b?.opacity, 0.5);
  });

  it("labels text rows from the mapped column and hides the anchor dot", () => {
    const layer = vizLayer(
      "text",
      { lng: "longitude", lat: "latitude", text: "name" },
      { rows: [{ longitude: 2.35, latitude: 48.85, name: "Paris" }] },
    );
    const derived = deckVizGlobeLayer(layer);
    assert.ok(derived);
    const props = derived.geojson?.features[0].properties ?? {};
    assert.equal(props["geolibre:label"], "Paris");
    assert.equal(props.name, "Paris");
    assert.equal(derived.style.labels.enabled, true);
    assert.equal(derived.style.labels.field, "geolibre:label");
    assert.equal(derived.style.circleRadius, 0);
  });

  it("draws icon rows as pin markers in the layer colour", () => {
    const layer = vizLayer("icon", { lng: 0, lat: 1 }, { rows: [[10, 20]] });
    const derived = deckVizGlobeLayer(layer);
    assert.equal(derived?.style.markerEnabled, true);
    assert.equal(derived?.style.markerShape, "pin");
    assert.equal(derived?.style.markerColor, "#ff0000");
  });

  it("lifts arcs off the ground and keeps lines and great circles on it", () => {
    const rows = [{ lon1: 0, lat1: 0, lon2: 10, lat2: 0 }];
    const arc = deckVizGlobeLayer(vizLayer("arc", OD_MAPPING, { rows }));
    const coords = (arc?.geojson?.features[0].geometry as LineString).coordinates;
    assert.equal(coords.length, 33);
    assert.deepEqual(coords[0], [0, 0, 0]);
    assert.ok(Math.abs(coords[32][0] - 10) < 1e-9);
    assert.ok(coords[16][2] > 100_000, "the arc peaks well above the ground");
    assert.equal(arc?.style.strokeWidth, 3);

    for (const kind of ["line", "great-circle"]) {
      const flat = deckVizGlobeLayer(vizLayer(kind, OD_MAPPING, { rows }));
      assert.deepEqual((flat?.geojson?.features[0].geometry as LineString).coordinates, [
        [0, 0],
        [10, 0],
      ]);
    }
  });

  it("draws each trip's path as a static 2D line without its timestamps", () => {
    const layer = vizLayer(
      "trips",
      { path: "path", timestamps: "timestamps" },
      {
        rows: [
          {
            vendor: 1,
            path: [[0, 0, 5], [1, 1, 6], "bad"],
            timestamps: [0, 10, 20],
          },
          { vendor: 2, path: [[0, 0]], timestamps: [0] },
        ],
      },
    );
    const derived = deckVizGlobeLayer(layer);
    assert.equal(derived?.geojson?.features.length, 1);
    const feature = derived?.geojson?.features[0];
    assert.deepEqual((feature?.geometry as LineString).coordinates, [
      [0, 0],
      [1, 1],
    ]);
    assert.deepEqual(feature?.properties, { vendor: 1 });
  });

  it("aggregates hexagon rows into extruded, ramp-coloured bins", () => {
    const rows = [
      { lng: -122.4, lat: 37.78 },
      { lng: -122.4, lat: 37.78 },
      { lng: -122.4, lat: 37.78 },
      { lng: -121.0, lat: 37.0 },
    ];
    const derived = deckVizGlobeLayer(vizLayer("hexagon", { lng: "lng", lat: "lat" }, { rows }));
    assert.ok(derived);
    const features = derived.geojson?.features ?? [];
    assert.equal(features.length, 2);
    const values = features.map((f) => f.properties?.value).sort();
    assert.deepEqual(values, [1, 3]);
    const top = features.find((f) => f.properties?.value === 3);
    assert.equal(top?.properties?.["geolibre:color"], "#bd0026");
    assert.equal(top?.properties?.["geolibre:elevation"], 1000 * 30);
    assert.equal((top?.geometry as Polygon).coordinates[0].length, 7);
    assert.equal(derived.style.extrusionEnabled, true);
    assert.equal(derived.style.vectorStyleMode, "expression");
    assert.equal(derived.style.extrusionHeightExpression, '["get","geolibre:elevation"]');
  });

  it("keeps a flat grid at zero height when extrusion is off", () => {
    const layer = vizLayer(
      "grid",
      { lng: "lng", lat: "lat", weight: "w" },
      { rows: [{ lng: 0, lat: 0, w: 5 }] },
      { style: { extruded: false } },
    );
    const derived = deckVizGlobeLayer(layer);
    const props = derived?.geojson?.features[0].properties;
    assert.equal(props?.value, 5);
    assert.equal(props?.["geolibre:elevation"], 0);
    assert.equal(derived?.style.extrusionEnabled, false);
  });

  it("passes a GeoJSON viz through with its extrusion property", () => {
    const geojson: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { valuePerSqm: 12 },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
          },
        },
      ],
    };
    const derived = deckVizGlobeLayer(
      vizLayer("geojson", { elevation: "valuePerSqm" }, { geojson }),
    );
    assert.equal(derived?.geojson, geojson);
    assert.equal(derived?.style.extrusionEnabled, true);
    assert.equal(derived?.style.extrusionHeightProperty, "valuePerSqm");
  });

  it("places glTF models through a CZML document", () => {
    const layer = vizLayer(
      "scenegraph",
      { lng: "lng", lat: "lat", bearing: "heading", altitude: "alt" },
      { rows: [{ lng: -122.379, lat: 37.6213, heading: 90, alt: 100 }] },
      {
        scenegraph: {
          modelUrl: "https://example.com/plane.glb",
          sizeScale: 3000,
          sizeMinPixels: 0,
          bearing: 0,
          altitude: 5,
        },
      },
    );
    const derived = deckVizGlobeLayer(layer);
    assert.ok(derived);
    assert.equal(derived.metadata.sourceKind, CZML_SOURCE_KIND);
    const packets = derived.source.czmlData as Record<string, unknown>[];
    assert.equal(packets[0].id, "document");
    const model = packets[1].model as Record<string, unknown>;
    assert.equal(model.gltf, "https://example.com/plane.glb");
    assert.equal(model.scale, 3000);
    assert.equal(model.minimumPixelSize, 0);
    assert.deepEqual(
      (packets[1].position as { cartographicDegrees: number[] }).cartographicDegrees,
      [-122.379, 37.6213, 105],
    );
    assert.equal(isCesiumSupportedLayerType(derived), true);
  });

  it("leaves a model layer without a model URL undrawn", () => {
    const layer = vizLayer(
      "scenegraph",
      { lng: "lng", lat: "lat" },
      { rows: [{ lng: 0, lat: 0 }] },
      { scenegraph: { modelUrl: "" } },
    );
    assert.deepEqual(deckVizGlobeLayer(layer)?.source.czmlData, []);
  });

  it("extracts Marching Squares contour isolines at thresholds 1, 5, and 15", () => {
    const rows = [
      // Dense core with 16 points triggers all three thresholds (1, 5, 15).
      ...Array.from({ length: 16 }, () => ({ lng: -122.4, lat: 37.78 })),
      // Neighboring cluster with 6 points triggers thresholds 1 and 5.
      ...Array.from({ length: 6 }, () => ({ lng: -122.38, lat: 37.78 })),
      // Single outlier triggers threshold 1.
      { lng: -122.3, lat: 37.75 },
    ];
    const layer = vizLayer(
      "contour",
      { lng: "lng", lat: "lat" },
      { rows },
      { style: { cellSize: 1000 } },
    );
    assert.equal(isGlobeDeckVizLayer(layer), true);
    assert.equal(isCesiumSupportedLayerType(layer), true);
    const derived = deckVizGlobeLayer(layer);
    assert.ok(derived);
    assert.equal(derived.type, "geojson");
    assert.equal(derived.style.vectorStyleMode, "expression");
    assert.equal(derived.style.vectorStyleExpression, '["get","geolibre:color"]');
    assert.equal(derived.style.simpleStyleEnabled, true);

    const features = derived.geojson?.features ?? [];
    assert.ok(features.length >= 3, "expected isolines for all three thresholds");
    for (const f of features) {
      assert.equal(f.geometry.type, "LineString");
      assert.ok((f.geometry as LineString).coordinates.length >= 4);
    }

    for (const level of CONTOUR_LEVELS) {
      const matching = features.filter((f) => f.properties?.threshold === level.threshold);
      assert.ok(matching.length > 0, `expected contour at threshold ${level.threshold}`);
      assert.equal(matching[0].properties?.["geolibre:color"], level.color);
      assert.equal(matching[0].properties?.["stroke-width"], level.strokeWidth);
    }
    assert.equal(isCesiumSupportedLayerType(derived), true);
  });

  it("renders a heatmap as a draped PNG image layer from weighted 2D Gaussian KDE", () => {
    const rows = [
      [-74.0, 40.7, 5],
      [-73.95, 40.75, 10],
      [-73.9, 40.72, 2],
    ];
    const layer = vizLayer(
      "heatmap",
      { lng: 0, lat: 1, weight: 2 },
      { rows },
      { style: { radius: 30 } },
    );
    assert.equal(isGlobeDeckVizLayer(layer), true);
    assert.equal(isCesiumSupportedLayerType(layer), true);

    const derived = deckVizGlobeLayer(layer);
    assert.ok(derived);
    assert.equal(derived.type, "image");
    assert.equal(derived.source.type, "image");
    assert.equal(isCesiumSupportedLayerType(derived), true);

    const url = String(derived.source.url ?? "");
    assert.ok(url.startsWith("data:image/png;base64,"), "expected PNG data URL");

    // Verify the PNG bytes are well-formed and decompress cleanly via zlib.
    const pngBytes = Buffer.from(url.slice("data:image/png;base64,".length), "base64");
    assert.deepEqual([...pngBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(pngBytes.subarray(12, 16).toString("ascii"), "IHDR");
    const width = pngBytes.readUInt32BE(16);
    const height = pngBytes.readUInt32BE(20);
    assert.ok(width >= 16 && width <= 96);
    assert.ok(height >= 16 && height <= 96);
    const idatStart = 8 + 12 + 13;
    assert.equal(pngBytes.subarray(idatStart + 4, idatStart + 8).toString("ascii"), "IDAT");
    const idatLen = pngBytes.readUInt32BE(idatStart);
    const inflated = inflateSync(pngBytes.subarray(idatStart + 8, idatStart + 8 + idatLen));
    assert.equal(inflated.length, height * (1 + width * 4));
    // At least one pixel has non-zero alpha (the heat peak).
    let maxAlpha = 0;
    for (let y = 0; y < height; y += 1) {
      const rowStart = y * (1 + width * 4) + 1;
      for (let x = 0; x < width; x += 1) {
        const a = inflated[rowStart + x * 4 + 3];
        if (a > maxAlpha) maxAlpha = a;
      }
    }
    assert.ok(maxAlpha > 150, `expected vivid heat peak, got alpha ${maxAlpha}`);

    const bounds = derived.metadata.bounds as [number, number, number, number];
    assert.equal(bounds.length, 4);
    const [w, s, e, n] = bounds;
    assert.ok(w < -74.0 && e > -73.9 && s < 40.7 && n > 40.75);
    assert.deepEqual(derived.source.coordinates, [
      [w, n],
      [e, n],
      [e, s],
      [w, s],
    ]);

    // An opacity drag reuses the cached PNG data URL without re-encoding.
    const faded = deckVizGlobeLayer({ ...layer, opacity: 0.4 });
    assert.equal(faded?.source.url, derived.source.url);

    // Invalid rows yield null rather than a broken image layer.
    const empty = deckVizGlobeLayer(
      vizLayer("heatmap", { lng: 0, lat: 1 }, { rows: [[null, null]] }),
    );
    assert.equal(empty, null);
  });

  it("approximates screen-grid as flat ramp-coloured square bins sized to the data extent", () => {
    const rows = [
      [-74.0, 40.7, 1],
      [-74.0, 40.7, 2],
      [-73.9, 40.8, 1],
    ];
    const layer = vizLayer(
      "screen-grid",
      { lng: 0, lat: 1, weight: 2 },
      { rows },
      { style: { cellSize: 20, extruded: true } },
    );
    assert.equal(isGlobeDeckVizLayer(layer), true);
    assert.equal(isCesiumSupportedLayerType(layer), true);

    const derived = deckVizGlobeLayer(layer);
    assert.ok(derived);
    assert.equal(derived.type, "geojson");
    assert.equal(derived.style.extrusionEnabled, false);
    assert.equal(derived.style.vectorStyleMode, "expression");
    assert.equal(derived.style.vectorStyleExpression, '["get","geolibre:color"]');

    const features = derived.geojson?.features ?? [];
    assert.equal(features.length, 2);
    for (const f of features) {
      assert.equal(f.geometry.type, "Polygon");
      assert.equal((f.geometry as Polygon).coordinates[0].length, 5);
      assert.equal(f.properties?.["geolibre:elevation"], 0);
      assert.ok(COLOR_RANGE.includes(String(f.properties?.["geolibre:color"])));
    }

    // Single-point screen-grid falls back cleanly to a default cell size.
    const single = deckVizGlobeLayer(
      vizLayer("screen-grid", { lng: 0, lat: 1 }, { rows: [[0, 0]] }),
    );
    assert.equal(single?.geojson?.features.length, 1);

    // Antimeridian points 0.2 deg apart size cells to the short 0.2 deg span,
    // not 359.8 deg, and keep output coordinates inside [-180, 180].
    const antimeridian = deckVizGlobeLayer(
      vizLayer(
        "screen-grid",
        { lng: 0, lat: 1 },
        {
          rows: [
            [179.9, 0],
            [-179.9, 0],
          ],
        },
      ),
    );
    assert.ok(antimeridian);
    const amFeatures = antimeridian.geojson?.features ?? [];
    assert.equal(amFeatures.length, 2);
    for (const f of amFeatures) {
      const rings =
        f.geometry.type === "Polygon"
          ? f.geometry.coordinates
          : f.geometry.type === "MultiPolygon"
            ? f.geometry.coordinates.flat()
            : [];
      assert.ok(rings.length > 0);
      for (const ring of rings) {
        const lngs = ring.map((c) => c[0]);
        const widthDeg = Math.max(...lngs) - Math.min(...lngs);
        assert.ok(widthDeg < 0.05, `expected narrow antimeridian cell, got ${widthDeg}`);
        assert.ok(lngs.every((x) => x >= -180 && x <= 180));
      }
    }
  });

  it("handles polar latitudes, large finite weights, and wide bounds in heatmaps", () => {
    // Polar point above 85 deg produces a valid heatmap within [-90, 90].
    const polar = deckVizGlobeLayer(vizLayer("heatmap", { lng: 0, lat: 1 }, { rows: [[0, 86]] }));
    assert.ok(polar);
    const polarBounds = polar.metadata.bounds as [number, number, number, number];
    assert.ok(polarBounds[1] < 86 && polarBounds[3] > 86 && polarBounds[3] <= 90);

    // 16 collocated rows with weight 1e308 do not overflow Float64.
    const hugeRows = Array.from({ length: 16 }, () => [-74.0, 40.7, 1e308]);
    const huge = deckVizGlobeLayer(
      vizLayer("heatmap", { lng: 0, lat: 1, weight: 2 }, { rows: hugeRows }),
    );
    assert.ok(huge);
    assert.ok(String(huge.source.url ?? "").startsWith("data:image/png;base64,"));

    // Wide and global spans preserve exact bounds in imageBounds instead of
    // triggering the antimeridian corner inversion.
    const wideHeat = deckVizGlobeLayer(
      vizLayer(
        "heatmap",
        { lng: 0, lat: 1 },
        {
          rows: [
            [-120, 0],
            [0, 0],
            [120, 0],
          ],
        },
      ),
    );
    assert.ok(wideHeat);
    const wideBounds = wideHeat.metadata.bounds as [number, number, number, number];
    const wideResolved = imageBounds(wideHeat);
    assert.deepEqual(wideResolved, wideBounds);
    assert.ok(wideResolved![0] <= -120 && wideResolved![2] >= 120);

    const globalHeat = deckVizGlobeLayer(
      vizLayer(
        "heatmap",
        { lng: 0, lat: 1 },
        {
          rows: [
            [-150, 0],
            [-90, 0],
            [-30, 0],
            [30, 0],
            [90, 0],
            [150, 0],
          ],
        },
      ),
    );
    assert.ok(globalHeat);
    const globalResolved = imageBounds(globalHeat);
    assert.ok(globalResolved);
    assert.equal(globalResolved[0], -180);
    assert.equal(globalResolved[2], 180);

    // Points straddling the antimeridian ([179.9, 0] and [-179.9, 0]) use the
    // short wrapped longitude interval rather than a 360-degree raster.
    const antimeridianHeat = deckVizGlobeLayer(
      vizLayer(
        "heatmap",
        { lng: 0, lat: 1 },
        {
          rows: [
            [179.9, 0],
            [-179.9, 0],
          ],
        },
      ),
    );
    assert.ok(antimeridianHeat);
    const amBounds = antimeridianHeat.metadata.bounds as [number, number, number, number];
    assert.ok(
      amBounds[0] > 179 && amBounds[2] < -179,
      `expected wrapped antimeridian bounds, got ${amBounds.join(",")}`,
    );
    const amSpan = amBounds[2] + 360 - amBounds[0];
    assert.ok(amSpan < 1, `expected narrow antimeridian span (<1 deg), got ${amSpan}`);

    // Unwrapped longitudes outside [-180, 180] (e.g. 270 -> -90) normalize before
    // bounds calculation and splatting instead of collapsing to empty bounds.
    const unwrappedHeat = deckVizGlobeLayer(
      vizLayer("heatmap", { lng: 0, lat: 1 }, { rows: [[270, 0]] }),
    );
    assert.ok(unwrappedHeat);
    const unwrappedBounds = unwrappedHeat.metadata.bounds as [number, number, number, number];
    assert.ok(
      unwrappedBounds[0] < -90 && unwrappedBounds[2] > -90,
      `expected bounds around -90, got ${unwrappedBounds.join(",")}`,
    );
    assert.ok(unwrappedBounds[0] >= -180 && unwrappedBounds[2] <= 180);
  });

  it("supports and converts all 14 deck.gl registry layer kinds on the Cesium globe", () => {
    const defs = listDeckVizLayerDefs();
    assert.equal(defs.length, 14);
    const fixtureFor = (kind: string): GeoLibreLayer => {
      switch (kind) {
        case "geojson":
          return vizLayer(
            "geojson",
            {},
            {
              geojson: {
                type: "FeatureCollection",
                features: [
                  {
                    type: "Feature",
                    properties: {},
                    geometry: { type: "Point", coordinates: [0, 0] },
                  },
                ],
              },
            },
          );
        case "text":
          return vizLayer("text", { lng: 0, lat: 1, text: 2 }, { rows: [[0, 0, "Origin"]] });
        case "arc":
        case "line":
        case "great-circle":
          return vizLayer(
            kind,
            { sourceLng: 0, sourceLat: 1, targetLng: 2, targetLat: 3 },
            { rows: [[0, 0, 1, 1]] },
          );
        case "trips":
          return vizLayer(
            "trips",
            { path: 0, timestamps: 1 },
            {
              rows: [
                [
                  [
                    [0, 0],
                    [1, 1],
                  ],
                  [0, 10],
                ],
              ],
            },
          );
        case "contour":
          return vizLayer(
            "contour",
            { lng: 0, lat: 1, weight: 2 },
            {
              rows: [
                [0, 0, 5],
                [0.01, 0, 2],
                [0, 0.01, 2],
                [0.01, 0.01, 1],
              ],
            },
            { style: { cellSize: 500 } },
          );
        case "scenegraph":
          return vizLayer(
            "scenegraph",
            { lng: 0, lat: 1 },
            { rows: [[0, 0]] },
            {
              scenegraph: {
                modelUrl: "https://example.com/model.glb",
                sizeScale: 1,
                sizeMinPixels: 0,
                bearing: 0,
                altitude: 0,
              },
            },
          );
        default:
          return vizLayer(kind, { lng: 0, lat: 1 }, { rows: [[0, 0]] });
      }
    };
    for (const def of defs) {
      const layer = fixtureFor(def.kind);
      assert.equal(isGlobeDeckVizLayer(layer), true, def.kind);
      assert.equal(isCesiumSupportedLayerType(layer), true, def.kind);

      const derived = deckVizGlobeLayer(layer);
      assert.ok(derived, `${def.kind} should convert to a globe record`);
      if (def.kind === "heatmap") {
        assert.equal(derived.type, "image", def.kind);
        assert.ok(String(derived.source.url ?? "").startsWith("data:image/png;base64,"), def.kind);
      } else if (def.kind === "scenegraph") {
        assert.equal(derived.source.type, "czml", def.kind);
        assert.ok(
          Array.isArray(derived.source.czmlData) && derived.source.czmlData.length >= 2,
          def.kind,
        );
      } else {
        assert.equal(derived.type, "geojson", def.kind);
        assert.ok(
          (derived.geojson?.features.length ?? 0) > 0,
          `${def.kind} should emit at least one GeoJSON feature`,
        );
      }
    }
  });

  it("flags drawable viz kinds as globe-capable before conversion", () => {
    const layer = vizLayer("scatterplot", { lng: 0, lat: 1 }, { rows: [[0, 0]] });
    assert.equal(isCesiumSupportedLayerType(layer), true);
    // A record with no inline rows has nothing to rewrite, so it stays 2D-only.
    const empty = vizLayer("scatterplot", { lng: 0, lat: 1 });
    assert.equal(deckVizGlobeLayer(empty), null);
    assert.equal(isCesiumSupportedLayerType(empty), false);
    // A record with no viz config (a hand-edited project) stays 2D-only.
    assert.equal(
      isCesiumSupportedLayerType({
        ...layer,
        metadata: { sourceKind: "deckgl-viz" },
      }),
      false,
    );
  });
});

describe("deck viz globe geometry helpers", () => {
  it("interpolates along the great circle", () => {
    assert.deepEqual(interpolateGreatCircle([0, 0], [90, 0], 0.5), [45, 0]);
    const [lng, lat] = interpolateGreatCircle([-90, 45], [90, 45], 0.5);
    assert.ok(Math.abs(lat - 90) < 1e-9, `crosses the pole, got ${lng},${lat}`);
  });

  it("bins rows into square cells of the requested size", () => {
    // Two points ~500 m apart share a 1 km cell; one ~5 km away does not.
    const rows = [
      { x: 0.001, y: 0.001 },
      { x: 0.005, y: 0.001 },
      { x: 0.05, y: 0.001 },
    ];
    const bins = aggregateBins(rows, { lng: "x", lat: "y" }, 1000, false);
    assert.deepEqual(bins.map((b) => b.value).sort(), [1, 2]);
  });

  it("orients a model's nose along the bearing", () => {
    // At (0, 0) east is +Y and north is +Z in Earth-fixed coordinates; rotate
    // the model's +X axis by the quaternion and compare.
    const rotateX = ([x, y, z, w]: number[]) => [
      1 - 2 * (y * y + z * z),
      2 * (x * y + z * w),
      2 * (x * z - y * w),
    ];
    const close = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
    assert.ok(close(rotateX(headingQuaternion(0, 0, 0)), [0, 0, 1]), "bearing 0 faces north");
    assert.ok(close(rotateX(headingQuaternion(0, 0, 90)), [0, 1, 0]), "bearing 90 faces east");
  });
});

describe("deck viz constants mirrored from the plugin registry", () => {
  // @geolibre/map cannot import @geolibre/plugins, so these are copied by
  // hand; a drift would change the globe's look without failing anything else.
  it("matches the registry's style defaults", () => {
    assert.deepEqual(DEFAULT_VIZ_STYLE, DEFAULT_DECK_VIZ_STYLE);
  });

  it("matches the registry's aggregation colour ramp", () => {
    const hex = REGISTRY_COLOR_RANGE.map(
      (rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`,
    );
    assert.deepEqual([...COLOR_RANGE], hex);
  });
});

describe("deckgl-viz overlay on Cesium", () => {
  it("returns early without invoking getDeckGL when Cesium is the active renderer", async () => {
    let deckCalls = 0;
    const cesiumApp = {
      getMap: () => null,
      getMapboxMap: () => null,
      getArcgisView: () => null,
      getCesiumScene: () => ({ primary: true }),
      getDeckGL: async () => {
        deckCalls += 1;
        throw new Error("should not be called on Cesium");
      },
    } as unknown as GeoLibreAppAPI;

    await activateDeckViz(cesiumApp);
    assert.equal(deckCalls, 0);
  });
});
