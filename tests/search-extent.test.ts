import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveGeocoderConfig } from "@geolibre/core";
import {
  geometryIntersectsBounds,
  isValidGeometryShape,
  resolveSearchExtent,
  searchExtentKey,
} from "../apps/geolibre-desktop/src/lib/search-extent";

const KNOXVILLE: [number, number, number, number] = [-84.5, 35.8, -83.5, 36.2];

describe("resolveSearchExtent", () => {
  it("returns unfiltered state with no notice when the filter is off", () => {
    const config = resolveGeocoderConfig({ providerId: "google" });
    assert.deepEqual(resolveSearchExtent(false, KNOXVILLE, config), {
      placeFilterApplied: false,
      notice: null,
    });
  });

  it("applies both place and feature bounds for supporting providers with a valid extent", () => {
    for (const providerId of ["nominatim", "pelias", "arcgis", "arcgis-locator", "mapbox"]) {
      const config = resolveGeocoderConfig({ providerId });
      const resolved = resolveSearchExtent(true, KNOXVILLE, config);
      assert.equal(resolved.placeFilterApplied, true, `expected ${providerId} to apply filter`);
      assert.deepEqual(resolved.placeBounds, KNOXVILLE);
      assert.deepEqual(resolved.featureBounds, KNOXVILLE);
      assert.equal(resolved.notice, null);
    }
  });

  it("reports provider-unsupported notice for providers without strict bbox support while keeping feature bounds", () => {
    const expectedLabels = [
      ["google", "Google"],
      ["mapricot", "Mapricot"],
      ["cartociudad", "CartoCiudad (IGN España)"],
      ["tianditu", "Tianditu (天地图)"],
    ] as const;
    for (const [providerId, label] of expectedLabels) {
      const config = resolveGeocoderConfig({ providerId });
      const resolved = resolveSearchExtent(true, KNOXVILLE, config);
      assert.equal(resolved.placeFilterApplied, false);
      assert.equal(resolved.placeBounds, undefined);
      assert.deepEqual(resolved.featureBounds, KNOXVILLE);
      assert.deepEqual(resolved.notice, { kind: "provider-unsupported", providerLabel: label });
    }
  });

  it("reports antimeridian notice for place search while preserving feature bounds across 180 degrees", () => {
    const config = resolveGeocoderConfig({ providerId: "nominatim" });
    const resolved = resolveSearchExtent(true, [170, -20, 190, -10], config);
    assert.equal(resolved.placeFilterApplied, false);
    assert.equal(resolved.placeBounds, undefined);
    assert.deepEqual(resolved.featureBounds, [170, -20, -170, -10]);
    assert.deepEqual(resolved.notice, { kind: "antimeridian" });
  });

  it("reports unavailable notice when map bounds are missing or invalid", () => {
    const config = resolveGeocoderConfig({ providerId: "nominatim" });
    assert.deepEqual(resolveSearchExtent(true, undefined, config), {
      placeFilterApplied: false,
      notice: { kind: "unavailable" },
    });
    assert.deepEqual(resolveSearchExtent(true, [10, 20, 10, 30], config), {
      placeFilterApplied: false,
      notice: { kind: "unavailable" },
    });
  });
});

describe("searchExtentKey", () => {
  it("normalizes and rounds extent coordinates into a stable key", () => {
    assert.equal(searchExtentKey(undefined), "invalid");
    assert.equal(
      searchExtentKey([-84.5000001, 35.8, -83.5, 36.2]),
      searchExtentKey([-84.5000002, 35.8, -83.5, 36.2]),
    );
    assert.equal(searchExtentKey([170, -20, 190, -10]), "antimeridian:170,-20,-170,-10");
  });
});

describe("isValidGeometryShape", () => {
  it("accepts well-formed geometries and rejects non-array coordinates or geometries", () => {
    assert.equal(isValidGeometryShape({ type: "Point", coordinates: [0, 0] }), true);
    assert.equal(isValidGeometryShape({ type: "MultiPoint", coordinates: [[0, 0]] }), true);
    assert.equal(isValidGeometryShape({ type: "MultiPoint", coordinates: 5 }), false);
    assert.equal(isValidGeometryShape({ type: "Polygon", coordinates: [5] }), false);
    assert.equal(isValidGeometryShape({ type: "GeometryCollection", geometries: "bad" }), false);
    assert.equal(
      isValidGeometryShape({
        type: "GeometryCollection",
        geometries: [{ type: "Point", coordinates: [1, 2] }],
      }),
      true,
    );
    assert.equal(isValidGeometryShape(null), false);
  });
});

describe("geometryIntersectsBounds", () => {
  it("handles MultiPoint, antimeridian lines and polygons, and 180/-180 meridian points", () => {
    assert.equal(
      geometryIntersectsBounds(
        {
          type: "MultiPoint",
          coordinates: [
            [-2, -2],
            [2, 2],
          ],
        },
        [-0.1, -0.1, 0.1, 0.1],
      ),
      false,
    );
    // Point at +180 matches an extent whose west edge is -180.
    assert.equal(
      geometryIntersectsBounds({ type: "Point", coordinates: [180, 0] }, [-180, -1, -170, 1]),
      true,
    );
    // Line crossing the antimeridian intersects a viewport straddling 180 degrees.
    assert.equal(
      geometryIntersectsBounds(
        {
          type: "LineString",
          coordinates: [
            [175, -15],
            [-175, -15],
          ],
        },
        [178, -16, -178, -14],
      ),
      true,
    );
    // Polygon spanning the antimeridian contains a viewport inside it.
    assert.equal(
      geometryIntersectsBounds(
        {
          type: "Polygon",
          coordinates: [
            [
              [170, -25],
              [-170, -25],
              [-170, -5],
              [170, -5],
              [170, -25],
            ],
          ],
        },
        [178, -16, -178, -14],
      ),
      true,
    );
  });
});
