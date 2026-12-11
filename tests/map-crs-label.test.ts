import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatMapCrsLabel,
  readEngineMapCrsSnapshot,
} from "../apps/geolibre-desktop/src/lib/map-crs-label";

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

describe("readEngineMapCrsSnapshot", () => {
  it("returns null fields when no engine is mounted so callers fall back to preferences", () => {
    assert.deepEqual(readEngineMapCrsSnapshot(null), { activeMapCrs: null, projection: null });
    assert.deepEqual(readEngineMapCrsSnapshot(undefined), { activeMapCrs: null, projection: null });
  });

  it("reads the live projection from engines without getMapCrs (e.g. Cesium after a 2D morph)", () => {
    const snapshot = readEngineMapCrsSnapshot({ readProjection: () => "mercator" });
    assert.deepEqual(snapshot, { activeMapCrs: null, projection: "mercator" });
    assert.equal(
      formatMapCrsLabel(snapshot.activeMapCrs, snapshot.projection ?? "globe", "earth"),
      "EPSG:3857",
    );
  });

  it("reads both activeMapCrs and live projection when available", () => {
    const snapshot = readEngineMapCrsSnapshot({
      getMapCrs: () => ({ id: "EPSG:3035", code: "EPSG:3035" }),
      readProjection: () => "mercator",
    });
    assert.deepEqual(snapshot, {
      activeMapCrs: { id: "EPSG:3035", code: "EPSG:3035" },
      projection: "mercator",
    });
  });

  it("reads an active ArcGIS display WKID before falling back to Web Mercator", () => {
    const plateCarree = readEngineMapCrsSnapshot({
      readDisplayWkid: () => 4326,
      readProjection: () => "mercator",
    });
    assert.equal(formatMapCrsLabel(plateCarree.activeMapCrs, plateCarree.projection), "EPSG:4326");

    const robinson = readEngineMapCrsSnapshot({
      readDisplayWkid: () => 54030,
      readProjection: () => "mercator",
    });
    assert.equal(formatMapCrsLabel(robinson.activeMapCrs, robinson.projection), "ESRI:54030");

    const defaultMercator = readEngineMapCrsSnapshot({
      readDisplayWkid: () => null,
      readProjection: () => "mercator",
    });
    assert.equal(
      formatMapCrsLabel(defaultMercator.activeMapCrs, defaultMercator.projection),
      "EPSG:3857",
    );
  });
});
