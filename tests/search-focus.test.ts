import { useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FitBoundsOptions, MapEngine } from "@geolibre/map";
import type { Geometry, Polygon } from "geojson";
import { showGlSearchResult } from "../packages/map/src/gl-search-result";
import { boundsCenter, focusSearchResult, searchBounds } from "../packages/map/src/search-focus";

const { createScriptingHandlers } =
  await import("../apps/geolibre-desktop/src/lib/scripting/scriptingApi");

function createFakeEngine(kind: "maplibre" | "cesium" | "mapbox" | "arcgis") {
  const fitBoundsCalls: {
    bounds: [number, number, number, number];
    options?: FitBoundsOptions;
  }[] = [];
  const flyToCalls: {
    center: [number, number];
    zoom?: number;
    pitch?: number;
    bearing?: number;
  }[] = [];
  const shownGeometries: Geometry[] = [];
  let disposedCount = 0;

  const engine = {
    kind,
    readView: () => ({ center: [0, 0] as [number, number], zoom: 6, bearing: 0, pitch: 0 }),
    getRenderSurface: () => ({
      getCanvas: () => ({ clientWidth: 800, clientHeight: 600 }),
    }),
    fitBounds: (bounds: [number, number, number, number], options?: FitBoundsOptions) => {
      fitBoundsCalls.push({ bounds, options });
    },
    flyTo: (opts: {
      center: [number, number];
      zoom?: number;
      pitch?: number;
      bearing?: number;
    }) => {
      flyToCalls.push(opts);
    },
    showSearchResult: (geometry: Geometry) => {
      shownGeometries.push(geometry);
      return () => {
        disposedCount += 1;
      };
    },
  } as unknown as MapEngine;

  return {
    engine,
    fitBoundsCalls,
    flyToCalls,
    shownGeometries,
    getDisposedCount: () => disposedCount,
  };
}

describe("searchBounds and boundsCenter", () => {
  it("validates WGS84 extents including antimeridian crossings and rejects malformed input", () => {
    assert.deepEqual(searchBounds([-122.5, 37.5, -122.0, 38.0]), [-122.5, 37.5, -122.0, 38.0]);
    assert.deepEqual(searchBounds([170, -10, -170, 10]), [170, -10, -170, 10]);

    for (const bad of [
      null,
      [],
      [0, 0, 1],
      [0, 10, 1, 5], // south > north
      [-181, 0, 0, 1],
      [0, -91, 1, 1],
      [0, 0, Number.NaN, 1],
    ]) {
      assert.equal(searchBounds(bad), null);
    }
  });

  it("computes the geographic center across both normal and antimeridian-crossing extents", () => {
    assert.deepEqual(boundsCenter([-10, 20, 10, 40]), [0, 30]);
    assert.deepEqual(boundsCenter([170, -10, -170, 10]), [180, 0]);
    assert.deepEqual(boundsCenter([175, 0, -165, 10]), [-175, 5]);
  });
});

describe("focusSearchResult", () => {
  it("updates store mapView when no engine is mounted", () => {
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: { ...state.preferences.map, minZoom: 1, maxZoom: 18, maxPitch: 60 },
      },
    }));

    const dispose = focusSearchResult(null, [-122.4, 37.8], null, undefined, 22, 13, 85);
    assert.equal(dispose, null);
    const view = useAppStore.getState().mapView;
    assert.deepEqual(view.center, [-122.4, 37.8]);
    assert.equal(view.zoom, 18);
    assert.equal(view.pitch, 60);
  });

  it("uses fitBounds on MapLibre and ground-relative flyTo on Cesium for bounding extents", () => {
    const bbox: [number, number, number, number] = [-122.45, 37.75, -122.4, 37.8];

    const ml = createFakeEngine("maplibre");
    const mlDispose = focusSearchResult(
      ml.engine,
      [-122.425, 37.775],
      bbox,
      undefined,
      undefined,
      13,
      35,
    );
    assert.ok(mlDispose);
    assert.equal(ml.fitBoundsCalls.length, 1);
    assert.deepEqual(ml.fitBoundsCalls[0].bounds, bbox);
    assert.equal(ml.fitBoundsCalls[0].options?.padding, 40);
    assert.equal(ml.fitBoundsCalls[0].options?.pitch, 35);
    assert.equal(ml.flyToCalls.length, 0);
    assert.equal(ml.shownGeometries[0].type, "Polygon");
    mlDispose();
    assert.equal(ml.getDisposedCount(), 1);

    const cesium = createFakeEngine("cesium");
    const cesiumDispose = focusSearchResult(
      cesium.engine,
      [-122.425, 37.775],
      bbox,
      undefined,
      undefined,
      13,
      35,
    );
    assert.ok(cesiumDispose);
    assert.equal(cesium.fitBoundsCalls.length, 0);
    assert.equal(cesium.flyToCalls.length, 1);
    assert.equal(cesium.flyToCalls[0].bearing, 0);
    assert.equal(cesium.flyToCalls[0].pitch, 35);
    assert.equal(cesium.shownGeometries[0].type, "Polygon");
  });
});

describe("showGlSearchResult deferred idle draw", () => {
  function createFakeGlMap(initialLoaded: boolean) {
    let loaded = initialLoaded;
    const sources = new Map<string, unknown>();
    const layers = new Map<string, unknown>();
    const idleListeners = new Set<() => void>();

    const map = {
      isStyleLoaded: () => loaded,
      addSource: (id: string, source: unknown) => {
        sources.set(id, source);
      },
      addLayer: (layer: { id: string }) => {
        layers.set(layer.id, layer);
      },
      getLayer: (id: string) => layers.get(id),
      removeLayer: (id: string) => {
        layers.delete(id);
      },
      getSource: (id: string) => sources.get(id),
      removeSource: (id: string) => {
        sources.delete(id);
      },
      on: (_event: "idle", listener: () => void) => {
        idleListeners.add(listener);
      },
      off: (_event: "idle", listener: () => void) => {
        idleListeners.delete(listener);
      },
    };

    return {
      map: map as unknown as Parameters<typeof showGlSearchResult>[0],
      sources,
      layers,
      idleListeners,
      markLoadedAndIdle() {
        loaded = true;
        for (const listener of [...idleListeners]) listener();
      },
    };
  }

  const square: Polygon = {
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
  };

  it("defers polygon drawing until idle when style is not yet loaded and cleans up on dispose", () => {
    const gl = createFakeGlMap(false);
    const disposers = new Set<() => void>();
    const dispose = showGlSearchResult(gl.map, square, () => ({ remove() {} }), disposers);

    assert.equal(gl.sources.size, 0);
    assert.equal(gl.layers.size, 0);
    assert.equal(gl.idleListeners.size, 1);

    gl.markLoadedAndIdle();
    assert.equal(gl.sources.size, 1);
    assert.equal(gl.layers.size, 2);
    assert.equal(gl.idleListeners.size, 0);

    dispose();
    assert.equal(gl.sources.size, 0);
    assert.equal(gl.layers.size, 0);
    assert.equal(disposers.size, 0);
  });

  it("detaches the deferred idle listener if disposed before the style finishes loading", () => {
    const gl = createFakeGlMap(false);
    const disposers = new Set<() => void>();
    const dispose = showGlSearchResult(gl.map, square, () => ({ remove() {} }), disposers);
    assert.equal(gl.idleListeners.size, 1);

    dispose();
    assert.equal(gl.idleListeners.size, 0);
    gl.markLoadedAndIdle();
    assert.equal(gl.sources.size, 0);
    assert.equal(gl.layers.size, 0);
  });
});

describe("scriptingApi.focusLocation", () => {
  it("focuses points and GeoJSON polygons, replaces previous highlights, and supports clear: true", async () => {
    const fake = createFakeEngine("maplibre");
    const handlers = createScriptingHandlers({ getController: () => fake.engine });

    const pointResult = await handlers.focusLocation({
      lat: 37.7749,
      lon: -122.4194,
      zoom: 14,
      pitch: 30,
      label: "San Francisco",
    });
    assert.deepEqual(pointResult, {
      focused: true,
      label: "San Francisco",
      center: [-122.4194, 37.7749],
    });
    assert.equal(fake.flyToCalls.length, 1);
    assert.equal(fake.shownGeometries[0].type, "Point");
    assert.equal(fake.getDisposedCount(), 0);

    const polygonFeature = {
      type: "Feature",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-122.5, 37.7],
            [-122.4, 37.7],
            [-122.4, 37.8],
            [-122.5, 37.8],
            [-122.5, 37.7],
          ],
        ],
      },
    };
    const polyResult = await handlers.focusLocation({ geojson: polygonFeature });
    assert.deepEqual(polyResult, {
      focused: true,
      center: [-122.45, 37.75],
      bbox: [-122.5, 37.7, -122.4, 37.8],
    });
    // Replacing the previous focus disposes its highlight first.
    assert.equal(fake.getDisposedCount(), 1);
    assert.equal(fake.fitBoundsCalls.length, 1);
    assert.equal(fake.shownGeometries[1].type, "Polygon");

    const cleared = await handlers.focusLocation({ clear: true });
    assert.deepEqual(cleared, { cleared: true });
    assert.equal(fake.getDisposedCount(), 2);

    assert.throws(() => handlers.focusLocation({}), /focusLocation requires valid/);
  });

  it("handles antimeridian-crossing polygons, preserves partial lat/lon with bbox, and shares highlights across transports", async () => {
    const fake = createFakeEngine("maplibre");
    const bridgeA = createScriptingHandlers({ getController: () => fake.engine });
    const bridgeB = createScriptingHandlers({ getController: () => fake.engine });

    const crossingPolygon = {
      type: "Polygon",
      coordinates: [
        [
          [179, -1],
          [-179, -1],
          [-179, 1],
          [179, 1],
          [179, -1],
        ],
      ],
    };
    const crossing = await bridgeA.focusLocation({ geojson: crossingPolygon, pitch: 25 });
    assert.deepEqual(crossing, {
      focused: true,
      center: [180, 0],
      bbox: [179, -1, -179, 1],
    });
    assert.deepEqual(fake.fitBoundsCalls[0].bounds, [179, -1, 181, 1]);
    assert.equal(fake.fitBoundsCalls[0].options?.pitch, 25);
    assert.equal(fake.shownGeometries[0].type, "Polygon");
    const shownRing = (fake.shownGeometries[0] as Polygon).coordinates[0];
    assert.ok(
      shownRing.every((pt) => pt[0] >= 179 && pt[0] <= 181),
      `expected unwrapped antimeridian ring, got ${JSON.stringify(shownRing)}`,
    );

    // Partial explicit coordinate is preserved when bbox is also provided.
    const partial = await bridgeB.focusLocation({
      lat: 37.9,
      bbox: [-122.5, 37.7, -122.4, 37.8],
    });
    assert.deepEqual(partial, {
      focused: true,
      center: [-122.45, 37.9],
      bbox: [-122.5, 37.7, -122.4, 37.8],
    });
    // Focusing from bridgeB replaced bridgeA's highlight on the shared engine.
    assert.equal(fake.getDisposedCount(), 1);

    // Clearing from bridgeA removes the highlight placed by bridgeB.
    await bridgeA.focusLocation({ clear: true });
    assert.equal(fake.getDisposedCount(), 2);
  });
});
