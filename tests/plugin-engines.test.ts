import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isPluginEngineSupported,
  type GeoLibrePlugin,
} from "../packages/plugins/src/types";

/** The identity fields plus the optional engine list the check reads. */
type PluginStub = Pick<GeoLibrePlugin, "id" | "name" | "version" | "engines">;
import { maplibreArcGisHubPlugin } from "../packages/plugins/src/plugins/maplibre-arcgis-hub";
import { maplibreBasemapControlPlugin } from "../packages/plugins/src/plugins/maplibre-basemap-control";
import {
  maplibreCkanPlugin,
  maplibreSocrataPlugin,
} from "../packages/plugins/src/plugins/maplibre-open-data-catalogs";
import {
  maplibrePlanetOpenDataPlugin,
  maplibrePortolanPlugin,
  maplibreStacCatalogsPlugin,
} from "../packages/plugins/src/plugins/maplibre-stac";
import {
  maplibreNaturalEarthPlugin,
  maplibreSourceCoopPlugin,
} from "../packages/plugins/src/plugins/maplibre-source-coop";
import { osmBasemapPlugin } from "../packages/plugins/src/plugins/osm-basemap";
import { maplibreSentinel2ExplorerPlugin } from "../packages/plugins/src/plugins/maplibre-sentinel2-explorer";
import { maplibreFieldsOfTheWorldPlugin } from "../packages/plugins/src/plugins/maplibre-fields-of-the-world";
import { maplibreOpenAerialMapPlugin } from "../packages/plugins/src/plugins/maplibre-openaerialmap";
import { maplibreSatelliteEmbeddingsPlugin } from "../packages/plugins/src/plugins/maplibre-satellite-embeddings";
import { maplibreVantorPlugin } from "../packages/plugins/src/plugins/maplibre-vantor";
import { maplibreEarthaccessPlugin } from "../packages/plugins/src/plugins/maplibre-earthaccess";
import { maplibreUsgsDemPlugin } from "../packages/plugins/src/plugins/maplibre-usgs-dem";
import { maplibreUsgsLidarPlugin } from "../packages/plugins/src/plugins/maplibre-usgs-lidar";
import { maplibreUsgsNldiPlugin } from "../packages/plugins/src/plugins/maplibre-usgs-nldi";
import { maplibreDynamicalPlugin } from "../packages/plugins/src/plugins/maplibre-dynamical";
import { maplibreTimelapsePlugin } from "../packages/plugins/src/plugins/maplibre-timelapse";
import { cartoLightPlugin } from "../packages/plugins/src/plugins/carto-light";
import { maplibreOvertureMapsPlugin } from "../packages/plugins/src/plugins/maplibre-overture-maps";
import { maplibreLayerControlPlugin } from "../packages/plugins/src/plugins/layer-control";
import { maplibreGeoEditorPlugin } from "../packages/plugins/src/plugins/maplibre-geo-editor";
import { maplibreAnnotationsPlugin } from "../packages/plugins/src/plugins/maplibre-annotations";
import { maplibreDimensionsPlugin } from "../packages/plugins/src/plugins/maplibre-dimensions";
import { maplibreMapillaryPlugin } from "../packages/plugins/src/plugins/maplibre-mapillary";
import { maplibreTimeSliderPlugin } from "../packages/plugins/src/plugins/maplibre-time-slider";
import { maplibreGeoAgentPlugin } from "../packages/plugins/src/plugins/maplibre-geoagent";
import { maplibreSwipePlugin } from "../packages/plugins/src/plugins/maplibre-swipe";
import { maplibreRouteAnimationPlugin } from "../packages/plugins/src/plugins/maplibre-route-animation";
import { maplibreSamGeoPlugin } from "../packages/plugins/src/plugins/maplibre-samgeo";
import { pointCloudAnnotationPlugin } from "../packages/plugins/src/plugins/point-cloud-annotation";
import { maplibreDirectionsPlugin } from "../packages/plugins/src/plugins/maplibre-directions";
import { maplibreDeckGlVizPlugin } from "../packages/plugins/src/plugins/maplibre-deckgl-viz";
import { maplibreComponentsPlugin } from "../packages/plugins/src/plugins/maplibre-components";
import {
  isExternalPluginManifest,
  isPluginEngineList,
} from "../apps/geolibre-desktop/src/lib/plugin-archive-unpack";

describe("isPluginEngineSupported", () => {
  it("defaults to MapLibre support when engines is undefined", () => {
    const plugin: PluginStub = { id: "test", name: "Test", version: "1.0.0" };
    assert.equal(isPluginEngineSupported(plugin, "maplibre"), true);
    assert.equal(isPluginEngineSupported(plugin, "cesium"), false);
  });

  it("defaults to MapLibre support when engines is empty", () => {
    const plugin = { id: "test", name: "Test", version: "1.0.0", engines: [] };
    assert.equal(isPluginEngineSupported(plugin, "maplibre"), true);
    assert.equal(isPluginEngineSupported(plugin, "cesium"), false);
  });

  it("supports explicit single engine declaration", () => {
    const maplibreOnly = { id: "test", engines: ["maplibre" as const] };
    assert.equal(isPluginEngineSupported(maplibreOnly, "maplibre"), true);
    assert.equal(isPluginEngineSupported(maplibreOnly, "cesium"), false);

    const cesiumOnly = { id: "test", engines: ["cesium" as const] };
    assert.equal(isPluginEngineSupported(cesiumOnly, "maplibre"), false);
    assert.equal(isPluginEngineSupported(cesiumOnly, "cesium"), true);
  });

  it("supports multiple engines declaration", () => {
    const multi = {
      id: "test",
      engines: ["maplibre" as const, "cesium" as const],
    };
    assert.equal(isPluginEngineSupported(multi, "maplibre"), true);
    assert.equal(isPluginEngineSupported(multi, "cesium"), true);
  });

  it("returns default fallback gracefully when plugin is null or undefined", () => {
    assert.equal(isPluginEngineSupported(null, "maplibre"), true);
    assert.equal(isPluginEngineSupported(null, "cesium"), false);
    assert.equal(isPluginEngineSupported(undefined, "maplibre"), true);
    assert.equal(isPluginEngineSupported(undefined, "cesium"), false);
  });
});

describe("Tier 1 built-in plugin engine support audit", () => {
  const tier1Plugins = [
    maplibreSourceCoopPlugin,
    maplibreNaturalEarthPlugin,
    maplibreArcGisHubPlugin,
    maplibreSocrataPlugin,
    maplibreCkanPlugin,
    osmBasemapPlugin,
    cartoLightPlugin,
  ];

  it("declares support for both MapLibre and Cesium on all audited Tier 1 plugins", () => {
    for (const plugin of tier1Plugins) {
      assert.ok(plugin.engines, `Plugin ${plugin.id} must declare engines`);
      assert.equal(
        isPluginEngineSupported(plugin, "maplibre"),
        true,
        plugin.id
      );
      assert.equal(isPluginEngineSupported(plugin, "cesium"), true, plugin.id);
    }
  });

  // The catalog browsers only write to the store, so the Mapbox renderer draws
  // what they add as well; the basemap presets are style swaps the Mapbox
  // engine does not host.
  it("declares Mapbox support on the store-only catalog browsers", () => {
    // These read the view only through `getViewBounds`, which every engine
    // answers, so the ArcGIS renderer draws what they add too (#2477).
    for (const plugin of [
      maplibreSourceCoopPlugin,
      maplibreNaturalEarthPlugin,
      maplibreArcGisHubPlugin,
      maplibreSocrataPlugin,
      maplibreCkanPlugin,
    ]) {
      assert.deepEqual(
        plugin.engines,
        ["maplibre", "cesium", "mapbox", "arcgis"],
        plugin.id
      );
    }
    for (const plugin of [osmBasemapPlugin, cartoLightPlugin]) {
      assert.equal(isPluginEngineSupported(plugin, "mapbox"), false, plugin.id);
    }
  });

  // Basemaps runs on MapLibre, Mapbox, and Cesium (raster and translated
  // styles on the globe, stacked beneath user data layers).
  it("declares support for MapLibre, Mapbox, and Cesium on BasemapControl plugin", () => {
    assert.deepEqual(maplibreBasemapControlPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
    assert.equal(
      isPluginEngineSupported(maplibreBasemapControlPlugin, "maplibre"),
      true
    );
    assert.equal(
      isPluginEngineSupported(maplibreBasemapControlPlugin, "mapbox"),
      true
    );
    assert.equal(
      isPluginEngineSupported(maplibreBasemapControlPlugin, "cesium"),
      true
    );
  });

  // The STAC plugins come out of the same createStacPlugin factory, so they
  // are audited together: footprints, bbox drawing and picking use the
  // native GeoJSON APIs shared by MapLibre and Mapbox, which the ArcGIS and
  // Cesium control hosts record and answer.
  it("declares every engine on the STAC catalog plugins", () => {
    for (const plugin of [
      maplibreStacCatalogsPlugin,
      maplibrePlanetOpenDataPlugin,
      maplibrePortolanPlugin,
    ]) {
      assert.deepEqual(plugin.engines, [
        "maplibre",
        "mapbox",
        "arcgis",
        "cesium",
      ]);
      for (const engine of ["maplibre", "mapbox", "arcgis", "cesium"] as const)
        assert.equal(
          isPluginEngineSupported(plugin, engine),
          true,
          `${plugin.id} on ${engine}`
        );
    }
  });

  // Catalog panels whose footprints and imagery reach the map through the
  // control map and the store, which the globe's control host records and
  // draws (#3088's model).
  it("declares Cesium on the store-backed imagery catalogs", () => {
    for (const plugin of [
      maplibreFieldsOfTheWorldPlugin,
      maplibreOpenAerialMapPlugin,
      maplibreSatelliteEmbeddingsPlugin,
      maplibreVantorPlugin,
      maplibreEarthaccessPlugin,
    ])
      assert.equal(isPluginEngineSupported(plugin, "cesium"), true, plugin.id);
  });

  // USGS 3DEP read the map through `app.getMap()` alone, so it was
  // MapLibre-only in practice; it now goes through the control map.
  it("declares every engine on USGS 3DEP", () => {
    assert.deepEqual(maplibreUsgsDemPlugin.engines, [
      "maplibre",
      "mapbox",
      "arcgis",
      "cesium",
    ]);
  });

  // NLDI's trace and basin are GeoJSON overlays the control maps record, and
  // its hover popup goes through `createMapPopup`.
  it("declares every engine on USGS NLDI", () => {
    assert.deepEqual(maplibreUsgsNldiPlugin.engines, [
      "maplibre",
      "mapbox",
      "arcgis",
      "cesium",
    ]);
  });

  // The explorer's grid and outlines are GeoJSON overlays the globe's control
  // map draws (only the cells in view), and its scenes are COG store layers.
  // Composites are a MapLibre protocol and stay hidden off MapLibre.
  it("declares Cesium on the Sentinel-2 explorer", () => {
    assert.deepEqual(maplibreSentinel2ExplorerPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
  });

  // Overture's control paints PMTiles layers the globe's control facade only
  // records; its Layers-panel rows carry their style and source layer, so the
  // globe drapes them (`drapeAsVectorTiles`). Not ArcGIS: nothing there draws
  // a control-rendered vector tile row.
  it("declares Cesium on Overture Maps", () => {
    assert.deepEqual(maplibreOvertureMapsPlugin.engines, [
      "maplibre",
      "cesium",
      "mapbox",
    ]);
  });

  // Dynamical's layers are store `zarr` records zarr-cesium draws on the globe,
  // and its point marker is a GeoJSON overlay the control map records.
  it("declares the globe on Dynamical", () => {
    assert.deepEqual(maplibreDynamicalPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
  });

  // USGS LiDAR's clouds are store `lidar` rows the globe decodes from their
  // COPC/EPT URLs; its deck.gl overlay stays on the 2D engines.
  it("declares the globe on USGS LiDAR", () => {
    assert.deepEqual(maplibreUsgsLidarPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
  });

  // Timelapse animates native raster layers on a style map; on the globe and
  // ArcGIS its store layer carries the active year's tile template instead.
  it("declares every engine on Timelapse", () => {
    assert.deepEqual(maplibreTimelapsePlugin.engines, [
      "maplibre",
      "mapbox",
      "arcgis",
      "cesium",
    ]);
  });

  // Remaining built-in plugins ported to the Cesium globe (#3739-#3753).
  it("declares Cesium on Layer Control, GeoEditor, Annotations, Dimensions, and Mapillary", () => {
    assert.deepEqual(maplibreLayerControlPlugin.engines, [
      "maplibre",
      "mapbox",
      "arcgis",
      "cesium",
    ]);
    assert.deepEqual(maplibreGeoEditorPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
    assert.deepEqual(maplibreAnnotationsPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
    assert.deepEqual(maplibreDimensionsPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
    assert.deepEqual(maplibreMapillaryPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
  });

  it("declares Cesium on Time Slider, GeoAgent, Layer Swipe, and Route Animation", () => {
    assert.deepEqual(maplibreTimeSliderPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
    assert.deepEqual(maplibreGeoAgentPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
    assert.deepEqual(maplibreSwipePlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
    assert.deepEqual(maplibreRouteAnimationPlugin.engines, [
      "maplibre",
      "mapbox",
      "cesium",
    ]);
  });

  it("declares Cesium on SamGeo, Point Cloud Annotation, Directions, Deck.gl Layer, and Components", () => {
    assert.deepEqual(maplibreSamGeoPlugin.engines, [
      "maplibre",
      "mapbox",
      "arcgis",
      "cesium",
    ]);
    assert.deepEqual(pointCloudAnnotationPlugin.engines, [
      "maplibre",
      "cesium",
    ]);
    assert.deepEqual(maplibreDirectionsPlugin.engines, ["maplibre", "cesium"]);
    assert.deepEqual(maplibreDeckGlVizPlugin.engines, [
      "maplibre",
      "mapbox",
      "arcgis",
      "cesium",
    ]);
    assert.deepEqual(maplibreComponentsPlugin.engines, ["maplibre", "cesium"]);
  });

  it("defaults MapLibre-only plugins without explicit engines to maplibre", () => {
    const defaultPlugin: PluginStub = {
      id: "plain-plugin",
      name: "Plain",
      version: "1.0.0",
    };
    assert.equal(isPluginEngineSupported(defaultPlugin, "maplibre"), true);
    assert.equal(isPluginEngineSupported(defaultPlugin, "cesium"), false);
  });
});

describe("isExternalPluginManifest engines validation", () => {
  const baseManifest = {
    id: "custom-plugin",
    name: "Custom Plugin",
    version: "1.0.0",
    entry: "dist/index.js",
  };

  it("accepts manifests without engines", () => {
    assert.equal(isExternalPluginManifest(baseManifest), true);
  });

  it("accepts manifests with valid engines list", () => {
    assert.equal(
      isExternalPluginManifest({ ...baseManifest, engines: ["maplibre"] }),
      true
    );
    assert.equal(
      isExternalPluginManifest({ ...baseManifest, engines: ["cesium"] }),
      true
    );
    assert.equal(
      isExternalPluginManifest({
        ...baseManifest,
        engines: ["maplibre", "cesium"],
      }),
      true
    );
  });

  it("rejects plugin engines that are not a list of known renderers", () => {
    assert.equal(isPluginEngineList(["maplibre", "cesium"]), true);
    assert.equal(isPluginEngineList([]), true);
    assert.equal(isPluginEngineList("maplibre"), false);
    assert.equal(isPluginEngineList(["unsupported"]), false);
    assert.equal(isPluginEngineList([123]), false);
    assert.equal(isPluginEngineList(undefined), false);
  });

  it("rejects manifests with invalid engines", () => {
    assert.equal(
      isExternalPluginManifest({
        ...baseManifest,
        engines: "maplibre" as unknown,
      }),
      false
    );
    assert.equal(
      isExternalPluginManifest({
        ...baseManifest,
        engines: ["unsupported" as unknown as "maplibre"],
      }),
      false
    );
    assert.equal(
      isExternalPluginManifest({
        ...baseManifest,
        engines: [123 as unknown as "maplibre"],
      }),
      false
    );
  });
});
