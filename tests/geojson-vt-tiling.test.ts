import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  LARGE_VECTOR_FEATURE_THRESHOLD,
  shouldUseTiledRendering,
  type GeoLibreLayer,
} from "@geolibre/core";
import { createRequire } from "node:module";
import { config } from "maplibre-gl";
import Pbf from "pbf";
import { syncLayer } from "../packages/map/src/layer-sync";
import {
  ensureGeoJsonVtProtocol,
  GEOJSONVT_PROTOCOL,
  registerGeoJsonVtSource,
  unregisterGeoJsonVtSource,
} from "../packages/map/src/geojson-vt-protocol";

/** The decoding surface of `@mapbox/vector-tile` this file reads. */
interface DecodedTile {
  layers: Record<
    string,
    { length: number; feature(index: number): { properties: Record<string, unknown> } }
  >;
}

// From tests/, `@mapbox/vector-tile` resolves to the untyped 1.3.1 npm hoists to
// the root node_modules (a transitive dependency), not the typed 3.x that
// @geolibre/plugins uses with pbf 5. Load it through require() and declare the
// part used here, rather than an ambient `declare module`, which would also
// replace the real types for the plugin source these tests import.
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

function pointGrid(count: number): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (let i = 0; i < count; i++) {
    // Spread points across a small region near [0, 0] so a low-zoom tile covers
    // them all.
    const lng = (i % 100) * 0.001;
    const lat = Math.floor(i / 100) * 0.001;
    features.push({
      type: "Feature",
      properties: { idx: i },
      geometry: { type: "Point", coordinates: [lng, lat] },
    });
  }
  return { type: "FeatureCollection", features };
}

/** The points in the tile that covers all of {@link pointGrid}, clusters counted in full. */
async function pointsInTile(template: string): Promise<number> {
  const url = template.replace("{z}/{x}/{y}", "0/0/0");
  const { data } = await protocolHandler()({ url }, new AbortController());
  const tile = new VectorTile(new Pbf(new Uint8Array(data))).layers.data;
  let total = 0;
  for (let index = 0; index < tile.length; index += 1) {
    total += Number(tile.feature(index).properties.point_count ?? 1);
  }
  return total;
}

// Unique id per layer keeps the module-level tile-index registry from leaking
// state between tests if one throws before its cleanup runs.
let layerIdCounter = 0;

function largeLayer(
  count: number,
  id: string = `big-${layerIdCounter++}`,
  style: Partial<GeoLibreLayer["style"]> = {},
): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE, ...style },
    metadata: {},
    geojson: pointGrid(count),
  };
}

// Fake MapLibre map that, unlike the shared point-renderer harness, surfaces the
// stored source `type` from getSource so the tiled/inline switch can be tested.
function makeMap() {
  const sources = new Map<string, Record<string, unknown>>();
  const layers = new Map<string, Record<string, unknown>>();
  const calls: { method: string; args: unknown[] }[] = [];
  const map = {
    getSource: (id: string) => {
      const spec = sources.get(id);
      return spec ? { type: spec.type, setData: () => {} } : undefined;
    },
    addSource: (id: string, spec: Record<string, unknown>) => {
      sources.set(id, spec);
      calls.push({ method: "addSource", args: [id, spec] });
    },
    removeSource: (id: string) => {
      sources.delete(id);
      calls.push({ method: "removeSource", args: [id] });
    },
    getLayer: (id: string) => (layers.has(id) ? { id, ...layers.get(id) } : undefined),
    addLayer: (spec: Record<string, unknown>, beforeId?: string) => {
      layers.set(spec.id as string, spec);
      calls.push({ method: "addLayer", args: [spec, beforeId] });
    },
    removeLayer: (id: string) => {
      layers.delete(id);
      calls.push({ method: "removeLayer", args: [id] });
    },
    getFilter: (id: string) => layers.get(id)?.filter,
    // A clustered source is pre-filtered against the live camera, so the
    // clustering cases need a zoom to evaluate against.
    getZoom: () => 4,
    setFilter: () => {},
    setPaintProperty: () => {},
    setLayoutProperty: () => {},
    setLayerZoomRange: () => {},
    moveLayer: () => {},
    getStyle: () => ({
      layers: [...layers.values()],
      sources: Object.fromEntries(sources),
    }),
    once: () => {},
  };
  return { map, sources, layers, calls };
}

describe("shouldUseTiledRendering", () => {
  it("switches at the threshold", () => {
    assert.equal(LARGE_VECTOR_FEATURE_THRESHOLD, 50_000);
    assert.equal(shouldUseTiledRendering(undefined), false);
    assert.equal(shouldUseTiledRendering(pointGrid(LARGE_VECTOR_FEATURE_THRESHOLD)), false);
    assert.equal(shouldUseTiledRendering(pointGrid(LARGE_VECTOR_FEATURE_THRESHOLD + 1)), true);
  });
});

describe("geojson-vt protocol", () => {
  it("encodes a covering tile and is empty out of range / for unknown layers", async () => {
    const handler = protocolHandler();
    const rebuilt = registerGeoJsonVtSource("L1", pointGrid(10), {
      cluster: false,
      clusterRadius: 50,
      clusterMaxZoom: 14,
    });
    assert.equal(rebuilt, true);

    const covering = await handler(
      { url: `${GEOJSONVT_PROTOCOL}://L1/0/0/0` },
      new AbortController(),
    );
    assert.ok(covering.data.byteLength > 0, "z0 tile should contain features");

    // A far-away tile (near lng ~172, far south) holds no features.
    const empty = await handler(
      { url: `${GEOJSONVT_PROTOCOL}://L1/10/1000/1000` },
      new AbortController(),
    );
    assert.equal(empty.data.byteLength, 0);

    // Unknown layer id yields an empty tile rather than throwing.
    const unknown = await handler(
      { url: `${GEOJSONVT_PROTOCOL}://nope/0/0/0` },
      new AbortController(),
    );
    assert.equal(unknown.data.byteLength, 0);

    unregisterGeoJsonVtSource("L1");
    const afterUnregister = await handler(
      { url: `${GEOJSONVT_PROTOCOL}://L1/0/0/0` },
      new AbortController(),
    );
    assert.equal(afterUnregister.data.byteLength, 0);
  });

  it("reuses the index until the data or cluster config changes", () => {
    const fc = pointGrid(5);
    assert.equal(
      registerGeoJsonVtSource("L2", fc, {
        cluster: false,
        clusterRadius: 50,
        clusterMaxZoom: 14,
      }),
      true,
    );
    // Same reference + same options → reused, not rebuilt.
    assert.equal(
      registerGeoJsonVtSource("L2", fc, {
        cluster: false,
        clusterRadius: 50,
        clusterMaxZoom: 14,
      }),
      false,
    );
    // Toggling clustering forces a rebuild.
    assert.equal(
      registerGeoJsonVtSource("L2", fc, {
        cluster: true,
        clusterRadius: 50,
        clusterMaxZoom: 14,
      }),
      true,
    );
    // A new collection reference forces a rebuild.
    assert.equal(
      registerGeoJsonVtSource("L2", pointGrid(5), {
        cluster: true,
        clusterRadius: 50,
        clusterMaxZoom: 14,
      }),
      true,
    );
    unregisterGeoJsonVtSource("L2");
  });

  it("encodes a clustered tile", async () => {
    const handler = protocolHandler();
    registerGeoJsonVtSource("LC", pointGrid(200), {
      cluster: true,
      clusterRadius: 50,
      clusterMaxZoom: 14,
    });
    const tile = await handler({ url: `${GEOJSONVT_PROTOCOL}://LC/0/0/0` }, new AbortController());
    assert.ok(tile.data.byteLength > 0);
    unregisterGeoJsonVtSource("LC");
  });
});

describe("syncLayer tiled path", () => {
  it("renders a large layer as a vector source with source-layer'd render layers", () => {
    const { map, sources, layers } = makeMap();
    const id = "big-render";
    try {
      syncLayer(map as never, largeLayer(LARGE_VECTOR_FEATURE_THRESHOLD + 1, id));

      const src = sources.get(`source-${id}`) as Record<string, unknown>;
      assert.equal(src.type, "vector");
      assert.deepEqual(src.tiles, [`${GEOJSONVT_PROTOCOL}://${id}/{z}/{x}/{y}`]);

      const circle = layers.get(`layer-${id}-circle`) as Record<string, unknown>;
      assert.equal(circle.type, "circle");
      assert.equal(circle["source-layer"], "data");
    } finally {
      unregisterGeoJsonVtSource(id);
    }
  });

  it("excludes filtered-out points from tiled cluster counts", async () => {
    const { map } = makeMap();
    const id = `filtered-clusters-${layerIdCounter++}`;
    const includedCount = Math.floor(LARGE_VECTOR_FEATURE_THRESHOLD / 2) + 1;
    const excludedCount = LARGE_VECTOR_FEATURE_THRESHOLD + 1 - includedCount;
    const features: GeoJSON.Feature[] = [
      ...Array.from({ length: includedCount }, () => ({
        type: "Feature" as const,
        properties: { group: "included" },
        geometry: { type: "Point" as const, coordinates: [0, 0] },
      })),
      ...Array.from({ length: excludedCount }, () => ({
        type: "Feature" as const,
        properties: { group: "excluded" },
        geometry: { type: "Point" as const, coordinates: [100, 0] },
      })),
    ];
    const layer = largeLayer(features.length, id, { pointRenderer: "cluster" });
    layer.geojson = { type: "FeatureCollection", features };
    layer.filterExpression = ["==", ["get", "group"], "included"];

    try {
      syncLayer(map as never, layer);
      const encoded = await protocolHandler()(
        { url: `${GEOJSONVT_PROTOCOL}://${id}/0/0/0` },
        new AbortController(),
      );
      const tile = new VectorTile(new Pbf(new Uint8Array(encoded.data)));
      const sourceLayer = tile.layers.data;
      const clusterCounts = Array.from(
        { length: sourceLayer.length },
        (_, index) => sourceLayer.feature(index).properties.point_count,
      ).filter((value): value is number => typeof value === "number");

      assert.deepEqual(clusterCounts, [includedCount]);
    } finally {
      unregisterGeoJsonVtSource(id);
    }
  });

  it("refreshes every map of a split view after an edit, at the same tile address", async () => {
    const maps = [makeMap(), makeMap()];
    const id = `split-edit-${layerIdCounter++}`;
    const addresses = () =>
      maps.map(({ sources }) => (sources.get(`source-${id}`)?.tiles as string[])[0]);
    try {
      const layer = largeLayer(LARGE_VECTOR_FEATURE_THRESHOLD + 1, id);
      for (const { map } of maps) syncLayer(map as never, layer);
      const before = addresses();
      const edited = { ...layer, geojson: pointGrid(LARGE_VECTOR_FEATURE_THRESHOLD + 2) };
      for (const { map } of maps) syncLayer(map as never, edited);
      for (const { calls } of maps) {
        assert.equal(calls.filter(({ method }) => method === "addSource").length, 2);
      }
      // Layer Swipe copies the main map's source once, address included.
      assert.deepEqual(addresses(), before);
      for (const address of before) {
        assert.equal(await pointsInTile(address), LARGE_VECTOR_FEATURE_THRESHOLD + 2);
      }
    } finally {
      unregisterGeoJsonVtSource(id);
    }
  });

  it("clusters the points each map of a split view keeps, without rebuilding on every sync", async () => {
    const id = `split-clusters-${layerIdCounter++}`;
    const layer = largeLayer(LARGE_VECTOR_FEATURE_THRESHOLD + 1, id, { pointRenderer: "cluster" });
    for (const [index, feature] of layer.geojson!.features.entries()) {
      feature.properties = { kind: index % 4 === 0 ? "ferry" : "rail" };
    }
    const maps = ["rail", "ferry"].map((kind) => ({
      ...makeMap(),
      layer: {
        ...layer,
        quickFilters: [{ id: kind, field: "kind", kind: "categorical" as const, values: [kind] }],
      },
    }));
    const pointCount = ({ sources }: (typeof maps)[number]) =>
      pointsInTile((sources.get(`source-${id}`)?.tiles as string[])[0]);
    try {
      for (let sync = 0; sync < 2; sync += 1) {
        for (const { map, layer: narrowed } of maps) syncLayer(map as never, narrowed);
      }
      const total = layer.geojson!.features.length;
      const ferries = Math.ceil(total / 4);
      assert.equal(await pointCount(maps[0]), total - ferries);
      assert.equal(await pointCount(maps[1]), ferries);
      for (const { calls } of maps) {
        assert.equal(calls.filter((call) => call.method === "addSource").length, 1);
      }
    } finally {
      unregisterGeoJsonVtSource(id);
    }
  });

  it("switches back to an inline geojson source when shrunk below the threshold", () => {
    const { map, sources, calls } = makeMap();
    const id = "big-switch";
    try {
      syncLayer(map as never, largeLayer(LARGE_VECTOR_FEATURE_THRESHOLD + 1, id));
      assert.equal((sources.get(`source-${id}`) as Record<string, unknown>).type, "vector");

      syncLayer(map as never, largeLayer(10, id));
      assert.ok(
        calls.some((c) => c.method === "removeSource" && c.args[0] === `source-${id}`),
        "the vector source should be torn down",
      );
      assert.equal((sources.get(`source-${id}`) as Record<string, unknown>).type, "geojson");
    } finally {
      unregisterGeoJsonVtSource(id);
    }
  });
});
