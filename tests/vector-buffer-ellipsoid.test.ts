/**
 * Regression tests for ellipsoidal buffers, circles, sectors, and derived
 * geometry buffers (GeoLibre#3267, step 3).
 *
 * All distances are checked against GeographicLib on the active body's
 * ellipsoid (WGS 84 for Earth, IAU 2000 for Mars, sphere for the Moon).
 */
import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import {
  DEFAULT_LAYER_STYLE,
  geodesicDistance,
  geodesicRingArea,
  getEllipsoid,
  setActiveEllipsoidId,
  type GeoLibreLayer,
} from "@geolibre/core";
import { buildGeneratedGeometry, loadGeometryBuffer } from "@geolibre/map/derived-geometry";
import { getVectorTool, runAlgorithmCapture } from "@geolibre/processing";
import type { Feature, FeatureCollection, Geometry, Polygon, Position } from "geojson";

afterEach(() => setActiveEllipsoidId("earth"));

function layer(features: Feature[]): GeoLibreLayer {
  return {
    id: "input",
    name: "input",
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: { type: "FeatureCollection", features },
  };
}

async function runTool(
  toolId: string,
  features: Feature[],
  parameters: Record<string, unknown>,
): Promise<FeatureCollection> {
  const tool = getVectorTool(toolId);
  assert.ok(tool, `tool ${toolId} is registered`);
  const output = await runAlgorithmCapture(
    tool,
    { layer: "input", ...parameters },
    { layers: [layer(features)], log: () => {} },
  );
  assert.ok(output, `tool ${toolId} returned output`);
  return output as FeatureCollection;
}

function assertClose(actual: number, expected: number, tolerance: number, label = ""): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label ? `${label}: ` : ""}expected ${expected} ± ${tolerance}, got ${actual}`,
  );
}

describe("ellipsoidal buffer tool (#3267)", () => {
  const cities: [string, Position][] = [
    ["Roma", [12.4964, 41.9028]],
    ["Bolzano", [11.3548, 46.4983]],
    ["Lampedusa", [12.6064, 35.5097]],
  ];
  for (const [city, coord] of cities) {
    it(`buffers ${city} by 10,000 m as a true WGS 84 geodesic circle`, async () => {
      // On the sphere of mean radius, a 10 km buffer at these latitudes ranges
      // from 9,978 m N-S in Lampedusa to 10,028.9 m E-W in Bolzano (#3267).
      const output = await runTool(
        "buffer",
        [
          {
            type: "Feature",
            properties: { city },
            geometry: { type: "Point", coordinates: coord },
          },
        ],
        { distance: 10_000, units: "meters" },
      );
      const poly = output.features[0].geometry as Polygon;
      assert.equal(poly.type, "Polygon");
      const ring = poly.coordinates[0];
      for (const vertex of ring) {
        assertClose(geodesicDistance(coord, vertex), 10_000, 1e-4, `${city} vertex`);
      }
      // Area of a 64-gon inscribed in a 10 km disc: 313.65 km² (within 0.2% of πr²).
      const area = geodesicRingArea(ring);
      const exactDisc = Math.PI * 10_000 * 10_000;
      assert.ok(
        Math.abs(area - exactDisc) / exactDisc < 0.002,
        `${city} disc area ${area} vs ${exactDisc}`,
      );
    });
  }

  it("buffers lines with true WGS 84 perpendicular width in both N-S and E-W orientations", async () => {
    // North-south line near Bolzano (46.5°N) and east-west line near Roma (41.9°N).
    // Check the east/west and north/south endcap-join vertices at each line endpoint:
    // on WGS 84 they sit 10,000 m from the centreline (a spherical buffer is ~29 m off).
    const nsLine: Feature = {
      type: "Feature",
      properties: { name: "ns" },
      geometry: {
        type: "LineString",
        coordinates: [
          [11.35, 46.4],
          [11.35, 46.6],
        ],
      },
    };
    const nsOut = await runTool("buffer", [nsLine], { distance: 10_000, units: "meters" });
    const nsRing = (nsOut.features[0].geometry as Polygon).coordinates[0];
    const eastMost = nsRing.reduce((best, p) => (p[0] > best[0] ? p : best), nsRing[0]);
    const westMost = nsRing.reduce((best, p) => (p[0] < best[0] ? p : best), nsRing[0]);
    assertClose(
      geodesicDistance([11.35, eastMost[1]], eastMost),
      10_000,
      0.5,
      "N-S line east width",
    );
    assertClose(
      geodesicDistance([11.35, westMost[1]], westMost),
      10_000,
      0.5,
      "N-S line west width",
    );

    const ewLine: Feature = {
      type: "Feature",
      properties: { name: "ew" },
      geometry: {
        type: "LineString",
        coordinates: [
          [12.3, 41.9],
          [12.7, 41.9],
        ],
      },
    };
    const ewOut = await runTool("buffer", [ewLine], { distance: 10_000, units: "meters" });
    const ewRing = (ewOut.features[0].geometry as Polygon).coordinates[0];
    const northMost = ewRing.reduce((best, p) => (p[1] > best[1] ? p : best), ewRing[0]);
    const southMost = ewRing.reduce((best, p) => (p[1] < best[1] ? p : best), ewRing[0]);
    assertClose(
      geodesicDistance([northMost[0], 41.9], northMost),
      10_000,
      1.0,
      "E-W line north width",
    );
    assertClose(
      geodesicDistance([southMost[0], 41.9], southMost),
      10_000,
      1.0,
      "E-W line south width",
    );
  });

  it("buffers on Mars and the Moon using each body's own ellipsoid", async () => {
    for (const bodyId of ["mars", "moon"] as const) {
      setActiveEllipsoidId(bodyId);
      const ellipsoid = getEllipsoid(bodyId);
      const center: Position = [0, 30];
      const output = await runTool(
        "buffer",
        [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: center } }],
        { distance: 50, units: "kilometers" },
      );
      const ring = (output.features[0].geometry as Polygon).coordinates[0];
      for (const vertex of ring) {
        assertClose(geodesicDistance(center, vertex, ellipsoid), 50_000, 1e-3, `${bodyId} radius`);
      }
    }
  });

  it("buffers a GeometryCollection feature into a single polygon", async () => {
    const output = await runTool(
      "buffer",
      [
        {
          type: "Feature",
          properties: { id: "gc" },
          geometry: {
            type: "GeometryCollection",
            geometries: [
              { type: "Point", coordinates: [12.5, 41.9] },
              {
                type: "LineString",
                coordinates: [
                  [12.5, 41.9],
                  [12.55, 41.9],
                ],
              },
            ],
          },
        },
      ],
      { distance: 5, units: "kilometers" },
    );
    assert.equal(output.features.length, 1);
    assert.equal(output.features[0].geometry.type, "Polygon");
    assert.equal(output.features[0].properties?.id, "gc");
  });
});

describe("ellipsoidal cell-site coverage (#3267)", () => {
  it("places sector and full-circle arc vertices at exact WGS 84 and Mars radii", async () => {
    const bolzano: Position = [11.3548, 46.4983];
    const wedgeOut = await runTool(
      "cell-sectors",
      [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: bolzano } }],
      { azimuth: 90, radius: 10, beamwidth: 65, units: "kilometers" },
    );
    const wedgeRing = (wedgeOut.features[0].geometry as Polygon).coordinates[0];
    for (const vertex of wedgeRing.slice(1, -1)) {
      assertClose(geodesicDistance(bolzano, vertex), 10_000, 1e-4, "Bolzano sector arc");
    }

    setActiveEllipsoidId("mars");
    const mars = getEllipsoid("mars");
    const center: Position = [0, 30];
    const marsOut = await runTool(
      "cell-sectors",
      [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: center } }],
      { azimuth: 0, radius: 20, beamwidth: 360, units: "kilometers" },
    );
    const marsRing = (marsOut.features[0].geometry as Polygon).coordinates[0];
    for (const vertex of marsRing) {
      assertClose(geodesicDistance(center, vertex, mars), 20_000, 1e-3, "Mars circle");
    }
  });

  it("splits a sector that crosses the antimeridian without wrapping", async () => {
    const output = await runTool(
      "cell-sectors",
      [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [179.9, 0] } }],
      { azimuth: 90, radius: 50, beamwidth: 90, units: "kilometers" },
    );
    assert.equal(output.features.length, 1);
    assert.equal(output.features[0].geometry.type, "MultiPolygon");
  });

  it("skips sub-ULP narrow beams and out-of-range latitudes with an accurate skip log", async () => {
    const tool = getVectorTool("cell-sectors");
    assert.ok(tool);
    const logs: string[] = [];
    const output = (await runAlgorithmCapture(
      tool,
      { layer: "input", azimuth: 90, radius: 10, beamwidth: 1e-15, units: "kilometers" },
      {
        layers: [
          layer([
            { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [10, 45] } },
            { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [10, 91] } },
          ]),
        ],
        log: (msg) => logs.push(msg),
      },
    )) as FeatureCollection;
    assert.equal(output.features.length, 0);
    assert.ok(
      logs.some((line) => /Skipped 2 site\(s\).*invalid coordinates/i.test(line)),
      `expected skip log mentioning invalid coordinates, got: ${logs.join(" | ")}`,
    );
  });
});

describe("ellipsoidal derived-geometry buffer (#3267)", () => {
  before(loadGeometryBuffer);
  function assertNoAntimeridianJump(geometry: Geometry): void {
    const rings =
      geometry.type === "Polygon"
        ? geometry.coordinates
        : geometry.type === "MultiPolygon"
          ? geometry.coordinates.flat()
          : [];
    assert.ok(rings.length > 0, `expected polygonal geometry, got ${geometry.type}`);
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i += 1) {
        const [lon] = ring[i];
        assert.ok(lon >= -180 && lon <= 180, `longitude ${lon} out of [-180, 180]`);
        if (i > 0) {
          assert.ok(
            Math.abs(lon - ring[i - 1][0]) <= 180,
            `ring jumps across antimeridian: ${ring[i - 1][0]} -> ${lon}`,
          );
        }
      }
    }
  }

  it("renders a 10 km Roma buffer at true WGS 84 radius", () => {
    const roma: Position = [12.4964, 41.9028];
    const derived = buildGeneratedGeometry(
      {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: roma } },
        ],
      },
      "buffer",
      10_000,
    );
    assert.ok(derived);
    const ring = (derived.features[0].geometry as Polygon).coordinates[0];
    for (const vertex of ring) {
      assertClose(geodesicDistance(roma, vertex), 10_000, 1e-4, "derived Roma buffer");
    }
  });

  it("splits derived buffers crossing ±180° for points, lines, and split MultiPolygons", () => {
    const crossingPoint: Feature = {
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [179.99, 0] },
    };
    const crossingLine: Feature = {
      type: "Feature",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [179, 0],
          [-179, 0],
        ],
      },
    };
    const splitFiji: Feature = {
      type: "Feature",
      properties: {},
      geometry: {
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [178, -17],
              [180, -17],
              [180, -16],
              [178, -16],
              [178, -17],
            ],
          ],
          [
            [
              [-180, -17],
              [-179, -17],
              [-179, -16],
              [-180, -16],
              [-180, -17],
            ],
          ],
        ],
      },
    };
    const derived = buildGeneratedGeometry(
      {
        type: "FeatureCollection",
        features: [crossingPoint, crossingLine, splitFiji],
      },
      "buffer",
      10_000,
    );
    assert.ok(derived);
    assert.equal(derived.features.length, 3);
    for (const feature of derived.features) {
      assert.equal(feature.geometry.type, "MultiPolygon");
      assertNoAntimeridianJump(feature.geometry);
    }
  });
});
