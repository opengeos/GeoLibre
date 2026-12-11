import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatMapCrsLabel } from "../apps/geolibre-desktop/src/lib/map-crs-label";

describe("formatMapCrsLabel", () => {
  it("reports an active EPSG CRS", () => {
    assert.equal(
      formatMapCrsLabel({ id: "EPSG:2056", code: "EPSG:2056" }, "mercator"),
      "EPSG:2056",
    );
  });

  it("uses the localized preset name for an active planetary CRS", () => {
    assert.equal(
      formatMapCrsLabel({ id: "moon-cylindrical", code: "IAU_2015:30100" }, "mercator", "moon", {
        presetName: (preset) => `Localized ${preset.name}`,
      }),
      "Localized Moon Simple Cylindrical",
    );
  });

  it("labels an Earth flat map as EPSG:3857 when no CRS is active", () => {
    assert.equal(formatMapCrsLabel(null, "mercator", "earth"), "EPSG:3857");
    assert.equal(formatMapCrsLabel(null, "mercator"), "EPSG:3857");
  });

  it("uses a body-neutral label for an off-Earth flat map when no CRS is active", () => {
    assert.equal(
      formatMapCrsLabel(null, "mercator", "moon", { webMercatorLabel: "Web Mercator" }),
      "Web Mercator",
    );
  });

  it("labels a globe without implying a planar CRS when no CRS is active", () => {
    assert.equal(formatMapCrsLabel(null, "globe", "mars"), "Globe");
  });
});
