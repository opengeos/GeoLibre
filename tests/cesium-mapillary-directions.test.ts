import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as Cesium from "@cesium/engine";
import { DRAPE_AS_VECTOR_TILES, useAppStore } from "@geolibre/core";
import { GeoJSONVT } from "@maplibre/geojson-vt";
import { fromGeojsonVt } from "@maplibre/vt-pbf";
import { parseHTML } from "linkedom";
import * as maplibregl from "maplibre-gl";
import { CesiumControlHost } from "../packages/map/src/cesium-control-host";
import {
  getDirectionsRouteMetrics,
  getDirectionsWaypointCount,
  maplibreDirectionsPlugin,
  restoreDirections,
  subscribeDirectionsState,
} from "../packages/plugins/src/plugins/maplibre-directions";
import {
  __applyCurrentImageForTests,
  lngLatToSlippyTile,
  maplibreMapillaryPlugin,
  pickMapillaryTileFeature,
} from "../packages/plugins/src/plugins/maplibre-mapillary";
import type {
  GeoLibreAppAPI,
  GeoLibreExternalNativeLayerRegistration,
  GeoLibreFloatingPanelRegistration,
} from "../packages/plugins/src/types";

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalHTMLElement = globalThis.HTMLElement;
const originalFetch = globalThis.fetch;

const flush = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function makeViewer(document: Document) {
  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  const dataSources = new Cesium.DataSourceCollection();
  const screenSpaceCameraController = {
    enableRotate: true,
    enableTranslate: true,
    enableTilt: true,
    enableZoom: true,
    enableLook: true,
  };
  return {
    canvas,
    dataSources,
    scene: {
      canvas,
      mode: Cesium.SceneMode.SCENE2D,
      screenSpaceCameraController,
      requestRender: () => {},
    },
    camera: {
      heading: 0,
      pitch: -Math.PI / 2,
      getPickRay: () => undefined,
      pickEllipsoid: (pos: { x: number; y: number }) =>
        Cesium.Cartesian3.fromDegrees(
          -74.006 + (pos.x - 400) / 10000,
          40.7128 - (pos.y - 300) / 10000,
        ),
    },
    isDestroyed: () => false,
  };
}

/** Encode one or more GeoJSON FeatureCollections into an MVT tile buffer at (z, x, y). */
function encodeMvtTile(
  layers: Record<string, GeoJSON.FeatureCollection>,
  tile: { z: number; x: number; y: number },
): Uint8Array {
  const vtLayers: Record<string, unknown> = {};
  for (const [name, collection] of Object.entries(layers)) {
    const index = new GeoJSONVT(collection as never, {
      maxZoom: tile.z,
      indexMaxZoom: tile.z,
      tolerance: 0,
      extent: 4096,
      buffer: 64,
    });
    const generated = index.getTile(tile.z, tile.x, tile.y);
    if (generated) vtLayers[name] = generated;
  }
  return fromGeojsonVt(vtLayers as Parameters<typeof fromGeojsonVt>[0], { version: 2 } as never);
}

interface CesiumHostHarness {
  host: CesiumControlHost;
  viewer: ReturnType<typeof makeViewer>;
  app: GeoLibreAppAPI;
  registrations: Map<string, GeoLibreExternalNativeLayerRegistration>;
  unregistered: string[];
  openedPanels: string[];
  floatingPanels: Map<string, GeoLibreFloatingPanelRegistration>;
  triggerBasemapChange: () => void;
}

function createCesiumHarness(
  document: Document,
  parent: HTMLElement,
  credentials: Record<string, string> = {},
): CesiumHostHarness {
  const viewer = makeViewer(document);
  const cesiumNs = {
    ...Cesium,
    SceneTransforms: {
      worldToWindowCoordinates: (
        _scene: unknown,
        world: Parameters<typeof Cesium.Ellipsoid.WGS84.cartesianToCartographic>[0],
      ) => {
        const carto = Cesium.Ellipsoid.WGS84.cartesianToCartographic(world);
        if (!carto) return undefined;
        const lng = Cesium.Math.toDegrees(carto.longitude);
        const lat = Cesium.Math.toDegrees(carto.latitude);
        return {
          x: 400 + (lng - -74.006) * 10000,
          y: 300 - (lat - 40.7128) * 10000,
        };
      },
    },
  } as unknown as typeof Cesium;
  const host = new CesiumControlHost(viewer as never, parent, cesiumNs);
  const registrations = new Map<string, GeoLibreExternalNativeLayerRegistration>();
  const unregistered: string[] = [];
  const openedPanels: string[] = [];
  const floatingPanels = new Map<string, GeoLibreFloatingPanelRegistration>();
  const basemapListeners = new Set<() => void>();

  const app = {
    getMap: () => null,
    getMapboxMap: () => null,
    getArcgisControlMap: () => null,
    getCesiumControlMap: () => host.getControlMap(),
    addMapControl: (control: maplibregl.IControl, position?: maplibregl.ControlPosition) =>
      host.addControl(control, position),
    removeMapControl: (control: maplibregl.IControl) => host.removeControl(control),
    onBasemapChange: (listener: () => void) => {
      basemapListeners.add(listener);
      return () => basemapListeners.delete(listener);
    },
    registerExternalNativeLayer: (registration: GeoLibreExternalNativeLayerRegistration) => {
      registrations.set(registration.id, registration);
    },
    unregisterExternalNativeLayer: (id: string) => {
      registrations.delete(id);
      unregistered.push(id);
    },
    registerFloatingPanel: (panel: GeoLibreFloatingPanelRegistration) => {
      floatingPanels.set(panel.id, panel);
      return () => floatingPanels.delete(panel.id);
    },
    openFloatingPanel: (id: string) => {
      openedPanels.push(id);
    },
    credentials: {
      get: (name: string) => credentials[name] ?? "",
      set: (name: string, value: string) => {
        credentials[name] = value;
        return true;
      },
      delete: (name: string) => {
        delete credentials[name];
        return true;
      },
    },
  } as unknown as GeoLibreAppAPI;

  return {
    host,
    viewer,
    app,
    registrations,
    unregistered,
    openedPanels,
    floatingPanels,
    triggerBasemapChange: () => {
      for (const listener of basemapListeners) listener();
    },
  };
}

describe("Cesium Mapillary & Directions plugins", () => {
  let doc: Document;
  let parent: HTMLElement;
  let activeHost: CesiumControlHost | null = null;
  let activeApp: GeoLibreAppAPI | null = null;

  beforeEach(() => {
    const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
    });
    doc = document;
    parent = doc.getElementById("root")!;
    useAppStore.setState({
      layers: [],
      mapView: { center: [-74.006, 40.7128], zoom: 14, bearing: 0, pitch: 0 },
    } as never);
  });

  afterEach(() => {
    if (activeApp) {
      maplibreMapillaryPlugin.deactivate(activeApp);
      maplibreDirectionsPlugin.deactivate(activeApp);
    }
    activeHost?.destroy();
    activeHost = null;
    activeApp = null;
    Object.assign(globalThis, {
      document: originalDocument,
      window: originalWindow,
      HTMLElement: originalHTMLElement,
      fetch: originalFetch,
    });
  });

  describe("Mapillary slippy-tile math & MVT picking helpers", () => {
    it("computes XYZ slippy-tile coordinates cleanly including wrapping and clamping", () => {
      assert.deepEqual(lngLatToSlippyTile(0, 0, 0), { z: 0, x: 0, y: 0 });
      assert.deepEqual(lngLatToSlippyTile(0, 0, 1), { z: 1, x: 1, y: 1 });
      assert.deepEqual(lngLatToSlippyTile(-74.006, 40.7128, 14), {
        z: 14,
        x: 4823,
        y: 6160,
      });
      // Antimeridian wrap and extreme polar latitudes stay within valid tile bounds.
      assert.deepEqual(lngLatToSlippyTile(180, 90, 4), { z: 4, x: 0, y: 0 });
      assert.deepEqual(lngLatToSlippyTile(-180, -90, 4), { z: 4, x: 0, y: 15 });
    });

    it("picks the closest image point within tolerance and extracts its matching sequence", () => {
      const tile = lngLatToSlippyTile(-74.006, 40.7128, 14);
      const mvt = encodeMvtTile(
        {
          image: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-74.006, 40.7128] },
                properties: { id: "img-near", sequence_id: "seq-1" },
              },
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-74.005, 40.7128] },
                properties: { id: "img-far", sequence_id: "seq-2" },
              },
            ],
          },
          sequence: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-74.0065, 40.7125],
                    [-74.006, 40.7128],
                    [-74.0055, 40.7131],
                  ],
                },
                properties: { id: "seq-1" },
              },
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-74.0052, 40.7125],
                    [-74.0048, 40.7131],
                  ],
                },
                properties: { id: "seq-2" },
              },
            ],
          },
        },
        tile,
      );

      // Linear projection centred on (-74.006, 40.7128) -> (400, 300), ~10000 px/deg.
      const project = ([lng, lat]: [number, number]) => ({
        x: 400 + (lng - -74.006) * 10000,
        y: 300 - (lat - 40.7128) * 10000,
      });

      const hit = pickMapillaryTileFeature(mvt, tile, { x: 405, y: 303 }, project);
      assert.ok(hit, "expected a point hit within 14 px");
      assert.equal(hit.feature.properties?.id, "img-near");
      assert.equal(hit.feature.properties?.sequence_id, "seq-1");
      assert.equal(hit.sequenceFeatures.length, 1);
      assert.equal(hit.sequenceFeatures[0].properties?.id, "seq-1");
      assert.equal(hit.sequenceFeatures[0].geometry.type, "LineString");

      // A click far from both points misses.
      const miss = pickMapillaryTileFeature(mvt, tile, { x: 50, y: 50 }, project);
      assert.equal(miss, null);
    });

    it("falls back to the overview layer for low-zoom coverage tiles", () => {
      const tile = lngLatToSlippyTile(-74.006, 40.7128, 10);
      const mvt = encodeMvtTile(
        {
          overview: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-74.006, 40.7128] },
                properties: { id: "overview-img-1", sequence_id: "seq-low" },
              },
            ],
          },
        },
        tile,
      );
      const project = ([lng, lat]: [number, number]) => ({
        x: 200 + (lng - -74.006) * 1000,
        y: 150 - (lat - 40.7128) * 1000,
      });

      const hit = pickMapillaryTileFeature(mvt, tile, { x: 202, y: 152 }, project);
      assert.ok(hit);
      assert.equal(hit.feature.properties?.id, "overview-img-1");
      assert.equal(hit.sequenceFeatures.length, 0);
    });
  });

  describe("Mapillary plugin on Cesium control facade", () => {
    it("registers draped vector-tile coverage rows with DRAPE_AS_VECTOR_TILES and skips basemap idle listeners", () => {
      const harness = createCesiumHarness(doc, parent, {
        "access-token": "MLY|globe-test",
      });
      activeHost = harness.host;
      activeApp = harness.app;

      assert.notEqual(maplibreMapillaryPlugin.activate(harness.app), false);

      const lines = harness.registrations.get("geolibre-mapillary-lines-layer");
      const points = harness.registrations.get("geolibre-mapillary-points-layer");
      assert.ok(lines, "sequence lines store layer registered");
      assert.ok(points, "image points store layer registered");

      const expectedTileUrl =
        "https://tiles.mapillary.com/maps/vtp/mly1_public/2/{z}/{x}/{y}?access_token=MLY%7Cglobe-test";
      assert.equal(lines.metadata?.[DRAPE_AS_VECTOR_TILES], true);
      assert.deepEqual(lines.source, {
        type: "vector",
        tiles: [expectedTileUrl],
        maxzoom: 14,
        sourceLayer: "sequence",
      });

      assert.equal(points.metadata?.[DRAPE_AS_VECTOR_TILES], true);
      assert.deepEqual(points.source, {
        type: "vector",
        tiles: [expectedTileUrl],
        maxzoom: 14,
        sourceLayers: ["overview", "image"],
      });

      const facade = harness.host.getControlMap();
      assert.ok(facade.getSource("geolibre-mapillary-selected-sequence"));
      assert.ok(facade.getLayer("geolibre-mapillary-selected-sequence"));

      // Basemap change in globe mode must not attach a leaked `once("idle")` listener.
      harness.triggerBasemapChange();
      assert.equal(
        (facade as unknown as { listens: (type: string) => boolean }).listens("idle"),
        false,
      );

      maplibreMapillaryPlugin.deactivate(harness.app);
      assert.equal(facade.getSource("geolibre-mapillary-selected-sequence"), undefined);
      assert.equal(facade.getLayer("geolibre-mapillary-selected-sequence"), undefined);
      assert.equal(facade.getSource("geolibre-mapillary-selected"), undefined);
      assert.ok(harness.unregistered.includes("geolibre-mapillary-lines-layer"));
      assert.ok(harness.unregistered.includes("geolibre-mapillary-points-layer"));
    });

    it("picks MVT features on globe click, caches tiles, and draws the magenta sequence overlay", async () => {
      const harness = createCesiumHarness(doc, parent, {
        "access-token": "MLY|click-test",
      });
      activeHost = harness.host;
      activeApp = harness.app;

      const facade = harness.host.getControlMap() as maplibregl.Map & {
        project: (lngLat: maplibregl.LngLatLike) => maplibregl.Point;
        fire: (type: string, data?: unknown) => void;
      };
      // Deterministic screen projection so click picking matches the tile point cleanly.
      facade.project = (lngLat: maplibregl.LngLatLike) => {
        const ll = maplibregl.LngLat.convert(lngLat);
        return new maplibregl.Point(
          400 + (ll.lng - -74.006) * 20000,
          300 - (ll.lat - 40.7128) * 20000,
        );
      };

      const tile = lngLatToSlippyTile(-74.006, 40.7128, 14);
      const mvtBytes = encodeMvtTile(
        {
          image: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-74.006, 40.7128] },
                properties: { id: "img-42", sequence_id: "seq-99" },
              },
            ],
          },
          sequence: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-74.0064, 40.7126],
                    [-74.006, 40.7128],
                    [-74.0056, 40.713],
                  ],
                },
                properties: { id: "seq-99" },
              },
            ],
          },
        },
        tile,
      );

      const fetchedUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        fetchedUrls.push(String(input));
        return new Response(new Uint8Array(mvtBytes), { status: 200 });
      }) as typeof fetch;

      assert.notEqual(maplibreMapillaryPlugin.activate(harness.app), false);
      harness.openedPanels.length = 0;

      // Click near the point on the globe facade.
      facade.fire("click", {
        lngLat: new maplibregl.LngLat(-74.006, 40.7128),
        point: new maplibregl.Point(403, 298),
        preventDefault: () => {},
      });
      await flush(20);

      assert.equal(fetchedUrls.length, 1);
      assert.ok(
        fetchedUrls[0].includes(`/14/${tile.x}/${tile.y}?access_token=MLY%7Cclick-test`),
        `unexpected tile URL: ${fetchedUrls[0]}`,
      );
      assert.deepEqual(harness.openedPanels, ["geolibre-mapillary-viewer"]);

      const selectedSource = facade.getSource("geolibre-mapillary-selected") as {
        _data?: GeoJSON.FeatureCollection;
      };
      const sequenceSource = facade.getSource("geolibre-mapillary-selected-sequence") as {
        _data?: GeoJSON.FeatureCollection;
      };
      // Read via peekStyle through getStyle() to verify recorded GeoJSON sources.
      const style = facade.getStyle();
      const markerData = (
        style.sources["geolibre-mapillary-selected"] as {
          data?: GeoJSON.FeatureCollection;
        }
      )?.data;
      const sequenceData = (
        style.sources["geolibre-mapillary-selected-sequence"] as {
          data?: GeoJSON.FeatureCollection;
        }
      )?.data;
      assert.ok(selectedSource && sequenceSource);
      assert.equal(markerData?.features.length, 1);
      assert.equal(markerData?.features[0].geometry.type, "Point");
      assert.equal(sequenceData?.features.length, 1);
      assert.equal(sequenceData?.features[0].geometry.type, "LineString");
      assert.equal(sequenceData?.features[0].properties?.id, "seq-99");

      // Both the orange selected point and the magenta sequence line render into
      // CesiumControlHost's CustomDataSource overlay.
      assert.equal(harness.viewer.dataSources.length, 1);
      const overlay = harness.viewer.dataSources.get(0) as Cesium.CustomDataSource;
      assert.ok(overlay.entities.values.some((entity) => entity.polyline !== undefined));
      assert.ok(overlay.entities.values.some((entity) => entity.point !== undefined));

      // A dblclick on the same tile hits the in-memory tile cache and prevents default zoom.
      let defaultPrevented = false;
      facade.fire("dblclick", {
        lngLat: new maplibregl.LngLat(-74.006, 40.7128),
        point: new maplibregl.Point(401, 300),
        preventDefault: () => {
          defaultPrevented = true;
        },
      });
      await flush(20);
      assert.equal(defaultPrevented, true);
      assert.equal(fetchedUrls.length, 1, "second click on same tile served from cache");

      // Deactivating clears overlay entities and removes sources/layers.
      maplibreMapillaryPlugin.deactivate(harness.app);
      await flush(10);
      assert.equal(overlay.entities.values.length, 0);
    });

    it("guards malformed feature decode, late cache writes, hidden points, camera drift, and viewer sequence changes", async () => {
      const harness = createCesiumHarness(doc, parent, {
        "access-token": "MLY|edge-test",
      });
      activeHost = harness.host;
      activeApp = harness.app;

      const facade = harness.host.getControlMap() as maplibregl.Map & {
        project: (lngLat: maplibregl.LngLatLike) => maplibregl.Point;
        fire: (type: string, data?: unknown) => void;
      };
      let panOffsetX = 0;
      facade.project = (lngLat: maplibregl.LngLatLike) => {
        const ll = maplibregl.LngLat.convert(lngLat);
        return new maplibregl.Point(
          400 + panOffsetX + (ll.lng - -74.006) * 20000,
          300 - (ll.lat - 40.7128) * 20000,
        );
      };

      const tile = lngLatToSlippyTile(-74.006, 40.7128, 14);
      const mvtBytes = encodeMvtTile(
        {
          image: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-74.006, 40.7128] },
                properties: { id: "img-a", sequence_id: "seq-a" },
              },
            ],
          },
          sequence: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-74.0064, 40.7126],
                    [-74.006, 40.7128],
                  ],
                },
                properties: { id: "seq-a" },
              },
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-74.006, 40.7128],
                    [-74.0052, 40.7132],
                  ],
                },
                properties: { id: "seq-b" },
              },
            ],
          },
        },
        tile,
      );

      // 1. Truncated/corrupt feature bytes never throw an unhandled error.
      const truncated = new Uint8Array(mvtBytes.slice(0, Math.max(4, mvtBytes.byteLength - 7)));
      assert.doesNotThrow(() =>
        pickMapillaryTileFeature(truncated, tile, { x: 400, y: 300 }, (lngLat) =>
          facade.project(lngLat),
        ),
      );

      // 2. Late tile response after deactivation must not refill the cache.
      let resolveDeferredFetch: (res: Response) => void = () => {};
      let fetchCalls = 0;
      globalThis.fetch = (() => {
        fetchCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveDeferredFetch = resolve;
        });
      }) as typeof fetch;

      assert.notEqual(maplibreMapillaryPlugin.activate(harness.app), false);
      harness.openedPanels.length = 0;

      facade.fire("click", {
        lngLat: new maplibregl.LngLat(-74.006, 40.7128),
        point: new maplibregl.Point(400, 300),
        preventDefault: () => {},
      });
      await flush(5);
      assert.equal(fetchCalls, 1);

      maplibreMapillaryPlugin.deactivate(harness.app);
      resolveDeferredFetch?.(new Response(new Uint8Array(mvtBytes), { status: 200 }));
      await flush(10);

      // Re-activating must fetch again because the late response was not cached.
      assert.notEqual(maplibreMapillaryPlugin.activate(harness.app), false);
      harness.openedPanels.length = 0;

      // 3. Hiding Mapillary Images while a tile fetch is pending aborts selection.
      useAppStore.setState({
        layers: [
          {
            id: "geolibre-mapillary-points-layer",
            name: "Mapillary Images",
            type: "vector-tiles",
            source: { type: "vector" },
            visible: true,
            opacity: 1,
            style: {},
            metadata: {},
          } as never,
        ],
      });
      facade.fire("click", {
        lngLat: new maplibregl.LngLat(-74.006, 40.7128),
        point: new maplibregl.Point(400, 300),
        preventDefault: () => {},
      });
      await flush(5);
      assert.equal(fetchCalls, 2);
      useAppStore.getState().setLayerVisibility("geolibre-mapillary-points-layer", false);
      resolveDeferredFetch?.(new Response(new Uint8Array(mvtBytes), { status: 200 }));
      await flush(10);
      assert.deepEqual(harness.openedPanels, []);

      // 4. Panning during a tile fetch invalidates the stale pick.
      useAppStore.getState().setLayerVisibility("geolibre-mapillary-points-layer", true);
      // Force a fresh tile coord so it is not served from cache.
      const panTile = lngLatToSlippyTile(-74.006, 40.7128, 13);
      assert.ok(panTile);
      globalThis.fetch = (() => {
        fetchCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveDeferredFetch = resolve;
        });
      }) as typeof fetch;
      // Clear cache by reactivating cleanly.
      maplibreMapillaryPlugin.deactivate(harness.app);
      assert.notEqual(maplibreMapillaryPlugin.activate(harness.app), false);
      harness.openedPanels.length = 0;

      facade.fire("click", {
        lngLat: new maplibregl.LngLat(-74.006, 40.7128),
        point: new maplibregl.Point(400, 300),
        preventDefault: () => {},
      });
      await flush(5);
      panOffsetX = 120;
      facade.fire("move", {});
      resolveDeferredFetch?.(new Response(new Uint8Array(mvtBytes), { status: 200 }));
      await flush(10);
      assert.deepEqual(harness.openedPanels, []);

      // 5. Viewer-driven transition from seq-a to seq-b updates the globe highlight.
      panOffsetX = 0;
      globalThis.fetch = (async () =>
        new Response(new Uint8Array(mvtBytes), { status: 200 })) as typeof fetch;
      facade.fire("click", {
        lngLat: new maplibregl.LngLat(-74.006, 40.7128),
        point: new maplibregl.Point(400, 300),
        preventDefault: () => {},
      });
      await flush(15);

      const readSeqIds = () => {
        const style = facade.getStyle();
        const data = (
          style.sources["geolibre-mapillary-selected-sequence"] as {
            data?: GeoJSON.FeatureCollection;
          }
        )?.data;
        return (data?.features ?? []).map((f) => String(f.properties?.id));
      };
      assert.deepEqual(readSeqIds(), ["seq-a"]);

      // Stepping within seq-a preserves existing highlight.
      __applyCurrentImageForTests({
        lngLat: { lng: -74.0061, lat: 40.7128 },
        sequenceId: "seq-a",
      });
      assert.deepEqual(readSeqIds(), ["seq-a"]);

      // Navigating to seq-b inside the viewer resolves and highlights seq-b.
      __applyCurrentImageForTests({
        lngLat: { lng: -74.0056, lat: 40.713 },
        sequenceId: "seq-b",
      });
      await flush(15);
      assert.deepEqual(readSeqIds(), ["seq-b"]);

      maplibreMapillaryPlugin.deactivate(harness.app);
    });

    it("tracks pending globe sequence fetches by sequence ID and tile coordinate", async () => {
      const harness = createCesiumHarness(doc, parent, {
        "access-token": "MLY|tile-seq-test",
      });
      activeHost = harness.host;
      activeApp = harness.app;

      const facade = harness.host.getControlMap() as maplibregl.Map;
      const tileA = lngLatToSlippyTile(-74.006, 40.7128, 14);
      const tileB = lngLatToSlippyTile(-73.95, 40.7128, 14);
      assert.notEqual(
        `${tileA.z}/${tileA.x}/${tileA.y}`,
        `${tileB.z}/${tileB.x}/${tileB.y}`,
        "test points must fall in distinct z14 tiles",
      );

      const mvtTileA = encodeMvtTile(
        {
          sequence: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-74.0065, 40.7125],
                    [-74.0055, 40.7131],
                  ],
                },
                properties: { id: "seq-long" },
              },
            ],
          },
        },
        tileA,
      );
      const mvtTileB = encodeMvtTile(
        {
          sequence: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-73.951, 40.7125],
                    [-73.949, 40.7131],
                  ],
                },
                properties: { id: "seq-long" },
              },
            ],
          },
        },
        tileB,
      );

      const pendingByUrl = new Map<string, (res: Response) => void>();
      const requestedUrls: string[] = [];
      globalThis.fetch = ((input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        return new Promise<Response>((resolve) => {
          pendingByUrl.set(url, resolve);
        });
      }) as typeof fetch;

      assert.notEqual(maplibreMapillaryPlugin.activate(harness.app), false);

      // 1. First image in seq-long (tile A) starts a fetch for tile A.
      __applyCurrentImageForTests({
        lngLat: { lng: -74.006, lat: 40.7128 },
        sequenceId: "seq-long",
      });
      await flush(5);
      assert.equal(requestedUrls.length, 1);
      assert.ok(requestedUrls[0].includes(`/${tileA.z}/${tileA.x}/${tileA.y}`));

      // 2. Another image in seq-long within the SAME tile A reuses the pending fetch.
      __applyCurrentImageForTests({
        lngLat: { lng: -74.0059, lat: 40.7129 },
        sequenceId: "seq-long",
      });
      await flush(5);
      assert.equal(
        requestedUrls.length,
        1,
        "moving to another image in the same tile reuses the pending fetch",
      );

      // 3. Moving to an image in seq-long in a DIFFERENT tile B supersedes tile A's fetch.
      __applyCurrentImageForTests({
        lngLat: { lng: -73.95, lat: 40.7128 },
        sequenceId: "seq-long",
      });
      await flush(5);
      assert.equal(
        requestedUrls.length,
        2,
        "moving to a different tile of the same sequence starts a new fetch",
      );
      assert.ok(requestedUrls[1].includes(`/${tileB.z}/${tileB.x}/${tileB.y}`));

      const readOverlayFeatures = () => {
        const style = facade.getStyle();
        return (
          (
            style.sources["geolibre-mapillary-selected-sequence"] as {
              data?: GeoJSON.FeatureCollection;
            }
          )?.data?.features ?? []
        );
      };

      // Resolving the superseded tile A response must be ignored.
      pendingByUrl.get(requestedUrls[0])!(new Response(new Uint8Array(mvtTileA), { status: 200 }));
      await flush(10);
      assert.equal(
        readOverlayFeatures().length,
        0,
        "stale tile A response must not populate the overlay after superseding",
      );

      // Resolving the current tile B response highlights seq-long in tile B.
      pendingByUrl.get(requestedUrls[1])!(new Response(new Uint8Array(mvtTileB), { status: 200 }));
      await flush(10);
      const features = readOverlayFeatures();
      assert.equal(features.length, 1);
      assert.equal(features[0].properties?.id, "seq-long");
      const firstCoord = (features[0].geometry as GeoJSON.LineString).coordinates[0];
      assert.ok(
        firstCoord[0] > -73.96 && firstCoord[0] < -73.94,
        `expected tile B geometry near -73.95, got ${firstCoord[0]}`,
      );

      maplibreMapillaryPlugin.deactivate(harness.app);
    });
  });

  describe("Directions plugin on Cesium control facade", () => {
    it("mounts MapLibreGlDirections, adds waypoints and route overlay, and cleans up on deactivate", async () => {
      const harness = createCesiumHarness(doc, parent);
      activeHost = harness.host;
      activeApp = harness.app;

      const routeRequests: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        routeRequests.push(String(input));
        return new Response(
          JSON.stringify({
            code: "Ok",
            routes: [
              {
                geometry: "_p~iF~ps|U_ulLnnqC_mqNvxq`@",
                legs: [
                  {
                    distance: 1500,
                    duration: 180,
                    steps: [],
                    summary: "",
                    weight: 180,
                  },
                ],
                distance: 1500,
                duration: 180,
                weight_name: "routability",
                weight: 180,
              },
            ],
            waypoints: [
              {
                hint: "",
                distance: 0,
                name: "Start",
                location: [-74.006, 40.7128],
              },
              {
                hint: "",
                distance: 0,
                name: "End",
                location: [-73.985, 40.758],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      let stateNotifications = 0;
      let resolveAttach: (() => void) | null = null;
      const attached = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for Directions to attach")),
          5000,
        );
        resolveAttach = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      const unsubscribe = subscribeDirectionsState(() => {
        stateNotifications += 1;
        resolveAttach?.();
        resolveAttach = null;
      });

      try {
        maplibreDirectionsPlugin.activate(harness.app);
        // Wait for the state notification emitted once lazy-imported Directions attaches.
        await attached;

        const facade = harness.host.getControlMap() as maplibregl.Map & {
          fire: (type: string, data?: unknown) => void;
        };
        assert.ok(
          facade.getSource("maplibre-gl-directions"),
          "directions GeoJSON source added to Cesium control facade",
        );
        assert.ok(
          facade.getLayer("maplibre-gl-directions-waypoint"),
          "directions waypoint layer added to Cesium control facade",
        );
        assert.ok(stateNotifications > 0, "state subscribers notified on attach");

        // Place two waypoints via click events on the Cesium control facade.
        facade.fire("click", {
          lngLat: new maplibregl.LngLat(-74.006, 40.7128),
          point: new maplibregl.Point(300, 300),
          originalEvent: { which: 1, button: 0 },
          preventDefault: () => {},
        });
        await flush(20);
        assert.equal(getDirectionsWaypointCount(), 1);

        facade.fire("click", {
          lngLat: new maplibregl.LngLat(-73.985, 40.758),
          point: new maplibregl.Point(450, 220),
          originalEvent: { which: 1, button: 0 },
          preventDefault: () => {},
        });
        await flush(60);

        assert.equal(getDirectionsWaypointCount(), 2);
        assert.equal(routeRequests.length, 1, "OSRM route fetched once two waypoints exist");
        assert.deepEqual(getDirectionsRouteMetrics(), {
          totalDistanceMeters: 1500,
          totalDurationSeconds: 180,
          legs: [{ distanceMeters: 1500, durationSeconds: 180 }],
        });

        // Waypoints and route lines are drawn into the Cesium overlay data source.
        assert.equal(harness.viewer.dataSources.length, 1);
        const overlay = harness.viewer.dataSources.get(0) as Cesium.CustomDataSource;
        assert.ok(overlay.entities.values.length > 0, "directions overlay entities drawn");
        assert.ok(
          overlay.entities.values.some((entity) => entity.point !== undefined),
          "waypoint markers rendered",
        );
        assert.ok(
          overlay.entities.values.some((entity) => entity.polyline !== undefined),
          "route line rendered",
        );

        // restoreDirections is idempotent when the same Cesium facade is still mounted.
        const beforeRestore = stateNotifications;
        restoreDirections(harness.app, true);
        await flush(20);
        assert.equal(stateNotifications, beforeRestore);
        assert.equal(getDirectionsWaypointCount(), 2);

        // Deactivate tears down directions, clears overlay entities, and resets state.
        maplibreDirectionsPlugin.deactivate(harness.app);
        await flush(20);
        assert.equal(getDirectionsWaypointCount(), 0);
        assert.equal(getDirectionsRouteMetrics(), null);
        assert.equal(facade.getSource("maplibre-gl-directions"), undefined);
        assert.equal(overlay.entities.values.length, 0);
      } finally {
        unsubscribe();
      }
    });
  });
});
