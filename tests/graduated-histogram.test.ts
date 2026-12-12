import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampDraggedBreakValue,
  computeGraduatedHistogram,
  recolorStopsWithRamp,
  roundHistogramBreakValue,
} from "../apps/geolibre-desktop/src/components/panels/style-panel/graduated-histogram";

describe("graduated-histogram", () => {
  const stops = [
    { value: 0, color: "#eff6ff" },
    { value: 25, color: "#93c5fd" },
    { value: 50, color: "#3b82f6" },
    { value: 75, color: "#1d4ed8" },
  ];

  it("computes bins and preserves original stopIndex in breakPositions", () => {
    const values = [0, 10, 20, 30, 40, 50, 60, 70, 80, 100];
    const data = computeGraduatedHistogram(values, stops, 10);
    assert.ok(data);
    assert.equal(data.totalCount, 10);
    assert.equal(data.bins.length, 10);
    assert.deepEqual(
      data.breakPositions.map((b) => b.stopIndex),
      [0, 1, 2, 3],
    );
    assert.equal(data.breakPositions[2].position, 0.5);
  });

  it("clamps dragged breaks strictly between neighboring stops without inversion", () => {
    // Dragging stop index 2 (value 50) past stop 3 (75) clamps safely below 75.
    const clampedHigh = clampDraggedBreakValue(stops, 2, 95, 0, 100);
    assert.ok(clampedHigh > 25 && clampedHigh < 75);

    // Dragging stop index 2 below stop 1 (25) clamps safely above 25.
    const clampedLow = clampDraggedBreakValue(stops, 2, 10, 0, 100);
    assert.ok(clampedLow > 25 && clampedLow < 75);

    // Dragging within valid interval moves smoothly.
    const mid = clampDraggedBreakValue(stops, 2, 62.345, 0, 100);
    assert.ok(Math.abs(mid - 62.3) < 0.2);
  });

  it("rounds histogram breaks cleanly relative to data span", () => {
    assert.equal(roundHistogramBreakValue(1234.567, 5000), 1235);
    assert.equal(roundHistogramBreakValue(12.345, 100), 12.3);
    assert.equal(roundHistogramBreakValue(0.12345, 1), 0.123);
  });

  it("recolors stops evenly across a preview ramp while preserving values", () => {
    const recolored = recolorStopsWithRamp(stops, ["#000000", "#888888", "#ffffff"]);
    assert.deepEqual(
      recolored.map((s) => s.value),
      [0, 25, 50, 75],
    );
    assert.equal(recolored[0].color, "#000000");
    assert.equal(recolored[3].color, "#ffffff");
  });
});
