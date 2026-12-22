import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_DIGIPIN_GRID_SETTINGS,
  DIGIPIN_BOUNDS,
  DIGIPIN_CHILDREN_PER_CELL,
  DIGIPIN_VIEWPORT_CELL_LIMIT,
  decodeDigipin,
  digipinCellAtLngLat,
  digipinCellFeature,
  digipinCellSize,
  digipinGridForBounds,
  digipinNeighborCells,
  digipinParentCell,
  encodeDigipin,
  normalizeDigipinLongitude,
  normalizeDigipinGridSettings,
} from "../packages/plugins/src/plugins/maplibre-digipin";

describe("DIGIPIN codec", () => {
  it("matches published India Post and reference implementation vectors", () => {
    assert.equal(encodeDigipin(28.622788, 77.213033), "39J49LL8T4");
    assert.equal(encodeDigipin(22.2433683, 73.2019148), "3LCL67647F");

    const dakBhawan = decodeDigipin("39J49LL8T4");
    assert.ok(dakBhawan);
    assert.ok(dakBhawan.bbox[0] <= 77.213033 && 77.213033 <= dakBhawan.bbox[2]);
    assert.ok(dakBhawan.bbox[1] <= 28.622788 && 28.622788 <= dakBhawan.bbox[3]);
    assert.equal(
      encodeDigipin(dakBhawan.latitudeCenter, dakBhawan.longitudeCenter),
      dakBhawan.code,
    );
  });

  it("round-trips cell centers at every level", () => {
    for (const [lat, lon] of [
      [2.5, 63.5],
      [12.9716, 77.5946],
      [28.6139, 77.209],
      [38.5, 99.5],
    ] as const) {
      for (let level = 1; level <= 10; level += 1) {
        const code = encodeDigipin(lat, lon, level);
        assert.ok(code);
        const cell = decodeDigipin(code);
        assert.ok(cell);
        assert.equal(cell.level, level);
        assert.equal(encodeDigipin(cell.latitudeCenter, cell.longitudeCenter, level), code);
        assert.ok(cell.bbox[2] - cell.bbox[0] <= digipinCellSize(level) * (1 + 1e-10));
      }
    }
  });

  it("uses the official eastward/northward boundary rule", () => {
    assert.equal(encodeDigipin(2.5, 63.5, 1), "L");
    assert.equal(encodeDigipin(38.5, 99.5, 1), "8");
    assert.equal(encodeDigipin(11.5, 72.5, 1), "4");
    assert.equal(encodeDigipin(11.5 - 1e-9, 72.5 - 1e-9, 1), "L");
  });

  it("rejects out-of-bounds coordinates, malformed codes, and invalid levels", () => {
    for (const [lat, lon] of [
      [2.4999, 77],
      [38.5001, 77],
      [20, 63.4999],
      [20, 99.5001],
      [Number.NaN, 77],
    ] as const) {
      assert.equal(encodeDigipin(lat, lon), null);
    }
    for (const code of ["", "39J49LL8T44", "39G49LL8T4", "39J-49L-L8T4"]) {
      assert.equal(decodeDigipin(code), null, code);
    }
    assert.throws(() => encodeDigipin(20, 77, 0), RangeError);
    assert.throws(() => digipinCellSize(11), RangeError);
  });
});

describe("DIGIPIN grid plugin helpers", () => {
  it("normalizes persisted settings", () => {
    assert.deepEqual(normalizeDigipinGridSettings(undefined), DEFAULT_DIGIPIN_GRID_SETTINGS);
    assert.deepEqual(
      normalizeDigipinGridSettings({
        autoResolution: false,
        resolution: 99,
        fillColor: "#ABCDEF",
        fillOpacity: -1,
        lineColor: "bad",
        lineWidth: 99,
        showLabels: false,
        includeNeighbors: true,
        includeParent: true,
      }),
      {
        autoResolution: false,
        resolution: 10,
        fillColor: "#abcdef",
        fillOpacity: 0,
        lineColor: DEFAULT_DIGIPIN_GRID_SETTINGS.lineColor,
        lineWidth: 8,
        showLabels: false,
        includeNeighbors: true,
        includeParent: true,
      },
    );
  });

  it("creates unique, export-ready cells covering an intersecting viewport", () => {
    const size = digipinCellSize(6);
    const grid = digipinGridForBounds(
      [77.213033 - 3 * size, 28.622788 - 3 * size, 77.213033 + 3 * size, 28.622788 + 3 * size],
      6,
    );
    assert.ok(grid.features.length >= 36);
    const ids = grid.features.map((feature) => feature.properties?.digipin as string);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes(encodeDigipin(28.622788, 77.213033, 6)!));

    const feature = digipinCellFeature(ids[0]);
    assert.equal(feature.properties?.level, 6);
    assert.equal(feature.properties?.resolution, 6);
    assert.equal(feature.geometry.coordinates[0].length, 5);
    assert.deepEqual(feature.geometry.coordinates[0][0], feature.geometry.coordinates[0][4]);
  });

  it("returns an empty grid outside India and enforces the viewport cap", () => {
    assert.deepEqual(digipinGridForBounds([-123, 37, -122, 38], 4).features, []);
    assert.throws(
      () => digipinGridForBounds([...DIGIPIN_BOUNDS], 10, DIGIPIN_VIEWPORT_CELL_LIMIT),
      RangeError,
    );
  });

  it("draws a wrapped viewport in its visible world copy", () => {
    const canonical = digipinGridForBounds([77, 28.5, 77.5, 29], 4);
    const wrapped = digipinGridForBounds([437, 28.5, 437.5, 29], 4);
    assert.deepEqual(
      wrapped.features.map((feature) => feature.properties?.digipin),
      canonical.features.map((feature) => feature.properties?.digipin),
    );
    assert.deepEqual(
      wrapped.features.map((feature) => feature.geometry.coordinates[0]),
      canonical.features.map((feature) =>
        feature.geometry.coordinates[0].map(([longitude, latitude]) => [longitude + 360, latitude]),
      ),
    );

    const split = digipinGridForBounds([90, 28.5, 430, 29], 2);
    const splitLongitudes = split.features.flatMap((feature) =>
      feature.geometry.coordinates[0].map(([longitude]) => longitude),
    );
    assert.ok(splitLongitudes.some((longitude) => longitude < 100));
    assert.ok(splitLongitudes.some((longitude) => longitude > 420));
  });

  it("normalizes clicks from a wrapped world copy before encoding", () => {
    assert.equal(normalizeDigipinLongitude(437.25), 77.25);
    assert.equal(digipinCellAtLngLat(437.25, 28.75, 4), encodeDigipin(28.75, 77.25, 4));
    assert.equal(digipinCellAtLngLat(-282.75, 28.75, 4), encodeDigipin(28.75, 77.25, 4));
  });

  it("finds parents, children, and edge neighbors", () => {
    const cell = encodeDigipin(28.622788, 77.213033, 8)!;
    assert.equal(digipinParentCell(cell), cell.slice(0, -1));
    assert.equal(digipinParentCell(cell[0]), null);
    assert.equal(DIGIPIN_CHILDREN_PER_CELL, 16);

    const neighbors = digipinNeighborCells(cell);
    assert.equal(neighbors.length, 5);
    assert.ok(neighbors.includes(cell));
    assert.equal(digipinNeighborCells("L").length, 3);
    assert.deepEqual(digipinNeighborCells("invalid"), []);
  });
});
