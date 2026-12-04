import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { identifyElevation3dObject } from "../packages/plugins/src/plugins/deckgl-viz/elevation";

describe("identify on 3D layers", () => {
  it("finds the source feature of a picked face", () => {
    const properties = { id: "b" };
    const layer = {
      type: "geojson",
      geojson: {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: { id: "a" }, geometry: null },
          { type: "Feature", properties, geometry: null },
        ],
      },
    } as unknown as Parameters<typeof identifyElevation3dObject>[0];
    assert.deepEqual(identifyElevation3dObject(layer, { properties }), {
      featureId: "1",
      properties,
    });
    assert.equal(identifyElevation3dObject(layer, { position: [0, 0, 0] }), null);
  });
});
