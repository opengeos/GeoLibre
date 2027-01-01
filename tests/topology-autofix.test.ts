import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Feature, FeatureCollection, MultiPolygon, Polygon, Position } from "geojson";
import { DEFAULT_LAYER_STYLE, setActiveEllipsoidId, type GeoLibreLayer } from "@geolibre/core";
import {
  fillPolygonGaps,
  fillPolygonGapsTool,
  fixPolygonOverlapsTool,
  polygonGeodesicArea,
  resolvePolygonOverlaps,
} from "../packages/processing/src/topology-tools";
import type { ProcessingContext } from "../packages/processing/src/types";

/** Axis-aligned rectangle polygon feature in degree coordinates. */
function rect(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  properties: Record<string, unknown> = {},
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

function fcOf(...features: Feature[]): FeatureCollection {
  return { type: "FeatureCollection", features };
}

function ringArea(ring: Position[]): number {
  let sum = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(sum) / 2;
}

/** Planar area in square degrees, holes subtracted: exact for these inputs. */
function planarArea(feature: Feature | undefined): number {
  const geometry = feature?.geometry as Polygon | MultiPolygon;
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  let area = 0;
  for (const rings of polygons) {
    rings.forEach((ring, i) => {
      area += i === 0 ? ringArea(ring) : -ringArea(ring);
    });
  }
  return area;
}

function byName(fc: FeatureCollection, name: string): Feature | undefined {
  return fc.features.find((f) => f.properties?.name === name);
}

function ctxFor(fc: FeatureCollection, parameters: Record<string, unknown>) {
  const logs: string[] = [];
  const results: { name: string; geojson: FeatureCollection }[] = [];
  const layer: GeoLibreLayer = {
    id: "layer-1",
    name: "layer-1",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: fc,
  };
  const ctx: ProcessingContext = {
    layers: [layer],
    parameters: { layer: "layer-1", ...parameters },
    log: (message) => logs.push(message),
    addResultLayer: (name, geojson) => results.push({ name, geojson }),
  };
  return { ctx, logs, results };
}

// A is 2x2 (area 4), B is 3x2 (area 6); they overlap in the 1x2 strip x 1..2.
const A = rect(0, 0, 2, 2, { name: "A", rank: 1 });
const B = rect(1, 0, 4, 2, { name: "B", rank: 5 });
const POINT: Feature = {
  type: "Feature",
  properties: { name: "P" },
  geometry: { type: "Point", coordinates: [1.5, 1] },
};

describe("polygonGeodesicArea", () => {
  afterEach(() => setActiveEllipsoidId("earth"));

  it("matches the geodesic area of a one-degree cell at the equator", () => {
    // GeographicLib's area of this cell on WGS84.
    const expected = 12308778361.469;
    const area = polygonGeodesicArea(rect(0, 0, 1, 1).geometry);
    assert.ok(Math.abs(area - expected) < 1, `${area} vs ${expected}`);
  });

  it("measures on the active body", () => {
    setActiveEllipsoidId("moon");
    // The Moon is a sphere: R^2 * dLng * (sin(lat1) - sin(lat0)). The cell is
    // small enough for its geodesic edges to follow the parallels.
    const R = 1737400;
    const cell = 0.01 * (Math.PI / 180);
    const expected = R * R * cell * Math.sin(cell);
    const area = polygonGeodesicArea(rect(0, 0, 0.01, 0.01).geometry);
    assert.ok(Math.abs(area - expected) / expected < 1e-6, `${area} vs ${expected}`);
  });

  it("subtracts holes", () => {
    const outer = rect(0, 0, 4, 4).geometry.coordinates[0];
    const hole = rect(1, 1, 2, 2).geometry.coordinates[0];
    const donut: Polygon = { type: "Polygon", coordinates: [outer, hole] };
    const expected =
      polygonGeodesicArea(rect(0, 0, 4, 4).geometry) -
      polygonGeodesicArea(rect(1, 1, 2, 2).geometry);
    assert.ok(Math.abs(polygonGeodesicArea(donut) - expected) < 1e-3);
  });
});

describe("resolvePolygonOverlaps", () => {
  it("gives the overlap to the largest polygon", () => {
    const { collection, modified, removed } = resolvePolygonOverlaps(fcOf(A, B, POINT), {
      rule: "largest",
    });
    assert.equal(modified, 1);
    assert.equal(removed, 0);
    assert.equal(planarArea(byName(collection, "A")), 2);
    assert.equal(planarArea(byName(collection, "B")), 6);
    // Order and non-polygon features are preserved.
    assert.deepEqual(
      collection.features.map((f) => f.properties?.name),
      ["A", "B", "P"],
    );
    assert.deepEqual(byName(collection, "P"), POINT);
  });

  it("gives the overlap to the smallest polygon", () => {
    const { collection } = resolvePolygonOverlaps(fcOf(A, B), { rule: "smallest" });
    assert.equal(planarArea(byName(collection, "A")), 4);
    assert.equal(planarArea(byName(collection, "B")), 4);
  });

  it("gives the overlap to the first feature", () => {
    const { collection } = resolvePolygonOverlaps(fcOf(B, A), { rule: "first" });
    assert.equal(planarArea(byName(collection, "B")), 6);
    assert.equal(planarArea(byName(collection, "A")), 2);
  });

  it("ranks polygons beyond the poles last by area", () => {
    const large = rect(0, 85, 4, 89);
    const beyond = rect(1, 86, 5, 91);
    const small = rect(2, 87, 3, 90);
    assert.ok(Number.isNaN(polygonGeodesicArea(beyond.geometry)));
    for (const [rule, winner] of [
      ["largest", large],
      ["smallest", small],
    ] as const) {
      for (const order of [
        [large, beyond, small],
        [small, beyond, large],
        [beyond, large, small],
      ]) {
        const { collection } = resolvePolygonOverlaps(fcOf(...order), { rule });
        const areas = order.map((_, i) => planarArea(collection.features[i]));
        assert.equal(areas[order.indexOf(winner)], planarArea(winner));
        // What the other two leave of it: 20 less their part of 9 + 3 - 2.
        assert.ok(Math.abs(areas[order.indexOf(beyond)] - 10) < 1e-9);
      }
    }
  });

  it("ranks by attribute priority in either direction", () => {
    const high = resolvePolygonOverlaps(fcOf(A, B), {
      rule: "attribute",
      priorityField: "rank",
      priorityOrder: "high",
    }).collection;
    assert.equal(planarArea(byName(high, "B")), 6);
    assert.equal(planarArea(byName(high, "A")), 2);
    const low = resolvePolygonOverlaps(fcOf(A, B), {
      rule: "attribute",
      priorityField: "rank",
      priorityOrder: "low",
    }).collection;
    assert.equal(planarArea(byName(low, "A")), 4);
    assert.equal(planarArea(byName(low, "B")), 4);
  });

  it("ranks features without a priority value last", () => {
    const unranked = rect(0, 0, 2, 2, { name: "A" });
    const { collection } = resolvePolygonOverlaps(fcOf(unranked, B), {
      rule: "attribute",
      priorityField: "rank",
      priorityOrder: "low",
    });
    assert.equal(planarArea(byName(collection, "B")), 6);
    assert.equal(planarArea(byName(collection, "A")), 2);
  });

  it("resolves a three-way overlap so no area is counted twice", () => {
    const C = rect(0, 1, 4, 3, { name: "C" }); // area 8
    const { collection } = resolvePolygonOverlaps(fcOf(A, B, C), { rule: "largest" });
    // C (8) wins first, B (6) keeps its lower half (3), A keeps x 0..1, y 0..1.
    assert.equal(planarArea(byName(collection, "C")), 8);
    assert.equal(planarArea(byName(collection, "B")), 3);
    assert.equal(planarArea(byName(collection, "A")), 1);
    const total = collection.features.reduce((sum, f) => sum + planarArea(f), 0);
    assert.equal(total, 12); // the union of the three: 4x3
  });

  it("clips every neighbour in a layer large enough to use the index", () => {
    // 24 x 24 squares of side 1.5, one unit apart: each overlaps all its neighbours.
    const size = 24;
    const squares = Array.from({ length: size * size }, (_, i) => {
      const [x, y] = [i % size, Math.floor(i / size)];
      return rect(x, y, x + 1.5, y + 1.5, { name: `${x},${y}` });
    });
    const { collection, modified, removed } = resolvePolygonOverlaps(fcOf(...squares), {
      rule: "first",
    });
    assert.equal(modified, squares.length - 1);
    assert.equal(removed, 0);
    // The first keeps all of its square, those on its row and column lose a
    // strip, and the rest keep one unit square.
    assert.equal(planarArea(byName(collection, "0,0")), 2.25);
    assert.equal(planarArea(byName(collection, "5,0")), 1.5);
    assert.equal(planarArea(byName(collection, "0,5")), 1.5);
    const total = collection.features.reduce((sum, f) => sum + planarArea(f), 0);
    assert.ok(Math.abs(total - 24.5 ** 2) < 1e-9);
  });

  it("matches the scan path across multi-level index merges and tail scans", () => {
    const disjoint = (count: number, xOffset: number) =>
      Array.from({ length: count }, (_, i) => {
        const x = xOffset + (i % 50) * 2;
        const y = Math.floor(i / 50) * 2;
        return rect(x, y, x + 1, y + 1, { name: `filler-${xOffset}-${i}` });
      });
    // Pack `base` into level 0 (merged 500 + 500 = 1000), `mid` into level 1
    // (500), and leave `touching` in the unindexed tail so `overlapping` draws
    // blockers from both tree levels and the tail in rank order.
    const base = rect(0, 0, 2, 2, { name: "base" });
    const mid = rect(1, 1, 3, 2, { name: "mid" });
    const touching = rect(3, 0, 4, 2, { name: "touching" });
    const covered = rect(0.5, 0.5, 1.5, 1.5, { name: "covered" });
    const overlapping = rect(0, 0, 4, 2, { name: "overlapping" });

    const cluster = [base, mid, touching, covered, overlapping];
    const withIndex = [
      base,
      ...disjoint(999, 100),
      mid,
      ...disjoint(499, 300),
      touching,
      covered,
      overlapping,
    ];

    const scanResult = resolvePolygonOverlaps(fcOf(...cluster), { rule: "first" });
    const treeResult = resolvePolygonOverlaps(fcOf(...withIndex), { rule: "first" });

    assert.equal(treeResult.modified, scanResult.modified);
    assert.equal(treeResult.removed, scanResult.removed);
    assert.equal(treeResult.modified, 2);
    assert.equal(treeResult.removed, 1);
    const treeCluster = treeResult.collection.features.filter(
      (f) => !String(f.properties?.name).startsWith("filler-"),
    );
    assert.deepEqual(treeCluster, scanResult.collection.features);
    assert.deepEqual(byName(treeResult.collection, "touching"), touching);
    assert.equal(planarArea(byName(treeResult.collection, "overlapping")), 1);
  });

  it("removes a polygon fully covered by a higher-priority one", () => {
    const inner = rect(1, 0.5, 2, 1.5, { name: "inner" });
    const { collection, removed } = resolvePolygonOverlaps(fcOf(B, inner), { rule: "largest" });
    assert.equal(removed, 1);
    assert.equal(collection.features.length, 1);
  });

  it("leaves polygons that only touch unchanged", () => {
    const left = rect(0, 0, 1, 1, { name: "L" });
    const right = rect(1, 0, 2, 1, { name: "R" });
    const { collection, modified } = resolvePolygonOverlaps(fcOf(left, right), {
      rule: "largest",
    });
    assert.equal(modified, 0);
    assert.deepEqual(collection.features, [left, right]);
  });
});

// A ring of polygons around a 1x2 gap at x 1..2, y 1..3. The left neighbour
// shares the gap's full 2-unit side; every other neighbour shares 1 unit.
const BOTTOM = rect(0, 0, 3, 1, { name: "bottom" });
const TOP = rect(0, 3, 3, 4, { name: "top" });
const LEFT = rect(0, 1, 1, 3, { name: "left" });
const RIGHT_LOW = rect(2, 1, 3, 2, { name: "rightLow" });
const RIGHT_HIGH = rect(2, 2, 3, 3, { name: "rightHigh" });

describe("fillPolygonGaps", () => {
  it("merges an enclosed gap into the neighbour with the longest shared boundary", () => {
    const fc = fcOf(BOTTOM, TOP, RIGHT_LOW, RIGHT_HIGH, LEFT);
    const result = fillPolygonGaps(fc, 0);
    assert.equal(result.filled, 1);
    assert.equal(planarArea(byName(result.collection, "left")), 4);
    for (const name of ["bottom", "top"]) {
      assert.equal(planarArea(byName(result.collection, name)), 3);
    }
    for (const name of ["rightLow", "rightHigh"]) {
      assert.equal(planarArea(byName(result.collection, name)), 1);
    }
    // The coverage is now gap-free: 3x4.
    const total = result.collection.features.reduce((sum, f) => sum + planarArea(f), 0);
    assert.equal(total, 12);
  });

  it("leaves gaps larger than the threshold open", () => {
    const fc = fcOf(BOTTOM, TOP, LEFT, RIGHT_LOW, RIGHT_HIGH);
    const gapArea = polygonGeodesicArea(rect(1, 1, 2, 3).geometry);
    const tooSmall = fillPolygonGaps(fc, gapArea * 0.99);
    assert.equal(tooSmall.filled, 0);
    assert.equal(tooSmall.skippedLarge, 1);
    assert.equal(tooSmall.collection, fc);
    const bigEnough = fillPolygonGaps(fc, gapArea * 1.01);
    assert.equal(bigEnough.filled, 1);
  });

  it("leaves a gap open when it reaches beyond the poles", () => {
    // Its sides have no length to compare, so no neighbour can claim it.
    const shifted = [BOTTOM, TOP, LEFT, RIGHT_LOW, RIGHT_HIGH].map((f) => ({
      ...f,
      geometry: {
        ...f.geometry,
        coordinates: f.geometry.coordinates.map((ring) => ring.map(([x, y]) => [x, y + 88])),
      },
    }));
    const fc = fcOf(...shifted);
    for (const maxArea of [0, 1]) {
      const result = fillPolygonGaps(fc, maxArea);
      assert.equal(result.filled, 0);
      assert.equal(result.skippedLarge, 0);
      assert.equal(result.skippedUnassigned, 1);
      assert.equal(result.collection, fc);
    }
  });

  it("ignores beyond-pole neighbour vertices when splitting a polar gap edge", () => {
    const south = rect(0, 87, 3, 88, { name: "south" });
    const left = rect(0, 88, 1, 90, { name: "left" });
    const right = rect(2, 88, 3, 90, { name: "right" });
    // North neighbour shares the gap's edge at lat 90 and also has a vertex
    // just beyond 90 within SHARED_EDGE_TOLERANCE that must not enter the split.
    const north: Feature<Polygon> = {
      type: "Feature",
      properties: { name: "north" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 90],
            [3, 90],
            [3, 90.000000005],
            [1.5, 90.000000005],
            [0, 90.000000005],
            [0, 90],
          ],
        ],
      },
    };
    const result = fillPolygonGaps(fcOf(south, left, right, north), 0);
    assert.equal(result.filled, 1);
    assert.equal(result.skippedUnassigned, 0);
  });

  it("does not fill a hole inside a single polygon", () => {
    const donut: Feature<Polygon> = {
      type: "Feature",
      properties: { name: "donut" },
      geometry: {
        type: "Polygon",
        coordinates: [
          rect(0, 0, 4, 4).geometry.coordinates[0],
          rect(1, 1, 2, 2).geometry.coordinates[0],
        ],
      },
    };
    const result = fillPolygonGaps(fcOf(donut), 0);
    assert.equal(result.filled, 0);
    assert.equal(result.skippedHoles, 1);
    const overlap = rect(1, 0, 2, 1, { name: "overlap" });
    const withOverlap = fillPolygonGaps(fcOf(donut, overlap), 0);
    assert.equal(withOverlap.filled, 0);
    assert.equal(withOverlap.skippedHoles, 1);
    assert.deepEqual(byName(withOverlap.collection, "donut")?.geometry, donut.geometry);
  });
});

describe("autofix tools", () => {
  afterEach(() => setActiveEllipsoidId("earth"));

  it("fix-polygon-overlaps adds a repaired layer", async () => {
    const { ctx, results, logs } = ctxFor(fcOf(A, B), { rule: "largest" });
    await fixPolygonOverlapsTool.run(ctx);
    assert.equal(results.length, 1);
    assert.equal(planarArea(byName(results[0].geojson, "A")), 2);
    assert.match(logs.join("\n"), /Trimmed 1 polygon/);
  });

  it("fix-polygon-overlaps needs a field for the attribute rule", async () => {
    const { ctx, results, logs } = ctxFor(fcOf(A, B), { rule: "attribute" });
    await fixPolygonOverlapsTool.run(ctx);
    assert.equal(results.length, 0);
    assert.match(logs.join("\n"), /priority field/);
  });

  it("fill-polygon-gaps adds a repaired layer", async () => {
    const { ctx, results } = ctxFor(fcOf(BOTTOM, TOP, LEFT, RIGHT_LOW, RIGHT_HIGH), {
      maxArea: 0,
    });
    await fillPolygonGapsTool.run(ctx);
    assert.equal(results.length, 1);
    assert.equal(planarArea(byName(results[0].geojson, "left")), 4);
  });

  it("fill-polygon-gaps compares the maximum gap area on the active body", async () => {
    setActiveEllipsoidId("moon");
    // The 1x2 degree gap is about 1,838 km2 on the Moon and 24,600 km2 on Earth.
    const fill = async (maxArea: number) => {
      const { ctx, results } = ctxFor(fcOf(BOTTOM, TOP, LEFT, RIGHT_LOW, RIGHT_HIGH), { maxArea });
      await fillPolygonGapsTool.run(ctx);
      return results.length;
    };
    assert.equal(await fill(1.9e9), 1);
    assert.equal(await fill(1.8e9), 0);
  });
});

it("keeps occupied islands out of filled gaps", () => {
  const island = rect(1.25, 1.5, 1.75, 2.5, { name: "island" });
  const result = fillPolygonGaps(fcOf(BOTTOM, TOP, LEFT, RIGHT_LOW, RIGHT_HIGH, island), 0);
  assert.equal(result.filled, 1);
  assert.equal(planarArea(byName(result.collection, "island")), 0.5);
  assert.equal(planarArea(byName(result.collection, "left")), 3.5);
  assert.equal(
    result.collection.features.reduce((sum, feature) => sum + planarArea(feature), 0),
    12,
  );
});

it("keeps clipped topology when new vertices increase the geodesic area estimate", () => {
  const first = rect(4.9, 29.9, 5.1, 30.1, { name: "first" });
  const triangle: Feature<Polygon> = {
    type: "Feature",
    properties: { name: "triangle" },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [10, 60],
          [0, 0],
        ],
      ],
    },
  };
  const result = resolvePolygonOverlaps(fcOf(first, triangle), { rule: "first" });
  assert.equal(result.modified, 1);
  assert.ok(planarArea(byName(result.collection, "triangle")) < 300);
});
