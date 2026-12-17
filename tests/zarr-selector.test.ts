import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { zarrIndexSelector, zarrSelectorIndex } from "../packages/core/src/zarr-selector";

describe("Zarr selectors (#4108)", () => {
  it("writes array positions in the explicit index form", () => {
    assert.deepEqual(zarrIndexSelector({ band: 1, month: 6 }), {
      band: { selected: 1, type: "index" },
      month: { selected: 6, type: "index" },
    });
    assert.deepEqual(zarrIndexSelector({}), {});
  });

  it("reads the position of an index entry or a saved bare number", () => {
    assert.equal(zarrSelectorIndex({ selected: 3, type: "index" }), 3);
    assert.equal(zarrSelectorIndex(3), 3);
  });

  it("finds no position in a coordinate value or a malformed entry", () => {
    for (const entry of [
      "prec",
      { selected: 3 },
      { selected: 3, type: "value" },
      { selected: "3", type: "index" },
      { selected: -1, type: "index" },
      1.5,
      null,
      undefined,
      [1],
    ])
      assert.equal(zarrSelectorIndex(entry), null, JSON.stringify(entry));
  });
});
