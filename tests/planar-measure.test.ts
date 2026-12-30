import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { getEllipsoid, getMapCrsPreset, setActiveEllipsoidId, useAppStore } from "@geolibre/core";
import type { Geometry } from "geojson";
import proj4 from "proj4";
import { compileExpression } from "../apps/geolibre-desktop/src/lib/attribute-expression";
import {
  measureArea,
  measureLength,
  measurePerimeter,
} from "../apps/geolibre-desktop/src/lib/geometry-measure";
import {
  createPlanarMeasureCalculator,
  createPlanarProjector,
  isMetricGridDefinition,
  planarGridFor,
  planarLengthMeters,
  planarRingAreaMeters,
  utmGridFor,
  utmZoneFor,
} from "../packages/plugins/src/planar-measure";
import {
  bindMeasureControlEllipsoid,
  getMeasureMethod,
  measureCalculatorFor,
  setMeasureMethod,
  subscribeMeasureMethod,
  teardownMeasureControl,
} from "../packages/plugins/src/plugins/components/measure";

const earth = getEllipsoid("earth");

/**
 * TEST_PLAN §3.1 fixture: a 1 km × 1 km square at (46.7°E, 24.7°N) laid out in
 * EPSG:32638 metres, so its planar area is exactly 1,000,000 m² and its planar
 * perimeter exactly 4,000 m. The geodesic values differ by UTM's scale
 * distortion at that spot (about 0.01 % away from the central meridian).
 */
const UTM38 = "+proj=utm +zone=38 +datum=WGS84 +units=m +no_defs";
function squareAt(lon: number, lat: number, side: number, def = UTM38): [number, number][] {
  const toGrid = proj4("EPSG:4326", def);
  const [x, y] = toGrid.forward([lon, lat]) as [number, number];
  const corners: [number, number][] = [
    [x, y],
    [x + side, y],
    [x + side, y + side],
    [x, y + side],
    [x, y],
  ];
  return corners.map((c) => toGrid.inverse(c) as [number, number]);
}
const TEST_SQUARE: Geometry = { type: "Polygon", coordinates: [squareAt(46.7, 24.7, 1000)] };

function assertClose(actual: number, expected: number, tolerance: number, label = ""): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label} expected ${expected} ± ${tolerance}, got ${actual}`,
  );
}

describe("planar measurement", () => {
  afterEach(() => {
    setActiveEllipsoidId("earth");
    setMeasureMethod("geodesic");
    useAppStore.setState((state) => ({
      preferences: { ...state.preferences, map: { ...state.preferences.map, mapCrs: undefined } },
    }));
  });

  it("picks the UTM zone of the first vertex on Earth, with the EPSG code", () => {
    assert.equal(utmZoneFor(46.7), 38);
    assert.equal(utmZoneFor(-179.9), 1);
    assert.equal(utmZoneFor(179.9), 60);
    assert.equal(utmZoneFor(0), 31);
    assert.deepEqual(utmGridFor(46.7, 24.7, earth).code, "EPSG:32638");
    assert.equal(utmGridFor(46.7, 24.7, earth).label, "UTM 38N");
    assert.equal(utmGridFor(-58, -34.6, earth).code, "EPSG:32721");
    assert.match(utmGridFor(-58, -34.6, earth).definition, /\+y_0=10000000/);
    const mars = utmGridFor(137.4, -4.6, getEllipsoid("mars"));
    assert.equal(mars.code, "TM:53S");
    assert.match(mars.definition, /\+a=3396190/);
    // An active projected map CRS wins over the zone.
    const grid = planarGridFor([8.5, 47.4], earth, {
      code: "EPSG:2056",
      definition:
        "+proj=somerc +lat_0=46.9524055555556 +lon_0=7.43958333333333 +k_0=1 +x_0=2600000 +y_0=1200000 +ellps=bessel +towgs84=674.374,15.056,405.346,0,0,0,0 +units=m +no_defs",
    });
    assert.equal(grid.code, "EPSG:2056");
    assert.equal(grid.label, "EPSG:2056");
  });

  it("measures a 1 km square exactly on its grid and within distortion geodesically", () => {
    const projector = createPlanarProjector(utmGridFor(46.7, 24.7, earth), earth);
    const ring = TEST_SQUARE.type === "Polygon" ? TEST_SQUARE.coordinates[0] : [];
    assertClose(planarRingAreaMeters(ring, projector), 1_000_000, 1e-3, "planar area");
    assertClose(planarLengthMeters(ring, projector), 4_000, 1e-5, "planar perimeter");
    assertClose(measureArea(TEST_SQUARE, "square-meters", "planar"), 1_000_000, 1e-3);
    assertClose(measurePerimeter(TEST_SQUARE, "meters", "planar"), 4_000, 1e-5);
    assertClose(measureArea(TEST_SQUARE, "hectares", "planar"), 100, 1e-7);
    const geodesicArea = measureArea(TEST_SQUARE);
    const geodesicPerimeter = measurePerimeter(TEST_SQUARE);
    // UTM scale at 46.7°E (1.7° east of zone 38's central meridian 45°E) is
    // ~0.99963 on lengths, so the true figure is a little larger than the grid one.
    assert.ok(
      geodesicArea > 1_000_000 && geodesicArea < 1_001_000,
      `geodesic area ${geodesicArea}`,
    );
    assert.ok(
      geodesicPerimeter > 4_000 && geodesicPerimeter < 4_002,
      `geodesic perimeter ${geodesicPerimeter}`,
    );
    // The default is still geodesic, as before.
    assert.equal(measureArea(TEST_SQUARE, "square-meters", "geodesic"), geodesicArea);
  });

  it("measures lines and multi-geometries planar, and refuses an unknown method", () => {
    const line: Geometry = {
      type: "LineString",
      coordinates: squareAt(46.7, 24.7, 1000).slice(0, 3),
    };
    assertClose(measureLength(line, "meters", "planar"), 2_000, 1e-5);
    assertClose(measureLength(line, "kilometers", "planar"), 2, 1e-8);
    const multi: Geometry = {
      type: "MultiPolygon",
      coordinates: [[squareAt(46.7, 24.7, 1000)], [squareAt(46.75, 24.75, 500)]],
    };
    assertClose(measureArea(multi, "square-meters", "planar"), 1_250_000, 1e-2);
    assert.throws(
      () => measureArea(TEST_SQUARE, "square-meters", "plannar" as never),
      /Unknown measure method: "plannar"/,
    );
    assert.equal(measureLength(null, "meters", "planar"), 0);
  });

  it("follows the project's projected map CRS preset in the Field Calculator", () => {
    const preset = getMapCrsPreset("earth-arctic");
    assert.ok(preset, "the Arctic preset exists");
    useAppStore.setState((state) => ({
      preferences: { ...state.preferences, map: { ...state.preferences.map, mapCrs: preset.id } },
    }));
    // A square laid out in the preset's own grid is exact there and not in UTM.
    const polarSquare: Geometry = {
      type: "Polygon",
      coordinates: [squareAt(-45, 80, 1000, preset.definition)],
    };
    assertClose(
      measureArea(polarSquare, "square-meters", "planar"),
      1_000_000,
      1e-2,
      "preset grid",
    );
    useAppStore.setState((state) => ({
      preferences: { ...state.preferences, map: { ...state.preferences.map, mapCrs: undefined } },
    }));
    const inUtm = measureArea(polarSquare, "square-meters", "planar");
    assert.ok(Math.abs(inUtm - 1_000_000) > 1, `UTM differs from the polar grid: ${inUtm}`);
  });

  it("measures in UTM, not in degrees, when the map CRS is geographic or not in metres", () => {
    assert.equal(isMetricGridDefinition("+proj=longlat +datum=WGS84 +no_defs"), false);
    assert.equal(isMetricGridDefinition("+proj=longlat +R=1737400 +no_defs"), false);
    assert.equal(
      isMetricGridDefinition("+proj=tmerc +lat_0=0 +lon_0=-87 +k=0.9996 +x_0=500000 +units=us-ft"),
      false,
    );
    assert.equal(isMetricGridDefinition("+proj=utm +zone=38 +datum=WGS84 +units=m +no_defs"), true);
    assert.equal(isMetricGridDefinition("+proj=stere +lat_0=90 +k=1 +datum=WGS84"), true);
    const plateCarree = getMapCrsPreset("earth-cylindrical");
    assert.ok(plateCarree, "the Plate Carrée preset exists");
    const grid = planarGridFor([42.5, 16.9], earth, {
      code: plateCarree.code,
      definition: plateCarree.definition,
    });
    assert.equal(grid.code, "EPSG:32638");
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: { ...state.preferences.map, mapCrs: plateCarree.id },
      },
    }));
    const oneDegreeEast: Geometry = {
      type: "LineString",
      coordinates: [
        [42.5, 16.9],
        [43.5, 16.9],
      ],
    };
    const planar = measureLength(oneDegreeEast, "meters", "planar");
    useAppStore.setState((state) => ({
      preferences: { ...state.preferences, map: { ...state.preferences.map, mapCrs: undefined } },
    }));
    assert.equal(planar, measureLength(oneDegreeEast, "meters", "planar"));
    assert.ok(planar > 105_000 && planar < 108_000, `about 106 km on the ground, got ${planar}`);
  });

  it("the Field Calculator accepts the method as the second helper argument", () => {
    const planar = compileExpression('$area("square-meters", "planar")', []);
    const geodesic = compileExpression("$area()", []);
    assertClose(Number(planar.evaluate({}, 0, TEST_SQUARE)), 1_000_000, 1e-3);
    assert.ok(Number(geodesic.evaluate({}, 0, TEST_SQUARE)) > 1_000_000);
    const typo = compileExpression('$length("meters", "plannar")', []);
    assert.throws(() => typo.evaluate({}, 0, TEST_SQUARE), /Unknown measure method/);
  });

  it("the planar MeasureControl calculator is a consistent plane: bearing, destination, area", () => {
    const seen: string[] = [];
    const calc = createPlanarMeasureCalculator(earth, undefined, (grid) => seen.push(grid.label));
    const start = { lng: 46.7, lat: 24.7 };
    const east = calc.destination!(start, 1000, 90);
    assertClose(calc.distance(start, east), 1000, 1e-6);
    assertClose(calc.bearing!(start, east), 90, 1e-9);
    const north = calc.destination!(start, 1000, 0);
    const corner = calc.destination!(east, 1000, 0);
    assertClose(calc.area([start, east, corner, north]), 1_000_000, 1e-3);
    assertClose(calc.circleArea!(start, 10), Math.PI * 100, 1e-9);
    assert.ok(
      seen.every((label) => label === "UTM 38N"),
      seen.join(","),
    );
    // A projected map CRS is used when the host reports one.
    const seenCodes: string[] = [];
    const swiss = createPlanarMeasureCalculator(
      earth,
      {
        code: "EPSG:2056",
        definition:
          "+proj=somerc +lat_0=46.9524055555556 +lon_0=7.43958333333333 +k_0=1 +x_0=2600000 +y_0=1200000 +ellps=bessel +towgs84=674.374,15.056,405.346,0,0,0,0 +units=m +no_defs",
      },
      (grid) => seenCodes.push(grid.code),
    );
    assert.ok(swiss.distance({ lng: 7.44, lat: 46.95 }, { lng: 7.45, lat: 46.95 }) > 700);
    assert.equal(seenCodes.at(-1), "EPSG:2056");
  });

  it("the planar calculator reads the map CRS at each measurement", () => {
    const arctic = getMapCrsPreset("earth-arctic");
    assert.ok(arctic, "the Arctic preset exists");
    let active: { code: string; definition: string } | null = null;
    const grids: string[] = [];
    const calculator = createPlanarMeasureCalculator(
      earth,
      () => active,
      (grid) => grids.push(grid.code),
    );
    const a = { lng: -45, lat: 80 };
    const b = { lng: -44, lat: 80 };
    const inUtm = calculator.distance(a, b);
    active = { code: arctic.code, definition: arctic.definition };
    const onArctic = calculator.distance(a, b);
    assert.deepEqual(grids, ["EPSG:32623", arctic.code]);
    assert.ok(Math.abs(inUtm - onArctic) > 0.01, `grids differ: ${inUtm} vs ${onArctic}`);
    // A geographic map CRS set later still measures in UTM.
    active = { code: "EPSG:4326", definition: "+proj=longlat +datum=WGS84 +no_defs" };
    assert.equal(calculator.distance(a, b), inUtm);
  });

  it("the panel's method survives a body switch and is validated", () => {
    const calls: string[] = [];
    const control = {
      setCalculator: (calc: unknown) => {
        calls.push(
          calc && typeof calc === "object" && "circleArea" in calc ? "planar" : "geodesic",
        );
      },
      setRadius: () => {},
    };
    assert.equal(getMeasureMethod(), "geodesic");
    setMeasureMethod("planar");
    const unsubscribe = bindMeasureControlEllipsoid(control as never);
    assert.deepEqual(calls, ["planar"]);
    useAppStore.setState((state) => ({
      preferences: { ...state.preferences, map: { ...state.preferences.map, ellipsoidId: "mars" } },
    }));
    assert.deepEqual(calls, ["planar", "planar"]);
    unsubscribe();
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        map: { ...state.preferences.map, ellipsoidId: "earth" },
      },
    }));
    assert.throws(() => setMeasureMethod("spherical" as never), /Measure method must be one of/);
    const geodesic = measureCalculatorFor("geodesic", earth);
    assert.equal("circleArea" in geodesic, false);
    const planar = measureCalculatorFor("planar", earth);
    assert.equal(typeof planar.circleArea, "function");
  });

  it("closing the panel returns the method to geodesic, like the units", () => {
    setMeasureMethod("planar");
    let notified = 0;
    const unsubscribe = subscribeMeasureMethod(() => {
      notified += 1;
    });
    const app = { removeMapControl: () => true, getMap: () => null };
    teardownMeasureControl(app as never);
    unsubscribe();
    assert.equal(getMeasureMethod(), "geodesic");
    assert.equal(notified, 1);
  });
});
