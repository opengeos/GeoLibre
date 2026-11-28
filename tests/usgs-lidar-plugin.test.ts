import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { useAppStore } from "@geolibre/core";
import {
  loadDrawsRow,
  maplibreUsgsLidarPlugin,
} from "../packages/plugins/src/plugins/maplibre-usgs-lidar";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

// The plugin forces Mercator for its deck.gl overlay on the 2D engines, and on
// the Cesium globe leaves the projection alone (Mercator would morph the scene
// into 2D) and lets the globe draw the cloud rows instead.

/** A host app on the given renderer whose right panel opens without rendering. */
function fakeApp(renderer: "maplibre" | "cesium"): GeoLibreAppAPI {
  const map = {};
  return {
    getMapRenderer: () => renderer,
    getMap: () => (renderer === "maplibre" ? map : null),
    getCesiumControlMap: () => (renderer === "cesium" ? map : null),
    registerRightPanel: () => () => {},
    openRightPanel: () => true,
    closeRightPanel: () => {},
  } as unknown as GeoLibreAppAPI;
}

function setProjection(projection: "globe" | "mercator"): void {
  const store = useAppStore.getState();
  store.setPreferences({
    ...store.preferences,
    map: { ...store.preferences.map, projection },
  });
}

const projection = () => useAppStore.getState().preferences.map.projection;

describe("USGS LiDAR plugin renderer paths", () => {
  afterEach(() => {
    useAppStore.setState({ layers: [] });
    setProjection("globe");
  });

  it("forces Mercator on MapLibre and restores the projection on deactivate", () => {
    setProjection("globe");
    const app = fakeApp("maplibre");
    maplibreUsgsLidarPlugin.activate(app);
    assert.equal(projection(), "mercator");
    maplibreUsgsLidarPlugin.deactivate?.(app);
    assert.equal(projection(), "globe");
  });

  it("leaves the projection alone on the Cesium globe", () => {
    setProjection("globe");
    const app = fakeApp("cesium");
    assert.notEqual(maplibreUsgsLidarPlugin.activate(app), false, "activates on the globe");
    assert.equal(projection(), "globe");
    maplibreUsgsLidarPlugin.deactivate?.(app);
    assert.equal(projection(), "globe");
  });

  it("hands the sync the globe's row check on Cesium only", async () => {
    const check = () => true;
    let imports = 0;
    const importMap = async () => {
      imports += 1;
      return { isCesiumSupportedLayerType: check };
    };
    assert.equal(await loadDrawsRow(fakeApp("cesium"), importMap), check);
    assert.equal(await loadDrawsRow(fakeApp("maplibre"), importMap), undefined);
    assert.equal(imports, 1, "the map package is not loaded off the globe");
  });
});
