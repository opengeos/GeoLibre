import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampDraggedBreakValue,
  computeGraduatedHistogram,
  recolorStopsWithRamp,
  roundHistogramBreakValue,
} from "../apps/geolibre-desktop/src/components/panels/style-panel/graduated-histogram";
import {
  flushActiveStylePreviews,
  registerActiveStylePreviewCleanup,
} from "../apps/geolibre-desktop/src/lib/style-preview-registry";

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

    // Clustered stops with tiny local interval can still move cleanly.
    const clustered = [
      { value: 0, color: "#111" },
      { value: 0.01, color: "#222" },
      { value: 0.02, color: "#333" },
      { value: 100, color: "#444" },
    ];
    const movedCluster = clampDraggedBreakValue(clustered, 1, 0.015, 0, 100);
    assert.ok(movedCluster > 0 && movedCluster < 0.02);

    // Very small spans retain significant precision instead of rounding to 0.
    const tinyStops = [
      { value: 0, color: "#111" },
      { value: 2.5e-7, color: "#222" },
      { value: 5e-7, color: "#333" },
    ];
    const tinyMoved = clampDraggedBreakValue(tinyStops, 1, 3e-7, 0, 5e-7);
    assert.ok(tinyMoved > 2.5e-7 && tinyMoved < 5e-7);
  });

  it("rounds histogram breaks cleanly relative to data span", () => {
    assert.equal(roundHistogramBreakValue(1234.567, 5000), 1235);
    assert.equal(roundHistogramBreakValue(12.345, 100), 12.3);
    assert.equal(roundHistogramBreakValue(0.12345, 1), 0.123);
    assert.equal(roundHistogramBreakValue(2.5e-7, 5e-7), 2.5e-7);
  });

  it("recolors stops evenly across a named ramp via core interpolation while preserving values", () => {
    const recolored = recolorStopsWithRamp(stops, "reds");
    assert.deepEqual(
      recolored.map((s) => s.value),
      [0, 25, 50, 75],
    );
    assert.equal(recolored.length, 4);
    assert.notEqual(recolored[0].color, recolored[3].color);
  });

  it("flushes active style previews across repeated save snapshots until unregistered", () => {
    let restored = 0;
    const unregister = registerActiveStylePreviewCleanup(() => {
      restored += 1;
    });
    flushActiveStylePreviews();
    assert.equal(restored, 1);
    // Registration stays active for a second save with a new preview until unmount unregisters it.
    flushActiveStylePreviews();
    assert.equal(restored, 2);
    unregister();
    flushActiveStylePreviews();
    assert.equal(restored, 2);
  });
});
