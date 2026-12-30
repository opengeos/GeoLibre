import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createExpression, v8 } from "@maplibre/maplibre-gl-style-spec";
import {
  DEFAULT_LAYER_STYLE,
  LARGE_VECTOR_FEATURE_THRESHOLD,
  clearVectorDatasets,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  vectorCircleColorValue,
  type GeoArrowBatch,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  _GlobeViewport as GlobeViewport,
  LayerExtension,
  WebMercatorViewport,
  type Layer,
  type Viewport,
} from "@deck.gl/core";
import { GeoJsonLayer, PathLayer, ScatterplotLayer } from "@deck.gl/layers";
import type { Geometry } from "geojson";
import {
  buildGeoArrowBinaryData,
  buildGeoArrowDeckLayerDescriptor,
  buildGeoArrowDeckOptionsFromLayer,
  canRenderLayerWithGeoArrowDeck,
  evaluateGeoArrowBrushMask,
  parseCssColorRgba,
  resolveGeoArrowPickedFeature,
  setGeoArrowDeckOverlayHost,
  triangulatePolygonRingsInto,
  type GeoArrowDeckLayerDescriptor,
  type GeoArrowDeckOverlayHost,
} from "../packages/map/src/geoarrow-deck-layer";
import { MapController } from "../packages/map/src/map-controller";
import { instantiateGeoArrowDeckLayer } from "../packages/plugins/src/plugins/shared-deck-overlay";

const deckLayers = { GeoJsonLayer, PathLayer, ScatterplotLayer };
const deck = { core: { LayerExtension }, layers: deckLayers };

interface RenderedSublayer {
  readonly id: string;
  readonly props: {
    readonly data?: { startIndices?: Uint32Array; attributes?: { indices?: Uint32Array } };
    readonly extensions: readonly LayerExtension[];
    readonly parameters: Record<string, unknown>;
  };
}

/** The layers a `GeoJsonLayer` draws with, without a GPU to initialize it on. */
function renderGeoJsonSublayers(layer: Layer): RenderedSublayer[] {
  const live = layer as unknown as {
    props: Record<string, unknown>;
    state: Record<string, unknown>;
    updateState(params: Record<string, unknown>): void;
    renderLayers(): unknown[];
  };
  live.state = { layerProps: {}, features: {} };
  live.updateState({
    props: live.props,
    oldProps: {},
    changeFlags: {
      dataChanged: true,
      propsChanged: true,
      updateTriggersChanged: false,
      somethingChanged: true,
    },
  });
  return live.renderLayers().flat().filter(Boolean) as RenderedSublayer[];
}

function rgbHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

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

type Ring = Array<[number, number]>;

/**
 * A closed ring of `n` segments around (cx, cy), counter-clockwise unless
 * `clockwise`, starting `rotation` radians round.
 */
function circle(
  n: number,
  r: number,
  cx: number,
  cy: number,
  clockwise: boolean,
  rotation = 0,
): Ring {
  const ring: Ring = [];
  for (let i = 0; i <= n; i++) {
    const angle = rotation + ((clockwise ? -i : i) / n) * Math.PI * 2;
    ring.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]);
  }
  return ring;
}

function ringArea(ring: Ring): number {
  let twice = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    twice += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(twice) / 2;
}

/** The steps the ear clipper charges to recovery for a batch's first polygon. */
function recoveryStepsOf(batch: GeoArrowBatch): number {
  assert.ok(batch.geomOffsets && batch.ringOffsets);
  return triangulatePolygonRingsInto(
    batch.coordinates,
    batch.coordDimensions,
    batch.ringOffsets,
    batch.geomOffsets[0],
    batch.geomOffsets[1],
    [],
  );
}

/**
 * Asserts that a polygon's triangles cover its outer ring minus its holes,
 * without the recovery laps meant for tangled rings.
 */
function assertFillsExactArea(label: string, rings: Ring[]): void {
  const batch = featureCollectionToGeoArrow(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Polygon", coordinates: rings },
          properties: {},
        },
      ],
    },
    { columnar: true },
  );
  assert.ok(batch);
  const descriptor = buildGeoArrowDeckLayerDescriptor(label, batch);
  assert.equal(descriptor.data.kind, "polygons");
  const area = triangleAreaSum(batch.coordinates, batch.coordDimensions, descriptor.data.triangles);
  const expected = ringArea(rings[0]) - rings.slice(1).reduce((sum, r) => sum + ringArea(r), 0);
  assert.ok(
    Math.abs(area - expected) / expected < 1e-9,
    `${label}: expected area ${expected}, got ${area}`,
  );
  // Recovery steps come out of the budget that drops the rest of a tangled
  // ring, so a valid ring that spends any is on its way to losing fill.
  // This is an early warning, stricter than the fill check above: the ring
  // still filled, but steps spent here bring it closer to losing fill.
  const recovery = recoveryStepsOf(batch);
  assert.equal(
    recovery,
    0,
    `${label}: spent ${recovery} recovery steps meant for tangled rings; the fill is correct but at risk on larger rings`,
  );
}

function createFakeMapForController() {
  const sources = new Map<string, unknown>();
  const layers = new Map<string, { id: string; type: string; source?: string }>();
  const listeners = new Map<string, Set<() => void>>();
  let terrain: { source: string; exaggeration?: number } | null = null;
  const map = {
    getStyle: () => ({ layers: [...layers.values()] }),
    getLayersOrder: () => [...layers.keys()],
    getLayer: (id: string) => layers.get(id),
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, spec: unknown) => {
      const entry: Record<string, unknown> & { setData(next: unknown): void } = {
        ...(spec as Record<string, unknown>),
        setData(next: unknown) {
          entry.data = next;
        },
      };
      sources.set(id, entry);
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
    setPaintProperty: () => {},
    setLayoutProperty: () => {},
    setFilter: () => {},
    setLayerZoomRange: () => {},
    getPaintProperty: () => undefined,
    getLayoutProperty: () => undefined,
    getFilter: () => undefined,
    getZoom: () => 5,
    getTerrain: () => terrain,
    // Like MapLibre, announces every call: on, off and a new exaggeration.
    setTerrain: (next: typeof terrain) => {
      terrain = next;
      for (const listener of listeners.get("terrain") ?? []) listener();
    },
    on: (type: string, listener: () => void) => {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    off: (type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener);
    },
    once: () => {},
    triggerRepaint: () => {},
    remove: () => {},
    stop: () => {},
  };
  return { map, sources, layers, listeners };
}

/** A controller on a fake map, drawing one layer too large to keep in the store. */
function createLargeLayerController() {
  const batch = featureCollectionToGeoArrow(
    {
      type: "FeatureCollection",
      features: Array.from({ length: LARGE_VECTOR_FEATURE_THRESHOLD + 1 }, (_, index) => ({
        type: "Feature",
        geometry: {
          type: "Point",
          coordinates: [(index % 300) / 100, Math.floor(index / 300) / 100],
        },
        properties: { index },
      })),
    },
    { columnar: true },
  );
  assert.ok(batch);
  const layer: GeoLibreLayer = {
    id: "large",
    name: "Large",
    type: "geojson",
    source: {},
    visible: true,
    opacity: 1,
    style: DEFAULT_LAYER_STYLE,
    metadata: {},
    datasetId: registerVectorDataset(batch),
  };
  const fake = createFakeMapForController();
  const controller = new MapController();
  Object.assign(controller, { map: fake.map, styleReady: true });
  const published: string[][] = [];
  controller.setGeoArrowDeckHost({
    syncGeoArrowLayers: (descriptors) => published.push(descriptors.map(({ id }) => id)),
  });
  /** What draws the layer: deck.gl, MapLibre's layers, or (a fault) both or neither. */
  const drawnBy = () => ({
    deck: published.at(-1) ?? [],
    maplibre: [...fake.layers.values()].map(({ type }) => type),
    source: (fake.sources.get("source-large") as { type: string } | undefined)?.type,
  });
  return { ...fake, controller, layer, drawnBy };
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
    // Feature 1 (mag 5) is in the first class (1 <= mag < 9), so it takes that
    // stop's blue rather than a blend toward the next stop's red.
    assert.equal(descriptor.data.attributes.getFillColor.value[4], 0);
    assert.equal(descriptor.data.attributes.getFillColor.value[6], 255);
    assert.equal(descriptor.data.attributes.getFillColor.value[7], 255);
    // Feature 2 (mag 9) reaches the second class: red
    assert.equal(descriptor.data.attributes.getFillColor.value[8], 255);
    assert.equal(descriptor.data.attributes.getFillColor.value[10], 0);
    assert.deepEqual([...descriptor.data.attributes.getFilterValue!.value], [0, 1, 1]);

    const liveLayer = instantiateGeoArrowDeckLayer(deck, descriptor);
    assert.equal(liveLayer.id, "quakes-gpu");
    assert.equal(liveLayer instanceof deckLayers.ScatterplotLayer, true);
  });

  it("paints categorized aliases with the first valid saved color", () => {
    const values = ["A", " A", "A ", "B", " ", null];
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: values.map((zone, i) => ({
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [i, i] },
          properties: { zone },
        })),
      },
      { columnar: true },
    );
    assert.ok(batch);
    const layer: GeoLibreLayer = {
      id: "zones",
      name: "Zones",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: {
        ...DEFAULT_LAYER_STYLE,
        fillColor: "#000000",
        vectorStyleMode: "categorized",
        vectorStyleProperty: "zone",
        vectorStyleStops: [
          { value: "A", color: "#ff0000", aliases: [" A"] },
          { value: "A ", color: "#00ff00" },
          { value: "B", color: "#0000ff" },
        ],
      },
      metadata: {},
    };
    const options = buildGeoArrowDeckOptionsFromLayer(layer);
    const { data } = buildGeoArrowDeckLayerDescriptor(layer.id, batch, options);
    assert.equal(data.kind, "points");
    const colors = data.attributes.getFillColor.value;
    assert.deepEqual(
      values.map((_, i) => rgbHex(colors[i * 4], colors[i * 4 + 1], colors[i * 4 + 2])),
      ["#ff0000", "#ff0000", "#ff0000", "#0000ff", "#000000", "#000000"],
    );
  });

  it("paints graduated classes with the native step expression's colors", () => {
    const values = [-10, 0, 25, 49.9, 50, 74, 99.99, 100, 1000];
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: values.map((pop, i) => ({
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [i, i] },
          properties: { pop },
        })),
      },
      { columnar: true },
    );
    assert.ok(batch);
    // Stops as they can arrive from a hand-edited project or a style import:
    // unsorted, a numeric string, a repeated break, and colors that aren't
    // 6-digit hex. The native `step` drops those, CSS colors such as `#f0f`,
    // `red` and `rgb()` included, so this path must too: kept, they would
    // recolor 25, 49.9 and 99.99.
    const style = {
      ...DEFAULT_LAYER_STYLE,
      fillColor: "#888888",
      fillOpacity: 1,
      vectorStyleMode: "graduated" as const,
      vectorStyleProperty: " pop ",
      vectorStyleStops: [
        { value: 100, color: "#0000ff" },
        { value: "50", color: "#00ff00" },
        { value: 0, color: "#ff0000" },
        { value: 50, color: "#ffff00" },
        { value: 75, color: "not-a-color" },
        { value: 25, color: "rgb(0, 255, 255)" },
        { value: 80, color: "#f0f" },
        { value: 90, color: "red" },
      ],
    };
    const layer: GeoLibreLayer = {
      id: "pop",
      name: "Population",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style,
      metadata: {},
      geoarrow: batch,
    };
    assert.equal(canRenderLayerWithGeoArrowDeck(layer, batch), true);

    const compiled = createExpression(
      vectorCircleColorValue(style) as never,
      v8.paint_circle["circle-color"] as never,
    );
    assert.equal(compiled.result, "success");
    if (compiled.result !== "success") throw new Error("unreachable");
    const nativeHex = values.map((pop) => {
      const color = compiled.value.evaluate(
        { zoom: 0 } as never,
        { properties: { pop } } as never,
      ) as string | { r: number; g: number; b: number };
      if (typeof color === "string") return color.toLowerCase();
      return rgbHex(color.r * 255, color.g * 255, color.b * 255);
    });

    const options = buildGeoArrowDeckOptionsFromLayer(layer);
    assert.deepEqual(options.graduated?.stops, [
      { value: 0, color: "#ff0000" },
      { value: 50, color: "#00ff00" },
      { value: 100, color: "#0000ff" },
    ]);
    const { data } = buildGeoArrowDeckLayerDescriptor(layer.id, batch, options);
    assert.equal(data.kind, "points");
    const colors = data.attributes.getFillColor.value;
    const deckHex = values.map((_, i) =>
      rgbHex(colors[i * 4], colors[i * 4 + 1], colors[i * 4 + 2]),
    );

    assert.deepEqual(deckHex, nativeHex);
    assert.deepEqual(deckHex, [
      "#ff0000",
      "#ff0000",
      "#ff0000",
      "#ff0000",
      "#00ff00",
      "#00ff00",
      "#00ff00",
      "#0000ff",
      "#0000ff",
    ]);
  });

  it("leaves a graduated layer with fewer than two usable stops on its flat fill", () => {
    // Only 6-digit hex colors count, as in the native `step`, so a second
    // stop in another CSS color form leaves one usable stop as well.
    for (const color of ["not-a-color", "#00f", "blue", "rgb(0, 0, 255)"]) {
      const layer: GeoLibreLayer = {
        id: "one-class",
        name: "One class",
        type: "geojson",
        source: { type: "geojson" },
        visible: true,
        opacity: 1,
        metadata: {},
        style: {
          ...DEFAULT_LAYER_STYLE,
          vectorStyleMode: "graduated",
          vectorStyleProperty: "pop",
          vectorStyleStops: [
            { value: 10, color: "#0000ff" },
            { value: 20, color },
          ],
        },
      };
      // The native renderer falls back to the flat fill color here too.
      assert.equal(vectorCircleColorValue(layer.style), layer.style.fillColor, color);
      assert.equal(buildGeoArrowDeckOptionsFromLayer(layer).graduated, undefined, color);
    }
  });

  it("keeps the first of repeated graduated breaks and the flat fill for missing values", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [50, null, 10].map((pop, i) => ({
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [i, i] },
          properties: { pop },
        })),
      },
      { columnar: true },
    );
    assert.ok(batch);
    // Passed straight to the descriptor, as a caller of the exported option
    // might, rather than cleaned by core's graduatedStops first.
    const { data } = buildGeoArrowDeckLayerDescriptor("pop", batch, {
      graduated: {
        field: "pop",
        stops: [
          { value: 50, color: "#00ff00" },
          { value: 0, color: "#ff0000" },
          { value: 50, color: "#ffff00" },
        ],
      },
      style: { fillColor: "#888888", fillOpacity: 1 },
    });
    assert.equal(data.kind, "points");
    const colors = data.attributes.getFillColor.value;
    const hex = [0, 1, 2].map((i) => rgbHex(colors[i * 4], colors[i * 4 + 1], colors[i * 4 + 2]));
    assert.deepEqual(hex, ["#00ff00", "#888888", "#ff0000"]);
  });

  it("keeps the flat fill when direct graduated stops have fewer than two distinct breaks", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [5, 50].map((pop, i) => ({
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [i, i] },
          properties: { pop },
        })),
      },
      { columnar: true },
    );
    assert.ok(batch);
    for (const stops of [
      [{ value: 10, color: "#00ff00" }],
      [
        { value: 10, color: "#00ff00" },
        { value: 10, color: "#ff0000" },
      ],
      [
        { value: Number.NaN, color: "#ff0000" },
        { value: 10, color: "#00ff00" },
      ],
    ]) {
      const { data } = buildGeoArrowDeckLayerDescriptor("pop", batch, {
        graduated: { field: "pop", stops },
        style: { fillColor: "#888888", fillOpacity: 1 },
      });
      assert.equal(data.kind, "points");
      const colors = data.attributes.getFillColor.value;
      const hex = [0, 1].map((i) => rgbHex(colors[i * 4], colors[i * 4 + 1], colors[i * 4 + 2]));
      assert.deepEqual(hex, ["#888888", "#888888"]);
    }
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

    const liveLayer = instantiateGeoArrowDeckLayer(deck, descriptor);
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

    // Filtered descriptor omits masked feature 1's triangles (area 0.64 only) so masked polygons
    // cannot draw or occlude visible hits during picking; unfiltered binary data has full area 1.64!
    const filteredArea = triangleAreaSum(
      batch.coordinates,
      batch.coordDimensions,
      descriptor.data.triangles,
    );
    assert.ok(
      Math.abs(filteredArea - 0.64) < 1e-9,
      `Expected filtered area ~0.64, got ${filteredArea}`,
    );
    const unfilteredData = buildGeoArrowBinaryData(batch);
    assert.equal(unfilteredData.kind, "polygons");
    const totalArea = triangleAreaSum(
      batch.coordinates,
      batch.coordDimensions,
      unfilteredData.triangles,
    );
    assert.ok(Math.abs(totalArea - 1.64) < 1e-9, `Expected full area ~1.64, got ${totalArea}`);

    // Real @deck.gl/layers GeoJsonLayer binary update produces SolidPolygonLayer (with triangles)
    // and PathLayer (with ring startIndices) sublayers!
    const liveLayer = instantiateGeoArrowDeckLayer(deck, descriptor);
    assert.equal(liveLayer.id, "polys");
    assert.equal(liveLayer instanceof deckLayers.GeoJsonLayer, true);
    const sublayers = renderGeoJsonSublayers(liveLayer);
    const fillSub = sublayers.find((s) => s.id.endsWith("-polygons-fill"));
    const strokeSub = sublayers.find((s) => s.id.endsWith("-polygons-stroke"));
    assert.ok(fillSub, "expected SolidPolygonLayer fill sublayer");
    assert.ok(strokeSub, "expected PathLayer outline sublayer");
    assert.equal(fillSub.props.data?.attributes?.indices, descriptor.data.triangles);
    assert.deepEqual([...(strokeSub.props.data?.startIndices ?? [])], [0, 5, 10, 15]);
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

    const liveLayer = instantiateGeoArrowDeckLayer(deck, descriptor);
    assert.equal(liveLayer instanceof deckLayers.GeoJsonLayer, true);
  });

  it("caches polygon triangulation per batch and triangulates >=80-vertex concave rings with Z-order indexing", () => {
    // 100-vertex star-shaped concave polygon (50 outer peaks R=10, 50 inner valleys r=5)
    const numSpikes = 50;
    const starRing: Array<[number, number]> = [];
    for (let i = 0; i < numSpikes * 2; i += 1) {
      const angle = (i * Math.PI) / numSpikes;
      const radius = i % 2 === 0 ? 10 : 5;
      starRing.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
    }
    starRing.push([starRing[0][0], starRing[0][1]]);

    // Compute exact shoelace area of the star polygon
    let expectedStarArea = 0;
    for (let i = 0; i < starRing.length - 1; i += 1) {
      const [x1, y1] = starRing[i];
      const [x2, y2] = starRing[i + 1];
      expectedStarArea += x1 * y2 - x2 * y1;
    }
    expectedStarArea = Math.abs(expectedStarArea) * 0.5;

    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Polygon", coordinates: [starRing] },
            properties: { score: 10 },
          },
          // Degenerate collinear polygon (area 0) must not emit zero-area fan triangles
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [2, 0],
                  [3, 0],
                  [0, 0],
                ],
              ],
            },
            properties: { score: 20 },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    const desc1 = buildGeoArrowDeckLayerDescriptor("star", batch, {
      opacity: 1,
      style: { fillColor: "#2563eb" },
    });
    const desc2 = buildGeoArrowDeckLayerDescriptor("star", batch, {
      opacity: 0.4,
      filterMask: new Uint8Array([1, 0]),
      style: { fillColor: "#ef4444" },
    });
    assert.equal(desc1.data.kind, "polygons");
    assert.equal(desc2.data.kind, "polygons");

    // WeakMap topology cache reuses the exact same triangles buffer across style/mask updates
    assert.equal(desc1.data.triangles, desc2.data.triangles);
    assert.equal(desc1.data.polygons.triangles.value, desc2.data.polygons.triangles.value);

    const totalArea = triangleAreaSum(
      batch.coordinates,
      batch.coordDimensions,
      desc1.data.triangles,
    );
    assert.ok(
      Math.abs(totalArea - expectedStarArea) < 1e-6,
      `Expected star area ${expectedStarArea}, got ${totalArea}`,
    );
  });

  it("fills polygons whose bridged holes take many ear-clipping laps", () => {
    // A bridged hole leaves a long run of reflex vertices that every later lap
    // walks past, so these take 22 to 24 steps per vertex: more than the 16
    // per vertex the whole ring used to get, which left over a quarter of
    // each shape unfilled.
    const shapes: Array<[string, Ring[]]> = [
      ["annulus", [circle(64, 100, 0, 0, false), circle(120, 50, 0, 0, true)]],
      [
        "disc with four holes",
        [
          circle(400, 100, 0, 0, false),
          circle(120, 20, -40, 0, true),
          circle(120, 20, 40, 0, true),
          circle(120, 15, 0, 50, true),
          circle(120, 15, 0, -50, true),
        ],
      ],
    ];
    for (const [label, rings] of shapes) assertFillsExactArea(label, rings);
  });

  it("fills rings with over a hundred holes to their exact area", () => {
    // A lap that finds no ear is charged to the budget of 16 steps per vertex
    // that drops the rest of a tangled ring. A bridged ring is only weakly
    // simple, so it isn't proven that no valid one takes such a lap, and with
    // enough holes, laps like that would use the budget up and leave part of
    // the shape unfilled. assertFillsExactArea fails on the first step one
    // spends. A grid lines the holes' bridges up; random lakes don't.
    const grid: Ring[] = [circle(400, 1000, 0, 0, false)];
    for (let i = 0; i < 12; i++) {
      for (let j = 0; j < 12; j++) grid.push(circle(16, 30, (i - 5.5) * 90, (j - 5.5) * 90, true));
    }
    let seed = 2026;
    const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const lakes: Ring[] = [circle(1000, 1000, 0, 0, false)];
    for (let i = 0; i < 12; i++) {
      for (let j = 0; j < 12; j++) {
        // A radius of 6 to 24 and a nudge that keeps each lake inside its
        // 60-unit cell, 8 to 40 vertices, and a random start angle.
        const r = 6 + random() * 18;
        const slack = 60 - 2 * r - 4;
        const cx = (i - 5.5) * 60 + (random() - 0.5) * slack;
        const cy = (j - 5.5) * 60 + (random() - 0.5) * slack;
        lakes.push(circle(8 + Math.floor(random() * 33), r, cx, cy, true, random() * Math.PI * 2));
      }
    }
    assertFillsExactArea("disc with a grid of 144 holes", grid);
    assertFillsExactArea("disc with 144 random lakes", lakes);
  });

  it("keeps a tangled self-intersecting ring within the old cost cap", () => {
    // Laps that find no ear are for self-intersecting or degenerate rings, and
    // on a ring this tangled nearly every removal would cost one. Those laps
    // are charged to the old budget of 16 steps per vertex, so this stops
    // after 24 triangles (23 on main) instead of clipping all 3,000 vertices
    // in quadratic time (about 1,900 triangles and over half a second here
    // without the charge).
    let seed = 12345;
    const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const ring: Array<[number, number]> = [];
    for (let i = 0; i < 3000; i++) ring.push([random() * 100, random() * 100]);
    ring.push([ring[0][0], ring[0][1]]);
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          { type: "Feature", geometry: { type: "Polygon", coordinates: [ring] }, properties: {} },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);
    const descriptor = buildGeoArrowDeckLayerDescriptor("tangled", batch);
    assert.equal(descriptor.data.kind, "polygons");
    assert.ok(
      descriptor.data.triangles.length / 3 < 50,
      `expected an early stop, got ${descriptor.data.triangles.length / 3} triangles`,
    );
    // The stop comes from the recovery budget, which also shows that the
    // count the valid shapes are held to zero on is a real one.
    // The same budget the triangulator sets: 16 steps per distinct vertex.
    const budget = Math.max(16, (ring.length - 1) * 16);
    const recovery = recoveryStepsOf(batch);
    assert.ok(recovery > budget, `expected the recovery budget to run out, spent ${recovery}`);
  });

  it("carries point outline width, preserves __proto__ category, and rejects filtered or zoom-restricted layers", () => {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0, 0] },
            properties: { kind: "__proto__" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(batch);

    const pointDesc = buildGeoArrowDeckLayerDescriptor("pts", batch, {
      style: { strokeWidth: 4, strokeOpacity: 1 },
    });
    assert.equal(pointDesc.layerType, "ScatterplotLayer");
    assert.equal(pointDesc.getLineWidth, 4);
    assert.equal(pointDesc.lineWidthUnits, "pixels");

    const baseLayer: GeoLibreLayer = {
      id: "pts-layer",
      name: "Points",
      type: "geojson",
      source: {},
      visible: true,
      opacity: 1,
      style: {
        ...DEFAULT_LAYER_STYLE,
        vectorStyleMode: "categorized",
        vectorStyleProperty: "kind",
        vectorStyleStops: [{ value: "__proto__", color: "#00ff00" }],
      },
      metadata: { geoarrowDeck: true },
      geoarrow: batch,
    };
    const protoDesc = buildGeoArrowDeckLayerDescriptor(
      "pts-layer",
      batch,
      buildGeoArrowDeckOptionsFromLayer(baseLayer),
    );
    assert.equal(protoDesc.data.kind, "points");
    assert.equal(protoDesc.data.attributes.getFillColor.value[1], 255);

    // Active filters and restricted zoom range must decline the deck path even with geoarrowDeck: true
    assert.equal(canRenderLayerWithGeoArrowDeck(baseLayer, batch), true);
    assert.equal(
      canRenderLayerWithGeoArrowDeck(
        { ...baseLayer, filterExpression: ["==", "kind", "a"] },
        batch,
      ),
      false,
    );
    assert.equal(
      canRenderLayerWithGeoArrowDeck(
        { ...baseLayer, style: { ...baseLayer.style, minZoom: 6 } },
        batch,
      ),
      false,
    );
    assert.equal(
      canRenderLayerWithGeoArrowDeck(
        { ...baseLayer, style: { ...baseLayer.style, maxZoom: 12 } },
        batch,
      ),
      false,
    );
    assert.equal(
      canRenderLayerWithGeoArrowDeck(
        { ...baseLayer, style: { ...baseLayer.style, strokeDash: [4, 2] } },
        batch,
      ),
      false,
    );

    // resolveGeoArrowPickedFeature maps MultiLineString part indices via ringOffsets
    const multiLineBatch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "river-a",
            geometry: {
              type: "MultiLineString",
              coordinates: [
                [
                  [0, 0],
                  [1, 1],
                ],
                [
                  [2, 2],
                  [3, 3],
                ],
              ],
            },
            properties: { name: "River A" },
          },
          {
            type: "Feature",
            id: "river-b",
            geometry: {
              type: "MultiLineString",
              coordinates: [
                [
                  [10, 10],
                  [11, 11],
                ],
              ],
            },
            properties: { name: "River B" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(multiLineBatch);
    const pickPart0 = resolveGeoArrowPickedFeature(multiLineBatch, 0);
    const pickPart1 = resolveGeoArrowPickedFeature(multiLineBatch, 1);
    const pickPart2 = resolveGeoArrowPickedFeature(multiLineBatch, 2);
    assert.equal(pickPart0?.featureIndex, 0);
    assert.equal(pickPart0?.feature.properties?.name, "River A");
    assert.equal(pickPart1?.featureIndex, 0);
    assert.equal(pickPart1?.feature.properties?.name, "River A");
    assert.equal(pickPart2?.featureIndex, 1);
    assert.equal(pickPart2?.feature.properties?.name, "River B");
    assert.equal(resolveGeoArrowPickedFeature(multiLineBatch, 3), null);

    // MultiPolygon picking: deck.gl GeoJsonLayer binary mode uses globalFeatureIds
    // as its picking index, so every part of a MultiPolygon maps back to its source feature.
    const multiPolyBatch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "islands-a",
            geometry: {
              type: "MultiPolygon",
              coordinates: [
                [
                  [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 1],
                    [0, 0],
                  ],
                ],
                [
                  [
                    [2, 0],
                    [3, 0],
                    [3, 1],
                    [2, 1],
                    [2, 0],
                  ],
                ],
              ],
            },
            properties: { name: "Archipelago A" },
          },
          {
            type: "Feature",
            id: "island-b",
            geometry: {
              type: "MultiPolygon",
              coordinates: [
                [
                  [
                    [10, 0],
                    [11, 0],
                    [11, 1],
                    [10, 1],
                    [10, 0],
                  ],
                ],
              ],
            },
            properties: { name: "Island B" },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(multiPolyBatch);
    const multiPolyDesc = buildGeoArrowDeckLayerDescriptor("mp-pick", multiPolyBatch);
    assert.equal(multiPolyDesc.data.kind, "polygons");
    // Feature 0 has two 5-vertex polygons (vertices 0..9 -> featureId 0); feature 1 has vertices 10..14 -> featureId 1
    assert.equal(multiPolyDesc.data.polygons.globalFeatureIds.value[0], 0);
    assert.equal(multiPolyDesc.data.polygons.globalFeatureIds.value[5], 0);
    assert.equal(multiPolyDesc.data.polygons.globalFeatureIds.value[10], 1);
    const mpPick0 = resolveGeoArrowPickedFeature(multiPolyBatch, 0);
    const mpPick1 = resolveGeoArrowPickedFeature(multiPolyBatch, 1);
    assert.equal(mpPick0?.featureIndex, 0);
    assert.equal(mpPick0?.feature.properties?.name, "Archipelago A");
    assert.equal(mpPick1?.featureIndex, 1);
    assert.equal(mpPick1?.feature.properties?.name, "Island B");
  });

  it("hands a large layer to MapLibre while 3D terrain is on", async () => {
    clearVectorDatasets();
    const { controller, layer, drawnBy } = createLargeLayerController();
    const onDeck = { deck: ["large"], maplibre: [], source: undefined };
    const onMapLibre = { deck: [], maplibre: ["circle"], source: "vector" };

    controller.syncLayers([layer]);
    assert.deepEqual(drawnBy(), onDeck);

    // The layer itself does not change, so only the terrain switch can move it.
    controller.setTerrainEnabled(true);
    await Promise.resolve();
    assert.deepEqual(drawnBy(), onMapLibre);
    assert.equal(controller.isGeoArrowDeckLayer("large"), false);
    const exported = await controller.getLayerGeoJson("large");
    assert.equal(exported?.features.length, LARGE_VECTOR_FEATURE_THRESHOLD + 1);

    controller.setTerrainEnabled(false);
    await Promise.resolve();
    assert.deepEqual(drawnBy(), onDeck);

    // A layer added over terrain never goes to deck.gl at all.
    controller.syncLayers([]);
    controller.setTerrainEnabled(true);
    controller.syncLayers([layer]);
    assert.deepEqual(drawnBy(), onMapLibre);
    controller.destroy();
    clearVectorDatasets();
  });

  it("keeps a large layer's tiles when terrain changes but stays on", async () => {
    clearVectorDatasets();
    const { controller, layer, map, sources, drawnBy } = createLargeLayerController();
    controller.setTerrainEnabled(true);
    controller.syncLayers([layer]);
    const tiles = sources.get("source-large");
    assert.ok(tiles);

    let syncs = 0;
    const syncLayers = controller.syncLayers.bind(controller);
    controller.syncLayers = (next) => {
      syncs += 1;
      syncLayers(next);
    };
    // The terrain control sets a new exaggeration on the map itself.
    const terrain = map.getTerrain();
    assert.ok(terrain);
    map.setTerrain({ ...terrain, exaggeration: 2 });
    await Promise.resolve();
    assert.equal(syncs, 1);
    assert.equal(sources.get("source-large"), tiles);

    // Replacing the elevation source switches terrain off and back on.
    syncs = 0;
    await controller.setTerrainCogSource(null);
    await Promise.resolve();
    assert.equal(syncs, 1);
    assert.equal(controller.isTerrainEnabled(), true);
    assert.equal(sources.get("source-large"), tiles);
    assert.deepEqual(drawnBy().deck, []);
    controller.destroy();
    clearVectorDatasets();
  });

  it("listens for terrain only while a layer depends on it", () => {
    clearVectorDatasets();
    const { controller, layer, listeners } = createLargeLayerController();
    const listening = () => listeners.get("terrain")?.size ?? 0;
    // MapLibre draws a filtered layer with or without terrain.
    const filtered: GeoLibreLayer = { ...layer, filterExpression: [">", ["get", "index"], 5] };

    controller.syncLayers([filtered]);
    assert.equal(listening(), 0);
    controller.syncLayers([layer]);
    controller.syncLayers([layer, { ...filtered, id: "filtered" }]);
    assert.equal(listening(), 1);
    controller.syncLayers([filtered]);
    assert.equal(listening(), 0);
    controller.syncLayers([layer]);
    assert.equal(listening(), 1);
    controller.destroy();
    assert.equal(listening(), 0);
    clearVectorDatasets();
  });

  it("wires binary GeoArrow layers through MapController without GeoJSON materialization", async () => {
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
    // On-demand GeoJSON read (e.g. StoryMapPanel export) still materializes from the GeoArrow batch
    const exportedFc = await controller.getLayerGeoJson("geoarrow-layer-1");
    assert.ok(exportedFc);
    assert.equal(exportedFc.type, "FeatureCollection");
    assert.equal(exportedFc.features.length, 2);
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
    // Mutating and resubmitting the same Uint8Array invalidates the cached descriptor!
    mask[0] = 1;
    mask[1] = 0;
    controller.setGeoArrowFilterMask("geoarrow-layer-1", mask);
    const updatedMaskDesc = controller.getGeoArrowDeckDescriptors()[0];
    assert.equal(updatedMaskDesc.data.kind, "polygons");
    assert.ok(updatedMaskDesc.data.polygons.attributes.getFillColor.value[3] > 0);
    assert.equal(updatedMaskDesc.data.polygons.attributes.getFillColor.value[5 * 4 + 3], 0);
    controller.setGeoArrowFilterMask("geoarrow-layer-1", null);

    // 3c. Falling back to the native renderer preserves an active filter mask and restores all features when cleared
    controller.setGeoArrowFilterMask("geoarrow-layer-1", new Uint8Array([0, 1]));
    const nativeFallbackLayer: GeoLibreLayer = {
      ...visibleLayer,
      style: { ...visibleLayer.style, strokeBlur: 2 },
    };
    controller.syncLayers([nativeFallbackLayer]);
    assert.equal(controller.getGeoArrowDeckDescriptors().length, 0);
    const nativeSource = [...sources.values()][0] as
      | { data?: { features?: Array<{ properties?: { score?: number } }> } }
      | undefined;
    assert.ok(nativeSource?.data?.features);
    assert.equal(nativeSource.data.features.length, 1);
    assert.equal(nativeSource.data.features[0]?.properties?.score, 90);
    // Clearing the mask restores all features on the native fallback
    controller.setGeoArrowFilterMask("geoarrow-layer-1", null);
    const restoredSource = [...sources.values()][0] as
      | { data?: { features?: unknown[] } }
      | undefined;
    assert.equal(restoredSource?.data?.features?.length, 2);
    // Transition back to GeoArrow deck path cleanly
    controller.syncLayers([visibleLayer]);
    assert.equal(controller.getGeoArrowDeckDescriptors().length, 1);

    // 3b. GeoArrow Identify resolves picked deck.gl primitive index back to source feature properties
    const pickableHost: GeoArrowDeckOverlayHost = {
      syncGeoArrowLayers(descriptors) {
        syncedSnapshots.push(descriptors);
      },
      pickGeoArrowFeature(layerId) {
        return layerId === "geoarrow-layer-1" ? 1 : null;
      },
    };
    controller.setGeoArrowDeckHost(pickableHost);
    const picked = controller.identifyGeoArrowLayerAtPoint("geoarrow-layer-1", { x: 10, y: 10 });
    assert.ok(picked);
    assert.equal(picked.properties.score, 90);
    controller.setGeoArrowDeckHost(deckHost);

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

    // 7. Bound-map scoping keeps secondary panes native & throwing host does not break destroy()
    const sharedSnapshots: Array<readonly GeoArrowDeckLayerDescriptor[]> = [];
    const primaryFake = createFakeMapForController();
    const secondaryFake = createFakeMapForController();
    const sharedHost: GeoArrowDeckOverlayHost = {
      getBoundMap: () => primaryFake.map,
      syncGeoArrowLayers(descriptors) {
        sharedSnapshots.push(descriptors);
      },
    };
    setGeoArrowDeckOverlayHost(sharedHost);
    try {
      const c1 = new MapController();
      const c2 = new MapController();
      (c1 as unknown as { map: unknown; styleReady: boolean }).map = primaryFake.map;
      (c1 as unknown as { map: unknown; styleReady: boolean }).styleReady = true;
      (c2 as unknown as { map: unknown; styleReady: boolean }).map = secondaryFake.map;
      (c2 as unknown as { map: unknown; styleReady: boolean }).styleReady = true;

      c1.syncLayers([visibleLayer]);
      assert.equal(sharedSnapshots.at(-1)?.length, 1);

      // c2 has a different map instance -> does not bind the primary shared host and
      // destroying c2 must NOT clear c1's layers from the shared singleton host.
      c2.destroy();
      assert.equal(sharedSnapshots.at(-1)?.length, 1);

      // Destroying the active owner (c1) releases and clears the shared singleton host.
      c1.destroy();
      assert.equal(sharedSnapshots.at(-1)?.length, 0);
    } finally {
      setGeoArrowDeckOverlayHost(null);
    }

    // 8. Throwing custom host during destroy() still completes map.remove()
    let mapRemoved = false;
    const throwingMap = createFakeMapForController();
    throwingMap.map.remove = () => {
      mapRemoved = true;
    };
    const cThrow = new MapController();
    (cThrow as unknown as { map: unknown; styleReady: boolean }).map = throwingMap.map;
    (cThrow as unknown as { map: unknown; styleReady: boolean }).styleReady = true;
    let shouldThrow = false;
    cThrow.setGeoArrowDeckHost({
      syncGeoArrowLayers() {
        if (shouldThrow) throw new Error("host boom");
      },
    });
    cThrow.syncLayers([visibleLayer]);
    shouldThrow = true;
    cThrow.destroy();
    assert.equal(mapRemoved, true);
    clearVectorDatasets();
  });
});

describe("GeoArrow deck layers on the globe", () => {
  const SHAPES = {
    points: { type: "Point", coordinates: [10, 20] },
    lines: {
      type: "LineString",
      coordinates: [
        [0, 0],
        [10, 20],
      ],
    },
    polygons: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [4, 0],
          [4, 4],
          [0, 0],
        ],
      ],
    },
  } satisfies Record<string, Geometry>;

  function layerFor(geometry: Geometry, fillColor = "#2563eb"): Layer {
    const batch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [{ type: "Feature", geometry, properties: {} }],
      },
      { columnar: true },
    );
    assert.ok(batch);
    return instantiateGeoArrowDeckLayer(
      deck,
      buildGeoArrowDeckLayerDescriptor("large", batch, { style: { fillColor } }),
    );
  }

  /** What reaches the GPU: a `GeoJsonLayer` only hands its props on. */
  function drawnLayers(layer: Layer): RenderedSublayer[] {
    return layer instanceof GeoJsonLayer
      ? renderGeoJsonSublayers(layer)
      : [layer as unknown as RenderedSublayer];
  }

  for (const [kind, geometry] of Object.entries(SHAPES)) {
    it(`draws ${kind} in front of the globe's surface, without the far side`, () => {
      const drawn = drawnLayers(layerFor(geometry));
      // A polygon's fill and outline are two layers, and both need it.
      assert.equal(drawn.length, kind === "polygons" ? 2 : 1);
      for (const { id, props } of drawn) {
        assert.equal(props.extensions.length, 1, id);
        const { inject } = props.extensions[0].getShaders.call(
          null as never,
          props.extensions[0],
        ) as { inject: Record<string, string> };
        const vertex = inject["vs:DECKGL_FILTER_GL_POSITION"];
        assert.match(vertex, /if \(project\.projectionMode == PROJECTION_MODE_GLOBE\)/, id);
        assert.match(vertex, /position\.z =/, id);
        assert.match(inject["fs:#main-start"], /discard/, id);
      }
    });
  }

  /** Whether deck.gl draws a sublayer with depth writes on, as they are by default. */
  function writesDepth(sublayer: RenderedSublayer, viewport: Viewport): boolean | undefined {
    let parameters: { depthWriteEnabled?: boolean } = {};
    let drawnWith: typeof parameters | undefined;
    const model = {
      device: {},
      setParameters(next: typeof parameters) {
        parameters = next;
      },
    };
    const live = Object.assign(sublayer as unknown as Record<string, unknown>, {
      internalState: {},
      context: { device: {}, viewport },
      state: { model },
      draw() {
        drawnWith = parameters;
      },
    }) as unknown as { _drawLayer(options: object): void };
    // A deck.gl pass puts the layer's own parameters over the default ones.
    const merged = { depthWriteEnabled: true, ...sublayer.props.parameters };
    live._drawLayer({ renderPass: {}, parameters: merged });
    assert.ok(drawnWith, "deck.gl drew the layer");
    return drawnWith.depthWriteEnabled;
  }

  it("writes depth on the flat map only, and only when the features have real heights", () => {
    // On the globe it would hide the 3D blocks above the layer. On the flat map a
    // layer on the ground would show through the deck.gl layers above it, and one
    // with heights needs it to keep its features in order.
    const camera = { width: 100, height: 100, longitude: 0, latitude: 0, zoom: 5 };
    const withHeight = (z: number): Geometry => ({
      type: "LineString",
      coordinates: [
        [0, 0, 0],
        [10, 20, z],
      ],
    });
    const cases: [Geometry, boolean][] = [
      ...Object.values(SHAPES).map((shape): [Geometry, boolean] => [shape, false]),
      [withHeight(0), false],
      [withHeight(120), true],
    ];
    for (const [geometry, onFlatMap] of cases) {
      for (const sublayer of drawnLayers(layerFor(geometry))) {
        const what = `${geometry.type} ${sublayer.id}`;
        assert.equal(writesDepth(sublayer, new GlobeViewport(camera)), false, what);
        assert.equal(writesDepth(sublayer, new WebMercatorViewport(camera)), onFlatMap, what);
      }
    }
  });

  it("keeps the same shaders when a layer is restyled", () => {
    // deck.gl rebuilds a layer whose extensions are not equal to the last ones.
    const [before] = drawnLayers(layerFor(SHAPES.points, "#2563eb"));
    const [after] = drawnLayers(layerFor(SHAPES.points, "#ef4444"));
    assert.ok(after.props.extensions[0].equals(before.props.extensions[0]));
  });
});
