import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Geometry, Position } from "geojson";
import { geometryContains, type ShapeCache } from "../packages/processing/src/contains";

const box = (x0: number, y0: number, x1: number, y1: number): Position[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
  [x0, y0],
];
const polygon = (...coordinates: Position[][]): Geometry => ({ type: "Polygon", coordinates });
const polygons = (...coordinates: Position[][][]): Geometry => ({
  type: "MultiPolygon",
  coordinates,
});
const line = (...coordinates: Position[]): Geometry => ({ type: "LineString", coordinates });
const lines = (...coordinates: Position[][]): Geometry => ({
  type: "MultiLineString",
  coordinates,
});
const point = (x: number, y: number): Geometry => ({ type: "Point", coordinates: [x, y] });
const points = (...coordinates: Position[]): Geometry => ({ type: "MultiPoint", coordinates });

function check(a: Geometry, cases: [string, Geometry, boolean][]) {
  for (const [name, b, expected] of cases) {
    assert.equal(geometryContains(a, b), expected, name);
  }
}

describe("geometryContains", () => {
  it("tests everything against a polygon with a hole", () => {
    check(polygon(box(0, 0, 10, 8), box(4, 3, 6, 5)), [
      ["a point inside", point(1, 1), true],
      ["a point in the hole", point(5, 4), false],
      ["a point on the edge", point(0, 4), false],
      ["points inside and on the top edge", points([5, 8], [1, 1]), true],
      ["a point on a corner of the hole", point(4, 3), false],
      ["points inside and on the edge", points([0, 4], [1, 1]), true],
      ["points on the edge", points([0, 4], [10, 8]), false],
      ["a point inside and one outside", points([1, 1], [11, 1]), false],
      ["no points", points(), false],
      ["a line inside", line([1, 1], [3, 7]), true],
      ["a line along the edge", line([1, 0], [9, 0]), false],
      ["a line along the edge that turns in", line([1, 0], [9, 0], [8, 1]), true],
      ["a line between two edges", line([0, 1], [10, 1]), true],
      ["a line that touches the hole", line([4, 1], [4, 7]), true],
      ["a line between two corners of the hole", line([4, 3], [6, 5]), false],
      [
        "a line of several parts",
        lines(
          [
            [1, 1],
            [2, 1],
          ],
          [
            [7, 1],
            [8, 7],
          ],
        ),
        true,
      ],
      [
        "a part that leaves",
        lines(
          [
            [1, 1],
            [2, 1],
          ],
          [
            [7, 1],
            [11, 1],
          ],
        ),
        false,
      ],
      ["a line without length", line([1, 1], [1, 1]), true],
      ["a line without length on the edge", line([0, 1], [0, 1]), false],
      ["itself", polygon(box(0, 0, 10, 8), box(4, 3, 6, 5)), true],
      ["itself without the hole", polygon(box(0, 0, 10, 8)), false],
      ["what fills the hole", polygon(box(4, 3, 6, 5)), false],
      ["what fills a part of the hole", polygon(box(4, 3, 5, 5)), false],
      ["a ring around the hole", polygon(box(3, 2, 7, 6), box(4, 3, 6, 5)), true],
      ["a ring with a smaller hole", polygon(box(3, 2, 7, 6), box(4, 3, 5, 5)), false],
      ["a neighbour of the hole", polygon(box(6, 3, 8, 5)), true],
      ["two polygons inside", polygons([box(1, 1, 2, 2)], [box(6, 3, 8, 5)]), true],
      ["one inside and one in the hole", polygons([box(1, 1, 2, 2)], [box(4, 3, 6, 5)]), false],
      ["no polygons", polygons(), false],
    ]);
  });

  it("finds a hole that touches the outline of the other polygon at every corner", () => {
    const hole: Position[] = [
      [2, 2],
      [6, 2],
      [4, 5],
      [2, 2],
    ];
    const star: Position[] = [
      [2, 2],
      [4, 0],
      [6, 2],
      [7, 4],
      [4, 5],
      [1, 4],
      [2, 2],
    ];
    assert.equal(geometryContains(polygon(box(0, 0, 9, 9), hole), polygon(star)), false);
    assert.equal(geometryContains(polygon(box(0, 0, 9, 9)), polygon(star)), true);
  });

  it("counts the top corner of a triangle as its edge", () => {
    const triangle = polygon([
      [0, 0],
      [4, 0],
      [2, 3],
      [0, 0],
    ]);
    assert.equal(geometryContains(triangle, point(2, 3)), false);
    assert.equal(geometryContains(triangle, points([2, 3], [2, 1])), true);
  });

  it("follows a line along an edge of two pieces", () => {
    const split = polygon([
      [0, 0],
      [8, 0],
      [8, 4],
      [4, 4],
      [0, 4],
      [0, 0],
    ]);
    assert.equal(geometryContains(split, line([1, 4], [7, 4])), false);
    assert.equal(geometryContains(split, line([1, 4], [7, 4], [7, 1])), true);
  });

  it("finds the part of a polygon that covers a notch between two corners", () => {
    const notched = polygon([
      [0, 0],
      [6, 0],
      [6, 5],
      [4, 5],
      [3, 2],
      [2, 5],
      [0, 5],
      [0, 0],
    ]);
    check(notched, [
      [
        "across the notch",
        polygon([
          [2, 5],
          [3, 1],
          [4, 5],
          [2, 5],
        ]),
        false,
      ],
      [
        "the notch",
        polygon([
          [2, 5],
          [3, 2],
          [4, 5],
          [2, 5],
        ]),
        false,
      ],
      ["the opening of the notch", line([2, 5], [4, 5]), false],
      [
        "beside the notch",
        polygon([
          [2, 5],
          [0, 1],
          [3, 2],
          [2, 5],
        ]),
        true,
      ],
    ]);
  });

  it("follows a line through the point where two polygons touch", () => {
    const touching = polygons(
      [box(0, 0, 4, 8)],
      [
        [
          [4, 4],
          [6, 2],
          [6, 6],
          [4, 4],
        ],
      ],
    );
    check(touching, [
      ["through the point", line([1, 4], [6, 4]), true],
      ["beside the point", line([1, 5], [6, 5]), false],
      [
        "one polygon in each",
        polygons(
          [box(1, 1, 4, 5)],
          [
            [
              [4, 4],
              [6, 3],
              [6, 4],
              [4, 4],
            ],
          ],
        ),
        true,
      ],
    ]);
  });

  it("tests points and lines against lines", () => {
    check(
      lines(
        [
          [0, 0],
          [2, 0],
          [4, 0],
        ],
        [
          [4, 0],
          [4, 4],
        ],
      ),
      [
        ["a corner", point(2, 0), true],
        ["between two corners", point(3, 0), true],
        ["where two lines meet", point(4, 0), true],
        ["an end", point(0, 0), false],
        ["an end and a corner", points([0, 0], [2, 0]), true],
        ["a point beside the line", points([2, 0], [2, 1]), false],
        ["a piece over a corner", line([1, 0], [3, 0]), true],
        ["a piece over two lines", line([4, 3], [4, 0], [1, 0]), true],
        ["more than the line", line([3, 0], [5, 0]), false],
        ["a shortcut between two of its points", line([2, 0], [4, 2]), false],
        [
          "two pieces",
          lines(
            [
              [0, 0],
              [1, 0],
            ],
            [
              [4, 1],
              [4, 2],
            ],
          ),
          true,
        ],
        ["a polygon", polygon(box(0, 0, 4, 4)), false],
      ],
    );
    const gap = lines(
      [
        [0, 0],
        [1, 0],
      ],
      [
        [3, 0],
        [4, 0],
      ],
    );
    assert.equal(geometryContains(gap, line([0, 0], [4, 0])), false, "a gap");
    const towards = lines(
      [
        [0, 0],
        [2, 0],
      ],
      [
        [4, 0],
        [2, 0],
      ],
    );
    assert.equal(geometryContains(towards, line([1, 0], [3, 0])), true, "two ends meet");
    const apart = lines(
      [
        [2, 0],
        [0, 0],
      ],
      [
        [2, 0],
        [4, 0],
      ],
    );
    assert.equal(geometryContains(apart, line([1, 0], [3, 0])), true, "two starts meet");
    const ring = line(...box(0, 0, 2, 2));
    assert.equal(geometryContains(ring, point(0, 0)), true, "a ring has no ends");
    assert.equal(geometryContains(ring, polygon(box(0, 0, 2, 2))), false, "a line has no area");
    assert.equal(geometryContains(point(1, 2), points([1, 2], [1, 2])), true);
    assert.equal(geometryContains(point(1, 2), points()), false);
    assert.equal(geometryContains(points([1, 2], [3, 4]), point(3, 5)), false);
    assert.equal(geometryContains(points([1, 2], [3, 4]), line([1, 2], [3, 4])), false);
  });

  it("is exact where the coordinates are rounded", () => {
    // 0.1 + 0.2 is just above 0.3, so this corner is a rounding step outside.
    const edge = polygon([
      [0, 0],
      [0.3, 0],
      [0.3, 1],
      [0, 1],
      [0, 0],
    ]);
    assert.equal(geometryContains(edge, polygon(box(0, 0, 0.3, 0.5))), true);
    assert.equal(geometryContains(edge, polygon(box(0, 0, 0.1 + 0.2, 0.5))), false);
    // A district that shares a slanted border, corner by corner, with its country.
    const border: Position[] = [
      [10.1, 45.3],
      [10.7, 45.9],
      [11.3, 47.2],
      [11.9, 47.3],
    ];
    const country = polygon([...border, [14.2, 44.1], border[0]]);
    const district = polygon([...border.slice(0, 3), [11.8, 45.2], border[0]]);
    assert.equal(geometryContains(country, district), true);
    assert.equal(geometryContains(country, line(border[0], border[1], border[2])), false);
  });

  it("agrees with a count of cells for all rectangles and holes on a small grid", () => {
    const N = 4;
    const boxes: [number, number, number, number][] = [];
    for (let x0 = 0; x0 < N; x0 += 1)
      for (let x1 = x0 + 1; x1 <= N; x1 += 1)
        for (let y0 = 0; y0 < N; y0 += 1)
          for (let y1 = y0 + 1; y1 <= N; y1 += 1) boxes.push([x0, y0, x1, y1]);
    const holes = boxes.filter(([x0, y0, x1, y1]) => x0 > 0 && y0 > 0 && x1 < N && y1 < N);
    const has = ([x0, y0, x1, y1]: number[], x: number, y: number) =>
      x >= x0 && x < x1 && y >= y0 && y < y1;
    const cache: ShapeCache = new WeakMap();
    let contained = 0;
    for (const hole of holes) {
      const outer = polygon(box(0, 0, N, N), box(...hole));
      for (const inner of boxes) {
        let expected = true;
        for (let x = 0; x < N; x += 1)
          for (let y = 0; y < N; y += 1) if (has(inner, x, y) && has(hole, x, y)) expected = false;
        const actual = geometryContains(outer, polygon(box(...inner)), cache);
        assert.equal(actual, expected, `${inner} in the square without ${hole}`);
        if (actual) contained += 1;
      }
    }
    assert.ok(contained > 0 && contained < holes.length * boxes.length);
  });

  it("closes a ring that is left open, as Shapely does", () => {
    const open = polygon([
      [4, 4],
      [0, 4],
      [0, 0],
      [4, 0],
    ]);
    assert.equal(geometryContains(open, point(1, 1)), true);
    assert.equal(geometryContains(open, polygon(box(1, 1, 2, 2))), true);
    assert.equal(geometryContains(open, polygon(box(3, 3, 5, 5))), false);
  });

  it("throws for what it cannot evaluate", () => {
    const collection: Geometry = { type: "GeometryCollection", geometries: [point(1, 1)] };
    assert.throws(() => geometryContains(polygon(box(0, 0, 2, 2)), collection), /not supported/);
    assert.throws(() => geometryContains(polygon(box(0, 0, 2, 2)), point(NaN, 1)), /numbers/);
  });
});
