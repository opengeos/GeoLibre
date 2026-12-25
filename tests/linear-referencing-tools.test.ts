import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Feature, FeatureCollection, LineString, MultiLineString, Position } from "geojson";
import { DEFAULT_LAYER_STYLE, setActiveEllipsoidId, type GeoLibreLayer } from "@geolibre/core";
import {
  createRoutesTool,
  dynamicSegmentationTool,
  getMeasure,
  locateFeaturesAlongRoutesTool,
  locatePointOnRoute,
  measureLine,
  pointAtMeasure,
  sliceRouteByMeasure,
  withMeasure,
} from "../packages/processing/src/linear-referencing-tools";
import { getVectorTool } from "../packages/processing/src/vector-tool-registry";
import type { ProcessingContext } from "../packages/processing/src/types";

/** One degree of longitude along the equator of WGS 84, in metres. */
const DEG_M = (6378137 * Math.PI) / 180;

function close(actual: number, expected: number, tolerance = 1e-6): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`);
}

function closeAll(actual: number[], expected: number[], tolerance = 1e-9): void {
  assert.equal(actual.length, expected.length, `${actual} vs ${expected}`);
  actual.forEach((value, i) => close(value, expected[i], tolerance));
}

const EQUATOR_LINE: LineString = {
  type: "LineString",
  coordinates: [
    [0, 0],
    [1, 0],
    [3, 0],
  ],
};

function layerOf(id: string, features: Feature[]): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: { type: "FeatureCollection", features },
  };
}

function run(
  toolRun: (ctx: ProcessingContext) => unknown,
  layers: GeoLibreLayer[],
  parameters: Record<string, unknown>,
) {
  const logs: string[] = [];
  const results: FeatureCollection[] = [];
  return Promise.resolve(
    toolRun({
      layers,
      parameters,
      log: (m) => logs.push(m),
      addResultLayer: (_name, geojson) => results.push(geojson),
    }),
  ).then(() => ({ logs, results }));
}

describe("M values in GeoJSON", () => {
  it("stores M as the fourth ordinate with a Z placeholder", () => {
    assert.deepEqual(withMeasure([1, 2], 5), [1, 2, 0, 5]);
    assert.deepEqual(withMeasure([1, 2, 30], 5), [1, 2, 30, 5]);
    assert.equal(getMeasure([1, 2, 30, 5]), 5);
    assert.equal(getMeasure([1, 2, 30]), undefined);
  });

  it("survives a JSON round trip", () => {
    const measured = measureLine(EQUATOR_LINE)!;
    const copy = JSON.parse(JSON.stringify(measured)) as LineString;
    assert.deepEqual(copy.coordinates, measured.coordinates);
  });
});

describe("measureLine", () => {
  it("measures by cumulative geodesic length", () => {
    const line = measureLine(EQUATOR_LINE, { unit: "kilometers" }) as LineString;
    const ms = line.coordinates.map((p) => getMeasure(p)!);
    close(ms[0], 0);
    close(ms[1], DEG_M / 1000);
    close(ms[2], (3 * DEG_M) / 1000);
  });

  it("rescales to start and end measures", () => {
    const line = measureLine(EQUATOR_LINE, { fromMeasure: 100, toMeasure: 400 }) as LineString;
    assert.deepEqual(
      line.coordinates.map((p) => getMeasure(p)),
      [100, 200, 400],
    );
  });

  it("continues measures across MultiLineString parts and keeps Z", () => {
    const multi: MultiLineString = {
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0, 5],
          [1, 0, 6],
        ],
        [
          [2, 0, 7],
          [3, 0, 8],
        ],
      ],
    };
    const measured = measureLine(multi, { fromMeasure: 0, toMeasure: 2 }) as MultiLineString;
    assert.deepEqual(measured.coordinates, [
      [
        [0, 0, 5, 0],
        [1, 0, 6, 1],
      ],
      [
        [2, 0, 7, 1],
        [3, 0, 8, 2],
      ],
    ]);
  });

  it("ends exactly at the end measure", () => {
    for (let k = 1; k <= 200; k++) {
      const x = k / 7;
      const measured = measureLine(
        {
          type: "MultiLineString",
          coordinates: [
            [
              [x, 10],
              [x + 0.003, 10.001],
              [x + 0.007, 10.004],
            ],
            [
              [x + 0.01, 10.004],
              [x + 0.012, 10.009],
              [x + 0.02, 10.01],
            ],
          ],
        },
        { fromMeasure: 0, toMeasure: 100 },
      ) as MultiLineString;
      assert.equal(measured.coordinates[1][2][3], 100);
    }
  });

  it("returns null for non-line geometry", () => {
    assert.equal(measureLine({ type: "Point", coordinates: [0, 0] }), null);
  });

  it("returns null for latitudes beyond the poles", () => {
    const line: LineString = {
      type: "LineString",
      coordinates: [
        [0, 89],
        [0, 91],
      ],
    };
    assert.equal(measureLine(line), null);
  });
});

describe("locatePointOnRoute", () => {
  const route = measureLine(EQUATOR_LINE, { fromMeasure: 0, toMeasure: 300 })!;

  it("interpolates the measure at the closest point", () => {
    const hit = locatePointOnRoute(route, [2, 0.001])!;
    close(hit.measure, 200);
    close(hit.point[0], 2);
    close(hit.point[1], 0);
    // The meridian arc from GeographicLib.
    close(hit.distance, 110.574275822);
  });

  it("clamps to the route end", () => {
    const hit = locatePointOnRoute(route, [4, 0])!;
    close(hit.measure, 300);
    close(hit.distance, DEG_M, 1e-3);
  });

  it("picks the part with the shortest geodesic distance", () => {
    // Seen from [0, 0], the first part is nearer on a sphere and the second one,
    // to the north, on WGS 84.
    const parts: MultiLineString = {
      type: "MultiLineString",
      coordinates: [
        [
          [0.001, -0.0001, 0, 0],
          [0.001, 0.0001, 0, 1],
        ],
        [
          [-0.0001, 0.001003, 0, 5],
          [0.0001, 0.001003, 0, 6],
        ],
      ],
    };
    const reversed = { ...parts, coordinates: [...parts.coordinates].reverse() };
    for (const line of [parts, reversed]) {
      const hit = locatePointOnRoute(line, [0, 0])!;
      close(hit.measure, 5.5);
      close(hit.distance, 110.905998649);
    }
  });

  it("measures an unmeasured line by length in metres", () => {
    const hit = locatePointOnRoute(EQUATOR_LINE, [0.5, 0])!;
    close(hit.measure, DEG_M / 2, 1e-6);
  });

  it("returns null for a point beyond the poles", () => {
    assert.equal(locatePointOnRoute(route, [0, 91]), null);
  });
});

describe("dynamic segmentation geometry", () => {
  const route = measureLine(EQUATOR_LINE, { fromMeasure: 0, toMeasure: 300 })!;

  it("slices between two measures with interpolated ends", () => {
    const slice = sliceRouteByMeasure(route, 50, 250) as LineString;
    assert.deepEqual(slice.type, "LineString");
    const coords = slice.coordinates as Position[];
    assert.equal(coords.length, 3);
    close(coords[0][0], 0.5);
    close(coords[1][0], 1);
    close(coords[2][0], 2.5);
    closeAll(
      coords.map((p) => getMeasure(p)!),
      [50, 100, 250],
    );
  });

  it("accepts reversed measures and clamps to the route range", () => {
    const slice = sliceRouteByMeasure(route, 500, 200) as LineString;
    assert.deepEqual(
      slice.coordinates.map((p) => getMeasure(p)),
      [200, 300],
    );
    assert.equal(sliceRouteByMeasure(route, 400, 500), null);
  });

  it("splits a slice across MultiLineString parts", () => {
    const multi = measureLine(
      {
        type: "MultiLineString",
        coordinates: [
          [
            [0, 0],
            [1, 0],
          ],
          [
            [2, 0],
            [3, 0],
          ],
        ],
      },
      { fromMeasure: 0, toMeasure: 20 },
    );
    const slice = sliceRouteByMeasure(multi, 5, 15) as MultiLineString;
    assert.equal(slice.type, "MultiLineString");
    assert.deepEqual(
      slice.coordinates.map((part) => part.map((p) => getMeasure(p))),
      [
        [5, 10],
        [10, 15],
      ],
    );
  });

  it("places a point event", () => {
    const point = pointAtMeasure(route, 150)!;
    close(point[0], 1.5);
    assert.equal(getMeasure(point), 150);
    assert.equal(pointAtMeasure(route, 301), null);
  });
});

describe("linear referencing tools", () => {
  const roads = layerOf("roads", [
    {
      type: "Feature",
      properties: { name: "A", start: 0, end: 300 },
      geometry: EQUATOR_LINE,
    },
    {
      type: "Feature",
      properties: { name: "B", start: 0, end: 10 },
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 1],
          [1, 1],
        ],
      },
    },
  ]);

  it("are registered as vector tools", () => {
    for (const id of ["create-routes", "locate-features-along-routes", "dynamic-segmentation"]) {
      assert.ok(getVectorTool(id), id);
    }
  });

  it("chain: create routes, locate points, then segment events", async () => {
    const created = await run(createRoutesTool.run, [roads], {
      layer: "roads",
      routeIdField: "name",
      measureSource: "fields",
      fromField: "start",
      toField: "end",
    });
    assert.equal(created.results.length, 1);
    const routes = created.results[0];
    assert.deepEqual(
      routes.features.map((f) => [
        f.properties?.route_id,
        f.properties?.m_from,
        f.properties?.m_to,
      ]),
      [
        ["A", 0, 300],
        ["B", 0, 10],
      ],
    );
    const routesLayer = layerOf("routes", routes.features);

    const points = layerOf("points", [
      { type: "Feature", properties: { id: 1 }, geometry: { type: "Point", coordinates: [2, 0] } },
      {
        type: "Feature",
        properties: { id: 2 },
        geometry: { type: "Point", coordinates: [0.5, 1] },
      },
      { type: "Feature", properties: { id: 3 }, geometry: { type: "Point", coordinates: [9, 9] } },
    ]);
    const located = await run(locateFeaturesAlongRoutesTool.run, [points, routesLayer], {
      layer: "points",
      routes: "routes",
      routeIdField: "route_id",
      radius: 10,
    });
    const rows = located.results[0].features.map((f) => f.properties!);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].route_id, "A");
    close(rows[0].measure as number, 200);
    assert.equal(rows[1].route_id, "B");
    close(rows[1].measure as number, 5);
    assert.match(located.logs.join("\n"), /1 feature\(s\) had no route/);

    const events = layerOf("events", [
      {
        type: "Feature",
        properties: { road: "A", from: 50, to: 150, kind: "paving" },
        geometry: null as never,
      },
      {
        type: "Feature",
        properties: { road: "B", from: 2, to: 8, kind: "lights" },
        geometry: null as never,
      },
      { type: "Feature", properties: { road: "Z", from: 1, to: 2 }, geometry: null as never },
    ]);
    const segmented = await run(dynamicSegmentationTool.run, [routesLayer, events], {
      routes: "routes",
      routeIdField: "route_id",
      layer: "events",
      eventRouteField: "road",
      fromField: "from",
      toField: "to",
    });
    const segments = segmented.results[0].features;
    assert.equal(segments.length, 2);
    assert.equal(segments[0].properties?.kind, "paving");
    closeAll(
      (segments[0].geometry as LineString).coordinates.map((p) => getMeasure(p)!),
      [50, 100, 150],
    );
    close((segments[1].geometry as LineString).coordinates[0][0], 0.2);
    assert.match(segmented.logs.join("\n"), /1 event\(s\) reference a route that does not exist/);

    const pointEvents = await run(dynamicSegmentationTool.run, [routesLayer, events], {
      routes: "routes",
      routeIdField: "route_id",
      layer: "events",
      eventRouteField: "road",
      fromField: "from",
    });
    const placed = pointEvents.results[0].features;
    assert.equal(placed[0].geometry.type, "Point");
    assert.equal(getMeasure((placed[0].geometry as { coordinates: Position }).coordinates), 50);
  });

  it("create-routes measures by length in the chosen unit", async () => {
    const { results } = await run(createRoutesTool.run, [roads], {
      layer: "roads",
      measureSource: "length",
      unit: "kilometers",
    });
    const first = results[0].features[0];
    close(first.properties?.m_to as number, (3 * DEG_M) / 1000);
    assert.equal(first.properties?.route_id, "0");
  });
});

it("locates each MultiPoint hit with its matching point geometry", async () => {
  const routes = layerOf("routes", [
    { type: "Feature", properties: { route_id: "A" }, geometry: EQUATOR_LINE },
  ]);
  const points = layerOf("points", [
    {
      type: "Feature",
      properties: {},
      geometry: {
        type: "MultiPoint",
        coordinates: [
          [0.5, 0],
          [2, 0],
        ],
      },
    },
  ]);
  for (const allRoutes of [false, true]) {
    const result = await run(locateFeaturesAlongRoutesTool.run, [routes, points], {
      layer: "points",
      routes: "routes",
      routeIdField: "route_id",
      allRoutes,
      radius: 1,
    });
    assert.equal(result.results[0].features.length, 2);
    assert.deepEqual(
      result.results[0].features.map((feature) => feature.geometry),
      [
        { type: "Point", coordinates: [0.5, 0] },
        { type: "Point", coordinates: [2, 0] },
      ],
    );
    assert.match(result.logs.join("\n"), /incomplete M values/);
  }
});

describe("linear referencing on another body", () => {
  afterEach(() => setActiveEllipsoidId("earth"));

  /** One degree along the Moon's equator (a sphere of radius 1737.4 km), in metres. */
  const MOON_DEG_M = (1737400 * Math.PI) / 180;

  it("measures routes on it", () => {
    setActiveEllipsoidId("moon");
    const measured = measureLine(EQUATOR_LINE, { unit: "kilometers" }) as LineString;
    closeAll(measured.coordinates.map(getMeasure) as number[], [
      0,
      MOON_DEG_M / 1000,
      (3 * MOON_DEG_M) / 1000,
    ]);
  });

  it("finds points within the search radius on it", async () => {
    setActiveEllipsoidId("moon");
    // 0.01 degrees north of the route is 303 m on the Moon and 1106 m on Earth.
    const point: Feature = {
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [2, 0.01] },
    };
    const route: Feature = { type: "Feature", properties: {}, geometry: EQUATOR_LINE };
    const locate = (radius: number) =>
      run(
        locateFeaturesAlongRoutesTool.run,
        [layerOf("points", [point]), layerOf("routes", [route])],
        { layer: "points", routes: "routes", radius },
      );
    const { results } = await locate(310);
    assert.equal(results.length, 1);
    close(results[0].features[0].properties?.distance_m, MOON_DEG_M / 100, 1e-6);
    assert.equal((await locate(300)).results.length, 0);
  });
});

it("places zero-length line events as points and warns about repeated route IDs", async () => {
  const geometry = measureLine(EQUATOR_LINE)!;
  const routes = layerOf(
    "routes",
    [0, 1].map(() => ({ type: "Feature", properties: { route_id: "A" }, geometry })),
  );
  const events = layerOf("events", [
    {
      type: "Feature",
      properties: { road: "A", from: 100, to: 100 },
      geometry: { type: "Point", coordinates: [0, 0] },
    },
  ]);
  const result = await run(dynamicSegmentationTool.run, [routes, events], {
    layer: "events",
    routes: "routes",
    routeIdField: "route_id",
    eventRouteField: "road",
    fromField: "from",
    toField: "to",
  });
  assert.equal(result.results[0].features[0].geometry?.type, "Point");
  assert.match(result.logs.join("\n"), /multiple features/);
  assert.ok(!result.logs.some((message) => message.includes("outside their route")));
});

it("places a line event over all the features of its route", async () => {
  // Route A in three features: measures 0-10, 10-20, and a copy of the first.
  const stretch = (from: number, to: number): Feature => ({
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "LineString",
      coordinates: [
        [from / 10, 0, 0, from],
        [to / 10, 0, 0, to],
      ],
    },
  });
  const place = async (routes: Feature[], from: number, to: number) => {
    const event: Feature = {
      type: "Feature",
      properties: { road: "A", from, to },
      geometry: { type: "Point", coordinates: [0, 0] },
    };
    const result = await run(
      dynamicSegmentationTool.run,
      [layerOf("routes", routes), layerOf("events", [event])],
      {
        layer: "events",
        routes: "routes",
        routeIdField: "route_id",
        eventRouteField: "road",
        fromField: "from",
        toField: "to",
      },
    );
    const geometry = result.results[0].features[0].geometry as LineString | MultiLineString;
    const parts = geometry.type === "LineString" ? [geometry.coordinates] : geometry.coordinates;
    return parts.map((part) => part.map(([x, , , m]) => [x, m]));
  };
  const routes = [stretch(0, 10), stretch(10, 20), stretch(0, 10)];
  const first = [
    [0.5, 5],
    [1, 10],
  ];
  const second = [
    [1, 10],
    [1.5, 15],
  ];
  assert.deepEqual(await place(routes, 5, 15), [first, second]);
  assert.deepEqual(await place(routes, 15, 5), [first, second]);
  // Features with overlapping measures share the event instead of repeating it.
  assert.deepEqual(await place([stretch(0, 10), stretch(5, 20)], 5, 15), [first, second]);
  // An event within one feature stays a single line.
  assert.deepEqual(await place(routes, 5, 10), [first]);
  // Disjoint MultiLineString coverage leaves its interior gap available for later features.
  const gapped: Feature = {
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0, 0, 0],
          [0.5, 0, 0, 5],
        ],
        [
          [1, 0, 0, 10],
          [1.5, 0, 0, 15],
        ],
      ],
    },
  };
  assert.deepEqual(await place([gapped, stretch(5, 10)], 0, 15), [
    [
      [0, 0],
      [0.5, 5],
    ],
    [
      [1, 10],
      [1.5, 15],
    ],
    [
      [0.5, 5],
      [1, 10],
    ],
  ]);
  // A shared constant-M segment at a residual boundary is emitted only once.
  const constFirst: Feature = {
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "LineString",
      coordinates: [
        [0, 0, 0, 0],
        [1, 0, 0, 10],
        [2, 0, 0, 10],
      ],
    },
  };
  const constSecond: Feature = {
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "LineString",
      coordinates: [
        [1, 0, 0, 10],
        [2, 0, 0, 10],
        [3, 0, 0, 20],
      ],
    },
  };
  assert.deepEqual(await place([constFirst, constSecond], 0, 20), [
    [
      [0, 0],
      [1, 10],
      [2, 10],
    ],
    [
      [2, 10],
      [3, 20],
    ],
  ]);
  // Reversed shared constant-M segment is also deduplicated.
  const constSecondReversed: Feature = {
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "LineString",
      coordinates: [
        [2, 0, 0, 10],
        [1, 0, 0, 10],
        [3, 0, 0, 20],
      ],
    },
  };
  assert.deepEqual(await place([constFirst, constSecondReversed], 0, 20), [
    [
      [0, 0],
      [1, 10],
      [2, 10],
    ],
    [
      [1, 10],
      [3, 20],
    ],
  ]);
  // Distinct constant-M segments at the same measure are both preserved.
  const constDistinct: Feature = {
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "LineString",
      coordinates: [
        [2, 0, 0, 10],
        [3, 0, 0, 10],
        [4, 0, 0, 20],
      ],
    },
  };
  assert.deepEqual(await place([constFirst, constDistinct], 0, 20), [
    [
      [0, 0],
      [1, 10],
      [2, 10],
    ],
    [
      [2, 10],
      [3, 10],
      [4, 20],
    ],
  ]);
  // Touching only an endpoint measure (even with binary-float coordinates) does not emit a sliver.
  const floatFirst: Feature = {
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "LineString",
      coordinates: [
        [0.1, 0, 0, 0.1],
        [0.3, 0, 0, 0.3],
      ],
    },
  };
  const floatSecond: Feature = {
    type: "Feature",
    properties: { route_id: "A" },
    geometry: {
      type: "LineString",
      coordinates: [
        [0.3, 0, 0, 0.3],
        [0.5, 0, 0, 0.5],
      ],
    },
  };
  assert.deepEqual(await place([floatFirst, floatSecond], 0.3, 0.5), [
    [
      [0.3, 0.3],
      [0.5, 0.5],
    ],
  ]);
});

it("locates nearby routes across the antimeridian and reports missing IDs", async () => {
  const routes = layerOf("routes", [
    {
      type: "Feature",
      properties: { id: "A" },
      geometry: {
        type: "LineString",
        coordinates: [
          [-179.999, -0.01],
          [-179.999, 0.01],
        ],
      },
    },
    { type: "Feature", properties: {}, geometry: EQUATOR_LINE },
  ]);
  const points = layerOf("points", [
    { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [179.999, 0] } },
  ]);
  const result = await run(locateFeaturesAlongRoutesTool.run, [routes, points], {
    layer: "points",
    routes: "routes",
    routeIdField: "id",
    radius: 500,
  });
  assert.equal(result.results[0].features.length, 1);
  assert.ok(Number(result.results[0].features[0].properties?.distance_m) < 250);
  assert.match(result.logs.join("\n"), /empty route ID/);
});

it("locates routes across the meridians near a pole", async () => {
  const geometry: LineString = {
    type: "LineString",
    coordinates: [
      [90, 89.9],
      [90, 89.90001],
    ],
  };
  const routes = layerOf("routes", [{ type: "Feature", properties: {}, geometry }]);
  const position = [0, 89.9];
  const points = layerOf("points", [
    { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: position } },
  ]);
  const { distance } = locatePointOnRoute(geometry, position)!;
  close(distance, 15795, 5);
  for (const [radius, found] of [
    [distance + 1, 1],
    [distance - 1, 0],
  ]) {
    const result = await run(locateFeaturesAlongRoutesTool.run, [routes, points], {
      layer: "points",
      routes: "routes",
      radius,
    });
    assert.equal(result.results.length, found);
  }
});

it("places point events on a wrapped route at the antimeridian", async () => {
  const geometry: LineString = {
    type: "LineString",
    coordinates: [
      [179, 0, 0, 0],
      [-179, 0, 0, 100],
    ],
  };
  assert.deepEqual(pointAtMeasure(geometry, 50), [180, 0, 0, 50]);
  const routes = layerOf("routes", [{ type: "Feature", properties: { id: "A" }, geometry }]);
  const events = layerOf("events", [
    {
      type: "Feature",
      properties: { id: "A", m: 50 },
      geometry: { type: "Point", coordinates: [0, 0] },
    },
  ]);
  const result = await run(dynamicSegmentationTool.run, [routes, events], {
    layer: "events",
    routes: "routes",
    routeIdField: "id",
    eventRouteField: "id",
    fromField: "m",
  });
  assert.deepEqual(result.results[0].features[0].geometry, {
    type: "Point",
    coordinates: [180, 0, 0, 50],
  });
});
