import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DOMParser } from "linkedom";
import { parseGpxLayer } from "../apps/geolibre-desktop/src/lib/gpx";

const originalParser = Object.getOwnPropertyDescriptor(globalThis, "DOMParser");
Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: DOMParser });
process.on("exit", () => {
  if (originalParser) Object.defineProperty(globalThis, "DOMParser", originalParser);
  else Reflect.deleteProperty(globalThis, "DOMParser");
});

describe("parseGpxLayer", () => {
  it("parses waypoints, routes, tracks, and optional point features", () => {
    const result = parseGpxLayer(
      `<?xml version="1.0" encoding="UTF-8"?>
      <gpx version="1.1">
        <wpt lat="35.9" lon="-83.9"><ele>270</ele><name>0012</name></wpt>
        <rte>
          <name>Route A</name>
          <rtept lat="35.9" lon="-83.9"><name>Start</name></rtept>
          <rtept lat="36.0" lon="-84.0"><name>End</name></rtept>
        </rte>
        <trk>
          <name>Track 1</name>
          <trkseg>
            <trkpt lat="35.9" lon="-83.9"><ele>100</ele></trkpt>
            <trkpt lat="36.0" lon="-84.0"><ele>120</ele></trkpt>
          </trkseg>
        </trk>
      </gpx>`,
      { includeRoutePoints: true, includeTrackPoints: true },
    );

    assert.equal(result.waypointCount, 1);
    assert.equal(result.waypoints.features[0].properties?.name, "0012");
    assert.equal(result.routeCount, 1);
    assert.equal(result.routePointCount, 2);
    assert.equal(result.trackCount, 1);
    assert.equal(result.trackPointCount, 2);
  });

  it("handles route segments with more than 125k points without overflowing the call stack", () => {
    const count = 140_000;
    const points = '<rtept lat="35.9" lon="-83.9"/>'.repeat(count);
    const result = parseGpxLayer(`<gpx><rte>${points}</rte></gpx>`, {
      includeRoutePoints: true,
    });

    assert.equal(result.routeCount, 1);
    assert.equal(result.routePointCount, count);
    assert.equal(result.routePoints.features.length, count);
  });

  it("handles track segments with more than 125k points without overflowing the call stack", () => {
    const count = 140_000;
    const points = '<trkpt lat="35.9" lon="-83.9"/>'.repeat(count);
    const result = parseGpxLayer(`<gpx><trk><trkseg>${points}</trkseg></trk></gpx>`, {
      includeTrackPoints: true,
    });

    assert.equal(result.trackCount, 1);
    assert.equal(result.trackPointCount, count);
    assert.equal(result.trackPoints.features.length, count);
  });
});
