import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { latitudeRowSources } from "../packages/map/src/cesium-imagery-providers";

describe("latitudeRowSources", () => {
  const y = (degrees: number) => Math.log(Math.tan(Math.PI / 4 + (degrees * Math.PI) / 360));

  it("takes each latitude-spaced row from the Mercator row under its centre", () => {
    const height = 60;
    const sources = latitudeRowSources(height, 15, 75);
    for (let row = 0; row < height; row++) {
      const latitude = 75 - row - 0.5;
      const expected = Math.floor(((y(75) - y(latitude)) / (y(75) - y(15))) * height);
      assert.equal(sources[row], expected, `row ${row} at ${latitude}`);
    }
    // Mercator stretches the north, so the northern latitude rows skip ahead faster.
    assert.ok(sources[1] - sources[0] >= sources[height - 1] - sources[height - 2]);
  });

  it("stays inside the image for edges at the poles", () => {
    const sources = latitudeRowSources(10, -90, 90);
    assert.ok(Array.from(sources).every((row) => row >= 0 && row < 10));
    assert.equal(sources[0], 0);
    assert.equal(sources[9], 9);
  });
});
