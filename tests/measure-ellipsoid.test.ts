import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import {
  geodesicDistance,
  geodesicRingArea,
  getEllipsoid,
  setActiveEllipsoidId,
  useAppStore,
} from "@geolibre/core";
import {
  bindMeasureControlEllipsoid,
  createEllipsoidalMeasureCalculator,
} from "../packages/plugins/src/plugins/components/measure";
import {
  buildAreaGrid,
  densifyLine,
  finalAzimuthDegrees,
  forwardAzimuthDegrees,
} from "../packages/plugins/src/plugins/terrain-measure-geometry";

function assertClose(actual: number, expected: number, tolerance: number): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `expected ${expected} +- ${tolerance}, got ${actual}`,
  );
}

/**
 * Mount a real MeasureControl inside linkedom with a lightweight MapLibre stub
 * so we can drive clicks, double-clicks, and ellipsoid switches end to end.
 */
async function withMountedMeasureControl<T>(
  options: { defaultMode?: "distance" | "area" | "circle" },
  run: (ctx: {
    control: InstanceType<(typeof import("maplibre-gl-components"))["MeasureControl"]>;
    click: (lng: number, lat: number) => void;
    finish: (lng: number, lat: number) => void;
    latestData: () => GeoJSON.FeatureCollection | null;
  }) => T | Promise<T>,
): Promise<T> {
  const { document, window } = parseHTML("<!doctype html><html><body></body></html>");
  const globals = globalThis as Record<string, unknown>;
  const previous = { document: globals.document, window: globals.window };
  globals.document = document;
  globals.window = window;
  try {
    const { MeasureControl } = await import("maplibre-gl-components");
    const proto = MeasureControl.prototype as unknown as { _addMarker: () => void };
    const originalAddMarker = proto._addMarker;
    proto._addMarker = () => {};
    try {
      let latestData: GeoJSON.FeatureCollection | null = null;
      const sources = new Map<string, { setData: (data: GeoJSON.FeatureCollection) => void }>();
      const layers = new Set<string>();
      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const container = document.createElement("div");
      const map = new Proxy(
        {
          isStyleLoaded: () => true,
          getContainer: () => container,
          getCanvasContainer: () => container,
          getCanvas: () => document.createElement("canvas"),
          addSource: (id: string) => {
            sources.set(id, {
              setData: (data) => {
                latestData = data;
              },
            });
          },
          getSource: (id: string) => sources.get(id),
          addLayer: (layer: { id: string }) => layers.add(layer.id),
          getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
          on: (type: string, listener: (event: unknown) => void) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(listener);
          },
          off: (type: string, listener: (event: unknown) => void) => {
            listeners.get(type)?.delete(listener);
          },
          once: () => {},
          getZoom: () => 8,
          project: ([lng, lat]: [number, number]) => ({ x: lng * 1000, y: lat * 1000 }),
        } as Record<string, unknown>,
        { get: (target, key) => (key in target ? target[key as string] : () => undefined) },
      );

      const control = new MeasureControl({
        collapsed: false,
        defaultMode: options.defaultMode ?? "distance",
      });
      control.onAdd(map as never);
      const fire = (type: string, payload: unknown): void => {
        for (const listener of listeners.get(type) ?? []) listener(payload);
      };
      try {
        return await run({
          control,
          click: (lng, lat) => fire("click", { lngLat: { lng, lat } }),
          finish: (lng, lat) =>
            fire("contextmenu", { lngLat: { lng, lat }, preventDefault: () => {} }),
          latestData: () => latestData,
        });
      } finally {
        control.onRemove();
      }
    } finally {
      proto._addMarker = originalAddMarker;
    }
  } finally {
    globals.document = previous.document;
    globals.window = previous.window;
  }
}

function setStoreEllipsoidId(ellipsoidId: string): void {
  useAppStore.setState((state) => ({
    preferences: {
      ...state.preferences,
      map: { ...state.preferences.map, ellipsoidId },
    },
  }));
}

describe("ellipsoidal MeasureControl (GeoLibre#3267 Step 4)", () => {
  afterEach(() => {
    setActiveEllipsoidId("earth");
    setStoreEllipsoidId("earth");
  });

  it("matches GeographicLib / pyproj for WGS 84 distance, area, bearing, and destination", () => {
    const wgs84 = getEllipsoid("earth");
    const calc = createEllipsoidalMeasureCalculator(wgs84);

    // 1 degree of longitude at the equator: 111,319.491 m on WGS 84 (vs 111,195 m spherical).
    assertClose(calc.distance({ lng: 0, lat: 0 }, { lng: 1, lat: 0 }), 111_319.49079327357, 1e-6);

    // Milano outer quadrilateral (pyproj: 312,909,331.942 m^2; sphere is ~0.23% smaller).
    const milano = [
      { lng: 9.04, lat: 45.39 },
      { lng: 9.28, lat: 45.39 },
      { lng: 9.28, lat: 45.54 },
      { lng: 9.04, lat: 45.54 },
    ];
    assertClose(calc.area(milano), 312_909_331.942, 1e-2);

    // Bearings are normalized into [0, 360) so due west is 270, not -90.
    assertClose(calc.bearing!({ lng: 10, lat: 0 }, { lng: 0, lat: 0 }), 270, 1e-9);
    assertClose(calc.bearing!({ lng: 0, lat: 0 }, { lng: 0, lat: 10 }), 0, 1e-9);

    // Direct geodesic destination around Roma lies at exact ellipsoidal distance.
    const roma = { lng: 12.4964, lat: 41.9028 };
    for (const azimuth of [0, 45, 90, 180, 270]) {
      const dest = calc.destination!(roma, 10_000, azimuth);
      assertClose(
        geodesicDistance([roma.lng, roma.lat], [dest.lng, dest.lat], wgs84),
        10_000,
        1e-4,
      );
    }
  });

  it("drives a real MeasureControl on WGS 84 and switches bodies dynamically", async () => {
    await withMountedMeasureControl({ defaultMode: "distance" }, ({ control, click, finish }) => {
      const unsubscribe = bindMeasureControlEllipsoid(control);
      try {
        click(0, 0);
        click(1, 0);
        finish(1, 0);

        // Earth WGS 84 equator degree.
        const earthDistance = control.getMeasurements()[0].distance!;
        assertClose(earthDistance, 111_319.49079327357, 1e-6);

        // Switching to Mars recomputes on the Mars IAU 2000 ellipsoid (not spherical scaling).
        setStoreEllipsoidId("mars");
        const marsExpected = geodesicDistance([0, 0], [1, 0], getEllipsoid("mars"));
        assertClose(control.getMeasurements()[0].distance!, marsExpected, 1e-6);

        // Switching to the Moon recomputes on the Moon's figure.
        setStoreEllipsoidId("moon");
        const moonExpected = geodesicDistance([0, 0], [1, 0], getEllipsoid("moon"));
        assertClose(control.getMeasurements()[0].distance!, moonExpected, 1e-6);
      } finally {
        unsubscribe();
      }

      // After unsubscribing, store changes no longer alter the detached control.
      const before = control.getMeasurements()[0].distance!;
      setStoreEllipsoidId("earth");
      assert.equal(control.getMeasurements()[0].distance, before);
    });
  });

  it("measures polygon area and draws geodesic circles on the WGS 84 ellipsoid", async () => {
    const wgs84 = getEllipsoid("earth");

    await withMountedMeasureControl({ defaultMode: "area" }, ({ control, click, finish }) => {
      const unsubscribe = bindMeasureControlEllipsoid(control);
      try {
        click(9.04, 45.39);
        click(9.28, 45.39);
        click(9.28, 45.54);
        click(9.04, 45.54);
        finish(9.04, 45.54);

        const expected = geodesicRingArea(
          [
            [9.04, 45.39],
            [9.28, 45.39],
            [9.28, 45.54],
            [9.04, 45.54],
          ],
          wgs84,
        );
        assertClose(control.getMeasurements()[0].area!, expected, 1e-3);
      } finally {
        unsubscribe();
      }
    });

    await withMountedMeasureControl({ defaultMode: "circle" }, ({ control, click, latestData }) => {
      const unsubscribe = bindMeasureControlEllipsoid(control);
      try {
        const roma: [number, number] = [12.4964, 41.9028];
        const edge = createEllipsoidalMeasureCalculator(wgs84).destination!(
          { lng: roma[0], lat: roma[1] },
          10_000,
          90,
        );
        click(roma[0], roma[1]);
        click(edge.lng, edge.lat);

        const measurement = control.getMeasurements()[0];
        assertClose(measurement.radius!, 10_000, 1e-3);

        const ring = (latestData()?.features[0]?.geometry as GeoJSON.Polygon).coordinates[0];
        assert.equal(ring.length, 65);
        for (const vertex of ring) {
          assertClose(geodesicDistance(roma, vertex, wgs84), 10_000, 1e-3);
        }
      } finally {
        unsubscribe();
      }
    });
  });

  it("uses ellipsoidal geodesics in terrain-measure densifyLine, buildAreaGrid, and azimuths", () => {
    const wgs84 = getEllipsoid("earth");
    const line = densifyLine(
      [
        [0, 0],
        [1, 0],
      ],
      10_000,
      200,
      wgs84,
    );
    assertClose(line.distances[line.distances.length - 1], 111_319.49079327357, 1e-6);

    const grid = buildAreaGrid(
      [
        [9.04, 45.39],
        [9.28, 45.39],
        [9.28, 45.54],
        [9.04, 45.54],
        [9.04, 45.39],
      ],
      100,
      wgs84,
    );
    assert.ok(grid);
    const a = wgs84.semiMajorAxisMeters;
    const f = 1 / wgs84.inverseFlattening;
    const e2 = f * (2 - f);
    const centerLatRad = (45.465 * Math.PI) / 180;
    const primeVertical = a / Math.sqrt(1 - e2 * Math.sin(centerLatRad) ** 2);
    const expectedWidth =
      (((9.28 - 9.04) * Math.PI) / 180) * primeVertical * Math.cos(centerLatRad);
    const expectedHeight = geodesicDistance([9.16, 45.39], [9.16, 45.54], wgs84);
    assertClose(grid.cellWidthMeters * (grid.cols - 1), expectedWidth, 1e-3);
    assertClose(grid.cellHeightMeters * (grid.rows - 1), expectedHeight, 1e-3);

    assertClose(forwardAzimuthDegrees([10, 0], [0, 0], wgs84), 270, 1e-9);
    assertClose(finalAzimuthDegrees([10, 0], [0, 0], wgs84), 270, 1e-9);
  });
});
